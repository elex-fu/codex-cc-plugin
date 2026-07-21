/**
 * Pure qualification status evaluator.
 *
 * It consumes an already-normalized check set and an authoritative manifest.
 * It performs no filesystem writes and never accepts a caller-selected status.
 */

import { isSha256, validateQualificationManifest } from './qualification-manifest.mjs';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function nonEmptyObject(value) {
  return isObject(value) && Object.keys(value).length > 0;
}

/** @param {unknown} runner @returns {boolean} */
function validRunner(runner) {
  return isObject(runner)
    && typeof runner.id === 'string' && runner.id.length > 0
    && typeof runner.version === 'string' && runner.version.length > 0
    && isSha256(runner.entrypoint_hash);
}

/** @param {Record<string, any>} check @param {Record<string, any>} definition @returns {string[]} */
function validateCheckMetadata(check, definition) {
  const reasons = [];
  const started = Date.parse(check.started_at);
  const finished = Date.parse(check.finished_at);
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) {
    reasons.push(`${check.id}: invalid execution timestamps`);
  }
  if (!Number.isSafeInteger(check.duration_ms) || check.duration_ms < 0) {
    reasons.push(`${check.id}: invalid duration_ms`);
  } else if (Number.isFinite(started) && Number.isFinite(finished) && Math.abs((finished - started) - check.duration_ms) > 1) {
    reasons.push(`${check.id}: duration_ms does not match timestamps`);
  }
  if (!validRunner(check.runner)) reasons.push(`${check.id}: runner identity is incomplete`);
  if (definition.fixture_required && !isSha256(check.fixture_hash)) reasons.push(`${check.id}: fixture_hash is required`);
  if (check.evidence !== undefined && !isSha256(check.evidence_hash)) reasons.push(`${check.id}: evidence_hash is required when evidence is present`);
  return reasons;
}

/**
 * Compute the current status from fixed manifest requirements and normalized
 * observations. Invalid structure is returned as valid=false/status=failed.
 *
 * @param {object} input
 * @param {any} input.manifest
 * @param {Array<Record<string, unknown>>} input.checks
 * @param {Record<string, unknown>} input.environment
 * @param {Record<string, unknown>} input.bindings
 * @param {Array<Record<string, unknown>>} input.dependencies
 * @param {string|number|Date} input.at
 * @returns {{valid:boolean,status:'qualified'|'provisional'|'failed'|'stale',reasons:string[],optional_status:Record<string,string>}}
 */
export function evaluateQualification({ manifest, checks, environment, bindings, dependencies, at }) {
  const spec = /** @type {any} */ (manifest);
  const structural = [];
  const failed = [];
  const stale = [];
  const provisional = [];
  /** @type {Record<string,string>} */
  const optionalStatus = {};

  const manifestValidation = validateQualificationManifest(manifest);
  structural.push(...manifestValidation.errors.map((error) => `manifest: ${error}`));
  if (!Array.isArray(checks)) structural.push('checks must be an array');
  if (!isObject(environment)) structural.push('environment must be an object');
  if (!isObject(bindings)) structural.push('bindings must be an object');
  if (!Array.isArray(dependencies)) structural.push('dependencies must be an array');
  const evaluationTime = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(String(at));
  if (!Number.isFinite(evaluationTime)) structural.push('evaluation time is invalid');
  if (structural.length > 0) return { valid: false, status: 'failed', reasons: structural, optional_status: optionalStatus };

  const requiredList = /** @type {Record<string,any>[]} */ (spec.required_checks);
  const optionalList = /** @type {Record<string,any>[]} */ (spec.optional_checks);
  const requiredDefinitions = new Map(/** @type {Array<[string,Record<string,any>]>} */ (requiredList.map((definition) => [definition.id, definition])));
  const optionalDefinitions = new Map(/** @type {Array<[string,Record<string,any>]>} */ (optionalList.map((definition) => [definition.id, definition])));
  const allowedChecks = new Map([...requiredDefinitions, ...optionalDefinitions]);
  /** @type {Map<string,Record<string,any>>} */
  const checksById = new Map();
  for (const check of checks) {
    if (!isObject(check) || typeof check.id !== 'string') {
      structural.push('check must be an object with a string id');
      continue;
    }
    if (!allowedChecks.has(check.id)) {
      structural.push(`unknown check id: ${String(check.id)}`);
      continue;
    }
    if (checksById.has(check.id)) {
      structural.push(`duplicate check id: ${check.id}`);
      continue;
    }
    if (typeof check.status !== 'string' || !['passed', 'failed', 'skipped'].includes(check.status)) {
      structural.push(`${check.id}: invalid check status`);
      continue;
    }
    const definition = /** @type {Record<string,any>} */ (allowedChecks.get(check.id));
    const metadataReasons = validateCheckMetadata(check, definition);
    if (metadataReasons.length > 0) provisional.push(...metadataReasons);
    if ((check.status === 'failed' || check.status === 'skipped') && (typeof check.reason !== 'string' || check.reason.length === 0)) {
      structural.push(`${check.id}: ${check.status} check requires a reason`);
    }
    checksById.set(check.id, check);
    if (optionalDefinitions.has(check.id)) optionalStatus[check.id] = String(check.status);
  }
  if (structural.length > 0) return { valid: false, status: 'failed', reasons: structural, optional_status: optionalStatus };

  for (const [id, definition] of requiredDefinitions) {
    const check = checksById.get(id);
    if (!check) {
      provisional.push(`missing required check: ${id}`);
      continue;
    }
    if (check.status === 'failed') {
      failed.push(`required check failed: ${id}`);
      continue;
    }
    if (check.status === 'skipped') {
      provisional.push(`required check skipped: ${id}`);
      continue;
    }
    if (definition.evidence_required) {
      if (!nonEmptyObject(check.evidence)) {
        provisional.push(`${id}: required evidence is missing or empty`);
      } else {
        for (const key of definition.evidence_keys) {
          if (!(key in check.evidence)) provisional.push(`${id}: required evidence key is missing: ${key}`);
        }
      }
      if (!isSha256(check.evidence_hash)) provisional.push(`${id}: evidence_hash is missing`);
    }
    if (definition.fixture_required && !isSha256(check.fixture_hash)) provisional.push(`${id}: fixture_hash is missing`);
  }

  const allowedBindings = new Set(/** @type {string[]} */ ([...spec.required_bindings, ...spec.optional_bindings]));
  for (const [key, value] of Object.entries(bindings)) {
    if (!allowedBindings.has(key)) structural.push(`unknown binding: ${key}`);
    else if (!isSha256(value)) structural.push(`binding is not sha256: ${key}`);
  }
  for (const key of /** @type {string[]} */ (spec.required_bindings)) {
    if (!(key in bindings)) provisional.push(`missing required binding: ${key}`);
  }

  const policyDimensions = /** @type {Array<[string,string]>} */ ([
    ['os', 'allowed_os'],
    ['arch', 'allowed_arch'],
    ['host_id', 'allowed_hosts'],
    ['runtime_profile', 'allowed_runtime_profiles'],
  ]);
  for (const [environmentKey, policyKey] of policyDimensions) {
    if (!spec.policy[policyKey].includes(environment[environmentKey])) {
      provisional.push(`environment ${environmentKey} is not allowed: ${String(environment[environmentKey])}`);
    }
  }

  const dependencyList = /** @type {Record<string,any>[]} */ (spec.dependencies);
  const requiredDependencies = new Map(/** @type {Array<[string,Record<string,any>]>} */ (dependencyList.map((dependency) => [dependency.stage_id, dependency])));
  /** @type {Map<string,Record<string,any>>} */
  const dependenciesByStage = new Map();
  for (const dependency of dependencies) {
    if (!isObject(dependency) || typeof dependency.stage_id !== 'string') {
      structural.push('dependency verification must include stage_id');
      continue;
    }
    if (!requiredDependencies.has(dependency.stage_id)) {
      structural.push(`unknown dependency verification: ${dependency.stage_id}`);
      continue;
    }
    if (dependenciesByStage.has(dependency.stage_id)) {
      structural.push(`duplicate dependency verification: ${dependency.stage_id}`);
      continue;
    }
    dependenciesByStage.set(dependency.stage_id, dependency);
  }
  for (const stageId of requiredDependencies.keys()) {
    const dependency = dependenciesByStage.get(stageId);
    if (!dependency) {
      provisional.push(`missing dependency report: ${stageId}`);
      continue;
    }
    if (dependency.valid !== true) {
      failed.push(`dependency report is invalid: ${stageId}`);
      continue;
    }
    if (dependency.computed_status === 'failed') failed.push(`dependency failed: ${stageId}`);
    else if (dependency.computed_status === 'stale') stale.push(`dependency is stale: ${stageId}`);
    else if (dependency.computed_status !== 'qualified') provisional.push(`dependency is not qualified: ${stageId}`);
  }

  if (structural.length > 0) return { valid: false, status: 'failed', reasons: structural, optional_status: optionalStatus };
  if (failed.length > 0) return { valid: true, status: 'failed', reasons: failed, optional_status: optionalStatus };
  if (stale.length > 0) return { valid: true, status: 'stale', reasons: stale, optional_status: optionalStatus };
  if (provisional.length > 0) return { valid: true, status: 'provisional', reasons: provisional, optional_status: optionalStatus };
  return { valid: true, status: 'qualified', reasons: [], optional_status: optionalStatus };
}
