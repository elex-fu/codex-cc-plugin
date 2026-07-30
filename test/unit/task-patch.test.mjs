import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-patch-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src/auth'), { recursive: true });
  mkdirSync(join(dir, 'test/auth'), { recursive: true });
  writeFileSync(join(dir, 'src/auth/service.ts'), 'export function login() { return true; }\nexport const version = 1;\n');
  writeFileSync(join(dir, 'test/auth/service.test.ts'), 'import { login } from "../../src/auth/service";\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

function specFor(repo, overrides = {}) {
  return {
    task_key: 'patch-login',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Bump the auth version.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/**'],
    read_paths: ['src/auth/**', 'test/auth/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Version bumped.' }],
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

const GOOD_PATCH = [
  'diff --git a/src/auth/service.ts b/src/auth/service.ts',
  '--- a/src/auth/service.ts',
  '+++ b/src/auth/service.ts',
  '@@ -1,2 +1,2 @@',
  ' export function login() { return true; }',
  '-export const version = 1;',
  '+export const version = 2;',
  '',
].join('\n');

function makeContext(modelFactory) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-patch-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks'), modelFactory });
  return { ledger, handlers, stateRoot };
}

let counter = 0;
function batchOf(taskId, checkpoint, tag, actions) {
  counter += 1;
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: `bat_${tag}${String(counter).padStart(7, '0')}`,
    expected_checkpoint: checkpoint,
    actions: actions.map((action, index) => ({
      schema_version: 1,
      task_id: taskId,
      action_id: `act_${tag}${String(counter).padStart(7, '0')}${index}`,
      reason: 'test',
      ...action,
    })),
  });
}

function readAction(path = 'src/auth/service.ts') {
  return { type: 'read', arguments: { path } };
}

function patchAction(patch) {
  return { type: 'apply_patch', arguments: { format: 'unified_diff', patch } };
}

function finishAction(evidenceHash) {
  return {
    type: 'finish',
    arguments: {
      summary: 'Version bumped.',
      acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash }],
      known_risks: [],
    },
  };
}

/** Any recorded action result hash satisfies the finish evidence binding. */
function evidenceHash(ledger, taskId) {
  const hashes = [...ledger.listActionResultHashes(taskId)];
  return hashes[hashes.length - 1];
}

function scriptedModel(turns) {
  let index = 0;
  return async () => {
    const turn = turns[Math.min(index, turns.length - 1)];
    index += 1;
    return typeof turn === 'function' ? turn() : turn;
  };
}

function cloneFile(ctx, taskId, path) {
  return readFileSync(join(ctx.stateRoot, 'tasks', taskId, 'clone', path), 'utf8');
}

function artifactExists(ctx, taskId, name) {
  return existsSync(join(ctx.stateRoot, 'tasks', taskId, 'artifacts', name));
}

test('patch_only: read → patch → finish produces a bound candidate patch', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const ctx = makeContext(async () => scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(GOOD_PATCH)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]));
  const created = ctx.handlers.createTask(specFor(repo));
  assert.equal(created.isError, false);
  taskId = /** @type {string} */ (created.body.task_id);

  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  assert.equal(run.body.run_outcome, 'awaiting_review');

  // Clone received the patch; the source workspace did not.
  assert.match(cloneFile(ctx, taskId, 'src/auth/service.ts'), /version = 2/);
  assert.match(readFileSync(join(repo.dir, 'src/auth/service.ts'), 'utf8'), /version = 1/);

  // Manifest + checkpoint bound in the ledger.
  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);
  const manifest = JSON.parse(readFileSync(join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'manifest.json'), 'utf8'));
  assert.match(manifest['src/auth/service.ts'], /^sha256:[0-9a-f]{64}$/);

  // Immutable artifacts: per-action patch and cumulative candidate.patch.
  assert.equal(artifactExists(ctx, taskId, 'candidate.patch'), true);
  const candidate = readFileSync(join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'candidate.patch'), 'utf8');
  assert.match(candidate, /-export const version = 1;/);
  assert.match(candidate, /\+export const version = 2;/);

  const result = ctx.handlers.taskResult({ task_id: taskId });
  const bundle = /** @type {Record<string, any>} */ (result.body.candidate);
  assert.equal(bundle.artifact_type, 'candidate_patch_v1');
  assert.match(bundle.patch, /version = 2/);
  assert.match(bundle.patch_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(bundle.changed_file_manifest_hash, task.changed_file_manifest_hash);
  ctx.ledger.close();
});

test('zero-fuzz mismatch rejects the batch with an unchanged checkpoint and untouched clone', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const drifted = GOOD_PATCH.replace('export const version = 1;', 'export const version = 99;');
  const ctx = makeContext(async () => scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'r', [readAction()]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(drifted)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]));
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);

  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  assert.equal(run.body.run_outcome, 'awaiting_review');
  // The patch batch was rejected; only the read and finish committed.
  const actions = ctx.ledger.listActions(taskId);
  assert.equal(actions.some((a) => JSON.parse(/** @type {string} */ (a.result_json))?.changed_files !== undefined), false);
  assert.match(cloneFile(ctx, taskId, 'src/auth/service.ts'), /version = 1/);
  assert.equal(artifactExists(ctx, taskId, 'candidate.patch'), false);
  ctx.ledger.close();
});

test('patch outside allowed_paths fails closed; plan_only cannot apply patches at all', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const escapePatch = GOOD_PATCH.replaceAll('src/auth/service.ts', 'src/auth/../../package.json');
  const ctx = makeContext(async () => scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'r', [readAction()]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(escapePatch)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]));
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  assert.equal(artifactExists(ctx, taskId, 'candidate.patch'), false);
  ctx.ledger.close();

  // plan_only must not accept apply_patch at all.
  const repo2 = makeRepo();
  let taskId2 = '';
  const ctx2 = makeContext(async () => scriptedModel([
    () => batchOf(taskId2, ctx2.ledger.getTask(taskId2).current_checkpoint, 'r', [readAction()]),
    () => batchOf(taskId2, ctx2.ledger.getTask(taskId2).current_checkpoint, 'p', [patchAction(GOOD_PATCH)]),
    () => batchOf(taskId2, ctx2.ledger.getTask(taskId2).current_checkpoint, 'f', [finishAction(evidenceHash(ctx2.ledger, taskId2))]),
  ]));
  const created2 = ctx2.handlers.createTask(specFor(repo2, { task_key: 'plan-gate', profile: 'plan_only', allowed_paths: [] }));
  taskId2 = /** @type {string} */ (created2.body.task_id);
  const run2 = await ctx2.handlers.runTask({ task_id: taskId2 });
  assert.equal(run2.isError, false);
  assert.match(cloneFile(ctx2, taskId2, 'src/auth/service.ts'), /version = 1/);
  ctx2.ledger.close();
});

test('apply_patch with a sibling action is rejected (sole-action rule)', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const ctx = makeContext(async () => scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'r', [readAction()]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'm', [
      readAction(),
      patchAction(GOOD_PATCH),
    ]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]));
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  assert.match(cloneFile(ctx, taskId, 'src/auth/service.ts'), /version = 1/);
  ctx.ledger.close();
});

test('modifying an existing test file pauses at the §4.3 control point', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const testPatch = [
    'diff --git a/test/auth/service.test.ts b/test/auth/service.test.ts',
    '--- a/test/auth/service.test.ts',
    '+++ b/test/auth/service.test.ts',
    '@@ -1,1 +1,2 @@',
    ' import { login } from "../../src/auth/service";',
    '+// changed assertion',
    '',
  ].join('\n');
  const ctx = makeContext(async () => scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(testPatch)]),
  ]));
  const created = ctx.handlers.createTask(specFor(repo, { allowed_paths: ['src/auth/**', 'test/auth/**'] }));
  taskId = /** @type {string} */ (created.body.task_id);

  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  assert.equal(run.body.run_outcome, 'blocked');
  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(task.state, 'blocked');
  // Nothing applied, nothing journaled as a patch; pending batch persisted.
  assert.doesNotMatch(cloneFile(ctx, taskId, 'test/auth/service.test.ts'), /changed assertion/);
  assert.equal(artifactExists(ctx, taskId, 'pending-patch.json'), true);
  assert.equal(artifactExists(ctx, taskId, 'candidate.patch'), false);
  assert.equal(ctx.ledger.listActions(taskId).length, 0);
  ctx.ledger.close();
});

test('max_changed_files budget is enforced across patches', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const newFilePatch = (name, constant) => [
    `diff --git a/src/auth/${name} b/src/auth/${name}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/src/auth/${name}`,
    '@@ -0,0 +1,1 @@',
    `+export const ${constant} = true;`,
    '',
  ].join('\n');
  const ctx = makeContext(async () => scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'a', [patchAction(newFilePatch('one.ts', 'one'))]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'b', [patchAction(newFilePatch('two.ts', 'two'))]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]));
  const created = ctx.handlers.createTask(specFor(repo, { budgets: { ...specFor(repo).budgets, max_changed_files: 1 } }));
  taskId = /** @type {string} */ (created.body.task_id);
  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  assert.equal(existsSync(join(ctx.stateRoot, 'tasks', taskId, 'clone', 'src/auth/one.ts')), true);
  assert.equal(existsSync(join(ctx.stateRoot, 'tasks', taskId, 'clone', 'src/auth/two.ts')), false);
  ctx.ledger.close();
});

test('patch batch replay is idempotent and does not re-apply', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  let originalPatchBatch = '';
  const ctx = makeContext(async () => scriptedModel([
    () => {
      originalPatchBatch = batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(GOOD_PATCH)]);
      return originalPatchBatch;
    },
    () => originalPatchBatch, // byte-identical retry
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]));
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  const patchActions = ctx.ledger.listActions(taskId).filter((a) => JSON.parse(/** @type {string} */ (a.result_json))?.changed_files !== undefined);
  assert.equal(patchActions.length, 1);
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);
  ctx.ledger.close();
});
