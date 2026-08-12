/**
 * R2 isolated task workspace (plan §6).
 *
 * Every managed task works on a private clone under the plugin data
 * directory — never on the Codex checkout. Isolation rules implemented
 * here are hard checks, not discipline:
 *
 *   - `git clone --no-local`: a default local clone hard-links
 *     `.git/objects` and silently shares the object store with the main
 *     repository; that defeats isolation and is forbidden (plan §6 step 3).
 *   - Detached checkout of the exact base revision.
 *   - Submodules, unmaterialized LFS, symlinks and special files reject
 *     clone creation outright (plan §6 step 5).
 *   - `workspace_snapshot_hash` is a merkle hash over the full tree
 *     (excluding `.git/`), computed exactly once at creation; the initial
 *     checkpoint derives from it (plan §6 step 7).
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

import { hashDomain } from './schema/canonical.mjs';
import { parseUnifiedDiff, applyPatchTransaction, PatchRejection } from './patch-transaction.mjs';

export const DOMAIN_WORKSPACE_SNAPSHOT = 'workspace-snapshot';
export const DOMAIN_TASK_SEED_SET = 'task-seed-set';

/** Clone-creation rejection reasons, stable for journal evidence. */
export const CLONE_REJECTION_REASONS = Object.freeze([
  'CLONE_FAILED',
  'CHECKOUT_FAILED',
  'SUBMODULE_PRESENT',
  'LFS_UNMATERIALIZED',
  'SYMLINK_PRESENT',
  'SPECIAL_FILE_PRESENT',
  'SEED_PATCH_INVALID',
]);

export class CloneRejection extends Error {
  /** @param {string} reason @param {string} message */
  constructor(reason, message) {
    super(message);
    this.name = 'CloneRejection';
    if (!CLONE_REJECTION_REASONS.includes(/** @type {any} */ (reason))) {
      throw new Error(`unknown clone rejection reason: ${reason}`);
    }
    this.reason = reason;
  }
}

const GIT_TIMEOUT_MS = 120_000;

/** @param {string[]} args @param {string} cwd @param {string} reason */
function git(args, cwd, reason) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  if (result.status !== 0) {
    throw new CloneRejection(reason, `git ${args[0]} failed: exit ${result.status}`);
  }
  return result.stdout.trim();
}

/**
 * Render the cumulative diff of the clone against the base revision —
 * the candidate.patch artifact (plan §7 step 9). Staging via the index is
 * deliberate: it picks up untracked files without ever committing, and the
 * clone is disposable so index mutation is harmless. `--no-ext-diff` and
 * fixed flags keep output deterministic regardless of user git config.
 * @param {string} cloneDir @param {string} baseRevision @returns {string}
 */
export function renderCumulativePatch(cloneDir, baseRevision) {
  git(['add', '-A', '--', '.'], cloneDir, 'CLONE_FAILED');
  const result = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--cached', '--no-ext-diff', '--no-color', '--full-index', baseRevision, '--', '.'],
    { cwd: cloneDir, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new CloneRejection('CLONE_FAILED', `git diff failed: exit ${result.status}`);
  }
  return result.stdout;
}

/**
 * Render the final clone tree as a patch relative to a previously sealed
 * seeded index tree. The clone is the only checkout mutated (index staging is
 * disposable); callers must persist the returned hash alongside the patch.
 * @param {string} cloneDir @param {string} seededTreeHash @returns {string}
 */
export function renderSeededTaskDeltaPatch(cloneDir, seededTreeHash) {
  git(['add', '-A', '--', '.'], cloneDir, 'CLONE_FAILED');
  // Keep argv construction explicit rather than accepting a shell command.
  const diff = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-color', seededTreeHash, '--', '.'],
    { cwd: cloneDir, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
  );
  if (diff.status !== 0) throw new CloneRejection('CLONE_FAILED', `git seeded delta diff failed: exit ${diff.status}`);
  return diff.stdout;
}

/**
 * Stage a disposable clone and return its current Git index tree identity.
 * @param {string} cloneDir @returns {string}
 */
export function currentIndexTreeHash(cloneDir) {
  git(['add', '-A', '--', '.'], cloneDir, 'CLONE_FAILED');
  return git(['write-tree'], cloneDir, 'CLONE_FAILED');
}

/**
 * Walk the clone (excluding `.git/`) and verify only regular files exist.
 * @param {string} cloneDir @returns {string[]} sorted repo-relative paths
 */
function collectRegularFiles(cloneDir) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} dir @param {string} prefix */
  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new CloneRejection('SYMLINK_PRESENT', `clone contains a symlink: ${rel}`);
      }
      if (entry.isDirectory()) {
        if (entry.name === '.git') continue;
        walk(abs, rel);
        continue;
      }
      if (!entry.isFile()) {
        throw new CloneRejection('SPECIAL_FILE_PRESENT', `clone contains a non-regular file: ${rel}`);
      }
      // Dirent types can lie on some filesystems; lstat is authoritative.
      if (!lstatSync(abs).isFile()) {
        throw new CloneRejection('SPECIAL_FILE_PRESENT', `clone contains a non-regular file: ${rel}`);
      }
      files.push(rel);
    }
  }
  walk(cloneDir, '');
  return files.sort();
}

/**
 * One-shot merkle hash over the full clone tree. Only ever computed at
 * creation; steady-state checkpoint updates are incremental (plan §5.2).
 * @param {string} cloneDir @param {string[]} files
 */
function computeSnapshotHash(cloneDir, files) {
  const entries = files.map((path) => ({
    path,
    content_hash: `sha256:${createHash('sha256').update(readFileSync(join(cloneDir, path))).digest('hex')}`,
  }));
  return hashDomain(DOMAIN_WORKSPACE_SNAPSHOT, entries);
}

/**
 * Create the isolated clone for a task.
 * @param {object} input
 * @param {string} input.tasksDir - plugin-data tasks directory
 * @param {string} input.taskId
 * @param {string} input.canonicalRoot - trusted, realpath'd source repo
 * @param {string} input.baseRevision - full commit SHA
 * @param {Array<{artifact_hash:string, content:string}>} [input.seedPatches] - hash-verified seed patches, applied in order before the snapshot (plan §6 step 6)
 * @returns {{cloneDir:string, snapshotHash:string, seededTreeHash:string, seedSetHash:string, fileCount:number}}
 */
export function createIsolatedClone({ tasksDir, taskId, canonicalRoot, baseRevision, seedPatches = [] }) {
  const taskDir = resolve(tasksDir, taskId);
  const cloneDir = resolve(taskDir, 'clone');
  if (existsSync(cloneDir)) {
    throw new CloneRejection('CLONE_FAILED', `clone directory already exists: ${taskId}`);
  }

  // --no-local is the isolation boundary: it forces a real object copy
  // instead of hard-linking the source repository's object store.
  git(['clone', '--no-local', '--quiet', canonicalRoot, cloneDir], tasksDir, 'CLONE_FAILED');
  git(['checkout', '--quiet', '--detach', baseRevision], cloneDir, 'CHECKOUT_FAILED');

  if (existsSync(join(cloneDir, '.gitmodules'))) {
    throw new CloneRejection('SUBMODULE_PRESENT', 'clone contains .gitmodules; submodules are not supported');
  }
  const attributesPath = join(cloneDir, '.gitattributes');
  if (existsSync(attributesPath) && readFileSync(attributesPath, 'utf8').includes('filter=lfs')) {
    throw new CloneRejection('LFS_UNMATERIALIZED', 'clone uses git LFS; unmaterialized objects are not supported');
  }

  // Plan §6 step 6: seed patches are Codex-supplied, hash-bound inputs.
  // They are applied (zero-fuzz, in order) BEFORE the snapshot so the
  // sealed snapshot covers the seeded tree, not the bare base revision.
  // Seed targets are trusted upstream artifacts, so the allowed_paths gate
  // does not apply — the artifact_hash binding is the authorization.
  for (const seed of seedPatches) {
    try {
      const parsed = parseUnifiedDiff(seed.content);
      applyPatchTransaction({ cloneDir, files: parsed, authorizePath: () => true, workDir: resolve(taskDir, 'seed-tmp') });
    } catch (error) {
      if (error instanceof PatchRejection) {
        throw new CloneRejection('SEED_PATCH_INVALID', `seed patch ${seed.artifact_hash} rejected: ${error.code} — ${error.message}`);
      }
      throw error;
    }
  }

  const files = collectRegularFiles(cloneDir);
  const snapshotHash = computeSnapshotHash(cloneDir, files);
  // Seal the exact index tree after hash-bound seeds are applied. Staging is
  // confined to the disposable clone and lets the later turn loop render a
  // seeded→final delta without guessing which bytes belonged to the seed.
  git(['add', '-A', '--', '.'], cloneDir, 'CLONE_FAILED');
  const seededTreeHash = git(['write-tree'], cloneDir, 'CLONE_FAILED');
  const seedArtifactHashes = seedPatches.map((seed) => seed.artifact_hash);
  const seedSetHash = hashDomain(DOMAIN_TASK_SEED_SET, [...seedArtifactHashes].sort());
  if (seedPatches.length > 0) {
    mkdirSync(join(taskDir, 'artifacts'), { recursive: true });
    writeFileSync(
      join(taskDir, 'artifacts', 'seeded-baseline.json'),
      JSON.stringify({
        schema_version: 1,
        base_revision: baseRevision,
        seed_artifact_hashes: seedArtifactHashes,
        seed_set_hash: seedSetHash,
        seeded_tree_hash: seededTreeHash,
        seeded_snapshot_hash: snapshotHash,
      }, null, 2),
      'utf8',
    );
  }
  return { cloneDir, snapshotHash, seededTreeHash, seedSetHash, fileCount: files.length };
}
