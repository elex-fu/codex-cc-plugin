import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CONSULT_INPUT_SCHEMA,
  LIMITS,
  validateConsultInput,
} from '../../mcp/schema/consult-schema.mjs';

const base = { task: 'review', workspace_root: '/workspace' };

test('advertised source range and string budgets are explicit', () => {
  const source = CONSULT_INPUT_SCHEMA.properties.sources.items.properties;
  assert.equal(source.line_start.minimum, 1);
  assert.equal(source.line_end.minimum, 1);
  assert.equal(source.id.maxLength > 0, true);
  assert.equal(source.path.maxLength > 0, true);
  assert.equal(source.content.maxLength > 0, true);
  assert.equal(CONSULT_INPUT_SCHEMA.properties.workspace_root.maxLength > 0, true);
});

test('consult input rejects empty IDs and kind-incompatible source fields', () => {
  const cases = [
    { ...base, sources: [{ id: '', kind: 'inline', content: 'x' }] },
    { ...base, sources: [{ id: 'file', kind: 'file' }] },
    { ...base, sources: [{ id: 'file', kind: 'file', path: 'a', content: 'x' }] },
    { ...base, sources: [{ id: 'inline', kind: 'inline' }] },
    { ...base, sources: [{ id: 'inline', kind: 'inline', content: 'x', path: 'a' }] },
    { ...base, sources: [{ id: 'inline', kind: 'inline', content: 'x', line_start: 1 }] },
  ];
  for (const value of cases) assert.notDeepEqual(validateConsultInput(value), [], JSON.stringify(value));
});

test('consult input rejects invalid ranges, context types and lone surrogates', () => {
  assert.match(validateConsultInput({ ...base, sources: [{ id: 'a', kind: 'file', path: 'a', line_start: 0 }] }).join('\n'), /line_start/);
  assert.match(validateConsultInput({ ...base, sources: [{ id: 'a', kind: 'file', path: 'a', line_start: 2, line_end: 1 }] }).join('\n'), /range|line_start|line_end/);
  assert.match(validateConsultInput({ ...base, context: { confirmed_facts: ['ok', 1] } }).join('\n'), /confirmed_facts/);
  assert.match(validateConsultInput({ ...base, task: '\ud800' }).join('\n'), /unicode|surrogate/i);
  assert.match(validateConsultInput({ ...base, sources: [{ id: 'a', kind: 'inline', content: '\ud800' }] }).join('\n'), /unicode|surrogate/i);
});

test('consult input enforces context aggregate UTF-8 bytes', () => {
  const oversized = '界'.repeat(Math.ceil(LIMITS.CONTEXT_MAX_BYTES / 3) + 1);
  assert.match(validateConsultInput({ ...base, context: { user_goal: oversized } }).join('\n'), /context.*bytes/i);
});

test('consult input enforces UTF-8 byte limits for identifiers, labels, paths and workspace root', () => {
  const cases = [
    { ...base, sources: [{ id: '界'.repeat(43), kind: 'inline', content: 'x' }] },
    { ...base, sources: [{ id: 'a', kind: 'inline', label: '界'.repeat(171), content: 'x' }] },
    { ...base, sources: [{ id: 'a', kind: 'file', path: `dir/${'界'.repeat(1365)}` }] },
    { ...base, workspace_root: `/${'界'.repeat(1366)}` },
  ];
  for (const value of cases) {
    assert.match(validateConsultInput(value).join('\n'), /UTF-8 bytes|byte limit/i, JSON.stringify(value).slice(0, 200));
  }
});
