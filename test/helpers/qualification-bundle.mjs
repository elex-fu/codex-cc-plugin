import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { createReportWriter } from '../../mcp/stage-report.mjs';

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
    'V-S1-01': { capability_observations_hash: HASH_A },
    'V-S1-02': { scenario_matrix_hash: HASH_B },
    'V-S1-03': { leak_count: 0 },
    'V-S1-04': { identity_change_detected: true },
    'V-S1-05': { one_shot_preserved: true },
    'V-S1-06': { limits_enforced: true },
    'V-S1-07': { protocol_epoch_hash: HASH_A },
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
      writer.addCheck({ id, status: 'passed', evidence, fixtureHash: HASH_B, startedAt: now, finishedAt: now });
    }
    reports[stageId] = (await writer.finalize()).report;
  }
  return reports;
}
