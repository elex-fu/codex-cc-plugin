import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  HASH_ALGORITHM,
  canonicalJson,
  hashDomain,
} from '../../mcp/schema/canonical.mjs';

test('canonical JSON recursively sorts keys while preserving array order', () => {
  const first = { z: [{ b: 2, a: 1 }], a: { d: 4, c: 3 } };
  const second = { a: { c: 3, d: 4 }, z: [{ a: 1, b: 2 }] };
  assert.equal(canonicalJson(first), '{"a":{"c":3,"d":4},"z":[{"a":1,"b":2}]}');
  assert.equal(canonicalJson(first), canonicalJson(second));
  assert.notEqual(canonicalJson({ items: [1, 2] }), canonicalJson({ items: [2, 1] }));
});

test('domain hash uses codex-cc semantic-domain v2 framing exactly', () => {
  assert.equal(HASH_ALGORITHM, 'codex-cc-domain-sha256-v2');
  const bytes = canonicalJson({ nested: { answer: 42 } });
  const expected = `sha256:${createHash('sha256')
    .update('codex-cc:contract-test:v2\0', 'utf8')
    .update(bytes, 'utf8')
    .digest('hex')}`;
  assert.equal(hashDomain('contract-test', { nested: { answer: 42 } }), expected);
});

test('nested mutation and semantic domain separation always change hashes', () => {
  const value = { checks: [{ evidence: { result: 'first' } }] };
  const mutated = structuredClone(value);
  mutated.checks[0].evidence.result = 'second';
  assert.notEqual(hashDomain('report-content', value), hashDomain('report-content', mutated));
  assert.notEqual(hashDomain('report-content', value), hashDomain('report-identity', value));
  assert.throws(() => hashDomain('report/v1', value), /semantic domain/i);
});

test('canonical scalar behavior is explicit for Unicode, newline and negative zero', () => {
  assert.equal(canonicalJson({ unicode: 'é', newline: 'a\nb', negative_zero: -0 }), '{"negative_zero":0,"newline":"a\\nb","unicode":"é"}');
  assert.equal(canonicalJson(-0), '0');
});

test('values outside the controlled JSON/JCS subset are rejected', () => {
  const sparse = [];
  sparse[1] = 'x';
  class Custom { constructor() { this.value = 1; } }
  const symbolKey = { value: 1 };
  symbolKey[Symbol('hidden')] = 2;
  const rejected = [
    undefined,
    { missing: undefined },
    [undefined],
    1n,
    NaN,
    Infinity,
    -Infinity,
    () => {},
    Symbol('x'),
    sparse,
    new Date('2026-07-19T00:00:00.000Z'),
    Buffer.from('x'),
    new Custom(),
    '\ud800',
    symbolKey,
  ];
  for (const value of rejected) {
    assert.throws(() => canonicalJson(value), /canonical|JSON|Unicode|sparse|plain|undefined/i, `accepted ${String(value)}`);
  }
});

