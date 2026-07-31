/**
 * §18 final acceptance scenario, deterministic edition.
 *
 * One patch_test task through the production path with the REAL
 * sandboxed command executor (Seatbelt-qualified on this host):
 *
 *   read → patch test file (control point BLOCKS) → Codex approves →
 *   registered command FAILS (checkpoint-bound evidence) → rework on the
 *   same task → command PASSES → finish → Codex verifies the candidate
 *   on an independent clone → decide(accept) → simulated target drift:
 *   Codex stops applying and opens a repair task on the new revision —
 *   the bridge never claims drift detection of its own → ledger reopen
 *   keeps every verdict verifiable.
 *
 * Skips when sandbox-exec qualification is unavailable.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';
import { qualifySandboxBackend, persistSandboxQualification } from '../../mcp/sandbox-backend.mjs';

const supported = isTaskLedgerSupported();
const qualification = supported ? qualifySandboxBackend() : { qualified: false };
const skip = supported && qualification.qualified === true
  ? {}
  : { skip: 'node:sqlite or a qualified sandbox backend unavailable' };

const COUNTER_SRC = 'export function createCounter() {\n  return { count: 0, increment() { this.count += 1; }, reset() {} };\n}\n';
const COUNTER_TEST = [
  "import { test } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { createCounter } from '../src/counter.js';",
  '',
  "test('reset clears the count', () => {",
  '  const c = createCounter();',
  '  c.increment();',
  '  c.reset();',
  '  assert.equal(c.count, 0);',
  '});',
  '',
].join('\n');
const COMMAND_POLICY = JSON.stringify({
  schema_version: 1,
  commands: {
    unit: {
      argv: ['node', '--test', 'test/counter.test.js'],
      cwd: '.',
      timeout_ms: 60_000,
      network: 'deny',
      writable_paths: [],
      max_stdout_bytes: 1_048_576,
      max_stderr_bytes: 262_144,
    },
  },
}, null, 2);

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 's18-fixture-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 's18@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 's18'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  mkdirSync(join(dir, '.codex'), { recursive: true });
  writeFileSync(join(dir, 'src/counter.js'), COUNTER_SRC);
  writeFileSync(join(dir, 'test/counter.test.js'), COUNTER_TEST);
  writeFileSync(join(dir, '.codex/claude-tasks.json'), COMMAND_POLICY);
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

/** The new assertion is legitimate — Codex will approve the control point. */
const TEST_PATCH = [
  'diff --git a/test/counter.test.js b/test/counter.test.js',
  '--- a/test/counter.test.js',
  '+++ b/test/counter.test.js',
  '@@ -5,5 +5,6 @@',
  " test('reset clears the count', () => {",
  '   const c = createCounter();',
  '   c.increment();',
  '+  assert.equal(c.count, 1);',
  '   c.reset();',
  '   assert.equal(c.count, 0);',
  '',
].join('\n');

const FIX_PATCH = [
  'diff --git a/src/counter.js b/src/counter.js',
  '--- a/src/counter.js',
  '+++ b/src/counter.js',
  '@@ -1,3 +1,3 @@',
  ' export function createCounter() {',
  '-  return { count: 0, increment() { this.count += 1; }, reset() {} };',
  '+  return { count: 0, increment() { this.count += 1; }, reset() { this.count = 0; } };',
  ' }',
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
      reason: 's18',
      ...action,
    })),
  });
}

test('§18: patch_test acceptance — control point, failing evidence, rework, decide(accept), drift repair', skip, async () => {
  const fixture = makeFixture();
  const stateRoot = mkdtempSync(join(tmpdir(), 's18-state-'));
  persistSandboxQualification(stateRoot, qualification);

  const ledger = openManagedTaskLedger(stateRoot);
  let taskId = '';
  const turns = [
    (cp) => batchOf(taskId, cp, 'r', [{ type: 'read', arguments: { path: 'src/counter.js' } }]),
    (cp) => batchOf(taskId, cp, 't', [{ type: 'apply_patch', arguments: { format: 'unified_diff', patch: TEST_PATCH } }]),
    (cp) => batchOf(taskId, cp, 'c', [{ type: 'run_registered_command', arguments: { command_id: 'unit' } }]),
    (cp) => batchOf(taskId, cp, 'f', [{ type: 'apply_patch', arguments: { format: 'unified_diff', patch: FIX_PATCH } }]),
    (cp) => batchOf(taskId, cp, 'd', [{ type: 'run_registered_command', arguments: { command_id: 'unit' } }]),
    (cp) => batchOf(taskId, cp, 'g', [{
      type: 'finish',
      arguments: {
        summary: 'reset() now clears the count; unit command passes.',
        acceptance_coverage: [{
          criterion_id: 'AC-1',
          evidence_hash: [...ledger.listActionResultHashes(taskId)].pop(),
        }],
        known_risks: [],
      },
    }]),
  ];
  let turnIndex = 0;
  const model = async () => turns[Math.min(turnIndex++, turns.length - 1)](ledger.getTask(taskId).current_checkpoint);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks'), modelFactory: async () => model });

  // --- create (patch_test with a registered command) ----------------------
  const created = handlers.createTask({
    task_key: 's18-acceptance',
    workspace_root: fixture.dir,
    base_revision: fixture.baseRevision,
    objective: 'Make the registered unit command pass: counter.reset() must clear the count. Strengthen the test first.',
    profile: 'patch_test',
    model_policy: { resolved_model_id: 'scripted-fake', effort: 'low' },
    allowed_paths: ['src/**', 'test/**'],
    read_paths: ['src/**', 'test/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'registered command unit exits 0' }],
    command_ids: ['unit'],
    budgets: {
      max_turns: 20,
      max_actions: 50,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1,
      max_changed_files: 4,
      max_patch_bytes: 262_144,
    },
    depends_on: [],
    seed_patches: [],
  });
  assert.equal(created.isError, false, JSON.stringify(created.body));
  taskId = /** @type {string} */ (created.body.task_id);

  // --- run 1: test-file patch hits the control point ----------------------
  const run1 = await handlers.runTask({ task_id: taskId });
  assert.equal(run1.body.run_outcome, 'blocked');
  assert.equal(run1.body.blocked_reason, 'TEST_MODIFICATION_APPROVAL_REQUIRED');
  // Nothing was written: the clone's test file is still the base version.
  const cloneTest = readFileSync(join(stateRoot, 'tasks', taskId, 'clone', 'test/counter.test.js'), 'utf8');
  assert.equal(cloneTest, COUNTER_TEST);

  // --- Codex approves the assertion change --------------------------------
  const approved = handlers.continueTask({ task_id: taskId, decision: 'approve_test_modification' });
  assert.equal(approved.isError, false, JSON.stringify(approved.body));

  // --- run 2: failing evidence → rework → passing evidence → finish -------
  const run2 = await handlers.runTask({ task_id: taskId });
  assert.equal(run2.isError, false, JSON.stringify(run2.body));
  assert.equal(run2.body.run_outcome, 'awaiting_review');

  const result = handlers.taskResult({ task_id: taskId });
  const candidate = /** @type {Record<string, any>} */ (result.body.candidate);
  assert.equal(candidate.artifact_type, 'candidate_patch_v1');
  // §8 evidence: one failing + one passing record, each checkpoint-bound,
  // definition/environment-hashed, zero residual processes.
  const evidence = /** @type {Array<Record<string, any>>} */ (candidate.test_evidence);
  assert.equal(evidence.length, 2);
  assert.equal(evidence[0].exit_code, 1, 'first command run must FAIL (buggy implementation)');
  assert.equal(evidence[1].exit_code, 0, 'reworked command run must pass');
  for (const entry of evidence) {
    assert.match(entry.input_checkpoint_hash, /^sha256:/);
    assert.match(entry.resulting_checkpoint_hash, /^sha256:/);
    assert.match(entry.command_definition_hash, /^sha256:/);
    assert.match(entry.environment_hash, /^sha256:/);
    assert.equal(entry.residual_processes, 0);
    assert.equal(entry.sandbox_backend, 'sandbox-exec-seatbelt');
  }

  // The managed workspace was never touched by any of this.
  assert.equal(readFileSync(join(fixture.dir, 'src/counter.js'), 'utf8'), COUNTER_SRC);
  assert.equal(readFileSync(join(fixture.dir, 'test/counter.test.js'), 'utf8'), COUNTER_TEST);

  // --- Codex verifies on an independent clone ------------------------------
  const targetHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.dir, encoding: 'utf8' }).trim();
  assert.equal(targetHead, fixture.baseRevision, 'target drifted before verification — stop (§11 step 7)');
  const verifyDir = mkdtempSync(join(tmpdir(), 's18-verify-'));
  execFileSync('git', ['clone', '-q', fixture.dir, verifyDir]);
  execFileSync('git', ['checkout', '-q', '--detach', fixture.baseRevision], { cwd: verifyDir });
  writeFileSync(join(verifyDir, 'candidate.patch'), candidate.patch);
  execFileSync('git', ['apply', '--check', 'candidate.patch'], { cwd: verifyDir });
  execFileSync('git', ['apply', 'candidate.patch'], { cwd: verifyDir });
  const retest = spawnSync('node', ['--test', 'test/counter.test.js'], { cwd: verifyDir, encoding: 'utf8' });
  assert.equal(retest.status, 0, `verification clone retest failed: ${retest.stderr.slice(0, 300)}`);

  // --- decide(accept), bound to checkpoint + artifact ----------------------
  const decided = handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: /** @type {string} */ (result.body.current_checkpoint),
    candidate_artifact_hash: candidate.patch_hash,
    decision: 'accept',
    summary: 'Candidate verified on an independent clone; registered command passes.',
  });
  assert.equal(decided.isError, false, JSON.stringify(decided.body));
  assert.equal(decided.body.state, 'accepted');

  // --- simulated target drift: Codex stops, opens a repair task ------------
  writeFileSync(join(fixture.dir, 'src/counter.js'), `${COUNTER_SRC}// drifted by another change\n`);
  execFileSync('git', ['add', '.'], { cwd: fixture.dir });
  execFileSync('git', ['commit', '-qm', 'unrelated drift'], { cwd: fixture.dir });
  const driftedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.dir, encoding: 'utf8' }).trim();
  assert.notEqual(driftedHead, fixture.baseRevision);
  // The bridge has no target-drift signal to give — detection is Codex's
  // local revision check (§11), and the repair is a NEW task on the new
  // base, never a three-way merge.
  const repair = handlers.createTask({
    task_key: 's18-repair',
    workspace_root: fixture.dir,
    base_revision: driftedHead,
    objective: 'Re-apply the accepted counter fix onto the drifted base.',
    profile: 'patch_only',
    allowed_paths: ['src/**'],
    read_paths: ['src/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'reset clears the count' }],
    command_ids: [],
    budgets: {
      max_turns: 10,
      max_actions: 20,
      max_wall_time_ms: 600_000,
      max_cost_usd: 1,
      max_changed_files: 2,
      max_patch_bytes: 65_536,
    },
    depends_on: ['s18-acceptance'],
    seed_patches: [],
  });
  assert.equal(repair.isError, false, JSON.stringify(repair.body));
  assert.notEqual(repair.body.task_id, taskId);
  // The accepted task's scope is free for the repair task (terminal → no conflict).
  assert.equal(ledger.getTask(taskId).state, 'accepted');

  // --- restart: verdicts and evidence survive ------------------------------
  ledger.close();
  const reopened = openManagedTaskLedger(stateRoot);
  const after = /** @type {Record<string, any>} */ (reopened.getTask(taskId));
  assert.equal(after.state, 'accepted');
  assert.equal(after.terminal_reason, 'TASK_ACCEPTED');
  assert.equal(reopened.verifyCheckpoint(taskId), true);
  const verdict = reopened.recentJournal(taskId, 4).find((entry) => entry.kind === 'task_decision');
  assert.ok(verdict, 'task_decision journal event missing after restart');
  reopened.close();
});
