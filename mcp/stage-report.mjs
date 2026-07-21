/**
 * Stage report writer v2.1.
 *
 * Required checks, dependencies, bindings and policy are loaded from the
 * authoritative stage manifest. Callers submit observations; they never
 * select status or merge arbitrary metadata into the report core.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, resolve } from 'node:path';

import {
  DOMAIN_ENVIRONMENT,
  HASH_ALGORITHM,
  canonicalJson,
  canonicalize,
  hashDomain,
} from './schema/canonical.mjs';
import { loadQualificationManifest } from './qualification-manifest.mjs';
import { evaluateQualification } from './report-evaluator.mjs';
import { verifyReport } from './report-verifier.mjs';
import {
  REPORT_EVALUATOR_VERSION,
  REPORT_SCHEMA_VERSION,
  attachReportHashes,
  normalizeCheck,
  normalizeRunner,
} from './report-record.mjs';
import { isSecretLike } from './secret-canary.mjs';

const WRITER_OPTIONS = new Set([
  'stageId',
  'outDir',
  'env',
  'runner',
  'bindings',
  'dependencyReports',
  'now',
]);

/** @param {unknown} value @returns {number|null} */
function parseNow(value) {
  if (value === undefined) return null;
  const parsed = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(parsed)) throw new Error('now must be a valid date/time');
  return parsed;
}

function defaultRunner() {
  const entrypoint = process.argv[1];
  let bytes;
  try {
    bytes = entrypoint && existsSync(entrypoint) ? readFileSync(entrypoint) : Buffer.from(process.execPath, 'utf8');
  } catch {
    bytes = Buffer.from(process.execPath, 'utf8');
  }
  return {
    id: entrypoint ? basename(entrypoint) : 'node-process',
    version: process.version,
    entrypoint_hash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

/** @param {unknown} bindings @returns {Record<string,any>} */
function normalizeBindings(bindings) {
  if (bindings === null || typeof bindings !== 'object' || Array.isArray(bindings)) throw new Error('bindings must be an object');
  if (isSecretLike(bindings)) throw new Error('bindings contain secret-like content');
  return /** @type {Record<string, unknown>} */ (canonicalize(bindings));
}

/** @param {any} value @returns {any} */
function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/** @param {string} path @param {unknown} value */
function atomicWriteJson(path, value) {
  const directory = resolve(path, '..');
  const temporary = resolve(directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  /** @type {number|undefined} */
  let fd;
  /** @type {number|undefined} */
  let directoryFd;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, `${canonicalJson(value)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    try {
      directoryFd = openSync(directory, 'r');
      fsyncSync(directoryFd);
    } finally {
      if (directoryFd !== undefined) closeSync(directoryFd);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * @param {Record<string, any>} options
 */
export function createReportWriter(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('writer options must be an object');
  for (const key of Object.keys(options)) {
    if (!WRITER_OPTIONS.has(key)) throw new Error(`unsupported caller-controlled writer option: ${key}`);
  }
  const stageId = options.stageId;
  const outDir = options.outDir;
  if (typeof stageId !== 'string' || stageId.length === 0) throw new Error('stageId is required');
  if (typeof outDir !== 'string' || outDir.length === 0) throw new Error('outDir is required');

  const { manifest, manifest_hash: manifestHash } = loadQualificationManifest(stageId);
  const environment = buildEnvironmentFingerprint(
    /** @type {Record<string, unknown>} */ (options.env ?? {}),
  );
  const runner = normalizeRunner(
    /** @type {Record<string, unknown>} */ (options.runner ?? defaultRunner()),
  );
  const bindings = normalizeBindings(
    /** @type {Record<string, unknown>} */ (options.bindings ?? {}),
  );
  const dependencyReports = /** @type {Record<string,any>[]} */ (Array.isArray(options.dependencyReports) ? options.dependencyReports : []);
  if (options.dependencyReports !== undefined && !Array.isArray(options.dependencyReports)) throw new Error('dependencyReports must be an array');

  mkdirSync(outDir, { recursive: true });
  const fixedNow = parseNow(options.now);
  const clock = fixedNow === null ? () => Date.now() : () => fixedNow;
  const writerStartedMs = clock();
  const definitions = new Map(/** @type {Array<[string,Record<string,any>]>} */ ([
    ...manifest.required_checks,
    ...manifest.optional_checks,
  ].map((definition) => [definition.id, definition])));
  /** @type {Record<string,any>[]} */
  const checks = [];
  const seenIds = new Set();
  let finalized = false;

  return {
    /** @param {Record<string, any>} rawCheck */
    addCheck(rawCheck) {
      if (finalized) throw new Error('report writer is already finalized');
      if (!rawCheck || typeof rawCheck !== 'object' || Array.isArray(rawCheck)) throw new Error('check result must be an object');
      const id = rawCheck.id;
      if (typeof id !== 'string' || !definitions.has(id)) throw new Error(`unknown check id for ${stageId}: ${String(id)}`);
      if (seenIds.has(id)) throw new Error(`duplicate check id: ${id}`);
      const check = normalizeCheck({
        input: rawCheck,
        definition: /** @type {Record<string,any>} */ (definitions.get(id)),
        runner,
        nowMs: clock(),
      });
      seenIds.add(id);
      checks.push(check);
    },

    /** Caller arguments are forbidden; status is always evaluator-computed. */
    /** @param {unknown} [callerOptions] */
    async finalize(callerOptions) {
      if (callerOptions !== undefined) throw new Error('finalize does not accept caller status or arguments');
      if (finalized) throw new Error('report writer is already finalized');
      finalized = true;

      const createdMs = clock();
      /** @type {Record<string,any>[]} */
      const dependencyVerifications = [];
      /** @type {Record<string,any>[]} */
      const dependencyRefs = [];
      for (const dependency of manifest.dependencies) {
        const dependencyReport = dependencyReports.find((candidate) => candidate?.stage_id === dependency.stage_id);
        if (!dependencyReport) continue;
        const verification = verifyReport(dependencyReport, {
          now: createdMs,
          dependencyReports,
        });
        if (!verification.valid) {
          throw new Error(`dependency report is invalid for ${dependency.stage_id}: ${verification.errors.join('; ')}`);
        }
        dependencyVerifications.push({
          stage_id: dependency.stage_id,
          valid: true,
          computed_status: verification.computed_status,
        });
        dependencyRefs.push({
          stage_id: dependency.stage_id,
          report_hash: dependencyReport.report_hash,
          report_content_hash: dependencyReport.report_content_hash,
          qualification_manifest_hash: dependencyReport.qualification_manifest_hash,
          status_at_creation: dependencyReport.status_at_creation,
          expires_at: dependencyReport.expires_at,
        });
      }
      const evaluation = evaluateQualification({
        manifest,
        checks,
        environment,
        bindings,
        dependencies: dependencyVerifications,
        at: createdMs,
      });
      const createdAt = new Date(createdMs).toISOString();
      const expiresAt = new Date(createdMs + manifest.policy.max_age_ms).toISOString();
      /** @type {Record<string,any>} */
      const unsignedReport = {
        schema_version: REPORT_SCHEMA_VERSION,
        evaluator_version: REPORT_EVALUATOR_VERSION,
        hash_algorithm: HASH_ALGORITHM,
        stage_id: stageId,
        stage_version: manifest.stage_version,
        qualification_manifest_hash: manifestHash,
        status: evaluation.status,
        status_at_creation: evaluation.status,
        status_reasons: evaluation.reasons,
        optional_status: evaluation.optional_status,
        environment,
        bindings,
        dependencies: dependencyRefs,
        checks,
        created_at: createdAt,
        expires_at: expiresAt,
        duration_ms: Math.max(0, createdMs - writerStartedMs),
      };
      if (isSecretLike(unsignedReport)) throw new Error('final report contains secret-like content');
      const report = attachReportHashes(unsignedReport);
      const filePath = resolve(outDir, `${stageId}-report.json`);
      atomicWriteJson(filePath, report);
      const immutableReport = deepFreeze(structuredClone(report));
      return deepFreeze({ report: immutableReport, file_path: filePath });
    },
  };
}

/** @param {Record<string, unknown>} [env] */
export function buildEnvironmentFingerprint(env = {}) {
  const facts = {
    os: process.platform,
    arch: process.arch,
    node_version: process.version,
    claude_version: env.claudeVersion ?? process.env.CLAUDE_VERSION ?? 'unknown',
    shell: process.env.SHELL ?? 'unknown',
    ci: Boolean(process.env.CI),
    host_id: env.hostId ?? 'local',
    runtime_profile: env.runtimeProfile ?? 'stateless-r1',
  };
  return {
    ...facts,
    fingerprint: hashDomain(DOMAIN_ENVIRONMENT, facts),
  };
}
