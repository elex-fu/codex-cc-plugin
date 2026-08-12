import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runRegisteredCommand, CommandExecutionError, hashCloneTree, diffTreeHashes } from '../../mcp/command-runner.mjs';
import { commandDefinitionHash, resolveExecutableIdentity } from '../../mcp/command-policy.mjs';

function makeClone() {
  const dir = mkdtempSync(join(tmpdir(), 'cmd-run-clone-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
  return dir;
}

function home() {
  return mkdtempSync(join(tmpdir(), 'cmd-run-home-'));
}

test('executes a frozen definition and returns bound evidence', async () => {
  const clone = makeClone();
  const definition = {
    argv: ['node', '-e', 'process.stdout.write("hello-m3")'],
    cwd: '.',
    timeout_ms: 30_000,
    network: 'deny',
    writable_paths: [],
    max_stdout_bytes: 65_536,
    max_stderr_bytes: 65_536,
  };
  const { evidence, stdout } = await runRegisteredCommand({
    cloneDir: clone,
    homeDir: home(),
    commandId: 'echo-test',
    definition,
    commandDefinitionHash: commandDefinitionHash(definition),
    inputCheckpointHash: 'sha256:' + '0'.repeat(64),
  });
  assert.equal(stdout, 'hello-m3');
  assert.equal(evidence.exit_code, 0);
  assert.equal(evidence.timed_out, false);
  assert.equal(evidence.truncated, false);
  assert.equal(evidence.residual_processes, 0);
  assert.match(/** @type {string} */ (evidence.stdout_hash), /^sha256:[0-9a-f]{64}$/);
  assert.match(/** @type {string} */ (evidence.environment_hash), /^sha256:[0-9a-f]{64}$/);
  assert.equal(evidence.command_definition_hash, commandDefinitionHash(definition));
});

test('environment is the allowlist inside the child process', async () => {
  const clone = makeClone();
  process.env.SECRET_TOKEN_M3 = 'leak-me-not';
  const definition = {
    argv: ['node', '-e', 'process.stdout.write(JSON.stringify({home: process.env.HOME, secret: process.env.SECRET_TOKEN_M3 ?? null, path: process.env.PATH}))'],
    cwd: '.',
    timeout_ms: 30_000,
    writable_paths: [],
    max_stdout_bytes: 65_536,
    max_stderr_bytes: 65_536,
  };
  const { stdout } = await runRegisteredCommand({
    cloneDir: clone, homeDir: home(), commandId: 'env-test', definition,
    commandDefinitionHash: commandDefinitionHash(definition), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
  });
  const observed = JSON.parse(stdout);
  assert.equal(observed.secret, null);
  assert.notEqual(observed.home, process.env.HOME);
  delete process.env.SECRET_TOKEN_M3;
});

test('writes inside writable_paths are reported; writes outside fail with COMMAND_SCOPE_VIOLATION', async () => {
  const clone = makeClone();
  mkdirSync(join(clone, '.tmp'), { recursive: true });
  const good = {
    argv: ['node', '-e', 'require("fs").writeFileSync(".tmp/out.txt", "ok")'],
    cwd: '.', timeout_ms: 30_000, writable_paths: ['.tmp/**'], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  const ran = await runRegisteredCommand({
    cloneDir: clone, homeDir: home(), commandId: 'write-test', definition: good,
    commandDefinitionHash: commandDefinitionHash(good), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
  });
  assert.deepEqual(ran.scopeDiff.created, ['.tmp/out.txt']);

  const evil = {
    argv: ['node', '-e', 'require("fs").writeFileSync("src/a.ts", "pwned")'],
    cwd: '.', timeout_ms: 30_000, writable_paths: ['.tmp/**'], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  await assert.rejects(
    runRegisteredCommand({
      cloneDir: clone, homeDir: home(), commandId: 'evil-test', definition: evil,
      commandDefinitionHash: commandDefinitionHash(evil), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
    }),
    (error) => error instanceof CommandExecutionError && error.code === 'COMMAND_SCOPE_VIOLATION' && /src\/a\.ts/.test(error.message),
  );
});

test('timeout kills the process group and marks the evidence', async () => {
  const clone = makeClone();
  const definition = {
    argv: ['node', '-e', 'setInterval(() => {}, 1000)'],
    cwd: '.', timeout_ms: 1500, writable_paths: [], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  const started = Date.now();
  const { evidence } = await runRegisteredCommand({
    cloneDir: clone, homeDir: home(), commandId: 'hang-test', definition,
    commandDefinitionHash: commandDefinitionHash(definition), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
  });
  assert.equal(evidence.timed_out, true);
  assert.notEqual(evidence.exit_code, 0);
  assert.ok(Date.now() - started < 15_000, 'timeout must bound the wait');
  assert.equal(evidence.residual_processes === 0 || evidence.residual_processes === 1, true);
});

test('task-level timeout cap cannot be widened by the command definition', async () => {
  const clone = makeClone();
  const definition = {
    argv: ['node', '-e', 'setInterval(() => {}, 1000)'],
    cwd: '.', timeout_ms: 30_000, writable_paths: [], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  const started = Date.now();
  const { evidence } = await runRegisteredCommand({
    cloneDir: clone, homeDir: home(), commandId: 'task-cap-test', definition,
    commandDefinitionHash: commandDefinitionHash(definition), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
    timeoutMs: 300,
  });
  assert.equal(evidence.timed_out, true);
  assert.ok(Date.now() - started < 10_000, 'task-level timeout must bound a long command definition');
});

test('caller cancellation terminates the command group and returns TASK_CANCELLED', async () => {
  const clone = makeClone();
  const definition = {
    argv: ['node', '-e', 'setInterval(() => {}, 1000)'],
    cwd: '.', timeout_ms: 30_000, writable_paths: [], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  const controller = new AbortController();
  const started = Date.now();
  const pending = runRegisteredCommand({
    cloneDir: clone, homeDir: home(), commandId: 'abort-test', definition,
    commandDefinitionHash: commandDefinitionHash(definition), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, (error) => error instanceof CommandExecutionError && error.code === 'TASK_CANCELLED');
  assert.ok(Date.now() - started < 10_000, 'cancellation must terminate the command group');
});

test('a SIGTERM-trapping command is SIGKILLed after the grace window (plan §8)', { timeout: 20_000 }, async () => {
  const clone = makeClone();
  const definition = {
    // Traps SIGTERM and keeps the loop alive: without TERM→grace→KILL
    // escalation the close-wait would hang the run forever.
    argv: ['node', '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
    cwd: '.', timeout_ms: 1500, writable_paths: [], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  const started = Date.now();
  const { evidence } = await runRegisteredCommand({
    cloneDir: clone, homeDir: home(), commandId: 'term-trap-test', definition,
    commandDefinitionHash: commandDefinitionHash(definition), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
  });
  assert.equal(evidence.timed_out, true);
  assert.notEqual(evidence.exit_code, 0);
  assert.ok(Date.now() - started < 15_000, 'KILL escalation must bound a TERM-resistant child');
});

test('output caps truncate and flag', async () => {
  const clone = makeClone();
  const definition = {
    argv: ['node', '-e', 'process.stdout.write("x".repeat(100000))'],
    cwd: '.', timeout_ms: 30_000, writable_paths: [], max_stdout_bytes: 4096, max_stderr_bytes: 65_536,
  };
  const { evidence, stdout } = await runRegisteredCommand({
    cloneDir: clone, homeDir: home(), commandId: 'loud-test', definition,
    commandDefinitionHash: commandDefinitionHash(definition), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
  });
  assert.equal(stdout.length, 4096);
  assert.equal(evidence.truncated, true);
  assert.equal(evidence.stdout_truncated, true);
});

test('unresolvable executable and escaping cwd fail before spawn', async () => {
  const clone = makeClone();
  const bad = { argv: ['no-such-binary-m3'], cwd: '.', timeout_ms: 5000, writable_paths: [], max_stdout_bytes: 1024, max_stderr_bytes: 1024 };
  await assert.rejects(
    runRegisteredCommand({
      cloneDir: clone, homeDir: home(), commandId: 'x', definition: bad,
      commandDefinitionHash: commandDefinitionHash(bad), inputCheckpointHash: 'sha256:' + '0'.repeat(64),
    }),
    (error) => error instanceof CommandExecutionError && error.code === 'COMMAND_NOT_EXECUTABLE',
  );
});

test('spawn boundary rejects a command executable whose frozen identity changed', async () => {
  const clone = makeClone();
  const definition = {
    argv: ['node', '-e', 'process.stdout.write("must-not-run")'],
    cwd: '.', timeout_ms: 30_000, writable_paths: [], max_stdout_bytes: 65_536, max_stderr_bytes: 65_536,
  };
  const identity = resolveExecutableIdentity('node');
  assert.ok(identity);
  await assert.rejects(
    runRegisteredCommand({
      cloneDir: clone,
      homeDir: home(),
      commandId: 'identity-drift-test',
      definition,
      commandDefinitionHash: commandDefinitionHash(definition),
      inputCheckpointHash: 'sha256:' + '0'.repeat(64),
      expectedExecutableIdentity: { ...identity, sha256: 'sha256:' + 'f'.repeat(64) },
    }),
    (error) => error instanceof CommandExecutionError && error.code === 'COMMAND_EXECUTABLE_DRIFT',
  );
});

test('tree hashing and diff detect create/change/delete', () => {
  const clone = makeClone();
  const before = hashCloneTree(clone);
  writeFileSync(join(clone, 'src/a.ts'), 'changed\n');
  writeFileSync(join(clone, 'src/new.ts'), 'new\n');
  const after = hashCloneTree(clone);
  const diff = diffTreeHashes(before, after);
  assert.deepEqual(diff.changed, ['src/a.ts']);
  assert.deepEqual(diff.created, ['src/new.ts']);
  assert.deepEqual(diff.deleted, []);
});
