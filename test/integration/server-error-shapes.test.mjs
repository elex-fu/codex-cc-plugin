import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { deriveCurrentBindings } from '../../mcp/capability-bindings.mjs';
import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
const tmpRoot = resolve(projectRoot, '.tmp', 'server-error-shapes');
const workspace = resolve(tmpRoot, 'workspace');
const fixture = resolve(tmpRoot, 'error-claude.mjs');

let bindingsByStage;
let reportsRoot;

before(async () => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(fixture, `#!/usr/bin/env node
import { computeResultHash } from '${pathToFileURL(resolve(projectRoot, 'mcp', 'result-parser.mjs')).href}';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Claude Code 2.1.206'); process.exit(0); }
if (args.includes('--help')) { console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare'); process.exit(0); }
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const structuredOutput = { schema_version: 1, status: 'completed', summary: 'ok', findings: [], uncertainties: [], recommended_actions: [] };
const resultHash = computeResultHash(structuredOutput);
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { ...structuredOutput, result_hash: resultHash } }));
`, { mode: 0o755 });
  chmodSync(fixture, 0o755);
  bindingsByStage = (await deriveCurrentBindings({
    pluginRoot: projectRoot,
    claudeExecutable: fixture,
    allowedRoots: [tmpRoot],
  })).by_stage;
  reportsRoot = resolve(tmpRoot, 'reports');
  await createQualifiedBundle({
    reportsRoot,
    bindingsByStage,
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
      CODEX_CC_REPORTS_ROOT: resolve(tmpRoot, 'missing-reports'),
      CODEX_CC_HOST_ID: 'codex_cli',
      CODEX_CC_RUNTIME_PROFILE: 'stateless-r1',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function send(proc, obj) {
  proc.stdin.write(JSON.stringify(obj) + '\n');
}

function readLine(proc, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      proc.stdout.off('data', onData);
      reject(new Error('timeout waiting for server response'));
    }, timeoutMs);
    function onData(chunk) {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        proc.stdout.off('data', onData);
        clearTimeout(timer);
        resolve(buf.slice(0, idx));
      }
    }
    proc.stdout.on('data', onData);
  });
}

async function initialize(proc) {
  send(proc, {
    jsonrpc: '2.0', id: 'initialize', method: 'initialize', params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'error-shapes-test', version: '1.0.0' },
    },
  });
  const response = JSON.parse(await readLine(proc));
  send(proc, { jsonrpc: '2.0', method: 'notifications/initialized' });
  return response;
}

function assertFailureEnvelope(result, expectedCode) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.status, 'failed');
  assert.equal(result.structuredContent.error.code, expectedCode);
  assert.equal(typeof result.structuredContent.error.message, 'string');
  assert.equal(typeof result.structuredContent.error.retryable, 'boolean');
  assert.equal(typeof result.structuredContent.error.recommended_handler_action, 'string');
  assert.equal(result.structuredContent.error.error, undefined, 'failure envelope must be single-level');
  assert.equal(typeof result.structuredContent.result_hash, 'string');
}

function callConsult(id, args) {
  return {
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'claude_consult', arguments: args },
  };
}

test('invalid CODEX_CC_HOST_ID fails server startup before accepting requests', async () => {
  const proc = startServer({ CODEX_CC_HOST_ID: 'rogue_host' });
  let stderr = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code] = await new Promise((resolve) => proc.once('exit', (exitCode, signal) => resolve([exitCode, signal])));
  assert.notEqual(code, 0);
  assert.match(stderr, /invalid CODEX_CC_HOST_ID/);
});

test('consult timeout accepts one hour and rejects values above the configured maximum', async (t) => {
  const accepted = startServer({ CODEX_CC_CONSULT_TIMEOUT_MS: '3600000' });
  t.after(() => accepted.kill('SIGKILL'));
  send(accepted, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'timeout-boundary-test', version: '1' },
    },
  });
  const response = JSON.parse(await readLine(accepted));
  assert.equal(response.id, 1);

  const rejected = startServer({ CODEX_CC_CONSULT_TIMEOUT_MS: '3600001' });
  let stderr = '';
  rejected.stderr.setEncoding('utf8');
  rejected.stderr.on('data', (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolveExit) => rejected.once('close', resolveExit));
  assert.notEqual(exitCode, 0);
  assert.match(stderr, /invalid CODEX_CC_CONSULT_TIMEOUT_MS/);
});

test('consult without qualification returns CAPABILITY_UNAVAILABLE with reason_code', async (t) => {
  const proc = startServer();
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  await initialize(proc);
  send(proc, callConsult(1, { task: 't', workspace_root: workspace, sources: [] }));
  const raw = JSON.parse(await readLine(proc));
  assertFailureEnvelope(raw.result, 'CAPABILITY_UNAVAILABLE');
  assert.equal(raw.result.structuredContent.error.reason_code, 'REPORT_MISSING');
  assert.equal(raw.result.structuredContent.error.recommended_handler_action, 'rerun_setup');
  proc.kill();
});

test('consult with disallowed workspace returns WORKSPACE_NOT_ALLOWED', async (t) => {
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: reportsRoot });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  await initialize(proc);
  send(proc, callConsult(2, { task: 't', workspace_root: '/not/allowed', sources: [] }));
  const raw = JSON.parse(await readLine(proc));
  assertFailureEnvelope(raw.result, 'WORKSPACE_NOT_ALLOWED');
  proc.kill();
});

test('consult with denied source path returns SOURCE_DENIED without leaking the path', async (t) => {
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: reportsRoot });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  await initialize(proc);
  const secretPath = 'env-secret-config-48151.env';
  send(proc, callConsult(3, { task: 't', workspace_root: workspace, sources: [{ id: 'env', kind: 'file', path: secretPath }] }));
  const raw = JSON.parse(await readLine(proc));
  assertFailureEnvelope(raw.result, 'SOURCE_DENIED');
  assert.doesNotMatch(JSON.stringify(raw.result), new RegExp(secretPath));
  proc.kill();
});

test('consult with invalid input returns INVALID_INPUT', async (t) => {
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: reportsRoot });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  await initialize(proc);
  send(proc, callConsult(4, { task: 't', sources: [] }));
  const raw = JSON.parse(await readLine(proc));
  assertFailureEnvelope(raw.result, 'INVALID_INPUT');
  proc.kill();
});

test('successful consult returns completed envelope with source policy and limits', async (t) => {
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: reportsRoot });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  await initialize(proc);
  send(proc, callConsult(5, { task: 'inspect', workspace_root: workspace, sources: [{ id: 'inline', kind: 'inline', content: 'one\ntwo' }] }));
  const raw = JSON.parse(await readLine(proc));
  assert.equal(raw.result.isError, false);
  const body = raw.result.structuredContent;
  assert.equal(body.status, 'completed');
  assert.equal(body.source_policy.version, 'source-policy-v2');
  assert.equal(body.source_policy.protection, 'best_effort_trusted-v1');
  assert.equal(body.limits.source_count, 1);
  assert.equal(body.limits.total_selected_lines, 2);
  assert.equal(typeof body.result_hash, 'string');
  proc.kill();
});
