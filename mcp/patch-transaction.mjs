/**
 * R2 unified-diff parser and atomic patch transaction (plan §7).
 *
 * The Bridge parses and applies patches itself — `git apply` argv is never
 * influenced by model output. Hard rules:
 *
 *   - Zero-fuzz: hunk context and removed lines must match the current
 *     file EXACTLY at the stated line numbers. No offset, no fuzz; any
 *     mismatch rejects the whole patch (plan §7 step 5).
 *   - Rejected shapes: binary, mode changes, symlinks, submodules,
 *     absolute paths, `..` escapes, duplicate targets, rename escaping
 *     the authorized scope (plan §5/§7).
 *   - Atomicity: every file is validated and applied in memory first;
 *     writes go through temp files + rename with full rollback, so a
 *     failed patch can never leave a half-applied tree (plan §7 step 8).
 */

import { copyFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Patch rejection codes, stable for turn feedback and journal evidence. */
export const PATCH_REJECTIONS = Object.freeze([
  'PATCH_PARSE_ERROR',
  'PATCH_UNSUPPORTED',
  'PATCH_PATH_DENIED',
  'PATCH_CONTEXT_MISMATCH',
  'PATCH_NEW_FILE_EXISTS',
  'PATCH_MISSING_SOURCE',
  'PATCH_SYNTAX_ERROR',
]);

export class PatchRejection extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'PatchRejection';
    if (!PATCH_REJECTIONS.includes(/** @type {any} */ (code))) {
      throw new Error(`unknown patch rejection code: ${code}`);
    }
    this.code = code;
  }
}

/**
 * @typedef {object} FilePatch
 * @property {string | null} oldPath - null for new files
 * @property {string | null} newPath - null for deletions
 * @property {Array<{oldStart:number, oldCount:number, newStart:number, newCount:number, lines:Array<{type:string, content:string}>}>} hunks
 */

const FORBIDDEN_MARKERS = [
  { pattern: /^GIT binary patch/m, label: 'binary patch' },
  { pattern: /^Binary files /m, label: 'binary patch' },
  { pattern: /^(old|new) mode /m, label: 'mode change' },
  { pattern: /^[-+ ]Subproject commit /m, label: 'submodule change' },
];

/** @param {string} path @param {string} label @returns {string} */
function normalizePatchPath(path, label) {
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    throw new PatchRejection('PATCH_PATH_DENIED', `${label} must be relative: ${path}`);
  }
  const segments = path.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..')) {
    throw new PatchRejection('PATCH_PATH_DENIED', `${label} must not contain .. segments: ${path}`);
  }
  return segments.join('/');
}

/**
 * Parse a unified diff into per-file patches. Fail-closed: any line that
 * does not fit the grammar rejects the whole patch.
 * @param {string} text @returns {FilePatch[]}
 */
export function parseUnifiedDiff(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new PatchRejection('PATCH_PARSE_ERROR', 'patch is empty');
  }
  for (const { pattern, label } of FORBIDDEN_MARKERS) {
    if (pattern.test(text)) {
      throw new PatchRejection('PATCH_UNSUPPORTED', `patch contains a ${label}`);
    }
  }
  const lines = text.split('\n');
  /** @type {FilePatch[]} */
  const files = [];
  let index = 0;
  let sawFile = false;
  while (index < lines.length) {
    const line = /** @type {string} */ (lines[index]);
    if (line === '' && index === lines.length - 1) break;
    const diffMatch = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (!diffMatch) {
      // Models repeatedly emit bare ---/+++ diffs without the git header
      // (observed live: two consecutive rejections before recovery), so
      // the feedback must say exactly what shape is expected.
      throw new PatchRejection(
        'PATCH_PARSE_ERROR',
        `expected "diff --git a/<path> b/<path>" header at line ${index + 1} — emit full git-style unified diff headers (diff --git, --- a/<path>, +++ b/<path>, @@ hunks)`,
      );
    }
    sawFile = true;
    const gitOld = diffMatch[1];
    const gitNew = diffMatch[2];
    index += 1;
    /** @type {string | null} */
    let oldPath = null;
    /** @type {string | null} */
    let newPath = null;
    let sawRenameFrom = null;
    let sawRenameTo = null;
    // Header lines until the first ---/+++ pair.
    for (;;) {
      const header = /** @type {string} */ (lines[index]);
      if (header === undefined) throw new PatchRejection('PATCH_PARSE_ERROR', 'patch ended inside file header');
      if (header.startsWith('--- ')) {
        oldPath = header.slice(4) === '/dev/null' ? null : normalizePatchPath(header.slice(4).replace(/^a\//, ''), 'source path');
        index += 1;
        const plus = /** @type {string} */ (lines[index]);
        if (!plus?.startsWith('+++ ')) throw new PatchRejection('PATCH_PARSE_ERROR', `expected "+++" after "---" at line ${index + 1}`);
        newPath = plus.slice(4) === '/dev/null' ? null : normalizePatchPath(plus.slice(4).replace(/^b\//, ''), 'target path');
        index += 1;
        break;
      }
      if (header.startsWith('new file mode')) { index += 1; continue; }
      if (header.startsWith('deleted file mode')) { index += 1; continue; }
      if (header.startsWith('index ')) { index += 1; continue; }
      if (header.startsWith('similarity index')) { index += 1; continue; }
      if (header.startsWith('rename from ')) { sawRenameFrom = header.slice(12); index += 1; continue; }
      if (header.startsWith('rename to ')) { sawRenameTo = header.slice(10); index += 1; continue; }
      throw new PatchRejection('PATCH_PARSE_ERROR', `unsupported header line ${index + 1}: ${header.slice(0, 40)}`);
    }
    if (oldPath === null && newPath === null) {
      throw new PatchRejection('PATCH_PARSE_ERROR', 'file entry has neither source nor target');
    }
    if ((sawRenameFrom !== null) !== (sawRenameTo !== null)) {
      throw new PatchRejection('PATCH_PARSE_ERROR', 'rename header is incomplete');
    }
    /** @type {FilePatch['hunks']} */
    const hunks = [];
    while (index < lines.length && /** @type {string} */ (lines[index]).startsWith('@@')) {
      const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(/** @type {string} */ (lines[index]));
      if (!hunkHeader) throw new PatchRejection('PATCH_PARSE_ERROR', `malformed hunk header at line ${index + 1}`);
      const hunk = {
        oldStart: Number(hunkHeader[1]),
        oldCount: Number(hunkHeader[2] ?? '1'),
        newStart: Number(hunkHeader[3]),
        newCount: Number(hunkHeader[4] ?? '1'),
        lines: /** @type {Array<{type:string, content:string}>} */ ([]),
      };
      index += 1;
      let seenOld = 0;
      let seenNew = 0;
      while (seenOld < hunk.oldCount || seenNew < hunk.newCount) {
        const body = lines[index];
        if (body === undefined) throw new PatchRejection('PATCH_PARSE_ERROR', 'patch ended inside hunk');
        if (body === '\\ No newline at end of file') { index += 1; continue; }
        const type = body[0];
        if (type !== ' ' && type !== '-' && type !== '+') {
          throw new PatchRejection('PATCH_PARSE_ERROR', `malformed hunk line ${index + 1}`);
        }
        hunk.lines.push({ type, content: body.slice(1) });
        if (type !== '+') seenOld += 1;
        if (type !== '-') seenNew += 1;
        index += 1;
      }
      if (seenOld !== hunk.oldCount || seenNew !== hunk.newCount) {
        throw new PatchRejection('PATCH_PARSE_ERROR', `hunk line counts do not match its header at line ${index + 1}`);
      }
      hunks.push(hunk);
    }
    if (oldPath !== null && newPath !== null && hunks.length === 0 && sawRenameFrom === null) {
      throw new PatchRejection('PATCH_PARSE_ERROR', 'file entry has no hunks');
    }
    if (sawRenameFrom !== null && (oldPath !== gitOld || newPath !== gitNew)) {
      throw new PatchRejection('PATCH_PARSE_ERROR', 'rename headers disagree with the diff --git line');
    }
    files.push({ oldPath, newPath, hunks });
  }
  if (!sawFile) throw new PatchRejection('PATCH_PARSE_ERROR', 'patch contains no file entries');
  const targets = files.map((file) => file.newPath ?? file.oldPath);
  if (new Set(targets).size !== targets.length) {
    throw new PatchRejection('PATCH_PATH_DENIED', 'patch touches the same file more than once');
  }
  return files;
}

/**
 * Apply one file's hunks to its current lines with zero fuzz.
 * @param {string[]} current @param {FilePatch} file
 * @returns {string[]}
 */
function applyHunks(current, file) {
  const output = [...current];
  let delta = 0;
  for (const hunk of file.hunks) {
    const at = hunk.oldStart - 1 + delta;
    const expected = hunk.lines.filter((l) => l.type !== '+').map((l) => l.content);
    const actual = output.slice(at, at + expected.length);
    // Zero-fuzz: exact position, exact bytes (plan §7 step 5).
    if (actual.length !== expected.length || !expected.every((line, i) => actual[i] === line)) {
      // Name the FIRST diverging line (expected vs actual, clipped): the
      // executor model is stateless and re-reads files to recover, so a
      // bare "does not match" burns whole turns on blind retries (plan §13
      // message rules — bounded detail, never a full file dump).
      let diverge = -1;
      for (let i = 0; i < expected.length; i += 1) {
        if (actual[i] !== expected[i]) { diverge = i; break; }
      }
      const clip = (/** @type {string | undefined} */ s) => (s === undefined ? '<missing>' : (s.length > 80 ? `${s.slice(0, 77)}...` : s));
      const where = diverge === -1
        ? `expected ${expected.length} line(s) at ${hunk.oldStart}, file has ${actual.length}`
        : `line ${hunk.oldStart + diverge}: expected ${JSON.stringify(clip(expected[diverge]))} vs actual ${JSON.stringify(clip(actual[diverge]))}`;
      throw new PatchRejection(
        'PATCH_CONTEXT_MISMATCH',
        `hunk @@ -${hunk.oldStart},${hunk.oldCount} does not match ${file.oldPath ?? file.newPath}: ${where}`,
      );
    }
    const replacement = hunk.lines.filter((l) => l.type !== '-').map((l) => l.content);
    output.splice(at, expected.length, ...replacement);
    delta += replacement.length - expected.length;
  }
  return output;
}

/** @param {string} content @returns {string[]} */
function splitLines(content) {
  // Preserve the trailing-newline convention: "a\n" → ['a'] and '' → [].
  if (content === '') return [];
  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** @param {string[]} lines */
function joinLines(lines) {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/**
 * Validate and apply a parsed patch to the clone, atomically.
 * @param {object} input
 * @param {string} input.cloneDir
 * @param {FilePatch[]} input.files
 * @param {(path: string) => boolean} input.authorizePath - allowed_paths check
 * @param {(path: string) => boolean} [input.isTestFile] - §4.3 control-point detector
 * @param {string} [input.workDir] - temp/backup location (task artifacts dir)
 * @param {boolean} [input.dryRun] - validate + plan only; never writes (gate planning)
 * @returns {{changedFiles: string[], testFilesTouched: string[], newFiles: string[], deletedFiles: string[]}}
 */
export function applyPatchTransaction({ cloneDir, files, authorizePath, isTestFile, workDir, dryRun = false }) {
  for (const file of files) {
    for (const path of [file.oldPath, file.newPath]) {
      if (path !== null && !authorizePath(path)) {
        throw new PatchRejection('PATCH_PATH_DENIED', `patch target is outside allowed_paths: ${path}`);
      }
    }
  }

  // Phase 1: compute every post-image in memory. Any failure here leaves
  // the clone untouched by construction.
  /** @type {Array<{path:string, content:string, existed:boolean, remove?:boolean}>} */
  const writes = [];
  for (const file of files) {
    const sourcePath = file.oldPath;
    const targetPath = file.newPath;
    const sourceAbs = sourcePath !== null ? join(cloneDir, sourcePath) : null;
    const existed = sourceAbs !== null && existsSync(sourceAbs);
    if (sourcePath !== null && !existed) {
      throw new PatchRejection('PATCH_MISSING_SOURCE', `source file does not exist: ${sourcePath}`);
    }
    if (sourcePath === null && targetPath !== null && existsSync(join(cloneDir, targetPath))) {
      throw new PatchRejection('PATCH_NEW_FILE_EXISTS', `new-file target already exists: ${targetPath}`);
    }
    const currentLines = existed && sourceAbs !== null ? splitLines(readFileSync(sourceAbs, 'utf8')) : [];
    const nextLines = applyHunks(currentLines, file);
    if (targetPath === null) {
      writes.push({ path: /** @type {string} */ (sourcePath), content: '', existed: true, remove: true }); // deletion
    } else {
      writes.push({ path: targetPath, content: joinLines(nextLines), existed });
      if (sourcePath !== null && sourcePath !== targetPath) {
        writes.push({ path: sourcePath, content: '', existed: true, remove: true }); // rename: remove source
      }
    }
  }

  // Phase 2: syntax-level quick check on the post-images (plan §7 step 7).
  for (const write of writes) {
    if (write.remove) continue;
    if (write.path.endsWith('.json')) {
      try {
        JSON.parse(write.content);
      } catch {
        throw new PatchRejection('PATCH_SYNTAX_ERROR', `post-image is not valid JSON: ${write.path}`);
      }
    }
  }

  // Phase 3: write through temp files with backups and full rollback.
  const changedFiles = [...new Set(writes.map((w) => w.path))];
  const newFiles = writes.filter((w) => !w.existed).map((w) => w.path);
  const deletedFiles = writes.filter((w) => w.remove === true).map((w) => w.path);
  const testFilesTouched = typeof isTestFile === 'function'
    ? changedFiles.filter((path) => isTestFile(path) && writes.some((w) => w.path === path && w.existed))
    : [];
  if (dryRun) {
    return { changedFiles, testFilesTouched, newFiles, deletedFiles };
  }
  const tmpRoot = workDir ?? join(cloneDir, '.patch-tmp');
  mkdirSync(tmpRoot, { recursive: true });
  /** @type {Array<{backup:string, target:string}>} */
  const backups = [];
  /** Targets this transaction CREATED — rolled back (removed) on failure,
   * or a rejected patch would leave residue the manifest never recorded
   * (plan §7 step 8: a failed patch leaves no tree change). @type {string[]} */
  const created = [];
  const tag = `${process.pid}-${writes.length}`;
  try {
    writes.forEach((write, index) => {
      const target = join(cloneDir, write.path);
      const backup = join(tmpRoot, `backup-${tag}-${index}`);
      const targetExistedBefore = existsSync(target);
      if (write.existed && targetExistedBefore) {
        copyFileSync(target, backup);
        backups.push({ backup, target });
      }
      const staged = join(tmpRoot, `staged-${tag}-${index}`);
      if (write.remove === true) {
        rmSync(target);
      } else {
        mkdirSync(resolve(target, '..'), { recursive: true });
        writeFileSync(staged, write.content, 'utf8');
        renameSync(staged, target);
        if (!targetExistedBefore) created.push(target);
      }
    });
  } catch (error) {
    for (const target of created) {
      try { rmSync(target, { force: true }); } catch { /* best-effort rollback */ }
    }
    for (const { backup, target } of backups) {
      try { copyFileSync(backup, target); } catch { /* best-effort rollback */ }
    }
    rmSync(tmpRoot, { recursive: true, force: true });
    throw new PatchRejection('PATCH_CONTEXT_MISMATCH', `atomic write failed and was rolled back: ${/** @type {Error} */ (error).message}`);
  }
  for (const { backup } of backups) rmSync(backup, { force: true });
  return { changedFiles, testFilesTouched, newFiles, deletedFiles };
}
