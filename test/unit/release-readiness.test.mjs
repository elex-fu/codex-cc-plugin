import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateReleaseReadiness } from '../../mcp/release-readiness.mjs';

const AUTOMATED = Object.freeze({
  tests: 'passed', typecheck: 'passed', lint: 'passed', artifact: 'passed',
  audits: 'passed', plugin_descriptor: 'passed', codex_cli_lifecycle: 'passed',
});

test('all automated R1 gates without a real Host trace are conditional, never release-ready', () => {
  const result = evaluateReleaseReadiness({ automated: AUTOMATED, s3_status: 'provisional', host_trace_imported: false });
  assert.equal(result.runtime_ready, true);
  assert.equal(result.release_ready, false);
  assert.equal(result.classification, 'conditional');
  assert.deepEqual(result.blockers, ['REAL_HOST_NEW_TASK_TRACE_REQUIRED']);
});

test('any failed automated gate is a code blocker independent of Host evidence', () => {
  const result = evaluateReleaseReadiness({
    automated: { ...AUTOMATED, artifact: 'failed' },
    s3_status: 'qualified', host_trace_imported: true,
  });
  assert.equal(result.runtime_ready, false);
  assert.equal(result.release_ready, false);
  assert.equal(result.classification, 'failed');
  assert.deepEqual(result.blockers, ['AUTOMATED_GATE_FAILED:artifact']);
});

test('a matching imported trace and evaluator-qualified S3 close the R1 release gate', () => {
  const result = evaluateReleaseReadiness({ automated: AUTOMATED, s3_status: 'qualified', host_trace_imported: true });
  assert.equal(result.runtime_ready, true);
  assert.equal(result.release_ready, true);
  assert.equal(result.classification, 'ready');
  assert.deepEqual(result.blockers, []);
});

test('unknown/missing outcomes and caller-selected ready flags fail closed', () => {
  assert.throws(() => evaluateReleaseReadiness({ automated: AUTOMATED, s3_status: 'qualified', host_trace_imported: false, release_ready: true }), /unknown field/);
  assert.throws(() => evaluateReleaseReadiness({ automated: { tests: 'passed' }, s3_status: 'provisional', host_trace_imported: false }), /complete/);
  assert.throws(() => evaluateReleaseReadiness({ automated: { ...AUTOMATED, lint: 'skipped' }, s3_status: 'provisional', host_trace_imported: false }), /outcome/);
});
