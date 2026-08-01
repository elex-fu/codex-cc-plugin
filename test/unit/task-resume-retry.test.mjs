import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger, scanResidualProcesses } from '../../mcp/task-tools.mjs';
import { ModelTurnError } from '../../mcp/task-model.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-rr-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

function specFor(repo) {
  return {
    task_key: 'resume-retry-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Read a file.',
    profile: 'plan_only',
    allowed_paths: [],
    read_paths: ['src/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'File read.' }],
    command_ids: [],
    budgets: {
      max_turns: 10,
      max_actions: 20,
      max_wall_time_ms: 600_000,
      max_cost_usd: 1,
      max_changed_files: 2,
      max_patch_bytes: 65_536,
    },
    depends_on: [],
    seed_patches: [],
  };
}

function makeContext(deps = {}) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-rr-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async () => null,
    ...deps,
  });
  return { ledger, handlers, stateRoot };
}

function createInterrupted(ctx, repo) {
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'interrupted', from: ['created'] });
  return taskId;
}

test('resume requires the interrupted state and rejects extra payload', skip, () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);

  const wrongState = ctx.handlers.continueTask({ task_id: taskId, decision: 'resume' });
  assert.equal(/** @type {any} */ (wrongState.body).error.code, 'STALE_STATE');

  ctx.ledger.transitionState(taskId, { to: 'interrupted', from: ['created'] });
  const withFeedback = ctx.handlers.continueTask({ task_id: taskId, decision: 'resume', feedback: ['x'] });
  assert.equal(/** @type {any} */ (withFeedback.body).error.code, 'TASK_SPEC_INVALID');
  const withSpec = ctx.handlers.continueTask({ task_id: taskId, decision: 'resume', revised_spec: specFor(repo) });
  assert.equal(/** @type {any} */ (withSpec.body).error.code, 'TASK_SPEC_INVALID');
  assert.equal(ctx.ledger.getTask(taskId).state, 'interrupted');
  ctx.ledger.close();
});

test('resume is gated on zero residual processes (fail-closed)', skip, () => {
  const repo = makeRepo();

  // Positive finding: refused, task stays interrupted.
  const dirty = makeContext({ residualProcessScanner: () => 2 });
  const dirtyId = createInterrupted(dirty, repo);
  const refused = dirty.handlers.continueTask({ task_id: dirtyId, decision: 'resume' });
  assert.equal(/** @type {any} */ (refused.body).error.code, 'RESIDUAL_PROCESSES');
  assert.match(/** @type {any} */ (refused.body).error.message, /2 residual/);
  assert.equal(dirty.ledger.getTask(dirtyId).state, 'interrupted');
  dirty.ledger.close();

  // Unobservable process table: also refused (fail-closed).
  const blind = makeContext({ residualProcessScanner: () => -1 });
  const blindId = createInterrupted(blind, repo);
  const blindRefused = blind.handlers.continueTask({ task_id: blindId, decision: 'resume' });
  assert.equal(/** @type {any} */ (blindRefused.body).error.code, 'RESIDUAL_PROCESSES');
  assert.equal(blind.ledger.getTask(blindId).state, 'interrupted');
  blind.ledger.close();

  // Clean scan: resumes and journals the observed evidence.
  const clean = makeContext({ residualProcessScanner: () => 0 });
  const cleanId = createInterrupted(clean, repo);
  const resumed = clean.handlers.continueTask({ task_id: cleanId, decision: 'resume' });
  assert.equal(resumed.isError, false, JSON.stringify(resumed.body));
  assert.equal(resumed.body.state, 'running');
  const journal = clean.ledger.recentJournal(cleanId, 3);
  const event = journal.find((entry) => entry.kind === 'continue_decision');
  assert.ok(event, 'continue_decision journal event missing');
  assert.deepEqual(JSON.parse(/** @type {string} */ (event.payload_json)), {
    from: 'interrupted',
    to: 'running',
    payload: { decision: 'resume', residual_processes: 0 },
  });
  clean.ledger.close();
});

test('the real residual scanner ignores unrelated processes and this one', skip, () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-rr-scan-'));
  // A unique tmp path no live process references: zero residuals.
  assert.equal(scanResidualProcesses(join(stateRoot, 'tasks')), 0);
});

test('boot recovery reaps leftover processes and records zero-residual evidence (plan §4.1)', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-rr-boot-'));

  // First bridge "process": a task left running when the bridge dies.
  const first = openManagedTaskLedger(stateRoot);
  const firstHandlers = createTaskToolHandlers({ ledger: first, tasksDir: join(stateRoot, 'tasks') });
  const created = firstHandlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);
  first.transitionState(taskId, { to: 'running', from: ['created'] });
  // A leftover process referencing the managed area survives the "crash".
  const leftover = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', join(stateRoot, 'tasks')], { stdio: 'ignore' });
  await new Promise((resolvePromise) => leftover.on('spawn', resolvePromise));
  // Let exec(2) replace the image so ps sees the final command line.
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
  first.close();

  // Bridge restarts: the task becomes interrupted and the leftover is reaped.
  const reopened = openManagedTaskLedger(stateRoot);
  assert.equal(reopened.getTask(taskId).state, 'interrupted');
  const evidence = JSON.parse(readFileSync(join(stateRoot, 'boot-recovery.json'), 'utf8'));
  assert.equal(evidence.interrupted_tasks, 1);
  assert.deepEqual(evidence.reaped, [leftover.pid]);
  assert.deepEqual(evidence.residual, []);
  assert.equal(evidence.observable, true);
  // Let the loop reap the zombie, then prove the pid is really gone.
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
  assert.throws(() => process.kill(leftover.pid, 0), /ESRCH/);

  // With zero residual evidence the explicit resume succeeds.
  const handlers = createTaskToolHandlers({ ledger: reopened, tasksDir: join(stateRoot, 'tasks') });
  const resumed = handlers.continueTask({ task_id: taskId, decision: 'resume' });
  assert.equal(resumed.isError, false, JSON.stringify(resumed.body));
  reopened.close();
});

test('boot recovery tolerates an unobservable process table (resume stays fail-closed)', skip, () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-rr-bootblind-'));
  const first = openManagedTaskLedger(stateRoot);
  const firstHandlers = createTaskToolHandlers({ ledger: first, tasksDir: join(stateRoot, 'tasks') });
  const created = firstHandlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);
  first.transitionState(taskId, { to: 'running', from: ['created'] });
  first.close();

  const reopened = openManagedTaskLedger(stateRoot, {
    reaper: () => ({ reaped: [], residual: [], observable: false }),
  });
  const evidence = JSON.parse(readFileSync(join(stateRoot, 'boot-recovery.json'), 'utf8'));
  assert.equal(evidence.observable, false);
  // The live resume gate does its own scan; here the scanner is blind too.
  const handlers = createTaskToolHandlers({
    ledger: reopened,
    tasksDir: join(stateRoot, 'tasks'),
    residualProcessScanner: () => -1,
  });
  const refused = handlers.continueTask({ task_id: taskId, decision: 'resume' });
  assert.equal(/** @type {any} */ (refused.body).error.code, 'RESIDUAL_PROCESSES');
  assert.equal(reopened.getTask(taskId).state, 'interrupted');
  reopened.close();
});

test('retry requires failed state and a retryable terminal reason', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);

  const wrongState = ctx.handlers.continueTask({ task_id: taskId, decision: 'retry' });
  assert.equal(/** @type {any} */ (wrongState.body).error.code, 'STALE_STATE');

  // failed + non-retryable reason (MODEL_OUTPUT_INVALID → recreate, §13).
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  ctx.ledger.transitionState(taskId, {
    to: 'failed',
    from: ['running'],
    terminalReason: 'MODEL_OUTPUT_INVALID',
  });
  const nonRetryable = ctx.handlers.continueTask({ task_id: taskId, decision: 'retry' });
  assert.equal(/** @type {any} */ (nonRetryable.body).error.code, 'TASK_SPEC_INVALID');
  assert.match(/** @type {any} */ (nonRetryable.body).error.message, /not retryable/);
  assert.equal(ctx.ledger.getTask(taskId).state, 'failed');

  // Direct run from failed is refused with guidance toward retry.
  const refusedRun = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(/** @type {any} */ (refusedRun.body).error.code, 'STALE_STATE');
  assert.match(/** @type {any} */ (refusedRun.body).error.message, /decision=retry/);
  ctx.ledger.close();
});

test('retry resumes a MODEL_INVOCATION_FAILED task and journals it', skip, () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  ctx.ledger.transitionState(taskId, {
    to: 'failed',
    from: ['running'],
    terminalReason: 'MODEL_INVOCATION_FAILED',
  });

  const retried = ctx.handlers.continueTask({ task_id: taskId, decision: 'retry' });
  assert.equal(retried.isError, false, JSON.stringify(retried.body));
  assert.equal(retried.body.state, 'running');
  const journal = ctx.ledger.recentJournal(taskId, 3);
  const event = journal.find((entry) => entry.kind === 'continue_decision');
  assert.ok(event);
  assert.deepEqual(JSON.parse(/** @type {string} */ (event.payload_json)), {
    from: 'failed',
    to: 'running',
    payload: { decision: 'retry', retried_terminal_reason: 'MODEL_INVOCATION_FAILED' },
  });
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);
  ctx.ledger.close();
});

test('a production ModelTurnError failure lands the reason in the COLUMN and retries (plan §4.4)', skip, async () => {
  const repo = makeRepo();
  // The production failure path carries terminal_reason only in the journal
  // payload — the retry gate reads the COLUMN, so the ledger must mirror it.
  const ctx = makeContext({
    modelFactory: async () => async () => {
      throw new ModelTurnError('CLAUDE_PROCESS_FAILED', 'simulated CLI death');
    },
  });
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);

  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, true);
  assert.equal(/** @type {any} */ (run.body).error.code, 'MODEL_UNAVAILABLE');
  const failed = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(failed.state, 'failed');
  assert.equal(failed.terminal_reason, 'MODEL_INVOCATION_FAILED', 'column must mirror the payload reason');

  const retried = ctx.handlers.continueTask({ task_id: taskId, decision: 'retry' });
  assert.equal(retried.isError, false, JSON.stringify(retried.body));
  assert.equal(ctx.ledger.getTask(taskId).state, 'running');
  ctx.ledger.close();
});

test('a reason-less failure transition is refused (fail-closed)', skip, () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  assert.throws(
    () => ctx.ledger.transitionState(taskId, { to: 'failed', from: ['running'] }),
    (error) => /** @type {any} */ (error).code === 'INVALID_TRANSITION' && /terminal_reason/.test(/** @type {any} */ (error).message),
  );
  assert.equal(ctx.ledger.getTask(taskId).state, 'running');
  ctx.ledger.close();
});
