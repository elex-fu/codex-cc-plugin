/** Strict local marketplace contract used by the R1 distribution verifier. */

import {
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { relative, resolve, sep } from 'node:path';

import { DOMAIN_MARKETPLACE_MANIFEST, hashDomain } from './schema/canonical.mjs';

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const INSTALLATION = new Set(['NOT_AVAILABLE', 'AVAILABLE', 'INSTALLED_BY_DEFAULT']);
const AUTHENTICATION = new Set(['ON_INSTALL', 'ON_USE']);

/** @param {unknown} value */
function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {Record<string,unknown>} value @param {Set<string>} allowed @param {string} label @param {string[]} errors */
function rejectUnknown(value, allowed, label, errors) {
  for (const key of Object.keys(value)) if (!allowed.has(key)) errors.push(`${label} has unknown field: ${key}`);
}

/** @param {unknown} value */
function validName(value) {
  return typeof value === 'string' && value.length <= 64 && NAME_RE.test(value);
}

/** @param {unknown} value */
function validLocalPath(value) {
  if (typeof value !== 'string' || !value.startsWith('./') || value.includes('\\') || value.includes('\0')) return false;
  const rest = value.slice(2);
  if (!rest) return false;
  return rest.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

/** @param {unknown} raw @param {number} index @param {string[]} errors */
function validateEntry(raw, index, errors) {
  if (!plainObject(raw)) {
    errors.push(`plugins[${index}] must be an object`);
    return;
  }
  const entry = /** @type {Record<string,unknown>} */ (raw);
  rejectUnknown(entry, new Set(['name', 'source', 'policy', 'category']), `plugins[${index}]`, errors);
  if (!validName(entry.name)) errors.push(`plugins[${index}].name is invalid`);
  if (typeof entry.category !== 'string' || !entry.category) errors.push(`plugins[${index}].category is required`);

  if (!plainObject(entry.source)) {
    errors.push(`plugins[${index}].source must be an object`);
  } else {
    const source = /** @type {Record<string,unknown>} */ (entry.source);
    rejectUnknown(source, new Set(['source', 'path']), `plugins[${index}].source`, errors);
    if (source.source !== 'local') errors.push(`plugins[${index}].source.source must be local`);
    if (!validLocalPath(source.path)) errors.push(`plugins[${index}].source.path is not a safe ./ path`);
  }

  if (!plainObject(entry.policy)) {
    errors.push(`plugins[${index}].policy must be an object`);
  } else {
    const policy = /** @type {Record<string,unknown>} */ (entry.policy);
    rejectUnknown(policy, new Set(['installation', 'authentication']), `plugins[${index}].policy`, errors);
    if (!INSTALLATION.has(/** @type {string} */ (policy.installation))) errors.push(`plugins[${index}].policy.installation is invalid`);
    if (!AUTHENTICATION.has(/** @type {string} */ (policy.authentication))) errors.push(`plugins[${index}].policy.authentication is invalid`);
  }
}

/**
 * @param {{marketplaceName:string,displayName:string,pluginName:string,category?:string}} config
 */
export function buildLocalMarketplace({ marketplaceName, displayName, pluginName, category = 'Engineering' }) {
  const value = {
    name: marketplaceName,
    interface: { displayName },
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: `./plugins/${pluginName}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category,
    }],
  };
  const validation = validateMarketplace(value);
  if (!validation.valid) throw new Error(`invalid generated marketplace: ${validation.errors.join('; ')}`);
  return value;
}

/** @param {unknown} value @returns {{valid:boolean,errors:string[]}} */
export function validateMarketplace(value) {
  /** @type {string[]} */
  const errors = [];
  if (!plainObject(value)) return { valid: false, errors: ['marketplace must be an object'] };
  const marketplace = /** @type {Record<string,unknown>} */ (value);
  rejectUnknown(marketplace, new Set(['name', 'interface', 'plugins']), 'marketplace', errors);
  if (!validName(marketplace.name)) errors.push('marketplace.name is invalid');
  if (!plainObject(marketplace.interface)
    || typeof /** @type {Record<string,unknown>} */ (marketplace.interface).displayName !== 'string'
    || !/** @type {Record<string,unknown>} */ (marketplace.interface).displayName) {
    errors.push('marketplace.interface.displayName is required');
  } else {
    rejectUnknown(/** @type {Record<string,unknown>} */ (marketplace.interface), new Set(['displayName']), 'marketplace.interface', errors);
  }
  if (!Array.isArray(marketplace.plugins) || marketplace.plugins.length === 0 || marketplace.plugins.length > 256) {
    errors.push('marketplace.plugins must contain 1..256 entries');
  } else {
    marketplace.plugins.forEach((entry, index) => validateEntry(entry, index, errors));
    const names = marketplace.plugins
      .filter((entry) => plainObject(entry))
      .map((entry) => /** @type {Record<string,unknown>} */ (entry).name)
      .filter((name) => typeof name === 'string');
    if (new Set(names).size !== names.length) errors.push('marketplace contains duplicate plugin names');
  }
  return { valid: errors.length === 0, errors: [...new Set(errors)] };
}

/**
 * Hash the catalog together with every artifact it resolves to.
 * @param {unknown} marketplace
 * @param {Record<string,string>} artifactHashes
 */
export function computeMarketplaceManifestHash(marketplace, artifactHashes) {
  const validation = validateMarketplace(marketplace);
  if (!validation.valid) throw new Error(`invalid marketplace: ${validation.errors.join('; ')}`);
  if (!plainObject(artifactHashes)) throw new Error('artifact hashes are required');
  const entries = /** @type {Array<Record<string,unknown>>} */ (/** @type {Record<string,unknown>} */ (marketplace).plugins);
  const expectedNames = entries.map((entry) => /** @type {string} */ (entry.name)).sort();
  const actualNames = Object.keys(artifactHashes).sort();
  if (expectedNames.length !== actualNames.length || expectedNames.some((name, index) => name !== actualNames[index])) {
    throw new Error('artifact hash set does not match marketplace plugins');
  }
  for (const [name, hash] of Object.entries(artifactHashes)) {
    if (!HASH_RE.test(hash)) throw new Error(`artifact hash is invalid for ${name}`);
  }
  return hashDomain(DOMAIN_MARKETPLACE_MANIFEST, {
    marketplace,
    plugin_artifacts: Object.fromEntries(Object.entries(artifactHashes).sort(([a], [b]) => a.localeCompare(b))),
  });
}

/** @param {string} root @param {string} candidate */
function assertContained(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('/')) throw new Error('plugin source escapes marketplace root');
}

/**
 * Resolve one strict local entry and verify the artifact at that location.
 * @param {string} marketplaceRoot
 * @param {unknown} rawEntry
 * @param {{verifyArtifact?:(root:string)=>{valid:boolean,errors:string[],manifest?:Record<string,unknown>}}} [deps]
 */
export async function resolveLocalMarketplacePlugin(marketplaceRoot, rawEntry, {
  verifyArtifact,
} = {}) {
  /** @type {string[]} */
  const errors = [];
  validateEntry(rawEntry, 0, errors);
  if (errors.length > 0) throw new Error(`invalid marketplace entry: ${errors.join('; ')}`);
  const entry = /** @type {Record<string,unknown>} */ (rawEntry);
  if (typeof verifyArtifact !== 'function') throw new Error('artifact verifier dependency is required');
  const source = /** @type {Record<string,unknown>} */ (entry.source);
  const rootStat = lstatSync(marketplaceRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('marketplace root must be a real directory');
  const realRoot = realpathSync(marketplaceRoot);
  const segments = /** @type {string} */ (source.path).slice(2).split('/');
  let cursor = realRoot;
  for (const segment of segments) {
    cursor = resolve(cursor, segment);
    assertContained(realRoot, cursor);
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink()) throw new Error('marketplace plugin path contains a symbolic link');
  }
  const pluginRoot = realpathSync(cursor);
  assertContained(realRoot, pluginRoot);
  if (!lstatSync(pluginRoot).isDirectory()) throw new Error('marketplace plugin root is not a directory');

  const manifestPath = resolve(pluginRoot, '.codex-plugin', 'plugin.json');
  const manifestStat = lstatSync(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) throw new Error('plugin descriptor is not a regular file');
  const descriptor = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!plainObject(descriptor)) throw new Error('plugin descriptor must be an object');
  if (descriptor.name !== entry.name) throw new Error('plugin descriptor name mismatch');

  const verified = await verifyArtifact(pluginRoot);
  const artifactHash = verified?.manifest?.artifact_hash;
  if (!verified?.valid || typeof artifactHash !== 'string' || !HASH_RE.test(artifactHash)) {
    throw new Error(`marketplace plugin artifact verification failed: ${(verified?.errors ?? []).join('; ')}`);
  }
  if (verified.manifest?.name !== undefined && verified.manifest.name !== descriptor.name) {
    throw new Error('artifact manifest name mismatch');
  }
  if (verified.manifest?.version !== undefined && verified.manifest.version !== descriptor.version) {
    throw new Error('artifact manifest version mismatch');
  }
  return Object.freeze({ pluginRoot, descriptor, artifactHash, artifactManifest: verified.manifest });
}
