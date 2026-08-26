import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FULL_ACCESS_EXECUTION_MODE,
  FULL_ACCESS_INPUT_SCHEMA,
  parseFullAccessEnvelope,
  runFullAccessExecution,
  validateFullAccessInput,
} from '../../mcp/full-access-runtime.mjs';

function successEnvelope(overrides = {}) {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'implemented and tested',
    session_id: '11111111-1111-4111-8111-111111111111',
    duration_ms: 1200,
    total_cost_usd: 0.02,
    num_turns: 3,
    usage: { input_tokens: 100, output_tokens: 50 },
    permission_denials: [],
    ...overrides,
  });
}

test('full-access input defaults to full_access when execution_mode is omitted', () => {
  assert.deepEqual(validateFullAccessInput({
    task: 'implement it',
    workspace_root: '/workspace',
  }), []);

  assert.deepEqual(validateFullAccessInput({
    task: 'implement it',
    workspace_root: '/workspace',
    execution_mode: FULL_ACCESS_EXECUTION_MODE,
  }), []);

  assert.equal(FULL_ACCESS_INPUT_SCHEMA.properties.execution_mode.default, FULL_ACCESS_EXECUTION_MODE);
  assert.deepEqual(FULL_ACCESS_INPUT_SCHEMA.required, ['task', 'workspace_root']);

  assert.deepEqual(validateFullAccessInput({
    task: 'implement it',
    workspace_root: '/workspace',
    execution_mode: 'managed',
  }), ['execution_mode must be full_access']);
});

test('full-access input rejects unknown properties and invalid effort', () => {
  const problems = validateFullAccessInput({
    task: 'implement it',
    workspace_root: '/workspace',
    execution_mode: FULL_ACCESS_EXECUTION_MODE,
    effort: 'unlimited',
    permission_mode: 'bypassPermissions',
  });
  assert.ok(problems.includes('unknown property: permission_mode'));
  assert.ok(problems.includes('effort must be one of low, medium, high, xhigh, max'));
});

test('full-access execution uses direct workspace, inherited env, default tools, and bypassed permissions', async () => {
  let observed;
  const result = await runFullAccessExecution({
    executable: '/fake/claude',
    task: 'change the code and run tests',
    workspaceRoot: '/trusted/workspace',
    model: 'opus',
    effort: 'max',
    timeoutMs: 123_456,
    spawn: async (options) => {
      observed = options;
      return {
        exitCode: 0,
        stdout: successEnvelope(),
        stderr: '',
        stdoutBytes: 512,
        stderrBytes: 0,
        timedOut: false,
        error: null,
      };
    },
  });

  assert.equal(result.status, 'success');
  assert.equal(result.response, 'implemented and tested');
  assert.equal(result.permission_denials, 0);
  assert.deepEqual(result.usage, {
    duration_ms: 1200,
    cost_usd: 0.02,
    input_tokens: 100,
    output_tokens: 50,
    turns: 3,
  });
  assert.equal(observed.cwd, '/trusted/workspace');
  assert.equal(observed.input, 'change the code and run tests');
  assert.equal(observed.environmentMode, 'inherit');
  assert.equal(observed.timeoutMs, 123_456);
  assert.deepEqual(observed.args, [
    '-p',
    '--setting-sources', 'user,project,local',
    '--tools', 'default',
    '--permission-mode', 'bypassPermissions',
    '--dangerously-skip-permissions',
    '--output-format', 'json',
    '--model', 'opus',
    '--effort', 'max',
  ]);
  for (const forbidden of [
    '--safe-mode',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--max-budget-usd',
    '--disallowed-tools',
  ]) {
    assert.equal(observed.args.includes(forbidden), false, `${forbidden} must not restrict full access`);
  }
});

test('full-access parser preserves the plain-text Claude result', () => {
  const parsed = parseFullAccessEnvelope(successEnvelope({ result: 'plain text\nwith details' }));
  assert.equal(parsed?.result, 'plain text\nwith details');
  assert.equal(parseFullAccessEnvelope('{"type":"result","subtype":"error"}'), null);
  assert.equal(parseFullAccessEnvelope('not-json'), null);
});

test('full-access execution maps auth and output failures to stable errors', async () => {
  const auth = await runFullAccessExecution({
    executable: '/fake/claude',
    task: 'work',
    workspaceRoot: '/workspace',
    timeoutMs: 1000,
    spawn: async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Authentication required; please login',
      stdoutBytes: 0,
      stderrBytes: 37,
      timedOut: false,
      error: null,
    }),
  });
  assert.equal(auth.status, 'failed');
  assert.equal(auth.error.code, 'CLAUDE_AUTH_REQUIRED');

  const overflow = await runFullAccessExecution({
    executable: '/fake/claude',
    task: 'work',
    workspaceRoot: '/workspace',
    timeoutMs: 1000,
    spawn: async () => ({
      exitCode: null,
      stdout: '',
      stderr: '',
      stdoutBytes: 8_388_608,
      stderrBytes: 0,
      stdoutTruncated: true,
      outputLimitHit: 'stdout',
      timedOut: false,
      error: null,
    }),
  });
  assert.equal(overflow.status, 'failed');
  assert.equal(overflow.error.code, 'OUTPUT_TOO_LARGE');
});
