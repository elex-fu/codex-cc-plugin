import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateRuntimeRelease,
  RELEASE_MODES,
} from '../../scripts/lib/release-policy.mjs';

test('full release cannot pass when Claude or Codex is missing', () => {
  assert.deepEqual(evaluateRuntimeRelease({
    mode: RELEASE_MODES.FULL,
    binariesAvailable: false,
  }), {
    release_status: 'environment_blocked',
    probe_step_status: 'skipped',
    exit_code: 2,
  });
});

test('full release passes only with a qualified real runtime probe', () => {
  assert.equal(evaluateRuntimeRelease({
    mode: RELEASE_MODES.FULL,
    binariesAvailable: true,
    probeStatus: 'qualified',
  }).exit_code, 0);
  assert.equal(evaluateRuntimeRelease({
    mode: RELEASE_MODES.FULL,
    binariesAvailable: true,
    probeStatus: 'provisional',
  }).exit_code, 1);
  assert.equal(evaluateRuntimeRelease({
    mode: RELEASE_MODES.FULL,
    binariesAvailable: true,
    probeStatus: 'blocked',
  }).exit_code, 1);
});

test('artifact-only mode is explicit and never claims runtime qualification', () => {
  assert.deepEqual(evaluateRuntimeRelease({
    mode: RELEASE_MODES.ARTIFACT_ONLY,
    binariesAvailable: false,
  }), {
    release_status: 'artifact_only',
    probe_step_status: 'not_required',
    exit_code: 0,
  });
});
