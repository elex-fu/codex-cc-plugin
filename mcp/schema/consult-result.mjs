/** Claude consult `structured_output` schema single source of truth. */

import { compileSchema } from './json-schema.mjs';

export const CONSULT_OUTPUT_SCHEMA_VERSION = 1;

export const CONSULT_OUTPUT_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:codex-cc:schema:consult-output:v1',
  title: 'Codex–Claude Consult Structured Output v1',
  type: 'object',
  additionalProperties: false,
  properties: {
    schema_version: { type: 'integer', enum: [CONSULT_OUTPUT_SCHEMA_VERSION] },
    status: { type: 'string', enum: ['completed'] },
    summary: { type: 'string', maxLength: 16_384 },
    findings: {
      type: 'array',
      maxItems: 100,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          title: { type: 'string', minLength: 1, maxLength: 512 },
          detail: { type: 'string', maxLength: 8_192 },
          evidence: {
            type: 'array',
            maxItems: 20,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                source_id: { type: 'string', minLength: 1, maxLength: 256 },
                line_start: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
                line_end: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
              },
              required: ['source_id'],
            },
          },
          unsupported: { type: 'boolean' },
        },
        required: ['severity', 'title'],
      },
    },
    uncertainties: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 4_096 } },
    recommended_actions: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 4_096 } },
    result_hash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
  },
  required: ['schema_version', 'status', 'summary', 'findings', 'uncertainties', 'recommended_actions', 'result_hash'],
});

const validateCompiled = compileSchema(CONSULT_OUTPUT_SCHEMA);

/** @param {unknown} value */
export function validateConsultOutput(value) {
  return validateCompiled(value);
}

