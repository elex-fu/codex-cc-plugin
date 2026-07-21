import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildCapsule } from '../../mcp/capsule.mjs';
import { runOneShotConsult } from '../../mcp/runtime-adapter.mjs';
import { buildConsultResult, validateConsultResult } from '../../mcp/result-parser.mjs';
import { validateFailureEnvelope } from '../../mcp/schema/error-envelope.mjs';

const capsule = buildCapsule({ task: 'error matrix', sources: [] });

function processResult(overrides = {}) {
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    killed: false,
    outputLimitHit: undefined,
    error: null,
    ...overrides,
  };
}

function assertFailure(value, code) {
  assert.equal(value.status, 'failed');
  assert.equal(value.error.code, code);
  assert.deepEqual(validateFailureEnvelope(value), []);
  assert.equal(value.error.error, undefined);
  assert.equal('stdoutHint' in value, false);
  assert.equal('stderrHint' in value, false);
}

test('runtime failure matrix emits one strict envelope per stable class', async () => {
  assertFailure(await runOneShotConsult({ executable: '', capsule, outputSchema: {} }), 'CLAUDE_NOT_FOUND');

  assertFailure(await runOneShotConsult({
    executable: '/definitely/missing/codex-cc-claude',
    capsule,
    outputSchema: {},
  }), 'CLAUDE_NOT_FOUND');

  const enoent = Object.assign(new Error('spawn /private/secret/claude ENOENT'), { code: 'ENOENT' });
  assertFailure(await runOneShotConsult({ executable: '/missing/claude', capsule, outputSchema: {}, spawn: async () => { throw enoent; } }), 'CLAUDE_NOT_FOUND');

  const cancelled = Object.assign(new Error('cancelled'), { code: 'CANCELLED' });
  assertFailure(await runOneShotConsult({ executable: '/fake', capsule, outputSchema: {}, spawn: async () => processResult({ exitCode: -1, error: cancelled }) }), 'CANCELLED');
  assertFailure(await runOneShotConsult({ executable: '/fake', capsule, outputSchema: {}, spawn: async () => processResult({ exitCode: -1, timedOut: true }) }), 'TIMEOUT');
  assertFailure(await runOneShotConsult({ executable: '/fake', capsule, outputSchema: {}, spawn: async () => processResult({ exitCode: -1, outputLimitHit: 'stdout', stdoutTruncated: true }) }), 'OUTPUT_TOO_LARGE');
  assertFailure(await runOneShotConsult({ executable: '/fake', capsule, outputSchema: {}, spawn: async () => processResult({ exitCode: 1, stderr: 'Claude Code is not authenticated. token=must-not-return' }) }), 'CLAUDE_AUTH_REQUIRED');
  assertFailure(await runOneShotConsult({ executable: '/fake', capsule, outputSchema: {}, spawn: async () => processResult({ exitCode: 2, stderr: 'private failure detail' }) }), 'CLAUDE_PROCESS_FAILED');
  assertFailure(await runOneShotConsult({ executable: '/fake', capsule, outputSchema: {}, spawn: async () => processResult({ stdout: 'secret source text before bad JSON', stdoutBytes: 34 }) }), 'INVALID_CLAUDE_ENVELOPE');
});

test('cleanup and supervision errors preserve their stable class before parsing valid stdout', async () => {
  const validStdout = JSON.stringify({
    type: 'result',
    subtype: 'success',
    structured_output: {
      schema_version: 1,
      status: 'completed',
      summary: 'must not be accepted after cleanup failure',
      findings: [],
      uncertainties: [],
      recommended_actions: [],
    },
  });
  const cleanupError = Object.assign(new Error('private cleanup detail'), { code: 'PROCESS_CLEANUP_FAILED' });
  const unavailableError = Object.assign(new Error('private platform detail'), { code: 'PROCESS_SUPERVISION_UNAVAILABLE' });

  assertFailure(await runOneShotConsult({
    executable: '/fake',
    capsule,
    outputSchema: {},
    spawn: async () => processResult({ stdout: validStdout, stdoutBytes: validStdout.length, error: cleanupError }),
  }), 'PROCESS_CLEANUP_FAILED');
  assertFailure(await runOneShotConsult({
    executable: '/fake',
    capsule,
    outputSchema: {},
    spawn: async () => processResult({ error: unavailableError }),
  }), 'PROCESS_SUPERVISION_UNAVAILABLE');
});

test('invalid structured output builder returns the registry action and strict envelope', () => {
  const raw = { schema_version: 1, status: 'completed' };
  const validation = validateConsultResult(raw, []);
  const result = buildConsultResult({ requestId: 'request-2', validation, raw });
  assertFailure(result, 'INVALID_STRUCTURED_OUTPUT');
  assert.equal(result.error.recommended_handler_action, 'do_not_retry');
  assert.equal(result.request_id, 'request-2');
});
