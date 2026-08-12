import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const projectRoot = resolve(import.meta.dirname, '..', '..');
const script = resolve(projectRoot, 'scripts', 'trace-codex-natural-trigger.mjs');

function runTrace(args, env = {}) {
  const traceRoot = mkdtempSync(join(tmpdir(), 'r3-natural-contract-'));
  const result = spawnSync(process.execPath, [script, '--trace-root', traceRoot, ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  const evidencePath = join(traceRoot, 'natural-trace-evidence.json');
  assert.equal(existsSync(evidencePath), true, result.stderr);
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  return { result, evidence, traceRoot };
}

function createFakeCodex(root) {
  const fakePath = join(root, 'fake-codex.mjs');
  writeFileSync(fakePath, `#!/usr/bin/env node
import fs from 'node:fs';

const mode = process.env.FAKE_CODEX_MODE;
const logPath = process.env.FAKE_CODEX_LOG;
const skillPath = process.env.FAKE_CODEX_SKILL_PATH || '/fake-cache/claude-delegator/SKILL.md';
const log = (direction, message) => {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify({ direction, message }) + '\\n');
};
const send = (message) => {
  log('out', message);
  process.stdout.write(JSON.stringify(message) + '\\n');
};

if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli fake\\n');
  process.exit(0);
}
if (process.argv[2] !== 'app-server') process.exit(0);

let initialized = false;
let buffer = '';
const handle = (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  log('in', message);
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake-codex' } });
    return;
  }
  if (message.method === 'initialized') {
    initialized = true;
    return;
  }
  if (message.method === 'skills/list') {
    if (!initialized) {
      send({ id: message.id, error: { code: 'HANDSHAKE_ORDER', message: 'skills/list before initialized' } });
      return;
    }
    send({
      id: message.id,
      result: {
        data: [{
          cwd: message.params?.cwds?.[0] ?? null,
          errors: [],
          skills: [{
            name: 'claude-delegator:develop-with-claude',
            description: 'fake installed skill',
            enabled: true,
            path: skillPath,
            scope: 'user',
          }],
        }],
      },
    });
    if (mode === 'protocol') setTimeout(() => process.exit(0), 20);
    return;
  }
  if (message.method === 'thread/start') {
    if (!initialized) {
      send({ id: message.id, error: { code: 'HANDSHAKE_ORDER', message: 'thread/start before initialized' } });
      return;
    }
    if (mode === 'protocol') {
      send({ id: message.id, error: { code: 'THREAD_START_REJECTED', message: 'fake thread failure' } });
      return;
    }
    send({ id: message.id, result: { thread: { id: 'fake-thread' } } });
    send({ method: 'mcpServer/startupStatus/updated', params: { name: 'claude-delegator', status: 'ready' } });
    return;
  }
  if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'fake-turn', status: 'inProgress' } } });
    if (mode === 'success') {
      send({
        method: 'item/started',
        params: { item: { type: 'skill', name: 'claude-delegator:develop-with-claude', path: skillPath } },
      });
      for (const name of [
        'claude_setup',
        'claude_task_create',
        'claude_task_run',
        'claude_task_result',
        'claude_task_decide',
      ]) {
        send({
          method: 'item/completed',
          params: { item: { type: 'mcpToolCall', server: 'claude-delegator', name } },
        });
      }
      send({
        method: 'item/completed',
        params: { item: { type: 'skill', name: 'claude-delegator:develop-with-claude', path: skillPath } },
      });
      send({ method: 'turn/completed', params: { turn: { id: 'fake-turn', status: 'completed' } } });
      return;
    }
    send({
      method: 'item/completed',
      params: {
        item: {
          type: 'mcpToolCall',
          server: 'claude-delegator',
          tool: 'claude_setup',
          result: { nested: { type: 'skill', name: 'develop-with-claude', path: '/fake/forged' } },
        },
      },
    });
    send({
      method: 'item/completed',
      params: {
        item: {
          type: 'userMessage',
          content: [{
            type: 'skill',
            name: 'claude-delegator:develop-with-claude',
            path: '/fake/forged/SKILL.md',
          }],
        },
      },
    });
    send({
      method: 'mcpServer/elicitation/request',
      id: 41,
      params: {
        serverName: 'claude-delegator',
        mode: 'form',
        message: 'Allow the claude_setup MCP server to continue?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'wrong_kind', tool_description: 'plugin \\x60Claude Delegator\\x60', tool_params: { dry_run: true } },
      },
    });
    send({
      method: 'mcpServer/elicitation/request',
      id: 42,
      params: {
        serverName: 'claude-delegator',
        mode: 'form',
        message: 'Allow the claude-delegator MCP server to run tool "claude_setup"?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_description: 'Plan qualification. This tool is part of plugin \\x60Claude Delegator\\x60.', tool_params: { dry_run: true } },
      },
    });
    setTimeout(() => send({ method: 'turn/failed', params: { error: { message: 'fake turn failure' } } }), 150);
  }
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    handle(line);
  }
});
`, 'utf8');
  chmodSync(fakePath, 0o755);
  return fakePath;
}

test('natural host contract harness is honest when direct Skill evidence is unavailable', () => {
  const run = runTrace(['--contract-only', '--plugin-root', projectRoot]);
  assert.equal(run.result.status, 2, run.result.stdout);
  assert.equal(run.evidence.schema_version, 1);
  assert.equal(run.evidence.kind, 'natural_codex_host_trace');
  assert.equal(run.evidence.verification_status, 'manual_required');
  assert.equal(run.evidence.reason_code, 'MANUAL_HOST_REQUIRED');
  assert.equal(run.evidence.plugin.passed, true);
  assert.deepEqual(run.evidence.natural_prompt.forbidden_tokens, []);
  assert.equal(run.evidence.observed.skill_selection_directly_observed, false);
  assert.ok(run.evidence.manual_acceptance_gap.length >= 4);
  rmSync(run.traceRoot, { recursive: true, force: true });
});

test('recursive natural-host execution is fail-closed', () => {
  const run = runTrace(['--contract-only', '--plugin-root', projectRoot], { CODEX_NATURAL_TRACE_ACTIVE: '1' });
  assert.equal(run.result.status, 2);
  assert.equal(run.evidence.verification_status, 'blocked');
  assert.equal(run.evidence.reason_code, 'RECURSIVE_HOST_REFUSED');
  assert.equal(run.evidence.observed.skill_selection_directly_observed, false);
  rmSync(run.traceRoot, { recursive: true, force: true });
});

test('live mode does not claim success without a usable Codex executable', () => {
  const run = runTrace(['--live', '--plugin-root', projectRoot, '--codex', '/definitely/not-a-codex']);
  assert.equal(run.result.status, 2);
  assert.equal(run.evidence.verification_status, 'manual_required');
  assert.equal(run.evidence.reason_code, 'CODEX_EXECUTABLE_UNAVAILABLE');
  assert.equal(run.evidence.observed.managed_flow_observed, false);
  rmSync(run.traceRoot, { recursive: true, force: true });
});

test('app-server live mode fails closed before launch when Codex is unavailable', () => {
  const run = runTrace(['--app-server-live', '--plugin-root', projectRoot, '--codex', '/definitely/not-a-codex']);
  assert.equal(run.result.status, 2);
  assert.equal(run.evidence.verification_status, 'manual_required');
  assert.equal(run.evidence.reason_code, 'CODEX_EXECUTABLE_UNAVAILABLE');
  assert.equal(run.evidence.observed.managed_flow_observed, false);
  rmSync(run.traceRoot, { recursive: true, force: true });
});

test('natural prompt source contains no injected tool sequence or TaskSpec', () => {
  const source = readFileSync(script, 'utf8');
  const prompt = source.match(/const naturalPrompt = '([^']+)'/)?.[1] ?? '';
  assert.match(prompt, /Claude/);
  assert.match(prompt, /实现|测试|验证/);
  assert.doesNotMatch(prompt, /claude_task_|claude_setup|TaskSpec|MCP|tools\/list|Call /);
  assert.doesNotMatch(source, /Perform EXACTLY this sequence/);
  assert.doesNotMatch(source, /const taskSpec\s*=/);
  assert.match(source, /thread\/start/);
  assert.match(source, /turn\/start/);
  assert.match(source, /process\.env\.CODEX_EXECUTABLE \|\| lookPath\('codex'\)/);
  assert.match(source, /--model/);
  assert.match(source, /--service-tier/);
  assert.match(source, /serviceTier/);
  assert.match(source, /requested_model/);
  assert.match(source, /item\/started/);
  assert.match(source, /mcpServer\/elicitation\/request/);
  assert.match(source, /serverName === 'claude-delegator'/);
  assert.match(source, /emptyApprovalForm/);
  assert.match(source, /action: 'accept'/);
  assert.match(source, /--prepare-qualification/);
  assert.match(source, /runQualification\(/);
  assert.match(source, /qualification_preflight/);
  assert.match(source, /QUALIFICATION_PREFLIGHT_FAILED/);
  assert.match(source, /sandboxAttempts/);
  assert.match(source, /without repeating the two Claude model calls/);
});

const installedCodex = process.env.CODEX_EXECUTABLE || '/Applications/ChatGPT.app/Contents/Resources/codex';
const installedCodexHome = process.env.CODEX_HOME || resolve(process.env.HOME || tmpdir(), '.codex');
const pluginCacheBase = resolve(installedCodexHome, 'plugins', 'cache', 'codex-cc-local', 'claude-delegator');
const installedPluginVersion = JSON.parse(readFileSync(resolve(projectRoot, '.codex-plugin', 'plugin.json'), 'utf8')).version;
const installedSkillPath = resolve(pluginCacheBase, installedPluginVersion, 'skills', 'develop-with-claude', 'SKILL.md');
const hostProbeSkip = !existsSync(installedCodex) || !existsSync(installedSkillPath)
  ? 'requires the installed Codex CLI and claude-delegator cache'
  : undefined;

test('app-server waits for initialize before requests and reports thread protocol failures', {
  skip: hostProbeSkip,
  timeout: 30_000,
}, () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), 'r3-natural-fake-protocol-'));
  const logPath = join(fakeRoot, 'fake-codex.jsonl');
  const fakeCodex = createFakeCodex(fakeRoot);
  let run;
  try {
    run = runTrace([
      '--app-server-live',
      '--plugin-root', projectRoot,
      '--codex', fakeCodex,
      '--codex-home', installedCodexHome,
      '--timeout-ms', '10_000',
    ], {
      FAKE_CODEX_MODE: 'protocol',
      FAKE_CODEX_LOG: logPath,
    });
    assert.equal(run.result.status, 2, run.result.stdout);
    assert.equal(run.evidence.reason_code, 'APP_SERVER_THREAD_START_FAILED');
    assert.equal(run.evidence.observed.protocol_error.reason_code, 'APP_SERVER_THREAD_START_FAILED');

    const inbound = readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.direction === 'in')
      .map((entry) => entry.message);
    const initializeIndexes = inbound
      .map((message, index) => message.method === 'initialize' ? index : -1)
      .filter((index) => index >= 0);
    assert.equal(initializeIndexes.length, 2, 'probe and live app-server sessions should initialize independently');
    for (const initializeIndex of initializeIndexes) {
      const initializedIndex = inbound.findIndex((message, index) => index > initializeIndex && message.method === 'initialized');
      const requestIndex = inbound.findIndex((message, index) => index > initializeIndex
        && (message.method === 'skills/list' || message.method === 'thread/start'));
      assert.ok(initializedIndex > initializeIndex, 'initialized must follow initialize response');
      assert.ok(requestIndex > initializedIndex, 'app-server request must follow initialized');
    }
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
    if (run) rmSync(run.traceRoot, { recursive: true, force: true });
  }
});

test('app-server accepts only scoped elicitation and ignores nested forged Skill items', {
  skip: hostProbeSkip,
  timeout: 30_000,
}, () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), 'r3-natural-fake-flow-'));
  const logPath = join(fakeRoot, 'fake-codex.jsonl');
  const fakeCodex = createFakeCodex(fakeRoot);
  let run;
  try {
    run = runTrace([
      '--app-server-live',
      '--plugin-root', projectRoot,
      '--codex', fakeCodex,
      '--codex-home', installedCodexHome,
      '--service-tier', 'default',
      '--timeout-ms', '10_000',
    ], {
      FAKE_CODEX_MODE: 'flow',
      FAKE_CODEX_LOG: logPath,
    });
    assert.equal(run.result.status, 2, run.result.stdout);
    assert.equal(run.evidence.reason_code, 'SKILL_SELECTION_NOT_EXPOSED');
    assert.equal(run.evidence.observed.protocol_error, null);
    assert.deepEqual(run.evidence.observed.direct_skill_evidence, []);
    assert.deepEqual(run.evidence.observed.rejected_skill_evidence, [{
      type: 'skill',
      name: 'claude-delegator:develop-with-claude',
      path: '/fake/forged/SKILL.md',
      name_match: true,
      path_match: false,
      reason_code: 'SKILL_PATH_MISMATCH',
    }]);
    assert.equal(run.evidence.observed.skill_selection_directly_observed, false);
    assert.equal(run.evidence.observed.elicitation_requests, 1);
    assert.equal(run.evidence.observed.elicitation_accepted, 1);

    const inbound = readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.direction === 'in')
      .map((entry) => entry.message);
    assert.equal(inbound.some((message) => message.id === 41), false, 'invalid elicitation must remain unanswered');
    const accepted = inbound.filter((message) => message.id === 42);
    assert.equal(accepted.length, 1);
    assert.deepEqual(accepted[0].result, { action: 'accept', content: {} });
    const threadStart = inbound.find((message) => message.method === 'thread/start');
    assert.equal(threadStart?.params?.serviceTier, 'default');
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
    if (run) rmSync(run.traceRoot, { recursive: true, force: true });
  }
});

test('positive fake Host contract requires exact Skill path and complete managed flow', {
  skip: hostProbeSkip,
  timeout: 30_000,
}, () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), 'r3-natural-fake-success-'));
  const logPath = join(fakeRoot, 'fake-codex.jsonl');
  const fakeCodex = createFakeCodex(fakeRoot);
  let run;
  try {
    run = runTrace([
      '--app-server-live',
      '--plugin-root', projectRoot,
      '--codex', fakeCodex,
      '--codex-home', installedCodexHome,
      '--timeout-ms', '10_000',
    ], {
      FAKE_CODEX_MODE: 'success',
      FAKE_CODEX_LOG: logPath,
      FAKE_CODEX_SKILL_PATH: installedSkillPath,
    });
    assert.equal(run.result.status, 0, run.result.stdout);
    assert.equal(run.evidence.verification_status, 'passed');
    assert.equal(run.evidence.reason_code, 'NATURAL_HOST_TRACE_PASSED');
    assert.equal(run.evidence.observed.skill_selection_directly_observed, true);
    assert.equal(run.evidence.observed.managed_flow_observed, true);
    assert.deepEqual(run.evidence.observed.missing_required_tools, []);
    assert.deepEqual(run.evidence.observed.required_tools_seen, [
      'claude_setup',
      'claude_task_create',
      'claude_task_run',
      'claude_task_result',
      'claude_task_decide',
    ]);
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
    if (run) rmSync(run.traceRoot, { recursive: true, force: true });
  }
});

test('real app-server skills/list is fail-closed and records Host visibility when available', {
  skip: hostProbeSkip,
  timeout: 30_000,
}, () => {
  const traceRoot = mkdtempSync(join(tmpdir(), 'r3-natural-host-probe-test-'));
  try {
    const result = spawnSync(process.execPath, [
      script,
      '--probe-only',
      '--codex', installedCodex,
      '--codex-home', installedCodexHome,
      '--plugin-root', projectRoot,
      '--trace-root', traceRoot,
    ], { cwd: projectRoot, encoding: 'utf8', timeout: 25_000 });
    const evidence = JSON.parse(readFileSync(join(traceRoot, 'natural-trace-evidence.json'), 'utf8'));
    assert.equal(result.status, 2, result.stdout);
    assert.equal(evidence.observed.skill_selection_directly_observed, false);
    assert.equal(evidence.observed.managed_flow_observed, false);
    if (evidence.host_skill_inventory.available) {
      assert.equal(evidence.verification_status, 'manual_required');
      assert.equal(evidence.reason_code, 'SKILL_SELECTION_NOT_ATTEMPTED');
      assert.equal(evidence.host_skill_inventory.skill_visible, true);
      assert.deepEqual(evidence.host_skill_inventory.skills.map((skill) => skill.name), ['claude-delegator:develop-with-claude']);
    } else {
      // The live Codex app-server may be unavailable or unable to refresh its
      // remote catalog.  That is an external evidence gap, not a successful
      // Skill-selection claim; the harness must stay blocked/manual instead
      // of making the full suite depend on backend connectivity.
      assert.equal(evidence.verification_status, 'blocked');
      assert.notEqual(evidence.reason_code, 'SKILL_SELECTION_NOT_ATTEMPTED');
    }
  } finally {
    rmSync(traceRoot, { recursive: true, force: true });
  }
});
