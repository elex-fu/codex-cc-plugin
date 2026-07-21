import { test } from 'node:test';
import assert from 'node:assert/strict';

import { compileSchema } from '../../mcp/schema/json-schema.mjs';

test('controlled schema compiler enforces nested types, required, enums and bounds', () => {
  const validate = compileSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: ['ok'], minLength: 1, maxLength: 4 },
      items: { type: 'array', maxItems: 1, items: { type: 'integer', minimum: 1, maximum: 9 } },
    },
    required: ['kind', 'items'],
  });
  assert.equal(validate({ kind: 'ok', items: [2] }).valid, true);
  const bad = validate({ kind: 'bad', items: [0, 10], extra: true });
  assert.equal(bad.valid, false);
  assert.match(bad.errors.map((error) => error.keyword).join(','), /enum|maxItems|minimum|maximum|additionalProperties/);
});

test('schema compiler fails closed on unsupported or malformed schemas', () => {
  assert.throws(() => compileSchema({ type: 'string', patternProperties: {} }), /unsupported.*keyword/i);
  assert.throws(() => compileSchema({ type: ['string', 'null'] }), /type/i);
  assert.throws(() => compileSchema({ type: 'object', required: ['missing'], properties: {} }), /required.*properties/i);
  assert.throws(() => compileSchema({ type: 'array' }), /items/i);
  assert.throws(() => compileSchema({ type: 'integer', enum: [1, '1'] }), /enum.*type/i);
});

test('schema validation never coerces values or injects defaults', () => {
  const validate = compileSchema({ type: 'integer', default: 1 });
  assert.equal(validate('1').valid, false);
  assert.equal(validate(undefined).valid, false);
});
