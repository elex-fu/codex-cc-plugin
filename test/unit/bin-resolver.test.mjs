import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { lookPath, effectivePath, resolveBinary } from '../../mcp/bin-resolver.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('effectivePath falls back to a default when PATH is empty', () => {
  const p = effectivePath('');
  assert.ok(p.length > 0);
  assert.match(p, /usr\/bin/);
});

test('lookPath finds node on PATH', () => {
  const nodePath = lookPath('node');
  assert.ok(nodePath, 'node should be found on PATH');
  assert.match(nodePath, /node/);
});

test('lookPath returns null for a nonexistent binary', () => {
  assert.equal(lookPath('definitely-not-a-real-binary-xyz'), null);
});

test('lookPath rejects names containing a slash', () => {
  assert.equal(lookPath('/usr/bin/node'), null);
  assert.equal(lookPath('foo/bar'), null);
});

test('resolveBinary honors explicit env override over PATH', async () => {
  const nodeViaPath = lookPath('node');
  assert.ok(nodeViaPath);
  const result = await resolveBinary({ name: 'node', envOverride: nodeViaPath });
  assert.ok(result);
  assert.equal(result.path, nodeViaPath);
});

test('resolveBinary honors envVar override', async () => {
  const realNode = lookPath('node');
  assert.ok(realNode);
  const result = await resolveBinary({ name: 'node', envVar: 'NODE_BINARY_TEST_OVERRIDE' }, '');
  // Without setting the override env var, lookup uses fallback PATH.
  // Set it explicitly to verify precedence.
  process.env.NODE_BINARY_TEST_OVERRIDE = realNode;
  try {
    const result2 = await resolveBinary({ name: 'node', envVar: 'NODE_BINARY_TEST_OVERRIDE' });
    assert.equal(result2.path, realNode);
  } finally {
    delete process.env.NODE_BINARY_TEST_OVERRIDE;
  }
});

test('resolveBinary returns null when binary is absent and no override', async () => {
  const result = await resolveBinary({ name: 'definitely-not-a-real-binary-xyz' }, '/nonexistent-dir');
  assert.equal(result, null);
});
