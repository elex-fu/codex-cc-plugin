import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { createReportWriter } from '../../mcp/stage-report.mjs';
import { hashDomain, DOMAINS } from '../../mcp/schema/canonical.mjs';
import { computeReceiptHash } from '../../mcp/schema/probe-receipt.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const RUNNER = Object.freeze({ id: 'qualification-bundle-test', version: '1', entrypoint_hash: HASH_A });

const EVIDENCE = Object.freeze({
  S0: Object.freeze({
    'V-S0-01': { result_hash: HASH_A },
    'V-S0-02': { error_code: 'RUNTIME_PROTOCOL_ERROR' },
    'V-S0-03': { residual_processes: 0 },
    'V-S0-04': { leak_count: 0 },
    'V-S0-05': { protocol_violation_detected: true },
    'V-S0-06': { error_registry_hash: HASH_B },
  }),
  S1: Object.freeze({
    'V-S1-01': { version: '2.1.206', source: 'user-path' },
    'V-S1-02': { method: 'oauth_token' },
    'V-S1-03': { present_flags: 18 },
    'V-S1-04': { nonce_hash: `sha256:${'c'.repeat(64)}` },
  }),
  S2: Object.freeze({
    'V-S2-01': { source_ids_hash: HASH_A },
    'V-S2-02': { leak_count: 0 },
    'V-S2-03': { boundary_matrix_hash: HASH_B },
    'V-S2-04': { residual_resources: 0 },
    'V-S2-05': { workspace_manifest_hash: HASH_A },
    'V-S2-06': { result_hash: HASH_B },
    'V-S2-07': { capsule_policy_hash: HASH_A },
  }),
});

/** @param {string} stage @param {string} id */
function probeId(stage, id) {
  return `${stage}-${id.toLowerCase().replace(/_/g, '-')}`;
}

/** @param {string} stage @param {string} id @param {string} runnerHash @param {Record<string, unknown>} evidence */
function makeReceipt(stage, id, runnerHash, evidence) {
  const fixtureHash = hashDomain(DOMAINS.qualificationFixture, { runner_version: RUNNER.version, stage, id, evidence });
  const startedAt = '2026-07-18T00:00:00.000Z';
  const finishedAt = '2026-07-18T00:00:01.000Z';
  const body = {
    probe_id: probeId(stage, id),
    runner_hash: runnerHash,
    fixture_hash: fixtureHash,
    start_time: startedAt,
    end_time: finishedAt,
    outcome: 'passed',
    sanitized_log: [],
    evidence,
  };
  return { ...body, receipt_hash: computeReceiptHash(body) };
}

/**
 * Generate a hermetic, evaluator-produced S0 -> S2 chain for gate tests.
 * These reports are test state only and are never copied into reports/stages.
 *
 * @param {{reportsRoot:string,bindingsByStage:Record<string,Record<string,string>>,hostId?:string,runtimeProfile?:string,now?:string,writerFactory?:typeof createReportWriter}} config
 */
export async function createQualifiedBundle({
  reportsRoot,
  bindingsByStage,
  hostId = 'local',
  runtimeProfile = 'stateless-r1',
  now = '2026-07-18T00:00:00.000Z',
  writerFactory = createReportWriter,
}) {
  mkdirSync(reportsRoot, { recursive: true });
  /** @type {Record<string,Record<string,any>>} */
  const reports = {};
  for (const stageId of ['S0', 'S1', 'S2']) {
    const dependencyReports = stageId === 'S0' ? [] : stageId === 'S1' ? [reports.S0] : [reports.S0, reports.S1];
    const writer = writerFactory({
      stageId,
      outDir: join(reportsRoot, stageId),
      env: { hostId, runtimeProfile },
      runner: RUNNER,
      bindings: bindingsByStage[stageId],
      dependencyReports,
      now,
    });
    for (const [id, evidence] of Object.entries(EVIDENCE[stageId])) {
      const receipt = makeReceipt(stageId, id, RUNNER.entrypoint_hash, evidence);
      writer.addCheck({ id, status: 'passed', receipt });
    }
    reports[stageId] = (await writer.finalize()).report;
  }
  return reports;
}
