/** Strict, hash-only import format for evidence captured in a real new Host task. */

import {
  DOMAIN_HOST_IDENTITY,
  DOMAIN_HOST_QUALIFICATION_TRACE,
  hashDomain,
} from './schema/canonical.mjs';

const HASH = /^sha256:[a-f0-9]{64}$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,63}$/;
const HOSTS = new Set(['codex_cli', 'codex_desktop']);

/** @param {unknown} value */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {Record<string,unknown>} value @param {string[]} keys */
function exactKeys(value, keys) {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

/** @param {any} value */
function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/** @param {{product:string,version:string,transport:string}} host */
export function hostIdentityHash(host) {
  return hashDomain(DOMAIN_HOST_IDENTITY, {
    product: host.product,
    version: host.version,
    transport: host.transport,
  });
}

/** @param {Record<string,any>} core */
export function attachHostQualificationTraceHash(core) {
  if (!object(core) || 'trace_hash' in core) throw new Error('host trace core must not contain trace_hash');
  return deepFreeze(structuredClone({
    ...core,
    trace_hash: hashDomain(DOMAIN_HOST_QUALIFICATION_TRACE, core),
  }));
}

/** @param {unknown} value */
export function validateHostQualificationTrace(value) {
  /** @type {string[]} */
  const errors = [];
  if (!object(value)) return { valid: false, errors: ['host trace must be an object'] };
  const trace = /** @type {Record<string,any>} */ (value);
  if (!exactKeys(trace, ['schema_version', 'trace_kind', 'host', 'plugin', 'task', 'observations', 'created_at', 'trace_hash'])) errors.push('host trace has unknown or missing fields');
  if (trace.schema_version !== 1 || trace.trace_kind !== 'codex_host_new_task_v1') errors.push('unsupported host trace schema');

  if (!object(trace.host) || !exactKeys(trace.host, ['product', 'version', 'transport'])) errors.push('host identity is incomplete or contains unknown fields');
  else {
    if (!HOSTS.has(trace.host.product)) errors.push('unknown host product');
    if (typeof trace.host.version !== 'string' || !VERSION.test(trace.host.version) || trace.host.version === 'unknown') errors.push('host version is invalid');
    if (trace.host.transport !== 'stdio') errors.push('host transport is unsupported');
  }

  if (!object(trace.plugin) || !exactKeys(trace.plugin, ['name', 'version', 'installed_artifact_hash', 'cache_artifact_hash', 'marketplace_manifest_hash'])) errors.push('plugin trace identity is incomplete or contains unknown fields');
  else {
    if (trace.plugin.name !== 'claude-delegator' || typeof trace.plugin.version !== 'string' || !VERSION.test(trace.plugin.version)) errors.push('plugin trace identity is invalid');
    for (const key of ['installed_artifact_hash', 'cache_artifact_hash', 'marketplace_manifest_hash']) if (!HASH.test(trace.plugin[key])) errors.push(`${key} is invalid`);
    if (trace.plugin.installed_artifact_hash !== trace.plugin.cache_artifact_hash) errors.push('installed/cache artifact mismatch');
  }

  if (!object(trace.task) || !exactKeys(trace.task, ['new_task', 'task_id_hash', 'started_at'])) errors.push('task trace is incomplete or contains unknown fields');
  else {
    if (trace.task.new_task !== true) errors.push('trace is not from a new task');
    if (!HASH.test(trace.task.task_id_hash)) errors.push('task_id_hash is invalid');
    if (!Number.isFinite(Date.parse(trace.task.started_at))) errors.push('task started_at is invalid');
  }

  const observationKeys = ['setup_status', 'consult_status', 'trigger_trace_hash', 'non_trigger_trace_hash', 'path_matrix_hash', 'lifecycle_trace_hash', 'residual_processes', 'host_matrix_hash', 'restart_trace_hash'];
  if (!object(trace.observations) || !exactKeys(trace.observations, observationKeys)) errors.push('host observations are incomplete or contain unknown fields');
  else {
    if (trace.observations.setup_status !== 'completed' || trace.observations.consult_status !== 'completed') errors.push('setup/consult observation is incomplete');
    for (const key of observationKeys.filter((key) => key.endsWith('_hash'))) if (!HASH.test(trace.observations[key])) errors.push(`${key} is invalid`);
    if (trace.observations.residual_processes !== 0) errors.push('host trace has residual processes');
  }
  const created = Date.parse(trace.created_at);
  const started = Date.parse(trace.task?.started_at);
  if (!Number.isFinite(created) || (Number.isFinite(started) && (created < started || created - started > 86_400_000))) errors.push('host trace time range is invalid');
  if (!HASH.test(trace.trace_hash)) errors.push('trace_hash is invalid');
  else {
    const { trace_hash: _traceHash, ...core } = trace;
    try {
      if (hashDomain(DOMAIN_HOST_QUALIFICATION_TRACE, core) !== trace.trace_hash) errors.push('trace_hash mismatch');
    } catch { errors.push('host trace is not canonical JSON'); }
  }
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors: [], trace: deepFreeze(structuredClone(trace)) };
}
