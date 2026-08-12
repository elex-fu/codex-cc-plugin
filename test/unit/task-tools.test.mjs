import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import {
  createTaskToolHandlers,
  openManagedTaskLedger,
  protectedPathViolation,
} from '../../mcp/task-tools.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-tools-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'main.ts'), 'export const x = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, baseRevision };
}

function makeDependencyRepo() {
  const repo = makeGitRepo();
  writeFileSync(join(repo.dir, 'package.json'), '{"name":"task-fixture","dependencies":{"fixture":"1.0.0"}}\n');
  writeFileSync(join(repo.dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  execFileSync('git', ['add', 'package.json', 'package-lock.json'], { cwd: repo.dir });
  execFileSync('git', ['commit', '-qm', 'dependencies'], { cwd: repo.dir });
  return { ...repo, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim() };
}

function makeContext() {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-tools-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks') });
  return { ledger, handlers, stateRoot };
}

function specFor(repo, overrides = {}) {
  return {
    task_key: 'auth-rate-limit-core',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Implement per-account login rate limiting.',
    profile: 'patch_only',
    allowed_paths: ['src/**'],
    read_paths: ['src/**', 'package.json'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Fifth failed attempt is rejected.' }],
    command_ids: [],
    budgets: {
      max_turns: 60,
      max_actions: 300,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1.5,
      max_changed_files: 8,
      max_patch_bytes: 262_144,
    },
    depends_on: [],
    seed_patches: [],
    ...overrides,
  };
}

test('protectedPathViolation hard-rejects policy and git paths', () => {
  assert.equal(protectedPathViolation('.codex/claude-tasks.json') !== null, true);
  assert.equal(protectedPathViolation('.codex/**') !== null, true);
  assert.equal(protectedPathViolation('.git/**') !== null, true);
  assert.equal(protectedPathViolation('.git') !== null, true);
  assert.equal(protectedPathViolation('src/**'), null);
  assert.equal(protectedPathViolation('package.json'), null);
});

test('create → status → cancel → result happy path', skip, () => {
  const repo = makeGitRepo();
  const { handlers, ledger } = makeContext();

  const created = handlers.createTask(specFor(repo));
  assert.equal(created.isError, false);
  assert.equal(created.body.status, 'created');
  assert.equal(created.body.state, 'created');
  assert.equal(created.body.next_action, 'run');
  assert.match(/** @type {string} */ (created.body.workspace_snapshot_hash), /^sha256:[0-9a-f]{64}$/);
  assert.match(/** @type {string} */ (created.body.task_spec_hash), /^sha256:[0-9a-f]{64}$/);
  assert.match(/** @type {string} */ (created.body.current_checkpoint), /^sha256:[0-9a-f]{64}$/);

  const taskId = /** @type {string} */ (created.body.task_id);
  const status = handlers.taskStatus({ task_id: taskId });
  assert.equal(status.isError, false);
  assert.equal(status.body.state, 'created');
  assert.equal(status.body.phase, 'preparing');
  assert.equal(status.body.recommended_next_action, 'run');
  assert.equal(status.body.candidate_available, false);
  assert.equal(status.body.checkpoint_consistent, true);
  assert.equal(status.body.journal_seq, 2); // task_created + snapshot_sealed

  const result = handlers.taskResult({ task_id: taskId });
  assert.equal(result.isError, false);
  assert.equal(result.body.candidate, null);
  assert.match(/** @type {string} */ (result.body.journal_hash), /^sha256:[0-9a-f]{64}$/);

  const cancelled = handlers.taskCancel({
    task_id: taskId,
    expected_checkpoint: created.body.current_checkpoint,
  });
  assert.equal(cancelled.isError, false);
  assert.equal(cancelled.body.state, 'cancelled');
  assert.equal(cancelled.body.terminal_reason, 'TASK_CANCELLED');

  // Cancel is idempotent.
  const recancel = handlers.taskCancel({ task_id: taskId });
  assert.equal(recancel.isError, false);
  assert.equal(recancel.body.state, 'cancelled');

  // Idempotent create with the same spec returns the existing task.
  const replay = handlers.createTask(specFor(repo));
  assert.equal(replay.isError, false);
  assert.equal(replay.body.status, 'existing');
  assert.equal(replay.body.task_id, taskId);
  ledger.close();
});

test('create persists a bounded dependency snapshot artifact', skip, () => {
  const repo = makeDependencyRepo();
  mkdirSync(join(repo.dir, '.codex'), { recursive: true });
  writeFileSync(join(repo.dir, '.codex', 'claude-tasks.json'), JSON.stringify({
    schema_version: 1,
    commands: { node: { argv: [basename(process.execPath)], network: 'deny' } },
  }));
  execFileSync('git', ['add', '.codex/claude-tasks.json'], { cwd: repo.dir });
  execFileSync('git', ['commit', '-qm', 'command policy'], { cwd: repo.dir });
  repo.baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  const { handlers, ledger, stateRoot } = makeContext();
  const created = handlers.createTask(specFor(repo, { task_key: 'dependency-snapshot' }));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {string} */ (created.body.task_id);
  const artifactPath = join(stateRoot, 'tasks', taskId, 'artifacts', 'dependency-snapshot.json');
  assert.equal(existsSync(artifactPath), true);
  const snapshot = JSON.parse(readFileSync(artifactPath, 'utf8'));
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.status, 'qualified');
  assert.match(snapshot.snapshot_hash, /^sha256:[0-9a-f]{64}$/);
  assert.match(snapshot.qualification_id, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(snapshot.files.map((entry) => entry.path), ['package-lock.json', 'package.json']);
  const commandProbePath = join(stateRoot, 'tasks', taskId, 'artifacts', 'project-command-probe.json');
  assert.equal(existsSync(commandProbePath), true);
  const commandProbe = JSON.parse(readFileSync(commandProbePath, 'utf8'));
  assert.equal(commandProbe.ok, true, JSON.stringify(commandProbe));
  assert.equal(commandProbe.status, 'qualified');
  assert.match(commandProbe.policy_hash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(commandProbe.commands, [{
    command_id: 'node',
    status: 'qualified',
    qualification_id: commandProbe.commands[0].qualification_id,
  }]);
  assert.doesNotMatch(JSON.stringify(commandProbe), /argv|realpath|claude-tasks\.json/);
  assert.doesNotMatch(JSON.stringify(commandProbe), new RegExp(repo.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  ledger.close();
});

test('task list is workspace-scoped and returns recovery metadata only', skip, () => {
  const repo = makeGitRepo();
  const { handlers, ledger } = makeContext();
  const first = handlers.createTask(specFor(repo, { task_key: 'list-first' }));
  // Task creation rejects overlapping active write scopes. Keep the list
  // fixture focused on discovery by giving the second task an independent
  // path domain.
  const second = handlers.createTask(specFor(repo, {
    task_key: 'list-second',
    allowed_paths: ['docs/**'],
    read_paths: ['docs/**'],
  }));
  assert.equal(first.isError, false);
  assert.equal(second.isError, false);

  const listed = handlers.taskList({ workspace_root: repo.dir, limit: 10 });
  assert.equal(listed.isError, false, JSON.stringify(listed.body));
  assert.equal(listed.body.tasks.length, 2);
  assert.ok(listed.body.tasks.every((task) => task.state === 'created'));
  assert.ok(listed.body.tasks.every((task) => task.phase === 'preparing'));
  assert.ok(listed.body.tasks.every((task) => task.candidate_available === false));
  assert.ok(!('task_spec_json' in listed.body.tasks[0]));
  assert.ok(!('workspace_root' in listed.body.tasks[0]));

  const filtered = handlers.taskList({ workspace_root: repo.dir, states: ['created'], limit: 1 });
  assert.equal(filtered.body.tasks.length, 1);
  const badRoot = handlers.taskList({ workspace_root: join(repo.dir, '..', 'not-a-repo') });
  assert.equal(badRoot.isError, true);
  assert.equal(badRoot.body.error.code, 'TASK_SPEC_INVALID');
  const badState = handlers.taskList({ workspace_root: repo.dir, states: ['unknown'] });
  assert.equal(badState.isError, true);
  assert.equal(badState.body.error.code, 'TASK_SPEC_INVALID');
  const badLimit = handlers.taskList({ workspace_root: repo.dir, limit: '1' });
  assert.equal(badLimit.isError, true);
  assert.equal(badLimit.body.error.code, 'TASK_SPEC_INVALID');
  ledger.close();
});

test('create rejects invalid specs, protected paths and bad revisions', skip, () => {
  const repo = makeGitRepo();
  const { handlers, ledger } = makeContext();

  const missing = handlers.createTask(specFor(repo, { budgets: undefined }));
  assert.equal(missing.isError, true);
  assert.equal(/** @type {any} */ (missing.body).error.code, 'TASK_SPEC_INVALID');

  const gitPath = handlers.createTask(specFor(repo, { task_key: 'git-path', allowed_paths: ['.git/**'] }));
  assert.equal(/** @type {any} */ (gitPath.body).error.code, 'TASK_SPEC_INVALID');
  assert.match(/** @type {any} */ (gitPath.body).error.message, /\.git/);

  const policyPath = handlers.createTask(specFor(repo, { task_key: 'policy-path', read_paths: ['.codex/**'] }));
  assert.equal(/** @type {any} */ (policyPath.body).error.code, 'TASK_SPEC_INVALID');

  const badRevision = handlers.createTask(specFor(repo, {
    task_key: 'bad-rev',
    base_revision: 'f'.repeat(40),
  }));
  assert.equal(/** @type {any} */ (badRevision.body).error.code, 'BASE_REVISION_MISMATCH');

  const notARepo = handlers.createTask(specFor(repo, {
    task_key: 'not-repo',
    workspace_root: mkdtempSync(join(tmpdir(), 'task-tools-norepo-')),
  }));
  assert.equal(/** @type {any} */ (notARepo.body).error.code, 'TASK_SPEC_INVALID');

  const serverManaged = handlers.createTask(specFor(repo, { task_key: 'managed', schema_version: 1 }));
  assert.equal(/** @type {any} */ (serverManaged.body).error.code, 'TASK_SPEC_INVALID');
  ledger.close();
});

test('seed artifact paths are rejected from allowed_paths', skip, () => {
  const repo = makeGitRepo();
  const { handlers, ledger } = makeContext();
  const spec = specFor(repo, {
    task_key: 'seeded',
    profile: 'patch_only',
    allowed_paths: ['src/**', 'artifacts/**'],
    seed_patches: [{ artifact_hash: `sha256:${'a'.repeat(64)}`, patch_path: 'artifacts/candidate.patch' }],
  });
  const outcome = handlers.createTask(spec);
  assert.equal(outcome.isError, true);
  assert.equal(/** @type {any} */ (outcome.body).error.code, 'TASK_SPEC_INVALID');
  assert.match(/** @type {any} */ (outcome.body).error.message, /seed_patches/);
  ledger.close();
});

test('status/cancel/result reject unknown tasks and stale checkpoints', skip, () => {
  const repo = makeGitRepo();
  const { handlers, ledger } = makeContext();

  for (const call of [
    () => handlers.taskStatus({ task_id: `task_${'x'.repeat(16)}` }),
    () => handlers.taskCancel({ task_id: `task_${'x'.repeat(16)}` }),
    () => handlers.taskResult({ task_id: `task_${'x'.repeat(16)}` }),
  ]) {
    const outcome = call();
    assert.equal(outcome.isError, true);
    assert.equal(/** @type {any} */ (outcome.body).error.code, 'TASK_NOT_FOUND');
  }

  const created = handlers.createTask(specFor(repo));
  const stale = handlers.taskCancel({
    task_id: /** @type {string} */ (created.body.task_id),
    expected_checkpoint: `sha256:${'0'.repeat(64)}`,
  });
  assert.equal(/** @type {any} */ (stale.body).error.code, 'STALE_CHECKPOINT');
  ledger.close();
});

test('openManagedTaskLedger boot recovery interrupts only in-flight (running) tasks', skip, () => {
  const repo = makeGitRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-tools-boot-'));
  const first = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger: first, tasksDir: join(stateRoot, 'tasks') });
  const created = handlers.createTask(specFor(repo));
  first.close();

  // Reopening simulates a bridge restart: a created task never executed,
  // so it is quiescent — boot recovery must NOT interrupt it (plan §4.1:
  // interrupted marks possible in-flight execution, i.e. running only).
  const reopened = openManagedTaskLedger(stateRoot);
  const task = reopened.getTask(/** @type {string} */ (created.body.task_id));
  assert.equal(task.state, 'created');
  reopened.close();
});
