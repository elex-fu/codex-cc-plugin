#!/usr/bin/env node
/** Build a deterministic local marketplace around the verified plugin artifact. */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildLocalMarketplace,
  computeMarketplaceManifestHash,
  resolveLocalMarketplacePlugin,
} from '../mcp/plugin-marketplace.mjs';
import {
  DOMAIN_DISTRIBUTION_MANIFEST,
  HASH_ALGORITHM,
  hashDomain,
} from '../mcp/schema/canonical.mjs';
import { extractTarGz, verifyExtractedArtifact } from './lib/plugin-artifact.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MARKETPLACE_NAME = 'codex-cc-local';
const DISPLAY_NAME = 'Codex CC Local';
const PLUGIN_NAME = 'claude-delegator';

function parseOutDir() {
  const args = process.argv.slice(2);
  const index = args.indexOf('--out-dir');
  if (index === -1) return resolve(projectRoot, '.tmp', 'local-marketplace');
  if (!args[index + 1]) throw new Error('--out-dir requires a path');
  if (args.some((arg, position) => position !== index && position !== index + 1)) throw new Error('unknown argument');
  return resolve(process.cwd(), args[index + 1]);
}

async function main() {
  const outDir = parseOutDir();
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const artifactOut = resolve(outDir, 'artifact');
  const packageSummary = JSON.parse(execFileSync(process.execPath, [
    'scripts/package-plugin.mjs', '--pack', '--out-dir', artifactOut,
  ], { cwd: projectRoot, encoding: 'utf8' }));

  const marketplaceRoot = resolve(outDir, 'marketplace');
  const pluginRoot = resolve(marketplaceRoot, 'plugins', PLUGIN_NAME);
  mkdirSync(pluginRoot, { recursive: true });
  extractTarGz(readFileSync(packageSummary.tarball), pluginRoot);

  const marketplace = buildLocalMarketplace({
    marketplaceName: MARKETPLACE_NAME,
    displayName: DISPLAY_NAME,
    pluginName: PLUGIN_NAME,
  });
  const marketplaceManifest = resolve(marketplaceRoot, '.agents', 'plugins', 'marketplace.json');
  mkdirSync(dirname(marketplaceManifest), { recursive: true });
  const marketplaceBytes = Buffer.from(`${JSON.stringify(marketplace, null, 2)}\n`, 'utf8');
  writeFileSync(marketplaceManifest, marketplaceBytes);

  const resolved = await resolveLocalMarketplacePlugin(marketplaceRoot, marketplace.plugins[0], {
    verifyArtifact: verifyExtractedArtifact,
  });
  const marketplaceManifestHash = computeMarketplaceManifestHash(marketplace, {
    [PLUGIN_NAME]: resolved.artifactHash,
  });
  const core = {
    schema_version: 1,
    hash_algorithm: HASH_ALGORITHM,
    marketplace_name: MARKETPLACE_NAME,
    plugin_name: PLUGIN_NAME,
    plugin_version: resolved.descriptor.version,
    marketplace_manifest_hash: marketplaceManifestHash,
    plugin_artifact_hash: resolved.artifactHash,
    archive_sha256: packageSummary.archive_sha256,
    catalog_path: '.agents/plugins/marketplace.json',
    plugin_path: `plugins/${PLUGIN_NAME}`,
  };
  const distribution = {
    ...core,
    distribution_hash: hashDomain(DOMAIN_DISTRIBUTION_MANIFEST, core),
  };
  const distributionManifest = resolve(outDir, 'distribution-manifest.json');
  writeFileSync(distributionManifest, `${JSON.stringify(distribution, null, 2)}\n`, 'utf8');

  const reread = JSON.parse(readFileSync(distributionManifest, 'utf8'));
  const { distribution_hash: observedHash, ...rereadCore } = reread;
  if (hashDomain(DOMAIN_DISTRIBUTION_MANIFEST, rereadCore) !== observedHash) {
    throw new Error('distribution manifest self-verification failed');
  }

  process.stdout.write(`${JSON.stringify({
    marketplace_root: marketplaceRoot,
    marketplace_manifest: marketplaceManifest,
    distribution_manifest: distributionManifest,
    marketplace_name: MARKETPLACE_NAME,
    plugin_name: PLUGIN_NAME,
    plugin_version: resolved.descriptor.version,
    plugin_artifact_hash: resolved.artifactHash,
    marketplace_manifest_hash: marketplaceManifestHash,
    distribution_hash: distribution.distribution_hash,
    archive_sha256: packageSummary.archive_sha256,
    verified: true,
  })}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'local marketplace build failed'}\n`);
  process.exit(1);
});
