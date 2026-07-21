/**
 * Plugin manifest & content-hash (S3.1/S3.4).
 *
 * Pure functions for building, verifying, and validating the content-hash
 * manifest that ships with a distributable plugin artifact.  Keeping these
 * pure (no fs, no path) makes them unit-testable and reusable as an integrity
 * primitive for later stages (e.g. V-S3-01 artifact reproducibility).
 *
 * Design reference: deep-design sections 8.1, 34.5.
 */

import { createHash } from 'node:crypto';
import {
  DOMAIN_ARTIFACT_MANIFEST,
  DOMAIN_PLUGIN_DESCRIPTOR,
  HASH_ALGORITHM,
  hashDomain,
} from './schema/canonical.mjs';

/**
 * @param {Buffer|string} buf
 * @returns {string} "sha256:..." hex digest
 */
export function sha256Hex(buf) {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}

/**
 * @typedef {Object} PluginDescriptor
 * @property {string} name
 * @property {string} version
 * @property {string} [description]
 * @property {Record<string,unknown>} [interface]
 * @property {Record<string,unknown>} [author]
 * @property {string} [skills]
 * @property {string|Record<string,unknown>} [mcpServers]
 * @property {unknown} [other]
 */

/**
 * Build a content-hash manifest from a plugin descriptor and file entries.
 *
 * The `artifact_hash` is the sha256 over the canonical descriptor plus the
 * sorted per-file (path, sha256, size) entries, so the same set of files and
 * descriptor always yields the same hash regardless of traversal order — this
 * is what makes the artifact reproducible.
 *
 * @param {PluginDescriptor} plugin complete plugin.json descriptor
 * @param {{path: string, content: Buffer|string, mode?:number}[]} files path + raw contents
 * @returns {{schema_version: number, hash_algorithm:string, name: string, version: string, plugin_descriptor_hash:string, files: {path:string,sha256:string,size:number,mode:number}[], artifact_hash: string}} manifest
 */
export function buildManifest(plugin, files) {
  if (!plugin || typeof plugin !== 'object' || typeof plugin.name !== 'string' || !plugin.name
    || typeof plugin.version !== 'string' || !plugin.version) {
    throw new Error('plugin descriptor requires non-empty name and version');
  }
  const name = plugin.name;
  const version = plugin.version;
  const plugin_descriptor_hash = hashDomain(DOMAIN_PLUGIN_DESCRIPTOR, plugin);
  const entries = files.map((f) => {
    const content = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : f.content;
    return { path: f.path, sha256: sha256Hex(content), size: content.length, mode: f.mode ?? 0o644 };
  });
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const artifact_hash = computeArtifactHash({
    schema_version: 3,
    name,
    version,
    hash_algorithm: HASH_ALGORITHM,
    plugin_descriptor_hash,
    files: sorted,
  });

  return {
    schema_version: 3,
    hash_algorithm: HASH_ALGORITHM,
    name,
    version,
    plugin_descriptor_hash,
    files: sorted,
    artifact_hash,
  };
}

/**
 * @typedef {Object} PluginManifest
 * @property {number} schema_version
 * @property {string} hash_algorithm
 * @property {string} name
 * @property {string} version
 * @property {string} plugin_descriptor_hash
 * @property {{path: string, sha256: string, size: number, mode: number}[]} files
 * @property {string} artifact_hash
 */

/**
 * Recompute the artifact hash for a manifest's descriptor + file list.
 * @param {{schema_version?:number, name: string, version: string, hash_algorithm?:string, plugin_descriptor_hash?:string, files: {path: string, sha256: string, size: number, mode?:number}[]}} descriptor
 * @returns {string}
 */
export function computeArtifactHash(descriptor) {
  return hashDomain(DOMAIN_ARTIFACT_MANIFEST, {
    schema_version: descriptor.schema_version ?? 3,
    hash_algorithm: descriptor.hash_algorithm ?? HASH_ALGORITHM,
    name: descriptor.name,
    version: descriptor.version,
    plugin_descriptor_hash: descriptor.plugin_descriptor_hash,
    files: [...descriptor.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  });
}

/**
 * Validate a manifest object structurally.
 * @param {PluginManifest} manifest
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') return { valid: false, errors: ['manifest must be an object'] };
  if (manifest.schema_version !== 3) errors.push('unsupported schema_version');
  if (manifest.hash_algorithm !== HASH_ALGORITHM) errors.push('unsupported hash_algorithm');
  if (typeof manifest.name !== 'string' || manifest.name.length === 0) errors.push('name must be a non-empty string');
  if (typeof manifest.version !== 'string' || manifest.version.length === 0) errors.push('version must be a non-empty string');
  if (!/^sha256:[0-9a-f]{64}$/.test(manifest.plugin_descriptor_hash || '')) errors.push('plugin_descriptor_hash must be sha256');
  if (!Array.isArray(manifest.files)) errors.push('files must be an array');
  if (typeof manifest.artifact_hash !== 'string') errors.push('artifact_hash must be a string');

  const seenPaths = new Set();
  if (manifest.files) {
    for (const f of manifest.files) {
      if (typeof f.path !== 'string') {
        errors.push('file entry missing path');
        continue;
      }
      if (!f.path || f.path.startsWith('/') || f.path.split('/').some((s) => s === '..')) {
        errors.push(`file path is not relative-safe: ${f.path}`);
      }
      if (seenPaths.has(f.path)) {
        errors.push(`duplicate file path: ${f.path}`);
      }
      seenPaths.add(f.path);
      if (!/^sha256:[0-9a-f]{64}$/.test(f.sha256 || '')) errors.push(`bad sha256 for ${f.path}`);
      if (!Number.isSafeInteger(f.size) || f.size < 0) errors.push(`bad size for ${f.path}`);
      if (!Number.isSafeInteger(f.mode) || f.mode < 0 || f.mode > 0o7777) errors.push(`bad mode for ${f.path}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Verify a built manifest reproduces its recorded artifact_hash and that the
 * supplied file contents match their recorded per-file hashes.
 *
 * @param {PluginManifest} manifest
 * @param {{path: string, content: Buffer|string, mode?:number}[]} [files] optional contents to cross-check; when omitted, completeness is not checked.
 * @returns {{valid: boolean, errors: string[]}}
 */
export function verifyManifest(manifest, files) {
  const { valid, errors } = validateManifest(manifest);
  if (!valid) return { valid, errors };

  const recomputed = computeArtifactHash(manifest);
  if (recomputed !== manifest.artifact_hash) {
    return { valid: false, errors: [`artifact_hash mismatch: recorded ${manifest.artifact_hash}, recomputed ${recomputed}`] };
  }

  if (files !== undefined) {
    if (files.length === 0 && manifest.files.length > 0) {
      return { valid: false, errors: ['incomplete verification set: no files supplied'] };
    }

    const byPath = new Map(manifest.files.map((f) => [f.path, f]));
    const contentErrors = [];
    for (const f of files) {
      const recorded = byPath.get(f.path);
      if (!recorded) {
        contentErrors.push(`unexpected file in verification set: ${f.path}`);
        continue;
      }
      const content = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : f.content;
      if (sha256Hex(content) !== recorded.sha256) {
        contentErrors.push(`content hash mismatch: ${f.path}`);
      }
      if (content.length !== recorded.size) {
        contentErrors.push(`size mismatch: ${f.path}`);
      }
      if (f.mode !== undefined && f.mode !== recorded.mode) {
        contentErrors.push(`mode mismatch: ${f.path}`);
      }
      byPath.delete(f.path);
    }
    for (const missing of byPath.keys()) {
      contentErrors.push(`missing file in verification set: ${missing}`);
    }
    const descriptorFile = files.find((file) => file.path === '.codex-plugin/plugin.json');
    if (descriptorFile) {
      try {
        const bytes = typeof descriptorFile.content === 'string'
          ? descriptorFile.content
          : descriptorFile.content.toString('utf8');
        const descriptor = JSON.parse(bytes);
        const descriptorHash = hashDomain(DOMAIN_PLUGIN_DESCRIPTOR, descriptor);
        if (descriptorHash !== manifest.plugin_descriptor_hash) {
          contentErrors.push('plugin descriptor hash does not match packaged plugin.json');
        }
        if (descriptor.name !== manifest.name || descriptor.version !== manifest.version) {
          contentErrors.push('plugin.json identity does not match artifact manifest');
        }
      } catch {
        contentErrors.push('packaged plugin.json is not valid canonical descriptor JSON');
      }
    }
    if (contentErrors.length > 0) {
      return { valid: false, errors: contentErrors };
    }
  }

  return { valid: true, errors: [] };
}
