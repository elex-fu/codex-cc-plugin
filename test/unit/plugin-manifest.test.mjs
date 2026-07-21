import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildManifest, verifyManifest, validateManifest, computeArtifactHash, sha256Hex } from '../../mcp/plugin-manifest.mjs';

const plugin = {
  name: 'claude-delegator',
  version: '0.1.0',
  description: 'Bounded Claude delegation',
  skills: './skills/',
  mcpServers: './.mcp.json',
  interface: { displayName: 'Claude Delegator', capabilities: ['Read'] },
};

test('buildManifest produces a stable, order-independent artifact_hash', () => {
  const filesA = [
    { path: 'b.mjs', content: 'bb' },
    { path: 'a.mjs', content: 'aa' },
  ];
  const filesB = [
    { path: 'a.mjs', content: 'aa' },
    { path: 'b.mjs', content: 'bb' },
  ];
  const mA = buildManifest(plugin, filesA);
  const mB = buildManifest(plugin, filesB);
  assert.equal(mA.artifact_hash, mB.artifact_hash);
  assert.equal(mA.files.length, 2);
  // files are sorted by path
  assert.equal(mA.files[0].path, 'a.mjs');
  assert.equal(mA.files[1].path, 'b.mjs');
});

test('buildManifest records per-file sha256 and size', () => {
  const m = buildManifest(plugin, [{ path: 'a.mjs', content: 'aa' }]);
  assert.equal(m.files[0].sha256, sha256Hex(Buffer.from('aa', 'utf8')));
  assert.equal(m.files[0].size, 2);
  assert.equal(m.files[0].mode, 0o644);
  assert.equal(m.hash_algorithm, 'codex-cc-domain-sha256-v2');
});

test('buildManifest binds descriptor fields into artifact_hash', () => {
  const files = [{ path: 'a.mjs', content: 'aa' }];
  const first = buildManifest(plugin, files);
  const second = buildManifest({ ...plugin, version: '9.9.9' }, files);
  assert.notEqual(first.artifact_hash, second.artifact_hash);
});

test('artifact manifest independently binds every plugin descriptor field', () => {
  const files = [{ path: 'a.mjs', content: 'same runtime bytes' }];
  const first = buildManifest(plugin, files);
  const second = buildManifest({
    ...plugin,
    description: 'Changed install-surface description',
    interface: { ...plugin.interface, displayName: 'Changed name' },
  }, files);

  assert.equal(first.schema_version, 3);
  assert.match(first.plugin_descriptor_hash, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(first.plugin_descriptor_hash, second.plugin_descriptor_hash);
  assert.notEqual(first.artifact_hash, second.artifact_hash);
});

test('verification rejects a rehashed descriptor claim that differs from packaged plugin.json', () => {
  const descriptorBytes = `${JSON.stringify(plugin)}\n`;
  const files = [{ path: '.codex-plugin/plugin.json', content: descriptorBytes }];
  const manifest = buildManifest(plugin, files);
  const different = buildManifest({ ...plugin, description: 'different' }, files);
  manifest.plugin_descriptor_hash = different.plugin_descriptor_hash;
  manifest.artifact_hash = computeArtifactHash(manifest);

  const result = verifyManifest(manifest, files);
  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /plugin descriptor hash|plugin\.json/i);
});

test('artifact_hash binds the manifest schema version', () => {
  const manifest = buildManifest(plugin, [{ path: 'a.mjs', content: 'aa' }]);
  const migrated = { ...manifest, schema_version: manifest.schema_version + 1 };
  assert.notEqual(computeArtifactHash(manifest), computeArtifactHash(migrated));
});

test('verifyManifest accepts a matching manifest + contents', () => {
  const files = [{ path: 'a.mjs', content: 'aa' }, { path: 'b.mjs', content: 'bb' }];
  const m = buildManifest(plugin, files);
  const { valid, errors } = verifyManifest(m, files);
  assert.equal(valid, true);
  assert.deepEqual(errors, []);
});

test('verifyManifest detects a content hash mismatch', () => {
  const m = buildManifest(plugin, [{ path: 'a.mjs', content: 'aa' }]);
  const { valid, errors } = verifyManifest(m, [{ path: 'a.mjs', content: 'tampered' }]);
  assert.equal(valid, false);
  assert.match(errors[0], /content hash mismatch/);
});

test('verifyManifest detects a recorded size mismatch even when hashes are recomputed', () => {
  const files = [{ path: 'a.mjs', content: 'aa' }];
  const manifest = buildManifest(plugin, files);
  manifest.files[0].size = 99;
  manifest.artifact_hash = computeArtifactHash(manifest);
  const { valid, errors } = verifyManifest(manifest, files);
  assert.equal(valid, false);
  assert.match(errors.join('\n'), /size mismatch/i);
});

test('verifyManifest detects an artifact_hash mismatch', () => {
  const m = buildManifest(plugin, [{ path: 'a.mjs', content: 'aa' }]);
  m.artifact_hash = 'sha256:0'.repeat(0) + 'sha256:' + '0'.repeat(64);
  const { valid, errors } = verifyManifest(m);
  assert.equal(valid, false);
  assert.match(errors[0], /artifact_hash mismatch/);
});

test('legacy artifact manifest without hash algorithm is rejected', () => {
  const manifest = buildManifest(plugin, [{ path: 'a.mjs', content: 'aa' }]);
  const { hash_algorithm: _removed, ...legacy } = manifest;
  const result = verifyManifest(/** @type {any} */ (legacy));
  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /hash_algorithm/i);
});

test('verifyManifest rejects incomplete supplied file set', () => {
  const files = [
    { path: 'a.mjs', content: 'aa' },
    { path: 'b.mjs', content: 'bb' },
  ];
  const m = buildManifest(plugin, files);
  const { valid, errors } = verifyManifest(m, [files[0]]);
  assert.equal(valid, false);
  assert.match(errors.join('\n'), /missing|incomplete|b\.mjs/i);
});

test('verifyManifest skips completeness check when files omitted', () => {
  const m = buildManifest(plugin, [{ path: 'a.mjs', content: 'aa' }]);
  const { valid } = verifyManifest(m);
  assert.equal(valid, true);
});

test('computeArtifactHash is independent of manifest.files order', () => {
  const files = [
    { path: 'b.mjs', sha256: 'sha256:' + '1'.repeat(64), size: 1 },
    { path: 'a.mjs', sha256: 'sha256:' + '2'.repeat(64), size: 1 },
  ];
  const descriptorHash = 'sha256:' + '3'.repeat(64);
  const ordered = { name: 'p', version: '1.0.0', plugin_descriptor_hash: descriptorHash, files: [...files].sort((a, b) => (a.path < b.path ? -1 : 1)) };
  const shuffled = { name: 'p', version: '1.0.0', plugin_descriptor_hash: descriptorHash, files: [...files].reverse() };
  assert.equal(computeArtifactHash(ordered), computeArtifactHash(shuffled));
});

test('validateManifest rejects malformed manifests', () => {
  assert.equal(validateManifest(null).valid, false);
  assert.equal(validateManifest({ schema_version: 99 }).valid, false);
  assert.equal(validateManifest({ schema_version: 3, name: 1, version: '0.1.0', files: [], artifact_hash: 'x' }).valid, false);
  const good = { schema_version: 3, hash_algorithm: 'codex-cc-domain-sha256-v2', name: 'x', version: '0.1.0', plugin_descriptor_hash: 'sha256:' + '1'.repeat(64), files: [{ path: 'a', sha256: 'sha256:' + '0'.repeat(64), size: 0, mode: 0o644 }], artifact_hash: 'sha256:' + '0'.repeat(64) };
  assert.equal(validateManifest(good).valid, true);
  assert.equal(validateManifest({ ...good, files: [{ ...good.files[0], mode: undefined }] }).valid, false);
  assert.equal(validateManifest({ ...good, files: [{ ...good.files[0], size: -1 }] }).valid, false);
});

test('validateManifest rejects duplicate and traversing paths', () => {
  const base = {
    schema_version: 3,
    hash_algorithm: 'codex-cc-domain-sha256-v2',
    name: 'p',
    version: '1.0.0',
    plugin_descriptor_hash: 'sha256:' + '1'.repeat(64),
    files: [{ path: 'a.mjs', sha256: 'sha256:' + '0'.repeat(64), size: 1, mode: 0o644 }],
    artifact_hash: 'sha256:' + '0'.repeat(64),
  };
  const duplicate = validateManifest({
    ...base,
    files: [
      { path: 'a.mjs', sha256: 'sha256:' + '0'.repeat(64), size: 1, mode: 0o644 },
      { path: 'a.mjs', sha256: 'sha256:' + '0'.repeat(64), size: 1, mode: 0o644 },
    ],
  });
  const traversal = validateManifest({
    ...base,
    files: [{ path: '../outside.mjs', sha256: 'sha256:' + '0'.repeat(64), size: 1, mode: 0o644 }],
  });
  assert.equal(duplicate.valid, false, 'duplicate paths were accepted');
  assert.match(duplicate.errors.join('\n'), /duplicate/);
  assert.equal(traversal.valid, false, 'path traversal was accepted');
  assert.match(traversal.errors.join('\n'), /path/);
});
