/** Resolve and enforce the workspace boundary used by claude_consult. */

import { lstatSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, relative, sep } from 'node:path';

export const WORKSPACE_POLICY_VERSION = 'workspace-policy-v1';
export const REQUEST_SCOPED_MODE = 'request_scoped_explicit_v1';
export const CONFIGURED_ROOTS_MODE = 'configured_roots_v1';

/** @param {string} parent @param {string} candidate */
function isWithin(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** @param {unknown} value @param {string} label */
function assertAbsolutePath(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty absolute path`);
  if (value.includes('\0') || !isAbsolute(value)) throw new Error(`${label} must be an absolute path`);
  if (value.split(sep).some((segment) => segment === '..')) throw new Error(`${label} must not contain dot-dot segments`);
}

/** @param {string[]} roots */
function canonicalConfiguredRoots(roots) {
  if (!Array.isArray(roots) || roots.length === 0) throw new Error('configured roots must not be empty');
  const canonical = roots.map((root) => {
    assertAbsolutePath(root, 'configured root');
    const resolved = realpathSync(root);
    if (!lstatSync(resolved).isDirectory()) throw new Error('configured root must be a directory');
    return resolved;
  });
  return [...new Set(canonical)].sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
}

/**
 * An absent ALLOWED_WORKSPACE_ROOTS selects the install-safe, request-scoped
 * mode. An explicitly configured value remains a strict administrator policy.
 *
 * @param {Record<string,string|undefined>} [env]
 */
export function resolveWorkspacePolicy(env = process.env) {
  const raw = env.ALLOWED_WORKSPACE_ROOTS;
  if (raw === undefined || raw === '') {
    return Object.freeze({
      version: WORKSPACE_POLICY_VERSION,
      mode: REQUEST_SCOPED_MODE,
      configured_roots: Object.freeze([]),
    });
  }
  const declared = raw.split(delimiter);
  if (declared.some((root) => root.length === 0)) throw new Error('ALLOWED_WORKSPACE_ROOTS contains an empty root');
  for (const root of declared) assertAbsolutePath(root, 'configured root');
  return Object.freeze({
    version: WORKSPACE_POLICY_VERSION,
    mode: CONFIGURED_ROOTS_MODE,
    configured_roots: Object.freeze([...declared]),
  });
}

/**
 * Return the canonical policy facts that are sealed into S2 qualification.
 * Request-scoped mode intentionally does not bind an installation cwd or a
 * particular project; each invocation is narrowed separately.
 *
 * @param {{version:string,mode:string,configured_roots:readonly string[]}} policy
 */
export function workspacePolicyBindingDescriptor(policy) {
  if (!policy || policy.version !== WORKSPACE_POLICY_VERSION) throw new Error('unsupported workspace policy version');
  if (policy.mode === REQUEST_SCOPED_MODE) {
    if (!Array.isArray(policy.configured_roots) || policy.configured_roots.length !== 0) {
      throw new Error('request-scoped workspace policy must not contain configured roots');
    }
    return Object.freeze({ version: WORKSPACE_POLICY_VERSION, mode: REQUEST_SCOPED_MODE, configured_roots: Object.freeze([]) });
  }
  if (policy.mode !== CONFIGURED_ROOTS_MODE) throw new Error('unsupported workspace policy mode');
  return Object.freeze({
    version: WORKSPACE_POLICY_VERSION,
    mode: CONFIGURED_ROOTS_MODE,
    configured_roots: Object.freeze(canonicalConfiguredRoots([...policy.configured_roots])),
  });
}

/**
 * Authorize one explicit workspace. Even configured-root mode returns only the
 * requested canonical workspace as the source resolver root, applying least
 * privilege to the current call.
 *
 * @param {unknown} requestedRoot
 * @param {{version:string,mode:string,configured_roots:readonly string[]}} policy
 */
export async function authorizeWorkspace(requestedRoot, policy) {
  try {
    assertAbsolutePath(requestedRoot, 'workspace_root');
  } catch {
    return { ok: false, code: 'WORKSPACE_NOT_ALLOWED', message: 'workspace is not allowed' };
  }

  let descriptor;
  let canonical;
  try {
    descriptor = workspacePolicyBindingDescriptor(policy);
    canonical = await realpath(/** @type {string} */ (requestedRoot));
    if (!lstatSync(canonical).isDirectory()) throw new Error('workspace is not a directory');
  } catch {
    return { ok: false, code: 'WORKSPACE_NOT_ALLOWED', message: 'workspace is not allowed' };
  }

  if (descriptor.mode === CONFIGURED_ROOTS_MODE
    && !descriptor.configured_roots.some((root) => isWithin(root, canonical))) {
    return { ok: false, code: 'WORKSPACE_NOT_ALLOWED', message: 'workspace is not allowed' };
  }
  return {
    ok: true,
    canonical,
    allowed_roots: [canonical],
    policy_mode: descriptor.mode,
  };
}
