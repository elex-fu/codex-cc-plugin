import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createErrorDetail,
  errorCodes,
  handlerActionForCode,
} from '../../mcp/errors.mjs';
import {
  failureEnvelope,
  validateErrorDetail,
  validateFailureEnvelope,
} from '../../mcp/schema/error-envelope.mjs';

test('every registry code creates one schema-valid detail with its unique action', () => {
  for (const code of errorCodes) {
    const detail = createErrorDetail(code, `stable message for ${code}`);
    assert.deepEqual(validateErrorDetail(detail), []);
    assert.equal(detail.recommended_handler_action, handlerActionForCode(code));
    assert.equal('error' in detail, false);
  }
});

test('error detail builder rejects unknown codes, action overrides and unknown fields', () => {
  assert.throws(() => createErrorDetail('NOT_REGISTERED', 'bad'), /unknown error code/i);
  assert.throws(
    () => createErrorDetail('TIMEOUT', 'bad', { recommended_handler_action: 'retry_fresh_request' }),
    /caller-controlled|unknown detail field|action/i,
  );
  assert.throws(() => createErrorDetail('TIMEOUT', 'bad', { raw_stderr: 'secret' }), /unknown detail field/i);
  assert.throws(() => createErrorDetail('TIMEOUT', 'bad', { computed_status: 1 }), /computed_status/i);
});

test('failure envelope keeps request identity at top level and validates strictly', () => {
  const envelope = failureEnvelope('CAPABILITY_UNAVAILABLE', 'setup is required', {
    request_id: 'request-1',
    reason_code: 'REPORT_MISSING',
    computed_status: 'failed',
  });
  assert.deepEqual(validateFailureEnvelope(envelope), []);
  assert.equal(envelope.request_id, 'request-1');
  assert.equal(envelope.error.request_id, undefined);
  assert.equal(envelope.error.error, undefined);
});

test('detail alone, nested error, unknown code and mismatched action are rejected', () => {
  const detail = createErrorDetail('TIMEOUT', 'timed out');
  assert.ok(validateFailureEnvelope(detail).length > 0);
  const nested = { status: 'failed', error: { ...detail, error: detail } };
  assert.ok(validateFailureEnvelope(nested).length > 0);
  const unknown = { status: 'failed', error: { ...detail, code: 'UNKNOWN' } };
  assert.ok(validateFailureEnvelope(unknown).length > 0);
  const mismatched = { status: 'failed', error: { ...detail, recommended_handler_action: 'retry_fresh_request' } };
  assert.ok(validateFailureEnvelope(mismatched).length > 0);
});
