import { test } from 'node:test';
import assert from 'node:assert/strict';

import { failureEnvelope } from '../../mcp/schema/error-envelope.mjs';
import {
  TOOL_RESULT_OUTPUT_SCHEMA,
  TOOL_RESULT_SCHEMA_VERSION,
  projectToolResult,
  verifyProjectedToolResult,
} from '../../mcp/tool-result-projection.mjs';

test('projection creates one canonical text fallback and identical structured content', () => {
  const business = {
    status: 'completed',
    request_id: 'request-1',
    result: { summary: 'ok', nested: { z: 1, a: 2 } },
  };
  const toolResult = projectToolResult(business, { isError: false });
  assert.equal(toolResult.isError, false);
  assert.equal(toolResult.content.length, 1);
  assert.equal(toolResult.content[0].type, 'text');
  assert.deepEqual(JSON.parse(toolResult.content[0].text), toolResult.structuredContent);
  assert.equal(toolResult.structuredContent.tool_result_schema_version, TOOL_RESULT_SCHEMA_VERSION);
  assert.match(toolResult.structuredContent.result_hash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(verifyProjectedToolResult(toolResult), { valid: true, errors: [] });
});

test('nested structured or text mutation invalidates projected result verification', () => {
  const projected = projectToolResult({
    status: 'completed',
    request_id: 'request-2',
    result: { findings: [{ title: 'original' }] },
  });
  const structuredMutation = structuredClone(projected);
  structuredMutation.structuredContent.result.findings[0].title = 'changed';
  assert.equal(verifyProjectedToolResult(structuredMutation).valid, false);

  const textMutation = structuredClone(projected);
  const parsed = JSON.parse(textMutation.content[0].text);
  parsed.result.findings[0].title = 'changed';
  textMutation.content[0].text = JSON.stringify(parsed);
  assert.equal(verifyProjectedToolResult(textMutation).valid, false);
});

test('failure envelopes use the same projection and retain tool error semantics', () => {
  const failure = failureEnvelope('QUEUE_TIMEOUT', 'request expired in queue', {
    request_id: 'request-3',
    claude_started: false,
  });
  const projected = projectToolResult(failure, { isError: true });
  assert.equal(projected.isError, true);
  assert.equal(projected.structuredContent.error.code, 'QUEUE_TIMEOUT');
  assert.equal(verifyProjectedToolResult(projected).valid, true);
});

test('projection rejects caller-controlled transport fields and non-JSON values', () => {
  assert.throws(
    () => projectToolResult({ status: 'completed', result_hash: `sha256:${'a'.repeat(64)}` }),
    /reserved|result_hash/,
  );
  assert.throws(
    () => projectToolResult({ status: 'completed', tool_result_schema_version: 1 }),
    /reserved|schema_version/,
  );
  assert.throws(() => projectToolResult({ status: 'completed', value: undefined }), /canonical|undefined/);
});

test('advertised common output schema requires version and result hash', () => {
  assert.equal(TOOL_RESULT_OUTPUT_SCHEMA.type, 'object');
  assert.equal(TOOL_RESULT_OUTPUT_SCHEMA.additionalProperties, true);
  assert.deepEqual(TOOL_RESULT_OUTPUT_SCHEMA.required, ['tool_result_schema_version', 'result_hash']);
  assert.deepEqual(TOOL_RESULT_OUTPUT_SCHEMA.properties.tool_result_schema_version.enum, [1]);
  assert.equal(TOOL_RESULT_OUTPUT_SCHEMA.properties.result_hash.minLength, 71);
  assert.equal(TOOL_RESULT_OUTPUT_SCHEMA.properties.result_hash.maxLength, 71);
});
