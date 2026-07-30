import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chmodSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { deriveCurrentBindings } from '../../mcp/capability-bindings.mjs';
import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';
import { resolveWorkspacePolicy } from '../../mcp/workspace-policy.mjs';
import { expectedAdvertisedTools } from '../helpers/r2-tools.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
const tmpRoot = resolve(projectRoot, '.tmp', 'server');
let claudeFixture;
let bindingsByStage;
let requestScopedBindingsByStage;
let claudeStartMarker;
let capsuleCapture;

before(async () => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
  claudeFixture = resolve(tmpRoot, 'hermetic-claude.mjs');
  claudeStartMarker = resolve(tmpRoot, 'claude-started.log');
  capsuleCapture = resolve(tmpRoot, 'capsule-capture.json');
  writeFileSync(claudeFixture, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { computeResultHash } from '${pathToFileURL(resolve(projectRoot, 'mcp', 'result-parser.mjs')).href}';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Claude Code 2.1.206'); process.exit(0); }
if (args.includes('--help')) { console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare'); process.exit(0); }
appendFileSync(${JSON.stringify(resolve(tmpRoot, 'claude-started.log'))}, 'started\\n');
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
writeFileSync(${JSON.stringify(resolve(tmpRoot, 'capsule-capture.json'))}, Buffer.concat(chunks));
const structuredOutput = { schema_version: 1, status: 'completed', summary: 'ok', findings: [], uncertainties: [], recommended_actions: [] };
const resultHash = computeResultHash(structuredOutput);
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { ...structuredOutput, result_hash: resultHash } }));
`, { mode: 0o755 });
  chmodSync(claudeFixture, 0o755);
  bindingsByStage = (await deriveCurrentBindings({
    pluginRoot: projectRoot,
    claudeExecutable: claudeFixture,
    allowedRoots: [tmpRoot],
  })).by_stage;
  requestScopedBindingsByStage = (await deriveCurrentBindings({
    pluginRoot: projectRoot,
    claudeExecutable: claudeFixture,
    workspacePolicy: resolveWorkspacePolicy({}),
  })).by_stage;
});

after(() => rmSync(tmpRoot, { recursive: true, force: true }));

function tmpDir(name) {
  const dir = resolve(tmpRoot, name);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function qualifiedReports(name, bindings = bindingsByStage) {
  const reportsRoot = resolve(tmpRoot, `reports-${name}`);
  await createQualifiedBundle({
    reportsRoot,
    bindingsByStage: bindings,
    hostId: 'codex_cli',
    now: new Date().toISOString(),
  });
  return reportsRoot;
}

function startServer(env = {}) {
  const childEnv = {
    ...process.env,
    CLAUDE_EXECUTABLE: claudeFixture,
    ALLOWED_WORKSPACE_ROOTS: tmpRoot,
    CODEX_CC_REPORTS_ROOT: resolve(tmpRoot, 'missing-reports'),
    CODEX_CC_HOST_ID: 'codex_cli',
    CODEX_CC_RUNTIME_PROFILE: 'stateless-r1',
    ...env,
  };
  if (childEnv.ALLOWED_WORKSPACE_ROOTS === null) delete childEnv.ALLOWED_WORKSPACE_ROOTS;
  return spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: projectRoot,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function send(proc, obj) {
  proc.stdin.write(JSON.stringify(obj) + '\n');
}

function readLine(proc, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        proc.stdout.off('data', onData);
        clearTimeout(timer);
        resolve(buf.slice(0, idx));
      }
    };
    const timer = setTimeout(() => {
      proc.stdout.off('data', onData);
      reject(new Error('timeout waiting for server response'));
    }, timeoutMs);
    proc.stdout.on('data', onData);
  });
}

async function initialize(proc) {
  send(proc, {
    jsonrpc: '2.0', id: 'initialize', method: 'initialize', params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'server-unit-test', version: '1.0.0' },
    },
  });
  const response = JSON.parse(await readLine(proc));
  send(proc, { jsonrpc: '2.0', method: 'notifications/initialized' });
  return response;
}

test('server responds to initialize and defaults to setup-only tools/list', async (t) => {
  const proc = startServer();
  t.after(() => proc.kill('SIGKILL'));
  const init = await initialize(proc);
  assert.equal(init.id, 'initialize');
  assert.equal(init.result.serverInfo.name, 'claude-delegator');

  send(proc, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const listRaw = await readLine(proc);
  const list = JSON.parse(listRaw);
  assert.deepEqual(list.result.tools.map((tool) => tool.name), expectedAdvertisedTools(['claude_setup', 'claude_bridge_status']));

  proc.kill();
});

test('direct consult fails with CAPABILITY_UNAVAILABLE when qualification is missing', async (t) => {
  const proc = startServer();
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);
  send(proc, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'claude_consult', arguments: {} } });
  const res = JSON.parse(await readLine(proc));
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(res.result.isError, true);
  assert.equal(body.error.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(body.error.recommended_handler_action, 'rerun_setup');
  assert.equal(body.error.reason_code, 'REPORT_MISSING');
  proc.kill();
});

test('qualified chain exposes consult and call rechecks after list', async (t) => {
  const reportsRoot = await qualifiedReports('list-call');
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: reportsRoot });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);
  send(proc, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const listed = JSON.parse(await readLine(proc));
  assert.ok(listed.result.tools.some((tool) => tool.name === 'claude_consult'));

  writeFileSync(resolve(reportsRoot, 'S2', 'S2-report.json'), '{}\n', 'utf8');
  send(proc, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'claude_consult', arguments: {} } });
  const called = JSON.parse(await readLine(proc));
  const body = JSON.parse(called.result.content[0].text);
  assert.equal(body.error.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(body.error.reason_code, 'REPORT_INVALID');
  proc.kill();
});

test('server rejects disallowed workspace_root', async (t) => {
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: await qualifiedReports('workspace') });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);

  send(proc, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'claude_consult',
      arguments: {
        task: 't',
        workspace_root: '/not/allowed',
        sources: [],
      },
    },
  });
  const raw = await readLine(proc);
  const res = JSON.parse(raw);
  assert.equal(res.result.isError, true);
  const parsed = JSON.parse(res.result.content[0].text);
  assert.equal(parsed.error.code, 'WORKSPACE_NOT_ALLOWED');

  proc.kill();
});

test('request-scoped default authorizes an explicit project outside the plugin process cwd', async (t) => {
  const externalWorkspace = mkdtempSync(resolve(tmpdir(), 'codex-cc-external-workspace-'));
  t.after(() => rmSync(externalWorkspace, { recursive: true, force: true }));
  const reportsRoot = await qualifiedReports('request-scoped-workspace', requestScopedBindingsByStage);
  const proc = startServer({ ALLOWED_WORKSPACE_ROOTS: null, CODEX_CC_REPORTS_ROOT: reportsRoot });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);

  send(proc, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'claude_consult',
      arguments: { task: 'inspect external project', workspace_root: externalWorkspace, sources: [] },
    },
  });
  const response = JSON.parse(await readLine(proc));
  assert.equal(response.result.isError, false);
  assert.equal(response.result.structuredContent.status, 'completed');
  proc.kill();
});

test('server rejects denied source path', async (t) => {
  const dir = tmpDir('denied-source');
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: await qualifiedReports('source') });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);

  send(proc, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'claude_consult',
      arguments: {
        task: 't',
        workspace_root: dir,
        sources: [{ id: 'env', kind: 'file', path: '.env' }],
      },
    },
  });
  const raw = await readLine(proc);
  const res = JSON.parse(raw);
  assert.equal(res.result.isError, true);
  const parsed = JSON.parse(res.result.content[0].text);
  assert.equal(parsed.error.code, 'SOURCE_DENIED');

  proc.kill();
});

test('server source-resolution failure does not expose source paths', async (t) => {
  const dir = tmpDir('missing-source');
  const secretPath = 'missing-sk-source-secret-24680.txt';
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: await qualifiedReports('source-redaction') });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);

  send(proc, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'claude_consult',
      arguments: {
        task: 't',
        workspace_root: dir,
        sources: [{ id: 'missing', kind: 'file', path: secretPath }],
      },
    },
  });

  const res = JSON.parse(await readLine(proc));
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.error.code, 'SOURCE_DENIED');
  assert.equal(body.error.message, 'Source request rejected');
  assert.doesNotMatch(JSON.stringify(body), new RegExp(secretPath));
  proc.kill();
});

test('server success publishes source budgets and sends protection evidence in the measured capsule', async (t) => {
  const dir = tmpDir('source-metadata');
  rmSync(claudeStartMarker, { force: true });
  rmSync(capsuleCapture, { force: true });
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: await qualifiedReports('source-metadata') });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);
  send(proc, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'claude_consult',
      arguments: {
        task: 'inspect',
        workspace_root: dir,
        sources: [{ id: 'inline', kind: 'inline', content: 'one\ntwo' }],
      },
    },
  });
  const response = JSON.parse(await readLine(proc, 10_000));
  const body = JSON.parse(response.result.content[0].text);
  assert.equal(body.status, 'completed');
  assert.equal(body.source_policy.version, 'source-policy-v2');
  assert.equal(body.source_policy.protection, 'best_effort_trusted-v1');
  assert.equal(body.limits.source_count, 1);
  assert.equal(body.limits.total_selected_bytes, 7);
  assert.equal(body.limits.total_selected_lines, 2);
  assert.equal(body.limits.capsule_bytes > 0, true);
  assert.equal(existsSync(claudeStartMarker), true);
  const capsule = JSON.parse(readFileSync(capsuleCapture, 'utf8'));
  const block = capsule.blocks.find((candidate) => candidate.source_id === 'inline');
  assert.equal(block.source_protection, 'best_effort_trusted-v1');
  assert.equal(block.truncated, false);
});

test('server counts secret findings by affected source, not raw hit count', async (t) => {
  const dir = tmpDir('secret-source-count');
  const token = 'a3f9b2c8d1e7f4a6b9c2d5e8f1a4b7c3d6e9f2a5';
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: await qualifiedReports('secret-source-count') });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);
  send(proc, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'claude_consult',
      arguments: {
        task: 'inspect', workspace_root: dir,
        sources: [{ id: 'one-source', kind: 'inline', content: `${token} ${token}` }],
      },
    },
  });
  const response = JSON.parse(await readLine(proc, 10_000));
  const body = JSON.parse(response.result.content[0].text);
  assert.equal(body.error.code, 'SOURCE_DENIED');
  assert.match(body.error.message, /1 source\(s\)/);
});

test('capsule byte overflow returns CONTEXT_TOO_LARGE before Claude starts', async (t) => {
  const dir = tmpDir('capsule-overflow');
  rmSync(claudeStartMarker, { force: true });
  rmSync(capsuleCapture, { force: true });
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: await qualifiedReports('capsule-overflow') });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);
  const escapeHeavy = '\\'.repeat(900_000);
  send(proc, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'claude_consult',
      arguments: {
        task: 'inspect', workspace_root: dir,
        sources: [0, 1, 2, 3].map((index) => ({ id: `source-${index}`, kind: 'inline', content: escapeHeavy })),
      },
    },
  });
  const response = JSON.parse(await readLine(proc, 20_000));
  const body = JSON.parse(response.result.content[0].text);
  assert.equal(body.error.code, 'CONTEXT_TOO_LARGE');
  assert.equal(body.error.claude_started, false);
  assert.equal(existsSync(claudeStartMarker), false);
  assert.equal(existsSync(capsuleCapture), false);
});
