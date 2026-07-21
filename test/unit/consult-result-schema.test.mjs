import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadFixture } from '../../mcp/fixtures.mjs';
import {
  CONSULT_OUTPUT_SCHEMA,
  validateConsultOutput,
} from '../../mcp/schema/consult-result.mjs';

test('consult output v1 golden validates against the production schema', () => {
  const value = loadFixture('consult-output-v1-valid.json');
  const result = validateConsultOutput(value);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(CONSULT_OUTPUT_SCHEMA.properties.schema_version.enum[0], 1);
  assert.ok(CONSULT_OUTPUT_SCHEMA.properties.findings.maxItems > 0);
});

test('consult output requires a complete versioned result rather than status only', () => {
  const result = validateConsultOutput({ status: 'completed' });
  assert.equal(result.valid, false);
  assert.match(result.errors.map((error) => error.instance_path).join('\n'), /schema_version|summary|findings|uncertainties|recommended_actions/);
});

test('consult output rejects unknown fields, illegal enums and nested range types', () => {
  const extra = validateConsultOutput(loadFixture('consult-output-v1-invalid-extra.json'));
  assert.equal(extra.valid, false);
  assert.match(extra.errors.map((error) => error.keyword).join('\n'), /additionalProperties/);

  const invalid = structuredClone(loadFixture('consult-output-v1-valid.json'));
  invalid.findings[0].severity = 'catastrophic';
  invalid.findings[0].evidence[0].line_start = 0;
  const result = validateConsultOutput(invalid);
  assert.equal(result.valid, false);
  assert.match(result.errors.map((error) => error.keyword).join('\n'), /enum|minimum/);
});

test('consult output enforces bounded strings and arrays', () => {
  const invalid = structuredClone(loadFixture('consult-output-v1-valid.json'));
  invalid.summary = 'x'.repeat(CONSULT_OUTPUT_SCHEMA.properties.summary.maxLength + 1);
  invalid.findings = Array.from(
    { length: CONSULT_OUTPUT_SCHEMA.properties.findings.maxItems + 1 },
    () => ({ severity: 'info', title: 'bounded' }),
  );
  const result = validateConsultOutput(invalid);
  assert.equal(result.valid, false);
  assert.match(result.errors.map((error) => error.keyword).join('\n'), /maxLength|maxItems/);
});
