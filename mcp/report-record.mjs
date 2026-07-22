/** Report check normalization and v2.1 hash construction. */

import {
  DOMAIN_CHECK_EVIDENCE,
  DOMAIN_REPORT_CONTENT,
  DOMAIN_REPORT_IDENTITY,
  HASH_ALGORITHM,
  canonicalJson,
  canonicalize,
  hashDomain,
} from './schema/canonical.mjs';
import { isSha256 } from './qualification-manifest.mjs';
import { isSecretLike } from './secret-canary.mjs';
import { validateProbeReceipt } from './schema/probe-receipt.mjs';

export const REPORT_SCHEMA_VERSION = 2;
export const REPORT_EVALUATOR_VERSION = 2;
export const REPORT_HASH_ALGORITHM = HASH_ALGORITHM;
export const MAX_EVIDENCE_BYTES = 16_384;

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {Record<string, unknown>} value @param {Set<string>} allowed @param {string} label */
function rejectUnknownKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${label}: unknown field ${key}`);
  }
}

/** @param {unknown} runner @returns {Record<string,any>} */
export function normalizeRunner(runner) {
  if (!isObject(runner)) throw new Error('runner identity is required');
  rejectUnknownKeys(runner, new Set(['id', 'version', 'entrypoint_hash']), 'runner');
  if (typeof runner.id !== 'string' || runner.id.length === 0) throw new Error('runner.id is required');
  if (typeof runner.version !== 'string' || runner.version.length === 0) throw new Error('runner.version is required');
  if (!isSha256(runner.entrypoint_hash)) throw new Error('runner.entrypoint_hash must be sha256');
  if (isSecretLike(runner)) throw new Error('runner identity contains secret-like content');
  return /** @type {Record<string, unknown>} */ (canonicalize(runner));
}

/**
 * @param {object} options
 * @param {Record<string, any>} options.input
 * @param {Record<string, any>} options.definition
 * @param {Record<string, any>} options.runner
 * @param {number} options.nowMs
 */
export function normalizeCheck({ input, definition, runner, nowMs }) {
  if (!isObject(input)) throw new Error('check result must be an object');
  rejectUnknownKeys(
    input,
    new Set(['id', 'status', 'reason', 'evidence', 'fixtureHash', 'startedAt', 'finishedAt', 'receipt']),
    'check result',
  );
  if (input.id !== definition.id) throw new Error(`check result id mismatch: expected ${String(definition.id)}`);
  if (!['passed', 'failed', 'skipped'].includes(input.status)) throw new Error(`${String(input.id)}: invalid status`);
  if ((input.status === 'failed' || input.status === 'skipped') && (typeof input.reason !== 'string' || input.reason.length === 0)) {
    throw new Error(`${String(input.id)}: ${String(input.status)} check requires a reason`);
  }
  if (typeof input.reason === 'string' && Buffer.byteLength(input.reason, 'utf8') > 2048) throw new Error(`${String(input.id)}: reason exceeds budget`);

  const startedAt = input.startedAt === undefined ? nowMs : Date.parse(String(input.startedAt));
  const finishedAt = input.finishedAt === undefined ? nowMs : Date.parse(String(input.finishedAt));
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt) || finishedAt < startedAt) {
    throw new Error(`${String(input.id)}: invalid execution timestamps; finished must not precede started`);
  }

  if (input.evidence !== undefined && input.receipt === undefined) {
    throw new Error(`${String(input.id)}: bare evidence is not allowed; provide a probe receipt`);
  }

  let evidence;
  let evidenceHash;
  let fixtureHash;
  let receipt;
  let receiptHash;
  if (input.receipt !== undefined) {
    const receiptProblems = validateProbeReceipt(input.receipt);
    if (receiptProblems.length > 0) {
      throw new Error(`${String(input.id)}: invalid probe receipt: ${receiptProblems.join('; ')}`);
    }
    receipt = /** @type {Record<string, any>} */ (canonicalize(input.receipt));
    if (receipt.runner_hash !== runner.entrypoint_hash) {
      throw new Error(`${String(input.id)}: receipt runner_hash does not match report runner`);
    }
    if (input.status === 'passed' && receipt.outcome !== 'passed') {
      throw new Error(`${String(input.id)}: passed check requires a receipt with outcome=passed`);
    }
    if (input.status === 'failed' && receipt.outcome === 'passed') {
      throw new Error(`${String(input.id)}: failed check cannot have a passing receipt`);
    }
    receiptHash = receipt.receipt_hash;
    fixtureHash = receipt.fixture_hash;
    if (receipt.evidence !== undefined) {
      if (!isObject(receipt.evidence)) throw new Error(`${String(input.id)}: receipt evidence must be an object`);
      if (isSecretLike(receipt.evidence)) throw new Error(`${String(input.id)}: receipt evidence contains secret-like content`);
      const serialized = canonicalJson(receipt.evidence);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_EVIDENCE_BYTES) throw new Error(`${String(input.id)}: receipt evidence exceeds budget`);
      evidence = canonicalize(receipt.evidence);
      evidenceHash = hashDomain(DOMAIN_CHECK_EVIDENCE, evidence);
    }
  }

  if (input.fixtureHash !== undefined) {
    if (!isSha256(input.fixtureHash)) throw new Error(`${String(input.id)}: fixtureHash must be sha256`);
    if (fixtureHash !== undefined && input.fixtureHash !== fixtureHash) {
      throw new Error(`${String(input.id)}: fixtureHash conflicts with receipt fixture_hash`);
    }
    fixtureHash = input.fixtureHash;
  }

  /** @type {Record<string,any>} */
  const normalized = {
    id: input.id,
    status: input.status,
    started_at: new Date(startedAt).toISOString(),
    finished_at: new Date(finishedAt).toISOString(),
    duration_ms: finishedAt - startedAt,
    runner,
  };
  if (typeof input.reason === 'string') normalized.reason = input.reason;
  if (fixtureHash !== undefined) normalized.fixture_hash = fixtureHash;
  if (receipt !== undefined) {
    normalized.receipt = receipt;
    normalized.receipt_hash = receiptHash;
  }
  if (evidence !== undefined) {
    normalized.evidence = evidence;
    normalized.evidence_hash = evidenceHash;
  }
  if (isSecretLike(normalized)) throw new Error(`${String(input.id)}: normalized check contains secret-like content`);
  return normalized;
}

/** @param {Record<string,any>} check */
function semanticCheck(check) {
  const {
    started_at: _startedAt,
    finished_at: _finishedAt,
    duration_ms: _durationMs,
    ...semantic
  } = check;
  return semantic;
}

/** @param {Record<string, any>} report */
export function reportContentCore(report) {
  return {
    schema_version: report.schema_version,
    evaluator_version: report.evaluator_version,
    hash_algorithm: report.hash_algorithm,
    stage_id: report.stage_id,
    stage_version: report.stage_version,
    qualification_manifest_hash: report.qualification_manifest_hash,
    status_at_creation: report.status_at_creation,
    status_reasons: report.status_reasons,
    optional_status: report.optional_status,
    environment: report.environment,
    bindings: report.bindings,
    dependencies: (/** @type {Record<string,any>[]} */ (report.dependencies ?? [])).map((dependency) => ({
      stage_id: dependency.stage_id,
      report_content_hash: dependency.report_content_hash,
      qualification_manifest_hash: dependency.qualification_manifest_hash,
      status_at_creation: dependency.status_at_creation,
    })),
    checks: (/** @type {Record<string,any>[]} */ (report.checks ?? [])).map(semanticCheck),
  };
}

/** @param {Record<string, any>} report */
export function reportIdentityCore(report) {
  const { report_hash: _reportHash, ...identity } = report;
  return identity;
}

/** @param {Record<string, any>} unsignedReport */
export function attachReportHashes(unsignedReport) {
  const reportContentHash = hashDomain(DOMAIN_REPORT_CONTENT, reportContentCore(unsignedReport));
  const withContentHash = { ...unsignedReport, report_content_hash: reportContentHash };
  const reportHash = hashDomain(DOMAIN_REPORT_IDENTITY, reportIdentityCore(withContentHash));
  return { ...withContentHash, report_hash: reportHash };
}

/** @param {Record<string, any>} report */
export function verifyReportHashes(report) {
  /** @type {string[]} */
  const errors = [];
  let expectedContent;
  let expectedIdentity;
  try {
    expectedContent = hashDomain(DOMAIN_REPORT_CONTENT, reportContentCore(report));
    expectedIdentity = hashDomain(DOMAIN_REPORT_IDENTITY, reportIdentityCore(report));
  } catch (error) {
    return { valid: false, errors: [`report contains non-canonical hash input: ${(/** @type {Error} */ (error)).message}`] };
  }
  if (report.report_content_hash !== expectedContent) errors.push('report_content_hash mismatch');
  if (report.report_hash !== expectedIdentity) errors.push('report_hash mismatch');
  if (report.report_hash === report.report_content_hash) errors.push('report identity and content hashes must use distinct domains');
  return { valid: errors.length === 0, errors };
}
