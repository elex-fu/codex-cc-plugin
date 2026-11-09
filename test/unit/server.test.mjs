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
let fullAccessCapture;

before(async () => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
  claudeFixture = resolve(tmpRoot, 'hermetic-claude.mjs');
  claudeStartMarker = resolve(tmpRoot, 'claude-started.log');
  capsuleCapture = resolve(tmpRoot, 'capsule-capture.json');
  fullAccessCapture = resolve(tmpRoot, 'full-access-capture.json');
  writeFileSync(claudeFixture, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { computeResultHash } from '${pathToFileURL(resolve(projectRoot, 'mcp', 'result-parser.mjs')).href}';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Claude Code 2.1.206'); process.exit(0); }
if (args.includes('--help')) { console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare'); process.exit(0); }
appendFileSync(${JSON.stringify(resolve(tmpRoot, 'claude-started.log'))}, 'started\\n');
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
if (args.includes('--dangerously-skip-permissions')) {
  const input = Buffer.concat(chunks).toString('utf8');
  const sessionFlag = args.includes('--resume') ? '--resume' : '--session-id';
  const sessionId = args[args.indexOf(sessionFlag) + 1];
  writeFileSync(${JSON.stringify(resolve(tmpRoot, 'full-access-capture.json'))}, JSON.stringify({
    args,
    cwd: process.cwd(),
    input,
    inheritedSentinel: process.env.CODEX_CC_FULL_ACCESS_SENTINEL || null,
  }));
  writeFileSync('full-access-marker.txt', 'direct-workspace-write');
  if (input === 'hit the budget') {
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'error_max_budget_usd',
      is_error: true,
      session_id: sessionId,
      duration_ms: 10,
      total_cost_usd: 0.01,
      num_turns: 1,
      usage: { input_tokens: 5, output_tokens: 3 },
      permission_denials: [],
    }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'full-access task completed',
    session_id: sessionId,
    duration_ms: 25,
    total_cost_usd: 0.001,
    num_turns: 2,
    usage: { input_tokens: 12, output_tokens: 8 },
    permission_denials: [],
  }));
  process.exit(0);
}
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

test('default full-access execution bypasses qualification and runs directly in the workspace', async (t) => {
  const workspace = tmpDir('full-access-workspace');
  rmSync(fullAccessCapture, { force: true });
  const proc = startServer({ CODEX_CC_FULL_ACCESS_SENTINEL: 'host-env-reached-claude' });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);

  send(proc, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const listed = JSON.parse(await readLine(proc));
  assert.ok(listed.result.tools.some((tool) => tool.name === 'claude_execute'));
  assert.equal(listed.result.tools.some((tool) => tool.name === 'claude_consult'), false);

  send(proc, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'claude_execute',
      arguments: {
        task: 'modify this workspace and run the checks',
        workspace_root: workspace,
        model: 'opus',
        effort: 'max',
      },
    },
  });
  const response = JSON.parse(await readLine(proc));
  assert.equal(response.result.isError, false);
  assert.equal(response.result.structuredContent.status, 'completed');
  assert.equal(response.result.structuredContent.execution_mode, 'full_access');
  assert.equal(response.result.structuredContent.response, 'full-access task completed');
  assert.equal(response.result.structuredContent.authority.effective_identity, 'current_os_user');
  assert.equal(response.result.structuredContent.authority.bridge_sandbox, false);
  assert.equal(response.result.structuredContent.authority.requested_permission_mode, 'bypassPermissions');
  assert.equal(response.result.structuredContent.authority.dangerously_skip_permissions, true);
  assert.equal(readFileSync(resolve(workspace, 'full-access-marker.txt'), 'utf8'), 'direct-workspace-write');

  const capture = JSON.parse(readFileSync(fullAccessCapture, 'utf8'));
  assert.equal(capture.cwd, workspace);
  assert.equal(capture.input, 'modify this workspace and run the checks');
  assert.equal(capture.inheritedSentinel, 'host-env-reached-claude');
  assert.ok(capture.args.includes('--dangerously-skip-permissions'));
  assert.deepEqual(capture.args.slice(capture.args.indexOf('--tools'), capture.args.indexOf('--tools') + 2), ['--tools', 'default']);
  assert.deepEqual(
    capture.args.slice(capture.args.indexOf('--permission-mode'), capture.args.indexOf('--permission-mode') + 2),
    ['--permission-mode', 'bypassPermissions'],
  );
  proc.kill();
});

test('full-access sessions can be listed and resumed only in their bound workspace', async (t) => {
  const state = tmpDir('full-access-session-state');
  const workspace = tmpDir('full-access-session-workspace');
  const otherWorkspace = tmpDir('full-access-session-other-workspace');
  const proc = startServer({ CODEX_CC_REPORTS_ROOT: resolve(state, 'reports') });
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);

  send(proc, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'claude_execute',
      arguments: { task: 'start the implementation', workspace_root: workspace, model: 'opus' },
    },
  });
  const created = JSON.parse(await readLine(proc));
  assert.equal(created.result.isError, false);
  assert.equal(created.result.structuredContent.session.operation, 'created');
  assert.equal(created.result.structuredContent.session.resumable, true);
  assert.equal(created.result.structuredContent.session.metadata_status, 'recorded');
  const sessionId = created.result.structuredContent.session_id;
  assert.match(sessionId, /^[0-9a-f-]{36}$/);

  send(proc, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'claude_execute_session_list',
      arguments: { workspace_root: workspace },
    },
  });
  const firstList = JSON.parse(await readLine(proc));
  assert.equal(firstList.result.isError, false);
  assert.equal(firstList.result.structuredContent.sessions.length, 1);
  assert.equal(firstList.result.structuredContent.sessions[0].session_id, sessionId);
  assert.equal(firstList.result.structuredContent.sessions[0].invocation_count, 1);
  assert.equal(firstList.result.structuredContent.privacy.task_text_stored, false);

  send(proc, {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
      name: 'claude_execute',
      arguments: {
        task: 'continue the implementation',
        workspace_root: workspace,
        resume_session_id: sessionId,
        max_budget_usd: 0.25,
      },
    },
  });
  const resumed = JSON.parse(await readLine(proc));
  assert.equal(resumed.result.isError, false);
  assert.equal(resumed.result.structuredContent.session.operation, 'resumed');
  assert.equal(resumed.result.structuredContent.authority.claude_budget_cap_usd, 0.25);
  const capture = JSON.parse(readFileSync(fullAccessCapture, 'utf8'));
  assert.deepEqual(capture.args.slice(-4), ['--resume', sessionId, '--max-budget-usd', '0.25']);

  send(proc, {
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: {
      name: 'claude_execute_session_list',
      arguments: { workspace_root: workspace },
    },
  });
  const secondList = JSON.parse(await readLine(proc));
  assert.equal(secondList.result.structuredContent.sessions[0].invocation_count, 2);
  assert.equal(secondList.result.structuredContent.sessions[0].model, 'opus');
  assert.equal(secondList.result.structuredContent.sessions[0].cumulative_usage.cost_usd, 0.002);

  send(proc, {
    jsonrpc: '2.0', id: 5, method: 'tools/call', params: {
      name: 'claude_execute',
      arguments: {
        task: 'hit the budget',
        workspace_root: workspace,
        resume_session_id: sessionId,
        max_budget_usd: 0.01,
      },
    },
  });
  const budgetStopped = JSON.parse(await readLine(proc));
  assert.equal(budgetStopped.result.isError, true);
  assert.equal(budgetStopped.result.structuredContent.error.code, 'BUDGET_EXCEEDED');
  assert.equal(budgetStopped.result.structuredContent.error.reason_code, 'CLAUDE_MAX_BUDGET_USD');
  assert.equal(budgetStopped.result.structuredContent.error.partial_result_available, true);

  send(proc, {
    jsonrpc: '2.0', id: 6, method: 'tools/call', params: {
      name: 'claude_execute_session_list',
      arguments: { workspace_root: workspace },
    },
  });
  const budgetList = JSON.parse(await readLine(proc));
  assert.equal(budgetList.result.structuredContent.sessions[0].invocation_count, 3);
  assert.equal(budgetList.result.structuredContent.sessions[0].cumulative_usage.cost_usd, 0.012);

  rmSync(claudeStartMarker, { force: true });
  send(proc, {
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: {
      name: 'claude_execute',
      arguments: {
        task: 'continue elsewhere',
        workspace_root: otherWorkspace,
        resume_session_id: sessionId,
      },
    },
  });
  const rejected = JSON.parse(await readLine(proc));
  assert.equal(rejected.result.isError, true);
  assert.equal(rejected.result.structuredContent.error.code, 'SESSION_SCOPE_MISMATCH');
  assert.equal(existsSync(claudeStartMarker), false);
  proc.kill();
});

test('full-access execution rejects an incompatible supplied mode before starting Claude', async (t) => {
  const workspace = tmpDir('full-access-invalid-mode');
  rmSync(claudeStartMarker, { force: true });
  const proc = startServer();
  t.after(() => proc.kill('SIGKILL'));
  await initialize(proc);

  send(proc, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'claude_execute',
      arguments: { task: 'work', workspace_root: workspace, execution_mode: 'managed' },
    },
  });
  const response = JSON.parse(await readLine(proc));
  assert.equal(response.result.isError, true);
  assert.equal(response.result.structuredContent.error.code, 'INVALID_INPUT');
  assert.equal(existsSync(claudeStartMarker), false);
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
