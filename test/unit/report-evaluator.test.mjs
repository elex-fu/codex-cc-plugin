import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateQualification } from '../../mcp/report-evaluator.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const START = '2026-07-18T00:00:00.000Z';
const FINISH = '2026-07-18T00:00:01.000Z';

function manifest(overrides = {}) {
  return {
    schema_version: 1,
    stage_id: 'S0',
    stage_version: 1,
    required_checks: [
      { id: 'V-S0-01', evidence_required: true, fixture_required: true, evidence_keys: ['digest'] },
      { id: 'V-S0-02', evidence_required: true, fixture_required: true, evidence_keys: ['result'] },
    ],
    optional_checks: [
      { id: 'V-S0-99', evidence_required: false, fixture_required: false, evidence_keys: [] },
    ],
    dependencies: [],
    required_bindings: ['source_tree_hash'],
    optional_bindings: [],
    policy: {
      max_age_ms: 86_400_000,
      clock_skew_ms: 300_000,
      allowed_os: [process.platform],
      allowed_arch: [process.arch],
      allowed_hosts: ['local'],
      allowed_runtime_profiles: ['stateless-r1'],
    },
    ...overrides,
  };
}

function passed(id, evidence) {
  return {
    id,
    status: 'passed',
    started_at: START,
    finished_at: FINISH,
    duration_ms: 1000,
    runner: { id: 'unit-runner', version: '1', entrypoint_hash: HASH_A },
    fixture_hash: HASH_B,
    evidence,
    evidence_hash: HASH_A,
  };
}

function evaluate(overrides = {}) {
  return evaluateQualification({
    manifest: manifest(),
    checks: [passed('V-S0-01', { digest: HASH_A }), passed('V-S0-02', { result: 'ok' })],
    environment: {
      os: process.platform,
      arch: process.arch,
      host_id: 'local',
      runtime_profile: 'stateless-r1',
    },
    bindings: { source_tree_hash: HASH_A },
    dependencies: [],
    at: START,
    ...overrides,
  });
}

test('evaluator computes qualified only from the complete fixed contract', () => {
  const result = evaluate();
  assert.equal(result.valid, true);
  assert.equal(result.status, 'qualified');
  assert.deepEqual(result.reasons, []);
});

test('arbitrary or missing required checks cannot manufacture qualification', () => {
  const arbitrary = evaluate({ checks: [passed('ARBITRARY', { digest: HASH_A })] });
  assert.equal(arbitrary.status, 'failed');
  assert.equal(arbitrary.valid, false);
  assert.match(arbitrary.reasons.join('\n'), /unknown/i);

  const missing = evaluate({ checks: [passed('V-S0-01', { digest: HASH_A })] });
  assert.equal(missing.status, 'provisional');
  assert.match(missing.reasons.join('\n'), /missing.*V-S0-02/i);
});

test('required failed, skipped and evidence-free checks have distinct fail-closed states', () => {
  const failed = evaluate({
    checks: [passed('V-S0-01', { digest: HASH_A }), { ...passed('V-S0-02', { result: 'bad' }), status: 'failed', reason: 'fixture failed' }],
  });
  assert.equal(failed.status, 'failed');

  const skipped = evaluate({
    checks: [passed('V-S0-01', { digest: HASH_A }), { ...passed('V-S0-02', { result: 'ok' }), status: 'skipped', reason: 'not executed' }],
  });
  assert.equal(skipped.status, 'provisional');

  const noEvidence = evaluate({
    checks: [passed('V-S0-01', { digest: HASH_A }), { ...passed('V-S0-02', { result: 'ok' }), evidence: {}, evidence_hash: undefined }],
  });
  assert.equal(noEvidence.status, 'provisional');
  assert.match(noEvidence.reasons.join('\n'), /evidence/i);
});

test('binding, environment and dependency status are part of evaluation', () => {
  const missingBinding = evaluate({ bindings: {} });
  assert.equal(missingBinding.status, 'provisional');

  const unsupportedHost = evaluate({
    environment: { os: process.platform, arch: process.arch, host_id: 'other', runtime_profile: 'stateless-r1' },
  });
  assert.equal(unsupportedHost.status, 'provisional');

  const dependentManifest = manifest({ dependencies: [{ stage_id: 'S9', required_status: 'qualified' }] });
  const staleDependency = evaluate({
    manifest: dependentManifest,
    dependencies: [{ stage_id: 'S9', valid: true, computed_status: 'stale' }],
  });
  assert.equal(staleDependency.status, 'stale');
});

test('an optional failed check does not qualify that optional feature or block core stage', () => {
  const result = evaluate({
    checks: [
      passed('V-S0-01', { digest: HASH_A }),
      passed('V-S0-02', { result: 'ok' }),
      { ...passed('V-S0-99', { note: 'unsupported' }), status: 'failed', reason: 'optional unavailable' },
    ],
  });
  assert.equal(result.status, 'qualified');
  assert.deepEqual(result.optional_status, { 'V-S0-99': 'failed' });
});
