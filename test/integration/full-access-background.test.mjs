import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const server = fileURLToPath(new URL('../../mcp/server.mjs', import.meta.url));

function fixture(t, { pauseWorker = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-background-')));
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  const other = join(root, 'other');
  mkdirSync(workspace);
  mkdirSync(other);
  const executable = join(root, 'claude.mjs');
  const bootGate = join(root, 'allow-worker-start');
  const bootHook = join(root, 'worker-boot.mjs');
  if (pauseWorker) {
    writeFileSync(bootHook, `
import { existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
if (process.argv[1]?.endsWith('/full-access-worker.mjs') && process.argv[2] === 'run') {
  const deadline = Date.now() + 8_000;
  while (!existsSync(${JSON.stringify(bootGate)}) && Date.now() < deadline) await setTimeout(30);
}
`);
  }
  writeFileSync(executable, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
const args = process.argv.slice(2);
const flag = args.includes('--resume') ? '--resume' : '--session-id';
const sessionId = args[args.indexOf(flag) + 1];
const task = readFileSync(0, 'utf8');
appendFileSync('starts.log', sessionId + '\\n');
if (task.startsWith('hold')) {
  const deadline = Date.now() + 8_000;
  while (!existsSync('release') && Date.now() < deadline) await setTimeout(30);
}
console.log(JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: 'fixture finished',
  session_id: sessionId, duration_ms: 1, total_cost_usd: 0.01, num_turns: 1,
  usage: { input_tokens: 2, output_tokens: 3 }, permission_denials: [],
}));
`, { mode: 0o700 });
  const clients = [];
  t.after(async () => {
    writeFileSync(bootGate, '');
    writeFileSync(join(workspace, 'release'), '');
    await Promise.all(clients.map((client) => client.close()));
    rmSync(root, { recursive: true, force: true });
  });

  async function bridge() {
    const env = {
      ...process.env, PLUGIN_DATA: state, CLAUDE_EXECUTABLE: executable,
      CODEX_CC_EXECUTE_TIMEOUT_MS: '15000', ALLOWED_WORKSPACE_ROOTS: root,
    };
    delete env.CLAUDE_PLUGIN_DATA;
    delete env.CODEX_CC_REPORTS_ROOT;
    if (pauseWorker) env.NODE_OPTIONS = [env.NODE_OPTIONS, '--import=' + pathToFileURL(bootHook).href].filter(Boolean).join(' ');
    const proc = spawn(process.execPath, [server], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stderr.resume();
    proc.stdin.on('error', () => {});
    const closed = once(proc, 'close');
    const replies = new Map();
    const reader = createInterface({ input: proc.stdout });
    reader.on('line', (line) => {
      const message = JSON.parse(line);
      replies.get(message.id)?.resolve(message);
    });
    closed.then(() => {
      for (const reply of replies.values()) reply.reject(new Error('Bridge disconnected'));
    });
    let next = 0;
    function send(message) {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }
    async function request(method, params) {
      const id = ++next;
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          replies.set(id, { resolve, reject });
          timer = setTimeout(() => reject(new Error('Bridge did not respond to ' + method)), 8_000);
          send({ id, method, params });
        });
      } finally {
        clearTimeout(timer);
        replies.delete(id);
      }
    }
    const client = {
      async call(name, args) {
        const message = await request('tools/call', { name, arguments: args });
        assert.ok(message.result, JSON.stringify(message.error));
        return message.result.structuredContent;
      },
      close() {
        if (!proc.stdin.destroyed) proc.stdin.end();
        return closed;
      },
    };
    clients.push(client);
    const init = await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'background-test', version: '1' },
    });
    assert.equal(init.result.serverInfo.name, 'claude-delegator');
    send({ method: 'notifications/initialized' });
    return client;
  }
  return { bridge, workspace, other, state, bootGate };
}

async function until(read, ready) {
  const deadline = Date.now() + 8_000;
  let value;
  do {
    value = await read();
    if (ready(value)) return value;
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('Run did not reach the expected condition: ' + JSON.stringify(value));
}

const posix = ['darwin', 'linux'].includes(process.platform) ? {} : { skip: 'requires POSIX process groups' };

test('one background run survives Bridge EOF and replays across processes without another launch', posix, async (t) => {
  const { bridge, workspace, other, state } = fixture(t);
  execFileSync('git', ['init', '-q', workspace]);
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '--allow-empty', '-qm', 'base'], { cwd: workspace });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();
  const left = await bridge();
  const right = await bridge();
  const args = { workspace_root: workspace, task: 'hold distinct private prompt', idempotency_key: 'resume-request-1' };
  const [one, two] = await Promise.all([left.call('claude_execute_start', args), right.call('claude_execute_start', args)]);
  assert.equal(one.run.run_id, two.run.run_id);
  assert.deepEqual([one.replayed, two.replayed].sort(), [false, true]);
  assert.equal(one.run.git_head, head);
  const admissionDir = join(state, 'full-access-runs');
  const [scope] = readdirSync(admissionDir);
  const admission = readFileSync(join(admissionDir, scope, '1.start.json'), 'utf8');
  assert.ok(admission.includes(one.run.run_id));
  assert.ok(!admission.includes(args.task));
  assert.ok(!admission.includes(args.idempotency_key));

  const ref = { workspace_root: workspace, run_id: one.run.run_id };
  assert.equal((await left.close())[0], 0);
  const marker = join(workspace, 'starts.log');
  await until(() => existsSync(marker), Boolean);
  const running = await right.call('claude_execute_status', ref);
  assert.equal(running.run.state, 'running');
  assert.equal(running.run.terminal, false);
  assert.equal((await right.call('claude_execute_result', ref)).result, null);
  assert.equal((await right.call('claude_execute_status', { ...ref, workspace_root: other })).error.code, 'TASK_NOT_FOUND');
  assert.equal((await right.call('claude_execute_start', { ...args, task: 'different' })).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await right.call('claude_execute', { task: 'other writer', workspace_root: workspace })).error.code, 'TASK_BUSY');
  assert.equal((await right.call('claude_execute_start', {
    ...args, idempotency_key: 'parallel-resume', resume_session_id: one.run.session_id,
  })).error.code, 'SESSION_BUSY');
  writeFileSync(join(workspace, 'release'), '');

  const completed = await until(() => right.call('claude_execute_result', ref), (reply) => reply.run.terminal);
  assert.equal(completed.run.state, 'completed');
  assert.equal(completed.result.response, 'fixture finished');
  assert.equal(completed.result.session.id, one.run.session_id);
  assert.equal((await right.call('claude_execute_start', args)).run.run_id, one.run.run_id);
  const listed = await right.call('claude_execute_session_list', { workspace_root: workspace });
  assert.equal(listed.sessions[0].invocation_count, 1);
  assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1);
});

test('disconnect during the first synchronous call leaves a discoverable run and a bound session', posix, async (t) => {
  const { bridge, workspace } = fixture(t);
  const first = await bridge();
  const args = { workspace_root: workspace, task: 'hold partial workspace edit', idempotency_key: 'interrupted' };
  const lostReply = first.call('claude_execute', args).catch((error) => error);
  await until(() => existsSync(join(workspace, 'starts.log')), Boolean);
  assert.equal((await first.close())[0], 0);
  assert.match((await lostReply).message, /disconnected/);

  const fresh = await bridge();
  const recovered = (await fresh.call('claude_execute_list', { workspace_root: workspace })).runs[0];
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.terminal, true);
  assert.equal(recovered.session_may_exist, true);
  assert.equal((await fresh.call('claude_execute', args)).run.run_id, recovered.run_id);
  const finished = await fresh.call('claude_execute', {
    workspace_root: workspace, task: 'resume the interrupted session', resume_session_id: recovered.session_id,
  });
  assert.equal(finished.session.id, recovered.session_id);
  assert.equal(finished.session.operation, 'resumed');
});

test('a new Bridge can cancel a detached worker and confirm cleanup', posix, async (t) => {
  const { bridge, workspace } = fixture(t);
  const first = await bridge();
  const started = await first.call('claude_execute_start', {
    workspace_root: workspace, task: 'hold until cancelled', idempotency_key: 'cancel-run',
  });
  assert.equal((await first.close())[0], 0);
  await until(() => existsSync(join(workspace, 'starts.log')), Boolean);
  const fresh = await bridge();
  const ref = { workspace_root: workspace, run_id: started.run.run_id };
  const requested = await fresh.call('claude_execute_cancel', ref);
  assert.equal(requested.run.cancellation_requested, true);
  const stopped = await until(() => fresh.call('claude_execute_result', ref), (reply) => reply.run.terminal);
  assert.equal(stopped.run.state, 'cancelled');
  assert.equal(stopped.run.cleanup_pending, false);
  assert.equal(stopped.result.error.code, 'CANCELLED');
  assert.equal((await fresh.call('claude_execute_cancel', ref)).run.state, 'cancelled');
});

test('disconnect immediately after start does not interrupt a worker that is still booting', posix, async (t) => {
  const { bridge, workspace, bootGate } = fixture(t, { pauseWorker: true });
  const first = await bridge();
  const args = { workspace_root: workspace, task: 'complete after launch handoff', idempotency_key: 'delayed-worker' };
  const started = await first.call('claude_execute_start', args);
  assert.equal(started.run.state, 'starting');
  assert.equal((await first.close())[0], 0);

  const fresh = await bridge();
  const ref = { workspace_root: workspace, run_id: started.run.run_id };
  assert.equal((await fresh.call('claude_execute_status', ref)).run.state, 'starting');
  assert.equal((await fresh.call('claude_execute_start', args)).run.run_id, started.run.run_id);
  writeFileSync(bootGate, '');
  const finished = await until(() => fresh.call('claude_execute_result', ref), (reply) => reply.run.terminal);
  assert.equal(finished.run.state, 'completed');
  assert.equal(finished.result.response, 'fixture finished');
  assert.equal(readFileSync(join(workspace, 'starts.log'), 'utf8').trim().split('\n').length, 1);
});

test('a killed worker leaves an interrupted run and releases the workspace after cleanup', posix, async (t) => {
  const { bridge, workspace, state } = fixture(t);
  const first = await bridge();
  const args = { workspace_root: workspace, task: 'hold until the worker crashes', idempotency_key: 'worker-crash' };
  const started = await first.call('claude_execute_start', args);
  await until(() => existsSync(join(workspace, 'starts.log')), Boolean);
  const runs = join(state, 'full-access-runs');
  const [scope] = readdirSync(runs);
  const owner = JSON.parse(readFileSync(join(runs, scope, '1.owner.json'), 'utf8'));
  process.kill(owner.pid, 'SIGKILL');
  assert.equal((await first.close())[0], 0);

  const fresh = await bridge();
  const ref = { workspace_root: workspace, run_id: started.run.run_id };
  const stopped = await until(() => fresh.call('claude_execute_result', ref), (reply) => reply.run.terminal);
  assert.equal(stopped.run.state, 'interrupted');
  assert.equal(stopped.result.error.code, 'RUN_INTERRUPTED');
  assert.equal(stopped.run.session_may_exist, true);
  assert.equal((await fresh.call('claude_execute_start', args)).run.run_id, started.run.run_id);
  const continued = await fresh.call('claude_execute', {
    workspace_root: workspace, task: 'continue after crash', resume_session_id: stopped.run.session_id,
  });
  assert.equal(continued.session.operation, 'resumed');
});
