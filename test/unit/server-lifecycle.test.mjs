import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

import { deriveCurrentBindings } from '../../mcp/capability-bindings.mjs';
import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { verifyProjectedToolResult } from '../../mcp/tool-result-projection.mjs';
import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';
import { expectedAdvertisedTools } from '../helpers/r2-tools.mjs';

const projectRoot = resolve(import.meta.dirname, '..', '..');
const tmpRoot = resolve(projectRoot, '.tmp', 'server-lifecycle');
const workspace = resolve(tmpRoot, 'workspace');
const fixture = resolve(tmpRoot, 'lifecycle-claude.mjs');
const startedMarker = resolve(tmpRoot, 'slow-started.json');
const slowProbeToggle = resolve(tmpRoot, 'slow-probe.toggle');
const probeStartedMarker = resolve(tmpRoot, 'probe-started.json');
const reportsRoot = resolve(tmpRoot, 'reports');

before(async () => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(resolve(workspace, '.codex'), { recursive: true });
  writeFileSync(resolve(workspace, '.codex', 'claude-tasks.json'), JSON.stringify({
    schema_version: 1,
    commands: { node: { argv: ['node', '--version'], network: 'deny' } },
  }));
  writeFileSync(fixture, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { computeResultHash } from '${projectRoot.replace(/\\/g, '\\\\')}/mcp/result-parser.mjs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  if (existsSync(${JSON.stringify(slowProbeToggle)})) {
    writeFileSync(${JSON.stringify(probeStartedMarker)}, JSON.stringify({ pid: process.pid }));
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  } else {
    console.log('Claude Code 2.1.206');
    process.exit(0);
  }
}
if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--json') {
  console.log(JSON.stringify({ logged_in: true, auth_method: 'oauth' }));
  process.exit(0);
}
if (args.includes('--help')) { console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare'); process.exit(0); }
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString('utf8');
let capsule;
try { capsule = JSON.parse(input); } catch {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'completed', nonce: 'qualification-nonce' } }));
  process.exit(0);
}
const goal = capsule.blocks.find((block) => block.type === 'context' && block.sub_type === 'user_goal')?.content ?? '';
if (goal === '[slow]') {
  writeFileSync(${JSON.stringify(startedMarker)}, JSON.stringify({ pid: process.pid }));
  setInterval(() => {}, 1000);
} else {
  const structuredOutput = { schema_version: 1, status: 'completed', summary: goal || 'ok', findings: [], uncertainties: [], recommended_actions: [] };
  const resultHash = computeResultHash(structuredOutput);
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { ...structuredOutput, result_hash: resultHash } }));
}
`, { mode: 0o755 });
  chmodSync(fixture, 0o755);
  const bindings = await deriveCurrentBindings({
    pluginRoot: projectRoot,
    claudeExecutable: fixture,
    allowedRoots: [tmpRoot],
  });
  await createQualifiedBundle({
    reportsRoot,
    bindingsByStage: bindings.by_stage,
    hostId: 'codex_cli',
    now: new Date().toISOString(),
  });
});

after(() => rmSync(tmpRoot, { recursive: true, force: true }));

function startServer(env = {}) {
  return spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      CLAUDE_EXECUTABLE: fixture,
      ALLOWED_WORKSPACE_ROOTS: tmpRoot,
      CODEX_CC_REPORTS_ROOT: reportsRoot,
      CODEX_CC_HOST_ID: 'codex_cli',
      CODEX_CC_RUNTIME_PROFILE: 'stateless-r1',
      CODEX_CC_MAX_CONCURRENT: '1',
      CODEX_CC_MAX_QUEUE: '1',
      CODEX_CC_QUEUE_TIMEOUT_MS: '5000',
      CODEX_CC_SHUTDOWN_TIMEOUT_MS: '5000',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function createClient(proc) {
  const queued = [];
  const waiters = [];
  const lines = createInterface({ input: proc.stdout });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else queued.push(message);
  });
  function send(message) { proc.stdin.write(`${JSON.stringify(message)}\n`); }
  function waitFor(predicate, timeoutMs = 5000) {
    const index = queued.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        const position = waiters.indexOf(waiter);
        if (position >= 0) waiters.splice(position, 1);
        reject(new Error('timeout waiting for matching server frame'));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }
  return { send, waitFor, queued, close: () => lines.close() };
}

function initialize(client) {
  client.send({
    jsonrpc: '2.0', id: 'initialize', method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'lifecycle-test', version: '1.0.0' },
    },
  });
  return client.waitFor((message) => message.id === 'initialize').then((response) => {
    client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return response;
  });
}

async function waitForPidMarker(path, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const marker = JSON.parse(readFileSync(path, 'utf8'));
      if (Number.isSafeInteger(marker.pid) && marker.pid > 0) return marker.pid;
    } catch { /* file is not present or its single write is not visible yet */ }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for a complete pid marker at ${path}`);
}

async function waitForPidGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`pid ${pid} remained alive`);
}

function waitForServerExit(proc, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not exit before deadline')), timeoutMs);
    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function forceCleanup(proc) {
  try { proc.kill('SIGKILL'); } catch {}
  if (existsSync(startedMarker)) {
    try {
      const { pid } = JSON.parse(readFileSync(startedMarker, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(-pid, 'SIGKILL');
    } catch {}
    rmSync(startedMarker, { force: true });
  }
}

test('server enforces initialization state and advertises structured status/consult tools', async (t) => {
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  client.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const early = await client.waitFor((message) => message.id === 1);
  assert.equal(early.error.code, -32002);

  client.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  const invalid = await client.waitFor((message) => message.id === 2);
  assert.equal(invalid.error.code, -32602);
  await initialize(client);
  client.send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  const listed = await client.waitFor((message) => message.id === 3);
  const names = listed.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, expectedAdvertisedTools(['claude_setup', 'claude_bridge_status', 'claude_consult']));
  for (const tool of listed.result.tools) {
    assert.deepEqual(tool.outputSchema.required, ['tool_result_schema_version', 'result_hash']);
  }
});

test('queue full and status bypass are visible while cancellation suppresses the running response', async (t) => {
  rmSync(startedMarker, { force: true });
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  const call = (id, task) => ({
    jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'claude_consult',
      arguments: { task, workspace_root: workspace, sources: [] },
    },
  });
  proc.stdin.write([
    call(10, '[slow]'),
    call(11, 'queued'),
    call(12, 'overflow'),
    { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'claude_bridge_status', arguments: {} } },
  ].map(JSON.stringify).join('\n') + '\n');
  const pid = await waitForPidMarker(startedMarker);

  const overflow = await client.waitFor((message) => message.id === 12, 3000);
  assert.equal(overflow.result.isError, true);
  assert.equal(overflow.result.structuredContent.error.code, 'QUEUE_FULL');
  assert.equal(overflow.result.structuredContent.error.claude_started, false);
  assert.equal(verifyProjectedToolResult(overflow.result).valid, true);

  const status = await client.waitFor((message) => message.id === 13, 3000);
  assert.equal(status.result.structuredContent.bridge.running, 1);
  assert.equal(status.result.structuredContent.bridge.queued, 1);
  assert.equal(verifyProjectedToolResult(status.result).valid, true);

  client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10, reason: 'test' } });
  const queued = await client.waitFor((message) => message.id === 11, 5000);
  assert.equal(queued.result.structuredContent.status, 'completed');
  assert.equal(client.queued.some((message) => message.id === 10), false);
  await waitForPidGone(pid);
});

test('cancellation during capability probing reaps the probe child and suppresses the original response', async (t) => {
  rmSync(slowProbeToggle, { force: true });
  rmSync(probeStartedMarker, { force: true });
  writeFileSync(slowProbeToggle, 'slow\n');
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => {
    rmSync(slowProbeToggle, { force: true });
    client.close();
    forceCleanup(proc);
  });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 15, method: 'tools/call', params: {
      name: 'claude_consult', arguments: { task: 'cancel-gate', workspace_root: workspace, sources: [] },
    },
  });
  const pid = await waitForPidMarker(probeStartedMarker);
  client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 15 } });
  await waitForPidGone(pid);
  rmSync(slowProbeToggle, { force: true });

  client.send({
    jsonrpc: '2.0', id: 16, method: 'tools/call', params: {
      name: 'claude_consult', arguments: { task: 'gate-recovered', workspace_root: workspace, sources: [] },
    },
  });
  const recovered = await client.waitFor((message) => message.id === 16, 5000);
  assert.equal(recovered.result.structuredContent.status, 'completed');
  assert.equal(client.queued.some((message) => message.id === 15), false);
});

test('queued calls expire without starting Claude and expose retry guidance', async (t) => {
  rmSync(startedMarker, { force: true });
  const proc = startServer({ CODEX_CC_QUEUE_TIMEOUT_MS: '50' });
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  const call = (id, task) => ({
    jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'claude_consult',
      arguments: { task, workspace_root: workspace, sources: [] },
    },
  });
  client.send(call(30, '[slow]'));
  const pid = await waitForPidMarker(startedMarker);
  client.send(call(31, 'must-not-start'));

  const expired = await client.waitFor((message) => message.id === 31, 3000);
  assert.equal(expired.result.isError, true);
  assert.equal(expired.result.structuredContent.error.code, 'QUEUE_TIMEOUT');
  assert.equal(expired.result.structuredContent.error.retryable, true);
  assert.equal(expired.result.structuredContent.error.recommended_handler_action, 'retry_fresh_request');
  assert.equal(expired.result.structuredContent.error.claude_started, false);
  assert.equal(verifyProjectedToolResult(expired.result).valid, true);

  client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 30 } });
  await waitForPidGone(pid);
});

test('duplicate active IDs are rejected without replacing or orphaning the original request', async (t) => {
  rmSync(startedMarker, { force: true });
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 40, method: 'tools/call', params: {
      name: 'claude_consult', arguments: { task: '[slow]', workspace_root: workspace, sources: [] },
    },
  });
  const pid = await waitForPidMarker(startedMarker);
  client.send({ jsonrpc: '2.0', id: 40, method: 'ping' });
  const duplicate = await client.waitFor((message) => message.id === 40, 3000);
  assert.equal(duplicate.error.code, -32600);
  assert.match(duplicate.error.message, /Duplicate active request ID/);

  client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 40 } });
  await waitForPidGone(pid);
  client.send({ jsonrpc: '2.0', id: 41, method: 'ping' });
  assert.deepEqual(await client.waitFor((message) => message.id === 41), { jsonrpc: '2.0', id: 41, result: {} });
  assert.equal(client.queued.some((message) => message.id === 40), false);
});

test('unknown and malformed requests are isolated and the server remains responsive', async (t) => {
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({ jsonrpc: '2.0', id: 50, method: 'unknown/method', params: {} });
  assert.equal((await client.waitFor((message) => message.id === 50)).error.code, -32601);
  client.send({ jsonrpc: '2.0', id: 51, params: {} });
  assert.equal((await client.waitFor((message) => message.id === 51)).error.code, -32600);
  client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'not-active' } });
  client.send({ jsonrpc: '2.0', id: 52, method: 'ping' });
  assert.deepEqual(await client.waitFor((message) => message.id === 52), { jsonrpc: '2.0', id: 52, result: {} });
});

test('claude_setup returns a canonical structured result instead of an internal projection failure', async (t) => {
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 60, method: 'tools/call', params: {
      name: 'claude_setup', arguments: { dry_run: true },
    },
  });
  const response = await client.waitFor((message) => message.id === 60, 5000);
  assert.equal(response.result.isError, false);
  assert.equal(response.result.structuredContent.qualification_published, false);
  assert.equal(response.result.structuredContent.model_invocations, 0);
  assert.equal(response.result.structuredContent.plan.max_model_invocations, 2);
  assert.equal(typeof response.result.structuredContent.managed_development.plan_only.available, 'boolean');
  assert.equal(response.result.structuredContent.managed_development.patch_test.available, false);
  assert.equal(response.result.structuredContent.managed_development.node_runtime.minimum_for_tasks, '22.5.0');
  assert.equal(response.result.structuredContent.managed_development.project_command_policy.status, 'not_requested');
  assert.equal(verifyProjectedToolResult(response.result).valid, true);
});

test('claude_setup failures expose only a bounded diagnostic reason', async (t) => {
  const proc = startServer({ CLAUDE_EXECUTABLE: resolve(tmpRoot, 'missing-claude') });
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 600, method: 'tools/call', params: {
      name: 'claude_setup', arguments: { dry_run: false },
    },
  });
  const response = await client.waitFor((message) => message.id === 600, 5000);
  assert.equal(response.result.isError, true);
  const failure = response.result.structuredContent;
  assert.equal(failure.error.code, 'CAPABILITY_PROBE_FAILED');
  assert.equal(failure.error.reason_code, 'QUALIFICATION_FAILED');
  assert.equal(failure.error.computed_status, 'failed');
  assert.equal(verifyProjectedToolResult(response.result).valid, true);
  assert.doesNotMatch(JSON.stringify(response), /missing-claude|qualification-nonce/);
});

test('claude_setup projects a read-only project command-policy probe without gating task readiness', async (t) => {
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 601, method: 'tools/call', params: {
      name: 'claude_setup', arguments: { dry_run: true, workspace_root: workspace },
    },
  });
  const response = await client.waitFor((message) => message.id === 601, 5000);
  assert.equal(response.result.isError, false, JSON.stringify(response));
  const readiness = response.result.structuredContent.managed_development;
  assert.equal(readiness.project_command_policy.status, 'qualified');
  assert.equal(readiness.project_command_policy.diagnostic_only, true);
  assert.match(readiness.project_command_policy.policy_hash, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(readiness.project_command_policy.commands.map((command) => command.command_id), ['node']);
  assert.equal(readiness.plan_only.available, isTaskLedgerSupported());
  assert.doesNotMatch(JSON.stringify(response), /claude-tasks\.json|--version|argv|realpath/);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(verifyProjectedToolResult(response.result).valid, true);
});

test('full setup transaction publishes to the gate state root and unlocks consult in the same server', async (t) => {
  const stateHome = resolve(tmpRoot, 'setup-state-home');
  rmSync(stateHome, { recursive: true, force: true });
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: '', CODEX_HOME: stateHome });
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);

  client.send({ jsonrpc: '2.0', id: 61, method: 'tools/list', params: {} });
  const before = await client.waitFor((message) => message.id === 61);
  assert.deepEqual(before.result.tools.map((tool) => tool.name), expectedAdvertisedTools(['claude_setup', 'claude_bridge_status']));

  client.send({
    jsonrpc: '2.0', id: 62, method: 'tools/call', params: {
      name: 'claude_setup', arguments: { dry_run: false },
    },
  });
  const setup = await client.waitFor((message) => message.id === 62, 20_000);
  assert.equal(setup.result.isError, false, JSON.stringify(setup));
  assert.equal(setup.result.structuredContent.qualification_published, true);
  assert.equal(setup.result.structuredContent.model_invocations, 2);
  assert.match(setup.result.structuredContent.generation_hash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(setup.result.structuredContent.managed_development.plan_only.available, isTaskLedgerSupported());
  assert.equal(setup.result.structuredContent.managed_development.patch_only.available, isTaskLedgerSupported());
  assert.equal(setup.result.structuredContent.managed_development.patch_test.available, false);
  assert.doesNotMatch(JSON.stringify(setup), /qualification-nonce|setup-state-home/);

  client.send({ jsonrpc: '2.0', id: 63, method: 'tools/list', params: {} });
  const afterSetup = await client.waitFor((message) => message.id === 63, 10_000);
  assert.deepEqual(afterSetup.result.tools.map((tool) => tool.name), expectedAdvertisedTools(['claude_setup', 'claude_bridge_status', 'claude_consult']));

  client.send({ jsonrpc: '2.0', id: 64, method: 'tools/call', params: {
    name: 'claude_consult', arguments: { task: 'after-setup', workspace_root: workspace, sources: [] },
  } });
  const consulted = await client.waitFor((message) => message.id === 64, 10_000);
  assert.equal(consulted.result.isError, false, JSON.stringify(consulted));
  assert.equal(consulted.result.structuredContent.status, 'completed');
});

test('bounded burst preserves typed IDs, canonical frames and response completeness', async (t) => {
  const proc = startServer({ CODEX_CC_MAX_CONCURRENT: '2', CODEX_CC_MAX_QUEUE: '8' });
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  const ids = [80, '80', 81, 82, 83, 84, 85, 86, 87, 88];
  proc.stdin.write(ids.map((id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'claude_consult',
      arguments: { task: `burst-${typeof id}-${id}`, workspace_root: workspace, sources: [] },
    },
  })).join('\n') + '\n');

  const responses = [];
  for (const id of ids) {
    const response = await client.waitFor((message) => message.id === id, 10_000);
    responses.push(response);
    assert.equal(response.result.isError, false, JSON.stringify(response));
    assert.equal(response.result.structuredContent.status, 'completed');
    assert.equal(verifyProjectedToolResult(response.result).valid, true);
  }
  assert.equal(responses.length, ids.length);
  assert.deepEqual(new Set(responses.map((response) => `${typeof response.id}:${response.id}`)).size, ids.length);
});

test('stdin EOF drains a running child before the server exits', async (t) => {
  rmSync(startedMarker, { force: true });
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 20, method: 'tools/call', params: {
      name: 'claude_consult',
      arguments: { task: '[slow]', workspace_root: workspace, sources: [] },
    },
  });
  const pid = await waitForPidMarker(startedMarker);
  proc.stdin.end();
  const exit = await waitForServerExit(proc);
  assert.deepEqual(exit, { code: 0, signal: null });
  await waitForPidGone(pid);
});

test('SIGTERM drains a running child before the server exits cleanly', async (t) => {
  rmSync(startedMarker, { force: true });
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 70, method: 'tools/call', params: {
      name: 'claude_consult', arguments: { task: '[slow]', workspace_root: workspace, sources: [] },
    },
  });
  const pid = await waitForPidMarker(startedMarker);
  proc.kill('SIGTERM');
  const exit = await waitForServerExit(proc);
  assert.deepEqual(exit, { code: 0, signal: null });
  await waitForPidGone(pid);
});

test('stdout writer failure triggers fatal drain and reaps a running child', async (t) => {
  rmSync(startedMarker, { force: true });
  const proc = startServer();
  const client = createClient(proc);
  t.after(() => { client.close(); forceCleanup(proc); });
  await initialize(client);
  client.send({
    jsonrpc: '2.0', id: 90, method: 'tools/call', params: {
      name: 'claude_consult', arguments: { task: '[slow]', workspace_root: workspace, sources: [] },
    },
  });
  const pid = await waitForPidMarker(startedMarker);
  proc.stdout.destroy();
  proc.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 91, method: 'tools/call',
    params: { name: 'claude_bridge_status', arguments: {} },
  })}\n`);

  const exit = await waitForServerExit(proc);
  assert.deepEqual(exit, { code: 1, signal: null });
  await waitForPidGone(pid);
});
