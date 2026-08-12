/**
 * R3 (M3) command policy loader and environment builder (plan §8).
 *
 * The command policy (`.codex/claude-tasks.json`) is committed by
 * Codex/the user — never writable by any task (plan §6 protected paths).
 * The Bridge loads it at task creation, binds the policy file hash and
 * each referenced command_definition_hash into the journal, and freezes
 * the resolved definitions as a task artifact. Claude can only ever name
 * a command_id from its TaskSpec; argv, cwd, env, timeouts and output
 * caps come exclusively from the frozen definition.
 *
 * Fail-closed rules (plan §8):
 *   - argv is an array of strings; shell strings are not representable.
 *   - argv[0] is a bare executable name resolved against a FIXED PATH,
 *     never the inherited one.
 *   - cwd must resolve inside the isolated clone.
 *   - network defaults to deny; anything but "deny" is rejected until a
 *     qualified sandbox backend exists (M4).
 *   - HOME/TMPDIR point at the task-private directory; the environment is
 *     an ALLOWLIST — credentials and proxy variables cannot leak because
 *     they are never copied in the first place.
 */

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, accessSync, constants } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { compileSchema } from './schema/json-schema.mjs';
import { hashDomain, canonicalJson } from './schema/canonical.mjs';
import { COMMAND_ID_PATTERN } from './schema/task-protocol.mjs';

export const COMMAND_POLICY_RELATIVE_PATH = '.codex/claude-tasks.json';
export const DOMAIN_COMMAND_DEFINITION = 'command-definition';
export const DOMAIN_COMMAND_ENVIRONMENT = 'command-environment';
export const DOMAIN_COMMAND_EXECUTABLE_QUALIFICATION = 'command-executable-qualification';

/** Fixed PATH for command resolution — the inherited PATH is never used. */
export const COMMAND_FIXED_PATH = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', dirname(process.execPath)].join(':');

const COMMAND_LIMITS = Object.freeze({
  timeout_ms: { minimum: 1000, maximum: 600_000 },
  max_stdout_bytes: { minimum: 1024, maximum: 4_194_304 },
  max_stderr_bytes: { minimum: 1024, maximum: 1_048_576 },
});

const globOrPathString = { type: 'string', minLength: 1, maxLength: 512 };

/** Per-command definition schema (validated entry-by-entry). */
export const COMMAND_DEFINITION_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    argv: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 4096 }, minItems: 1, maxItems: 64 },
    cwd: { type: 'string', minLength: 1, maxLength: 512 },
    timeout_ms: { type: 'integer', ...COMMAND_LIMITS.timeout_ms },
    network: { type: 'string', enum: ['deny'] },
    writable_paths: { type: 'array', items: globOrPathString, minItems: 0, maxItems: 16 },
    max_stdout_bytes: { type: 'integer', ...COMMAND_LIMITS.max_stdout_bytes },
    max_stderr_bytes: { type: 'integer', ...COMMAND_LIMITS.max_stderr_bytes },
  },
  required: ['argv'],
  additionalProperties: false,
});

/**
 * Top-level policy schema. The subset compiler only supports boolean
 * additionalProperties, so the commands map is validated per-entry with
 * COMMAND_DEFINITION_SCHEMA after the envelope check.
 */
export const COMMAND_POLICY_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    schema_version: { type: 'integer', enum: [1] },
    commands: { type: 'object', properties: {}, additionalProperties: true },
  },
  required: ['schema_version', 'commands'],
  additionalProperties: false,
});

const validatePolicyCompiled = compileSchema(COMMAND_POLICY_SCHEMA);
const validateDefinitionCompiled = compileSchema(COMMAND_DEFINITION_SCHEMA);

export class CommandPolicyError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'CommandPolicyError';
    this.code = code;
  }
}

/**
 * @param {Record<string, any>} definition
 */
export function commandDefinitionHash(definition) {
  return hashDomain(DOMAIN_COMMAND_DEFINITION, definition);
}

/**
 * Load and validate the command policy from a workspace root.
 * @param {string} canonicalRoot
 * @returns {{ok:true, policy:Record<string, any>, policyHash:string} | {ok:false, code:string, message:string}}
 */
export function loadCommandPolicy(canonicalRoot) {
  const policyPath = resolve(canonicalRoot, COMMAND_POLICY_RELATIVE_PATH);
  let raw;
  try {
    raw = readFileSync(policyPath, 'utf8');
  } catch {
    return { ok: false, code: 'COMMAND_POLICY_MISSING', message: `command policy file is not readable: ${COMMAND_POLICY_RELATIVE_PATH}` };
  }
  const policyHash = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'TASK_SPEC_INVALID', message: 'command policy is not valid JSON' };
  }
  const validation = validatePolicyCompiled(parsed);
  if (!validation.valid) {
    const reasons = validation.errors.map((e) => `${e.instance_path}: ${e.message}`).join('; ');
    return { ok: false, code: 'TASK_SPEC_INVALID', message: `command policy validation failed: ${reasons}` };
  }
  const policy = /** @type {Record<string, any>} */ (parsed);
  for (const [id, definition] of Object.entries(policy.commands)) {
    if (!new RegExp(COMMAND_ID_PATTERN).test(id)) {
      return { ok: false, code: 'TASK_SPEC_INVALID', message: `command id does not match ${COMMAND_ID_PATTERN}: ${id}` };
    }
    const definitionValidation = validateDefinitionCompiled(definition);
    if (!definitionValidation.valid) {
      const reasons = definitionValidation.errors.map((e) => `${e.instance_path}: ${e.message}`).join('; ');
      return { ok: false, code: 'TASK_SPEC_INVALID', message: `command "${id}" validation failed: ${reasons}` };
    }
    const check = validateCommandDefinition(/** @type {Record<string, any>} */ (definition));
    if (check !== null) {
      return { ok: false, code: 'TASK_SPEC_INVALID', message: `command "${id}": ${check}` };
    }
  }
  return { ok: true, policy, policyHash };
}

/**
 * Structural checks the schema cannot express (plan §8 security rules).
 * @param {Record<string, any>} definition @returns {string | null} violation
 */
function validateCommandDefinition(definition) {
  const argv0 = /** @type {string} */ (definition.argv[0]);
  if (argv0.includes('/') || argv0.includes('\\')) {
    return `argv[0] must be a bare executable name resolved via the fixed PATH: ${argv0}`;
  }
  if (definition.cwd !== undefined) {
    const cwd = /** @type {string} */ (definition.cwd);
    if (cwd.startsWith('/') || cwd.split('/').includes('..')) {
      return `cwd must stay inside the isolated clone: ${cwd}`;
    }
  }
  for (const path of /** @type {string[]} */ (definition.writable_paths ?? [])) {
    if (path.startsWith('/') || path.split('/').includes('..')) {
      return `writable_paths entry escapes the clone: ${path}`;
    }
  }
  return null;
}

/**
 * Resolve the command definitions a TaskSpec references. Unknown ids fail
 * closed — a task may only ever name commands the policy defines.
 * @param {Record<string, any>} policy @param {string[]} commandIds
 * @returns {{resolved: Array<{command_id:string, definition:Record<string, any>, command_definition_hash:string}>} | {error:string}}
 */
export function resolveTaskCommands(policy, commandIds) {
  const commands = /** @type {Record<string, Record<string, any>>} */ (policy.commands);
  const resolved = [];
  for (const id of commandIds) {
    const definition = commands[id];
    if (definition === undefined) {
      return { error: `command_id is not registered in the command policy: ${id}` };
    }
    resolved.push({
      command_id: id,
      definition: {
        argv: definition.argv,
        cwd: definition.cwd ?? '.',
        timeout_ms: definition.timeout_ms ?? 120_000,
        network: definition.network ?? 'deny',
        writable_paths: definition.writable_paths ?? [],
        max_stdout_bytes: definition.max_stdout_bytes ?? 1_048_576,
        max_stderr_bytes: definition.max_stderr_bytes ?? 262_144,
      },
      command_definition_hash: commandDefinitionHash(definition),
    });
  }
  return { resolved };
}

/**
 * Resolve argv[0] against the FIXED PATH; the result must be an
 * executable regular file. Never touches the inherited PATH.
 * @param {string} name @returns {string | null} absolute path
 */
export function resolveExecutable(name) {
  for (const dir of COMMAND_FIXED_PATH.split(':')) {
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch { /* not here or not executable */ }
  }
  return null;
}

/**
 * Derive a stable, content-addressed qualification ID for a command
 * executable resolved through the fixed PATH. This is a read-only identity
 * observation, not proof that the command was executed successfully: the
 * command policy, sandbox and runner still gate execution independently.
 * @param {string} name
 * @param {{realpath:string, sha256:string, size:number}} identity
 * @returns {string}
 */
export function executableQualificationId(name, identity) {
  return hashDomain(DOMAIN_COMMAND_EXECUTABLE_QUALIFICATION, {
    command_name: name,
    realpath: identity.realpath,
    sha256: identity.sha256,
    size: identity.size,
  });
}

/**
 * Resolve and hash a registered executable for a task binding. The realpath
 * and content hash are persisted with the frozen command definition, along
 * with a stable qualification ID, so a later run cannot silently use a
 * different binary at the same argv[0].
 * @param {string} name
 * @returns {{realpath:string, sha256:string, size:number, qualification_id:string} | null}
 */
export function resolveExecutableIdentity(name) {
  const resolved = resolveExecutable(name);
  if (resolved === null) return null;
  try {
    const realpath = realpathSync(resolved);
    const stat = statSync(realpath);
    if (!stat.isFile()) return null;
    const identity = {
      realpath,
      sha256: `sha256:${createHash('sha256').update(readFileSync(realpath)).digest('hex')}`,
      size: stat.size,
    };
    return { ...identity, qualification_id: executableQualificationId(name, identity) };
  } catch {
    return null;
  }
}

/**
 * Compare a live executable observation with the identity frozen into a
 * managed task.  The qualification id is part of the binding when present;
 * legacy task artifacts may omit it, but can never omit the path, bytes or
 * size checks.  This helper is shared by the preflight drift sweep and the
 * last-moment command runner check so those gates cannot silently diverge.
 * @param {{realpath?:unknown, sha256?:unknown, size?:unknown, qualification_id?:unknown}} expected
 * @param {{realpath?:unknown, sha256?:unknown, size?:unknown, qualification_id?:unknown} | null} current
 * @returns {boolean}
 */
export function executableIdentityMatches(expected, current) {
  if (current === null || typeof current !== 'object' || expected === null || typeof expected !== 'object') return false;
  return expected.realpath === current.realpath
    && expected.sha256 === current.sha256
    && expected.size === current.size
    && (expected.qualification_id === undefined || expected.qualification_id === current.qualification_id);
}

/**
 * Build the allowlisted command environment (plan §8). Everything not
 * listed here simply does not exist for the child process — this is the
 * credential/proxy filter.
 * @param {object} input
 * @param {string} input.homeDir - task-private directory (must exist)
 * @returns {{env: Record<string, string>, environment_hash: string}}
 */
export function buildCommandEnvironment({ homeDir }) {
  const env = {
    PATH: COMMAND_FIXED_PATH,
    HOME: homeDir,
    TMPDIR: homeDir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'UTC',
    CI: 'true',
    NO_COLOR: '1',
  };
  return { env, environment_hash: hashDomain(DOMAIN_COMMAND_ENVIRONMENT, env) };
}

/**
 * Resolve a definition cwd inside the clone, verifying containment.
 * @param {string} cloneDir @param {string} cwd
 * @returns {string | null} absolute cwd, or null when it escapes
 */
export function resolveCommandCwd(cloneDir, cwd) {
  const root = resolve(cloneDir);
  const absolute = resolve(root, cwd);
  if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) return null;
  return absolute;
}

/** @param {Record<string, string>} env */
export function canonicalEnvJson(env) {
  return canonicalJson(env);
}
