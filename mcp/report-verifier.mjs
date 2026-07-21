/** Independent stage report integrity, freshness and dependency verifier. */

import {
  DOMAIN_CHECK_EVIDENCE,
  DOMAIN_ENVIRONMENT,
  HASH_ALGORITHM,
  canonicalJson,
  hashDomain,
} from './schema/canonical.mjs';
import { evaluateQualification } from './report-evaluator.mjs';
import { loadQualificationManifest } from './qualification-manifest.mjs';
import {
  REPORT_EVALUATOR_VERSION,
  REPORT_SCHEMA_VERSION,
  normalizeRunner,
  verifyReportHashes,
} from './report-record.mjs';

const REPORT_FIELDS = new Set([
  'schema_version',
  'evaluator_version',
  'hash_algorithm',
  'stage_id',
  'stage_version',
  'qualification_manifest_hash',
  'status',
  'status_at_creation',
  'status_reasons',
  'optional_status',
  'environment',
  'bindings',
  'dependencies',
  'checks',
  'created_at',
  'expires_at',
  'duration_ms',
  'report_content_hash',
  'report_hash',
]);

const ENVIRONMENT_FIELDS = new Set([
  'os',
  'arch',
  'node_version',
  'claude_version',
  'shell',
  'ci',
  'host_id',
  'runtime_profile',
  'fingerprint',
]);

/** @param {unknown} value @returns {value is Record<string,any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {number|null} */
function parseTime(value) {
  const parsed = typeof value === 'number' ? value : value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/** @param {unknown} reports @returns {Map<string,Record<string,any>>} */
function reportsMap(reports) {
  if (Array.isArray(reports)) return new Map(/** @type {Array<[string,Record<string,any>]>} */ (reports.filter(isObject).map((report) => [report.stage_id, report])));
  if (isObject(reports)) return new Map(/** @type {Array<[string,Record<string,any>]>} */ (Object.entries(reports)));
  return new Map();
}

/** @param {unknown} first @param {unknown} second */
function sameValue(first, second) {
  return canonicalJson(first) === canonicalJson(second);
}

/** @param {Record<string,any>} report @param {any} manifest @returns {string[]} */
function checkReportShape(report, manifest) {
  /** @type {string[]} */
  const errors = [];
  for (const key of Object.keys(report)) if (!REPORT_FIELDS.has(key)) errors.push(`unknown report field: ${key}`);
  if (report.schema_version !== REPORT_SCHEMA_VERSION) errors.push('unsupported report schema_version');
  if (report.evaluator_version !== REPORT_EVALUATOR_VERSION) errors.push('unsupported evaluator_version');
  if (report.hash_algorithm !== HASH_ALGORITHM) errors.push('unsupported hash_algorithm');
  if (report.stage_id !== manifest.stage_id) errors.push('report stage_id does not match authoritative manifest');
  if (report.stage_version !== manifest.stage_version) errors.push('report stage_version does not match authoritative manifest');
  if (!['qualified', 'provisional', 'failed', 'stale'].includes(report.status_at_creation)) errors.push('invalid status_at_creation');
  if (report.status !== report.status_at_creation) errors.push('status alias does not match status_at_creation');
  if (!Array.isArray(report.status_reasons)) errors.push('status_reasons must be an array');
  if (!isObject(report.optional_status)) errors.push('optional_status must be an object');
  if (!isObject(report.environment)) errors.push('environment must be an object');
  if (!isObject(report.bindings)) errors.push('bindings must be an object');
  if (!Array.isArray(report.dependencies)) errors.push('dependencies must be an array');
  if (!Array.isArray(report.checks)) errors.push('checks must be an array');
  if (!Number.isSafeInteger(report.duration_ms) || report.duration_ms < 0) errors.push('invalid report duration_ms');
  return errors;
}

/** @param {unknown} environment @returns {string[]} */
function verifyEnvironment(environment) {
  /** @type {string[]} */
  const errors = [];
  if (!isObject(environment)) return ['environment must be an object'];
  for (const key of Object.keys(environment)) if (!ENVIRONMENT_FIELDS.has(key)) errors.push(`unknown environment field: ${key}`);
  for (const key of ENVIRONMENT_FIELDS) if (!(key in environment)) errors.push(`missing environment field: ${key}`);
  const { fingerprint, ...facts } = environment;
  if (fingerprint !== hashDomain(DOMAIN_ENVIRONMENT, facts)) errors.push('environment fingerprint mismatch');
  return errors;
}

/** @param {unknown[]} checks @returns {string[]} */
function verifyCheckEvidence(checks) {
  /** @type {string[]} */
  const errors = [];
  for (const check of checks) {
    if (!isObject(check)) {
      errors.push('check must be an object');
      continue;
    }
    try {
      normalizeRunner(check.runner);
    } catch (error) {
      errors.push(`${String(check.id)}: ${(/** @type {Error} */ (error)).message}`);
    }
    if (check.evidence !== undefined) {
      const expected = hashDomain(DOMAIN_CHECK_EVIDENCE, check.evidence);
      if (check.evidence_hash !== expected) errors.push(`${String(check.id)}: evidence_hash mismatch`);
    } else if (check.evidence_hash !== undefined) {
      errors.push(`${String(check.id)}: evidence_hash exists without evidence`);
    }
  }
  return errors;
}

/** @param {Record<string,any>} ref @param {Record<string,any>} report */
function dependencyRefMatches(ref, report) {
  const fields = [
    'stage_id',
    'report_hash',
    'report_content_hash',
    'qualification_manifest_hash',
    'status_at_creation',
    'expires_at',
  ];
  return fields.every((field) => ref[field] === report[field]);
}

/** @param {unknown} report @param {Record<string,any>} options @param {Set<string>} stack */
function verifyInternal(report, options, stack) {
  if (!isObject(report)) {
    return {
      valid: false,
      classification: 'invalid',
      computed_status: 'failed',
      reasons: ['report must be an object'],
      errors: ['report must be an object'],
      verified_stages: [],
    };
  }
  if (report.schema_version !== REPORT_SCHEMA_VERSION || report.evaluator_version !== REPORT_EVALUATOR_VERSION) {
    return {
      valid: false,
      classification: 'historical',
      computed_status: 'provisional',
      reasons: ['report predates the authoritative evaluator and is historical only'],
      errors: ['historical report is not qualification-capable'],
      verified_stages: [],
    };
  }

  let loaded;
  try {
    loaded = loadQualificationManifest(report.stage_id);
  } catch (error) {
    const message = (/** @type {Error} */ (error)).message;
    return {
      valid: false,
      classification: 'invalid',
      computed_status: 'failed',
      reasons: [message],
      errors: [message],
      verified_stages: [],
    };
  }
  const { manifest, manifest_hash: manifestHash } = loaded;
  /** @type {string[]} */
  const errors = checkReportShape(report, manifest);
  if (report.qualification_manifest_hash !== manifestHash) errors.push('qualification manifest hash mismatch');
  errors.push(...verifyReportHashes(report).errors);
  errors.push(...verifyEnvironment(report.environment));
  errors.push(...verifyCheckEvidence(Array.isArray(report.checks) ? report.checks : []));

  const createdMs = parseTime(report.created_at);
  const expiresMs = parseTime(report.expires_at);
  if (createdMs === null) errors.push('invalid created_at');
  if (expiresMs === null) errors.push('invalid expires_at');
  if (createdMs !== null && expiresMs !== null && expiresMs !== createdMs + manifest.policy.max_age_ms) {
    errors.push('expires_at does not match qualification manifest policy');
  }

  const stageId = report.stage_id;
  if (stack.has(stageId)) {
    errors.push(`report dependency cycle detected at ${stageId}`);
    return {
      valid: false,
      classification: 'invalid',
      computed_status: 'failed',
      reasons: errors,
      errors,
      verified_stages: [],
    };
  }
  const nextStack = new Set(stack);
  nextStack.add(stageId);
  const reportMap = options.reportMap;
  const requiredDependencyIds = new Set(manifest.dependencies.map((dependency) => dependency.stage_id));
  /** @type {Map<string,Record<string,any>>} */
  const refsByStage = new Map();
  for (const ref of Array.isArray(report.dependencies) ? report.dependencies : []) {
    if (!isObject(ref) || typeof ref.stage_id !== 'string') {
      errors.push('dependency ref must be an object with stage_id');
      continue;
    }
    if (!requiredDependencyIds.has(ref.stage_id)) errors.push(`unexpected dependency ref: ${ref.stage_id}`);
    if (refsByStage.has(ref.stage_id)) errors.push(`duplicate dependency ref: ${ref.stage_id}`);
    refsByStage.set(ref.stage_id, ref);
  }

  /** @type {Record<string,any>[]} */
  const dependencyAtCreation = [];
  /** @type {Record<string,any>[]} */
  const dependencyCurrent = [];
  const verifiedStages = new Set([stageId]);
  for (const dependency of manifest.dependencies) {
    const fullReport = reportMap.get(dependency.stage_id);
    const ref = refsByStage.get(dependency.stage_id);
    // A full report supplied by the caller is not evidence unless this report
    // explicitly bound it by ref. Missing refs remain provisional, not invalid.
    if (!fullReport || !ref) continue;
    if (!dependencyRefMatches(/** @type {Record<string,any>} */ (ref), fullReport)) errors.push(`dependency ref hash/identity mismatch: ${dependency.stage_id}`);

    const creationVerification = verifyInternal(fullReport, {
      ...options,
      nowMs: createdMs ?? options.nowMs,
      currentBindings: undefined,
    }, nextStack);
    const currentVerification = verifyInternal(fullReport, {
      ...options,
      currentBindings: options.currentBindingsByStage?.[dependency.stage_id],
    }, nextStack);
    dependencyAtCreation.push({
      stage_id: dependency.stage_id,
      valid: creationVerification.valid,
      computed_status: creationVerification.computed_status,
    });
    dependencyCurrent.push({
      stage_id: dependency.stage_id,
      valid: currentVerification.valid,
      computed_status: currentVerification.computed_status,
    });
    if (!creationVerification.valid) errors.push(...creationVerification.errors.map((error) => `${dependency.stage_id}: ${error}`));
    if (!currentVerification.valid) errors.push(...currentVerification.errors.map((error) => `${dependency.stage_id}: ${error}`));
    for (const verifiedStage of currentVerification.verified_stages) verifiedStages.add(verifiedStage);
  }

  const creationEvaluation = evaluateQualification({
    manifest,
    checks: Array.isArray(report.checks) ? report.checks : [],
    environment: isObject(report.environment) ? report.environment : {},
    bindings: isObject(report.bindings) ? report.bindings : {},
    dependencies: dependencyAtCreation,
    at: createdMs ?? options.nowMs,
  });
  if (!creationEvaluation.valid) errors.push(...creationEvaluation.reasons.map((reason) => `creation evaluator: ${reason}`));
  if (report.status_at_creation !== creationEvaluation.status) errors.push('creation status does not match evaluator result');
  if (!sameValue(report.status_reasons, creationEvaluation.reasons)) errors.push('creation status_reasons do not match evaluator result');
  if (!sameValue(report.optional_status, creationEvaluation.optional_status)) errors.push('creation optional_status does not match evaluator result');

  if (errors.length > 0) {
    return {
      valid: false,
      classification: 'invalid',
      computed_status: 'failed',
      reasons: errors,
      errors,
      verified_stages: [...verifiedStages].sort(),
    };
  }

  const currentEvaluation = evaluateQualification({
    manifest,
    checks: report.checks,
    environment: report.environment,
    bindings: report.bindings,
    dependencies: dependencyCurrent,
    at: options.nowMs,
  });
  const staleReasons = [];
  if (expiresMs !== null && options.nowMs > expiresMs) staleReasons.push('report expired');
  if (createdMs !== null && options.nowMs < createdMs - manifest.policy.clock_skew_ms) staleReasons.push('current clock precedes report creation beyond allowed skew');

  if (options.currentBindings !== undefined) {
    if (!isObject(options.currentBindings)) staleReasons.push('current bindings are unavailable');
    else {
      for (const key of manifest.required_bindings) {
        if (!(key in options.currentBindings)) staleReasons.push(`current binding missing: ${key}`);
        else if (options.currentBindings[key] !== report.bindings[key]) staleReasons.push(`current binding drift: ${key}`);
      }
    }
  }

  let computedStatus = currentEvaluation.status;
  let reasons = [...currentEvaluation.reasons];
  if (computedStatus !== 'failed' && staleReasons.length > 0) {
    computedStatus = 'stale';
    reasons = [...staleReasons, ...reasons];
  }
  return {
    valid: true,
    classification: computedStatus === 'stale' ? 'stale' : 'current',
    computed_status: computedStatus,
    reasons,
    errors: [],
    report_hash: report.report_hash,
    report_content_hash: report.report_content_hash,
    verified_stages: [...verifiedStages].sort(),
  };
}

/**
 * @param {unknown} report
 * @param {object} [options]
 * @param {string|number|Date} [options.now]
 * @param {Record<string, unknown>} [options.currentBindings]
 * @param {Array<Record<string, unknown>>|Record<string,Record<string,unknown>>} [options.dependencyReports]
 */
export function verifyReport(report, options = {}) {
  const nowMs = parseTime(options.now ?? Date.now());
  if (nowMs === null) throw new Error('verifyReport now is invalid');
  return verifyInternal(report, {
    nowMs,
    currentBindings: options.currentBindings,
    currentBindingsByStage: undefined,
    reportMap: reportsMap(options.dependencyReports),
  }, new Set());
}

/**
 * Verify one stage and every authoritative dependency through it.
 * @param {string} stageId
 * @param {object} options
 * @param {Record<string,Record<string,unknown>>} options.reportsByStage
 * @param {Record<string,Record<string,unknown>>} [options.currentBindingsByStage]
 * @param {string|number|Date} [options.now]
 */
export function verifyThrough(stageId, { reportsByStage, currentBindingsByStage = {}, now = Date.now() }) {
  const reportMap = reportsMap(reportsByStage);
  const report = reportMap.get(stageId);
  if (!report) {
    return {
      valid: false,
      classification: 'invalid',
      computed_status: 'failed',
      reasons: [`report is missing for ${stageId}`],
      errors: [`report is missing for ${stageId}`],
      verified_stages: [],
    };
  }
  const nowMs = parseTime(now);
  if (nowMs === null) throw new Error('verifyThrough now is invalid');
  return verifyInternal(report, {
    nowMs,
    currentBindings: currentBindingsByStage[stageId],
    currentBindingsByStage,
    reportMap,
  }, new Set());
}
