/**
 * R2 Action Gate for read-only actions (plan §5 — `read` / `search`) and,
 * from M2, `apply_patch` planning (plan §7).
 *
 * The gate is the only path through which Claude-originated actions touch
 * the isolated clone. Every action is schema-validated, authorized against
 * the task's `read_paths`/`allowed_paths` and budget-limited before any
 * byte is read. For `apply_patch` the gate only PLANS: it parses the diff,
 * authorizes every target, dry-runs the zero-fuzz application in memory
 * and returns the plan. The turn runner owns the atomic write, the
 * manifest/checkpoint update and the §4.3 test-modification control point,
 * because those need ledger access the gate deliberately does not have.
 * Command actions are rejected here until their milestone lands, so the
 * gate stays fail-closed by construction.
 */

import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

import { validateAction } from './schema/task-protocol.mjs';
import { parseUnifiedDiff, applyPatchTransaction, PatchRejection, PATCH_REJECTIONS } from './patch-transaction.mjs';

/** Bounded read/search budgets (independent of model output). */
export const ACTION_GATE_LIMITS = Object.freeze({
  MAX_READ_BYTES: 262_144,
  MAX_READ_LINES: 10_000,
  MAX_SEARCH_FILE_BYTES: 1_048_576,
  MAX_SEARCH_RESULTS_DEFAULT: 100,
  MAX_SEARCH_RESULTS: 1000,
  MAX_SEARCH_LINE_BYTES: 512,
});

/** Gate-local rejection codes, returned as structured action rejections. */
export const ACTION_GATE_REJECTIONS = Object.freeze([
  'ACTION_INVALID',
  'ACTION_TYPE_DISABLED',
  'PATH_NOT_AUTHORIZED',
  'PATH_INVALID',
  'NOT_FOUND',
  'NOT_A_FILE',
  'REGEX_UNSAFE',
  'PATCH_TOO_LARGE',
  'TOO_MANY_CHANGED_FILES',
  ...PATCH_REJECTIONS,
]);

/**
 * §4.3 control-point detector: an existing test file whose assertions a
 * patch modifies. Conservative path heuristic — matches conventional test
 * locations and suffixes; Codex can widen it via spec conventions later.
 * @param {string} path
 */
export function isTestFilePath(path) {
  return /(^|\/)(test|tests|__tests__|spec)(\/|$)/.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
}

export class ActionRejection extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'ActionRejection';
    if (!ACTION_GATE_REJECTIONS.includes(/** @type {any} */ (code))) {
      throw new Error(`unknown action rejection code: ${code}`);
    }
    this.code = code;
  }
}

/**
 * Compile a TaskSpec glob to an anchored RegExp. Supported syntax: `**`
 * (any path span), `*` (within a segment), `?` (one non-separator char).
 * Everything else is literal.
 * @param {string} glob
 */
export function globToRegExp(glob) {
  let source = '';
  let index = 0;
  while (index < glob.length) {
    const char = /** @type {string} */ (glob[index]);
    if (char === '*') {
      if (glob[index + 1] === '*') {
        source += '.*';
        index += 2;
      } else {
        source += '[^/]*';
        index += 1;
      }
    } else if (char === '?') {
      source += '[^/]';
      index += 1;
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      index += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * @param {string} path @param {string[]} globs
 */
export function isPathAuthorized(path, globs) {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

/**
 * Normalize and validate a repo-relative path from model output.
 * @param {unknown} value @returns {string}
 */
function normalizeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ActionRejection('PATH_INVALID', 'path must be a non-empty string');
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw new ActionRejection('PATH_INVALID', 'path must be relative without backslashes');
  }
  const segments = value.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new ActionRejection('PATH_INVALID', 'path must not contain .. segments');
  }
  return segments.join('/');
}

/**
 * Catastrophic-backtracking guard for the restricted regex mode: nested
 * quantified groups are the classic ReDoS shape and are rejected outright.
 * Quantified ALTERNATION groups ((a|aa)+) backtrack exponentially too and
 * get the same treatment — the gate runs synchronously on the bridge's
 * event loop, so a hung regex stalls the whole plugin; conservative
 * rejection is the fail-closed direction.
 * @param {string} pattern @returns {RegExp}
 */
function compileRestrictedRegExp(pattern) {
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern) || /(\.\*)[+*]/.test(pattern)) {
    throw new ActionRejection('REGEX_UNSAFE', 'regex contains nested quantifiers');
  }
  if (/\([^)]*\|[^)]*\)[+*{]/.test(pattern)) {
    throw new ActionRejection('REGEX_UNSAFE', 'regex contains a quantified alternation group');
  }
  try {
    return new RegExp(pattern);
  } catch {
    throw new ActionRejection('REGEX_UNSAFE', 'regex does not compile');
  }
}

/**
 * Execute a schema-validated `read` action inside the clone.
 * @param {string} cloneDir
 * @param {string[]} readPaths
 * @param {Record<string, any>} args
 */
export function executeRead(cloneDir, readPaths, args) {
  const path = normalizeRelativePath(args.path);
  if (!isPathAuthorized(path, readPaths)) {
    throw new ActionRejection('PATH_NOT_AUTHORIZED', `read path is outside read_paths: ${path}`);
  }
  const absolute = join(cloneDir, path);
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch {
    throw new ActionRejection('NOT_FOUND', `file does not exist in the isolated clone: ${path}`);
  }
  if (!stat.isFile()) throw new ActionRejection('NOT_A_FILE', `not a regular file: ${path}`);

  const raw = readFileSync(absolute, 'utf8');
  const allLines = raw.split('\n');
  const totalLines = allLines.length;
  const lineStart = args.line_start ?? 1;
  const lineEnd = args.line_end ?? totalLines;
  const slice = allLines.slice(lineStart - 1, Math.min(lineEnd, lineStart - 1 + ACTION_GATE_LIMITS.MAX_READ_LINES));
  let content = slice.join('\n');
  let truncated = lineEnd > lineStart - 1 + ACTION_GATE_LIMITS.MAX_READ_LINES || lineEnd < totalLines && slice.length < (lineEnd - lineStart + 1);
  if (Buffer.byteLength(content, 'utf8') > ACTION_GATE_LIMITS.MAX_READ_BYTES) {
    content = Buffer.from(content, 'utf8').subarray(0, ACTION_GATE_LIMITS.MAX_READ_BYTES).toString('utf8');
    truncated = true;
  }
  return {
    path,
    line_start: lineStart,
    line_end: lineStart + slice.length - 1,
    total_lines: totalLines,
    content,
    truncated,
  };
}

/**
 * Execute a schema-validated `search` action inside the clone.
 * @param {string} cloneDir
 * @param {string[]} readPaths
 * @param {Record<string, any>} args
 */
export function executeSearch(cloneDir, readPaths, args) {
  const scopeGlobs = args.paths !== undefined ? args.paths : readPaths;
  for (const glob of scopeGlobs) {
    // Every requested search scope must itself be authorized: a model must
    // not widen its read surface by naming a broader glob.
    if (!scopeGlobsAreSubset(glob, readPaths)) {
      throw new ActionRejection('PATH_NOT_AUTHORIZED', `search scope is outside read_paths: ${glob}`);
    }
  }
  const matcher = args.is_regex === true
    ? compileRestrictedRegExp(args.query)
    : null;
  const maxResults = Math.min(args.max_results ?? ACTION_GATE_LIMITS.MAX_SEARCH_RESULTS_DEFAULT, ACTION_GATE_LIMITS.MAX_SEARCH_RESULTS);

  /** @type {Array<{path:string,line:number,text:string}>} */
  const results = [];
  let truncated = false;

  /** @param {string} dir @param {string} prefix */
  function walk(dir, prefix) {
    if (results.length >= maxResults) { truncated = truncated || true; return; }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (results.length >= maxResults) { truncated = true; return; }
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== '.git') walk(join(dir, entry.name), rel);
        continue;
      }
      if (!entry.isFile() || !isPathAuthorized(rel, scopeGlobs)) continue;
      // The subset check above is only a conservative pre-filter (an
      // authorized glob with an empty literal prefix, e.g. "*.ts" or
      // "**/*.md", passes ANY candidate scope). The authoritative gate is
      // per-file: every candidate must match the task's read_paths
      // themselves, or a model-chosen scope would silently widen the read
      // surface beyond them.
      if (!isPathAuthorized(rel, readPaths)) continue;
      const absolute = join(dir, entry.name);
      if (lstatSync(absolute).size > ACTION_GATE_LIMITS.MAX_SEARCH_FILE_BYTES) continue;
      const content = readFileSync(absolute, 'utf8');
      if (content.includes('\0')) continue; // binary
      const lines = content.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = /** @type {string} */ (lines[index]);
        const hit = matcher ? matcher.test(line) : line.includes(args.query);
        if (hit) {
          const text = line.length > ACTION_GATE_LIMITS.MAX_SEARCH_LINE_BYTES
            ? `${line.slice(0, ACTION_GATE_LIMITS.MAX_SEARCH_LINE_BYTES)}…`
            : line;
          results.push({ path: rel, line: index + 1, text });
          if (results.length >= maxResults) { truncated = true; return; }
        }
      }
    }
  }
  walk(cloneDir, '');
  return { query: args.query, is_regex: args.is_regex === true, results, result_count: results.length, truncated };
}

/**
 * Narrow-scope check: `candidate` may only name files that `authorized`
 * globs also name. Conservative: the candidate's literal prefix must fall
 * under at least one authorized glob's literal prefix.
 * @param {string} candidate @param {string[]} authorized
 */
function scopeGlobsAreSubset(candidate, authorized) {
  const candidatePrefix = literalPrefix(candidate);
  return authorized.some((glob) => {
    const authorizedPrefix = literalPrefix(glob);
    return candidatePrefix === authorizedPrefix
      || candidatePrefix.startsWith(`${authorizedPrefix}/`)
      || authorizedPrefix === '';
  });
}

/** @param {string} glob */
function literalPrefix(glob) {
  const wildcard = glob.search(/[*?[\]{]/);
  const head = wildcard === -1 ? glob : glob.slice(0, wildcard);
  const slash = head.lastIndexOf('/');
  return slash === -1 ? (head.includes('.') ? head : '') : head.slice(0, slash);
}

/**
 * Plan an `apply_patch` action: parse, authorize against allowed_paths,
 * dry-run the zero-fuzz application in memory and enforce patch budgets.
 * Returns the serializable result plus the in-memory plan the turn runner
 * needs to commit the write (never serialized).
 * @param {object} input
 * @param {string} input.cloneDir
 * @param {Record<string, any>} input.args - action arguments ({patch})
 * @param {object} input.patchContext
 * @param {string[]} input.patchContext.allowedPaths
 * @param {number} input.patchContext.maxPatchBytes
 * @param {number} input.patchContext.maxChangedFiles
 * @param {string[]} input.patchContext.existingChangedFiles - manifest keys so far
 * @param {(path: string) => boolean} [input.patchContext.isTestFile]
 * @returns {{result: Record<string, unknown>, plan: {files: import('./patch-transaction.mjs').FilePatch[], testFilesTouched: string[]}}}
 */
export function planApplyPatch({ cloneDir, args, patchContext }) {
  const patchText = args.patch;
  if (Buffer.byteLength(patchText, 'utf8') > patchContext.maxPatchBytes) {
    throw new ActionRejection('PATCH_TOO_LARGE', `patch exceeds max_patch_bytes: ${patchContext.maxPatchBytes}`);
  }
  const files = parseUnifiedDiff(patchText);
  const authorizePath = (/** @type {string} */ path) => isPathAuthorized(path, patchContext.allowedPaths);
  const dry = applyPatchTransaction({
    cloneDir,
    files,
    authorizePath,
    isTestFile: patchContext.isTestFile ?? isTestFilePath,
    dryRun: true,
  });
  const totalChanged = new Set([...patchContext.existingChangedFiles, ...dry.changedFiles]);
  if (totalChanged.size > patchContext.maxChangedFiles) {
    throw new ActionRejection(
      'TOO_MANY_CHANGED_FILES',
      `patch would bring changed files to ${totalChanged.size}, above max_changed_files: ${patchContext.maxChangedFiles}`,
    );
  }
  return {
    result: {
      changed_files: dry.changedFiles,
      new_files: dry.newFiles,
      deleted_files: dry.deletedFiles,
      test_files_touched: dry.testFilesTouched,
      patch_bytes: Buffer.byteLength(patchText, 'utf8'),
    },
    plan: { files, testFilesTouched: dry.testFilesTouched },
  };
}

/**
 * Gate entry point: validate, authorize and execute one action.
 * Non-enabled types are rejected until their milestone lands.
 * @param {object} input
 * @param {string} input.cloneDir
 * @param {string[]} input.readPaths
 * @param {Record<string, any>} input.action
 * @param {Set<string>} [input.enabledTypes]
 * @param {Parameters<typeof planApplyPatch>[0]['patchContext']} [input.patchContext] - required when apply_patch is enabled
 * @returns {{ok:true, result:unknown, plan?:unknown} | {ok:false, rejection:{code:string,message:string}}}
 */
export function executeGatedAction({ cloneDir, readPaths, action, enabledTypes = new Set(['read', 'search']), patchContext }) {
  const validation = validateAction(action);
  if (!validation.valid) {
    return {
      ok: false,
      rejection: {
        code: 'ACTION_INVALID',
        message: validation.errors.map((e) => `${e.instance_path}: ${e.message}`).join('; '),
      },
    };
  }
  const typed = /** @type {Record<string, any>} */ (action);
  if (!enabledTypes.has(typed.type)) {
    return {
      ok: false,
      rejection: { code: 'ACTION_TYPE_DISABLED', message: `action type is not enabled in this milestone: ${typed.type}` },
    };
  }
  try {
    if (typed.type === 'apply_patch') {
      if (patchContext === undefined) {
        return { ok: false, rejection: { code: 'ACTION_TYPE_DISABLED', message: 'apply_patch has no patch context in this profile' } };
      }
      const planned = planApplyPatch({ cloneDir, args: typed.arguments, patchContext });
      return { ok: true, result: planned.result, plan: planned.plan };
    }
    const result = typed.type === 'read'
      ? executeRead(cloneDir, readPaths, typed.arguments)
      : executeSearch(cloneDir, readPaths, typed.arguments);
    return { ok: true, result };
  } catch (error) {
    if (error instanceof ActionRejection || error instanceof PatchRejection) {
      return { ok: false, rejection: { code: error.code, message: error.message } };
    }
    throw error;
  }
}
