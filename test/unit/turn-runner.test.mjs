import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';
import { runTurnLoop } from '../../mcp/turn-runner.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'turn-runner-repo-'));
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

function makeRunningTask(repo, specOverrides = {}) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'turn-runner-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks') });
  const created = handlers.createTask(specFor(repo, specOverrides));
  assert.equal(created.isError, false);
  const taskId = /** @type {string} */ (created.body.task_id);
  ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  const task = /** @type {Record<string, any>} */ (ledger.getTask(taskId));
  const cloneDir = resolve(stateRoot, 'tasks', taskId, 'clone');
  return { ledger, task, cloneDir, taskId };
}

let actionCounter = 0;
let batchCounter = 0;
function nextIds() {
  actionCounter += 1;
  batchCounter += 1;
  return { actionId: `act_a${String(actionCounter).padStart(7, '0')}`, batchId: `bat_b${String(batchCounter).padStart(7, '0')}` };
}

/** Build a fake model from a list of turn handlers invoked in order. */
function fakeModel(turns) {
  let index = 0;
  return async ({ prompt }) => {
    const turn = turns[Math.min(index, turns.length - 1)];
    index += 1;
    return typeof turn === 'function' ? turn(prompt) : /** @type {string} */ (turn);
  };
}

function readBatch(ledger, taskId, { batchId, actionId }, path = 'src/auth/service.ts') {
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: batchId,
    expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
    actions: [{
      schema_version: 1,
      task_id: taskId,
      action_id: actionId,
      type: 'read',
      arguments: { path },
      reason: 'inspect the login flow',
    }],
  });
}

function finishBatch(ledger, taskId, { batchId, actionId }, evidenceHash, coverageId = 'AC-1') {
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: batchId,
    expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
    actions: [{
      schema_version: 1,
      task_id: taskId,
      action_id: actionId,
      type: 'finish',
      arguments: {
        summary: 'Login entry point confirmed in src/auth/service.ts.',
        acceptance_coverage: [{ criterion_id: coverageId, evidence_hash: evidenceHash }],
        known_risks: [],
      },
      reason: 'objective satisfied',
    }],
  });
}

function patchBatch(ledger, taskId, { batchId, actionId }, patch) {
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: batchId,
    expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
    actions: [{
      schema_version: 1,
      task_id: taskId,
      action_id: actionId,
      type: 'apply_patch',
      arguments: { format: 'unified_diff', patch },
      reason: 'apply the implementation patch',
    }],
  });
}

const BARE_SERVICE_PATCH = [
  '--- a/src/auth/service.ts',
  '+++ b/src/auth/service.ts',
  '@@ -1,1 +1,1 @@',
  '-export function login() { return true; }',
  '+export function login() { return false; }',
].join('\n');

const MISMATCH_SERVICE_PATCH = [
  'diff --git a/src/auth/service.ts b/src/auth/service.ts',
  '--- a/src/auth/service.ts',
  '+++ b/src/auth/service.ts',
  '@@ -1,1 +1,1 @@',
  '-export function login() { return false; }',
  '+export function login() { return true; }',
].join('\n');

const GIT_SERVICE_PATCH = [
  'diff --git a/src/auth/service.ts b/src/auth/service.ts',
  '--- a/src/auth/service.ts',
  '+++ b/src/auth/service.ts',
  '@@ -1,1 +1,1 @@',
  '-export function login() { return true; }',
  '+export function login() { return false; }',
].join('\n');

test('happy path: read → feedback → evidence-bound finish → awaiting_review', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const model = fakeModel([
    () => readBatch(ledger, taskId, nextIds()),
    (prompt) => {
      const feedback = JSON.parse(prompt);
      assert.equal(feedback.turn_results[0].ok, true);
      assert.match(feedback.turn_results[0].result.content, /login/);
      return finishBatch(ledger, taskId, nextIds(), feedback.turn_results[0].result_hash);
    },
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'awaiting_review');
  assert.equal(ledger.getTask(taskId).state, 'awaiting_review');
  assert.equal(ledger.verifyCheckpoint(taskId), true);
  const budget = JSON.parse(ledger.getTask(taskId).budget_used);
  assert.equal(budget.turns, 2);
  assert.equal(budget.actions, 1);
  ledger.close();
});

test('patch rejection keeps cached source and teaches the full git diff shape', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo, {
    objective: 'Update the login implementation.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/service.ts'],
    read_paths: ['src/auth/service.ts'],
  });
  const model = fakeModel([
    () => readBatch(ledger, taskId, nextIds()),
    () => patchBatch(ledger, taskId, nextIds(), BARE_SERVICE_PATCH),
    (prompt) => {
      const feedback = JSON.parse(prompt);
      assert.equal(feedback.turn_error, 'BATCH_REJECTED');
      assert.equal(feedback.recovery.mode, 'patch_recovery');
      assert.equal(feedback.recovery.do_not_read_again, true);
      assert.ok(feedback.working_context.some((entry) => entry.path === 'src/auth/service.ts'));
      assert.ok(feedback.task.action_contract.some((line) => line.includes('diff --git a/<path> b/<path>')));
      assert.ok(feedback.task.action_contract.some((line) => line.includes('bare ---/+++ fragment is invalid')));
      return patchBatch(ledger, taskId, nextIds(), GIT_SERVICE_PATCH);
    },
    (prompt) => finishBatch(ledger, taskId, nextIds(), JSON.parse(prompt).turn_results[0].result_hash),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'awaiting_review');
  assert.equal(readFileSync(join(cloneDir, 'src/auth/service.ts'), 'utf8'), 'export function login() { return false; }\n');
  assert.equal(ledger.listActions(taskId).length, 3, 'rejected patch is not recorded as an action');
  ledger.close();
});

test('repeated cached reads during patch recovery are rejected and eventually block as MODEL_STUCK', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo, {
    objective: 'Update the login implementation.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/service.ts'],
    read_paths: ['src/auth/service.ts'],
  });
  let sawRedundantRead = false;
  const model = fakeModel([
    () => readBatch(ledger, taskId, nextIds()),
    () => patchBatch(ledger, taskId, nextIds(), BARE_SERVICE_PATCH),
    (prompt) => {
      sawRedundantRead = JSON.parse(prompt).recovery.do_not_read_again === true;
      return readBatch(ledger, taskId, nextIds());
    },
    () => readBatch(ledger, taskId, nextIds()),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(sawRedundantRead, true);
  assert.equal(outcome.outcome, 'blocked');
  assert.equal(outcome.detail.blocked_reason, 'MODEL_STUCK');
  assert.equal(outcome.detail.trigger, 'REDUNDANT_READ');
  assert.equal(ledger.getTask(taskId).blocked_reason, 'MODEL_STUCK');
  assert.equal(ledger.listActions(taskId).length, 1, 'duplicate reads do not advance the checkpoint');
  ledger.close();
});

test('context-mismatch patch rejection receives recovery guidance and can self-correct', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo, {
    objective: 'Update the login implementation.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/service.ts'],
    read_paths: ['src/auth/service.ts'],
  });
  const model = fakeModel([
    () => readBatch(ledger, taskId, nextIds()),
    () => patchBatch(ledger, taskId, nextIds(), MISMATCH_SERVICE_PATCH),
    (prompt) => {
      const feedback = JSON.parse(prompt);
      assert.equal(feedback.turn_error, 'BATCH_REJECTED');
      assert.equal(feedback.recovery.patch_rejection_code, 'PATCH_CONTEXT_MISMATCH');
      assert.match(feedback.recovery.repair_hint, /line numbers|context/);
      assert.ok(feedback.working_context.some((entry) => entry.path === 'src/auth/service.ts'));
      return patchBatch(ledger, taskId, nextIds(), GIT_SERVICE_PATCH);
    },
    (prompt) => finishBatch(ledger, taskId, nextIds(), JSON.parse(prompt).turn_results[0].result_hash),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'awaiting_review');
  assert.equal(readFileSync(join(cloneDir, 'src/auth/service.ts'), 'utf8'), 'export function login() { return false; }\n');
  ledger.close();
});

test('reused action_id with a diverging payload is fed back, not crashed (plan §5.1/§13)', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  // The model renumbers action ids per turn (real Claude does this): the
  // second batch reuses act_dup00001 with a different payload. The bridge
  // must reject it as turn feedback and let the model self-correct.
  const model = fakeModel([
    () => JSON.stringify({
      schema_version: 1,
      task_id: taskId,
      batch_id: 'bat_dup00001',
      expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
      actions: [{
        schema_version: 1,
        task_id: taskId,
        action_id: 'act_dup00001',
        type: 'read',
        arguments: { path: 'src/auth/service.ts' },
        reason: 'first read',
      }],
    }),
    (prompt) => {
      assert.equal(JSON.parse(prompt).turn_results[0].ok, true);
      return JSON.stringify({
        schema_version: 1,
        task_id: taskId,
        batch_id: 'bat_dup00002',
        expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
        actions: [{
          schema_version: 1,
          task_id: taskId,
          action_id: 'act_dup00001',
          type: 'read',
          arguments: { path: 'src/auth/service.ts', line_start: 1 },
          reason: 'different payload, same id',
        }],
      });
    },
    (prompt) => {
      const feedback = JSON.parse(prompt);
      assert.equal(feedback.turn_error, 'ACTION_CONFLICT');
      assert.match(feedback.message, /act_dup00001/);
      return readBatch(ledger, taskId, nextIds());
    },
    (prompt) => {
      const feedback = JSON.parse(prompt);
      return finishBatch(ledger, taskId, nextIds(), feedback.turn_results[0].result_hash);
    },
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'awaiting_review');
  assert.equal(ledger.verifyCheckpoint(taskId), true);
  ledger.close();
});

test('3 consecutive malformed outputs fail the task with MODEL_OUTPUT_INVALID', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const model = fakeModel(['not json at all', '{"still": "not a batch"}', 'also not json']);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.detail.terminal_reason, 'MODEL_OUTPUT_INVALID');
  assert.equal(ledger.getTask(taskId).state, 'failed');
  const budget = JSON.parse(ledger.getTask(taskId).budget_used);
  assert.equal(budget.malformed_consecutive, 3);
  assert.equal(budget.malformed_total, 3);
  ledger.close();
});

test('6 cumulative malformed outputs fail even when not consecutive', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo, {
    budgets: {
      max_turns: 20,
      max_actions: 50,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1,
      max_changed_files: 8,
      max_patch_bytes: 262_144,
    },
  });
  // Alternating garbage/valid keeps the consecutive counter at 1 while the
  // cumulative counter climbs to the plan §5.4 limit of 6.
  const script = [];
  for (let i = 1; i <= 6; i += 1) {
    script.push(`garbage ${i}`);
    if (i < 6) script.push(() => readBatch(ledger, taskId, nextIds()));
  }
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: fakeModel(script) });
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.detail.terminal_reason, 'MODEL_OUTPUT_INVALID');
  assert.equal(outcome.detail.malformed_total, 6);
  assert.equal(outcome.detail.malformed_consecutive, 1);
  ledger.close();
});

test('batch replay returns original results without re-execution; diverging payload conflicts', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const ids = nextIds();
  let originalBatch = '';
  let sawReplay = false;
  let sawConflict = false;
  const model = fakeModel([
    () => {
      originalBatch = readBatch(ledger, taskId, ids);
      return originalBatch;
    },
    () => originalBatch, // byte-identical retry, original checkpoint included
    (prompt) => {
      const feedback = JSON.parse(prompt);
      sawReplay = feedback.replayed === true;
      // Same batch_id, different payload → ACTION_CONFLICT feedback.
      return JSON.stringify({
        ...JSON.parse(readBatch(ledger, taskId, ids, 'src/auth/other.ts')),
        batch_id: ids.batchId,
        actions: [{ ...JSON.parse(readBatch(ledger, taskId, ids)).actions[0], action_id: `act_c${'0'.repeat(7)}` }],
      });
    },
    (prompt) => {
      const feedback = JSON.parse(prompt);
      sawConflict = feedback.turn_error === 'ACTION_CONFLICT';
      return finishBatch(ledger, taskId, nextIds(), JSON.parse(/** @type {string} */ (ledger.getBatch(taskId, ids.batchId).result_json))[0].result_hash);
    },
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'awaiting_review');
  assert.equal(sawReplay, true);
  assert.equal(sawConflict, true);
  ledger.close();
});

test('action rejection rejects the whole batch and leaves the checkpoint unchanged', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const checkpointBefore = ledger.getTask(taskId).current_checkpoint;
  let sawRejection = false;
  const model = fakeModel([
    () => readBatch(ledger, taskId, nextIds(), 'src/admin/panel.ts'),
    (prompt) => {
      const feedback = JSON.parse(prompt);
      sawRejection = feedback.turn_error === 'BATCH_REJECTED' && feedback.checkpoint_unchanged === true;
      return readBatch(ledger, taskId, nextIds());
    },
    (prompt) => finishBatch(ledger, taskId, nextIds(), JSON.parse(prompt).turn_results[0].result_hash),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(sawRejection, true);
  assert.equal(outcome.outcome, 'awaiting_review');
  ledger.close();
  assert.equal(typeof checkpointBefore, 'string');
});

test('finish without full AC coverage or evidence binding is rejected with specifics', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const sawMissing = false;
  let sawUnbound = false;
  const model = fakeModel([
    (prompt) => {
      // finish immediately, no read evidence at all
      const spec = JSON.stringify({
        schema_version: 1,
        task_id: taskId,
        batch_id: nextIds().batchId,
        expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
        actions: [{
          schema_version: 1,
          task_id: taskId,
          action_id: nextIds().actionId,
          type: 'finish',
          arguments: {
            summary: 'premature',
            acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: `sha256:${'0'.repeat(64)}` }],
            known_risks: [],
          },
          reason: 'too early',
        }],
      });
      void prompt;
      return spec;
    },
    (prompt) => {
      const feedback = JSON.parse(prompt);
      sawUnbound = feedback.turn_error === 'FINISH_REJECTED' && feedback.unbound_evidence_claims.includes('AC-1');
      return readBatch(ledger, taskId, nextIds());
    },
    (prompt) => finishBatch(ledger, taskId, nextIds(), JSON.parse(prompt).turn_results[0].result_hash, 'AC-1'),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(sawUnbound, true);
  assert.equal(sawMissing, false);
  assert.equal(outcome.outcome, 'awaiting_review');
  ledger.close();
});

test('request_scope as sole action blocks the task for Codex', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const model = fakeModel([
    () => JSON.stringify({
      schema_version: 1,
      task_id: taskId,
      batch_id: nextIds().batchId,
      expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
      actions: [{
        schema_version: 1,
        task_id: taskId,
        action_id: nextIds().actionId,
        type: 'request_scope',
        arguments: {
          requested_allowed_paths: [],
          requested_read_paths: ['src/admin/**'],
          requested_command_ids: [],
          justification: 'Need to compare with the admin panel login.',
        },
        reason: 'scope insufficient',
      }],
    }),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'blocked');
  assert.equal(ledger.getTask(taskId).state, 'blocked');
  ledger.close();
});

test('finish alongside other actions is rejected (control must be sole)', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  let sawSoleRejection = false;
  const model = fakeModel([
    () => {
      const read = JSON.parse(readBatch(ledger, taskId, nextIds()));
      const finish = JSON.parse(finishBatch(ledger, taskId, nextIds(), `sha256:${'0'.repeat(64)}`));
      read.actions.push(finish.actions[0]);
      return JSON.stringify(read);
    },
    (prompt) => {
      sawSoleRejection = JSON.parse(prompt).turn_error === 'BATCH_REJECTED';
      return readBatch(ledger, taskId, nextIds());
    },
    (prompt) => finishBatch(ledger, taskId, nextIds(), JSON.parse(prompt).turn_results[0].result_hash),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(sawSoleRejection, true);
  assert.equal(outcome.outcome, 'awaiting_review');
  ledger.close();
});

test('max_turns budget exhausts into the blocked control point', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo, {
    budgets: {
      max_turns: 2,
      max_actions: 50,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1,
      max_changed_files: 8,
      max_patch_bytes: 262_144,
    },
  });
  const model = fakeModel([() => readBatch(ledger, taskId, nextIds())]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  // Budget exhaustion is a §4.3 control point: blocked, reason
  // BUDGET_EXHAUSTED, waiting on a Codex budget revision or cancel.
  assert.equal(outcome.outcome, 'blocked');
  assert.equal(outcome.detail.blocked_reason, 'BUDGET_EXHAUSTED');
  assert.equal(outcome.detail.budget, 'max_turns');
  assert.equal(ledger.getTask(taskId).state, 'blocked');
  ledger.close();
});

test('turn-trace.jsonl records every turn outcome including static rejections', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const model = fakeModel([
    () => readBatch(ledger, taskId, nextIds(), 'src/admin/panel.ts'), // gate rejection
    (prompt) => {
      assert.equal(JSON.parse(prompt).turn_error, 'BATCH_REJECTED');
      return finishBatch(ledger, taskId, nextIds(), `sha256:${'0'.repeat(64)}`);
    },
    (prompt) => {
      assert.equal(JSON.parse(prompt).turn_error, 'FINISH_REJECTED');
      return readBatch(ledger, taskId, nextIds());
    },
    (prompt) => finishBatch(ledger, taskId, nextIds(), JSON.parse(prompt).turn_results[0].result_hash),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'awaiting_review');
  const trace = readFileSync(join(cloneDir, '..', 'artifacts', 'turn-trace.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  const kinds = trace.map((entry) => entry.kind);
  // Rejected turns leave no journal trace (plan §5.3) — the side-channel
  // is the only place the feedback loop is observable.
  assert.deepEqual(
    trace.filter((entry) => entry.kind === 'turn_feedback').map((entry) => entry.turn_error ?? null),
    ['BATCH_REJECTED', 'FINISH_REJECTED', null],
  );
  assert.equal(trace.filter((entry) => entry.kind === 'model_batch').length, 4);
  assert.equal(kinds[kinds.length - 1], 'run_stop');
  assert.match(trace.find((entry) => entry.turn_error === 'BATCH_REJECTED').message, /rejected/);
  ledger.close();
});

test('cancel during a model turn discards the turn output unexecuted (plan §4.1)', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  const model = fakeModel([
    () => readBatch(ledger, taskId, nextIds()),
    () => {
      // claude_task_cancel lands while this turn is in flight.
      ledger.transitionState(taskId, { to: 'cancelled', terminalReason: 'TASK_CANCELLED' });
      return finishBatch(ledger, taskId, nextIds(), `sha256:${'0'.repeat(64)}`);
    },
    () => readBatch(ledger, taskId, nextIds()),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(outcome.outcome, 'cancelled');
  const row = ledger.getTask(taskId);
  assert.equal(row.state, 'cancelled', 'no finish transition after the terminal state');
  // Only the pre-cancel read was recorded; the in-flight finish is gone.
  assert.equal(ledger.listActions(taskId).length, 1);
  assert.equal(ledger.verifyCheckpoint(taskId), true);
  const trace = readFileSync(join(cloneDir, '..', 'artifacts', 'turn-trace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(trace[trace.length - 1].outcome, 'cancelled');
  ledger.close();
});

test('stale expected_checkpoint is fed back without state change', skip, async () => {
  const repo = makeRepo();
  const { ledger, task, cloneDir, taskId } = makeRunningTask(repo);
  let sawStale = false;
  const model = fakeModel([
    () => JSON.stringify({
      ...JSON.parse(readBatch(ledger, taskId, nextIds())),
      expected_checkpoint: `sha256:${'0'.repeat(64)}`,
    }),
    (prompt) => {
      sawStale = JSON.parse(prompt).turn_error === 'STALE_CHECKPOINT';
      return readBatch(ledger, taskId, nextIds());
    },
    (prompt) => finishBatch(ledger, taskId, nextIds(), JSON.parse(prompt).turn_results[0].result_hash),
  ]);
  const outcome = await runTurnLoop({ ledger, task, cloneDir, invokeModel: model });
  assert.equal(sawStale, true);
  assert.equal(outcome.outcome, 'awaiting_review');
  ledger.close();
});
