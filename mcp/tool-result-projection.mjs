/** Deterministic MCP structuredContent + text fallback projection. */

import {
  canonicalJson,
  canonicalize,
  DOMAIN_MCP_TOOL_RESULT,
  hashDomain,
} from './schema/canonical.mjs';

export const TOOL_RESULT_SCHEMA_VERSION = 1;

export const TOOL_RESULT_OUTPUT_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:codex-cc:schema:mcp-tool-result:v1',
  type: 'object',
  additionalProperties: true,
  properties: {
    tool_result_schema_version: { type: 'integer', enum: [TOOL_RESULT_SCHEMA_VERSION] },
    result_hash: { type: 'string', minLength: 71, maxLength: 71 },
  },
  required: ['tool_result_schema_version', 'result_hash'],
});

/**
 * @param {Record<string,unknown>} businessResult
 * @param {{isError?:boolean}} [options]
 */
export function projectToolResult(businessResult, { isError = false } = {}) {
  if (!businessResult || typeof businessResult !== 'object' || Array.isArray(businessResult)) {
    throw new Error('tool result business payload must be an object');
  }
  for (const reserved of ['tool_result_schema_version', 'result_hash']) {
    if (Object.hasOwn(businessResult, reserved)) throw new Error(`tool result payload contains reserved field: ${reserved}`);
  }

  const core = /** @type {Record<string,unknown>} */ (canonicalize({
    ...businessResult,
    tool_result_schema_version: TOOL_RESULT_SCHEMA_VERSION,
  }));
  const structuredContent = /** @type {Record<string,unknown>} */ (canonicalize({
    ...core,
    result_hash: hashDomain(DOMAIN_MCP_TOOL_RESULT, core),
  }));
  const text = canonicalJson(structuredContent);
  return {
    content: [{ type: 'text', text }],
    structuredContent,
    isError: Boolean(isError),
  };
}

/**
 * Verify that the structured payload, canonical text fallback and semantic
 * result hash all represent the same immutable business result.
 * @param {unknown} candidate
 * @returns {{valid:boolean,errors:string[]}}
 */
export function verifyProjectedToolResult(candidate) {
  /** @type {string[]} */
  const errors = [];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { valid: false, errors: ['tool result must be an object'] };
  }
  const result = /** @type {Record<string,unknown>} */ (candidate);
  const structured = result.structuredContent;
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) {
    errors.push('structuredContent must be an object');
  }
  const content = result.content;
  if (!Array.isArray(content) || content.length !== 1) {
    errors.push('content must contain exactly one text fallback');
  }

  let textValue;
  const textBlock = Array.isArray(content) ? content[0] : undefined;
  if (!textBlock || typeof textBlock !== 'object' || Array.isArray(textBlock)
    || textBlock.type !== 'text' || typeof textBlock.text !== 'string') {
    errors.push('content[0] must be text');
  } else {
    try {
      textValue = JSON.parse(textBlock.text);
    } catch {
      errors.push('text fallback must be valid JSON');
    }
  }

  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    const value = /** @type {Record<string,unknown>} */ (structured);
    if (value.tool_result_schema_version !== TOOL_RESULT_SCHEMA_VERSION) errors.push('unsupported tool result schema version');
    if (typeof value.result_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.result_hash)) {
      errors.push('result_hash must be sha256');
    } else {
      const { result_hash: observedHash, ...core } = value;
      try {
        if (hashDomain(DOMAIN_MCP_TOOL_RESULT, core) !== observedHash) errors.push('result_hash mismatch');
      } catch {
        errors.push('structuredContent is not canonical JSON data');
      }
    }
    if (textValue !== undefined) {
      try {
        if (canonicalJson(textValue) !== canonicalJson(value)) errors.push('text and structured content differ');
      } catch {
        errors.push('text fallback is not canonical JSON data');
      }
    }
  }

  return { valid: errors.length === 0, errors: [...new Set(errors)] };
}
