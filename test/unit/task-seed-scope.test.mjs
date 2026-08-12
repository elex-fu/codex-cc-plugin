import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger, writeScopesOverlap } from '../../mcp/task-tools.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-seed-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src/auth'), { recursive: true });
  writeFileSync(join(dir, 'src/auth/service.ts'), 'export function login() { return true; }\nexport const version = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

function specFor(repo, overrides = {}) {
  return {
    task_key: 'seeded-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Work on top of the seed.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/**'],
    read_paths: ['src/auth/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Done.' }],
    command_ids: [],
    budgets: {
      max_turns: 10,
      max_actions: 50,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1,
      max_changed_files: 4,
      max_patch_bytes: 262_144,
    },
    depends_on: [],
    seed_patches: [],
    ...overrides,
  };
}

const SEED_PATCH = [
  'diff --git a/src/auth/service.ts b/src/auth/service.ts',
  '--- a/src/auth/service.ts',
  '+++ b/src/auth/service.ts',
  '@@ -1,2 +1,3 @@',
  ' export function login() { return true; }',
  ' export const version = 1;',
  '+export const seeded = true;',
  '',
].join('\n');

function sha256(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function makeContext() {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-seed-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks'), modelFactory: async () => null });
  return { ledger, handlers, stateRoot };
}

function readThenFinishFactory(ctx, currentTaskId) {
  let turn = 0;
  return async () => async () => {
    turn += 1;
    const task = ctx.ledger.getTask(currentTaskId);
    const batchId = `bat_inline${String(turn).padStart(7, '0')}`;
    const actionId = `act_inline${String(turn).padStart(7, '0')}`;
    const action = turn === 1
      ? {
          schema_version: 1,
          task_id: currentTaskId,
          action_id: actionId,
          reason: 'verify task-owned inline seed after reprovision',
          type: 'read',
          arguments: { path: 'src/auth/service.ts' },
        }
      : {
          schema_version: 1,
          task_id: currentTaskId,
          action_id: actionId,
          reason: 'finish inline seed reprovision contract',
          type: 'finish',
          arguments: {
            summary: 'inline seed reprovisioned',
            acceptance_coverage: [{
              criterion_id: 'AC-1',
              evidence_hash: [...ctx.ledger.listActionResultHashes(currentTaskId)].pop(),
            }],
            known_risks: [],
          },
        };
    return JSON.stringify({
      schema_version: 1,
      task_id: currentTaskId,
      batch_id: batchId,
      expected_checkpoint: task.current_checkpoint,
      actions: [action],
    });
  };
}

test('writeScopesOverlap is conservative and symmetric', () => {
  assert.equal(writeScopesOverlap(['src/**'], ['src/auth/**']), true);
  assert.equal(writeScopesOverlap(['src/auth/**'], ['src/**']), true);
  assert.equal(writeScopesOverlap(['src/auth/**'], ['src/auth/**']), true);
  assert.equal(writeScopesOverlap(['src/auth/**'], ['src/billing/**']), false);
  assert.equal(writeScopesOverlap(['src/auth/**'], ['test/**']), false);
  assert.equal(writeScopesOverlap(['*'], ['src/auth/**']), true); // unknown → overlap
  assert.equal(writeScopesOverlap([], ['src/**']), false);
});

test('seed patch is hash-verified, applied before the snapshot and sealed', skip, () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'seed.patch'), SEED_PATCH);
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo, {
    seed_patches: [{ artifact_hash: sha256(SEED_PATCH), patch_path: 'seed.patch' }],
  }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {string} */ (created.body.task_id);

  // Seeded content is in the clone and covered by the sealed snapshot.
  const cloneFile = readFileSync(join(ctx.stateRoot, 'tasks', taskId, 'clone', 'src/auth/service.ts'), 'utf8');
  assert.match(cloneFile, /seeded = true/);
  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.notEqual(task.workspace_snapshot_hash, null);
  assert.deepEqual(JSON.parse(task.seed_artifact_hashes), [sha256(SEED_PATCH)]);
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);
  // The source repo stays untouched even though the seed file lives there.
  assert.match(readFileSync(join(repo.dir, 'src/auth/service.ts'), 'utf8'), /version = 1;\n$/);
  ctx.ledger.close();
});

test('inline seed is task-owned, applied to the clone, and absent from the persisted TaskSpec', skip, () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const targetStatusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: repo.dir, encoding: 'utf8' });
  const seedHash = sha256(SEED_PATCH);
  const created = ctx.handlers.createTask(specFor(repo, {
    task_key: 'inline-seeded-task',
    seed_patches: [{ artifact_hash: seedHash, content: SEED_PATCH }],
  }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {string} */ (created.body.task_id);
  const taskDir = join(ctx.stateRoot, 'tasks', taskId);
  const taskOwnedSeed = join(taskDir, 'artifacts', 'seed-inputs', `${seedHash.slice('sha256:'.length)}.patch`);
  assert.equal(readFileSync(taskOwnedSeed, 'utf8'), SEED_PATCH);
  assert.match(readFileSync(join(taskDir, 'clone', 'src/auth/service.ts'), 'utf8'), /seeded = true/);

  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  const persistedSpec = JSON.parse(task.task_spec_json);
  assert.deepEqual(persistedSpec.seed_patches, [{ artifact_hash: seedHash, patch_path: `artifacts/seed-inputs/${seedHash.slice('sha256:'.length)}.patch` }]);
  assert.doesNotMatch(task.task_spec_json, /export const seeded = true/);
  assert.doesNotMatch(JSON.stringify(created.body), /export const seeded = true/);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo.dir, encoding: 'utf8' }), targetStatusBefore);
  assert.match(readFileSync(join(repo.dir, 'src/auth/service.ts'), 'utf8'), /version = 1;\n$/);
  ctx.ledger.close();
});

test('seed hash mismatch and inapplicable seed both fail closed', skip, () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'seed.patch'), SEED_PATCH);
  const ctx = makeContext();

  const mismatch = ctx.handlers.createTask(specFor(repo, {
    task_key: 'bad-hash',
    seed_patches: [{ artifact_hash: sha256('different content'), patch_path: 'seed.patch' }],
  }));
  assert.equal(mismatch.isError, true);
  assert.equal(/** @type {any} */ (mismatch.body).error.code, 'SEED_ARTIFACT_INVALID');

  const drifted = SEED_PATCH.replace('export const version = 1;', 'export const version = 42;');
  writeFileSync(join(repo.dir, 'drifted.patch'), drifted);
  const inapplicable = ctx.handlers.createTask(specFor(repo, {
    task_key: 'drifted-seed',
    seed_patches: [{ artifact_hash: sha256(drifted), patch_path: 'drifted.patch' }],
  }));
  assert.equal(inapplicable.isError, true);
  assert.equal(/** @type {any} */ (inapplicable.body).error.code, 'SEED_ARTIFACT_INVALID');
  ctx.ledger.close();
});

test('parallel tasks with intersecting write scopes get TASK_SCOPE_CONFLICT', skip, () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const first = ctx.handlers.createTask(specFor(repo, { task_key: 'task-a', allowed_paths: ['src/auth/**'] }));
  assert.equal(first.isError, false);

  const overlapping = ctx.handlers.createTask(specFor(repo, { task_key: 'task-b', allowed_paths: ['src/**'] }));
  assert.equal(overlapping.isError, true);
  assert.equal(/** @type {any} */ (overlapping.body).error.code, 'TASK_SCOPE_CONFLICT');

  const disjoint = ctx.handlers.createTask(specFor(repo, { task_key: 'task-c', allowed_paths: ['src/billing/**'] }));
  assert.equal(disjoint.isError, false, JSON.stringify(disjoint.body));

  // Cancelling the first task frees its scope.
  const cancel = ctx.handlers.taskCancel({ task_id: /** @type {string} */ (first.body.task_id) });
  assert.equal(cancel.isError, false);
  const afterCancel = ctx.handlers.createTask(specFor(repo, { task_key: 'task-d', allowed_paths: ['src/auth/**'] }));
  assert.equal(afterCancel.isError, false, JSON.stringify(afterCancel.body));

  // Idempotent re-create of an existing task is replay, not conflict.
  const replay = ctx.handlers.createTask(specFor(repo, { task_key: 'task-c', allowed_paths: ['src/billing/**'] }));
  assert.equal(replay.isError, false);
  assert.equal(replay.body.status, 'existing');
  ctx.ledger.close();
});

test('clone reprovision after data loss re-applies the seed chain; unverifiable seeds fail closed', skip, async () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'seed.patch'), SEED_PATCH);
  const ctx = makeContext();
  let counter = 0;
  const batchOf = (taskId, tag, actions) => {
    counter += 1;
    return JSON.stringify({
      schema_version: 1,
      task_id: taskId,
      batch_id: `bat_${tag}${String(counter).padStart(7, '0')}`,
      expected_checkpoint: ctx.ledger.getTask(taskId).current_checkpoint,
      actions: actions.map((action, index) => ({
        schema_version: 1,
        task_id: taskId,
        action_id: `act_${tag}${String(counter).padStart(7, '0')}${index}`,
        reason: 'seed-reprovision-test',
        ...action,
      })),
    });
  };
  const handlers = createTaskToolHandlers({
    ledger: ctx.ledger,
    tasksDir: join(ctx.stateRoot, 'tasks'),
    modelFactory: async () => async () => {
      const taskId = currentTaskId;
      if (counter === 0) {
        return batchOf(taskId, 'r', [{ type: 'read', arguments: { path: 'src/auth/service.ts' } }]);
      }
      return batchOf(taskId, 'f', [{
        type: 'finish',
        arguments: {
          summary: 'done',
          acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: [...ctx.ledger.listActionResultHashes(taskId)].pop() }],
          known_risks: [],
        },
      }]);
    },
  });
  let currentTaskId = '';
  const created = handlers.createTask(specFor(repo, {
    seed_patches: [{ artifact_hash: sha256(SEED_PATCH), patch_path: 'seed.patch' }],
  }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  currentTaskId = /** @type {string} */ (created.body.task_id);
  const snapshotSealed = /** @type {Record<string, any>} */ (ctx.ledger.getTask(currentTaskId)).workspace_snapshot_hash;

  // Data loss: the clone is gone; the ledger row (and its seal) survives.
  rmSync(join(ctx.stateRoot, 'tasks', currentTaskId, 'clone'), { recursive: true, force: true });
  const run = await handlers.runTask({ task_id: currentTaskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');
  // The rebuilt clone carries the seed and matches the ORIGINAL seal.
  const rebuilt = readFileSync(join(ctx.stateRoot, 'tasks', currentTaskId, 'clone', 'src/auth/service.ts'), 'utf8');
  assert.match(rebuilt, /seeded = true/);
  assert.equal(/** @type {Record<string, any>} */ (ctx.ledger.getTask(currentTaskId)).workspace_snapshot_hash, snapshotSealed);

  // If the seed artifact itself is no longer verifiable, reprovision
  // fails closed instead of rebuilding a divergent workspace. (Disjoint
  // write scope: the first task is still active with src/auth/**.)
  const second = handlers.createTask(specFor(repo, {
    task_key: 'seeded-task-2',
    allowed_paths: ['src/billing/**'],
    seed_patches: [{ artifact_hash: sha256(SEED_PATCH), patch_path: 'seed.patch' }],
  }));
  assert.equal(second.isError, false, JSON.stringify(second.body));
  currentTaskId = /** @type {string} */ (second.body.task_id);
  rmSync(join(ctx.stateRoot, 'tasks', currentTaskId, 'clone'), { recursive: true, force: true });
  rmSync(join(repo.dir, 'seed.patch'));
  const lost = await handlers.runTask({ task_id: currentTaskId });
  assert.equal(/** @type {any} */ (lost.body).error.code, 'SEED_ARTIFACT_INVALID');
  ctx.ledger.close();
});

test('clone reprovision uses the task-owned inline seed after the target checkout remains unchanged', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const seedHash = sha256(SEED_PATCH);
  const created = ctx.handlers.createTask(specFor(repo, {
    task_key: 'inline-reprovision',
    seed_patches: [{ artifact_hash: seedHash, content: SEED_PATCH }],
  }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {string} */ (created.body.task_id);
  const taskDir = join(ctx.stateRoot, 'tasks', taskId);
  const snapshotSealed = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)).workspace_snapshot_hash;
  const targetStatusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: repo.dir, encoding: 'utf8' });
  rmSync(join(taskDir, 'clone'), { recursive: true, force: true });

  const handlers = createTaskToolHandlers({
    ledger: ctx.ledger,
    tasksDir: join(ctx.stateRoot, 'tasks'),
    modelFactory: readThenFinishFactory(ctx, taskId),
  });
  const run = await handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');
  assert.match(readFileSync(join(taskDir, 'clone', 'src/auth/service.ts'), 'utf8'), /seeded = true/);
  assert.equal(/** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)).workspace_snapshot_hash, snapshotSealed);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo.dir, encoding: 'utf8' }), targetStatusBefore);
  ctx.ledger.close();
});

test('clone reprovision rejects a tampered task-owned inline seed before creating a clone', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const seedHash = sha256(SEED_PATCH);
  const created = ctx.handlers.createTask(specFor(repo, {
    task_key: 'inline-reprovision-mismatch',
    seed_patches: [{ artifact_hash: seedHash, content: SEED_PATCH }],
  }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {string} */ (created.body.task_id);
  const taskDir = join(ctx.stateRoot, 'tasks', taskId);
  rmSync(join(taskDir, 'clone'), { recursive: true, force: true });
  writeFileSync(join(taskDir, 'artifacts', 'seed-inputs', `${seedHash.slice('sha256:'.length)}.patch`), `${SEED_PATCH}\n# tampered`);

  const handlers = createTaskToolHandlers({
    ledger: ctx.ledger,
    tasksDir: join(ctx.stateRoot, 'tasks'),
    modelFactory: async () => async () => {
      throw new Error('the model must not run after seed hash mismatch');
    },
  });
  const lost = await handlers.runTask({ task_id: taskId });
  assert.equal(lost.isError, true);
  assert.equal(/** @type {any} */ (lost.body).error.code, 'SEED_ARTIFACT_INVALID');
  assert.equal(existsSync(join(taskDir, 'clone')), false);
  assert.equal(/** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)).state, 'created');
  ctx.ledger.close();
});

test('same task_key on a DIFFERENT seed chain is not skipped by the scope check (plan §12.1 identity)', skip, () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'seed.patch'), SEED_PATCH);
  const ctx = makeContext();
  const seedless = ctx.handlers.createTask(specFor(repo, { task_key: 'chain', allowed_paths: ['src/auth/**'] }));
  assert.equal(seedless.isError, false, JSON.stringify(seedless.body));

  // Same key/base but a different seed set = a different task (plan §12.1).
  // Its overlapping write scope must still conflict — the idempotent-replay
  // skip must not swallow it.
  const seeded = ctx.handlers.createTask(specFor(repo, {
    task_key: 'chain',
    allowed_paths: ['src/auth/**'],
    seed_patches: [{ artifact_hash: sha256(SEED_PATCH), patch_path: 'seed.patch' }],
  }));
  assert.equal(seeded.isError, true);
  assert.equal(/** @type {any} */ (seeded.body).error.code, 'TASK_SCOPE_CONFLICT');

  // With a disjoint scope the same-key seeded task creates fine.
  const disjointSeeded = ctx.handlers.createTask(specFor(repo, {
    task_key: 'chain',
    allowed_paths: ['src/billing/**'],
    read_paths: ['src/auth/**', 'src/billing/**'],
    seed_patches: [{ artifact_hash: sha256(SEED_PATCH), patch_path: 'seed.patch' }],
  }));
  assert.equal(disjointSeeded.isError, false, JSON.stringify(disjointSeeded.body));
  assert.notEqual(disjointSeeded.body.task_id, seedless.body.task_id);
  ctx.ledger.close();
});
