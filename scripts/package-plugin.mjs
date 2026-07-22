#!/usr/bin/env node
/**
 * Plugin packager (S3.4 — install artifact + content hash).
 *
 * Produces a self-contained, content-addressed distributable artifact for the
 * claude-delegator plugin.  Because the project ships **zero runtime
 * dependencies**, the artifact is just a staged copy of the runtime files
 * (mcp/, skills/, .codex-plugin/, .mcp.json, schemas/) plus a content-hash
 * manifest — no node_modules required at runtime (design 8.1, 34.5 S3.1).
 *
 * The packager is hermetic: it writes a POSIX ustar stream gzipped with
 * Node's built-in zlib, so it runs on any Node >= 20 with no external deps.
 *
 * Output:
 *   .tmp/plugin-dist/
 *     claude-delegator-<version>/          staged, self-contained copy
 *     claude-delegator-<version>.artifact-manifest.json   content hash tree
 *     claude-delegator-<version>.tar.gz    distributable archive
 *
 * The manifest's `artifact_hash` is the sha256 over the sorted per-file
 * (path, sha256, size) entries, proving the artifact is bit-for-bit
 * reproducible (V-S3-01 content hash).
 */

import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, mkdtempSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, sha256Hex } from '../mcp/plugin-manifest.mjs';
import {
  ARTIFACT_MANIFEST_PATH,
  collectRuntimeFiles,
  createTarGz,
  extractTarGz,
  verifyExtractedArtifact,
} from './lib/plugin-artifact.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');

function readPlugin() {
  return JSON.parse(readFileSync(resolve(projectRoot, '.codex-plugin', 'plugin.json'), 'utf8'));
}

/**
 * Copy runtime files into a staging directory, returning raw file records.
 * @returns {{files: Array<{path: string, content: Buffer}>, stageDir: string, name: string}}
 */
function stage(plugin, files, outputRoot) {
  const name = `${plugin.name}-${plugin.version}`;
  const stageDir = resolve(outputRoot, name);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  for (const { path: rel } of files) {
    const src = resolve(projectRoot, rel);
    // Preserve subdirectory shape under the stage root (e.g. mcp/, skills/...).
    const dest = resolve(stageDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }

  return { files, stageDir, name };
}

/**
 * Pack: stage runtime files, write tarball + manifest, verify self-containment.
 */
async function pack({ outputRoot = resolve(projectRoot, '.tmp', 'plugin-dist') } = {}) {
  const plugin = readPlugin();
  const runtimeFiles = collectRuntimeFiles({ projectRoot });
  mkdirSync(outputRoot, { recursive: true });
  const { files, stageDir, name } = stage(plugin, runtimeFiles, outputRoot);

  // The embedded manifest describes the payload. It intentionally is not one
  // of its own file entries, avoiding an impossible self-referential hash.
  const manifest = buildManifest(plugin, files);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  writeFileSync(resolve(stageDir, ARTIFACT_MANIFEST_PATH), manifestBytes);

  // Write a self-contained archive: entry names are relative to the artifact
  // root (no leading path) so extraction yields the runtime tree verbatim.
  const tarball = createTarGz([
    ...files,
    { path: ARTIFACT_MANIFEST_PATH, content: manifestBytes },
  ]);
  const tarballPath = resolve(outputRoot, `${name}.tar.gz`);
  writeFileSync(tarballPath, tarball);

  // Manifest with content-hash tree + reproducible artifact_hash.
  const manifestPath = resolve(outputRoot, `${name}.artifact-manifest.json`);
  writeFileSync(manifestPath, manifestBytes);

  // Trust neither the staging tree nor the writer: extract the archive into a
  // fresh directory and verify only its embedded manifest + extracted bytes.
  const verifyDir = mkdtempSync(resolve(outputRoot, '.post-extract-'));
  try {
    extractTarGz(tarball, verifyDir);
    const verified = verifyExtractedArtifact(verifyDir);
    if (!verified.valid) {
      throw new Error(`post-extract artifact verification failed: ${verified.errors.join('; ')}`);
    }
    const embeddedBytes = readFileSync(resolve(verifyDir, ARTIFACT_MANIFEST_PATH));
    if (!embeddedBytes.equals(manifestBytes)) {
      throw new Error('embedded artifact manifest differs from external manifest');
    }
  } finally {
    rmSync(verifyDir, { recursive: true, force: true });
  }

  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    name,
    stage_dir: stageDir,
    tarball: tarballPath,
    manifest: manifestPath,
    artifact_hash: manifest.artifact_hash,
    archive_sha256: sha256Hex(tarball),
    file_count: files.length,
    archive_file_count: files.length + 1,
    tarball_bytes: tarball.length,
    self_contained: true,
    post_extract_verified: true,
  }, null, 2));
}

/**
 * Verify: re-read a staged artifact directory against its manifest and
 * reproduce the artifact_hash independently (V-S3-01).
 */
async function verify(manifestPath, stageDir) {
  const externalManifest = readFileSync(manifestPath);
  const embeddedManifest = readFileSync(resolve(stageDir, ARTIFACT_MANIFEST_PATH));
  const result = verifyExtractedArtifact(stageDir);
  if (!externalManifest.equals(embeddedManifest)) {
    result.valid = false;
    result.errors.push('embedded artifact manifest differs from external manifest');
  }
  const manifest = JSON.parse(externalManifest.toString('utf8'));
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    manifest: manifestPath,
    stage_dir: stageDir,
    artifact_hash: manifest.artifact_hash,
    valid: result.valid,
    errors: result.errors,
  }, null, 2));
  if (!result.valid) process.exit(1);
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];
  const outIndex = args.indexOf('--out-dir');
  const outputRoot = outIndex >= 0 && args[outIndex + 1]
    ? resolve(process.cwd(), args[outIndex + 1])
    : resolve(projectRoot, '.tmp', 'plugin-dist');
  if (mode === '--verify') {
    if (!args[1] || !args[2]) {
      console.error('usage: package-plugin.mjs --verify <manifest.json> <stage-dir>');
      process.exit(2);
    }
    await verify(args[1], args[2]);
  } else if (mode === '--pack' || !mode) {
    if (outIndex >= 0 && !args[outIndex + 1]) throw new Error('--out-dir requires a path');
    await pack({ outputRoot });
  } else {
    console.error(`unknown mode: ${mode}`);
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
