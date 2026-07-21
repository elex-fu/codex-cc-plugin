import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  computeMarketplaceManifestHash,
  resolveLocalMarketplacePlugin,
  validateMarketplace,
} from '../../mcp/plugin-marketplace.mjs';
import { verifyExtractedArtifact } from '../../scripts/lib/plugin-artifact.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = resolve(import.meta.dirname, '..', '..');
let scratch;

before(async () => { scratch = await mkdtemp(join(tmpdir(), 'codex-cc-local-marketplace-')); });
after(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); });

async function build(outDir) {
  const { stdout } = await execFileAsync(process.execPath, [
    'scripts/build-local-marketplace.mjs', '--out-dir', outDir,
  ], { cwd: projectRoot, encoding: 'utf8' });
  return JSON.parse(stdout);
}

test('generated marketplace resolves only the verified packaged artifact', async () => {
  const summary = await build(join(scratch, 'first'));
  const marketplace = JSON.parse(await readFile(summary.marketplace_manifest, 'utf8'));
  const distribution = JSON.parse(await readFile(summary.distribution_manifest, 'utf8'));
  assert.deepEqual(validateMarketplace(marketplace), { valid: true, errors: [] });
  const resolved = await resolveLocalMarketplacePlugin(summary.marketplace_root, marketplace.plugins[0], {
    verifyArtifact: verifyExtractedArtifact,
  });
  assert.equal(resolved.artifactHash, summary.plugin_artifact_hash);
  assert.equal(distribution.plugin_artifact_hash, resolved.artifactHash);
  assert.equal(
    distribution.marketplace_manifest_hash,
    computeMarketplaceManifestHash(marketplace, { 'claude-delegator': resolved.artifactHash }),
  );
  assert.match(distribution.distribution_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(summary.verified, true);
});

test('unchanged inputs produce byte-identical marketplace and distribution manifests', async () => {
  const first = await build(join(scratch, 'repeat-a'));
  const second = await build(join(scratch, 'repeat-b'));
  assert.deepEqual(
    await readFile(first.marketplace_manifest),
    await readFile(second.marketplace_manifest),
  );
  assert.deepEqual(
    await readFile(first.distribution_manifest),
    await readFile(second.distribution_manifest),
  );
  assert.equal(first.archive_sha256, second.archive_sha256);
  assert.equal(first.distribution_hash, second.distribution_hash);
});
