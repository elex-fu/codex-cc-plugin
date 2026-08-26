import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  createProcessSupervisor,
  createTerminalCauseArbiter,
  spawnProcess,
} from '../../mcp/process-supervisor.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tmpRoot = resolve(here, '..', '..', '.tmp', 'supervisor');
const fakeClaudePath = resolve(here, '..', '..', 'mcp', 'fake-claude.mjs');

function tmpDir(testName) {
  const dir = resolve(tmpRoot, testName);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function waitForJson(path, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

function processGroupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function killGroupForTest(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return;
  try { process.kill(-pgid, 'SIGKILL'); } catch {}
}

function syntheticStdinEpipeChild() {
  const child = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { pid: 424242, stdin, stdout, stderr });
  queueMicrotask(() => {
    stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    queueMicrotask(() => {
      stdout.end('out-side');
      stderr.end('err-side');
      child.emit('close', 0, null);
    });
  });
  return child;
}

test('terminal cause arbiter accepts exactly the first cause', () => {
  const arbiter = createTerminalCauseArbiter();
  assert.equal(arbiter.claim('cancelled'), true);
  assert.equal(arbiter.claim('timeout'), false);
  assert.equal(arbiter.claim('stdout_limit'), false);
  assert.equal(arbiter.value, 'cancelled');
  assert.throws(() => createTerminalCauseArbiter().claim('unknown'), /terminal cause/i);
});

test('pre-aborted request returns CANCELLED without invoking spawn', async () => {
  let spawnCount = 0;
  const supervise = createProcessSupervisor({
    platform: 'darwin',
    spawnImpl: () => {
      spawnCount += 1;
      throw new Error('spawn must not be called');
    },
  });
  const controller = new AbortController();
  controller.abort();

  const result = await supervise({ executable: '/unused', signal: controller.signal });
  assert.equal(spawnCount, 0);
  assert.equal(result.terminalCause, 'cancelled');
  assert.equal(result.supervisorState, 'not_started');
  assert.equal(result.cleanup.status, 'not_started');
  assert.equal(result.error.code, 'CANCELLED');
});

test('unsupported process-group platform fails closed without invoking spawn', async () => {
  let spawnCount = 0;
  const supervise = createProcessSupervisor({
    platform: 'win32',
    spawnImpl: () => {
      spawnCount += 1;
      throw new Error('spawn must not be called');
    },
  });

  const result = await supervise({ executable: '/unused' });
  assert.equal(spawnCount, 0);
  assert.equal(result.terminalCause, 'supervision_unavailable');
  assert.equal(result.supervisorState, 'not_started');
  assert.equal(result.cleanup.status, 'not_started');
  assert.equal(result.error.code, 'PROCESS_SUPERVISION_UNAVAILABLE');
});

test('spawn error without a child is observed as not-started cleanup', async () => {
  const result = await spawnProcess({
    executable: '/definitely/missing/codex-cc-claude',
    timeoutMs: 500,
  });
  assert.equal(result.terminalCause, 'spawn_error');
  assert.equal(result.supervisorState, 'exited');
  assert.equal(result.cleanup.status, 'not_started');
  assert.equal(result.error.code, 'ENOENT');
});

test('spawnProcess runs node -e and captures stdout', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("hello-world")'],
    timeoutMs: 5000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'hello-world');
  assert.equal(result.timedOut, false);
});

test('spawnProcess forwards stderr separately', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'process.stderr.write("err-side"); process.stdout.write("out-side")'],
    timeoutMs: 5000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'out-side');
  assert.equal(result.stderr, 'err-side');
});

test('empty-stdin EPIPE cannot outrank a clean child close', async () => {
  const supervise = createProcessSupervisor({
    platform: 'darwin',
    spawnImpl: syntheticStdinEpipeChild,
    killImpl: () => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }); },
  });
  const result = await supervise({ executable: process.execPath, timeoutMs: 1000 });

  assert.equal(result.terminalCause, 'natural_exit');
  assert.equal(result.exitCode, 0);
  assert.equal(result.error, null);
  assert.equal(result.stdout, 'out-side');
  assert.equal(result.stderr, 'err-side');
});

test('payload EPIPE remains a fail-closed input delivery error', async () => {
  const supervise = createProcessSupervisor({
    platform: 'darwin',
    spawnImpl: syntheticStdinEpipeChild,
    killImpl: () => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }); },
  });
  const result = await supervise({ executable: process.execPath, input: '{}', timeoutMs: 1000 });

  assert.equal(result.terminalCause, 'spawn_error');
  assert.equal(result.error?.code, 'EPIPE');
});

test('spawnProcess kills the process on timeout (TERM then KILL)', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 100000)'],
    timeoutMs: 150,
    killGraceMs: 150,
  });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
});

test('timeout cleanup records TERM and, when required, KILL, then confirms group absence', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: [fakeClaudePath, '--fake-mode', 'ignore-term'],
    input: '{}',
    timeoutMs: 100,
    killGraceMs: 80,
    cleanupDeadlineMs: 1000,
  });

  assert.equal(result.terminalCause, 'timeout');
  const signals = result.cleanup.signalSequence.map((entry) => entry.signal);
  assert.equal(signals[0], 'SIGTERM');
  assert.ok(
    signals.length === 1 || (signals.length === 2 && signals[1] === 'SIGKILL'),
    `unexpected cleanup signal sequence: ${signals.join(', ')}`,
  );
  assert.equal(result.cleanup.directChildCloseObserved, true);
  assert.equal(result.cleanup.processGroupAbsent, true);
  assert.equal(result.cleanup.status, 'completed');
});

test('AbortSignal wins before timeout and its listener is removed after cleanup', async () => {
  const controller = new AbortController();
  const before = getEventListeners(controller.signal, 'abort').length;
  const pending = spawnProcess({
    executable: process.execPath,
    args: [fakeClaudePath, '--fake-mode', 'ignore-term'],
    input: '{}',
    timeoutMs: 1000,
    killGraceMs: 60,
    cleanupDeadlineMs: 1000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);
  const result = await pending;

  assert.equal(result.terminalCause, 'cancelled');
  assert.equal(result.timedOut, false);
  assert.equal(result.error.code, 'CANCELLED');
  assert.equal(result.cleanup.processGroupAbsent, true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, before);
});

test('parent close cannot cancel KILL escalation for a TERM-resistant grandchild', async (t) => {
  const markerDir = tmpDir('grandchild-timeout');

  const result = await spawnProcess({
    executable: process.execPath,
    args: [fakeClaudePath, '--fake-mode', 'child-process', '--marker-dir', markerDir],
    input: '{}',
    timeoutMs: 600,
    killGraceMs: 80,
    cleanupDeadlineMs: 1200,
  });
  const parent = await waitForJson(resolve(markerDir, 'parent-ready.json'));
  const grandchild = await waitForJson(resolve(markerDir, 'grandchild-ready.json'));
  const pgid = parent.pid;
  t.after(() => {
    killGroupForTest(pgid);
    rmSync(markerDir, { recursive: true, force: true });
  });

  assert.equal(result.terminalCause, 'timeout');
  assert.equal(result.cleanup.residualGroupDetected, true);
  assert.deepEqual(result.cleanup.signalSequence.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);
  assert.equal(result.cleanup.processGroupAbsent, true);
  assert.equal(processGroupExists(parent.pid), false);
  assert.equal(processExists(grandchild.pid), false);
});

test('natural parent exit also cleans a TERM-resistant residual grandchild', async (t) => {
  const markerDir = tmpDir('grandchild-natural-exit');

  const result = await spawnProcess({
    executable: process.execPath,
    args: [
      fakeClaudePath,
      '--fake-mode',
      'child-process',
      '--marker-dir',
      markerDir,
      '--parent-exit-after-ready',
    ],
    input: '{}',
    timeoutMs: 3000,
    killGraceMs: 80,
    cleanupDeadlineMs: 1200,
  });
  const parent = await waitForJson(resolve(markerDir, 'parent-ready.json'));
  const pgid = parent.pid;
  t.after(() => {
    killGroupForTest(pgid);
    rmSync(markerDir, { recursive: true, force: true });
  });

  assert.equal(result.terminalCause, 'natural_exit');
  assert.equal(result.exitCode, 0);
  assert.equal(result.cleanup.residualGroupDetected, true);
  assert.deepEqual(result.cleanup.signalSequence.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);
  assert.equal(result.cleanup.processGroupAbsent, true);
  assert.equal(processGroupExists(parent.pid), false);
});

test('signal permission failure is cleanup_failed and cannot report success', async (t) => {
  const supervise = createProcessSupervisor({
    platform: process.platform,
    killImpl: (pid, signal) => {
      if (signal === 'SIGTERM') {
        throw Object.assign(new Error('denied by injected backend'), { code: 'EPERM' });
      }
      return process.kill(pid, signal);
    },
  });

  const result = await supervise({
    executable: process.execPath,
    args: [fakeClaudePath, '--fake-mode', 'ignore-term'],
    input: '{}',
    timeoutMs: 100,
    killGraceMs: 50,
    cleanupDeadlineMs: 200,
  });
  const pgid = result.cleanup.processGroupId;
  t.after(() => killGroupForTest(pgid));

  assert.equal(result.terminalCause, 'timeout');
  assert.equal(result.supervisorState, 'cleanup_failed');
  assert.equal(result.cleanup.status, 'failed');
  assert.equal(result.cleanup.failureReason, 'sigterm_failed');
  assert.equal(result.cleanup.signalSequence[0].outcome, 'failed');
  assert.equal(result.error.code, 'PROCESS_CLEANUP_FAILED');
});

test('cleanup deadline is a hard bound when signals do not remove the group', async (t) => {
  const supervise = createProcessSupervisor({
    platform: process.platform,
    killImpl: (pid, signal) => {
      if (signal === 0) return process.kill(pid, signal);
      return true;
    },
  });
  const started = Date.now();
  const result = await supervise({
    executable: process.execPath,
    args: [fakeClaudePath, '--fake-mode', 'ignore-term'],
    input: '{}',
    timeoutMs: 100,
    killGraceMs: 40,
    cleanupDeadlineMs: 100,
  });
  const elapsed = Date.now() - started;
  const pgid = result.cleanup.processGroupId;
  t.after(() => killGroupForTest(pgid));

  assert.equal(result.supervisorState, 'cleanup_failed');
  assert.equal(result.cleanup.failureReason, 'process_group_still_present');
  assert.deepEqual(result.cleanup.signalSequence.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);
  assert.ok(elapsed < 800, `cleanup exceeded hard bound: ${elapsed}ms`);
});

test('spawnProcess enforces stdout byte limit and kills on overflow', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("a".repeat(5000))'],
    timeoutMs: 5000,
    maxStdoutBytes: 1024,
  });
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.killed, true);
  assert.equal(result.outputLimitHit, 'stdout');
  assert.ok(result.stdoutBytes <= 1024, `stdout exceeded budget: ${result.stdoutBytes}`);
});

test('spawnProcess enforces stderr byte limit with a unique stderr cause', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'process.stderr.write("e".repeat(5000)); setInterval(() => {}, 10000)'],
    timeoutMs: 5000,
    maxStderrBytes: 1024,
    killGraceMs: 50,
    cleanupDeadlineMs: 500,
  });
  assert.equal(result.terminalCause, 'stderr_limit');
  assert.equal(result.outputLimitHit, 'stderr');
  assert.equal(result.timedOut, false);
  assert.equal(result.stderrTruncated, true);
  assert.ok(result.stderrBytes <= 1024);
  assert.equal(result.cleanup.processGroupAbsent, true);
});

test('spawnProcess applies env selectively (allowlist style)', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: [
      '-e',
      'process.stdout.write(JSON.stringify({ hasTerm: !!process.env.TERM, hasToken: !!process.env.SECRET_TOKEN }))',
    ],
    env: { TERM: 'test-term-42' },
    timeoutMs: 5000,
  });
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.hasTerm, true);
  assert.equal(parsed.hasToken, false);
});

test('spawnProcess inherits the complete environment when inherit mode is selected', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: [
      '-e',
      'process.stdout.write(JSON.stringify({ token: process.env.CODEX_CC_FULL_ACCESS_TEST_TOKEN }))',
    ],
    env: { CODEX_CC_FULL_ACCESS_TEST_TOKEN: 'inherited-for-full-access' },
    environmentMode: 'inherit',
    timeoutMs: 5000,
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    token: 'inherited-for-full-access',
  });
});

test('spawnProcess rejects unknown environment modes before spawning', async () => {
  await assert.rejects(
    spawnProcess({
      executable: process.execPath,
      environmentMode: /** @type {never} */ ('unbounded-by-typo'),
    }),
    /environmentMode must be minimal or inherit/,
  );
});

test('spawnProcess uses cwd to write files in an isolated directory', async () => {
  const dir = tmpDir('cwd');
  await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'require("fs").writeFileSync("marker.txt", "here")'],
    cwd: dir,
    timeoutMs: 5000,
  });
  const content = readFileSync(resolve(dir, 'marker.txt'), 'utf8');
  assert.equal(content, 'here');
});

test('defensive group cleanup returns evidence but is not qualification-capable', async (t) => {
  const { attemptProcessGroupCleanup } = await import('../../mcp/process-supervisor.mjs');
  assert.equal(typeof attemptProcessGroupCleanup, 'function');
  const { spawn } = await import('node:child_process');
  const markerDir = tmpDir('defensive-group-cleanup');
  const child = spawn(process.execPath, [
    fakeClaudePath,
    '--fake-mode',
    'child-process',
    '--marker-dir',
    markerDir,
  ], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.stdin.end('{}');
  t.after(() => {
    killGroupForTest(child.pid);
    rmSync(markerDir, { recursive: true, force: true });
  });
  await waitForJson(resolve(markerDir, 'parent-ready.json'));

  const evidence = await attemptProcessGroupCleanup({
    processGroupId: child.pid,
    killGraceMs: 80,
    cleanupDeadlineMs: 1000,
  });
  assert.equal(evidence.status, 'completed');
  assert.equal(evidence.processGroupAbsent, true);
  assert.deepEqual(evidence.signalSequence.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);
  assert.equal(evidence.ownership, 'unverified');
  assert.equal(evidence.qualificationCapable, false);
});
