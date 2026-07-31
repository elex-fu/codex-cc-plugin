import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';
import { ModelTurnError } from '../../mcp/task-model.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-run-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src/auth'), { recursive: true });
  writeFileSync(join(dir, 'src/auth/service.ts'), 'export function login() { return true; }\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

function specFor(repo, overrides = {}) {
  return {
    task_key: 'inspect-login',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Confirm where login succeeds.',
    profile: 'plan_only',
    allowed_paths: [],
    read_paths: ['src/auth/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Login entry point located.' }],
    command_ids: [],
    budgets: {
      max_turns: 10,
      max_actions: 50,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1,
      max_changed_files: 8,
      max_patch_bytes: 262_144,
    },
    depends_on: [],
    seed_patches: [],
    ...overrides,
  };
}

function makeContext(modelFactory) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-run-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks'), modelFactory });
  return { ledger, handlers, stateRoot };
}

let counter = 0;
function scriptedModel(ledger, taskId, turns) {
  let index = 0;
  return async () => {
    const turn = turns[Math.min(index, turns.length - 1)];
    index += 1;
    return typeof turn === 'function' ? turn() : turn;
  };
}

function readBatch(ledger, taskId, path = 'src/auth/service.ts') {
  counter += 1;
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: `bat_r${String(counter).padStart(7, '0')}`,
    expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
    actions: [{
      schema_version: 1,
      task_id: taskId,
      action_id: `act_r${String(counter).padStart(7, '0')}`,
      type: 'read',
      arguments: { path },
      reason: 'inspect login',
    }],
  });
}

function finishBatch(ledger, taskId, evidenceHash) {
  counter += 1;
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: `bat_f${String(counter).padStart(7, '0')}`,
    expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
    actions: [{
      schema_version: 1,
      task_id: taskId,
      action_id: `act_f${String(counter).padStart(7, '0')}`,
      type: 'finish',
      arguments: {
        summary: 'Login entry point confirmed.',
        acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash }],
        known_risks: [],
      },
      reason: 'done',
    }],
  });
}

test('run drives the task to awaiting_review and result exposes the analysis bundle', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const ctx = makeContext(async () => scriptedModel(null, taskId, [
    () => readBatch(ctx.ledger, taskId),
    () => {
      // The finish claim binds to the read batch's recorded result hash.
      const batch = ctx.ledger.getBatch(taskId, `bat_r${String(counter).padStart(7, '0')}`);
      const hash = JSON.parse(/** @type {string} */ (batch.result_json))[0].result_hash;
      return finishBatch(ctx.ledger, taskId, hash);
    },
  ]));

  const created = ctx.handlers.createTask(specFor(repo));
  assert.equal(created.isError, false);
  taskId = /** @type {string} */ (created.body.task_id);

  const run = await ctx.handlers.runTask({ task_id: taskId, expected_checkpoint: created.body.current_checkpoint });
  assert.equal(run.isError, false);
  assert.equal(run.body.run_outcome, 'awaiting_review');
  assert.equal(run.body.state, 'awaiting_review');

  const result = ctx.handlers.taskResult({ task_id: taskId });
  assert.equal(result.isError, false);
  const candidate = /** @type {Record<string, any>} */ (result.body.candidate);
  assert.equal(candidate.artifact_type, 'analysis_bundle_v1');
  assert.equal(candidate.summary, 'Login entry point confirmed.');
  assert.deepEqual(candidate.acceptance_coverage.map((/** @type {any} */ c) => c.criterion_id), ['AC-1']);
  assert.match(candidate.journal_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(candidate.usage.turns, 2);
  ctx.ledger.close();
});

test('source workspace stays byte-identical through create and run', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const ctx = makeContext(async () => scriptedModel(null, taskId, [
    () => readBatch(ctx.ledger, taskId),
    () => {
      const batch = ctx.ledger.getBatch(taskId, `bat_r${String(counter).padStart(7, '0')}`);
      const hash = JSON.parse(/** @type {string} */ (batch.result_json))[0].result_hash;
      return finishBatch(ctx.ledger, taskId, hash);
    },
  ]));
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  await ctx.handlers.runTask({ task_id: taskId });

  const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  assert.equal(status, '');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  assert.equal(head, repo.baseRevision);
  ctx.ledger.close();
});

test('run enforces OCC, state gates and model availability', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext(async () => null); // model unavailable
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);

  const unknown = await ctx.handlers.runTask({ task_id: `task_${'x'.repeat(16)}` });
  assert.equal(/** @type {any} */ (unknown.body).error.code, 'TASK_NOT_FOUND');

  const stale = await ctx.handlers.runTask({ task_id: taskId, expected_checkpoint: `sha256:${'0'.repeat(64)}` });
  assert.equal(/** @type {any} */ (stale.body).error.code, 'STALE_CHECKPOINT');

  const unavailable = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(/** @type {any} */ (unavailable.body).error.code, 'MODEL_UNAVAILABLE');

  // Move to awaiting_review synthetically: state gate must reject run.
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  ctx.ledger.transitionState(taskId, { to: 'awaiting_review', from: ['running'] });
  const wrongState = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(/** @type {any} */ (wrongState.body).error.code, 'STALE_STATE');
  ctx.ledger.close();
});

test('model invocation failure marks the task failed with evidence', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext(async () => async () => {
    throw new ModelTurnError('CLAUDE_UNAVAILABLE', 'spawn failed');
  });
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);

  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, true);
  assert.equal(/** @type {any} */ (run.body).error.code, 'MODEL_UNAVAILABLE');
  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(task.state, 'failed');
  ctx.ledger.close();
});

test('aborting the run signal cancels without corrupting the resumable task', skip, async () => {
  const repo = makeRepo();
  const controller = new AbortController();
  const ctx = makeContext(async () => async () => {
    controller.abort();
    throw new Error('aborted');
  });
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);

  const run = await ctx.handlers.runTask({ task_id: taskId }, { signal: controller.signal });
  assert.equal(run.isError, true);
  assert.equal(/** @type {any} */ (run.body).error.code, 'TASK_CANCELLED');
  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(['running', 'created'].includes(task.state), true);
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);
  ctx.ledger.close();
});

test('interrupted tasks refuse run and resume via an explicit continue decision (plan §4.4)', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const ctx = makeContext(async () => scriptedModel(null, taskId, [
    () => readBatch(ctx.ledger, taskId),
    () => {
      const batch = ctx.ledger.getBatch(taskId, `bat_r${String(counter).padStart(7, '0')}`);
      const hash = JSON.parse(/** @type {string} */ (batch.result_json))[0].result_hash;
      return finishBatch(ctx.ledger, taskId, hash);
    },
  ]));
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'interrupted', from: ['created'] });

  // Implicit resume is gone: run points Codex at the explicit decision.
  const refused = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(/** @type {any} */ (refused.body).error.code, 'STALE_STATE');
  assert.match(/** @type {any} */ (refused.body).error.message, /decision=resume/);

  const resumed = ctx.handlers.continueTask({ task_id: taskId, decision: 'resume' });
  assert.equal(resumed.isError, false, JSON.stringify(resumed.body));
  assert.equal(resumed.body.state, 'running');

  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false);
  assert.equal(run.body.run_outcome, 'awaiting_review');
  ctx.ledger.close();
});
