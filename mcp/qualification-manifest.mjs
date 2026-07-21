/**
 * Authoritative qualification manifest loader and validator.
 *
 * Production callers select a manifest only by a strict stage ID. There is no
 * public path/root override: replacing the manifest would replace the trust
 * root and make internally-computed status meaningless.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DOMAIN_QUALIFICATION_MANIFEST,
  hashDomain,
} from './schema/canonical.mjs';

export const QUALIFICATION_MANIFEST_SCHEMA_VERSION = 1;
const here = dirname(fileURLToPath(import.meta.url));
const authoritativeRoot = resolve(here, '..', 'qualification', 'stages');
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

/** @typedef {{id:string,evidence_required:boolean,fixture_required:boolean,evidence_keys:string[]}} QualificationCheck */
/** @typedef {{stage_id:string,required_status:'qualified'}} QualificationDependency */
/** @typedef {{max_age_ms:number,clock_skew_ms:number,allowed_os:string[],allowed_arch:string[],allowed_hosts:string[],allowed_runtime_profiles:string[]}} QualificationPolicy */
/** @typedef {{schema_version:number,stage_id:string,stage_version:number,required_checks:QualificationCheck[],optional_checks:QualificationCheck[],dependencies:QualificationDependency[],required_bindings:string[],optional_bindings:string[],policy:QualificationPolicy}} QualificationManifest */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {boolean} */
function stringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);
}

/**
 * @param {unknown} manifest
 * @returns {{valid:boolean, errors:string[]}}
 */
export function validateQualificationManifest(manifest) {
  const errors = [];
  if (!isObject(manifest)) return { valid: false, errors: ['qualification manifest must be an object'] };
  if (manifest.schema_version !== QUALIFICATION_MANIFEST_SCHEMA_VERSION) errors.push('unsupported qualification manifest schema_version');
  if (typeof manifest.stage_id !== 'string' || !/^S\d+$/.test(manifest.stage_id)) errors.push('stage_id must match S<number>');
  if (!Number.isSafeInteger(manifest.stage_version) || Number(manifest.stage_version) <= 0) errors.push('stage_version must be a positive integer');

  const stageId = typeof manifest.stage_id === 'string' ? manifest.stage_id : 'INVALID';
  const required = /** @type {unknown[]} */ (Array.isArray(manifest.required_checks) ? manifest.required_checks : []);
  const optional = /** @type {unknown[]} */ (Array.isArray(manifest.optional_checks) ? manifest.optional_checks : []);
  if (!Array.isArray(manifest.required_checks) || required.length === 0) errors.push('required_checks must be a non-empty array');
  if (!Array.isArray(manifest.optional_checks)) errors.push('optional_checks must be an array');
  const seenChecks = new Set();
  for (const [kind, checks] of /** @type {Array<[string,unknown[]]>} */ ([['required', required], ['optional', optional]])) {
    for (const check of checks) {
      if (!isObject(check)) {
        errors.push(`${kind} check must be an object`);
        continue;
      }
      if (typeof check.id !== 'string' || !new RegExp(`^V-${stageId}-\\d{2}$`).test(check.id)) {
        errors.push(`${kind} check id does not belong to ${stageId}: ${String(check.id)}`);
      }
      if (seenChecks.has(check.id)) errors.push(`duplicate check id: ${String(check.id)}`);
      seenChecks.add(check.id);
      if (typeof check.evidence_required !== 'boolean') errors.push(`${String(check.id)} evidence_required must be boolean`);
      if (typeof check.fixture_required !== 'boolean') errors.push(`${String(check.id)} fixture_required must be boolean`);
      if (!stringArray(check.evidence_keys) && !Array.isArray(check.evidence_keys)) {
        errors.push(`${String(check.id)} evidence_keys must be a string array`);
      }
      if (Array.isArray(check.evidence_keys)) {
        if (new Set(check.evidence_keys).size !== check.evidence_keys.length) errors.push(`${String(check.id)} evidence_keys contains duplicates`);
        if (check.evidence_required === true && check.evidence_keys.length === 0) errors.push(`${String(check.id)} requires at least one evidence key`);
      }
    }
  }

  const dependencies = /** @type {unknown[]} */ (Array.isArray(manifest.dependencies) ? manifest.dependencies : []);
  if (!Array.isArray(manifest.dependencies)) errors.push('dependencies must be an array');
  const seenDependencies = new Set();
  for (const dependency of dependencies) {
    if (!isObject(dependency) || typeof dependency.stage_id !== 'string' || !/^S\d+$/.test(dependency.stage_id)) {
      errors.push('dependency stage_id must match S<number>');
      continue;
    }
    if (dependency.stage_id === stageId) errors.push(`stage ${stageId} cannot depend on itself`);
    if (dependency.required_status !== 'qualified') errors.push(`dependency ${dependency.stage_id} must require qualified status`);
    if (seenDependencies.has(dependency.stage_id)) errors.push(`duplicate dependency: ${dependency.stage_id}`);
    seenDependencies.add(dependency.stage_id);
  }

  const requiredBindings = /** @type {unknown[]} */ (Array.isArray(manifest.required_bindings) ? manifest.required_bindings : []);
  const optionalBindings = /** @type {unknown[]} */ (Array.isArray(manifest.optional_bindings) ? manifest.optional_bindings : []);
  if (!stringArray(manifest.required_bindings)) errors.push('required_bindings must be a non-empty string array');
  if (!Array.isArray(manifest.optional_bindings) || !manifest.optional_bindings.every((item) => typeof item === 'string')) errors.push('optional_bindings must be a string array');
  const seenBindings = new Set();
  for (const binding of [...requiredBindings, ...optionalBindings]) {
    if (typeof binding !== 'string') {
      errors.push(`invalid binding name: ${String(binding)}`);
      continue;
    }
    if (!/^[a-z][a-z0-9_]*_hash$/.test(binding)) errors.push(`invalid binding name: ${String(binding)}`);
    if (seenBindings.has(binding)) errors.push(`duplicate binding name: ${String(binding)}`);
    seenBindings.add(binding);
  }

  const policy = manifest.policy;
  if (!isObject(policy)) {
    errors.push('policy must be an object');
  } else {
    if (!Number.isSafeInteger(policy.max_age_ms) || Number(policy.max_age_ms) <= 0 || Number(policy.max_age_ms) > 31_536_000_000) {
      errors.push('policy.max_age_ms must be between 1 and 365 days');
    }
    if (!Number.isSafeInteger(policy.clock_skew_ms) || Number(policy.clock_skew_ms) < 0 || Number(policy.clock_skew_ms) > 3_600_000) {
      errors.push('policy.clock_skew_ms must be between 0 and 1 hour');
    }
    for (const key of ['allowed_os', 'allowed_arch', 'allowed_hosts', 'allowed_runtime_profiles']) {
      if (!stringArray(policy[key])) errors.push(`policy.${key} must be a non-empty string array`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/** @param {Record<string, unknown>|QualificationManifest} manifest @returns {string} */
export function hashQualificationManifest(manifest) {
  return hashDomain(DOMAIN_QUALIFICATION_MANIFEST, manifest);
}

/** @param {any} value @returns {any} */
function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/**
 * Load one authoritative stage manifest by strict stage ID.
 * @param {string} stageId
 * @returns {{manifest:QualificationManifest,manifest_hash:string}}
 */
export function loadQualificationManifest(stageId) {
  if (typeof stageId !== 'string' || !/^S\d+$/.test(stageId)) {
    throw new Error(`invalid qualification stage id: ${String(stageId)}`);
  }
  const path = resolve(authoritativeRoot, stageId, 'qualification-manifest.json');
  /** @type {unknown} */
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`qualification manifest not found or invalid for ${stageId}: ${(/** @type {Error} */ (error)).message}`);
  }
  const validation = validateQualificationManifest(manifest);
  if (!validation.valid) throw new Error(`invalid qualification manifest for ${stageId}: ${validation.errors.join('; ')}`);
  const typedManifest = /** @type {QualificationManifest} */ (manifest);
  if (typedManifest.stage_id !== stageId) throw new Error(`qualification manifest stage mismatch: requested ${stageId}, found ${String(typedManifest.stage_id)}`);
  const frozen = /** @type {QualificationManifest} */ (deepFreeze(typedManifest));
  return { manifest: frozen, manifest_hash: hashQualificationManifest(frozen) };
}

/**
 * Validate the dependency DAG for a manifest set.
 * @param {QualificationManifest[]} manifests
 * @returns {{valid:boolean,errors:string[]}}
 */
export function validateQualificationGraph(manifests) {
  const errors = [];
  const byStage = new Map();
  for (const manifest of manifests) {
    const validation = validateQualificationManifest(manifest);
    errors.push(...validation.errors.map((error) => `${String(manifest?.stage_id ?? 'unknown')}: ${error}`));
    if (byStage.has(manifest.stage_id)) errors.push(`duplicate stage manifest: ${String(manifest.stage_id)}`);
    byStage.set(manifest.stage_id, manifest);
  }

  for (const manifest of manifests) {
    const currentNumber = Number(String(manifest.stage_id).slice(1));
    for (const dependency of manifest.dependencies ?? []) {
      if (!byStage.has(dependency.stage_id)) errors.push(`${String(manifest.stage_id)} dependency is missing: ${dependency.stage_id}`);
      const dependencyNumber = Number(String(dependency.stage_id).slice(1));
      if (Number.isFinite(currentNumber) && Number.isFinite(dependencyNumber) && dependencyNumber >= currentNumber) {
        errors.push(`${String(manifest.stage_id)} dependency must be an earlier stage: ${dependency.stage_id}`);
      }
    }
  }

  const visiting = new Set();
  const visited = new Set();
  /** @param {string} stageId @param {string[]} path */
  function visit(stageId, path = []) {
    if (visiting.has(stageId)) {
      errors.push(`qualification dependency cycle: ${[...path, stageId].join(' -> ')}`);
      return;
    }
    if (visited.has(stageId)) return;
    visiting.add(stageId);
    const manifest = byStage.get(stageId);
    for (const dependency of manifest?.dependencies ?? []) visit(dependency.stage_id, [...path, stageId]);
    visiting.delete(stageId);
    visited.add(stageId);
  }
  for (const stageId of byStage.keys()) visit(stageId);

  return { valid: errors.length === 0, errors };
}

/** @param {unknown} value @returns {value is string} */
export function isSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}
