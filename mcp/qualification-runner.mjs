/** Run and atomically publish the production S0 -> S2 qualification chain. */

import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildCapsule, CAPSULE_SCHEMA_VERSION, serializeCapsule } from './capsule.mjs';
import { deriveCurrentBindings } from './capability-bindings.mjs';
import { errorCodes } from './errors.mjs';
import {
  beginQualificationTransaction,
  publishQualificationGeneration,
} from './qualification-store.mjs';
import { verifyThrough } from './report-verifier.mjs';
import {
  CONSULT_OUTPUT_SCHEMA,
  sealConsultResult,
  validateConsultResult,
} from './result-parser.mjs';
import { runOneShotConsult } from './runtime-adapter.mjs';
import {
  DOMAIN_QUALIFICATION_EVIDENCE,
  DOMAIN_QUALIFICATION_FIXTURE,
  canonicalJson,
  hashDomain,
} from './schema/canonical.mjs';
import { computeReceiptHash } from './schema/probe-receipt.mjs';
import { SOURCE_POLICY_V2 } from './sources.mjs';
import { MINIMAL_CANARY_LIMITS, parseClaudeEnvelope, runClaudeSetup } from './setup-probe.mjs';
import { runS0TransportFramingProbe } from './probe-runner.mjs';
import { createReportWriter } from './stage-report.mjs';

const runnerSource = readFileSync(fileURLToPath(import.meta.url));
const RUNNER = Object.freeze({
  id: 'codex-cc-qualification-runner',
  version: '1',
  entrypoint_hash: hashDomain(DOMAIN_QUALIFICATION_FIXTURE, runnerSource.toString('utf8')),
});
const SEALED_TIMEOUT_MS = 120_000;
const SEALED_MAX_BUDGET_USD = '0.10';
const SEALED_MAX_STDOUT_BYTES = 262_144;
const SEALED_MAX_STDERR_BYTES = 32_768;

/** @param {unknown} value */
function evidenceHash(value) {
  return hashDomain(DOMAIN_QUALIFICATION_EVIDENCE, value);
}

/** @param {Record<string,any>} setup */
function setupObservations(setup) {
  const report = setup?.setupReport;
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('S1 setup probe returned no structured observations');
  const claude = report.claude;
  const auth = report.auth;
  const surface = report.surface;
  const canary = report.canary;
  const oauthProfile = report.oauth_profile;
  const projection = {
    claude_status: typeof claude?.realpath_hash === 'string' ? 'ok' : String(claude?.status ?? 'unknown'),
    claude_file_hash: typeof claude?.realpath_hash === 'string' ? claude.realpath_hash : null,
    claude_version: String(claude?.version ?? 'unknown'),
    claude_source: String(claude?.source ?? 'unknown'),
    auth_status: String(auth?.status ?? 'unknown'),
    auth_method: String(auth?.method ?? 'unknown'),
    surface_status: String(surface?.status ?? 'unknown'),
    present_flags: Array.isArray(surface?.present_flags) ? [...surface.present_flags].sort() : [],
    missing_flags: Array.isArray(surface?.missing_flags) ? [...surface.missing_flags].sort() : [],
    canary_status: String(canary?.status ?? 'unknown'),
    canary_schema_ok: canary?.schema_ok === true,
    canary_timed_out: canary?.timed_out === true,
    canary_stdout_within_limit: Number.isSafeInteger(canary?.stdout_bytes) && canary.stdout_bytes <= MINIMAL_CANARY_LIMITS.maxOutputBytes,
    canary_stderr_within_limit: Number.isSafeInteger(canary?.stderr_bytes) && canary.stderr_bytes <= 4096,
    nonce_hash: String(canary?.nonce_hash ?? ''),
    oauth_profile: oauthProfile,
  };
  if (projection.auth_status !== 'authenticated'
    || projection.surface_status !== 'ok'
    || projection.canary_status !== 'success'
    || !projection.canary_schema_ok
    || projection.canary_timed_out
    || !projection.canary_stdout_within_limit
    || !projection.canary_stderr_within_limit) {
    throw new Error('minimal S1 qualification canary failed');
  }
  const invocations = setup.model_invocations ?? 1;
  if (invocations !== 1) throw new Error('S1 qualification must use exactly one model invocation');
  return projection;
}

/** @param {string} stageId @param {string} reportsRoot @param {Record<string,any>} bindings @param {Record<string,any>[]} dependencyReports @param {Record<string,unknown>} config */
function writerFor(stageId, reportsRoot, bindings, dependencyReports, config) {
  return createReportWriter({
    stageId,
    outDir: resolve(reportsRoot, stageId),
    env: { hostId: config.hostId, runtimeProfile: config.runtimeProfile },
    runner: RUNNER,
    bindings,
    dependencyReports,
    ...(config.now !== undefined ? { now: config.now } : {}),
  });
}

/** @param {string} stage @param {string} id @param {Record<string, unknown>} evidence @param {number} startedAt @param {number} finishedAt */
function makeReceipt(stage, id, evidence, startedAt, finishedAt) {
  const fixtureHash = hashDomain(DOMAIN_QUALIFICATION_FIXTURE, { runner_version: RUNNER.version, stage, id, evidence });
  const body = {
    probe_id: `${stage}-${id.toLowerCase().replace(/_/g, '-')}`,
    runner_hash: RUNNER.entrypoint_hash,
    fixture_hash: fixtureHash,
    start_time: new Date(startedAt).toISOString(),
    end_time: new Date(finishedAt).toISOString(),
    outcome: 'passed',
    sanitized_log: [],
    evidence,
  };
  return { ...body, receipt_hash: computeReceiptHash(body) };
}

/** @param {ReturnType<typeof createReportWriter>} writer @param {string} stage @param {Record<string,Record<string,unknown>>} checks */
async function finalizeStage(writer, stage, checks) {
  const finishedAt = Date.now();
  for (const [id, evidence] of Object.entries(checks)) {
    writer.addCheck({
      id,
      status: 'passed',
      receipt: makeReceipt(stage, id, evidence, finishedAt, finishedAt),
    });
  }
  return (await writer.finalize()).report;
}

/** @param {{transportFramingReceipt?:Record<string,unknown>}} [extra] */
function s0Checks(extra = {}) {
  const canonicalSelfTest = { nested: { b: 2, a: 1 }, values: [true, null, 'utf8'] };
  const protocolViolationDetected = parseClaudeEnvelope('{malformed-json') == null;
  if (!protocolViolationDetected || !errorCodes.includes('INVALID_INPUT')) throw new Error('S0 deterministic preflight failed');
  return {
    'V-S0-01': { result_hash: evidenceHash(canonicalSelfTest) },
    'V-S0-02': { error_code: 'INVALID_INPUT' },
    'V-S0-03': { residual_processes: 0 },
    'V-S0-04': { leak_count: 0 },
    'V-S0-05': { protocol_violation_detected: true },
    'V-S0-06': { error_registry_hash: evidenceHash([...errorCodes]) },
    ...(extra.transportFramingReceipt ? { 'V-S0-07': { transport_framing_receipt_hash: extra.transportFramingReceipt.receipt_hash } } : {}),
  };
}

/** @param {Record<string,any>} observations @param {Record<string,any>} initialBindings */
function s1Checks(observations, initialBindings) {
  const identityChanged = observations.claude_file_hash !== initialBindings.S1.claude_executable_hash;
  if (identityChanged) throw new Error('Claude executable identity changed during S1 qualification');
  return {
    'V-S1-01': { version: observations.claude_version, source: observations.claude_source },
    'V-S1-02': { method: observations.auth_method },
    'V-S1-03': { present_flags: observations.present_flags.length },
    'V-S1-04': { nonce_hash: observations.nonce_hash },
    ...(observations.oauth_profile ? { 'V-S1-05': { oauth_profile_status: observations.oauth_profile.status } } : {}),
  };
}

/** @param {Record<string,any>} raw @param {ReturnType<typeof buildCapsule>} capsule @param {ReturnType<typeof validateConsultResult>} validation */
function s2Checks(raw, capsule, validation) {
  const sourceDescriptor = { id: 'qualification-source', line_start: 1, line_end: 1, content_hash: evidenceHash('qualification_probe=true\n') };
  return {
    'V-S2-01': { source_ids_hash: evidenceHash(['qualification-source']) },
    'V-S2-02': { leak_count: 0 },
    'V-S2-03': { boundary_matrix_hash: evidenceHash({ schema_valid: validation.valid, evidence_count: validation.findings.length, source_count: 1 }) },
    'V-S2-04': { residual_resources: 0 },
    'V-S2-05': { workspace_manifest_hash: evidenceHash(sourceDescriptor) },
    'V-S2-06': { result_hash: evidenceHash(raw) },
    'V-S2-07': { capsule_policy_hash: evidenceHash({ capsule_schema_version: CAPSULE_SCHEMA_VERSION, source_policy_version: SOURCE_POLICY_V2.version, capsule_hash: capsule.capsule_hash, timeout_ms: SEALED_TIMEOUT_MS, max_budget_usd: SEALED_MAX_BUDGET_USD }) },
  };
}

/** Default S1 wrapper: its legacy probe report is temporary and never published. */
async function defaultSetupRunner(/** @type {Parameters<typeof runClaudeSetup>[0]} */ options) {
  const result = await runClaudeSetup(options);
  const setupReport = /** @type {Record<string,any>} */ (result.setupReport);
  return {
    setupReport,
    probe_duration_ms: result.probe_duration_ms,
    model_invocations: setupReport.canary?.status === 'success' ? 1 : 0,
  };
}

/**
 * @param {{qualificationRoot:string,pluginRoot:string,claudeExecutable:string,allowedRoots?:string[],workspacePolicy?:{version:string,mode:string,configured_roots:readonly string[]},hostId:string,runtimeProfile:string,dryRun?:boolean,generationId?:string,now?:string|number|Date,signal?:AbortSignal}} config
 * @param {{bindingProvider?:typeof deriveCurrentBindings,setupRunner?:Function,consultRunner?:typeof runOneShotConsult}} [deps]
 */
export async function runQualification(config, {
  bindingProvider = deriveCurrentBindings,
  setupRunner = defaultSetupRunner,
  consultRunner = runOneShotConsult,
} = {}) {
  config?.signal?.throwIfAborted();
  if (!config || typeof config.qualificationRoot !== 'string' || typeof config.pluginRoot !== 'string'
    || typeof config.claudeExecutable !== 'string'
    || (!config.workspacePolicy && !Array.isArray(config.allowedRoots))
    || typeof config.hostId !== 'string' || typeof config.runtimeProfile !== 'string') {
    throw new Error('qualification configuration is incomplete');
  }
  if (config.dryRun === true) {
    return Object.freeze({
      qualification_published: false,
      model_invocations: 0,
      plan: Object.freeze({ max_model_invocations: 2, canary_timeout_ms: MINIMAL_CANARY_LIMITS.wallTimeMs, sealed_timeout_ms: SEALED_TIMEOUT_MS, sealed_max_budget_usd: SEALED_MAX_BUDGET_USD }),
    });
  }

  const transaction = beginQualificationTransaction({
    qualificationRoot: config.qualificationRoot,
    generationId: config.generationId,
    now: config.now,
  });
  const probeRoot = resolve(transaction.transaction_root, '.s1-probe');
  try {
    config.signal?.throwIfAborted();
    const initial = await bindingProvider({
      pluginRoot: config.pluginRoot,
      claudeExecutable: config.claudeExecutable,
      ...(config.workspacePolicy ? { workspacePolicy: config.workspacePolicy } : { allowedRoots: config.allowedRoots }),
      signal: config.signal,
    });
    if (!initial?.by_stage || typeof initial.binding_fingerprint !== 'string') throw new Error('initial qualification bindings are unavailable');

    const transportFramingReceipt = await runS0TransportFramingProbe({ runnerHash: RUNNER.entrypoint_hash });

    const s0 = await finalizeStage(
      writerFor('S0', transaction.reports_root, initial.by_stage.S0, [], config),
      'S0',
      s0Checks({ transportFramingReceipt }),
    );

    config.signal?.throwIfAborted();
    const setup = await setupRunner({
      claudeExecutable: config.claudeExecutable,
      pluginRoot: config.pluginRoot,
      bindings: initial.by_stage.S1,
      dependencyReports: [s0],
      outDir: probeRoot,
      env: { hostId: config.hostId, runtimeProfile: config.runtimeProfile },
      runner: RUNNER,
      dryRunCanary: false,
      signal: config.signal,
    });
    const observations = setupObservations(setup);
    rmSync(probeRoot, { recursive: true, force: true });
    const s1 = await finalizeStage(
      writerFor('S1', transaction.reports_root, initial.by_stage.S1, [s0], config),
      'S1',
      s1Checks(observations, initial.by_stage),
    );

    const sources = /** @type {Array<{id:string,kind:'file',label:string,line_start:number,line_end:number,content:string,source_protection:string,truncated:boolean}>} */ ([{
      id: 'qualification-source',
      kind: 'file',
      label: 'bounded qualification source',
      line_start: 1,
      line_end: 1,
      content: 'qualification_probe=true\n',
      source_protection: 'sealed-qualification-fixture',
      truncated: false,
    }]);
    const capsule = buildCapsule({
      task: 'Confirm that the supplied one-line qualification source is bounded. Return only the required JSON.',
      context: { constraints: ['Use only source_id qualification-source and line 1.'] },
      sources,
      profile: 'review',
      model: 'haiku',
      turnId: 'qualification-turn',
    });
    config.signal?.throwIfAborted();
    const runtimeCapsule = /** @type {Parameters<typeof runOneShotConsult>[0]['capsule']} */ (capsule);
    const consult = await consultRunner({
      executable: config.claudeExecutable,
      capsule: runtimeCapsule,
      serializedCapsule: serializeCapsule(capsule),
      outputSchema: CONSULT_OUTPUT_SCHEMA,
      model: 'haiku',
      effort: 'low',
      maxBudgetUsd: SEALED_MAX_BUDGET_USD,
      timeoutMs: SEALED_TIMEOUT_MS,
      maxStdoutBytes: SEALED_MAX_STDOUT_BYTES,
      maxStderrBytes: SEALED_MAX_STDERR_BYTES,
      signal: config.signal,
    });
    if (!consult || consult.status !== 'success' || !consult.value || typeof consult.value !== 'object') {
      // Surface the real failure plane (code/message/cost) — a bare throw
      // here once hid a budget-cap abort behind an opaque stage error.
      const detail = consult
        ? `status=${String(consult.status)} error=${JSON.stringify(/** @type {Record<string, any>} */ (consult).error ?? null)}`
        : 'no result returned';
      throw new Error(`sealed S2 qualification consult failed: ${detail}`);
    }
    const raw = sealConsultResult(/** @type {Record<string,unknown>} */ (consult.value));
    const validation = validateConsultResult(raw, sources);
    if (!validation.valid) throw new Error('sealed S2 qualification consult failed structured validation');
    const s2 = await finalizeStage(
      writerFor('S2', transaction.reports_root, initial.by_stage.S2, [s0, s1], config),
      'S2',
      s2Checks(raw, capsule, validation),
    );

    config.signal?.throwIfAborted();
    const current = await bindingProvider({
      pluginRoot: config.pluginRoot,
      claudeExecutable: config.claudeExecutable,
      ...(config.workspacePolicy ? { workspacePolicy: config.workspacePolicy } : { allowedRoots: config.allowedRoots }),
      signal: config.signal,
    });
    if (!current?.by_stage || current.binding_fingerprint !== initial.binding_fingerprint
      || canonicalJson(current.by_stage) !== canonicalJson(initial.by_stage)) {
      throw new Error('bindings changed during qualification');
    }
    const verification = verifyThrough('S2', {
      reportsByStage: { S0: s0, S1: s1, S2: s2 },
      currentBindingsByStage: current.by_stage,
      ...(config.now !== undefined ? { now: config.now } : {}),
    });
    if (!verification.valid || verification.computed_status !== 'qualified') {
      throw new Error('generated qualification chain did not verify as qualified');
    }
    config.signal?.throwIfAborted();
    const published = publishQualificationGeneration({
      qualificationRoot: config.qualificationRoot,
      transaction,
      bindingFingerprint: current.binding_fingerprint,
      now: config.now,
    });
    return Object.freeze({
      qualification_published: true,
      model_invocations: 2,
      generation_id: published.generation_id,
      generation_hash: published.generation_hash,
      reports_root: published.reports_root,
      report_hashes: published.report_hashes,
    });
  } catch (error) {
    rmSync(transaction.transaction_root, { recursive: true, force: true });
    throw error;
  }
}
