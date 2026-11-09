/** Cross-process admission and recovery for direct Claude runs. */

import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomicWriteJson, normalizeFullAccessSessionId } from './full-access-session-store.mjs';
import { failureEnvelope } from './schema/error-envelope.mjs';

const SHA256 = /^sha256:[0-9a-f]{64}$/;
const RUN_ID = /^([1-9][0-9]{0,14})-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const START_FILE = /^([1-9][0-9]{0,14})\.start\.json$/;
const START_GRACE_MS = 30_000;
const MAX_FILE_BYTES = 512 * 1024;

/**
 * @typedef {object} RunSpec
 * @property {'background'|'synchronous'} mode
 * @property {string} request_hash
 * @property {string|null} idempotency_hash
 * @property {string} session_id
 * @property {boolean} resume
 * @property {string} model
 * @property {string|null} git_head
 *
 * @typedef {RunSpec & {schema_version:1, run_id:string, ordinal:number, launcher_pid:number, created_ms:number}} Run
 * @typedef {{pid:number|null, at:number}} Claim
 * @typedef {'completed'|'failed'|'cancelled'|'interrupted'} TerminalState
 * @typedef {{state:TerminalState, body:Record<string,unknown>, is_error:boolean, cleanup_verified:boolean, finished_ms:number}} Outcome
 */

export class FullAccessRunError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {unknown} error */
function missing(error) {
  return (/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT';
}

/** @param {unknown} value @returns {value is number} */
function validPid(value) {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

/** Probing a persisted PID is conservative. Only a live owner signals its child.
 * @param {number} pid @param {boolean} [group]
 */
function processPresent(pid, group = false) {
  try {
    process.kill(group ? -pid : pid, 0);
    return true;
  } catch (error) {
    return (/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ESRCH';
  }
}

/** @param {string} path */
function readJson(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (stat.mode & 0o077) !== 0) {
      throw new Error('invalid run file');
    }
    const value = JSON.parse(readFileSync(fd, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid run object');
    return value;
  } catch (error) {
    if (missing(error)) return null;
    throw new FullAccessRunError('TASK_STATE_CORRUPTED', 'Claude run data could not be read safely');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** @param {string} path */
function assertDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new FullAccessRunError('TASK_STATE_CORRUPTED', 'Claude run directory is not private');
  }
}

/** @param {unknown} value @returns {value is string} */
export function validFullAccessRunId(value) {
  return typeof value === 'string' && RUN_ID.test(value);
}

/**
 * Admission records occupy immutable, increasing slots. The exclusive link of
 * the next slot is the workspace lock and idempotency commit in one operation.
 * A slot is never removed or reused, including after a crash.
 * @param {string} stateRoot
 * @param {string} workspaceIdentity
 */
export function openFullAccessRunStore(stateRoot, workspaceIdentity) {
  if (!SHA256.test(workspaceIdentity)) throw new Error('invalid workspace identity');
  const runsRoot = resolve(stateRoot, 'full-access-runs');
  const root = resolve(runsRoot, workspaceIdentity.slice(7));

  /** @param {number} ordinal @param {string} type */
  function path(ordinal, type) {
    return resolve(root, `${ordinal}.${type}.json`);
  }

  function ordinals() {
    try {
      assertDirectory(runsRoot);
      assertDirectory(root);
      return readdirSync(root).flatMap((name) => {
        const match = START_FILE.exec(name);
        return match ? [Number(match[1])] : [];
      }).sort((left, right) => right - left);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  }

  /** @param {number} ordinal @returns {Run|null} */
  function admission(ordinal) {
    const run = readJson(path(ordinal, 'start'));
    if (run === null) return null;
    if (run.schema_version !== 1 || run.ordinal !== ordinal || !validFullAccessRunId(run.run_id)
      || !run.run_id.startsWith(`${ordinal}-`) || !validPid(run.launcher_pid)
      || !Number.isSafeInteger(run.created_ms) || !['background', 'synchronous'].includes(run.mode)
      || !normalizeFullAccessSessionId(run.session_id) || typeof run.resume !== 'boolean'
      || typeof run.model !== 'string' || !SHA256.test(run.request_hash)
      || (run.idempotency_hash !== null && !SHA256.test(run.idempotency_hash))
      || (run.git_head !== null && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(run.git_head))) {
      throw new FullAccessRunError('TASK_STATE_CORRUPTED', 'Claude run admission is invalid');
    }
    return run;
  }

  /** @param {string} runId */
  function get(runId) {
    const match = RUN_ID.exec(runId);
    if (!match) return null;
    try {
      assertDirectory(runsRoot);
      assertDirectory(root);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    const run = admission(Number(match[1]));
    return run?.run_id === runId ? run : null;
  }

  /** @param {Run} run @param {'owner'|'child'} type @returns {Claim|null} */
  function claim(run, type) {
    const value = readJson(path(run.ordinal, type));
    if (value && ((value.pid !== null && !validPid(value.pid))
      || (type === 'child' && value.pid === 1) || !Number.isSafeInteger(value.at))) {
      throw new FullAccessRunError('TASK_STATE_CORRUPTED', 'Claude run process claim is invalid');
    }
    return value;
  }

  /** @param {Run} run @param {'owner'|'child'} type @param {number|null} pid */
  function publishClaim(run, type, pid) {
    return atomicWriteJson(path(run.ordinal, type), { pid, at: Date.now() }, true);
  }

  /** @param {Run} run */
  function isCancelled(run) {
    return readJson(path(run.ordinal, 'cancel')) !== null;
  }

  /** @param {Run} run @param {string} code */
  function recordSpawnError(run, code) {
    atomicWriteJson(path(run.ordinal, 'spawn-error'), { code }, true);
  }

  /** @param {Run} run */
  function spawnError(run) {
    const error = readJson(path(run.ordinal, 'spawn-error'));
    if (error?.code === 'ENOENT' || error?.code === 'CANCELLED') return error.code;
    return error ? 'CLAUDE_PROCESS_FAILED' : null;
  }

  /** @param {Run} run @returns {Outcome|null} */
  function outcome(run) {
    const value = readJson(path(run.ordinal, 'result'));
    if (value && (!['completed', 'failed', 'cancelled', 'interrupted'].includes(value.state)
      || !value.body || typeof value.body !== 'object' || typeof value.is_error !== 'boolean'
      || typeof value.cleanup_verified !== 'boolean' || !Number.isSafeInteger(value.finished_ms))) {
      throw new FullAccessRunError('TASK_STATE_CORRUPTED', 'Claude run result is invalid');
    }
    return value;
  }

  /** @param {Run} run @param {Omit<Outcome,'finished_ms'>} result */
  function finish(run, result) {
    atomicWriteJson(path(run.ordinal, 'result'), { ...result, finished_ms: Date.now() }, true);
  }

  /** @param {Run} run */
  function inspect(run) {
    const cancelRequested = isCancelled(run);
    let result = outcome(run);
    let owner = claim(run, 'owner');
    const launchExpired = Date.now() - run.created_ms >= START_GRACE_MS;
    // A detached worker can still be booting after its launching Bridge exits.
    if (!result && !owner && (cancelRequested || launchExpired
      || (run.mode === 'synchronous' && !processPresent(run.launcher_pid)))) {
      // Compete with the worker for the same claim. A worker that loses cannot launch.
      publishClaim(run, 'owner', null);
      owner = claim(run, 'owner');
    }
    const ownerAlive = !result && owner?.pid != null && processPresent(owner.pid);
    let child = claim(run, 'child');
    if (!result && owner && !ownerAlive) {
      // Seal the launch gate before declaring that no Claude process can appear.
      if (!child) {
        publishClaim(run, 'child', null);
        child = claim(run, 'child');
      }
      if (child?.pid == null || !processPresent(child.pid, true)) {
        const cancelledBeforeStart = cancelRequested && owner.pid === null;
        finish(run, {
          state: cancelledBeforeStart ? 'cancelled' : 'interrupted',
          body: failureEnvelope(cancelledBeforeStart ? 'CANCELLED' : 'RUN_INTERRUPTED',
            cancelledBeforeStart ? 'Claude run was cancelled before launch'
              : 'Claude run lost its worker. Inspect the workspace before continuing.',
            { request_id: run.run_id, claude_started: child?.pid != null }),
          is_error: true,
          cleanup_verified: true,
        });
        result = outcome(run);
      }
    }
    // The owner may have finished between reading the result and probing its PID.
    result ??= outcome(run);
    let cleanupPending = child?.pid != null && !ownerAlive && !result;
    if (result && !result.cleanup_verified && child?.pid != null && !readJson(path(run.ordinal, 'reaped'))) {
      cleanupPending = processPresent(child.pid, true);
      if (!cleanupPending) atomicWriteJson(path(run.ordinal, 'reaped'), {}, true);
    }
    const state = result?.state ?? (cancelRequested ? 'cancelling'
      : cleanupPending ? 'interrupted' : child?.pid != null ? 'running' : 'starting');
    return {
      run_id: run.run_id,
      mode: run.mode,
      state,
      terminal: result !== null && !cleanupPending,
      cleanup_pending: cleanupPending,
      cancellation_requested: cancelRequested,
      session_id: run.session_id,
      session_may_exist: child?.pid != null && spawnError(run) === null,
      git_head: run.git_head,
      created_at: new Date(run.created_ms).toISOString(),
      started_at: child?.pid != null ? new Date(child.at).toISOString() : null,
      finished_at: result ? new Date(result.finished_ms).toISOString() : null,
    };
  }

  /** @param {string|null} keyHash @param {string} requestHash @param {number[]} [slots] */
  function replay(keyHash, requestHash, slots = keyHash ? ordinals() : []) {
    if (!keyHash) return null;
    for (const ordinal of slots) {
      const run = admission(ordinal);
      if (run?.idempotency_hash !== keyHash) continue;
      if (run.request_hash !== requestHash) {
        throw new FullAccessRunError('IDEMPOTENCY_CONFLICT', 'The idempotency key already belongs to a different Claude request');
      }
      return run;
    }
    return null;
  }

  /** @param {RunSpec} spec */
  function reserve(spec) {
    mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
    assertDirectory(runsRoot);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    assertDirectory(root);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const slots = ordinals();
      const repeated = replay(spec.idempotency_hash, spec.request_hash, slots);
      if (repeated) return { run: repeated, replayed: true };
      const last = slots[0] ?? 0;
      const current = last ? admission(last) : null;
      if (last && !current) throw new FullAccessRunError('TASK_STATE_CORRUPTED', 'Claude run admission disappeared');
      if (current && !inspect(current).terminal) {
        const code = spec.session_id === current.session_id ? 'SESSION_BUSY' : 'TASK_BUSY';
        throw new FullAccessRunError(code, 'The workspace has an active Claude run. Use claude_execute_list to inspect it.');
      }
      const ordinal = last + 1;
      /** @type {Run} */
      const run = {
        ...spec, schema_version: 1, ordinal, run_id: `${ordinal}-${randomUUID()}`,
        launcher_pid: process.pid, created_ms: Date.now(),
      };
      if (atomicWriteJson(path(ordinal, 'start'), run, true)) return { run, replayed: false };
    }
    throw new FullAccessRunError('TASK_BUSY', 'Another Bridge is admitting a Claude run. Inspect the workspace run list.');
  }

  /** @param {string} sessionId */
  function findSession(sessionId) {
    for (const ordinal of ordinals()) {
      const run = admission(ordinal);
      if (run?.session_id === sessionId && claim(run, 'child')?.pid != null && spawnError(run) === null) return run;
    }
    return null;
  }

  /** @param {Run} run */
  function cancel(run) {
    const view = inspect(run);
    if (view.terminal) return view;
    atomicWriteJson(path(run.ordinal, 'cancel'), {}, true);
    return inspect(run);
  }

  /** @param {number} limit */
  function list(limit) {
    return ordinals().slice(0, limit).flatMap((ordinal) => {
      const run = admission(ordinal);
      return run ? [inspect(run)] : [];
    });
  }

  return {
    get, reserve, replay, findSession, inspect, list, cancel, isCancelled,
    claim, publishClaim, outcome, finish, recordSpawnError, spawnError,
  };
}
