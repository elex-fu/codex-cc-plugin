/**
 * Read-only project command-policy/executable probe.
 *
 * Setup can use this boundary to explain which registered project commands are
 * available before a task is created.  It deliberately does not execute an
 * argv, invoke a package manager, install dependencies, or consult the
 * network.  The policy is validated by the existing command-policy module and
 * every executable is resolved through its fixed PATH identity helper.
 *
 * The result contains policy and qualification hashes plus command IDs only;
 * policy bodies, argv arguments, absolute paths and credentials never leave
 * the project checkout.
 */

import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  loadCommandPolicy,
  resolveExecutableIdentity,
} from './command-policy.mjs';

export const PROJECT_COMMAND_PROBE_SCHEMA_VERSION = 1;
export const PROJECT_COMMAND_PROBE_LIMITS = Object.freeze({
  maxPolicyBytes: 256 * 1024,
  maxCommands: 32,
});

/** @param {string} root @param {string} path */
function pathInside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !rel.includes(`${sep}..${sep}`));
}

/** @param {import('node:fs').Stats} before @param {import('node:fs').Stats} after */
function sameFile(before, after) {
  return before.isFile()
    && !before.isSymbolicLink()
    && after.isFile()
    && !after.isSymbolicLink()
    && before.dev === after.dev
    && before.ino === after.ino
    && before.nlink === after.nlink
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs;
}

/**
 * Inspect every component of the policy path.  `loadCommandPolicy` performs
 * schema validation but intentionally does not own this filesystem boundary;
 * the setup probe rejects symlinked policy paths and hard-linked policy files
 * before asking it to parse the content.
 * @param {string} root
 * @returns {{ok:true, path:string, stat:import('node:fs').Stats} | {ok:false, status:'unavailable'|'rejected', code:string, message:string}}
 */
function inspectPolicyPath(root) {
  let current = root;
  for (const [index, part] of ['.codex', 'claude-tasks.json'].entries()) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') {
        return { ok: false, status: 'unavailable', code: 'COMMAND_POLICY_MISSING', message: 'project command policy is missing' };
      }
      return { ok: false, status: 'unavailable', code: 'COMMAND_POLICY_UNAVAILABLE', message: 'project command policy is unavailable' };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_SYMLINK', message: 'project command policy path contains a symlink' };
    }
    if (!pathInside(root, current)) {
      return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_ESCAPE', message: 'project command policy path escapes the project' };
    }
    if (index === 0 && !stat.isDirectory()) {
      return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_NOT_DIRECTORY', message: 'project command policy directory is not a directory' };
    }
    if (index === 1) {
      if (!stat.isFile()) {
        return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_SPECIAL_FILE', message: 'project command policy is not a regular file' };
      }
      if (stat.nlink > 1) {
        return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_HARDLINK', message: 'project command policy is hard-linked' };
      }
      return { ok: true, path: current, stat };
    }
  }
  return { ok: false, status: 'unavailable', code: 'COMMAND_POLICY_UNAVAILABLE', message: 'project command policy is unavailable' };
}

/**
 * @typedef {{ok:true,maxPolicyBytes:number,maxCommands:number} | {ok:false,status:'rejected',code:string,message:string}} ProbeLimits
 */

/** @param {unknown} options @returns {ProbeLimits} */
function readOptions(options) {
  if (options === undefined) return { ok: true, ...PROJECT_COMMAND_PROBE_LIMITS };
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_PROBE_OPTIONS_INVALID', message: 'probe options must be an object' };
  }
  const record = /** @type {Record<string, unknown>} */ (options);
  const unknown = Object.keys(record).filter((key) => !['maxPolicyBytes', 'maxCommands'].includes(key));
  if (unknown.length > 0) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_PROBE_OPTIONS_INVALID', message: 'probe options contain unknown fields' };
  }
  const maxPolicyBytes = record.maxPolicyBytes ?? PROJECT_COMMAND_PROBE_LIMITS.maxPolicyBytes;
  const maxCommands = record.maxCommands ?? PROJECT_COMMAND_PROBE_LIMITS.maxCommands;
  if (typeof maxPolicyBytes !== 'number' || !Number.isSafeInteger(maxPolicyBytes) || maxPolicyBytes < 1 || maxPolicyBytes > PROJECT_COMMAND_PROBE_LIMITS.maxPolicyBytes) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_PROBE_OPTIONS_INVALID', message: 'maxPolicyBytes exceeds the probe limit' };
  }
  if (typeof maxCommands !== 'number' || !Number.isSafeInteger(maxCommands) || maxCommands < 1 || maxCommands > PROJECT_COMMAND_PROBE_LIMITS.maxCommands) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_PROBE_OPTIONS_INVALID', message: 'maxCommands exceeds the probe limit' };
  }
  return { ok: true, maxPolicyBytes, maxCommands };
}

/** @param {string} raw */
function policyHash(raw) {
  return `sha256:${createHash('sha256').update(raw).digest('hex')}`;
}

/**
 * Probe a project's registered command definitions without spawning them.
 *
 * @param {string} projectRoot
 * @param {{maxPolicyBytes?:number, maxCommands?:number}} [options]
 * @returns {{ok:true, status:'qualified', schema_version:number, policy_hash:string, commands:Array<{command_id:string,status:'qualified'|'unavailable',qualification_id?:string,reason_code?:string}>} | {ok:false, status:'unavailable'|'rejected', code:string, message:string, policy_hash?:string, commands?:Array<{command_id:string,status:'qualified'|'unavailable',qualification_id?:string,reason_code?:string}>}}
 */
export function probeProjectCommandPolicy(projectRoot, options) {
  const limits = readOptions(options);
  if (!limits.ok) return limits;
  if (typeof projectRoot !== 'string' || projectRoot.length === 0 || projectRoot.length > 4096) {
    return { ok: false, status: 'rejected', code: 'PROJECT_ROOT_INVALID', message: 'project root must be a non-empty path' };
  }

  let root;
  try {
    const rootStat = lstatSync(projectRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, status: 'rejected', code: 'PROJECT_ROOT_INVALID', message: 'project root must be a real directory' };
    }
    root = realpathSync(projectRoot);
  } catch {
    return { ok: false, status: 'unavailable', code: 'PROJECT_ROOT_UNAVAILABLE', message: 'project root is unavailable' };
  }

  const inspected = inspectPolicyPath(root);
  if (!inspected.ok) return inspected;
  if (inspected.stat.size > limits.maxPolicyBytes) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_SIZE_LIMIT', message: 'project command policy exceeds the probe limit' };
  }

  let raw;
  try {
    raw = readFileSync(inspected.path, 'utf8');
    const after = lstatSync(inspected.path);
    if (!sameFile(inspected.stat, after) || Buffer.byteLength(raw, 'utf8') !== inspected.stat.size) {
      return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_CHANGED', message: 'project command policy changed while it was read' };
    }
  } catch {
    return { ok: false, status: 'unavailable', code: 'COMMAND_POLICY_UNAVAILABLE', message: 'project command policy cannot be read' };
  }

  const rawHash = policyHash(raw);
  let loaded;
  try {
    loaded = loadCommandPolicy(root);
  } catch {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_CHANGED', message: 'project command policy changed while it was validated' };
  }
  const postValidation = inspectPolicyPath(root);
  if (!postValidation.ok || !sameFile(inspected.stat, postValidation.stat)) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_CHANGED', message: 'project command policy changed while it was validated' };
  }
  if (!loaded.ok) {
    if (loaded.code === 'COMMAND_POLICY_MISSING') {
      return { ok: false, status: 'unavailable', code: 'COMMAND_POLICY_MISSING', message: 'project command policy is missing' };
    }
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_INVALID', message: 'project command policy failed validation' };
  }
  // `loadCommandPolicy` intentionally owns the canonical schema/hash behavior
  // and re-reads the file.  Refuse a race rather than mixing two generations.
  if (loaded.policyHash !== rawHash) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_CHANGED', message: 'project command policy changed while it was validated' };
  }

  const commandIds = Object.keys(loaded.policy.commands).sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
  if (commandIds.length > limits.maxCommands) {
    return { ok: false, status: 'rejected', code: 'PROJECT_COMMAND_POLICY_COMMAND_LIMIT', message: 'project command policy has too many commands' };
  }

  /** @type {Array<{command_id:string,status:'qualified'|'unavailable',qualification_id?:string,reason_code?:string}>} */
  const commands = [];
  let unavailable = false;
  for (const commandId of commandIds) {
    const executable = loaded.policy.commands[commandId].argv[0];
    const identity = resolveExecutableIdentity(executable);
    if (identity === null) {
      unavailable = true;
      commands.push({ command_id: commandId, status: 'unavailable', reason_code: 'COMMAND_EXECUTABLE_UNAVAILABLE' });
    } else {
      commands.push({ command_id: commandId, status: 'qualified', qualification_id: identity.qualification_id });
    }
  }
  if (unavailable) {
    return {
      ok: false,
      status: 'unavailable',
      code: 'COMMAND_EXECUTABLE_UNAVAILABLE',
      message: 'one or more project command executables are unavailable on the fixed PATH',
      policy_hash: loaded.policyHash,
      commands,
    };
  }
  return {
    ok: true,
    status: 'qualified',
    schema_version: PROJECT_COMMAND_PROBE_SCHEMA_VERSION,
    policy_hash: loaded.policyHash,
    commands,
  };
}
