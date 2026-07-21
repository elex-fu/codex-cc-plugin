import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFixture, fixturesDir } from '../../mcp/fixtures.mjs';

test('fixturesDir points under the project', () => {
  assert.match(fixturesDir, /test\/fixtures$/);
});

test('loadFixture returns parsed JSON for existing fixture', () => {
  const data = loadFixture('runtime-success.json');
  assert.equal(data.kind, 'success');
  assert.equal(data.exitCode, 0);
});

test('loadFixture throws on missing fixture', () => {
  assert.throws(() => loadFixture('does-not-exist.json'), /fixture not found/i);
});

test('loadFixture throws on malformed JSON', () => {
  assert.throws(() => loadFixture('malformed.json'), /invalid fixture JSON/i);
});
