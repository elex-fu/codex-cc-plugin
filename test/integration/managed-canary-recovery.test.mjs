import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import {
  createTaskToolHandlers,
  openManagedTaskLedger,
  scanResidualProcesses,
} from '../../mcp/task-tools.mjs';
import { ModelTurnError } from '../../mcp/task-model.mjs';
import {
  TARGET_DIVERGED,
  inspectTargetForIntegration,
} from '../../mcp/candidate-verifier.mjs';

// M3 recovery exercises the real SQLite-backed ledger when the runtime has
// node:sqlite.  The patch_only profile deliberately avoids the sandbox gate,
// so these tests are portable across macOS and Linux.
const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'managed-recovery-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'recovery@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'managed-recovery'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'value.txt'), 'version=1\n');
  writeFileSync(join(dir, 'README.md'), 'base\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return {
    dir,
    baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
  };
}

function gitState(dir) {
  return {
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
    status: execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' }),
  };
}

function specFor(repo, taskKey, overrides = {}) {
  return {
    task_key: taskKey,
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Update the version marker in the isolated candidate.',
    profile: 'patch_only',
    allowed_paths: ['src/**'],
    read_paths: ['src/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'The version marker is updated.' }],
    command_ids: [],
    budgets: {
      max_turns: 12,
      max_actions: 50,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1,
      max_changed_files: 2,
      max_patch_bytes: 65_536,
    },
    depends_on: [],
    seed_patches: [],
    ...overrides,
  };
}

let batchCounter = 0;
function batchOf(taskId, checkpoint, tag, actions) {
  batchCounter += 1;
  const suffix = `${tag}${String(batchCounter).padStart(6, '0')}`;
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: `bat_m3${suffix}`,
    expected_checkpoint: checkpoint,
    actions: actions.map((action, index) => ({
      schema_version: 1,
      task_id: taskId,
      action_id: `act_m3${suffix}${index}`,
      reason: 'M3 recovery matrix',
      ...action,
    })),
  });
}

function readBatch(ledger, taskId) {
  return batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'read', [{
    type: 'read',
    arguments: { path: 'src/value.txt' },
  }]);
}

function finishBatch(ledger, taskId) {
  const evidenceHash = [...ledger.listActionResultHashes(taskId)].at(-1);
  assert.match(evidenceHash ?? '', /^sha256:[0-9a-f]{64}$/);
  return batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'finish', [{
    type: 'finish',
    arguments: {
      summary: 'The isolated marker was inspected.',
      acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash }],
      known_risks: [],
    },
  }]);
}

function reaperReport() {
  return { reaped: [], residual: [], observable: true };
}

const CANCEL_PATCH = [
  'diff --git a/src/value.txt b/src/value.txt',
  '--- a/src/value.txt',
  '+++ b/src/value.txt',
  '@@ -1,1 +1,1 @@',
  '-version=1',
  '+version=2',
  '',
].join('\n');

test('M3 recovery: malformed output fails closed and requires recreation', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'managed-recovery-malformed-state-'));
  const sourceBefore = gitState(repo.dir);
  let mode = 'malformed';
  const validTurns = new Map();
  const ledger = openManagedTaskLedger(stateRoot, { reaper: reaperReport });
  const modelFactory = async ({ task }) => async () => {
    if (mode === 'malformed') return '{not-json';
    const turn = (validTurns.get(task.task_id) ?? 0) + 1;
    validTurns.set(task.task_id, turn);
    return turn === 1 ? readBatch(ledger, task.task_id) : finishBatch(ledger, task.task_id);
  };
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory,
  });

  const created = handlers.createTask(specFor(repo, 'm3-malformed-original'));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = created.body.task_id;
  const run = await handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, true, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'failed');
  assert.equal(run.body.run_detail.terminal_reason, 'MODEL_OUTPUT_INVALID');
  assert.equal(run.body.state, 'failed');
  assert.equal(run.body.terminal_reason, 'MODEL_OUTPUT_INVALID');
  assert.equal(run.body.recommended_next_action, 'recreate_or_abandon');
  assert.equal(ledger.listActions(taskId).length, 0, 'malformed batches must execute no actions');
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'version=1\n');
  assert.deepEqual(gitState(repo.dir), sourceBefore, 'the target checkout remains untouched');

  const retry = handlers.continueTask({ task_id: taskId, decision: 'retry' });
  assert.equal(retry.isError, true);
  assert.equal(retry.body.error.code, 'TASK_SPEC_INVALID');
  assert.match(retry.body.error.message, /not retryable|recreate/i);

  // Recreate is an explicit new task identity.  Once the model is repaired,
  // the replacement can proceed through the normal review control point.
  mode = 'valid';
  const recreated = handlers.createTask(specFor(repo, 'm3-malformed-recreated', {
    // The failed task remains discoverable as an active recovery record;
    // an explicit recreation therefore uses a non-overlapping write scope.
    allowed_paths: [],
  }));
  assert.equal(recreated.isError, false, JSON.stringify(recreated.body));
  const replacementRun = await handlers.runTask({ task_id: recreated.body.task_id });
  assert.equal(replacementRun.isError, false, JSON.stringify(replacementRun.body));
  assert.equal(replacementRun.body.run_outcome, 'awaiting_review');
  assert.equal(ledger.verifyJournalChain(recreated.body.task_id).valid, true);
  assert.deepEqual(gitState(repo.dir), sourceBefore, 'recreation still writes only to the isolated clone');
  ledger.close();
});

test('M3 recovery: model invocation failure is retryable and resumes explicitly', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'managed-recovery-model-state-'));
  const sourceBefore = gitState(repo.dir);
  let factoryCalls = 0;
  let validTurn = 0;
  const ledger = openManagedTaskLedger(stateRoot, { reaper: reaperReport });
  const modelFactory = async ({ task }) => {
    factoryCalls += 1;
    if (factoryCalls === 1) {
      return async () => {
        throw new ModelTurnError('CLAUDE_PROCESS_FAILED', 'deterministic model failure');
      };
    }
    return async () => {
      validTurn += 1;
      return validTurn === 1 ? readBatch(ledger, task.task_id) : finishBatch(ledger, task.task_id);
    };
  };
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory,
  });
  const created = handlers.createTask(specFor(repo, 'm3-model-failure'));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = created.body.task_id;

  const failedRun = await handlers.runTask({ task_id: taskId });
  assert.equal(failedRun.isError, true, JSON.stringify(failedRun.body));
  assert.equal(failedRun.body.error.code, 'MODEL_UNAVAILABLE');
  assert.equal(ledger.getTask(taskId).state, 'failed');
  assert.equal(ledger.getTask(taskId).terminal_reason, 'MODEL_INVOCATION_FAILED');
  assert.equal(handlers.taskStatus({ task_id: taskId }).body.recommended_next_action, 'retry_or_recreate');
  assert.deepEqual(gitState(repo.dir), sourceBefore);

  const retried = handlers.continueTask({ task_id: taskId, decision: 'retry' });
  assert.equal(retried.isError, false, JSON.stringify(retried.body));
  assert.equal(retried.body.state, 'running');
  assert.equal(retried.body.terminal_reason, null);
  const resumedRun = await handlers.runTask({ task_id: taskId });
  assert.equal(resumedRun.isError, false, JSON.stringify(resumedRun.body));
  assert.equal(resumedRun.body.run_outcome, 'awaiting_review');
  assert.equal(factoryCalls, 2, 'retry invokes the model only after the explicit decision');
  assert.equal(ledger.verifyJournalChain(taskId).valid, true);
  assert.deepEqual(gitState(repo.dir), sourceBefore, 'model failures never write the target checkout');
  ledger.close();
});

test('M3 recovery: bridge restart marks running interrupted and resume is zero-residual gated', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'managed-recovery-restart-state-'));
  const sourceBefore = gitState(repo.dir);
  const first = openManagedTaskLedger(stateRoot, { reaper: reaperReport });
  const firstHandlers = createTaskToolHandlers({ ledger: first, tasksDir: join(stateRoot, 'tasks') });
  const created = firstHandlers.createTask(specFor(repo, 'm3-bridge-restart'));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = created.body.task_id;
  first.transitionState(taskId, { to: 'running', from: ['created'] });
  first.close();

  let reaperCalls = 0;
  const reopened = openManagedTaskLedger(stateRoot, {
    reaper: () => {
      reaperCalls += 1;
      return reaperReport();
    },
  });
  assert.equal(reopened.getTask(taskId).state, 'interrupted');
  assert.equal(reaperCalls, 1);
  const bootEvidence = JSON.parse(readFileSync(join(stateRoot, 'boot-recovery.json'), 'utf8'));
  assert.equal(bootEvidence.interrupted_tasks, 1);
  assert.deepEqual(bootEvidence.residual, []);

  let scannerCalls = 0;
  let resumedTurn = 0;
  const handlers = createTaskToolHandlers({
    ledger: reopened,
    tasksDir: join(stateRoot, 'tasks'),
    residualProcessScanner: () => {
      scannerCalls += 1;
      return 0;
    },
    modelFactory: async ({ task }) => async () => {
      resumedTurn += 1;
      return resumedTurn === 1 ? readBatch(reopened, task.task_id) : finishBatch(reopened, task.task_id);
    },
  });
  const resumed = handlers.continueTask({ task_id: taskId, decision: 'resume' });
  assert.equal(resumed.isError, false, JSON.stringify(resumed.body));
  assert.equal(resumed.body.state, 'running');
  assert.equal(scannerCalls, 1);
  const continueEvent = reopened.latestJournalOfKind(taskId, 'continue_decision');
  assert.deepEqual(JSON.parse(continueEvent.payload_json).payload, {
    decision: 'resume',
    residual_processes: 0,
  });
  const run = await handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');
  assert.equal(reopened.getTask(taskId).state, 'awaiting_review');
  assert.equal(reopened.verifyJournalChain(taskId).valid, true);
  assert.deepEqual(gitState(repo.dir), sourceBefore);
  reopened.close();
});

test('M3 recovery: cancel during a model turn discards output and leaves no residual write', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'managed-recovery-cancel-state-'));
  const sourceBefore = gitState(repo.dir);
  const ledger = openManagedTaskLedger(stateRoot, { reaper: reaperReport });
  let modelCalls = 0;
  let release;
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async ({ task }) => async () => {
      modelCalls += 1;
      startedResolve();
      return new Promise((resolve) => { release = resolve; });
    },
  });
  const created = handlers.createTask(specFor(repo, 'm3-cancel-in-flight'));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = created.body.task_id;
  const cloneValue = join(stateRoot, 'tasks', taskId, 'clone', 'src', 'value.txt');
  assert.equal(existsSync(cloneValue), true);

  const runPromise = handlers.runTask({ task_id: taskId });
  await started;
  const cancelled = handlers.taskCancel({ task_id: taskId });
  assert.equal(cancelled.isError, false, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.state, 'cancelled');
  // Even if an invalid implementation tried to continue, this is a valid
  // patch batch; the runner must discard it at the cancellation boundary.
  release(batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'cancel', [{
    type: 'apply_patch',
    arguments: { format: 'unified_diff', patch: CANCEL_PATCH },
  }]));
  const run = await runPromise;
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'cancelled');
  assert.equal(run.body.run_detail.discarded_turn, true);
  assert.equal(modelCalls, 1);
  assert.equal(ledger.listActions(taskId).length, 0, 'cancelled turn must not record an action');
  assert.equal(readFileSync(cloneValue, 'utf8'), 'version=1\n');
  assert.equal(readFileSync(join(repo.dir, 'src', 'value.txt'), 'utf8'), 'version=1\n');
  assert.deepEqual(gitState(repo.dir), sourceBefore, 'cancel never writes the source checkout');
  assert.equal(scanResidualProcesses(join(stateRoot, 'tasks')), 0);
  const runAfterCancel = await handlers.runTask({ task_id: taskId });
  assert.equal(runAfterCancel.isError, true);
  assert.equal(runAfterCancel.body.error.code, 'STALE_STATE');
  ledger.close();
});

test('M3 recovery: candidate verifier reports TARGET_DIVERGED for touched dirty and HEAD drift', () => {
  const repo = makeRepo();

  writeFileSync(join(repo.dir, 'src', 'value.txt'), 'version=local\n');
  const dirtyBefore = gitState(repo.dir);
  const dirty = inspectTargetForIntegration({
    workspaceRoot: repo.dir,
    expectedHead: repo.baseRevision,
    touchedPaths: ['src/value.txt'],
  });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.code, TARGET_DIVERGED);
  assert.equal(dirty.reason, 'TOUCHED_FILES_CHANGED');
  assert.deepEqual(gitState(repo.dir), dirtyBefore);
  assert.equal(readFileSync(join(repo.dir, 'src', 'value.txt'), 'utf8'), 'version=local\n');

  // Restore the touched path, then commit an unrelated file.  The second
  // pre-flight must distinguish HEAD drift from touched-file drift.
  writeFileSync(join(repo.dir, 'src', 'value.txt'), 'version=1\n');
  writeFileSync(join(repo.dir, 'README.md'), 'drifted\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo.dir });
  execFileSync('git', ['commit', '-qm', 'unrelated target drift'], { cwd: repo.dir });
  const headBefore = gitState(repo.dir);
  const headDrift = inspectTargetForIntegration({
    workspaceRoot: repo.dir,
    expectedHead: repo.baseRevision,
    touchedPaths: ['src/value.txt'],
  });
  assert.equal(headDrift.ok, false);
  assert.equal(headDrift.code, TARGET_DIVERGED);
  assert.equal(headDrift.reason, 'HEAD_CHANGED');
  assert.deepEqual(gitState(repo.dir), headBefore);
  assert.equal(readFileSync(join(repo.dir, 'src', 'value.txt'), 'utf8'), 'version=1\n');
});
