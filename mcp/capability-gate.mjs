/** Runtime authorization decision for the sealed Claude consult capability. */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { relative, resolve, sep } from 'node:path';

import { deriveCurrentBindings } from './capability-bindings.mjs';
import { verifyThrough } from './report-verifier.mjs';

const STAGES = Object.freeze(['S0', 'S1', 'S2']);
const VALID_HOSTS = new Set(['local', 'codex_cli', 'codex_desktop']);
const VALID_PROFILES = new Set(['stateless-r1']);

class ReportLoadError extends Error {
  /** @param {'REPORT_MISSING'|'REPORT_INVALID'} reasonCode */
  constructor(reasonCode) {
    super(reasonCode);
    this.reasonCode = reasonCode;
  }
}

/** @param {string} realRoot @param {string} candidate */
function assertInside(realRoot, candidate) {
  const rel = relative(realRoot, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('/')) throw new ReportLoadError('REPORT_INVALID');
}

/** @param {import('node:fs').Stats} before @param {import('node:fs').Stats} after */
function sameFileState(before, after) {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs;
}

/** @param {string} realRoot @param {string} stageId */
function readStableReport(realRoot, stageId) {
  const stageDirectory = resolve(realRoot, stageId);
  const path = resolve(stageDirectory, `${stageId}-report.json`);
  assertInside(realRoot, path);
  try {
    const directoryStat = lstatSync(stageDirectory);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) throw new ReportLoadError('REPORT_INVALID');
  } catch (error) {
    if (error instanceof ReportLoadError) throw error;
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') throw new ReportLoadError('REPORT_MISSING');
    throw new ReportLoadError('REPORT_INVALID');
  }

  let pathStat;
  try {
    pathStat = lstatSync(path);
  } catch (error) {
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') throw new ReportLoadError('REPORT_MISSING');
    throw new ReportLoadError('REPORT_INVALID');
  }
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) throw new ReportLoadError('REPORT_INVALID');

  /** @type {number|undefined} */
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile() || !sameFileState(pathStat, before)) throw new ReportLoadError('REPORT_INVALID');
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    if (!sameFileState(before, after) || bytes.length !== before.size) throw new ReportLoadError('REPORT_INVALID');
    const value = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReportLoadError('REPORT_INVALID');
    return /** @type {Record<string,unknown>} */ (value);
  } catch (error) {
    if (error instanceof ReportLoadError) throw error;
    throw new ReportLoadError('REPORT_INVALID');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** @param {unknown} now */
function evaluationTime(now) {
  const value = now === undefined
    ? Date.now()
    : now instanceof Date
      ? now.getTime()
      : typeof now === 'number'
        ? now
        : Date.parse(String(now));
  if (!Number.isFinite(value)) throw new Error('invalid capability evaluation time');
  return /** @type {number} */ (value);
}

/**
 * @param {string} reasonCode
 * @param {number} nowMs
 * @param {{computedStatus?:string,verifiedStages?:string[],reportHash?:unknown}} [details]
 */
function denied(reasonCode, nowMs, details = {}) {
  return Object.freeze({
    available: false,
    reason_code: reasonCode,
    computed_status: details.computedStatus ?? 'failed',
    verified_stages: Object.freeze([...(details.verifiedStages ?? [])]),
    report_hash: typeof details.reportHash === 'string' ? details.reportHash : null,
    evaluated_at: new Date(nowMs).toISOString(),
  });
}

/**
 * Re-evaluate the complete capability state. No result is an authorization
 * ticket for a later call; callers must invoke this immediately before use.
 *
 * @param {{reportsRoot:string,pluginRoot:string,hostId:string,runtimeProfile:string,claudeExecutable:string,allowedRoots?:string[],workspacePolicy?:{version:string,mode:string,configured_roots:readonly string[]},now?:string|number|Date,signal?:AbortSignal}} config
 * @param {{bindingProvider?:typeof deriveCurrentBindings}} [deps]
 */
export async function evaluateCapability(config, { bindingProvider = deriveCurrentBindings } = {}) {
  config?.signal?.throwIfAborted();
  const nowMs = evaluationTime(config?.now);
  if (!config || typeof config.reportsRoot !== 'string' || config.reportsRoot.length === 0) {
    return denied('REPORT_MISSING', nowMs);
  }

  let realRoot;
  /** @type {Record<string,Record<string,unknown>>} */
  const reportsByStage = {};
  try {
    realRoot = realpathSync(config.reportsRoot);
    const rootStat = lstatSync(realRoot);
    if (!rootStat.isDirectory()) return denied('REPORT_INVALID', nowMs);
    for (const stageId of STAGES) reportsByStage[stageId] = readStableReport(realRoot, stageId);
  } catch (error) {
    if (error instanceof ReportLoadError) return denied(error.reasonCode, nowMs);
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') return denied('REPORT_MISSING', nowMs);
    return denied('REPORT_INVALID', nowMs);
  }

  if (!VALID_HOSTS.has(config.hostId) || !VALID_PROFILES.has(config.runtimeProfile)) {
    return denied('HOST_PROFILE_MISMATCH', nowMs);
  }

  let bindingResult;
  try {
    bindingResult = await bindingProvider({
      pluginRoot: config.pluginRoot,
      claudeExecutable: config.claudeExecutable,
      ...(config.workspacePolicy ? { workspacePolicy: config.workspacePolicy } : { allowedRoots: config.allowedRoots }),
      signal: config.signal,
    });
    if (!bindingResult || typeof bindingResult !== 'object' || !bindingResult.by_stage) throw new Error('binding result is incomplete');
  } catch {
    return denied('BINDING_UNAVAILABLE', nowMs);
  }

  const verification = verifyThrough('S2', {
    reportsByStage,
    currentBindingsByStage: bindingResult.by_stage,
    now: nowMs,
  });
  const details = {
    computedStatus: verification.computed_status,
    verifiedStages: verification.verified_stages,
    reportHash: verification.report_hash ?? reportsByStage.S2?.report_hash,
  };
  if (!verification.valid) return denied('REPORT_INVALID', nowMs, details);
  if (verification.computed_status === 'stale') return denied('REPORT_STALE', nowMs, details);
  if (verification.computed_status !== 'qualified') return denied('REPORT_NOT_QUALIFIED', nowMs, details);

  const environmentsMatch = STAGES.every((stageId) => {
    const environment = reportsByStage[stageId]?.environment;
    if (!environment || typeof environment !== 'object' || Array.isArray(environment)) return false;
    const facts = /** @type {Record<string,unknown>} */ (environment);
    return facts.host_id === config.hostId && facts.runtime_profile === config.runtimeProfile;
  });
  if (!environmentsMatch) return denied('HOST_PROFILE_MISMATCH', nowMs, details);

  return Object.freeze({
    available: true,
    reason_code: 'QUALIFIED',
    computed_status: 'qualified',
    verified_stages: Object.freeze([...verification.verified_stages]),
    report_hash: typeof details.reportHash === 'string' ? details.reportHash : null,
    evaluated_at: new Date(nowMs).toISOString(),
  });
}
