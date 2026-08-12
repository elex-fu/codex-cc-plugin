/**
 * Codex-side candidate verification boundary for managed Claude tasks.
 *
 * This module deliberately never applies a candidate to the target checkout.
 * `verifyCandidatePatch` creates a disposable, independent clone and applies
 * the candidate there. The target helpers are read-only pre-flight checks for
 * the Codex integration step. A changed target revision or a changed target
 * path is always reported as the stable local result `TARGET_DIVERGED`; the
 * Bridge task error surface does not claim ownership of that result.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const TARGET_DIVERGED = 'TARGET_DIVERGED';

/** Stable local result codes. These do not expand the Bridge MCP error list. */
export const CANDIDATE_VERIFICATION_CODES = Object.freeze([
  TARGET_DIVERGED,
  'TARGET_UNAVAILABLE',
  'CANDIDATE_INVALID',
  'CANDIDATE_SCOPE_VIOLATION',
  'CANDIDATE_VERIFICATION_FAILED',
]);

const GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_OUTPUT = 32 * 1024;
const DIVERGENCE_REASONS = Object.freeze([
  'HEAD_CHANGED',
  'TOUCHED_FILES_CHANGED',
  'TARGET_UNAVAILABLE',
]);

/** @typedef {{ok:true, value:string} | {ok:false, code:string, message:string}} GitValue */

/**
 * Run a fixed git argv. No shell, environment expansion or model-controlled
 * executable is involved. Output is bounded because diagnostics are not the
 * candidate artifact.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{ok:true, stdout:string, stderr:string} | {ok:false, status:number|null, stdout:string, stderr:string}}
 */
function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT,
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  if (result.status === 0) return { ok: true, stdout, stderr };
  return {
    ok: false,
    status: typeof result.status === 'number' ? result.status : null,
    stdout,
    stderr,
  };
}

/** @param {string} value */
function boundedMessage(value) {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > 512 ? `${compact.slice(0, 512)}…` : compact;
}

/**
 * Normalize exact repository-relative touched paths. This helper intentionally
 * does not accept globs: the candidate result must identify concrete files
 * before Codex considers integration.
 * @param {unknown} input
 * @returns {string[]}
 */
function normalizeTouchedPaths(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new TypeError('touched_paths must be an array');
  const paths = input.map((value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
      throw new TypeError('touched_paths entries must be non-empty strings');
    }
    if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
      throw new TypeError('touched_paths must be repository-relative');
    }
    const segments = value.split('/').filter((segment) => segment !== '' && segment !== '.');
    if (segments.length === 0 || segments.some((segment) => segment === '..')) {
      throw new TypeError('touched_paths must not escape the repository');
    }
    return segments.join('/');
  });
  return [...new Set(paths)].sort();
}

/**
 * Canonicalize and verify a git checkout. This function does not mutate it.
 * @param {unknown} input
 * @returns {{ok:true, root:string} | {ok:false, code:'TARGET_UNAVAILABLE', reason:'TARGET_UNAVAILABLE', message:string}}
 */
function resolveGitRoot(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096) {
    return {
      ok: false,
      code: 'TARGET_UNAVAILABLE',
      reason: 'TARGET_UNAVAILABLE',
      message: 'workspace root must be a non-empty path',
    };
  }
  let root;
  try {
    root = realpathSync(input);
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    return {
      ok: false,
      code: 'TARGET_UNAVAILABLE',
      reason: 'TARGET_UNAVAILABLE',
      message: 'workspace root is not an existing directory',
    };
  }
  const probe = runGit(root, ['rev-parse', '--show-toplevel']);
  if (!probe.ok) {
    return {
      ok: false,
      code: 'TARGET_UNAVAILABLE',
      reason: 'TARGET_UNAVAILABLE',
      message: 'workspace root is not a git checkout',
    };
  }
  try {
    const gitRoot = realpathSync(probe.stdout.trim());
    return { ok: true, root: gitRoot };
  } catch {
    return {
      ok: false,
      code: 'TARGET_UNAVAILABLE',
      reason: 'TARGET_UNAVAILABLE',
      message: 'git checkout root could not be canonicalized',
    };
  }
}

/** @param {string} root */
function readHead(root) {
  const result = runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!result.ok) return null;
  const head = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/.test(head) ? head : null;
}

/**
 * Return porcelain status for concrete paths. An empty path list means the
 * complete worktree, which is useful when proving that the helper itself did
 * not alter the target checkout.
 * @param {string} root
 * @param {string[]} paths
 */
function readStatus(root, paths) {
  const args = ['status', '--porcelain=v1', '--untracked-files=all'];
  if (paths.length > 0) args.push('--', ...paths);
  const result = runGit(root, args);
  if (!result.ok) return null;
  return result.stdout;
}

/** @param {string} status */
function statusPaths(status) {
  const paths = [];
  for (const line of status.split('\n')) {
    if (line.length < 4) continue;
    const raw = line.slice(3);
    // Porcelain rename entries carry `old -> new`; include both concrete
    // names so an allowlist cannot accidentally miss one side of a rename.
    if (raw.includes(' -> ')) {
      paths.push(...raw.split(' -> '));
    } else {
      paths.push(raw);
    }
  }
  return [...new Set(paths)].sort();
}

/** @param {string} root @param {string} candidate */
function pathWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Capture the target state immediately before Codex's independent review or
 * integration attempt. This is a read-only operation.
 * @param {{workspaceRoot:string, touchedPaths?:string[]}} input
 * @returns {{ok:true, baseline:{workspace_root:string, head:string, touched_paths:string[], touched_status:string}} | {ok:false, code:'TARGET_UNAVAILABLE', reason:'TARGET_UNAVAILABLE', message:string}}
 */
export function captureTargetBaseline(input) {
  let touchedPaths;
  try {
    touchedPaths = normalizeTouchedPaths(input?.touchedPaths);
  } catch (error) {
    return {
      ok: false,
      code: 'TARGET_UNAVAILABLE',
      reason: 'TARGET_UNAVAILABLE',
      message: error instanceof Error ? error.message : 'invalid touched paths',
    };
  }
  const target = resolveGitRoot(input?.workspaceRoot);
  if (!target.ok) return target;
  const head = readHead(target.root);
  const touchedStatus = readStatus(target.root, touchedPaths);
  if (head === null || touchedStatus === null) {
    return {
      ok: false,
      code: 'TARGET_UNAVAILABLE',
      reason: 'TARGET_UNAVAILABLE',
      message: 'target git state could not be read',
    };
  }
  return {
    ok: true,
    baseline: {
      workspace_root: target.root,
      head,
      touched_paths: touchedPaths,
      touched_status: touchedStatus,
    },
  };
}

/** @param {string} reason @param {Record<string,unknown>} [extra] */
function diverged(reason, extra = {}) {
  if (!DIVERGENCE_REASONS.includes(/** @type {any} */ (reason))) {
    throw new Error(`unknown target divergence reason: ${reason}`);
  }
  return /** @type {{ok:false, code:'TARGET_DIVERGED', reason:string, [key:string]:unknown}} */ ({ ok: false, code: TARGET_DIVERGED, reason, ...extra });
}

/**
 * Confirm that a previously captured target state has not changed. This is
 * intentionally separate from `inspectTargetForIntegration`: a dirty but
 * stable baseline can be observed, while integration additionally requires
 * the touched paths to be clean.
 * @param {{workspaceRoot:string, baseline:{workspace_root:string, head:string, touched_paths:string[], touched_status:string}}} input
 */
export function assertTargetUnchanged(input) {
  const captured = captureTargetBaseline({
    workspaceRoot: input?.workspaceRoot,
    touchedPaths: input?.baseline?.touched_paths,
  });
  if (!captured.ok) return captured;
  if (captured.baseline.head !== input?.baseline?.head) {
    return diverged('HEAD_CHANGED', {
      expected_head: input?.baseline?.head,
      actual_head: captured.baseline.head,
    });
  }
  if (captured.baseline.touched_status !== input?.baseline?.touched_status) {
    return diverged('TOUCHED_FILES_CHANGED', {
      touched_paths: captured.baseline.touched_paths,
    });
  }
  return { ok: true, baseline: captured.baseline };
}

/**
 * Integration pre-flight. It refuses to integrate a candidate when the
 * target revision differs from the candidate base or any candidate path is
 * dirty. It does not apply, stage, commit, stash, reset or push anything.
 * @param {{workspaceRoot:string, expectedHead:string, touchedPaths?:string[]}} input
 */
export function inspectTargetForIntegration(input) {
  if (typeof input?.expectedHead !== 'string' || input.expectedHead.length === 0) {
    return {
      ok: false,
      code: 'TARGET_UNAVAILABLE',
      reason: 'TARGET_UNAVAILABLE',
      message: 'expected target HEAD is required',
    };
  }
  const captured = captureTargetBaseline({
    workspaceRoot: input.workspaceRoot,
    touchedPaths: input.touchedPaths,
  });
  if (!captured.ok) return captured;
  if (captured.baseline.head !== input.expectedHead) {
    return diverged('HEAD_CHANGED', {
      expected_head: input.expectedHead,
      actual_head: captured.baseline.head,
    });
  }
  if (captured.baseline.touched_status !== '') {
    return diverged('TOUCHED_FILES_CHANGED', {
      touched_paths: captured.baseline.touched_paths,
      changed_paths: statusPaths(captured.baseline.touched_status),
    });
  }
  return captured;
}

/**
 * Apply and inspect a candidate only inside an independent disposable clone.
 * The source checkout is read before and after to prove this helper did not
 * mutate it. Callers can use `touchedPaths` to enforce the candidate's exact
 * changed-file manifest. No tests are run here; Codex owns the independent
 * and final verification commands.
 * @param {{workspaceRoot:string, baseRevision:string, patch:string, touchedPaths?:string[], tempRoot?:string}} input
 * @returns {{ok:true, base_revision:string, changed_paths:string[], applied_cleanly:true, source_untouched:true, patch_hash:string} | {ok:false, code:string, reason?:string, message?:string, changed_paths?:string[]}}
 */
export function verifyCandidatePatch(input) {
  /** @param {string} code @param {string} message @returns {{ok:false, code:string, message:string}} */
  const invalid = (code, message) => ({ ok: false, code, message });
  if (typeof input?.baseRevision !== 'string' || input.baseRevision.length === 0) {
    return invalid('CANDIDATE_INVALID', 'base revision is required');
  }
  if (typeof input?.patch !== 'string' || input.patch.trim() === '') {
    return invalid('CANDIDATE_INVALID', 'candidate patch is empty');
  }
  let touchedPaths;
  try {
    touchedPaths = normalizeTouchedPaths(input.touchedPaths);
  } catch (error) {
    return invalid('CANDIDATE_INVALID', error instanceof Error ? error.message : 'invalid touched paths');
  }
  const target = resolveGitRoot(input.workspaceRoot);
  if (!target.ok) return target;
  const sourceHead = readHead(target.root);
  const sourceStatus = readStatus(target.root, []);
  if (sourceHead === null || sourceStatus === null) {
    return invalid('TARGET_UNAVAILABLE', 'source git state could not be read');
  }

  const parent = typeof input.tempRoot === 'string' && input.tempRoot.length > 0
    ? resolve(input.tempRoot)
    : tmpdir();
  let canonicalParent = parent;
  try {
    if (statSync(parent).isDirectory()) canonicalParent = realpathSync(parent);
  } catch {
    return invalid('CANDIDATE_VERIFICATION_FAILED', 'verification directory parent is unavailable');
  }
  // A caller may not redirect disposable clone writes into the target
  // checkout (including a child directory or a symlink resolving there).
  if (pathWithin(target.root, canonicalParent)) {
    return invalid('CANDIDATE_VERIFICATION_FAILED', 'verification directory must be outside the target checkout');
  }
  let cloneDir;
  try {
    cloneDir = mkdtempSync(join(canonicalParent, 'codex-claude-candidate-'));
  } catch {
    return invalid('CANDIDATE_VERIFICATION_FAILED', 'verification directory could not be created');
  }
  const cleanup = () => {
    try { rmSync(cloneDir, { recursive: true, force: true }); } catch { /* disposable directory cleanup is best effort */ }
  };
  try {
    const cloned = runGit(canonicalParent, ['clone', '--no-local', '--quiet', target.root, cloneDir]);
    if (!cloned.ok) {
      return invalid('CANDIDATE_VERIFICATION_FAILED', `independent clone failed: ${boundedMessage(cloned.stderr)}`);
    }
    const checkedOut = runGit(cloneDir, ['checkout', '--quiet', '--detach', input.baseRevision]);
    if (!checkedOut.ok) {
      return invalid('CANDIDATE_VERIFICATION_FAILED', 'candidate base revision is not available in the verification clone');
    }
    const patchPath = join(cloneDir, '.codex-candidate.patch');
    writeFileSync(patchPath, input.patch, 'utf8');
    const check = runGit(cloneDir, ['apply', '--check', patchPath]);
    if (!check.ok) {
      return invalid('CANDIDATE_INVALID', `candidate patch does not apply cleanly: ${boundedMessage(check.stderr)}`);
    }
    const applied = runGit(cloneDir, ['apply', patchPath]);
    if (!applied.ok) {
      return invalid('CANDIDATE_INVALID', `candidate patch could not be applied: ${boundedMessage(applied.stderr)}`);
    }
    const status = runGit(cloneDir, ['status', '--porcelain=v1', '--untracked-files=all']);
    if (!status.ok) return invalid('CANDIDATE_VERIFICATION_FAILED', 'verification clone state could not be inspected');
    const changedPaths = statusPaths(status.stdout).filter((path) => path !== '.codex-candidate.patch');
    if (touchedPaths.length > 0) {
      const allowed = new Set(touchedPaths);
      const outOfScope = changedPaths.filter((path) => !allowed.has(path));
      if (outOfScope.length > 0) {
        return {
          ok: false,
          code: 'CANDIDATE_SCOPE_VIOLATION',
          reason: 'CANDIDATE_SCOPE_VIOLATION',
          changed_paths: outOfScope,
          message: 'candidate changed files outside its declared touched paths',
        };
      }
    }
    const sourceAfterHead = readHead(target.root);
    const sourceAfterStatus = readStatus(target.root, []);
    if (sourceAfterHead !== sourceHead) {
      return diverged('HEAD_CHANGED', {
        expected_head: sourceHead,
        actual_head: sourceAfterHead,
      });
    }
    if (sourceAfterStatus !== sourceStatus) {
      return diverged('TOUCHED_FILES_CHANGED', {
        changed_paths: sourceAfterStatus === null ? [] : statusPaths(sourceAfterStatus),
      });
    }
    return {
      ok: true,
      base_revision: input.baseRevision,
      changed_paths: changedPaths,
      applied_cleanly: true,
      source_untouched: true,
      patch_hash: `sha256:${createHash('sha256').update(input.patch).digest('hex')}`,
    };
  } finally {
    cleanup();
  }
}
