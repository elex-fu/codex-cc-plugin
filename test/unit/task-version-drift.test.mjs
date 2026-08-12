import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, detectVersionDrift, openManagedTaskLedger } from '../../mcp/task-tools.mjs';
import { qualifySandboxBackend, persistSandboxQualification } from '../../mcp/sandbox-backend.mjs';

const supported = isTaskLedgerSupported();
const qualification = supported ? qualifySandboxBackend() : { qualified: false };
const skip = supported && qualification.qualified === true
  ? {}
  : { skip: 'node:sqlite or a qualified sandbox backend unavailable' };
// model_policy drift needs no sandbox — only node:sqlite.
const liteSkip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

const IDENTITY_A = `sha256:${'a'.repeat(64)}`;
const IDENTITY_B = `sha256:${'b'.repeat(64)}`;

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

function makeRepo(withPolicy = false) {
  const dir = mkdtempSync(join(tmpdir(), 'task-vd-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'export const v = 1;\n');
  if (withPolicy) {
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(join(dir, '.codex/claude-tasks.json'), COMMAND_POLICY);
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

function specFor(repo, overrides = {}) {
  return {
    task_key: 'drift-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Observe only.',
    profile: 'plan_only',
    allowed_paths: [],
    read_paths: ['src/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Done.' }],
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
    ...overrides,
  };
}

let counter = 0;
function batchOf(ledger, taskId, tag, actions) {
  counter += 1;
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: `bat_${tag}${String(counter).padStart(7, '0')}`,
    expected_checkpoint: ledger.getTask(taskId).current_checkpoint,
    actions: actions.map((action, index) => ({
      schema_version: 1,
      task_id: taskId,
      action_id: `act_${tag}${String(counter).padStart(7, '0')}${index}`,
      reason: 'drift-test',
      ...action,
    })),
  });
}

function makeContext(deps = {}) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-vd-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const turns = [
    () => batchOf(ledger, currentTaskId, 'r', [{ type: 'read', arguments: { path: 'src/a.ts' } }]),
    () => batchOf(ledger, currentTaskId, 'f', [{
      type: 'finish',
      arguments: {
        summary: 'Done.',
        acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: [...ledger.listActionResultHashes(currentTaskId)].pop() }],
        known_risks: [],
      },
    }]),
  ];
  let turnIndex = 0;
  const model = async () => turns[Math.min(turnIndex++, turns.length - 1)]();
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async () => model,
    ...deps,
  });
  return { ledger, handlers, stateRoot };
}

let currentTaskId = '';

test('missing sandbox qualification blocks a patch_test task with VERSION_DRIFT; re-qualification + revision recovers', skip, async () => {
  const repo = makeRepo(true);
  const ctx = makeContext();
  // Qualify at creation (plan §16: the profile gate narrows creation), then
  // LOSE the qualification to put an in-flight task on stale bindings.
  persistSandboxQualification(ctx.stateRoot, qualification);
  const created = ctx.handlers.createTask(specFor(repo, {
    profile: 'patch_test',
    command_ids: ['unit'],
    objective: 'Run the unit command.',
  }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  currentTaskId = /** @type {string} */ (created.body.task_id);
  rmSync(join(ctx.stateRoot, 'qualification'), { recursive: true, force: true });

  // No qualification persisted in this state root → drift block, no model call.
  const blocked = await ctx.handlers.runTask({ task_id: currentTaskId });
  assert.equal(blocked.isError, false, JSON.stringify(blocked.body));
  assert.equal(blocked.body.run_outcome, 'blocked');
  assert.equal(blocked.body.blocked_reason, 'VERSION_DRIFT');
  assert.equal(/** @type {any} */ (blocked.body.run_detail).signal, 'sandbox_qualification');
  assert.equal(ctx.ledger.getTask(currentTaskId).state, 'blocked');
  const driftEvent = ctx.ledger.recentJournal(currentTaskId, 3).find((entry) => entry.kind === 'version_drift');
  assert.ok(driftEvent, 'version_drift journal event missing');

  // A drift-blocked task refuses plain re-runs.
  const rerun = await ctx.handlers.runTask({ task_id: currentTaskId });
  assert.equal(/** @type {any} */ (rerun.body).error.code, 'STALE_STATE');

  // Codex re-qualifies the backend and submits a (bare) spec revision.
  persistSandboxQualification(ctx.stateRoot, qualification);
  const continued = ctx.handlers.continueTask({
    task_id: currentTaskId,
    decision: 'request_changes',
    feedback: [],
    revised_spec: specFor(repo, { profile: 'patch_test', command_ids: ['unit'], objective: 'Run the unit command.' }),
  });
  assert.equal(continued.isError, false, JSON.stringify(continued.body));
  assert.equal(continued.body.state, 'running');

  // The drift is cleared: the task runs to completion.
  const run = await ctx.handlers.runTask({ task_id: currentTaskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');
  ctx.ledger.close();
});

test('creating a patch_test task without a current sandbox qualification fails closed (plan §16)', skip, async () => {
  const repo = makeRepo(true);
  const ctx = makeContext();
  const spec = specFor(repo, { profile: 'patch_test', command_ids: ['unit'], objective: 'Run the unit command.' });

  // No qualification → capability narrowing refuses creation (new tasks
  // never reach the in-flight VERSION_DRIFT path).
  const refused = ctx.handlers.createTask(spec);
  assert.equal(refused.isError, true);
  assert.equal(/** @type {any} */ (refused.body).error.code, 'SANDBOX_UNAVAILABLE');
  assert.equal(ctx.ledger.listActiveTasksByWorkspace('x').length, 0, 'no task row may be created');

  // Qualify → the same spec creates.
  persistSandboxQualification(ctx.stateRoot, qualification);
  const created = ctx.handlers.createTask(spec);
  assert.equal(created.isError, false, JSON.stringify(created.body));

  // plan_only and patch_only are unaffected by the sandbox gate.
  const lite = ctx.handlers.createTask(specFor(repo, { task_key: 'lite-task' }));
  assert.equal(lite.isError, false, JSON.stringify(lite.body));
  ctx.ledger.close();
});

test('command policy drift blocks; a spec revision re-binds the live policy', skip, async () => {
  const repo = makeRepo(true);
  const ctx = makeContext();
  persistSandboxQualification(ctx.stateRoot, qualification);
  const spec = specFor(repo, { profile: 'patch_test', command_ids: ['unit'], objective: 'Run the unit command.' });
  const created = ctx.handlers.createTask(spec);
  currentTaskId = /** @type {string} */ (created.body.task_id);
  const frozenPath = join(ctx.stateRoot, 'tasks', currentTaskId, 'artifacts', 'resolved-commands.json');
  const frozenBefore = JSON.parse(readFileSync(frozenPath, 'utf8')).policy_hash;

  // Codex legitimately edits the workspace command policy.
  writeFileSync(join(repo.dir, '.codex/claude-tasks.json'), COMMAND_POLICY.replace('60000', '60001'));
  execFileSync('git', ['add', '.'], { cwd: repo.dir });
  execFileSync('git', ['commit', '-qm', 'policy tweak'], { cwd: repo.dir });

  const blocked = await ctx.handlers.runTask({ task_id: currentTaskId });
  assert.equal(blocked.body.run_outcome, 'blocked');
  assert.equal(blocked.body.blocked_reason, 'VERSION_DRIFT');
  assert.equal(/** @type {any} */ (blocked.body.run_detail).signal, 'command_policy');

  // Revision re-authorizes the same commands against the live policy.
  const continued = ctx.handlers.continueTask({
    task_id: currentTaskId,
    decision: 'request_changes',
    feedback: [],
    revised_spec: spec,
  });
  assert.equal(continued.isError, false, JSON.stringify(continued.body));
  const frozenAfter = JSON.parse(readFileSync(frozenPath, 'utf8')).policy_hash;
  assert.notEqual(frozenAfter, frozenBefore, 'revision must re-freeze the live policy hash');

  const run = await ctx.handlers.runTask({ task_id: currentTaskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');
  ctx.ledger.close();
});

test('frozen executable identity drift blocks before a command turn', skip, () => {
  const repo = makeRepo(true);
  const ctx = makeContext({ sandboxQualified: () => true });
  persistSandboxQualification(ctx.stateRoot, qualification);
  const spec = specFor(repo, { profile: 'patch_test', command_ids: ['unit'] });
  const created = ctx.handlers.createTask(spec);
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {any} */ (created.body).task_id;
  const frozenPath = join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'resolved-commands.json');
  const frozen = JSON.parse(readFileSync(frozenPath, 'utf8'));
  frozen.commands[0].executable_identity.qualification_id = `sha256:${'f'.repeat(64)}`;
  writeFileSync(frozenPath, JSON.stringify(frozen));
  const drift = detectVersionDrift({
    spec,
    taskId,
    tasksDir: join(ctx.stateRoot, 'tasks'),
  });
  assert.deepEqual(drift?.signal, 'command_executable');
  ctx.ledger.close();
});

test('sandbox qualification drift is rechecked at each command spawn', skip, async () => {
  const repo = makeRepo(true);
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-vd-command-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  let taskId = '';
  let invalidated = false;
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    sandboxQualified: () => true,
    modelFactory: async () => async () => {
      if (!invalidated) {
        rmSync(join(stateRoot, 'qualification'), { recursive: true, force: true });
        invalidated = true;
      }
      return batchOf(ledger, taskId, 'cmd', [{
        type: 'run_registered_command',
        arguments: { command_id: 'unit' },
      }]);
    },
  });
  persistSandboxQualification(stateRoot, qualification);
  const created = handlers.createTask(specFor(repo, {
    task_key: 'sandbox-command-drift',
    profile: 'patch_test',
    command_ids: ['unit'],
  }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  taskId = /** @type {any} */ (created.body).task_id;

  const blocked = await handlers.runTask({ task_id: taskId });
  assert.equal(blocked.isError, false, JSON.stringify(blocked.body));
  assert.equal(blocked.body.run_outcome, 'blocked');
  assert.equal(blocked.body.blocked_reason, 'VERSION_DRIFT');
  assert.equal(blocked.body.run_detail.signal, 'sandbox_qualification');
  assert.equal(ledger.getTask(taskId).state, 'blocked');
  ledger.close();
});

test('model_policy executable drift blocks; revising the declared identity recovers', liteSkip, async () => {
  const repo = makeRepo();
  const policy = { resolved_model_id: 'claude-sonnet-4-5', effort: 'low', claude_executable_identity: IDENTITY_A };
  const ctx = makeContext({ claudeExecutableIdentity: async () => IDENTITY_B });
  const created = ctx.handlers.createTask(specFor(repo, { model_policy: policy }));
  currentTaskId = /** @type {string} */ (created.body.task_id);

  const blocked = await ctx.handlers.runTask({ task_id: currentTaskId });
  assert.equal(blocked.body.run_outcome, 'blocked');
  assert.equal(blocked.body.blocked_reason, 'VERSION_DRIFT');
  assert.equal(/** @type {any} */ (blocked.body.run_detail).signal, 'claude_executable');

  // Codex pins the policy to the executable that actually exists now.
  const continued = ctx.handlers.continueTask({
    task_id: currentTaskId,
    decision: 'request_changes',
    feedback: [],
    revised_spec: specFor(repo, {
      model_policy: { ...policy, claude_executable_identity: IDENTITY_B },
    }),
  });
  assert.equal(continued.isError, false, JSON.stringify(continued.body));

  const run = await ctx.handlers.runTask({ task_id: currentTaskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');
  ctx.ledger.close();
});
