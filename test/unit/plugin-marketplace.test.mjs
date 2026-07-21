import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildLocalMarketplace,
  computeMarketplaceManifestHash,
  resolveLocalMarketplacePlugin,
  validateMarketplace,
} from '../../mcp/plugin-marketplace.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;

function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cc-marketplace-'));
  return Promise.resolve(fn(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

test('generated local marketplace has one complete bounded plugin entry', () => {
  const marketplace = buildLocalMarketplace({
    marketplaceName: 'codex-cc-local',
    displayName: 'Codex CC Local',
    pluginName: 'claude-delegator',
  });
  assert.deepEqual(validateMarketplace(marketplace), { valid: true, errors: [] });
  assert.deepEqual(marketplace.plugins[0], {
    name: 'claude-delegator',
    source: { source: 'local', path: './plugins/claude-delegator' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Engineering',
  });
});

test('marketplace rejects duplicates, incomplete policy and unsafe local source paths', () => {
  const base = buildLocalMarketplace({
    marketplaceName: 'codex-cc-local', displayName: 'Codex CC Local', pluginName: 'claude-delegator',
  });
  const duplicate = { ...base, plugins: [base.plugins[0], structuredClone(base.plugins[0])] };
  const missingPolicy = structuredClone(base);
  delete missingPolicy.plugins[0].policy.authentication;
  const traversal = structuredClone(base);
  traversal.plugins[0].source.path = './../outside';
  const absolute = structuredClone(base);
  absolute.plugins[0].source.path = '/tmp/plugin';
  const unknownSource = structuredClone(base);
  unknownSource.plugins[0].source.source = 'magic';

  for (const candidate of [duplicate, missingPolicy, traversal, absolute, unknownSource]) {
    const result = validateMarketplace(candidate);
    assert.equal(result.valid, false, JSON.stringify(candidate));
  }
});

test('marketplace hash binds both catalog metadata and the resolved artifact hash', () => {
  const marketplace = buildLocalMarketplace({
    marketplaceName: 'codex-cc-local', displayName: 'Codex CC Local', pluginName: 'claude-delegator',
  });
  const first = computeMarketplaceManifestHash(marketplace, { 'claude-delegator': HASH_A });
  const artifactChanged = computeMarketplaceManifestHash(marketplace, { 'claude-delegator': HASH_B });
  const catalogChanged = computeMarketplaceManifestHash({ ...marketplace, interface: { displayName: 'Changed' } }, { 'claude-delegator': HASH_A });
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(first, artifactChanged);
  assert.notEqual(first, catalogChanged);
  assert.throws(() => computeMarketplaceManifestHash(marketplace, {}), /artifact/i);
});

test('resolver rejects symlinked plugin roots and descriptor name mismatch', async () => {
  await withRoot(async (root) => {
    const outside = join(root, 'outside');
    mkdirSync(join(outside, '.codex-plugin'), { recursive: true });
    writeFileSync(join(outside, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'claude-delegator', version: '0.1.0' }));
    mkdirSync(join(root, 'plugins'));
    symlinkSync(outside, join(root, 'plugins', 'claude-delegator'));
    const entry = buildLocalMarketplace({ marketplaceName: 'm', displayName: 'M', pluginName: 'claude-delegator' }).plugins[0];
    await assert.rejects(
      () => resolveLocalMarketplacePlugin(root, entry, { verifyArtifact: () => ({ valid: true, errors: [], manifest: { artifact_hash: HASH_A } }) }),
      /symbolic link/i,
    );
  });

  await withRoot(async (root) => {
    const pluginRoot = join(root, 'plugins', 'claude-delegator');
    mkdirSync(join(pluginRoot, '.codex-plugin'), { recursive: true });
    writeFileSync(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'different-plugin', version: '0.1.0' }));
    const entry = buildLocalMarketplace({ marketplaceName: 'm', displayName: 'M', pluginName: 'claude-delegator' }).plugins[0];
    await assert.rejects(
      () => resolveLocalMarketplacePlugin(root, entry, { verifyArtifact: () => ({ valid: true, errors: [], manifest: { artifact_hash: HASH_A } }) }),
      /name mismatch/i,
    );
  });
});

test('resolver returns only a contained verified artifact with matching identity', async () => {
  await withRoot(async (root) => {
    const pluginRoot = join(root, 'plugins', 'claude-delegator');
    mkdirSync(join(pluginRoot, '.codex-plugin'), { recursive: true });
    writeFileSync(join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'claude-delegator', version: '0.1.0' }));
    const entry = buildLocalMarketplace({ marketplaceName: 'm', displayName: 'M', pluginName: 'claude-delegator' }).plugins[0];
    const resolved = await resolveLocalMarketplacePlugin(root, entry, {
      verifyArtifact: () => ({ valid: true, errors: [], manifest: { name: 'claude-delegator', version: '0.1.0', artifact_hash: HASH_A } }),
    });
    assert.equal(resolved.pluginRoot, realpathSync(pluginRoot));
    assert.equal(resolved.artifactHash, HASH_A);
    assert.equal(resolved.descriptor.version, '0.1.0');
  });
});
