import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runOneShotConsult,
  serializeClaudeJsonSchema,
} from '../../mcp/runtime-adapter.mjs';
import {
  validateConsultResult,
  buildConsultResult,
  computeResultHash,
  sealConsultResult,
} from '../../mcp/result-parser.mjs';
import { buildCapsule } from '../../mcp/capsule.mjs';

function completedOutput(overrides = {}) {
  const base = {
    schema_version: 1,
    status: 'completed',
    summary: 's',
    findings: [],
    uncertainties: [],
    recommended_actions: [],
  };
  const output = { ...base, ...overrides };
  return { ...output, result_hash: computeResultHash(output) };
}

function successEnvelope(structuredOutput) {
  return JSON.stringify({ type: 'result', subtype: 'success', structured_output: structuredOutput });
}

test('Claude CLI schema boundary removes unsupported Draft 2020-12 annotation only', () => {
  const serialized = serializeClaudeJsonSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'urn:test',
    type: 'object',
    required: ['status'],
  });
  assert.deepEqual(JSON.parse(serialized), {
    $id: 'urn:test',
    type: 'object',
    required: ['status'],
  });
});

test('runOneShotConsult returns success with parsed envelope', async () => {
  const capsule = buildCapsule({ task: 't', sources: [] });
  const schema = JSON.stringify({ type: 'object', properties: { status: { type: 'string' } }, required: ['status'] });
  const output = completedOutput();

  const fakeSpawn = async ({ input }) => ({
    exitCode: 0,
    stdout: successEnvelope(output),
    stderr: '',
    stdoutBytes: 200,
    stderrBytes: 0,
    timedOut: false,
    error: null,
  });

  const result = await runOneShotConsult({ executable: '/fake/claude', capsule, outputSchema: schema, spawn: fakeSpawn });
  assert.equal(result.status, 'success');
  assert.equal(result.value.status, 'completed');
});

test('runtime reuses the exact serialized capsule measured by its caller', async () => {
  const capsule = buildCapsule({ task: 't', sources: [] });
  const serializedCapsule = `${JSON.stringify(capsule)}\n`;
  let observedInput;
  const fakeSpawn = async ({ input }) => {
    observedInput = input;
    return {
      exitCode: 0,
      stdout: successEnvelope(completedOutput()),
      stderr: '',
      stdoutBytes: 100,
      stderrBytes: 0,
      timedOut: false,
      error: null,
    };
  };
  await runOneShotConsult({ executable: '/fake/claude', capsule, serializedCapsule, outputSchema: {}, spawn: fakeSpawn });
  assert.equal(observedInput, serializedCapsule);
});

test('runtime awaits isolated directory cleanup before returning', async () => {
  const capsule = buildCapsule({ task: 't', sources: [] });
  let cleanupFinished = false;
  let cleanupPath;
  const fakeSpawn = async () => ({
    exitCode: 0,
    stdout: successEnvelope(completedOutput()),
    stderr: '',
    stdoutBytes: 100,
    stderrBytes: 0,
    timedOut: false,
    error: null,
  });

  const result = await runOneShotConsult({
    executable: '/fake/claude',
    capsule,
    outputSchema: {},
    spawn: fakeSpawn,
    removeTempDir: async (path) => {
      cleanupPath = path;
      await new Promise((resolve) => setTimeout(resolve, 25));
      cleanupFinished = true;
    },
  });

  assert.equal(result.status, 'success');
  assert.match(cleanupPath, /codex-cc-consult-/);
  assert.equal(cleanupFinished, true);
});

test('runtime never returns business success when isolated directory cleanup fails', async () => {
  const capsule = buildCapsule({ task: 't', sources: [] });
  const fakeSpawn = async () => ({
    exitCode: 0,
    stdout: successEnvelope(completedOutput()),
    stderr: '',
    stdoutBytes: 100,
    stderrBytes: 0,
    timedOut: false,
    error: null,
  });

  const result = await runOneShotConsult({
    executable: '/fake/claude',
    capsule,
    outputSchema: {},
    spawn: fakeSpawn,
    removeTempDir: async () => { throw new Error('injected cleanup failure'); },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'PROCESS_CLEANUP_FAILED');
});

// R2-F2-02: the failure envelope must expose a SINGLE error level. These tests
// assert the FIXED single-level shape (`result.error.code`), not the previous
// double-nested defect (`result.error.error.code`).
test('runOneShotConsult returns TIMEOUT on timed out process', async () => {
  const capsule = buildCapsule({ task: 't', sources: [] });
  const fakeSpawn = async () => ({ exitCode: -1, stdout: '', stderr: '', timedOut: true, error: null, stdoutBytes: 0, stderrBytes: 0 });
  const result = await runOneShotConsult({ executable: '/fake/claude', capsule, outputSchema: '{}', spawn: fakeSpawn });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'TIMEOUT');
  assert.equal(result.error.error, undefined, 'error envelope must be single-level (R2-F2-02)');
});

test('runOneShotConsult returns INVALID_CLAUDE_ENVELOPE for non-JSON stdout', async () => {
  const capsule = buildCapsule({ task: 't', sources: [] });
  const fakeSpawn = async () => ({ exitCode: 0, stdout: 'not json', stderr: '', timedOut: false, error: null, stdoutBytes: 8, stderrBytes: 0 });
  const result = await runOneShotConsult({ executable: '/fake/claude', capsule, outputSchema: '{}', spawn: fakeSpawn });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'INVALID_CLAUDE_ENVELOPE');
  assert.equal(result.error.error, undefined, 'error envelope must be single-level (R2-F2-02)');
});

test('validateConsultResult accepts valid result with evidence', () => {
  const sources = [{ id: 'supervisor', kind: 'file', line_start: 1, line_end: 100 }];
  const value = completedOutput({
    findings: [
      {
        severity: 'high',
        confidence: 'high',
        title: 'Race',
        evidence: [{ source_id: 'supervisor', line_start: 10, line_end: 20 }],
      },
    ],
  });
  const validation = validateConsultResult(value, sources);
  assert.equal(validation.valid, true);
  assert.equal(validation.errors.length, 0);
});

test('validateConsultResult rejects unknown source_id', () => {
  const sources = [{ id: 'supervisor', kind: 'file', line_start: 1, line_end: 100 }];
  const value = completedOutput({
    findings: [{ severity: 'high', title: 'Race', evidence: [{ source_id: 'missing', line_start: 1, line_end: 2 }] }],
  });
  const validation = validateConsultResult(value, sources);
  assert.equal(validation.valid, false);
  assert.match(validation.errors[0], /unknown source_id/);
});

test('validateConsultResult rejects line range outside source', () => {
  const sources = [{ id: 'supervisor', kind: 'file', line_start: 1, line_end: 10 }];
  const value = completedOutput({
    findings: [{ severity: 'high', title: 'Race', evidence: [{ source_id: 'supervisor', line_start: 1, line_end: 20 }] }],
  });
  const validation = validateConsultResult(value, sources);
  assert.equal(validation.valid, false);
  assert.match(validation.errors[0], /outside source/);
});

test('validateConsultResult rejects additional properties', () => {
  const base = completedOutput();
  const value = { ...base, extra_field: 'x' };
  const validation = validateConsultResult(value, []);
  assert.equal(validation.valid, false);
  assert.match(validation.errors[0], /additionalProperties|not allowed/);
});

test('buildConsultResult returns normalized completed envelope', () => {
  const raw = completedOutput({ uncertainties: ['u'], recommended_actions: ['a'] });
  const validation = validateConsultResult(raw, []);
  const result = buildConsultResult({ requestId: 'req-1', validation, raw: { ...raw }, usage: { duration_ms: 100 } });
  assert.equal(result.status, 'completed');
  assert.equal(result.request_id, 'req-1');
  assert.equal(result.result.summary, 's');
  assert.equal(result.session.policy, 'ephemeral');
});

test('buildConsultResult publishes measured source and capsule budgets', () => {
  const raw = completedOutput();
  const validation = validateConsultResult(raw, []);
  const sourcePolicy = {
    version: 'source-policy-v2',
    protection: 'best_effort_trusted-v1',
    source_count: 2,
    total_selected_bytes: 12,
    total_selected_lines: 3,
    capsule_bytes: 400,
  };
  const result = buildConsultResult({ requestId: 'req-budget', validation, raw: { ...raw }, sourcePolicy });
  assert.deepEqual(result.source_policy, {
    version: 'source-policy-v2',
    protection: 'best_effort_trusted-v1',
  });
  assert.equal(result.limits.source_count, 2);
  assert.equal(result.limits.total_selected_bytes, 12);
  assert.equal(result.limits.total_selected_lines, 3);
  assert.equal(result.limits.capsule_bytes, 400);
});

test('buildConsultResult returns failed envelope for invalid validation', () => {
  const validation = { valid: false, errors: ['missing summary'], findings: [] };
  const result = buildConsultResult({ requestId: 'req-2', validation, raw: {} });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'INVALID_STRUCTURED_OUTPUT');
});

test('buildConsultResult rejects mismatched result_hash', () => {
  const raw = { ...completedOutput(), result_hash: `sha256:${'0'.repeat(64)}` };
  const validation = validateConsultResult(raw, []);
  const result = buildConsultResult({ requestId: 'req-hash', validation, raw: { ...raw } });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'INVALID_STRUCTURED_OUTPUT');
});

test('bridge sealing replaces rather than trusts the model-supplied result hash', () => {
  const modelOutput = {
    ...completedOutput(),
    result_hash: `sha256:${'0'.repeat(64)}`,
  };
  const sealed = sealConsultResult(modelOutput);
  assert.notEqual(sealed.result_hash, modelOutput.result_hash);
  assert.equal(sealed.result_hash, computeResultHash(sealed));
  assert.equal(validateConsultResult(sealed, []).valid, true);
});
