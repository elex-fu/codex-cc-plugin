/**
 * Derive the current, fail-closed runtime bindings used by the capability gate.
 *
 * The binding scope is deliberately fixed. Reports, docs, tests and temporary
 * output never enter the source-tree digest, avoiding a report/hash feedback
 * loop. Every selected path must be a regular file reached without symlinks.
 */

import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { relative, resolve, sep } from 'node:path';

import { hashDomain } from './schema/canonical.mjs';
import { probeClaudeSurface, resolveExecutableIdentity } from './setup-probe.mjs';
import { SOURCE_POLICY_V2 } from './sources.mjs';
import { WORKSPACE_MANIFEST_POLICY_V2 } from './secret-canary.mjs';
import {
  CONFIGURED_ROOTS_MODE,
  WORKSPACE_POLICY_VERSION,
  workspacePolicyBindingDescriptor,
} from './workspace-policy.mjs';

const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const SOURCE_DIRECTORIES = Object.freeze(['mcp', 'qualification', 'skills']);
const SOURCE_FILES = Object.freeze([
  '.codex-plugin/plugin.json',
  '.mcp.json',
  'package-lock.json',
]);
const CAPSULE_SCHEMA_FILES = Object.freeze([
  'mcp/capsule.mjs',
  'mcp/result-parser.mjs',
  'mcp/schema/canonical.mjs',
  'mcp/schema/consult-schema.mjs',
  'mcp/schema/error-envelope.mjs',
]);
const SOURCE_POLICY_FILES = Object.freeze([
  'mcp/sources.mjs',
  'mcp/secret-canary.mjs',
  'mcp/workspace-policy.mjs',
  'mcp/schema/consult-schema.mjs',
]);

/** @param {string} path */
function toPosix(path) {
  return path.split(sep).join('/');
}

/** @param {import('node:crypto').BinaryLike} content */
function rawHash(content) {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** @param {string} realRoot @param {string} candidate @param {string} label */
function assertInside(realRoot, candidate, label) {
  const rel = relative(realRoot, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('/')) {
    throw new Error(`${label} escapes plugin root`);
  }
}

/** @param {string} realRoot @param {string} relPath */
function readRegularFile(realRoot, relPath) {
  const candidate = resolve(realRoot, relPath);
  assertInside(realRoot, candidate, relPath);
  let stat;
  try {
    stat = lstatSync(candidate);
  } catch (error) {
    throw new Error(`missing binding input ${relPath}: ${(/** @type {Error} */ (error)).message}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`binding input is a symbolic link: ${relPath}`);
  if (!stat.isFile()) throw new Error(`binding input is not a regular file: ${relPath}`);
  const resolved = realpathSync(candidate);
  assertInside(realRoot, resolved, relPath);
  const content = readFileSync(candidate);
  return {
    path: toPosix(relPath),
    size: stat.size,
    mode: stat.mode & 0o777,
    sha256: rawHash(content),
  };
}

/** @param {string} realRoot @param {string} relDir */
function walkRegularFiles(realRoot, relDir) {
  const absolute = resolve(realRoot, relDir);
  assertInside(realRoot, absolute, relDir);
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch (error) {
    throw new Error(`missing binding directory ${relDir}: ${(/** @type {Error} */ (error)).message}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`binding directory is a symbolic link: ${relDir}`);
  if (!stat.isDirectory()) throw new Error(`binding directory is not a directory: ${relDir}`);

  /** @type {Array<{path:string,size:number,mode:number,sha256:string}>} */
  const records = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((a, b) => Buffer.from(a.name).compare(Buffer.from(b.name)))) {
    const childRel = toPosix(`${relDir}/${entry.name}`);
    const childAbs = resolve(realRoot, childRel);
    const childStat = lstatSync(childAbs);
    if (childStat.isSymbolicLink()) throw new Error(`binding path contains a symbolic link: ${childRel}`);
    if (childStat.isDirectory()) {
      records.push(...walkRegularFiles(realRoot, childRel));
      continue;
    }
    if (!childStat.isFile()) throw new Error(`binding path is not a regular file: ${childRel}`);
    records.push(readRegularFile(realRoot, childRel));
  }
  return records;
}

/** @param {string} realRoot @param {string} domain @param {readonly string[]} paths */
function aggregateFiles(realRoot, domain, paths) {
  const records = paths.map((path) => readRegularFile(realRoot, path));
  return hashDomain(domain, records);
}

/** @param {string[]} roots */
function canonicalAllowedRoots(roots) {
  if (!Array.isArray(roots) || roots.length === 0) throw new Error('allowedRoots must contain at least one existing directory');
  const canonical = roots.map((root) => {
    if (typeof root !== 'string' || root.length === 0) throw new Error('allowed root must be a non-empty string');
    let resolved;
    try {
      resolved = realpathSync(root);
    } catch (error) {
      throw new Error(`cannot canonicalize allowed root: ${(/** @type {Error} */ (error)).message}`);
    }
    const stat = lstatSync(resolved);
    if (!stat.isDirectory()) throw new Error('allowed root is not a directory');
    return resolved;
  });
  return [...new Set(canonical)].sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
}

/**
 * @param {{pluginRoot:string,claudeExecutable:string,allowedRoots?:string[],workspacePolicy?:{version:string,mode:string,configured_roots:readonly string[]},signal?:AbortSignal}} config
 * @param {{resolveIdentity?:typeof resolveExecutableIdentity,probeSurface?:typeof probeClaudeSurface}} [deps]
 */
export async function deriveCurrentBindings(config, {
  resolveIdentity = resolveExecutableIdentity,
  probeSurface = probeClaudeSurface,
} = {}) {
  config?.signal?.throwIfAborted();
  if (!config || typeof config.pluginRoot !== 'string' || config.pluginRoot.length === 0) {
    throw new Error('pluginRoot is required');
  }
  const realRoot = realpathSync(config.pluginRoot);
  const rootStat = lstatSync(realRoot);
  if (!rootStat.isDirectory()) throw new Error('pluginRoot is not a directory');

  const sourceRecords = [
    ...SOURCE_FILES.map((path) => readRegularFile(realRoot, path)),
    ...SOURCE_DIRECTORIES.flatMap((path) => walkRegularFiles(realRoot, path)),
  ].sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path)));
  const sourceTreeHash = hashDomain('capability-source-tree', sourceRecords);
  const lockfileHash = readRegularFile(realRoot, 'package-lock.json').sha256;

  const identity = await resolveIdentity(config.claudeExecutable, { signal: config.signal });
  if (!identity || identity.status !== 'ok' || typeof identity.fileHash !== 'string' || !HASH_RE.test(identity.fileHash)) {
    throw new Error('Claude executable identity is unavailable');
  }
  config.signal?.throwIfAborted();
  const surface = await probeSurface(config.claudeExecutable, { signal: config.signal });
  if (!surface || surface.status !== 'ok') throw new Error('Claude CLI surface is unavailable');
  const surfaceHash = hashDomain('claude-cli-surface', {
    present_flags: [...(surface.presentFlags ?? [])].sort(),
    missing_flags: [...(surface.missingFlags ?? [])].sort(),
    has_safe_mode_flag: surface.hasSafeModeFlag ?? false,
    has_bare_flag: surface.hasBareFlag ?? false,
  });

  const workspacePolicy = config.workspacePolicy
    ? workspacePolicyBindingDescriptor(config.workspacePolicy)
    : workspacePolicyBindingDescriptor({
        version: WORKSPACE_POLICY_VERSION,
        mode: CONFIGURED_ROOTS_MODE,
        configured_roots: canonicalAllowedRoots(config.allowedRoots ?? []),
      });
  const byStage = {
    S0: {
      source_tree_hash: sourceTreeHash,
      lockfile_hash: lockfileHash,
    },
    S1: {
      source_tree_hash: sourceTreeHash,
      lockfile_hash: lockfileHash,
      claude_executable_hash: identity.fileHash,
      claude_surface_hash: surfaceHash,
    },
    S2: {
      server_artifact_hash: readRegularFile(realRoot, 'mcp/server.mjs').sha256,
      capsule_schema_hash: aggregateFiles(realRoot, 'capsule-schema-files', CAPSULE_SCHEMA_FILES),
      source_policy_hash: hashDomain('source-policy', {
        files_hash: aggregateFiles(realRoot, 'source-policy-files', SOURCE_POLICY_FILES),
        workspace_policy: workspacePolicy,
        source_policy: SOURCE_POLICY_V2,
        workspace_manifest_policy: WORKSPACE_MANIFEST_POLICY_V2,
      }),
    },
  };

  return Object.freeze({
    by_stage: Object.freeze({
      S0: Object.freeze(byStage.S0),
      S1: Object.freeze(byStage.S1),
      S2: Object.freeze(byStage.S2),
    }),
    binding_fingerprint: hashDomain('capability-bindings', byStage),
  });
}
