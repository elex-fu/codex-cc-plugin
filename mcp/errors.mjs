/**
 * Stable error model for the Claude Delegator Bridge.
 *
 * Design reference: deep-design section 17 — every error code maps to exactly
 * one `recommended_handler_action`. Tests must reject unknown codes and
 * inconsistent code/action pairs.
 */

export const recommendedActions = Object.freeze([
  'prompt_user_auth',
  'rerun_setup',
  'fix_input',
  'start_fresh_session',
  'inspect_latest_state',
  'request_policy_change',
  'retry_fresh_request',
  'do_not_retry',
]);

export const errorCodes = Object.freeze([
  // installation / capability
  'CLAUDE_NOT_FOUND',
  'CLAUDE_EXECUTABLE_CHANGED',
  'UNSUPPORTED_CLI_VERSION',
  'CAPABILITY_PROBE_FAILED',
  'CAPABILITY_UNAVAILABLE',
  // auth / config
  'CLAUDE_AUTH_REQUIRED',
  'INVALID_BRIDGE_CONFIG',
  'MODEL_NOT_ALLOWED',
  // input / path
  'INVALID_INPUT',
  'WORKSPACE_NOT_ALLOWED',
  'PATH_ESCAPE_DETECTED',
  'SOURCE_DENIED',
  'SOURCE_CHANGED_DURING_READ',
  'UNSUPPORTED_SOURCE_ENCODING',
  'CONTEXT_TOO_LARGE',
  // session
  'SESSION_NOT_FOUND',
  'SESSION_EXPIRED',
  'SESSION_BUSY',
  'SESSION_SCOPE_MISMATCH',
  'SESSION_VERSION_MISMATCH',
  // task / checkpoint
  'TASK_NOT_FOUND',
  'TASK_BUSY',
  'TASK_FINALIZED',
  'TASK_STATE_CORRUPTED',
  'IDEMPOTENCY_CONFLICT',
  'RUN_INTERRUPTED',
  'STALE_ACTION',
  'STALE_CHECKPOINT',
  'TARGET_DIVERGED',
  'ACTION_LIMIT_EXCEEDED',
  // patch / scope
  'PATCH_INVALID',
  'PATCH_SCOPE_VIOLATION',
  'PATCH_TOO_LARGE',
  'UNSUPPORTED_PATCH_TYPE',
  'SOURCE_MUTATED_BY_TEST',
  // test
  'COMMAND_NOT_ALLOWED',
  'TEST_TIMEOUT',
  'TEST_RESULT_UNKNOWN',
  'DEPENDENCY_ENVIRONMENT_UNAVAILABLE',
  'EXECUTION_TRUST_REQUIRED',
  // artifact
  'ARTIFACT_NOT_FOUND',
  'ARTIFACT_HASH_MISMATCH',
  'ARTIFACT_EXPIRED',
  // runtime
  'QUEUE_FULL',
  'QUEUE_TIMEOUT',
  'TIMEOUT',
  'BUDGET_EXCEEDED',
  'OUTPUT_TOO_LARGE',
  'CANCELLED',
  'CLAUDE_PROCESS_FAILED',
  'PROCESS_SUPERVISION_UNAVAILABLE',
  'PROCESS_CLEANUP_FAILED',
  'SOURCE_PROTECTION_UNAVAILABLE',
  'SOURCE_HANDLE_CLEANUP_FAILED',
  // output
  'INVALID_CLAUDE_ENVELOPE',
  'UNSUPPORTED_OUTPUT_FORMAT',
  'INVALID_STRUCTURED_OUTPUT',
  'INVALID_EVIDENCE',
  // internal
  'INTERNAL_ERROR',
  'SHUTTING_DOWN',
]);

const ACTION_BY_CODE = new Map([
  // installation / capability
  ['CLAUDE_NOT_FOUND', 'rerun_setup'],
  ['CLAUDE_EXECUTABLE_CHANGED', 'rerun_setup'],
  ['UNSUPPORTED_CLI_VERSION', 'rerun_setup'],
  ['CAPABILITY_PROBE_FAILED', 'rerun_setup'],
  ['CAPABILITY_UNAVAILABLE', 'rerun_setup'],
  // auth / config
  ['CLAUDE_AUTH_REQUIRED', 'prompt_user_auth'],
  ['INVALID_BRIDGE_CONFIG', 'request_policy_change'],
  ['MODEL_NOT_ALLOWED', 'request_policy_change'],
  // input / path
  ['INVALID_INPUT', 'fix_input'],
  ['WORKSPACE_NOT_ALLOWED', 'request_policy_change'],
  ['PATH_ESCAPE_DETECTED', 'do_not_retry'],
  ['SOURCE_DENIED', 'fix_input'],
  ['SOURCE_CHANGED_DURING_READ', 'fix_input'],
  ['UNSUPPORTED_SOURCE_ENCODING', 'fix_input'],
  ['CONTEXT_TOO_LARGE', 'fix_input'],
  // session
  ['SESSION_NOT_FOUND', 'start_fresh_session'],
  ['SESSION_EXPIRED', 'start_fresh_session'],
  ['SESSION_BUSY', 'do_not_retry'],
  ['SESSION_SCOPE_MISMATCH', 'start_fresh_session'],
  ['SESSION_VERSION_MISMATCH', 'start_fresh_session'],
  // task / checkpoint
  ['TASK_NOT_FOUND', 'inspect_latest_state'],
  ['TASK_BUSY', 'do_not_retry'],
  ['TASK_FINALIZED', 'inspect_latest_state'],
  ['TASK_STATE_CORRUPTED', 'inspect_latest_state'],
  ['IDEMPOTENCY_CONFLICT', 'fix_input'],
  ['RUN_INTERRUPTED', 'inspect_latest_state'],
  ['STALE_ACTION', 'inspect_latest_state'],
  ['STALE_CHECKPOINT', 'inspect_latest_state'],
  ['TARGET_DIVERGED', 'inspect_latest_state'],
  ['ACTION_LIMIT_EXCEEDED', 'do_not_retry'],
  // patch / scope
  ['PATCH_INVALID', 'do_not_retry'],
  ['PATCH_SCOPE_VIOLATION', 'do_not_retry'],
  ['PATCH_TOO_LARGE', 'fix_input'],
  ['UNSUPPORTED_PATCH_TYPE', 'do_not_retry'],
  ['SOURCE_MUTATED_BY_TEST', 'inspect_latest_state'],
  // test
  ['COMMAND_NOT_ALLOWED', 'request_policy_change'],
  ['TEST_TIMEOUT', 'do_not_retry'],
  ['TEST_RESULT_UNKNOWN', 'inspect_latest_state'],
  ['DEPENDENCY_ENVIRONMENT_UNAVAILABLE', 'request_policy_change'],
  ['EXECUTION_TRUST_REQUIRED', 'request_policy_change'],
  // artifact
  ['ARTIFACT_NOT_FOUND', 'inspect_latest_state'],
  ['ARTIFACT_HASH_MISMATCH', 'do_not_retry'],
  ['ARTIFACT_EXPIRED', 'inspect_latest_state'],
  // runtime
  ['QUEUE_FULL', 'retry_fresh_request'],
  ['QUEUE_TIMEOUT', 'retry_fresh_request'],
  ['TIMEOUT', 'do_not_retry'],
  ['BUDGET_EXCEEDED', 'do_not_retry'],
  ['OUTPUT_TOO_LARGE', 'do_not_retry'],
  ['CANCELLED', 'do_not_retry'],
  ['CLAUDE_PROCESS_FAILED', 'inspect_latest_state'],
  ['PROCESS_SUPERVISION_UNAVAILABLE', 'request_policy_change'],
  ['PROCESS_CLEANUP_FAILED', 'do_not_retry'],
  ['SOURCE_PROTECTION_UNAVAILABLE', 'request_policy_change'],
  ['SOURCE_HANDLE_CLEANUP_FAILED', 'do_not_retry'],
  // output
  ['INVALID_CLAUDE_ENVELOPE', 'do_not_retry'],
  ['UNSUPPORTED_OUTPUT_FORMAT', 'do_not_retry'],
  ['INVALID_STRUCTURED_OUTPUT', 'do_not_retry'],
  ['INVALID_EVIDENCE', 'do_not_retry'],
  // internal
  ['INTERNAL_ERROR', 'do_not_retry'],
  ['SHUTTING_DOWN', 'do_not_retry'],
]);

const KNOWN_CODES = new Set(errorCodes);
const RETRYABLE_CODES = new Set(['QUEUE_FULL', 'QUEUE_TIMEOUT']);
const ALLOWED_DETAIL_FIELDS = new Set([
  'reason_code',
  'computed_status',
  'report_hash',
  'claude_started',
  'partial_result_available',
]);

/** @param {unknown} value @returns {value is string} */
export function isValidErrorCode(value) {
  return typeof value === 'string' && KNOWN_CODES.has(value);
}

/** @param {unknown} value @returns {boolean} */
export function isRetryableErrorCode(value) {
  return typeof value === 'string' && RETRYABLE_CODES.has(value);
}

/**
 * Map an error code to its unique recommended handler action.
 * Unknown codes fail closed to `do_not_retry`, never silently pass.
 * @param {string} code
 * @returns {string}
 */
export function handlerActionForCode(code) {
  if (!KNOWN_CODES.has(code)) return 'do_not_retry';
  const found = ACTION_BY_CODE.get(code);
  return found ?? 'do_not_retry';
}

/**
 * Construct an ErrorDetail, never a complete failure envelope. Code/action and
 * retryability are registry-owned; callers may only add explicitly typed,
 * non-sensitive classification fields.
 * @param {string} code
 * @param {string} message
 * @param {Record<string,unknown>} [extra]
 */
export function createErrorDetail(code, message, extra = {}) {
  if (!KNOWN_CODES.has(code)) throw new Error(`unknown error code: ${code}`);
  if (typeof message !== 'string' || message.length === 0 || message.length > 4096) {
    throw new Error('error message must be a non-empty string within 4096 characters');
  }
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new Error('error detail fields must be an object');
  for (const key of Object.keys(extra)) {
    if (!ALLOWED_DETAIL_FIELDS.has(key)) throw new Error(`unknown detail field or caller-controlled action: ${key}`);
    const value = extra[key];
    if (['reason_code', 'computed_status'].includes(key) && (typeof value !== 'string' || value.length === 0)) {
      throw new Error(`${key} must be a non-empty string`);
    }
    if (key === 'report_hash' && (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value))) {
      throw new Error('report_hash must be a sha256 digest');
    }
    if (['claude_started', 'partial_result_available'].includes(key) && typeof value !== 'boolean') {
      throw new Error(`${key} must be boolean`);
    }
  }
  return {
    code,
    message,
    retryable: RETRYABLE_CODES.has(code),
    recommended_handler_action: handlerActionForCode(code),
    ...extra,
  };
}
