/**
 * Probe Receipt v2 schema (Phase 1.1).
 *
 * A ProbeReceipt is the only artifact a stage report may cite as evidence.
 * It binds a concrete probe run to its code (runner_hash), input (fixture_hash),
 * timing, and sanitized outcome. The receipt_hash covers every field so any
 * mutation is detectable.
 */

import { canonicalJson, hashDomain, DOMAIN_PROBE_RECEIPT } from './canonical.mjs';

/** JSON Schema shape for documentation and Host advertisement. */
export const PROBE_RECEIPT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['probe_id', 'runner_hash', 'fixture_hash', 'start_time', 'end_time', 'outcome', 'receipt_hash'],
  properties: {
    probe_id: { type: 'string', pattern: '^S[0-9]-[a-z0-9-]+$' },
    runner_hash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
    fixture_hash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
    start_time: { type: 'string', format: 'date-time' },
    end_time: { type: 'string', format: 'date-time' },
    outcome: { enum: ['passed', 'failed', 'not_run'] },
    sanitized_log: {
      type: 'array',
      maxItems: 100,
      items: { type: 'string', maxLength: 4096 },
    },
    evidence: { type: 'object', additionalProperties: true },
    receipt_hash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
  },
});

const HASH_RE = /^sha256:[a-f0-9]{64}$/;
const PROBE_ID_RE = /^S[0-9]-[a-z0-9-]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** @param {unknown} value */
function isSha256(value) {
  return typeof value === 'string' && HASH_RE.test(value);
}

/** @param {string} value */
function parseIso(value) {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Validate a probe receipt. Returns an array of human-readable problems.
 * @param {unknown} receipt
 * @returns {string[]}
 */
export function validateProbeReceipt(receipt) {
  const problems = [];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return ['receipt must be an object'];
  }
  const r = /** @type {Record<string, unknown>} */ (receipt);

  if (typeof r.probe_id !== 'string' || !PROBE_ID_RE.test(r.probe_id)) {
    problems.push('probe_id must match S<n>-<kebab-case>');
  }
  if (!isSha256(r.runner_hash)) problems.push('runner_hash must be sha256:<64 hex>');
  if (!isSha256(r.fixture_hash)) problems.push('fixture_hash must be sha256:<64 hex>');
  if (!isSha256(r.receipt_hash)) problems.push('receipt_hash must be sha256:<64 hex>');

  if (typeof r.start_time !== 'string' || !ISO_DATE_RE.test(r.start_time) || parseIso(r.start_time) === null) {
    problems.push('start_time must be an ISO 8601 date-time string');
  }
  if (typeof r.end_time !== 'string' || !ISO_DATE_RE.test(r.end_time) || parseIso(r.end_time) === null) {
    problems.push('end_time must be an ISO 8601 date-time string');
  }
  if (typeof r.start_time === 'string' && typeof r.end_time === 'string') {
    const start = parseIso(r.start_time);
    const end = parseIso(r.end_time);
    if (start !== null && end !== null && end < start) {
      problems.push('end_time must not be before start_time');
    }
  }

  if (!['passed', 'failed', 'not_run'].includes(/** @type {string} */ (r.outcome))) {
    problems.push('outcome must be one of passed, failed, not_run');
  }

  if (r.sanitized_log !== undefined) {
    if (!Array.isArray(r.sanitized_log)) {
      problems.push('sanitized_log must be an array');
    } else if (r.sanitized_log.length > 100) {
      problems.push('sanitized_log must not exceed 100 entries');
    } else if (r.sanitized_log.some((line) => typeof line !== 'string' || line.length > 4096)) {
      problems.push('sanitized_log entries must be strings ≤ 4096 chars');
    }
  }

  return problems;
}

/**
 * Canonical JSON representation of a receipt. Stable across key order.
 * @param {Record<string, unknown>} receipt
 * @returns {string}
 */
export function canonicalizeProbeReceipt(receipt) {
  return canonicalJson(receipt);
}

/**
 * Compute the receipt hash over every field.
 * @param {Record<string, unknown>} receipt
 * @returns {string}
 */
export function computeReceiptHash(receipt) {
  return hashDomain(DOMAIN_PROBE_RECEIPT, receipt);
}
