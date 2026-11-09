/** Privacy-minimal workspace bindings for resumable full-access Claude sessions. */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';

import {
  DOMAIN_FULL_ACCESS_SESSION_RECORD,
  DOMAIN_FULL_ACCESS_WORKSPACE,
  canonicalJson,
  hashDomain,
} from './schema/canonical.mjs';

export const FULL_ACCESS_SESSION_SCHEMA_VERSION = 1;
export const FULL_ACCESS_SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const HASH = /^sha256:[0-9a-f]{64}$/;
const MAX_RECORD_BYTES = 32_768;
const USAGE_KEYS = Object.freeze(['cost_usd', 'duration_ms', 'input_tokens', 'output_tokens', 'turns']);

export class FullAccessSessionStoreError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'FullAccessSessionStoreError';
    this.code = code;
  }
}

/** @param {string} root @param {string} candidate */
function assertInside(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('/')) {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session metadata path is invalid');
  }
}

/** @param {string} path */
function assertDirectory(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session metadata directory is invalid');
  }
}

/** @param {string} stateRoot */
function sessionRoot(stateRoot) {
  return resolve(stateRoot, 'full-access-sessions');
}

/** @param {string} stateRoot */
function prepareStore(stateRoot) {
  const root = sessionRoot(stateRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertDirectory(root);
  return root;
}

/** @param {string} path @param {unknown} value @param {boolean} [exclusive] */
export function atomicWriteJson(path, value, exclusive = false) {
  const directory = dirname(path);
  const temporary = resolve(directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  let directoryFd;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, `${canonicalJson(value)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (exclusive) {
      try {
        linkSync(temporary, path);
      } catch (error) {
        if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'EEXIST') return false;
        throw error;
      }
    } else {
      renameSync(temporary, path);
    }
    directoryFd = openSync(directory, 'r');
    fsyncSync(directoryFd);
    return true;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
    if (directoryFd !== undefined) try { closeSync(directoryFd); } catch {}
    rmSync(temporary, { force: true });
  }
}

/** @param {string} path */
function readStableJson(path) {
  let fd;
  try {
    const pathStat = lstatSync(path);
    if (pathStat.isSymbolicLink()
      || !pathStat.isFile()
      || pathStat.nlink !== 1
      || pathStat.size > MAX_RECORD_BYTES) throw new Error();
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile()
      || before.dev !== pathStat.dev
      || before.ino !== pathStat.ino
      || before.size !== pathStat.size) throw new Error();
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    if (bytes.length !== before.size
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs) throw new Error();
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return /** @type {Record<string,unknown>} */ (parsed);
  } catch {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session metadata is invalid');
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

/** @param {unknown} value */
export function normalizeFullAccessSessionId(value) {
  return typeof value === 'string' && FULL_ACCESS_SESSION_ID.test(value)
    ? value.toLowerCase()
    : null;
}

/** @param {string} canonicalWorkspaceRoot */
export function fullAccessWorkspaceIdentity(canonicalWorkspaceRoot) {
  if (typeof canonicalWorkspaceRoot !== 'string' || canonicalWorkspaceRoot.length === 0) {
    throw new TypeError('canonical workspace root is required');
  }
  return hashDomain(DOMAIN_FULL_ACCESS_WORKSPACE, { canonical_workspace_root: canonicalWorkspaceRoot });
}

/** @param {unknown} value */
function usageValue(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** @param {unknown} value */
function normalizedUsage(value) {
  const usage = value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string,unknown>} */ (value)
    : {};
  return {
    cost_usd: usageValue(usage.cost_usd),
    duration_ms: usageValue(usage.duration_ms),
    input_tokens: usageValue(usage.input_tokens),
    output_tokens: usageValue(usage.output_tokens),
    turns: usageValue(usage.turns),
  };
}

/** @param {number|null} previous @param {number|null} current */
function sumUsage(previous, current) {
  return previous === null && current === null ? null : (previous ?? 0) + (current ?? 0);
}

/** @param {unknown} value */
function timestamp(value) {
  const milliseconds = value === undefined
    ? Date.now()
    : value instanceof Date
      ? value.getTime()
      : typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Date.parse(value)
          : Number.NaN;
  if (!Number.isFinite(milliseconds)) {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session timestamp is invalid');
  }
  return new Date(milliseconds).toISOString();
}

/** @param {Record<string,unknown>} record */
function validateRecord(record) {
  const expectedKeys = [
    'cumulative_usage',
    'created_at',
    'invocation_count',
    'model',
    'record_hash',
    'schema_version',
    'session_id',
    'updated_at',
    'workspace_identity_hash',
  ].sort().join(',');
  if (Object.keys(record).sort().join(',') !== expectedKeys
    || record.schema_version !== FULL_ACCESS_SESSION_SCHEMA_VERSION
    || normalizeFullAccessSessionId(record.session_id) !== record.session_id
    || !HASH.test(/** @type {string} */ (record.workspace_identity_hash))
    || typeof record.model !== 'string'
    || record.model.length === 0
    || record.model.length > 128
    || !Number.isSafeInteger(record.invocation_count)
    || /** @type {number} */ (record.invocation_count) < 1
    || typeof record.created_at !== 'string'
    || timestamp(record.created_at) !== record.created_at
    || typeof record.updated_at !== 'string'
    || timestamp(record.updated_at) !== record.updated_at) {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session metadata is invalid');
  }
  const rawUsage = record.cumulative_usage;
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)
    || Object.keys(rawUsage).sort().join(',') !== [...USAGE_KEYS].sort().join(',')) {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session usage metadata is invalid');
  }
  const usage = /** @type {Record<string,unknown>} */ (rawUsage);
  for (const key of USAGE_KEYS) {
    if (usage[key] !== null && usageValue(usage[key]) === null) {
      throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session usage metadata is invalid');
    }
  }
  const { record_hash: recordHash, ...core } = record;
  if (typeof recordHash !== 'string'
    || recordHash !== hashDomain(DOMAIN_FULL_ACCESS_SESSION_RECORD, core)) {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session metadata integrity check failed');
  }
  return /** @type {Record<string,any>} */ (record);
}

/**
 * @param {{stateRoot:string,sessionId:string}} options
 * @returns {Record<string,any>|null}
 */
export function loadFullAccessSession({ stateRoot, sessionId }) {
  const id = normalizeFullAccessSessionId(sessionId);
  if (!id) throw new FullAccessSessionStoreError('INVALID_INPUT', 'session id is invalid');
  const root = sessionRoot(stateRoot);
  try {
    assertDirectory(root);
  } catch (error) {
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') return null;
    throw error;
  }
  const path = resolve(root, `${id}.json`);
  assertInside(root, path);
  try {
    lstatSync(path);
  } catch (error) {
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') return null;
    throw error;
  }
  const record = validateRecord(readStableJson(path));
  if (record.session_id !== id) {
    throw new FullAccessSessionStoreError('SESSION_VERSION_MISMATCH', 'session metadata identity mismatch');
  }
  return record;
}

/**
 * @param {{stateRoot:string,sessionId:string,workspaceIdentity:string,model:string,usage:unknown,now?:string|number|Date}} options
 */
export function recordFullAccessSession({ stateRoot, sessionId, workspaceIdentity, model, usage, now }) {
  const id = normalizeFullAccessSessionId(sessionId);
  if (!id || !HASH.test(workspaceIdentity) || typeof model !== 'string' || model.length === 0 || model.length > 128) {
    throw new FullAccessSessionStoreError('INVALID_INPUT', 'session metadata input is invalid');
  }
  const root = prepareStore(stateRoot);
  const previous = loadFullAccessSession({ stateRoot, sessionId: id });
  if (previous && previous.workspace_identity_hash !== workspaceIdentity) {
    throw new FullAccessSessionStoreError('SESSION_SCOPE_MISMATCH', 'session belongs to another workspace');
  }
  const currentUsage = normalizedUsage(usage);
  const previousUsage = previous ? normalizedUsage(previous.cumulative_usage) : normalizedUsage(undefined);
  const updatedAt = timestamp(now);
  const core = {
    schema_version: FULL_ACCESS_SESSION_SCHEMA_VERSION,
    session_id: id,
    workspace_identity_hash: workspaceIdentity,
    model,
    created_at: previous?.created_at ?? updatedAt,
    updated_at: updatedAt,
    invocation_count: (previous?.invocation_count ?? 0) + 1,
    cumulative_usage: {
      cost_usd: sumUsage(previousUsage.cost_usd, currentUsage.cost_usd),
      duration_ms: sumUsage(previousUsage.duration_ms, currentUsage.duration_ms),
      input_tokens: sumUsage(previousUsage.input_tokens, currentUsage.input_tokens),
      output_tokens: sumUsage(previousUsage.output_tokens, currentUsage.output_tokens),
      turns: sumUsage(previousUsage.turns, currentUsage.turns),
    },
  };
  const record = {
    ...core,
    record_hash: hashDomain(DOMAIN_FULL_ACCESS_SESSION_RECORD, core),
  };
  const path = resolve(root, `${id}.json`);
  assertInside(root, path);
  atomicWriteJson(path, record);
  return validateRecord(record);
}

/**
 * Return recovery metadata for one canonical workspace. Prompt and result text
 * are never stored, and the workspace identity hash stays internal.
 * @param {{stateRoot:string,workspaceIdentity:string,limit?:number}} options
 */
export function listFullAccessSessions({ stateRoot, workspaceIdentity, limit = 20 }) {
  if (!HASH.test(workspaceIdentity) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new FullAccessSessionStoreError('INVALID_INPUT', 'session list input is invalid');
  }
  const root = sessionRoot(stateRoot);
  try {
    assertDirectory(root);
  } catch (error) {
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') {
      return { sessions: [], invalid_record_count: 0 };
    }
    throw error;
  }
  const sessions = [];
  let invalidRecordCount = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const match = /^([0-9a-f-]{36})\.json$/i.exec(entry.name);
    if (!match) continue;
    if (!entry.isFile()) {
      invalidRecordCount += 1;
      continue;
    }
    try {
      const record = loadFullAccessSession({
        stateRoot,
        sessionId: /** @type {string} */ (match[1]),
      });
      if (record?.workspace_identity_hash === workspaceIdentity) sessions.push(record);
    } catch {
      invalidRecordCount += 1;
    }
  }
  sessions.sort((left, right) => right.updated_at.localeCompare(left.updated_at)
    || left.session_id.localeCompare(right.session_id));
  return {
    sessions: sessions.slice(0, limit).map((record) => ({
      session_id: record.session_id,
      model: record.model,
      created_at: record.created_at,
      updated_at: record.updated_at,
      invocation_count: record.invocation_count,
      cumulative_usage: record.cumulative_usage,
    })),
    invalid_record_count: invalidRecordCount,
  };
}
