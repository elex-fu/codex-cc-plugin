/** Evaluator-owned S3 report builder for automation plus optional real Host trace. */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createReportWriter } from './stage-report.mjs';
import {
  DOMAIN_QUALIFICATION_FIXTURE,
  DOMAIN_S3_AUTOMATION_EVIDENCE,
  hashDomain,
} from './schema/canonical.mjs';
import { computeReceiptHash } from './schema/probe-receipt.mjs';
import { hostIdentityHash, validateHostQualificationTrace } from './host-qualification-trace.mjs';

const HASH = /^sha256:[a-f0-9]{64}$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,63}$/;
const AUTOMATION_KEYS = Object.freeze([
  'schema_version', 'host_product', 'host_version', 'plugin_version',
  'plugin_artifact_hash', 'marketplace_manifest_hash', 'host_identity_hash',
  'setup_status', 'consult_status', 'path_matrix_hash', 'lifecycle_trace_hash',
  'residual_processes', 'cache_artifact_hash', 'restart_trace_hash',
]);

/** @param {Record<string,any>} core */
export function attachS3AutomationEvidenceHash(core) {
  if (!core || typeof core !== 'object' || Array.isArray(core) || 'evidence_hash' in core) throw new Error('automation evidence core is invalid');
  return Object.freeze(structuredClone({
    ...core,
    evidence_hash: hashDomain(DOMAIN_S3_AUTOMATION_EVIDENCE, core),
  }));
}

/** @param {unknown} value */
function validateAutomation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('S3 automation evidence is invalid');
  const evidence = /** @type {Record<string,any>} */ (value);
  if (Object.keys(evidence).sort().join(',') !== [...AUTOMATION_KEYS, 'evidence_hash'].sort().join(',')) throw new Error('S3 automation evidence is invalid');
  if (evidence.schema_version !== 1 || evidence.host_product !== 'codex_cli' || typeof evidence.host_version !== 'string' || !VERSION.test(evidence.host_version)
    || typeof evidence.plugin_version !== 'string' || !VERSION.test(evidence.plugin_version)) throw new Error('S3 automation identity is invalid');
  for (const key of AUTOMATION_KEYS.filter((key) => key.endsWith('_hash'))) if (!HASH.test(evidence[key])) throw new Error(`S3 automation ${key} is invalid`);
  if (evidence.setup_status !== 'completed' || evidence.consult_status !== 'completed' || evidence.residual_processes !== 0) throw new Error('S3 automation lifecycle is incomplete');
  const expectedHost = hostIdentityHash({ product: evidence.host_product, version: evidence.host_version, transport: 'stdio' });
  if (evidence.host_identity_hash !== expectedHost) throw new Error('S3 automation host identity mismatch');
  const { evidence_hash: _evidenceHash, ...core } = evidence;
  if (evidence.evidence_hash !== hashDomain(DOMAIN_S3_AUTOMATION_EVIDENCE, core)) throw new Error('S3 automation evidence_hash mismatch');
  return evidence;
}

/** Compute the entrypoint hash used by the default report runner for receipts. */
function runnerEntrypointHash() {
  const entrypoint = process.argv[1] || process.execPath;
  const bytes = readFileSync(entrypoint);
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * Build a probe receipt for a passed S3 check.
 * @param {string} id
 * @param {Record<string, unknown>} evidence
 * @param {string} fixtureHash
 */
function makeReceipt(id, evidence, fixtureHash) {
  const now = new Date().toISOString();
  const body = {
    probe_id: `S3-${id.toLowerCase().replace(/_/g, '-')}`,
    runner_hash: runnerEntrypointHash(),
    fixture_hash: fixtureHash,
    start_time: now,
    end_time: now,
    outcome: 'passed',
    sanitized_log: [],
    evidence,
  };
  return { ...body, receipt_hash: computeReceiptHash(body) };
}

/** @param {any} writer @param {string} id @param {Record<string,unknown>} evidence */
function passed(writer, id, evidence) {
  const fixtureHash = hashDomain(DOMAIN_QUALIFICATION_FIXTURE, { stage: 'S3', id, schema_version: 1 });
  writer.addCheck({
    id,
    status: 'passed',
    receipt: makeReceipt(id, evidence, fixtureHash),
    fixtureHash,
  });
}

/** @param {any} writer @param {string} id @param {string} reason */
function skipped(writer, id, reason) {
  writer.addCheck({
    id,
    status: 'skipped',
    reason,
    fixtureHash: hashDomain(DOMAIN_QUALIFICATION_FIXTURE, { stage: 'S3', id, schema_version: 1 }),
  });
}

/**
 * @param {{outDir:string,automationEvidence:Record<string,any>,hostTrace?:Record<string,any>,s2Report:Record<string,any>,dependencyReports:Record<string,any>[],now?:string|number|Date}} options
 */
export async function createS3QualificationReport({ outDir, automationEvidence, hostTrace, s2Report, dependencyReports, now }) {
  const automation = validateAutomation(automationEvidence);
  if (!s2Report || s2Report.stage_id !== 'S2' || !Array.isArray(dependencyReports)
    || !dependencyReports.some((report) => report?.stage_id === 'S2' && report?.report_hash === s2Report.report_hash)) {
    throw new Error('S3 requires its exact S2 dependency report');
  }

  let trace;
  if (hostTrace !== undefined) {
    const validated = validateHostQualificationTrace(hostTrace);
    if (!validated.valid) throw new Error(`invalid Host qualification trace: ${validated.errors.join('; ')}`);
    trace = validated.trace;
    if (trace.plugin.version !== automation.plugin_version
      || trace.plugin.installed_artifact_hash !== automation.plugin_artifact_hash
      || trace.plugin.cache_artifact_hash !== automation.cache_artifact_hash
      || trace.plugin.marketplace_manifest_hash !== automation.marketplace_manifest_hash) {
      throw new Error('Host trace and automation artifact mismatch');
    }
  }

  const observations = trace?.observations;
  const writer = createReportWriter({
    stageId: 'S3',
    outDir,
    env: { hostId: trace?.host.product ?? automation.host_product, runtimeProfile: 'stateless-r1' },
    bindings: {
      plugin_artifact_hash: automation.plugin_artifact_hash,
      marketplace_manifest_hash: automation.marketplace_manifest_hash,
      host_identity_hash: trace ? hostIdentityHash(trace.host) : automation.host_identity_hash,
      lifecycle_trace_hash: observations?.lifecycle_trace_hash ?? automation.lifecycle_trace_hash,
    },
    dependencyReports,
    ...(now !== undefined ? { now } : {}),
  });

  passed(writer, 'V-S3-01', {
    installed_artifact_hash: trace?.plugin.installed_artifact_hash ?? automation.plugin_artifact_hash,
    setup_status: observations?.setup_status ?? automation.setup_status,
    consult_status: observations?.consult_status ?? automation.consult_status,
  });
  if (trace) passed(writer, 'V-S3-02', { trigger_trace_hash: observations.trigger_trace_hash, non_trigger_trace_hash: observations.non_trigger_trace_hash });
  else skipped(writer, 'V-S3-02', 'real new-task trigger and non-trigger trace was not provided');
  passed(writer, 'V-S3-03', { path_matrix_hash: observations?.path_matrix_hash ?? automation.path_matrix_hash });
  passed(writer, 'V-S3-04', { lifecycle_trace_hash: observations?.lifecycle_trace_hash ?? automation.lifecycle_trace_hash, residual_processes: observations?.residual_processes ?? automation.residual_processes });
  if (trace) passed(writer, 'V-S3-05', { host_matrix_hash: observations.host_matrix_hash });
  else skipped(writer, 'V-S3-05', 'Host compatibility cannot be inferred from CLI cache automation');
  passed(writer, 'V-S3-06', { cache_artifact_hash: trace?.plugin.cache_artifact_hash ?? automation.cache_artifact_hash, restart_trace_hash: observations?.restart_trace_hash ?? automation.restart_trace_hash });

  return writer.finalize();
}
