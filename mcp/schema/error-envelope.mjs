/**
 * Runtime error-envelope SSOT (F0.2, P1-02, R2-F2-02).
 *
 * A failure payload is a single object with exactly ONE `error` level:
 *
 *   { status: "failed", error: { code, message, ... }, request_id? }
 *
 * The previous code sometimes produced `error.error.code` (a nested double
 * envelope), which R2-F2-02 rejects and which makes host-side parsing unstable.
 * We model the envelope explicitly and validate it on the way out so a doubly
 * nested error can never reach a caller.
 *
 * `failureEnvelope` is the canonical envelope builder used by the server and
 * adapter. `errors.mjs` owns the code catalog / recommended actions.
 */

import {
  createErrorDetail,
  errorCodes,
  handlerActionForCode,
  isRetryableErrorCode,
  recommendedActions,
} from '../errors.mjs';
import { compileSchema } from './json-schema.mjs';

/** The fixed schema version for outgoing failure envelopes. */
export const FAILURE_ENVELOPE_VERSION = /** @type {1} */ (1);

/**
 * Build a single-level failure envelope. The returned object's `error` field
 * is the ONLY error level — never nested.
 * @param {string} code
 * @param {string} message
 * @param {{request_id?: string} & Record<string,unknown>} [extra]
 * @returns {{status:'failed', error: Record<string,unknown>, request_id?: string}}
 */
export function failureEnvelope(code, message, extra = {}) {
  const { request_id: requestId, ...detailFields } = extra;
  const error = createErrorDetail(code, message, detailFields);
  /** @type {{status:'failed', error: Record<string,unknown>, request_id?: string}} */
  const envelope = { status: 'failed', error };
  if (requestId !== undefined) envelope.request_id = /** @type {string} */ (requestId);
  assertValidFailureEnvelope(envelope);
  return envelope;
}

export const ERROR_DETAIL_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:codex-cc:schema:error-detail:v1',
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string', enum: errorCodes },
    message: { type: 'string', minLength: 1, maxLength: 4096 },
    retryable: { type: 'boolean' },
    recommended_handler_action: { type: 'string', enum: recommendedActions },
    reason_code: { type: 'string', minLength: 1, maxLength: 128 },
    computed_status: { type: 'string', minLength: 1, maxLength: 64 },
    report_hash: { type: 'string', minLength: 71, maxLength: 71 },
    claude_started: { type: 'boolean' },
    partial_result_available: { type: 'boolean' },
  },
  required: ['code', 'message', 'retryable', 'recommended_handler_action'],
});

export const FAILURE_ENVELOPE_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:codex-cc:schema:failure-envelope:v1',
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['failed'] },
    request_id: { type: 'string', minLength: 1, maxLength: 256 },
    error: ERROR_DETAIL_SCHEMA,
  },
  required: ['status', 'error'],
});

const validateDetailSchema = compileSchema(ERROR_DETAIL_SCHEMA);
const validateEnvelopeSchema = compileSchema(FAILURE_ENVELOPE_SCHEMA);

/** @param {unknown} value @returns {string[]} */
export function validateErrorDetail(value) {
  const result = validateDetailSchema(value);
  const errors = result.errors.map((error) => `${error.instance_path}: ${error.message} (${error.keyword})`);
  if (result.valid) {
    const detail = /** @type {Record<string,unknown>} */ (value);
    if (detail.recommended_handler_action !== handlerActionForCode(/** @type {string} */ (detail.code))) {
      errors.push('error action does not match registry');
    }
    if (detail.retryable !== isRetryableErrorCode(detail.code)) errors.push('error retryable flag does not match registry');
  }
  return errors;
}

/**
 * Assert that a value is a valid single-level failure envelope. Throws a
 * descriptive Error if the shape is wrong (so a bad envelope surfaces loudly
 * in dev/test instead of silently reaching a host).
 *
 * @param {unknown} value
 * @returns {value is object}
 */
export function assertValidFailureEnvelope(value) {
  const errs = validateFailureEnvelope(value);
  if (errs.length > 0) {
    throw new Error(`invalid failure envelope: ${errs.join('; ')}`);
  }
  return true;
}

/**
 * Return a list of structural problems with a candidate failure envelope.
 * Non-fatal: returns [] for a valid envelope.
 * @param {unknown} value
 * @returns {string[]} empty when valid
 */
export function validateFailureEnvelope(value) {
  const result = validateEnvelopeSchema(value);
  const errors = result.errors.map((error) => `${error.instance_path}: ${error.message} (${error.keyword})`);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    errors.push(...validateErrorDetail((/** @type {Record<string,unknown>} */ (value)).error));
  }
  return [...new Set(errors)];
}
