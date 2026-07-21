import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  errorCodes,
  recommendedActions,
  handlerActionForCode,
  isValidErrorCode,
} from '../../mcp/errors.mjs';

test('every error code maps to exactly one known handler action', () => {
  for (const code of errorCodes) {
    assert.ok(
      recommendedActions.includes(handlerActionForCode(code)),
      `error code ${code} maps to unknown action`,
    );
  }
});

test('unknown error code has a safe default action', () => {
  assert.equal(handlerActionForCode('__UNKNOWN__'), 'do_not_retry');
});

test('isValidErrorCode distinguishes known codes', () => {
  assert.equal(isValidErrorCode('CLAUDE_AUTH_REQUIRED'), true);
  assert.equal(isValidErrorCode('CAPABILITY_UNAVAILABLE'), true);
  assert.equal(handlerActionForCode('CAPABILITY_UNAVAILABLE'), 'rerun_setup');
  assert.equal(isValidErrorCode('NOT_A_REAL_CODE'), false);
});

test('recommended actions enum is non-empty and unique', () => {
  assert.ok(recommendedActions.length > 0);
  assert.equal(new Set(recommendedActions).size, recommendedActions.length);
});
