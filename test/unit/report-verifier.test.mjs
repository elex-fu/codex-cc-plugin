import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createReportWriter } from '../../mcp/stage-report.mjs';
import { attachReportHashes } from '../../mcp/report-record.mjs';
import { verifyReport, verifyThrough } from '../../mcp/report-verifier.mjs';
import { computeReceiptHash } from '../../mcp/schema/probe-receipt.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tmpRoot = resolve(here, '..', '..', '.tmp', 'report-verifier');
const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;
const RUNNER = Object.freeze({ id: 'report-verifier-unit', version: '1', entrypoint_hash: HASH_A });
const FIXTURE_HASH = HASH_B;

const STAGE_DATA = {
  S0: {
    bindings: { source_tree_hash: HASH_A, lockfile_hash: HASH_B },
    evidence: {
      'V-S0-01': { result_hash: HASH_A },
      'V-S0-02': { error_code: 'RUNTIME_PROTOCOL_ERROR' },
      'V-S0-03': { residual_processes: 0 },
      'V-S0-04': { leak_count: 0 },
      'V-S0-05': { protocol_violation_detected: true },
      'V-S0-06': { error_registry_hash: HASH_B },
    },
  },
  S1: {
    bindings: {
      source_tree_hash: HASH_A,
      lockfile_hash: HASH_B,
      claude_executable_hash: HASH_C,
      claude_surface_hash: HASH_A,
    },
    evidence: {
      'V-S1-01': { version: '2.1.206', source: 'user-path' },
      'V-S1-02': { method: 'oauth_token' },
      'V-S1-03': { present_flags: 18 },
      'V-S1-04': { nonce_hash: HASH_C },
    },
  },
};

function outDir(name) {
  const dir = resolve(tmpRoot, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeReceipt(stageId, id, evidence, now) {
  const body = {
    probe_id: `${stageId}-${id.toLowerCase().replace(/_/g, '-')}`,
    runner_hash: RUNNER.entrypoint_hash,
    fixture_hash: FIXTURE_HASH,
    start_time: now,
    end_time: now,
    outcome: 'passed',
    sanitized_log: [],
    evidence,
  };
  return { ...body, receipt_hash: computeReceiptHash(body) };
}

async function createQualified(stageId, name, now, dependencyReports = []) {
  const writer = createReportWriter({
    stageId,
    outDir: outDir(name),
    env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
    runner: RUNNER,
    bindings: STAGE_DATA[stageId].bindings,
    dependencyReports,
    now,
  });
  for (const [id, evidence] of Object.entries(STAGE_DATA[stageId].evidence)) {
    writer.addCheck({
      id,
      status: 'passed',
      receipt: makeReceipt(stageId, id, evidence, now),
      startedAt: now,
      finishedAt: now,
    });
  }
  return (await writer.finalize()).report;
}

test('verifyReport independently recomputes integrity and qualification', async () => {
  const report = await createQualified('S0', 'valid-s0', '2026-07-18T00:00:00.000Z');
  const verification = verifyReport(report, {
    now: '2026-07-18T00:05:00.000Z',
    currentBindings: STAGE_DATA.S0.bindings,
    dependencyReports: [],
  });
  assert.equal(verification.valid, true, verification.errors.join('; '));
  assert.equal(verification.classification, 'current');
  assert.equal(verification.computed_status, 'qualified');
});

test('any un-rehashed security-field mutation is rejected', async () => {
  const report = await createQualified('S0', 'mutated-s0', '2026-07-18T00:00:00.000Z');
  const mutations = [
    (value) => { value.checks[0].evidence.result_hash = HASH_C; },
    (value) => { value.environment.host_id = 'codex_cli'; },
    (value) => { value.bindings.source_tree_hash = HASH_C; },
    (value) => { value.expires_at = '2099-01-01T00:00:00.000Z'; },
    (value) => { value.dependencies = [{ stage_id: 'S9' }]; },
  ];
  for (const mutate of mutations) {
    const candidate = structuredClone(report);
    mutate(candidate);
    const verification = verifyReport(candidate, { now: '2026-07-18T00:05:00.000Z' });
    assert.equal(verification.valid, false, `mutation was accepted: ${JSON.stringify(candidate).slice(0, 200)}`);
  }
});

test('rehashing caller-selected status or manifest substitution still fails semantic verification', async () => {
  const report = await createQualified('S0', 'rehash-s0', '2026-07-18T00:00:00.000Z');

  const statusAttack = structuredClone(report);
  statusAttack.status = 'failed';
  statusAttack.status_at_creation = 'failed';
  statusAttack.status_reasons = ['caller selected'];
  const rehashedStatus = attachReportHashes(statusAttack);
  const statusVerification = verifyReport(rehashedStatus, { now: '2026-07-18T00:05:00.000Z' });
  assert.equal(statusVerification.valid, false);
  assert.match(statusVerification.errors.join('\n'), /creation status|evaluator/i);

  const manifestAttack = structuredClone(report);
  manifestAttack.qualification_manifest_hash = HASH_C;
  const rehashedManifest = attachReportHashes(manifestAttack);
  const manifestVerification = verifyReport(rehashedManifest, { now: '2026-07-18T00:05:00.000Z' });
  assert.equal(manifestVerification.valid, false);
  assert.match(manifestVerification.errors.join('\n'), /manifest/i);
});

test('expiry and current binding drift produce stale without rewriting a valid report', async () => {
  const report = await createQualified('S0', 'stale-s0', '2026-07-18T00:00:00.000Z');
  const expired = verifyReport(report, {
    now: '2026-07-30T00:00:00.000Z',
    currentBindings: STAGE_DATA.S0.bindings,
  });
  assert.equal(expired.valid, true);
  assert.equal(expired.computed_status, 'stale');
  assert.match(expired.reasons.join('\n'), /expired/i);

  const drifted = verifyReport(report, {
    now: '2026-07-18T00:05:00.000Z',
    currentBindings: { ...STAGE_DATA.S0.bindings, source_tree_hash: HASH_C },
  });
  assert.equal(drifted.valid, true);
  assert.equal(drifted.computed_status, 'stale');
  assert.match(drifted.reasons.join('\n'), /binding.*source_tree_hash/i);
});

test('pre-evaluator v2 reports are historical and never qualification-capable', () => {
  const historical = verifyReport({
    schema_version: 2,
    stage_id: 'S0',
    status: 'qualified',
    checks: [{ id: 'V-S0-01', status: 'passed' }],
  });
  assert.equal(historical.valid, false);
  assert.equal(historical.classification, 'historical');
  assert.equal(historical.computed_status, 'provisional');
});

test('evaluator-v1 reports are historical after the hash-v2 migration', async () => {
  const current = await createQualified('S0', 'historical-hash-v1', '2026-07-18T00:00:00.000Z');
  const historical = structuredClone(current);
  historical.evaluator_version = 1;
  delete historical.hash_algorithm;
  const result = verifyReport(historical, { now: '2026-07-18T00:05:00.000Z' });
  assert.equal(result.valid, false);
  assert.equal(result.classification, 'historical');
  assert.equal(result.computed_status, 'provisional');
});

test('qualified dependency reports are verified, bound by hash and traversed', async () => {
  const s0 = await createQualified('S0', 'chain-s0', '2026-07-18T00:00:00.000Z');
  const s1 = await createQualified('S1', 'chain-s1', '2026-07-18T00:10:00.000Z', [s0]);
  assert.equal(s1.status_at_creation, 'qualified');
  assert.equal(s1.dependencies[0].report_hash, s0.report_hash);

  const through = verifyThrough('S1', {
    reportsByStage: { S0: s0, S1: s1 },
    currentBindingsByStage: { S0: STAGE_DATA.S0.bindings, S1: STAGE_DATA.S1.bindings },
    now: '2026-07-18T00:15:00.000Z',
  });
  assert.equal(through.valid, true, through.errors.join('; '));
  assert.equal(through.computed_status, 'qualified');
  assert.deepEqual(through.verified_stages, ['S0', 'S1']);

  const tamperedS0 = structuredClone(s0);
  tamperedS0.checks[0].evidence.result_hash = HASH_C;
  const broken = verifyThrough('S1', {
    reportsByStage: { S0: tamperedS0, S1: s1 },
    now: '2026-07-18T00:15:00.000Z',
  });
  assert.equal(broken.valid, false);
  assert.match(broken.errors.join('\n'), /S0|dependency|hash/i);
});
