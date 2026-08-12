import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  captureDependencySnapshot,
  DEPENDENCY_SNAPSHOT_LIMITS,
} from '../../mcp/dependency-snapshot.mjs';

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'dependency-snapshot-'));
}

test('captures only explicit manifests/lockfiles with stable hashes', () => {
  const root = makeRoot();
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","dependencies":{"a":"1.0.0"}}\n');
  writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
  writeFileSync(join(root, 'notes.txt'), 'not a dependency input\n');

  const first = captureDependencySnapshot(root);
  const second = captureDependencySnapshot(root, { paths: ['package-lock.json', 'package.json'] });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(first.files.map((entry) => entry.path), ['package-lock.json', 'package.json']);
  assert.equal(first.snapshot_hash, second.snapshot_hash);
  assert.equal(first.qualification_id, second.qualification_id);
  assert.match(first.snapshot_hash, /^sha256:[0-9a-f]{64}$/);
  assert.match(first.qualification_id, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(first.files.map((entry) => entry.path), ['package-lock.json', 'package.json']);
  assert.equal(first.files.some((entry) => entry.path === 'notes.txt'), false);
});

test('content changes alter both snapshot and qualification identities', () => {
  const root = makeRoot();
  writeFileSync(join(root, 'package.json'), '{"name":"before"}\n');
  const before = captureDependencySnapshot(root);
  writeFileSync(join(root, 'package.json'), '{"name":"after"}\n');
  const after = captureDependencySnapshot(root);
  assert.equal(before.ok, true);
  assert.equal(after.ok, true);
  assert.notEqual(before.snapshot_hash, after.snapshot_hash);
  assert.notEqual(before.qualification_id, after.qualification_id);
});

test('missing manifests are unavailable rather than an implicit qualification', () => {
  const result = captureDependencySnapshot(makeRoot());
  assert.equal(result.ok, false);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.code, 'DEPENDENCY_SNAPSHOT_NOT_FOUND');
});

test('unknown options fail closed', () => {
  const root = makeRoot();
  writeFileSync(join(root, 'package.json'), '{}\n');
  const result = captureDependencySnapshot(root, { network: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DEPENDENCY_SNAPSHOT_OPTIONS_INVALID');
});

test('symlinks, hardlinks and special/non-allowlisted paths fail closed', () => {
  const root = makeRoot();
  const target = join(root, 'real-package.json');
  writeFileSync(target, '{"name":"real"}\n');
  symlinkSync(target, join(root, 'package.json'));
  const symlinkResult = captureDependencySnapshot(root);
  assert.equal(symlinkResult.ok, false);
  assert.equal(symlinkResult.code, 'DEPENDENCY_SNAPSHOT_SYMLINK');

  const hardlinkRoot = makeRoot();
  const original = join(hardlinkRoot, 'original.json');
  writeFileSync(original, '{"name":"hard"}\n');
  linkSync(original, join(hardlinkRoot, 'package.json'));
  const hardlinkResult = captureDependencySnapshot(hardlinkRoot);
  assert.equal(hardlinkResult.ok, false);
  assert.equal(hardlinkResult.code, 'DEPENDENCY_SNAPSHOT_HARDLINK');

  const pathResult = captureDependencySnapshot(root, { paths: ['notes.txt'] });
  assert.equal(pathResult.ok, false);
  assert.equal(pathResult.code, 'DEPENDENCY_SNAPSHOT_FILE_NOT_ALLOWED');
});

test('depth, file-count and byte limits are bounded', () => {
  const root = makeRoot();
  mkdirSync(join(root, 'packages', 'api'), { recursive: true });
  writeFileSync(join(root, 'packages', 'api', 'package.json'), '{}\n');
  const tooDeep = captureDependencySnapshot(root, { paths: ['packages/api/package.json'], maxDepth: 2 });
  assert.equal(tooDeep.ok, false);
  assert.equal(tooDeep.code, 'DEPENDENCY_SNAPSHOT_DEPTH_LIMIT');

  const tooLarge = captureDependencySnapshot(root, {
    paths: ['packages/api/package.json'],
    maxDepth: 3,
    maxBytes: 1,
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, 'DEPENDENCY_SNAPSHOT_BYTE_LIMIT');

  const tooMany = captureDependencySnapshot(root, {
    paths: Array.from({ length: DEPENDENCY_SNAPSHOT_LIMITS.maxFiles + 1 }, () => 'packages/api/package.json'),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'DEPENDENCY_SNAPSHOT_FILE_LIMIT');
});
