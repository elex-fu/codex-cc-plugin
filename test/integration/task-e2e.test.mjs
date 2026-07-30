/**
 * M5 Codex E2E journey (plan §M5), deterministic edition.
 *
 * Drives the complete coordinator loop the way Codex will:
 *   create → run → result → apply candidate patch to a FRESH copy of the
 *   target workspace → retest → request_changes rework → re-apply →
 *   retest pass → version drift rejection → cancel → plugin restart
 *   compatibility (ledger + journal survive a bridge reopen).
 *
 * The model is a scripted fake Claude; everything else — ledger, clone,
 * gate, patch transaction, evidence binding — is the production path.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src/auth'), { recursive: true });
  writeFileSync(join(dir, 'src/auth/service.ts'), 'export function login() { return true; }\nexport const version = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

/** A second, independent clone of the target — the "Codex applies it" side. */
function cloneTarget(repo) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-target-'));
  execFileSync('git', ['clone', '-q', repo.dir, dir]);
  execFileSync('git', ['checkout', '-q', '--detach', repo.baseRevision], { cwd: dir });
  return dir;
}

function specFor(repo, overrides = {}) {
  return {
    task_key: 'e2e-bump-version',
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

function patchFor(from, to) {
  return [
    'diff --git a/src/auth/service.ts b/src/auth/service.ts',
    '--- a/src/auth/service.ts',
    '+++ b/src/auth/service.ts',
    '@@ -1,2 +1,2 @@',
    ' export function login() { return true; }',
    `-export const version = ${from};`,
    `+export const version = ${to};`,
    '',
  ].join('\n');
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
      reason: 'e2e',
      ...action,
    })),
  });
}

function evidenceHash(ledger, taskId) {
  const hashes = [...ledger.listActionResultHashes(taskId)];
  return hashes[hashes.length - 1];
}

/** The retest Codex runs on the target after applying the candidate. */
function retestOnTarget(targetDir) {
  const content = readFileSync(join(targetDir, 'src/auth/service.ts'), 'utf8');
  return content.includes('export const version = 2;') && content.includes('return true;');
}

test('M5 E2E: full Codex journey with rework, drift, cancel and restart compatibility', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'e2e-state-'));
  let taskId = '';

  // The scripted model: first attempt bumps to the WRONG value (Codex
  // rejects with request_changes), second attempt delivers version = 2.
  const turns = [
    (ledger) => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'p', [{
      type: 'apply_patch',
      arguments: { format: 'unified_diff', patch: patchFor(1, 7) },
    }]),
    (ledger) => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'f', [{
      type: 'finish',
      arguments: { summary: 'Bumped version.', acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash(ledger, taskId) }], known_risks: [] },
    }]),
    // After request_changes: the model sees feedback, patches 7 → 2.
    (ledger) => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'q', [{
      type: 'apply_patch',
      arguments: { format: 'unified_diff', patch: patchFor(7, 2) },
    }]),
    (ledger) => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'g', [{
      type: 'finish',
      arguments: { summary: 'Corrected to version 2.', acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash(ledger, taskId) }], known_risks: [] },
    }]),
  ];
  let turnIndex = 0;
  const model = async () => {
    const turn = turns[Math.min(turnIndex, turns.length - 1)];
    turnIndex += 1;
    return turn(ledger);
  };

  let ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks'), modelFactory: async () => model });

  // --- create → run → result -------------------------------------------
  const created = handlers.createTask(specFor(repo));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  taskId = /** @type {string} */ (created.body.task_id);

  const run1 = await handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'awaiting_review');

  const result1 = handlers.taskResult({ task_id: taskId });
  const candidate1 = /** @type {Record<string, any>} */ (result1.body.candidate);
  assert.equal(candidate1.artifact_type, 'candidate_patch_v1');

  // --- Codex applies + retests: the first candidate FAILS the retest ----
  const target1 = cloneTarget(repo);
  writeFileSync(join(target1, 'candidate.patch'), candidate1.patch);
  execFileSync('git', ['apply', '--check', 'candidate.patch'], { cwd: target1 });
  execFileSync('git', ['apply', 'candidate.patch'], { cwd: target1 });
  assert.equal(retestOnTarget(target1), false, 'first candidate must fail the retest (version 7)');
  // The real workspace was never touched.
  assert.match(readFileSync(join(repo.dir, 'src/auth/service.ts'), 'utf8'), /version = 1;/);

  // --- request_changes rework ------------------------------------------
  const continued = handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: ['Retest failed: the constant must be 2, not 7.'],
  });
  assert.equal(continued.isError, false);

  const run2 = await handlers.runTask({ task_id: taskId });
  assert.equal(run2.isError, false, JSON.stringify(run2.body));
  assert.equal(run2.body.run_outcome, 'awaiting_review');

  const result2 = handlers.taskResult({ task_id: taskId });
  const candidate2 = /** @type {Record<string, any>} */ (result2.body.candidate);
  const target2 = cloneTarget(repo);
  writeFileSync(join(target2, 'candidate.patch'), candidate2.patch);
  execFileSync('git', ['apply', 'candidate.patch'], { cwd: target2 });
  assert.equal(retestOnTarget(target2), true, 'reworked candidate must pass the retest');

  // --- version drift: stale checkpoints are rejected --------------------
  const drifted = handlers.continueTask({
    task_id: taskId,
    expected_checkpoint: /** @type {string} */ (run1.body.current_checkpoint),
    decision: 'request_changes',
    feedback: ['stale'],
  });
  assert.equal(/** @type {any} */ (drifted.body).error.code, 'STALE_CHECKPOINT');

  // --- cancel is terminal -----------------------------------------------
  const cancelled = handlers.taskCancel({ task_id: taskId });
  assert.equal(cancelled.isError, false);
  const runAfterCancel = await handlers.runTask({ task_id: taskId });
  assert.equal(/** @type {any} */ (runAfterCancel.body).error.code, 'STALE_STATE');
  const cancelAgain = handlers.taskCancel({ task_id: taskId });
  assert.equal(cancelAgain.isError, false); // idempotent

  // --- plugin restart/update compatibility ------------------------------
  ledger.close();
  ledger = openManagedTaskLedger(stateRoot); // reopen: boot recovery runs
  const reopened = /** @type {Record<string, any>} */ (ledger.getTask(taskId));
  assert.equal(reopened.state, 'cancelled', 'terminal states survive restart');
  assert.equal(ledger.verifyCheckpoint(taskId), true, 'checkpoint re-derives after reopen');
  const tip = ledger.journalTip(taskId);
  assert.ok(tip.seq > 0, 'journal survives reopen');
  // Status stays discoverable after restart (plan §16 control tools).
  const handlersAfter = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks'), modelFactory: async () => model });
  const status = handlersAfter.taskStatus({ task_id: taskId });
  assert.equal(status.isError, false);
  assert.equal(status.body.state, 'cancelled');
  assert.equal(status.body.checkpoint_consistent, true);
  ledger.close();
});
