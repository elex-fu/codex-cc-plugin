/**
 * Consult result validator (S2.4).
 *
 * Validates the structured output from Claude against the consult schema and
 * checks that evidence items reference real sources and line ranges.
 *
 * Design reference: deep-design section 16.
 */

import { failureEnvelope } from './schema/error-envelope.mjs';
import { validateConsultOutput } from './schema/consult-result.mjs';
import { DOMAIN_CONSULT_RESULT, hashDomain } from './schema/canonical.mjs';

export { CONSULT_OUTPUT_SCHEMA } from './schema/consult-result.mjs';

/**
 * Loose structural type for the consult JSON schema descriptor used internally.
 * @typedef {Object} JsonSchema
 * @property {string} type
 * @property {boolean} [additionalProperties]
 * @property {Object.<string, JsonSchema>} [properties]
 * @property {string[]} [required]
 * @property {JsonSchema} [items]
 * @property {string[]} [enum]
 */

/**
 * Structural shape of a resolved source datum.
 * @typedef {Object} ResolvedSource
 * @property {string} id
 * @property {('file'|'url')} [kind]
 * @property {number} line_start
 * @property {number} line_end
 */

/**
 * Validate consult result value.
 * @param {unknown} value parsed structured output
 * @param {ResolvedSource[]} sources resolved sources (with id, kind?, line_start, line_end)
 * @returns {{valid: boolean, errors: string[], findings: object[]}}
 */
export function validateConsultResult(value, sources) {
  const schemaResult = validateConsultOutput(value);
  if (!schemaResult.valid) {
    return {
      valid: false,
      errors: schemaResult.errors.map((error) => `${error.instance_path}: ${error.message} (${error.keyword})`),
      findings: [],
    };
  }

  const sourceMap = new Map(sources.map((s) => [s.id, s]));
  const objValue = /** @type {Record<string, unknown>} */ (value);
  const findings = /** @type {object[]} */ (objValue.findings || []);
  /** @type {string[]} */
  const evidenceErrors = [];

  for (let i = 0; i < findings.length; i++) {
    const finding = /** @type {Record<string, unknown>} */ (findings[i]);
    const severity = /** @type {string|undefined} */ (finding.severity);
    const evidenceList = /** @type {Record<string, unknown>[]} */ (finding.evidence || []);
    const unsupported = /** @type {boolean|undefined} */ (finding.unsupported);
    if ((severity === 'critical' || severity === 'high') && evidenceList.length === 0 && unsupported !== true) {
      evidenceErrors.push(`findings[${i}]: critical/high severity finding requires evidence or unsupported=true`);
      continue;
    }
    for (let j = 0; j < evidenceList.length; j++) {
      const ev = /** @type {Record<string, unknown>} */ (evidenceList[j] || {});
      const src = sourceMap.get(/** @type {string} */ (ev.source_id));
      if (!src) {
        evidenceErrors.push(`findings[${i}].evidence[${j}]: unknown source_id ${ev.source_id}`);
        continue;
      }
      if (src.kind === 'file') {
        const start = /** @type {number} */ (ev.line_start ?? src.line_start);
        const end = /** @type {number} */ (ev.line_end ?? src.line_end);
        if (start < src.line_start || end > src.line_end || start > end) {
          evidenceErrors.push(`findings[${i}].evidence[${j}]: line range ${start}-${end} outside source ${ev.source_id} (${src.line_start}-${src.line_end})`);
        }
      }
    }
  }

  if (evidenceErrors.length > 0) {
    return { valid: false, errors: evidenceErrors, findings };
  }

  return { valid: true, errors: [], findings };
}

/**
 * Compute the canonical result hash over the projected consult result content.
 * The hash excludes the result_hash field itself to avoid circular dependency.
 * @param {Record<string, unknown>} raw
 * @returns {string}
 */
export function computeResultHash(raw) {
  const { result_hash: _, ...core } = raw;
  return hashDomain(DOMAIN_CONSULT_RESULT, core);
}

/**
 * Replace the model-supplied hash with a bridge-computed integrity hash.
 * Claude is untrusted structured-output generation, not a cryptographic
 * oracle; the bridge owns the hash that Codex later verifies.
 *
 * @param {Record<string, unknown>} raw
 */
export function sealConsultResult(raw) {
  const core = { ...raw };
  delete core.result_hash;
  return Object.freeze({
    ...core,
    result_hash: computeResultHash(core),
  });
}

/**
 * Build a normalized consult result envelope.
 * @param {Object} opts
 * @param {string} opts.requestId
 * @param {{valid: boolean, errors: string[], findings: object[]}} opts.validation result from validateConsultResult
 * @param {Record<string, unknown>} opts.raw raw structured output value
 * @param {Record<string, unknown>} [opts.usage]
 * @param {{version:string,protection:string,source_count:number,total_selected_bytes:number,total_selected_lines:number,capsule_bytes:number}} [opts.sourcePolicy]
 * @returns {{status: 'completed'|'failed', request_id?: string, error?: Record<string, unknown>, session?: object, result?: Record<string, unknown>, usage?: Record<string, unknown>, limits?: Record<string, unknown>, source_policy?:Record<string,unknown>}}
 */
export function buildConsultResult({ requestId, validation, raw, usage = {}, sourcePolicy }) {
  if (!validation.valid) {
    return failureEnvelope('INVALID_STRUCTURED_OUTPUT', validation.errors.join('; '), { request_id: requestId });
  }

  const expectedHash = computeResultHash(raw);
  if (raw.result_hash !== expectedHash) {
    return failureEnvelope('INVALID_STRUCTURED_OUTPUT', 'result_hash does not match projected result content', { request_id: requestId });
  }

  return {
    status: 'completed',
    request_id: requestId,
    session: {
      policy: 'ephemeral',
      session_id: null,
      expires_at: null,
    },
    result: {
      summary: raw.summary || '',
      findings: validation.findings,
      uncertainties: raw.uncertainties || [],
      recommended_actions: raw.recommended_actions || [],
    },
    usage: {
      duration_ms: usage.duration_ms ?? null,
      cost_usd: usage.cost_usd ?? null,
      input_tokens: usage.input_tokens ?? null,
      output_tokens: usage.output_tokens ?? null,
    },
    limits: {
      input_truncated: false,
      output_truncated: false,
      ...(sourcePolicy ? {
        source_count: sourcePolicy.source_count,
        total_selected_bytes: sourcePolicy.total_selected_bytes,
        total_selected_lines: sourcePolicy.total_selected_lines,
        capsule_bytes: sourcePolicy.capsule_bytes,
      } : {}),
    },
    ...(sourcePolicy ? {
      source_policy: {
        version: sourcePolicy.version,
        protection: sourcePolicy.protection,
      },
    } : {}),
  };
}
