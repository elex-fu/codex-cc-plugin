/**
 * Minimal R3/M4 seeded-baseline boundary.
 *
 * A seed is an upstream candidate artifact, not an invitation to write the
 * user's checkout. This helper verifies every seed hash, refuses a dirty or
 * moved target, applies the seed chain only in a disposable --no-local clone,
 * and returns the resulting tree/snapshot identities. No commit, stash, reset,
 * push or target-workspace write is performed.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { hashDomain } from './schema/canonical.mjs';
import { captureTargetBaseline } from './candidate-verifier.mjs';
import { CloneRejection, createIsolatedClone } from './task-workspace.mjs';

export const DOMAIN_SEEDED_SNAPSHOT = 'seeded-snapshot';
export const DOMAIN_TASK_SEED_SET = 'task-seed-set';
export const DOMAIN_TASK_DELTA = 'task-delta-patch';
export const DOMAIN_FINAL_SNAPSHOT = 'seeded-final-snapshot';
export const TARGET_DIVERGED = 'TARGET_DIVERGED';

export const SEEDED_BASELINE_CODES = Object.freeze([
  TARGET_DIVERGED,
  'SEED_ARTIFACT_INVALID',
  'SEED_BASELINE_FAILED',
  'SEED_BASELINE_MISMATCH',
  'CANDIDATE_INVALID',
]);

const GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_OUTPUT = 32 * 1024;

/** @param {string} value */
function bounded(value) {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > 512 ? `${compact.slice(0, 512)}…` : compact;
}

/** @param {string} cwd @param {string[]} args @param {string} [input] */
function git(cwd, args, input) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT,
    ...(input === undefined ? {} : { input }),
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  if (result.status !== 0) {
    return { ok: false, stdout, stderr };
  }
  return { ok: true, stdout, stderr };
}

/** @param {string} root @param {string} candidate */
function pathWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** @param {unknown} input */
function normalizeSeeds(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError('seeds must be a non-empty array');
  }
  return input.map((seed) => {
    if (!seed || typeof seed !== 'object' || Array.isArray(seed)) {
      throw new TypeError('each seed must be an object');
    }
    const record = /** @type {{artifact_hash?:unknown, content?:unknown}} */ (seed);
    if (typeof record.artifact_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.artifact_hash)) {
      throw new TypeError('seed artifact_hash must be a sha256 digest');
    }
    if (typeof record.content !== 'string' || record.content.length === 0) {
      throw new TypeError('seed content must be a non-empty string');
    }
    const actual = `sha256:${createHash('sha256').update(record.content).digest('hex')}`;
    if (actual !== record.artifact_hash) {
      throw new Error('seed artifact hash mismatch');
    }
    return { artifact_hash: record.artifact_hash, content: record.content };
  });
}

/** @param {string} reason @param {Record<string, unknown>} [extra] */
function diverged(reason, extra = {}) {
  return /** @type {{ok:false, code:string, reason:string, message?:string, changed_paths?:string[]}} */ ({ ok: false, code: TARGET_DIVERGED, reason, ...extra });
}

/**
 * Build a seeded snapshot in a disposable clone. The returned identity can be
 * stored alongside the task's seed_set_hash and used to distinguish a patch
 * relative to the seeded tree from a cumulative base-revision patch.
 *
 * @param {{workspaceRoot:string, baseRevision:string, seeds:Array<{artifact_hash:string, content:string}>, tempRoot?:string}} input
 * @returns {{ok:true, base_revision:string, seed_artifact_hashes:string[], seed_set_hash:string, seeded_tree_hash:string, seeded_snapshot_hash:string, seeded_paths:string[], source_untouched:true} | {ok:false, code:string, reason?:string, message?:string, changed_paths?:string[]}}
 */
export function createSeededBaseline(input) {
  if (typeof input?.baseRevision !== 'string' || input.baseRevision.length === 0) {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'base revision is required' };
  }
  let seeds;
  try {
    seeds = normalizeSeeds(input.seeds);
  } catch (error) {
    return {
      ok: false,
      code: 'SEED_ARTIFACT_INVALID',
      message: error instanceof Error ? error.message : 'invalid seed artifact',
    };
  }
  const initial = captureTargetBaseline({ workspaceRoot: input?.workspaceRoot, touchedPaths: [] });
  if (!initial.ok) return { ok: false, code: TARGET_DIVERGED, reason: 'TARGET_UNAVAILABLE', message: initial.message };
  if (initial.baseline.head !== input.baseRevision) {
    return diverged('HEAD_CHANGED', {
      expected_head: input.baseRevision,
      actual_head: initial.baseline.head,
      message: 'target HEAD changed from the seed base revision',
    });
  }
  if (initial.baseline.touched_status !== '') {
    return diverged('DIRTY_WORKTREE', {
      changed_paths: initial.baseline.touched_status.split('\n').filter(Boolean).map((line) => line.slice(3)),
      message: 'target worktree is dirty; seeded baseline requires a clean base',
    });
  }

  const targetRoot = initial.baseline.workspace_root;
  const parent = typeof input.tempRoot === 'string' && input.tempRoot.length > 0
    ? resolve(input.tempRoot)
    : tmpdir();
  let canonicalParent;
  try {
    if (!statSync(parent).isDirectory()) throw new Error('not a directory');
    canonicalParent = realpathSync(parent);
  } catch {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded baseline temp root is unavailable' };
  }
  if (pathWithin(targetRoot, canonicalParent)) {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded baseline temp root must be outside the target checkout' };
  }

  let stateRoot;
  try {
    stateRoot = mkdtempSync(join(canonicalParent, 'codex-claude-seeded-'));
  } catch {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded baseline directory could not be created' };
  }
  const cleanup = () => {
    try { rmSync(stateRoot, { recursive: true, force: true }); } catch { /* disposable state cleanup is best effort */ }
  };
  const hashes = seeds.map((seed) => seed.artifact_hash);
  const seedSetHash = hashDomain(DOMAIN_TASK_SEED_SET, [...hashes].sort());
  try {
    const clone = createIsolatedClone({
      tasksDir: stateRoot,
      taskId: 'seeded-baseline',
      canonicalRoot: targetRoot,
      baseRevision: input.baseRevision,
      seedPatches: seeds,
    });
    const staged = git(clone.cloneDir, ['add', '-A', '--', '.']);
    if (!staged.ok) return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded clone could not be staged' };
    const tree = git(clone.cloneDir, ['write-tree']);
    if (!tree.ok || !/^[0-9a-f]{40,64}$/.test(tree.stdout.trim())) {
      return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded tree identity could not be recorded' };
    }
    const seededTreeHash = tree.stdout.trim();
    const changed = git(clone.cloneDir, [
      '-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--no-renames', '--no-ext-diff', '--no-color', input.baseRevision, '--', '.',
    ]);
    if (!changed.ok) return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded paths could not be recorded' };
    const seededPaths = changed.stdout.split('\n').map((path) => path.trim()).filter(Boolean).sort();
    const seededSnapshotHash = hashDomain(DOMAIN_SEEDED_SNAPSHOT, {
      base_revision: input.baseRevision,
      seed_set_hash: seedSetHash,
      seeded_tree_hash: seededTreeHash,
    });

    const final = captureTargetBaseline({ workspaceRoot: input.workspaceRoot, touchedPaths: [] });
    if (!final.ok) return { ok: false, code: TARGET_DIVERGED, reason: 'TARGET_UNAVAILABLE', message: final.message };
    if (final.baseline.head !== initial.baseline.head) {
      return diverged('HEAD_CHANGED', {
        expected_head: initial.baseline.head,
        actual_head: final.baseline.head,
        message: 'target HEAD changed while creating the seeded baseline',
      });
    }
    if (final.baseline.touched_status !== initial.baseline.touched_status) {
      return diverged('DIRTY_WORKTREE', {
        changed_paths: final.baseline.touched_status.split('\n').filter(Boolean).map((line) => line.slice(3)),
        message: 'target worktree changed while creating the seeded baseline',
      });
    }
    return {
      ok: true,
      base_revision: input.baseRevision,
      seed_artifact_hashes: hashes,
      seed_set_hash: seedSetHash,
      seeded_tree_hash: seededTreeHash,
      seeded_snapshot_hash: seededSnapshotHash,
      seeded_paths: seededPaths,
      source_untouched: true,
    };
  } catch (error) {
    if (error instanceof CloneRejection) {
      return {
        ok: false,
        code: error.reason === 'SEED_PATCH_INVALID' ? 'SEED_ARTIFACT_INVALID' : 'SEED_BASELINE_FAILED',
        reason: error.reason,
        message: bounded(error.message),
      };
    }
    return {
      ok: false,
      code: 'SEED_BASELINE_FAILED',
      message: error instanceof Error ? bounded(error.message) : 'seeded baseline failed',
    };
  } finally {
    cleanup();
  }
}

/**
 * Prepare a disposable seeded clone for a delta operation. The returned
 * operation owns cleanup; callers must invoke `operation.cleanup()` exactly
 * once before returning to the host.
 * @param {{workspaceRoot:string, baseRevision:string, seeds:Array<{artifact_hash:string, content:string}>, tempRoot?:string}} input
 * @returns {{ok:true, cloneDir:string, cleanup:()=>void, initial:any, targetRoot:string, seeds:Array<{artifact_hash:string, content:string}>, seed_artifact_hashes:string[], seed_set_hash:string, seeded_tree_hash:string, seeded_snapshot_hash:string, seeded_paths:string[]} | {ok:false, code:string, reason?:string, message?:string, changed_paths?:string[]}}
 */
function prepareSeededOperation(input) {
  if (typeof input?.baseRevision !== 'string' || input.baseRevision.length === 0) {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'base revision is required' };
  }
  let seeds;
  try {
    seeds = normalizeSeeds(input.seeds);
  } catch (error) {
    return {
      ok: false,
      code: 'SEED_ARTIFACT_INVALID',
      message: error instanceof Error ? error.message : 'invalid seed artifact',
    };
  }
  const initial = captureTargetBaseline({ workspaceRoot: input?.workspaceRoot, touchedPaths: [] });
  if (!initial.ok) return { ok: false, code: TARGET_DIVERGED, reason: 'TARGET_UNAVAILABLE', message: initial.message };
  if (initial.baseline.head !== input.baseRevision) {
    return diverged('HEAD_CHANGED', {
      expected_head: input.baseRevision,
      actual_head: initial.baseline.head,
      message: 'target HEAD changed from the seed base revision',
    });
  }
  if (initial.baseline.touched_status !== '') {
    return diverged('DIRTY_WORKTREE', {
      changed_paths: initial.baseline.touched_status.split('\n').filter(Boolean).map((line) => line.slice(3)),
      message: 'target worktree is dirty; seeded delta requires a clean base',
    });
  }
  const targetRoot = initial.baseline.workspace_root;
  const parent = typeof input.tempRoot === 'string' && input.tempRoot.length > 0
    ? resolve(input.tempRoot)
    : tmpdir();
  let canonicalParent;
  try {
    if (!statSync(parent).isDirectory()) throw new Error('not a directory');
    canonicalParent = realpathSync(parent);
  } catch {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded baseline temp root is unavailable' };
  }
  if (pathWithin(targetRoot, canonicalParent)) {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded baseline temp root must be outside the target checkout' };
  }
  let stateRoot;
  try {
    stateRoot = mkdtempSync(join(canonicalParent, 'codex-claude-seeded-delta-'));
  } catch {
    return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded baseline directory could not be created' };
  }
  const cleanup = () => {
    try { rmSync(stateRoot, { recursive: true, force: true }); } catch { /* disposable state cleanup is best effort */ }
  };
  const seedArtifactHashes = seeds.map((seed) => seed.artifact_hash);
  const seedSetHash = hashDomain(DOMAIN_TASK_SEED_SET, [...seedArtifactHashes].sort());
  try {
    const clone = createIsolatedClone({
      tasksDir: stateRoot,
      taskId: 'seeded-delta',
      canonicalRoot: targetRoot,
      baseRevision: input.baseRevision,
      seedPatches: seeds,
    });
    const staged = git(clone.cloneDir, ['add', '-A', '--', '.']);
    if (!staged.ok) {
      cleanup();
      return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded clone could not be staged' };
    }
    const tree = git(clone.cloneDir, ['write-tree']);
    if (!tree.ok || !/^[0-9a-f]{40,64}$/.test(tree.stdout.trim())) {
      cleanup();
      return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded tree identity could not be recorded' };
    }
    const seededTreeHash = tree.stdout.trim();
    const changed = git(clone.cloneDir, [
      '-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--no-renames', '--no-ext-diff', '--no-color', input.baseRevision, '--', '.',
    ]);
    if (!changed.ok) {
      cleanup();
      return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'seeded paths could not be recorded' };
    }
    const seededPaths = changed.stdout.split('\n').map((path) => path.trim()).filter(Boolean).sort();
    const seededSnapshotHash = hashDomain(DOMAIN_SEEDED_SNAPSHOT, {
      base_revision: input.baseRevision,
      seed_set_hash: seedSetHash,
      seeded_tree_hash: seededTreeHash,
    });
    return {
      ok: true,
      cloneDir: clone.cloneDir,
      cleanup,
      initial,
      targetRoot,
      seeds,
      seed_artifact_hashes: seedArtifactHashes,
      seed_set_hash: seedSetHash,
      seeded_tree_hash: seededTreeHash,
      seeded_snapshot_hash: seededSnapshotHash,
      seeded_paths: seededPaths,
    };
  } catch (error) {
    cleanup();
    if (error instanceof CloneRejection) {
      return {
        ok: false,
        code: error.reason === 'SEED_PATCH_INVALID' ? 'SEED_ARTIFACT_INVALID' : 'SEED_BASELINE_FAILED',
        reason: error.reason,
        message: bounded(error.message),
      };
    }
    return {
      ok: false,
      code: 'SEED_BASELINE_FAILED',
      message: error instanceof Error ? bounded(error.message) : 'seeded baseline failed',
    };
  }
}

/** @param {{ok:true, initial:any, workspaceRoot:string, targetRoot:string}} operation
 * @returns {{ok:true} | {ok:false, code:string, reason?:string, message?:string, changed_paths?:string[]}}
 */
function targetStillStable(operation) {
  const current = captureTargetBaseline({ workspaceRoot: operation.workspaceRoot, touchedPaths: [] });
  if (!current.ok) return { ok: false, code: TARGET_DIVERGED, reason: 'TARGET_UNAVAILABLE', message: current.message };
  if (current.baseline.head !== operation.initial.baseline.head) {
    return diverged('HEAD_CHANGED', {
      expected_head: operation.initial.baseline.head,
      actual_head: current.baseline.head,
      message: 'target HEAD changed while creating or validating a seeded delta',
    });
  }
  if (current.baseline.touched_status !== operation.initial.baseline.touched_status) {
    return diverged('DIRTY_WORKTREE', {
      changed_paths: current.baseline.touched_status.split('\n').filter(Boolean).map((line) => line.slice(3)),
      message: 'target worktree changed while creating or validating a seeded delta',
    });
  }
  return { ok: true };
}

/**
 * Generate a task-delta patch from a seeded tree to a final tree. `finalPatch`
 * is intentionally relative to the seeded tree (not base_revision); in
 * production the isolated Claude task clone is the source of this patch.
 *
 * @param {{workspaceRoot:string, baseRevision:string, seeds:Array<{artifact_hash:string, content:string}>, finalPatch:string, tempRoot?:string}} input
 * @returns {{ok:true, base_revision:string, seed_artifact_hashes:string[], seed_set_hash:string, seeded_tree_hash:string, seeded_snapshot_hash:string, final_tree_hash:string, final_snapshot_hash:string, task_delta_patch:string, task_delta_hash:string, task_delta_binding_hash:string, seeded_paths:string[], final_paths:string[], source_untouched:true} | {ok:false, code:string, reason?:string, message?:string, changed_paths?:string[]}}
 */
export function createSeededTaskDelta(input) {
  if (typeof input?.finalPatch !== 'string' || input.finalPatch.trim() === '') {
    return { ok: false, code: 'CANDIDATE_INVALID', message: 'final patch is empty' };
  }
  const operation = prepareSeededOperation(input);
  if (!operation.ok) return operation;
  try {
    const checked = git(operation.cloneDir, ['apply', '--check', '-'], input.finalPatch);
    if (!checked.ok) {
      return { ok: false, code: 'CANDIDATE_INVALID', message: `final patch does not apply to seeded tree: ${bounded(checked.stderr)}` };
    }
    const applied = git(operation.cloneDir, ['apply', '-'], input.finalPatch);
    if (!applied.ok) {
      return { ok: false, code: 'CANDIDATE_INVALID', message: `final patch could not be applied: ${bounded(applied.stderr)}` };
    }
    const staged = git(operation.cloneDir, ['add', '-A', '--', '.']);
    if (!staged.ok) return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'final seeded clone could not be staged' };
    const finalTree = git(operation.cloneDir, ['write-tree']);
    if (!finalTree.ok || !/^[0-9a-f]{40,64}$/.test(finalTree.stdout.trim())) {
      return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'final tree identity could not be recorded' };
    }
    const finalTreeHash = finalTree.stdout.trim();
    const delta = git(operation.cloneDir, [
      '-c', 'core.quotepath=false', 'diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-color', operation.seeded_tree_hash, '--', '.',
    ]);
    if (!delta.ok) return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'task delta patch could not be generated' };
    const taskDeltaPatch = delta.stdout;
    const taskDeltaHash = `sha256:${createHash('sha256').update(taskDeltaPatch).digest('hex')}`;
    const finalSnapshotHash = hashDomain(DOMAIN_FINAL_SNAPSHOT, {
      base_revision: input.baseRevision,
      seed_set_hash: operation.seed_set_hash,
      seeded_tree_hash: operation.seeded_tree_hash,
      seeded_snapshot_hash: operation.seeded_snapshot_hash,
      final_tree_hash: finalTreeHash,
    });
    const taskDeltaBindingHash = hashDomain(DOMAIN_TASK_DELTA, {
      base_revision: input.baseRevision,
      seed_set_hash: operation.seed_set_hash,
      seeded_tree_hash: operation.seeded_tree_hash,
      seeded_snapshot_hash: operation.seeded_snapshot_hash,
      final_tree_hash: finalTreeHash,
      final_snapshot_hash: finalSnapshotHash,
      task_delta_hash: taskDeltaHash,
    });
    const finalPaths = git(operation.cloneDir, [
      '-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--no-renames', '--no-ext-diff', '--no-color', operation.seeded_tree_hash, '--', '.',
    ]);
    if (!finalPaths.ok) return { ok: false, code: 'SEED_BASELINE_FAILED', message: 'final seeded paths could not be recorded' };
    const stable = targetStillStable({ ...operation, workspaceRoot: input.workspaceRoot });
    if (!stable.ok) return stable;
    return {
      ok: true,
      base_revision: input.baseRevision,
      seed_artifact_hashes: operation.seed_artifact_hashes,
      seed_set_hash: operation.seed_set_hash,
      seeded_tree_hash: operation.seeded_tree_hash,
      seeded_snapshot_hash: operation.seeded_snapshot_hash,
      final_tree_hash: finalTreeHash,
      final_snapshot_hash: finalSnapshotHash,
      task_delta_patch: taskDeltaPatch,
      task_delta_hash: taskDeltaHash,
      task_delta_binding_hash: taskDeltaBindingHash,
      seeded_paths: operation.seeded_paths,
      final_paths: finalPaths.stdout.split('\n').map((line) => line.trim()).filter(Boolean).sort(),
      source_untouched: true,
    };
  } finally {
    operation.cleanup();
  }
}

/**
 * Rebuild the seeded snapshot and verify a task-delta artifact's complete
 * binding. This is the Codex-side replay gate before applying a delta to a
 * dirty checkout that already contains the exact seed chain.
 *
 * @param {{workspaceRoot:string, baseRevision:string, seeds:Array<{artifact_hash:string, content:string}>, taskDeltaPatch:string, expected:{base_revision:string, seed_set_hash:string, seeded_tree_hash:string, seeded_snapshot_hash:string, final_tree_hash:string, final_snapshot_hash:string, task_delta_hash:string, task_delta_binding_hash?:string}, tempRoot?:string}} input
 */
export function verifySeededTaskDelta(input) {
  if (!input?.expected || typeof input.expected !== 'object') {
    return { ok: false, code: 'SEED_BASELINE_MISMATCH', message: 'expected seeded delta binding is required' };
  }
  const expected = input.expected;
  const generated = createSeededTaskDelta({
    workspaceRoot: input.workspaceRoot,
    baseRevision: input.baseRevision,
    seeds: input.seeds,
    finalPatch: input.taskDeltaPatch,
    tempRoot: input.tempRoot,
  });
  if (!generated.ok) return generated;
  const comparisons = [
    ['base_revision', generated.base_revision, expected.base_revision],
    ['seed_set_hash', generated.seed_set_hash, expected.seed_set_hash],
    ['seeded_tree_hash', generated.seeded_tree_hash, expected.seeded_tree_hash],
    ['seeded_snapshot_hash', generated.seeded_snapshot_hash, expected.seeded_snapshot_hash],
    ['final_tree_hash', generated.final_tree_hash, expected.final_tree_hash],
    ['final_snapshot_hash', generated.final_snapshot_hash, expected.final_snapshot_hash],
    ['task_delta_hash', generated.task_delta_hash, expected.task_delta_hash],
  ];
  if (expected.task_delta_binding_hash !== undefined) {
    comparisons.push(['task_delta_binding_hash', generated.task_delta_binding_hash, expected.task_delta_binding_hash]);
  }
  const mismatch = comparisons.find((entry) => entry[1] !== entry[2]);
  if (mismatch) {
    return {
      ok: false,
      code: 'SEED_BASELINE_MISMATCH',
      message: `seeded delta binding mismatch: ${mismatch[0]}`,
    };
  }
  return { ...generated, verified: true };
}
