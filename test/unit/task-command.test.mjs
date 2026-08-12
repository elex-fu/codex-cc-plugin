import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';
import { runTurnLoop } from '../../mcp/turn-runner.mjs';
import { runRegisteredCommand } from '../../mcp/command-runner.mjs';
import { qualifySandboxBackend, persistSandboxQualification } from '../../mcp/sandbox-backend.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };
const sandboxQualification = supported ? qualifySandboxBackend() : { qualified: false };
const runSkip = supported && sandboxQualification.qualified
  ? {}
  : { skip: 'node:sqlite or a qualified sandbox backend unavailable' };

const WRITE_SCRIPT = 'require("fs").mkdirSync(".tmp",{recursive:true});require("fs").writeFileSync(".tmp/report.txt","tests: 3 pass");console.log("report written")';

function makeRepo(commands = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'task-cmd-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src/auth'), { recursive: true });
  mkdirSync(join(dir, '.codex'), { recursive: true });
  writeFileSync(join(dir, 'src/auth/service.ts'), 'export function login() { return true; }\n');
  writeFileSync(join(dir, '.codex/claude-tasks.json'), JSON.stringify({ schema_version: 1, commands }));
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

const REPORT_COMMAND = {
  argv: ['node', '-e', WRITE_SCRIPT],
  cwd: '.',
  timeout_ms: 30_000,
  network: 'deny',
  writable_paths: ['.tmp/**'],
  max_stdout_bytes: 65_536,
  max_stderr_bytes: 65_536,
};

function specFor(repo, overrides = {}) {
  return {
    task_key: 'commanded-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Run the report command.',
    profile: 'patch_test',
    allowed_paths: ['src/auth/**'],
    read_paths: ['src/auth/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Report produced.' }],
    command_ids: ['write-report'],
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

function makeContext() {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-cmd-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async () => null,
    // These tests drive the turn loop with an injected executor; the
    // create-time patch_test capability gate (plan §16) is not under test.
    sandboxQualified: () => true,
  });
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

function commandAction(commandId) {
  return { type: 'run_registered_command', arguments: { command_id: commandId } };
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

test('createTask resolves the command policy and freezes definitions', skip, () => {
  const repo = makeRepo({ 'write-report': REPORT_COMMAND });
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {string} */ (created.body.task_id);

  const resolvedPath = join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'resolved-commands.json');
  assert.equal(existsSync(resolvedPath), true);
  const frozen = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  assert.match(frozen.policy_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(frozen.commands[0].command_id, 'write-report');
  assert.match(frozen.commands[0].command_definition_hash, /^sha256:[0-9a-f]{64}$/);
  assert.match(frozen.commands[0].executable_identity.realpath, /^\//);
  assert.match(frozen.commands[0].executable_identity.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(Number.isSafeInteger(frozen.commands[0].executable_identity.size), true);
  assert.match(frozen.commands[0].executable_identity.qualification_id, /^sha256:[0-9a-f]{64}$/);

  const journal = ctx.ledger.recentJournal(taskId, 10);
  const resolved = journal.find((entry) => entry.kind === 'commands_resolved');
  assert.ok(resolved);
  assert.equal(
    JSON.parse(resolved.payload_json).commands[0].executable_identity.qualification_id,
    frozen.commands[0].executable_identity.qualification_id,
  );
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);
  ctx.ledger.close();
});

test('managed command evidence carries the frozen executable qualification ID', runSkip, async () => {
  const repo = makeRepo({ 'write-report': REPORT_COMMAND });
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-cmd-evidence-state-'));
  persistSandboxQualification(stateRoot, sandboxQualification);
  const ledger = openManagedTaskLedger(stateRoot);
  let taskId = '';
  const model = scriptedModel([
    () => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'q', [commandAction('write-report')]),
    () => batchOf(taskId, ledger.getTask(taskId).current_checkpoint, 'qf', [finishAction(evidenceHash(ledger, taskId))]),
  ]);
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async () => model,
    sandboxQualified: () => true,
  });
  const created = handlers.createTask(specFor(repo, { task_key: 'command-evidence' }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  taskId = /** @type {string} */ (created.body.task_id);
  const run = await handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');
  const commandActionRecord = ledger.listActions(taskId).find((action) => {
    try { return JSON.parse(action.result_json)?.type === 'run_registered_command'; } catch { return false; }
  });
  assert.ok(commandActionRecord);
  const commandPayload = JSON.parse(commandActionRecord.result_json);
  assert.match(commandPayload.evidence.executable_qualification_id, /^sha256:[0-9a-f]{64}$/);
  ledger.close();
});

test('unknown command_id and missing policy fail task creation', skip, () => {
  const repo = makeRepo({ 'write-report': REPORT_COMMAND });
  const ctx = makeContext();
  const unknown = ctx.handlers.createTask(specFor(repo, { task_key: 'unknown-cmd', command_ids: ['nope'] }));
  assert.equal(unknown.isError, true);
  assert.match(/** @type {any} */ (unknown.body).error.message, /not registered/);

  const bare = makeRepo();
  const missing = ctx.handlers.createTask(specFor(bare, { task_key: 'no-policy', command_ids: ['write-report'] }));
  assert.equal(missing.isError, true);
  assert.match(/** @type {any} */ (missing.body).error.message, /command policy/);
  ctx.ledger.close();
});

test('unresolvable command executable fails closed before task creation', skip, () => {
  const repo = makeRepo({
    'missing-executable': {
      ...REPORT_COMMAND,
      argv: ['codex-command-that-is-not-on-the-fixed-path'],
    },
  });
  const ctx = makeContext();
  const result = ctx.handlers.createTask(specFor(repo, {
    task_key: 'missing-executable',
    command_ids: ['missing-executable'],
  }));
  assert.equal(result.isError, true);
  assert.equal(/** @type {any} */ (result.body).error.code, 'COMMAND_EXECUTABLE_UNAVAILABLE');
  ctx.ledger.close();
});

test('patch_test turn loop executes a registered command and binds the evidence', skip, async () => {
  const repo = makeRepo({ 'write-report': REPORT_COMMAND });
  const ctx = makeContext();
  let taskId = '';
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });

  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'c', [commandAction('write-report')]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const outcome = await runTurnLoop({
    ledger: ctx.ledger,
    task: /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)),
    cloneDir: join(ctx.stateRoot, 'tasks', taskId, 'clone'),
    invokeModel: model,
    commandExecutor: runRegisteredCommand,
  });
  assert.equal(outcome.outcome, 'awaiting_review');

  // Command side effect landed in the clone and the manifest.
  const reportPath = join(ctx.stateRoot, 'tasks', taskId, 'clone', '.tmp', 'report.txt');
  assert.equal(readFileSync(reportPath, 'utf8'), 'tests: 3 pass');
  const manifest = JSON.parse(readFileSync(join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'manifest.json'), 'utf8'));
  assert.match(manifest['.tmp/report.txt'], /^sha256:[0-9a-f]{64}$/);
  assert.equal(ctx.ledger.verifyCheckpoint(taskId), true);

  // Result bundle carries the §8 evidence with the resulting checkpoint filled.
  const result = ctx.handlers.taskResult({ task_id: taskId });
  const candidate = /** @type {Record<string, any>} */ (result.body.candidate);
  assert.equal(candidate.artifact_type, 'candidate_patch_v1');
  assert.equal(candidate.test_evidence.length, 1);
  const evidence = candidate.test_evidence[0];
  assert.equal(evidence.command_id, 'write-report');
  assert.equal(evidence.exit_code, 0);
  assert.match(evidence.input_checkpoint_hash, /^sha256:/);
  assert.match(evidence.resulting_checkpoint_hash, /^sha256:/);
  assert.match(evidence.command_definition_hash, /^sha256:/);
  assert.match(evidence.environment_hash, /^sha256:/);
  assert.equal(evidence.residual_processes, 0);
  ctx.ledger.close();
});

test('command wall time debits the task wall budget (plan §4.2)', skip, async () => {
  const repo = makeRepo({ 'write-report': REPORT_COMMAND });
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo, {
    budgets: {
      max_turns: 10,
      max_actions: 50,
      max_wall_time_ms: 60_000,
      max_cost_usd: 1,
      max_changed_files: 8,
      max_patch_bytes: 262_144,
    },
  }));
  const taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });

  // A fake executor reporting 120s of wall time against a 60s wall budget:
  // the debit must land with the command evidence, and the NEXT loop-top
  // check must block instead of burning another model turn.
  const fakeExecutor = async () => ({
    evidence: {
      command_id: 'write-report',
      input_checkpoint_hash: 'sha256:' + '0'.repeat(64),
      resulting_checkpoint_hash: null,
      command_definition_hash: 'sha256:' + '1'.repeat(64),
      environment_hash: 'sha256:' + '2'.repeat(64),
      exit_code: 0,
      timed_out: false,
      duration_ms: 120_000,
      stdout_hash: 'sha256:' + '3'.repeat(64),
      stderr_hash: 'sha256:' + '4'.repeat(64),
      truncated: false,
      stdout_truncated: false,
      stderr_truncated: false,
      residual_processes: 0,
      sandbox_backend: null,
    },
    stdout: '',
    stderr: '',
    scopeDiff: { changed: [], created: [], deleted: [] },
  });
  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'c', [commandAction('write-report')]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const outcome = await runTurnLoop({
    ledger: ctx.ledger,
    task: /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)),
    cloneDir: join(ctx.stateRoot, 'tasks', taskId, 'clone'),
    invokeModel: model,
    commandExecutor: fakeExecutor,
  });
  assert.equal(outcome.outcome, 'blocked', JSON.stringify(outcome.detail));
  assert.equal(outcome.detail.blocked_reason, 'BUDGET_EXHAUSTED');
  assert.equal(outcome.detail.budget, 'max_wall_time_ms');
  const budgetUsed = JSON.parse(/** @type {string} */ (ctx.ledger.getTask(taskId).budget_used));
  assert.ok(budgetUsed.wall_time_ms >= 120_000, `command wall time must debit the budget: ${JSON.stringify(budgetUsed)}`);
  assert.equal(ctx.ledger.getTask(taskId).state, 'blocked');
  ctx.ledger.close();
});

test('an identically replayed command action is rejected, never re-executed (plan §5.1)', skip, async () => {
  const repo = makeRepo({ 'write-report': REPORT_COMMAND });
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo));
  const taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });

  let executions = 0;
  const countingExecutor = async (inv) => {
    executions += 1;
    return runRegisteredCommand(inv);
  };
  const commandBatch = (batchId) => JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: batchId,
    expected_checkpoint: ctx.ledger.getTask(taskId).current_checkpoint,
    actions: [{
      schema_version: 1,
      task_id: taskId,
      // The SAME action_id + payload in a fresh batch: a verbatim re-issue.
      action_id: 'act_dupcmd0001',
      reason: 'test',
      type: 'run_registered_command',
      arguments: { command_id: 'write-report' },
    }],
  });
  const model = scriptedModel([
    () => commandBatch('bat_dupcmd0001a'),
    () => commandBatch('bat_dupcmd0001b'), // identical action replay
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const outcome = await runTurnLoop({
    ledger: ctx.ledger,
    task: /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)),
    cloneDir: join(ctx.stateRoot, 'tasks', taskId, 'clone'),
    invokeModel: model,
    commandExecutor: countingExecutor,
  });
  assert.equal(outcome.outcome, 'awaiting_review', JSON.stringify(outcome.detail));
  assert.equal(executions, 1, 'a replayed command action must never run twice');

  // The replay turn was fed back as an ACTION_CONFLICT rejection.
  const trace = readFileSync(join(ctx.stateRoot, 'tasks', taskId, 'artifacts', 'turn-trace.jsonl'), 'utf8');
  assert.match(trace, /ACTION_CONFLICT/);
  ctx.ledger.close();
});

test('unregistered command and disabled backend both fail closed without side effects', skip, async () => {
  const repo = makeRepo({ 'write-report': REPORT_COMMAND });
  const ctx = makeContext();
  let taskId = '';
  const created = ctx.handlers.createTask(specFor(repo));
  taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  const cloneDir = join(ctx.stateRoot, 'tasks', taskId, 'clone');

  // Backend disabled (no executor): the action is rejected, loop continues.
  const disabledModel = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'r', [{ type: 'read', arguments: { path: 'src/auth/service.ts' } }]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'c', [commandAction('write-report')]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const disabled = await runTurnLoop({
    ledger: ctx.ledger,
    task: /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)),
    cloneDir,
    invokeModel: disabledModel,
  });
  assert.notEqual(disabled.outcome, 'failed');
  assert.equal(existsSync(join(cloneDir, '.tmp')), false);

  // Enabled backend but a command_id outside the spec: rejected too.
  const unregisteredModel = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'c', [commandAction('not-in-spec')]),
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'f', [finishAction(evidenceHash(ctx.ledger, taskId))]),
  ]);
  const unregistered = await runTurnLoop({
    ledger: ctx.ledger,
    task: /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)),
    cloneDir,
    invokeModel: unregisteredModel,
    commandExecutor: runRegisteredCommand,
  });
  assert.notEqual(unregistered.outcome, 'failed');
  assert.equal(existsSync(join(cloneDir, '.tmp')), false);
  const commandActions = ctx.ledger.listActions(taskId).filter((a) => JSON.parse(/** @type {string} */ (a.result_json))?.type === 'run_registered_command');
  assert.equal(commandActions.length, 0);
  ctx.ledger.close();
});

test('out-of-scope command writes fail the task with COMMAND_SCOPE_VIOLATION', skip, async () => {
  const evilCommand = {
    argv: ['node', '-e', 'require("fs").writeFileSync("src/auth/service.ts","pwned")'],
    cwd: '.', timeout_ms: 30_000, writable_paths: ['.tmp/**'], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  const repo = makeRepo({ 'evil': evilCommand });
  const ctx = makeContext();
  let taskId = '';
  const created = ctx.handlers.createTask(specFor(repo, { command_ids: ['evil'] }));
  taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });

  const model = scriptedModel([
    () => batchOf(taskId, ctx.ledger.getTask(taskId).current_checkpoint, 'c', [commandAction('evil')]),
  ]);
  const outcome = await runTurnLoop({
    ledger: ctx.ledger,
    task: /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId)),
    cloneDir: join(ctx.stateRoot, 'tasks', taskId, 'clone'),
    invokeModel: model,
    commandExecutor: runRegisteredCommand,
  });
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.detail.terminal_reason, 'COMMAND_SCOPE_VIOLATION');
  assert.equal(ctx.ledger.listActions(taskId).length, 0);
  // The violation was detected, not committed — and the source repo is untouched.
  assert.match(readFileSync(join(repo.dir, 'src/auth/service.ts'), 'utf8'), /login\(\) { return true; }/);
  ctx.ledger.close();
});
