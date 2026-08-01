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
  const dir = mkdtempSync(join(tmpdir(), 'task-cont-repo-'));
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
    task_key: 'continue-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Bump the auth version.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/**'],
    read_paths: ['src/auth/**', 'test/auth/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Version bumped.' }],
    command_ids: [],
    budgets: {
      max_turns: 12,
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

const TEST_PATCH = [
  'diff --git a/test/auth/service.test.ts b/test/auth/service.test.ts',
  '--- a/test/auth/service.test.ts',
  '+++ b/test/auth/service.test.ts',
  '@@ -1,1 +1,2 @@',
  ' import { login } from "../../src/auth/service";',
  '+// changed assertion',
  '',
].join('\n');

function makeContext(modelFactory) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-cont-state-'));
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

function patchAction(patch) {
  return { type: 'apply_patch', arguments: { format: 'unified_diff', patch } };
}

function finishAction(evidenceHash) {
  return {
    type: 'finish',
    arguments: {
      summary: 'Done.',
      acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash }],
      known_risks: [],
    },
  };
}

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

test('request_changes resumes with feedback and a spec revision chain', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  /** @type {string[]} */
  const prompts = [];
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(GOOD_PATCH)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'g', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const ctx = makeContext(async () => async (turn) => { prompts.push(turn.prompt); return model(turn); });
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'awaiting_review');

  // Codex rejects the candidate: feedback + revised spec (revision 2).
  const revisedSpec = specFor(repo);
  const continued = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: ['Also bump the exported constant comment.'],
    revised_spec: revisedSpec,
  });
  assert.equal(continued.isError, false, JSON.stringify(continued.body));
  const afterContinue = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(afterContinue.state, 'running');
  assert.equal(afterContinue.spec_revision, 2);

  // The revision invalidated the old checkpoint: OCC rejects the stale one.
  const stale = await ctx.handlers.runTask({ task_id: taskId, expected_checkpoint: run1.body.current_checkpoint });
  assert.equal(/** @type {any} */ (stale.body).error.code, 'STALE_CHECKPOINT');

  const run2 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run2.isError, false, JSON.stringify(run2.body));
  // The resume prompt carried the coordinator feedback.
  assert.match(/** @type {string} */ (prompts[prompts.length - 1]), /Also bump the exported constant comment/);
  ctx.ledger.close();
});

test('request_changes enforces feedback, state and revision immutability', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext(async () => null);
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);

  const wrongState = ctx.handlers.continueTask({ task_id: taskId, decision: 'request_changes', feedback: ['x'] });
  assert.equal(/** @type {any} */ (wrongState.body).error.code, 'STALE_STATE');

  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  ctx.ledger.transitionState(taskId, { to: 'awaiting_review', from: ['running'] });

  const noFeedback = ctx.handlers.continueTask({ task_id: taskId, decision: 'request_changes', feedback: [] });
  assert.equal(/** @type {any} */ (noFeedback.body).error.code, 'TASK_SPEC_INVALID');

  const immutable = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: ['x'],
    revised_spec: specFor(repo, { base_revision: '0'.repeat(40) }),
  });
  assert.equal(/** @type {any} */ (immutable.body).error.code, 'TASK_SPEC_INVALID');
  assert.match(/** @type {any} */ (immutable.body).error.message, /immutable/);

  const managedFields = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: ['x'],
    revised_spec: { ...specFor(repo), spec_revision: 99 },
  });
  assert.equal(/** @type {any} */ (managedFields.body).error.code, 'TASK_SPEC_INVALID');
  ctx.ledger.close();
});

test('approve_test_modification commits the pending patch and resumes', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(TEST_PATCH)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const ctx = makeContext(async () => model);
  const created = ctx.handlers.createTask(specFor(repo, { allowed_paths: ['src/auth/**', 'test/auth/**'] }));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'blocked');
  assert.doesNotMatch(cloneFile(ctx, taskId, 'test/auth/service.test.ts'), /changed assertion/);

  const approved = ctx.handlers.continueTask({ task_id: taskId, decision: 'approve_test_modification' });
  assert.equal(approved.isError, false, JSON.stringify(approved.body));
  assert.match(cloneFile(ctx, taskId, 'test/auth/service.test.ts'), /changed assertion/);
  assert.equal(existsSync(join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'pending-patch.json')), false);
  assert.equal(existsSync(join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'candidate.patch')), true);
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);

  // The task resumes; the model sees the approved patch result and finishes.
  const run2 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run2.isError, false, JSON.stringify(run2.body));
  assert.equal(run2.body.run_outcome, 'awaiting_review');

  // Approving twice is a state error, not a double apply.
  const again = ctx.handlers.continueTask({ task_id: taskId, decision: 'approve_test_modification' });
  assert.equal(/** @type {any} */ (again.body).error.code, 'STALE_STATE');
  const testActions = ctx.ledger.listActions(taskId).filter((a) => JSON.parse(/** @type {string} */ (a.result_json))?.changed_files !== undefined);
  assert.equal(testActions.length, 1);
  ctx.ledger.close();
});

test('budget exhaustion blocks; a bare budget revision resumes (plan §4.3/§4.4)', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'r', [{
      type: 'read', arguments: { path: 'src/auth/service.ts' },
    }]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(GOOD_PATCH)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const ctx = makeContext(async () => model);
  const tightBudgets = {
    max_turns: 1,
    max_actions: 50,
    max_wall_time_ms: 900_000,
    max_cost_usd: 1,
    max_changed_files: 4,
    max_patch_bytes: 262_144,
  };
  const created = ctx.handlers.createTask(specFor(repo, { budgets: tightBudgets }));
  taskId = /** @type {string} */ (created.body.task_id);

  // One read consumes the single turn; the next loop top blocks the task.
  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'blocked');
  assert.equal(/** @type {any} */ (run1.body.run_detail).blocked_reason, 'BUDGET_EXHAUSTED');
  assert.equal(run1.body.blocked_reason, 'BUDGET_EXHAUSTED', 'status view exposes the structured reason');
  assert.equal(ctx.ledger.getTask(taskId).state, 'blocked');

  // A blocked task cannot be re-run directly.
  const rerun = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(/** @type {any} */ (rerun.body).error.code, 'STALE_STATE');

  // No feedback AND no revised spec is still rejected.
  const empty = ctx.handlers.continueTask({ task_id: taskId, decision: 'request_changes', feedback: [] });
  assert.equal(/** @type {any} */ (empty.body).error.code, 'TASK_SPEC_INVALID');

  // Codex submits a budget revision (revised_task_spec carrier, §4.4).
  const revisedSpec = specFor(repo, {
    budgets: { ...tightBudgets, max_turns: 12 },
  });
  const continued = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: [],
    revised_spec: revisedSpec,
  });
  assert.equal(continued.isError, false, JSON.stringify(continued.body));
  assert.equal(ctx.ledger.getTask(taskId).state, 'running');
  assert.equal(ctx.ledger.getTask(taskId).spec_revision, 2);

  // The revised budget lets the task finish.
  const run2 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run2.isError, false, JSON.stringify(run2.body));
  assert.equal(run2.body.run_outcome, 'awaiting_review');
  ctx.ledger.close();
});

test('reject_test_modification drops the pending patch and injects the reasons', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  /** @type {string[]} */
  const prompts = [];
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(TEST_PATCH)]),
    // After rejection the model patches only the source file, then finishes.
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'q', [patchAction(GOOD_PATCH)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const ctx = makeContext(async () => async (turn) => { prompts.push(turn.prompt); return model(turn); });
  const created = ctx.handlers.createTask(specFor(repo, { allowed_paths: ['src/auth/**', 'test/auth/**'] }));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'blocked');
  const pendingPath = join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'pending-patch.json');
  assert.equal(existsSync(pendingPath), true);

  // Rejection without reasons is refused.
  const noReasons = ctx.handlers.continueTask({ task_id: taskId, decision: 'reject_test_modification' });
  assert.equal(/** @type {any} */ (noReasons.body).error.code, 'TASK_SPEC_INVALID');
  assert.equal(existsSync(pendingPath), true, 'pending artifact survives a rejected reject');

  const rejected = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'reject_test_modification',
    feedback: ['Do not touch existing assertions; change only the implementation.'],
  });
  assert.equal(rejected.isError, false, JSON.stringify(rejected.body));
  assert.equal(existsSync(pendingPath), false, 'pending artifact deleted on rejection');
  assert.doesNotMatch(cloneFile(ctx, taskId, 'test/auth/service.test.ts'), /changed assertion/);
  assert.equal(ctx.ledger.getTask(taskId).state, 'running');

  const run2 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run2.isError, false, JSON.stringify(run2.body));
  assert.equal(run2.body.run_outcome, 'awaiting_review');
  // The rejection reasons reached the model's resume brief.
  assert.match(/** @type {string} */ (prompts[1]), /Do not touch existing assertions/);
  ctx.ledger.close();
});

test('control-point decisions bind to blocked_reason, not just the blocked state', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'r', [{ type: 'read', arguments: { path: 'src/auth/service.ts' } }]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const ctx = makeContext(async () => model);
  const created = ctx.handlers.createTask(specFor(repo, {
    budgets: { max_turns: 1, max_actions: 50, max_wall_time_ms: 900_000, max_cost_usd: 1, max_changed_files: 4, max_patch_bytes: 262_144 },
  }));
  taskId = /** @type {string} */ (created.body.task_id);
  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.blocked_reason, 'BUDGET_EXHAUSTED');

  // A stale pending artifact from an earlier control point must NOT let a
  // test-modification decision "resolve" (or commit!) this budget block.
  const pendingPath = join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'pending-patch.json');
  writeFileSync(pendingPath, JSON.stringify({ batch: JSON.parse(batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(GOOD_PATCH)])), test_files_touched: ['test/auth/service.test.ts'] }));
  const rejected = ctx.handlers.continueTask({ task_id: taskId, decision: 'reject_test_modification', feedback: ['wrong control point'] });
  assert.equal(/** @type {any} */ (rejected.body).error.code, 'STALE_STATE');
  assert.equal(existsSync(pendingPath), true, 'a mismatched decision must not consume the artifact');
  const approved = ctx.handlers.continueTask({ task_id: taskId, decision: 'approve_test_modification' });
  assert.equal(/** @type {any} */ (approved.body).error.code, 'STALE_STATE');
  const scopeApproved = ctx.handlers.continueTask({ task_id: taskId, decision: 'approve_scope', revised_spec: specFor(repo) });
  assert.equal(/** @type {any} */ (scopeApproved.body).error.code, 'STALE_STATE');
  assert.equal(ctx.ledger.getTask(taskId).state, 'blocked', 'the real control point is untouched');
  assert.equal(ctx.ledger.getTask(taskId).blocked_reason, 'BUDGET_EXHAUSTED');
  ctx.ledger.close();
});

test('structured feedback objects are journaled and reach the resume brief with bindings (plan §4.4)', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  /** @type {string[]} */
  const prompts = [];
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(GOOD_PATCH)]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const ctx = makeContext(async () => async (turn) => { prompts.push(turn.prompt); return model(turn); });
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'awaiting_review');

  const artifactHash = `sha256:${'ab'.repeat(32)}`;
  const continued = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: [
      { id: 'FB-1', type: 'test_failure', summary: 'Login does not reset the counter.', artifact_hash: artifactHash },
      'plain string feedback still works',
    ],
  });
  assert.equal(continued.isError, false, JSON.stringify(continued.body));

  // The journal keeps the structure, not a stringified rendering.
  const entry = ctx.ledger.recentJournal(taskId, 3).find((e) => e.kind === 'continue_decision');
  const payload = JSON.parse(/** @type {string} */ (entry?.payload_json)).payload;
  assert.deepEqual(payload.feedback[0], {
    id: 'FB-1',
    type: 'test_failure',
    summary: 'Login does not reset the counter.',
    artifact_hash: artifactHash,
  });

  const run2 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run2.isError, false, JSON.stringify(run2.body));
  const resumeBrief = /** @type {string} */ (prompts[prompts.length - 1]);
  assert.match(resumeBrief, /\[test_failure\] FB-1: Login does not reset the counter\. \(evidence: sha256:abab/);
  assert.match(resumeBrief, /plain string feedback still works/);
  ctx.ledger.close();
});

test('structured feedback validates summary, id and artifact_hash fail-closed', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext(async () => null);
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  ctx.ledger.transitionState(taskId, { to: 'awaiting_review', from: ['running'] });

  const noSummary = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: [{ id: 'FB-1', type: 'test_failure' }],
  });
  assert.equal(/** @type {any} */ (noSummary.body).error.code, 'TASK_SPEC_INVALID');
  assert.match(/** @type {any} */ (noSummary.body).error.message, /summary/);

  const badHash = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: [{ summary: 'x', artifact_hash: 'not-a-hash' }],
  });
  assert.equal(/** @type {any} */ (badHash.body).error.code, 'TASK_SPEC_INVALID');
  assert.match(/** @type {any} */ (badHash.body).error.message, /artifact_hash/);

  const badItem = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: [42],
  });
  assert.equal(/** @type {any} */ (badItem.body).error.code, 'TASK_SPEC_INVALID');
  ctx.ledger.close();
});

test('approve_scope widens read_paths through a spec revision', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 's', [{
      type: 'request_scope',
      arguments: {
        requested_allowed_paths: [],
        requested_read_paths: ['src/**'],
        requested_command_ids: [],
        justification: 'need wider reads',
      },
    }]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const ctx = makeContext(async () => model);
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'blocked');

  const noSpec = ctx.handlers.continueTask({ task_id: taskId, decision: 'approve_scope' });
  assert.equal(/** @type {any} */ (noSpec.body).error.code, 'TASK_SPEC_INVALID');

  const widened = specFor(repo, { read_paths: ['src/**', 'test/auth/**'] });
  const approved = ctx.handlers.continueTask({ task_id: taskId, decision: 'approve_scope', revised_spec: widened });
  assert.equal(approved.isError, false, JSON.stringify(approved.body));
  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(task.state, 'running');
  assert.equal(task.spec_revision, 2);
  assert.deepEqual(JSON.parse(task.task_spec_json).read_paths, ['src/**', 'test/auth/**']);
  ctx.ledger.close();
});

test('taskStatus exposes the test-modification control point while blocked (plan §13)', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [patchAction(TEST_PATCH)]),
  ]);
  const ctx = makeContext(async () => model);
  const created = ctx.handlers.createTask(specFor(repo, { allowed_paths: ['src/auth/**', 'test/auth/**'] }));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'blocked');
  assert.equal(run1.body.blocked_reason, 'TEST_MODIFICATION_APPROVAL_REQUIRED');

  // A coordinator resuming after a bridge restart must recover WHAT is
  // pending from the status view alone — the run response is long gone.
  const status = ctx.handlers.taskStatus({ task_id: taskId });
  assert.equal(status.isError, false, JSON.stringify(status.body));
  assert.deepEqual(/** @type {any} */ (status.body).control_point, {
    type: 'test_modification',
    files: ['test/auth/service.test.ts'],
  });

  // Once the control point is resolved the descriptor disappears with it.
  const approved = ctx.handlers.continueTask({ task_id: taskId, decision: 'approve_test_modification' });
  assert.equal(approved.isError, false, JSON.stringify(approved.body));
  const after = ctx.handlers.taskStatus({ task_id: taskId });
  assert.equal(/** @type {any} */ (after.body).control_point, undefined);
  ctx.ledger.close();
});

test('taskStatus exposes the scope-approval control point while blocked (plan §13)', skip, async () => {
  const repo = makeRepo();
  let taskId = '';
  const requestedScope = {
    requested_allowed_paths: [],
    requested_read_paths: ['src/**'],
    requested_command_ids: [],
    justification: 'need wider reads',
  };
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 's', [{
      type: 'request_scope',
      arguments: requestedScope,
    }]),
  ]);
  const ctx = makeContext(async () => model);
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'blocked');
  assert.equal(run1.body.blocked_reason, 'SCOPE_APPROVAL_REQUIRED');

  const status = ctx.handlers.taskStatus({ task_id: taskId });
  assert.equal(status.isError, false, JSON.stringify(status.body));
  assert.deepEqual(/** @type {any} */ (status.body).control_point, {
    type: 'scope_approval',
    requested_scope: requestedScope,
  });
  ctx.ledger.close();
});
