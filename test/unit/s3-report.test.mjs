import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { attachHostQualificationTraceHash, hostIdentityHash } from '../../mcp/host-qualification-trace.mjs';
import { attachS3AutomationEvidenceHash, createS3QualificationReport } from '../../mcp/s3-report.mjs';
import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;
const BINDINGS = Object.freeze({
  S0: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B }),
  S1: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B, claude_executable_hash: HASH_C, claude_surface_hash: HASH_A }),
  S2: Object.freeze({ server_artifact_hash: HASH_A, capsule_schema_hash: HASH_B, source_policy_hash: HASH_C }),
});
const HOST_IDENTITY = hostIdentityHash({ product: 'codex_cli', version: '0.132.0', transport: 'stdio' });
const AUTOMATION = attachS3AutomationEvidenceHash({
  schema_version: 1,
  host_product: 'codex_cli',
  host_version: '0.132.0',
  plugin_version: '0.1.0',
  plugin_artifact_hash: HASH_A,
  marketplace_manifest_hash: HASH_B,
  host_identity_hash: HOST_IDENTITY,
  setup_status: 'completed',
  consult_status: 'completed',
  path_matrix_hash: HASH_A,
  lifecycle_trace_hash: HASH_B,
  residual_processes: 0,
  cache_artifact_hash: HASH_A,
  restart_trace_hash: HASH_C,
});

function hostTrace() {
  return attachHostQualificationTraceHash({
    schema_version: 1,
    trace_kind: 'codex_host_new_task_v1',
    host: { product: 'codex_cli', version: '0.132.0', transport: 'stdio' },
    plugin: { name: 'claude-delegator', version: '0.1.0', installed_artifact_hash: HASH_A, cache_artifact_hash: HASH_A, marketplace_manifest_hash: HASH_B },
    task: { new_task: true, task_id_hash: HASH_C, started_at: new Date().toISOString() },
    observations: {
      setup_status: 'completed', consult_status: 'completed',
      trigger_trace_hash: HASH_A, non_trigger_trace_hash: HASH_B,
      path_matrix_hash: HASH_A, lifecycle_trace_hash: HASH_B,
      residual_processes: 0, host_matrix_hash: HASH_C,
      restart_trace_hash: HASH_C,
    },
    created_at: new Date().toISOString(),
  });
}

async function withReports(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cc-s3-report-'));
  try {
    const dependencyRoot = join(root, 'deps');
    const reports = await createQualifiedBundle({ reportsRoot: dependencyRoot, bindingsByStage: BINDINGS, hostId: 'codex_cli', now: new Date().toISOString() });
    return await fn(root, reports);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('CLI cache automation without a real new-task trace produces an honest provisional S3', async () => {
  await withReports(async (root, reports) => {
    const result = await createS3QualificationReport({
      outDir: join(root, 'S3'),
      automationEvidence: AUTOMATION,
      s2Report: reports.S2,
      dependencyReports: [reports.S0, reports.S1, reports.S2],
      now: new Date().toISOString(),
    });
    assert.equal(result.report.status, 'provisional');
    assert.deepEqual(result.report.dependencies.map((item) => item.stage_id), ['S2']);
    const status = Object.fromEntries(result.report.checks.map((check) => [check.id, check.status]));
    assert.equal(status['V-S3-01'], 'passed');
    assert.equal(status['V-S3-02'], 'skipped');
    assert.equal(status['V-S3-05'], 'skipped');
    assert.doesNotMatch(JSON.stringify(result.report), /documentation|setStatus|raw_transcript/);
  });
});

test('a valid same-artifact new-task trace fills every required S3 check and binding', async () => {
  await withReports(async (root, reports) => {
    const result = await createS3QualificationReport({
      outDir: join(root, 'S3'), automationEvidence: AUTOMATION, hostTrace: hostTrace(),
      s2Report: reports.S2, dependencyReports: [reports.S0, reports.S1, reports.S2],
      now: new Date().toISOString(),
    });
    assert.equal(result.report.status, 'qualified', JSON.stringify(result.report.status_reasons));
    assert.deepEqual(result.report.bindings, {
      host_identity_hash: HOST_IDENTITY,
      lifecycle_trace_hash: HASH_B,
      marketplace_manifest_hash: HASH_B,
      plugin_artifact_hash: HASH_A,
    });
    assert.equal(result.report.checks.every((check) => check.status === 'passed'), true);
  });
});

test('trace and automation artifact mismatch fails rather than qualifying another installed build', async () => {
  await withReports(async (root, reports) => {
    const original = hostTrace();
    const { trace_hash: _oldHash, ...frozenCore } = original;
    const core = structuredClone(frozenCore);
    core.plugin.cache_artifact_hash = HASH_B;
    const trace = attachHostQualificationTraceHash(core);
    await assert.rejects(() => createS3QualificationReport({
      outDir: join(root, 'S3'), automationEvidence: AUTOMATION, hostTrace: trace,
      s2Report: reports.S2, dependencyReports: [reports.S0, reports.S1, reports.S2],
    }), /artifact mismatch/);
  });
});
