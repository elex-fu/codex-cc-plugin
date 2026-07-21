import { test } from 'node:test';
import assert from 'node:assert/strict';

test('smoke: Node test runner works with ESM', () => {
  assert.equal(1 + 1, 2);
});
