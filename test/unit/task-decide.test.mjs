/**
 * claude_task_decide (plan §4.5): the coordinator's terminal verdict.
 * accept/abandon from awaiting_review only, bound to expected_checkpoint
 * AND the candidate artifact hash, journaled as an immutable event.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-decide-repo-'));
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
    task_key: 'decide-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Bump the auth version constant to 2.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/**'],
    read_paths: ['src/auth/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'version constant equals 2' }],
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

function evidenceHash(ledger, taskId) {
  const hashes = [...ledger.listActionResultHashes(taskId)];
  return hashes[hashes.length - 1];
}

function makeContext(modelFactory) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-decide-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  /** @type {any} */
  let currentFactory = modelFactory;
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async (input) => (typeof currentFactory === 'function' ? currentFactory(input) : null),
  });
  return {
    ledger,
    handlers,
    stateRoot,
    /** @param {any} next */
    setModel(next) { currentFactory = async () => next; },
  };
}

/** Drive a patch_only task to awaiting_review; returns context + result. */
async function driveToReview(repo) {
  const ctx = makeContext(null);
  let taskId = '';
  const turns = [
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'p', [
      { type: 'apply_patch', arguments: { format: 'unified_diff', patch: GOOD_PATCH } },
    ]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [{
      type: 'finish',
      arguments: {
        summary: 'Bumped.',
        acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash(ctx.ledger, taskId) }],
        known_risks: [],
      },
    }]),
  ];
  let index = 0;
  const model = async () => turns[Math.min(index++, turns.length - 1)]();
  ctx.setModel(model);
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  const run = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(run.body.run_outcome, 'awaiting_review', JSON.stringify(run.body));
  const result = ctx.handlers.taskResult({ task_id: taskId });
  return { ctx, taskId, result };
}

test('decide accept: binds checkpoint + artifact, journals the verdict, is terminal', skip, async () => {
  const repo = makeRepo();
  const { ctx, taskId, result } = await driveToReview(repo);
  const candidate = /** @type {Record<string, any>} */ (result.body.candidate);

  const decided = ctx.handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: /** @type {string} */ (result.body.current_checkpoint),
    candidate_artifact_hash: candidate.patch_hash,
    decision: 'accept',
    summary: 'Patch and evidence independently verified by Codex.',
  });
  assert.equal(decided.isError, false, JSON.stringify(decided.body));
  assert.equal(decided.body.state, 'accepted');
  assert.equal(decided.body.terminal_reason, 'TASK_ACCEPTED');

  // The verdict is an immutable journal event carrying the artifact hash.
  const decisionEntry = ctx.ledger.recentJournal(taskId, 4).find((entry) => entry.kind === 'task_decision');
  assert.ok(decisionEntry, 'task_decision journal event missing');
  const payload = JSON.parse(/** @type {string} */ (decisionEntry.payload_json));
  assert.equal(payload.payload.decision, 'accept');
  assert.equal(payload.payload.candidate_artifact_hash, candidate.patch_hash);
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);

  // Terminal: no rerun, no re-decide, no request_changes.
  const rerun = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(/** @type {any} */ (rerun.body).error.code, 'STALE_STATE');
  const redecide = ctx.handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: /** @type {string} */ (decided.body.current_checkpoint),
    candidate_artifact_hash: candidate.patch_hash,
    decision: 'abandon',
  });
  assert.equal(/** @type {any} */ (redecide.body).error.code, 'STALE_STATE');
  const continued = ctx.handlers.continueTask({ task_id: taskId, decision: 'request_changes', feedback: ['too late'] });
  assert.equal(/** @type {any} */ (continued.body).error.code, 'STALE_STATE');
  // Result stays discoverable for the record (plan §16).
  const after = ctx.handlers.taskResult({ task_id: taskId });
  assert.equal(after.isError, false);
  assert.equal(after.body.state, 'accepted');
  ctx.ledger.close();
});

test('decide abandon: symmetric terminal path', skip, async () => {
  const repo = makeRepo();
  const { ctx, taskId, result } = await driveToReview(repo);
  const candidate = /** @type {Record<string, any>} */ (result.body.candidate);

  const decided = ctx.handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: /** @type {string} */ (result.body.current_checkpoint),
    candidate_artifact_hash: candidate.patch_hash,
    decision: 'abandon',
  });
  assert.equal(decided.isError, false, JSON.stringify(decided.body));
  assert.equal(decided.body.state, 'abandoned');
  assert.equal(decided.body.terminal_reason, 'TASK_ABANDONED');
  ctx.ledger.close();
});

test('decide rejects drifted checkpoint, drifted artifact and wrong state', skip, async () => {
  const repo = makeRepo();
  const { ctx, taskId, result } = await driveToReview(repo);
  const candidate = /** @type {Record<string, any>} */ (result.body.candidate);

  const staleCheckpoint = ctx.handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: 'sha256:' + '0'.repeat(64),
    candidate_artifact_hash: candidate.patch_hash,
    decision: 'accept',
  });
  assert.equal(/** @type {any} */ (staleCheckpoint.body).error.code, 'STALE_CHECKPOINT');

  const driftedArtifact = ctx.handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: /** @type {string} */ (result.body.current_checkpoint),
    candidate_artifact_hash: 'sha256:' + '1'.repeat(64),
    decision: 'accept',
  });
  assert.equal(/** @type {any} */ (driftedArtifact.body).error.code, 'TASK_CONFLICT');

  // A second task on the same workspace with overlapping write scope is
  // refused while the first is non-terminal (plan §10.1) — so the
  // wrong-state probe uses a different repo.
  const conflicted = ctx.handlers.createTask(specFor(repo, { task_key: 'decide-task-fresh' }));
  assert.equal(/** @type {any} */ (conflicted.body).error.code, 'TASK_SCOPE_CONFLICT');

  const repo2 = makeRepo();
  const fresh = ctx.handlers.createTask(specFor(repo2, { task_key: 'decide-task-fresh' }));
  const wrongState = ctx.handlers.taskDecide({
    task_id: /** @type {string} */ (fresh.body.task_id),
    expected_checkpoint: /** @type {string} */ (fresh.body.current_checkpoint),
    candidate_artifact_hash: 'sha256:' + '2'.repeat(64),
    decision: 'accept',
  });
  assert.equal(/** @type {any} */ (wrongState.body).error.code, 'STALE_STATE');
  ctx.ledger.close();
});

test('decide binds the journal hash for plan_only candidates', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-decide-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  let taskId = '';
  const turns = [
    () => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'r', [
      { type: 'read', arguments: { path: 'src/auth/service.ts' } },
    ]),
    () => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'f', [{
      type: 'finish',
      arguments: {
        summary: 'Analyzed.',
        acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash(ledger, taskId) }],
        known_risks: [],
      },
    }]),
  ];
  let index = 0;
  const model = async () => turns[Math.min(index++, turns.length - 1)]();
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks'), modelFactory: async () => model });

  const created = handlers.createTask(specFor(repo, { profile: 'plan_only', allowed_paths: [] }));
  taskId = /** @type {string} */ (created.body.task_id);
  const run = await handlers.runTask({ task_id: taskId });
  assert.equal(run.body.run_outcome, 'awaiting_review', JSON.stringify(run.body));
  const result = handlers.taskResult({ task_id: taskId });
  const candidate = /** @type {Record<string, any>} */ (result.body.candidate);
  assert.equal(candidate.artifact_type, 'analysis_bundle_v1');

  const decided = handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: /** @type {string} */ (result.body.current_checkpoint),
    candidate_artifact_hash: candidate.journal_hash,
    decision: 'accept',
  });
  assert.equal(decided.isError, false, JSON.stringify(decided.body));
  assert.equal(decided.body.state, 'accepted');
  ledger.close();
});

test('result after a rework cycle reflects the LATEST finish, not the first', skip, async () => {
  const repo = makeRepo();
  const { ctx, taskId, result } = await driveToReview(repo);
  assert.equal(/** @type {Record<string, any>} */ (result.body.candidate).summary, 'Bumped.');

  // Codex sends the candidate back; Claude finishes again with a new summary.
  const continued = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: ['Summary must mention the rework.'],
  });
  assert.equal(continued.isError, false, JSON.stringify(continued.body));
  const reworkTurns = [
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'g', [{
      type: 'finish',
      arguments: {
        summary: 'Reworked.',
        acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash(ctx.ledger, taskId) }],
        known_risks: [],
      },
    }]),
  ];
  let reworkIndex = 0;
  ctx.setModel(async () => reworkTurns[Math.min(reworkIndex++, reworkTurns.length - 1)]());
  const rerun = await ctx.handlers.runTask({ task_id: taskId });
  assert.equal(rerun.body.run_outcome, 'awaiting_review', JSON.stringify(rerun.body));

  // Two finish actions are now committed; the candidate must describe the
  // newest one — stale acceptance coverage would mislead the verdict.
  const reread = ctx.handlers.taskResult({ task_id: taskId });
  const candidate = /** @type {Record<string, any>} */ (reread.body.candidate);
  assert.equal(candidate.summary, 'Reworked.');
  assert.equal(candidate.checkpoint_hash, reread.body.current_checkpoint);
  ctx.ledger.close();
});
