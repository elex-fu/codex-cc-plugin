/**
 * Process supervisor (S0.4).
 *
 * Spawns worker processes with bounded stdio, optional cwd, an explicit
 * environment mode, and a strict TERM→grace→KILL lifecycle. On the qualified POSIX backend the
 * supervisor returns only after direct-child close and process-group absence
 * are both observed, or with an explicit cleanup failure.
 *
 * Design constraints (deep-design 13.1/14):
 *   - argv, never shell; managed callers use the minimal environment.
 *   - inheriting the complete host environment requires an explicit runtime
 *     selection and is reserved for the full-access execution path.
 *   - stdout/stderr have hard byte limits; exceeding them terminates.
 *   - timeout triggers TERM; grace period; then KILL on the supervised pgroup.
 *   - setsid/process-group escape is outside this backend and must be qualified
 *     separately; group absence is never labelled a universal process-tree proof.
 */

import { spawn } from 'node:child_process';
import { dirname } from 'node:path';

/**
 * @param {Object<string, string | null | undefined> | null | undefined} [userEnv]
 */
function buildMinimalEnv(userEnv) {
  /** @type {Object<string, string>} */
  const base = {
    HOME: process.env.HOME || '/tmp',
    USER: process.env.USER || 'unknown',
    TMPDIR: process.env.TMPDIR || '/tmp',
    LANG: process.env.LANG || 'C.UTF-8',
    TERM: process.env.TERM || 'xterm-256color',
    PATH: [
      dirname(process.execPath),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/opt/homebrew/bin',
      process.env.PATH?.split(':').find((p) => p.includes('homebrew')) || '',
    ].filter(Boolean).join(':'),
  };
  if (userEnv) {
    for (const [k, v] of Object.entries(userEnv)) {
      if (v === undefined || v === null) {
        delete base[k];
      } else if (ALLOWED_ENV_KEYS.has(k)) {
        base[k] = String(v);
      } else {
        // Non-whitelisted keys are silently dropped; the audit only requires
        // that they do not reach the child process (R1-F1-03).
        process.stderr.write(`[process-supervisor] dropped non-whitelisted env key: ${k}\n`);
      }
    }
  }
  return base;
}

/**
 * Build the deliberately unrestricted environment used only when a caller has
 * selected the full-access execution path. Undefined values are omitted and
 * explicit null overrides remove inherited keys.
 *
 * @param {Object<string, string | null | undefined> | null | undefined} [userEnv]
 */
function buildInheritedEnv(userEnv) {
  /** @type {Object<string, string>} */
  const base = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') base[key] = value;
  }
  if (userEnv) {
    for (const [key, value] of Object.entries(userEnv)) {
      if (value === undefined || value === null) delete base[key];
      else base[key] = String(value);
    }
  }
  return base;
}

const ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'TMPDIR',
  'LANG',
  'TERM',
]);

const TERMINAL_CAUSES = new Set([
  'natural_exit',
  'spawn_error',
  'cancelled',
  'timeout',
  'stdout_limit',
  'stderr_limit',
]);

const POSIX_PROCESS_GROUP_PLATFORMS = new Set([
  'aix',
  'darwin',
  'freebsd',
  'linux',
  'openbsd',
  'sunos',
]);

/** Create the first-terminal-cause-wins primitive used by the supervisor. */
export function createTerminalCauseArbiter() {
  /** @type {string | null} */
  let selected = null;
  return {
    /** @param {string} cause */
    claim(cause) {
      if (!TERMINAL_CAUSES.has(cause)) throw new Error(`unknown terminal cause: ${cause}`);
      if (selected !== null) return false;
      selected = cause;
      return true;
    },
    get value() {
      return selected;
    },
  };
}

/** @param {string} code @param {string} message */
function codedError(code, message) {
  return /** @type {Error & {code:string}} */ (Object.assign(new Error(message), { code }));
}

/** @param {string} cause @param {Error & {code?:string}} error @param {string} [backend] @returns {SpawnResult} */
function notStartedResult(cause, error, backend = 'posix-process-group-v1') {
  return {
    exitCode: null,
    exitSignal: null,
    stdout: '',
    stderr: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    killed: false,
    outputLimitHit: undefined,
    error,
    terminalCause: cause,
    supervisorState: 'not_started',
    cleanup: {
      status: 'not_started',
      backend,
      signalSequence: [],
      directChildCloseObserved: 'not_applicable',
      processGroupAbsent: 'not_applicable',
      residualGroupDetected: false,
    },
  };
}

/**
 * Construct a supervisor with fixed process/backend dependencies. Test code can
 * inject a synthetic spawn backend without putting kill hooks in runtime input.
 * @param {{spawnImpl?:typeof spawn, killImpl?:typeof process.kill, platform?:string, now?:()=>number}} [deps]
 */
export function createProcessSupervisor({
  spawnImpl = spawn,
  killImpl = process.kill,
  platform = process.platform,
  now = Date.now,
} = {}) {
  return /** @param {SpawnOptions} options */ (options) => superviseSpawn(options, {
    spawnImpl,
    killImpl,
    platform,
    now,
  });
}

export const spawnProcess = createProcessSupervisor();

/**
 * @typedef {Object} SpawnOptions
 * @property {string} executable
 * @property {string[]} [args]
 * @property {string} [cwd]
 * @property {Object<string, string | null | undefined> | null} [env]
 * @property {'minimal'|'inherit'} [environmentMode]
 * @property {string} [input]
 * @property {number} [timeoutMs]
 * @property {number} [killGraceMs]
 * @property {number} [cleanupDeadlineMs]
 * @property {number} [maxStdoutBytes]
 * @property {number} [maxStderrBytes]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {Object} SpawnResult
 * @property {number | null} exitCode
 * @property {NodeJS.Signals | null} exitSignal
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} stdoutBytes
 * @property {number} stderrBytes
 * @property {boolean} stdoutTruncated
 * @property {boolean} stderrTruncated
 * @property {boolean} timedOut
 * @property {boolean} killed
 * @property {'stdout' | 'stderr' | undefined} outputLimitHit
 * @property {Error | null} error
 * @property {string} terminalCause
 * @property {'not_started'|'exited'|'cleanup_failed'} supervisorState
 * @property {CleanupEvidence} cleanup
 */

/** @typedef {{code:number|null, signal:NodeJS.Signals|null}} CloseObservation */
/** @typedef {{signal:NodeJS.Signals, outcome:'delivered'|'already_absent'|'failed', error_code?:string}} SignalEvidence */
/** @typedef {{spawnImpl:typeof spawn, killImpl:typeof process.kill, platform:string, now:()=>number}} SupervisorBackend */
/**
 * @typedef {Object} CleanupEvidence
 * @property {string} status
 * @property {string} backend
 * @property {number} [pid]
 * @property {number} [processGroupId]
 * @property {SignalEvidence[]} signalSequence
 * @property {boolean|'not_applicable'} directChildCloseObserved
 * @property {boolean|'not_applicable'} processGroupAbsent
 * @property {boolean} residualGroupDetected
 * @property {number} [killGraceMs]
 * @property {number} [cleanupDeadlineMs]
 * @property {string} [failureReason]
 */

/** @param {unknown} error */
function errorCode(error) {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const code = /** @type {{code?:unknown}} */ (error).code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, Math.max(0, ms)));
}

/** @param {number} pgid @param {typeof process.kill} killImpl */
function probeProcessGroup(pgid, killImpl) {
  try {
    killImpl(-pgid, 0);
    return { status: /** @type {'present'} */ ('present') };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ESRCH') return { status: /** @type {'absent'} */ ('absent') };
    if (code === 'EPERM') return { status: /** @type {'present'} */ ('present') };
    return { status: /** @type {'failed'} */ ('failed'), errorCode: code };
  }
}

/**
 * @param {number} pgid
 * @param {NodeJS.Signals} signal
 * @param {typeof process.kill} killImpl
 * @param {SignalEvidence[]} sequence
 */
function signalProcessGroup(pgid, signal, killImpl, sequence) {
  try {
    killImpl(-pgid, signal);
    sequence.push({ signal, outcome: 'delivered' });
    return { status: /** @type {'delivered'} */ ('delivered') };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ESRCH') {
      sequence.push({ signal, outcome: 'already_absent' });
      return { status: /** @type {'absent'} */ ('absent') };
    }
    sequence.push({ signal, outcome: 'failed', error_code: code });
    return { status: /** @type {'failed'} */ ('failed'), errorCode: code };
  }
}

/** @param {number} pgid @param {number} deadline @param {SupervisorBackend} backend */
async function waitForGroupAbsent(pgid, deadline, backend) {
  for (;;) {
    const observation = probeProcessGroup(pgid, backend.killImpl);
    if (observation.status === 'absent') return { absent: true };
    if (observation.status === 'failed') return { absent: false, errorCode: observation.errorCode };
    const remaining = deadline - backend.now();
    if (remaining <= 0) return { absent: false };
    await sleep(Math.min(20, remaining));
  }
}

/** @param {Promise<CloseObservation>} closePromise @param {number} deadline @param {()=>number} now */
async function waitForClose(closePromise, deadline, now) {
  const remaining = deadline - now();
  if (remaining <= 0) return null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      closePromise,
      new Promise((resolveDeadline) => {
        timer = setTimeout(() => resolveDeadline(null), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @param {{pgid:number, closePromise:Promise<CloseObservation>, closeObserved:()=>boolean, killGraceMs:number, cleanupDeadlineMs:number, backend:SupervisorBackend}} options
 * @returns {Promise<CleanupEvidence>}
 */
async function cleanupProcessGroup(options) {
  const { pgid, closePromise, closeObserved, killGraceMs, cleanupDeadlineMs, backend } = options;
  const startedAt = backend.now();
  const graceDeadline = startedAt + killGraceMs;
  const hardDeadline = graceDeadline + cleanupDeadlineMs;
  /** @type {SignalEvidence[]} */
  const signalSequence = [];
  let residualGroupDetected = false;

  const base = {
    backend: 'posix-process-group-v1',
    pid: pgid,
    processGroupId: pgid,
    signalSequence,
    killGraceMs,
    cleanupDeadlineMs,
  };

  const initial = probeProcessGroup(pgid, backend.killImpl);
  if (initial.status === 'failed') {
    return {
      ...base,
      status: 'failed',
      directChildCloseObserved: closeObserved(),
      processGroupAbsent: false,
      residualGroupDetected,
      failureReason: 'group_probe_failed',
    };
  }

  if (initial.status === 'absent') {
    let close = closeObserved() ? await closePromise : await waitForClose(closePromise, hardDeadline, backend.now);
    if (!close && closeObserved()) close = await closePromise;
    return {
      ...base,
      status: close ? 'not_required' : 'failed',
      directChildCloseObserved: Boolean(close),
      processGroupAbsent: true,
      residualGroupDetected,
      ...(close ? {} : { failureReason: 'direct_child_close_not_observed' }),
    };
  }

  residualGroupDetected = closeObserved();
  const term = signalProcessGroup(pgid, 'SIGTERM', backend.killImpl, signalSequence);
  if (term.status === 'failed') {
    return {
      ...base,
      status: 'failed',
      directChildCloseObserved: closeObserved(),
      processGroupAbsent: false,
      residualGroupDetected,
      failureReason: 'sigterm_failed',
    };
  }

  let group = term.status === 'absent'
    ? { absent: true }
    : await waitForGroupAbsent(pgid, graceDeadline, backend);
  if (!group.absent) {
    residualGroupDetected = residualGroupDetected || closeObserved();
    if (group.errorCode) {
      return {
        ...base,
        status: 'failed',
        directChildCloseObserved: closeObserved(),
        processGroupAbsent: false,
        residualGroupDetected,
        failureReason: 'group_probe_failed',
      };
    }
    const kill = signalProcessGroup(pgid, 'SIGKILL', backend.killImpl, signalSequence);
    if (kill.status === 'failed') {
      return {
        ...base,
        status: 'failed',
        directChildCloseObserved: closeObserved(),
        processGroupAbsent: false,
        residualGroupDetected,
        failureReason: 'sigkill_failed',
      };
    }
    group = kill.status === 'absent'
      ? { absent: true }
      : await waitForGroupAbsent(pgid, hardDeadline, backend);
  }

  let close = closeObserved() ? await closePromise : await waitForClose(closePromise, hardDeadline, backend.now);
  if (!close && closeObserved()) close = await closePromise;
  const successful = group.absent && Boolean(close);
  return {
    ...base,
    status: successful ? 'completed' : 'failed',
    directChildCloseObserved: Boolean(close),
    processGroupAbsent: group.absent,
    residualGroupDetected,
    ...(successful ? {} : {
      failureReason: group.absent ? 'direct_child_close_not_observed' : 'process_group_still_present',
    }),
  };
}

/**
 * @param {SpawnOptions} options
 * @param {SupervisorBackend} backend
 * @returns {Promise<SpawnResult>}
 */
async function superviseSpawn(options, backend) {
  const {
    executable,
    args = [],
    cwd,
    env,
    environmentMode = 'minimal',
    input,
    timeoutMs = 30_000,
    killGraceMs = 3_000,
    cleanupDeadlineMs = 2_000,
    maxStdoutBytes = 2_097_152,
    maxStderrBytes = 262_144,
    signal,
  } = options;
  const { platform } = backend;
  if (typeof executable !== 'string' || !executable) {
    throw new Error('executable must be a non-empty string');
  }
  if (!Array.isArray(args)) {
    throw new Error('args must be an array');
  }
  if (environmentMode !== 'minimal' && environmentMode !== 'inherit') {
    throw new Error('environmentMode must be minimal or inherit');
  }
  for (const [name, value] of Object.entries({
    timeoutMs,
    killGraceMs,
    cleanupDeadlineMs,
    maxStdoutBytes,
    maxStderrBytes,
  })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative safe integer`);
  }

  if (signal?.aborted) {
    return notStartedResult('cancelled', codedError('CANCELLED', 'Cancelled before process start'));
  }
  if (!POSIX_PROCESS_GROUP_PLATFORMS.has(platform)) {
    return notStartedResult(
      'supervision_unavailable',
      codedError('PROCESS_SUPERVISION_UNAVAILABLE', 'POSIX process-group supervision is unavailable'),
      'unavailable',
    );
  }

  const terminalCause = createTerminalCauseArbiter();
  /** @type {(cause:string)=>void} */
  let resolveTerminal;
  const terminalPromise = /** @type {Promise<string>} */ (new Promise((resolve) => { resolveTerminal = resolve; }));
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  // eslint-disable-next-line prefer-const
  let timeoutHandle;
  /** @param {string} cause */
  function claimTerminal(cause) {
    if (!terminalCause.claim(cause)) return false;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    resolveTerminal(cause);
    return true;
  }

  /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
  let child;
  try {
    child = /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */ (backend.spawnImpl(executable, args, {
      cwd,
      env: env === null
        ? {}
        : environmentMode === 'inherit'
          ? buildInheritedEnv(env)
          : buildMinimalEnv(env),
      shell: false,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }));
  } catch (error) {
    const spawnError = error instanceof Error ? error : new Error('Process spawn failed');
    return notStartedResult('spawn_error', spawnError);
  }

  /** @type {Buffer[]} */
  const stdoutChunks = [];
  /** @type {Buffer[]} */
  const stderrChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  const stdinHasPayload = typeof input === 'string' && input.length > 0;
  const stdoutStream = child.stdout;
  const stderrStream = child.stderr;
  /** @type {CloseObservation | null} */
  let closeObservation = null;
  /** @type {Error | null} */
  let spawnError = null;
  /** @type {(value:CloseObservation)=>void} */
  let resolveClose;
  const closePromise = new Promise((resolve) => { resolveClose = resolve; });

  const onClose = (/** @type {number|null} */ code, /** @type {NodeJS.Signals|null} */ closeSignal) => {
    closeObservation = { code, signal: closeSignal };
    resolveClose(closeObservation);
    claimTerminal('natural_exit');
  };
  const onChildError = (/** @type {Error} */ error) => {
    spawnError = error;
    claimTerminal('spawn_error');
  };
  const onStdinError = (/** @type {Error} */ error) => {
    // A short-lived process can close its read side before an empty `.end()`
    // reaches the pipe.  No input bytes were lost in that case, so let the
    // child close event determine the outcome.  EPIPE while delivering a real
    // payload remains fail-closed because the capsule may be incomplete.
    if (!stdinHasPayload && errorCode(error) === 'EPIPE') return;
    spawnError = error;
    claimTerminal('spawn_error');
  };
  child.once('close', onClose);
  child.once('error', onChildError);
  child.stdin.once('error', onStdinError);

  /**
   * @param {Buffer} chunk
   * @param {Buffer[]} target
   * @param {number} currentBytes
   * @param {number} maxBytes
   * @param {() => void} onLimit
   * @returns {{bytes: number, truncated: boolean}}
   */
  function accumulate(chunk, target, currentBytes, maxBytes, onLimit) {
    if (currentBytes >= maxBytes) {
      onLimit();
      return { bytes: currentBytes, truncated: true };
    }
    const remaining = maxBytes - currentBytes;
    const take = Math.min(chunk.length, remaining);
    const safeTake = utf8SafePrefix(chunk, take);
    if (safeTake > 0) {
      target.push(chunk.subarray(0, safeTake));
    }
    const truncated = safeTake < chunk.length;
    if (truncated) {
      onLimit();
    }
    return { bytes: currentBytes + safeTake, truncated };
  }

  /** @param {'stdout' | 'stderr'} hit */
  function onOutputLimit(hit) {
    if (!claimTerminal(hit === 'stdout' ? 'stdout_limit' : 'stderr_limit')) return;
    if (hit === 'stdout') stdoutTruncated = true;
    else stderrTruncated = true;
  }

  const onStdout = (/** @type {Buffer} */ chunk) => {
    if (terminalCause.value !== null) return;
    const { bytes, truncated } = accumulate(chunk, stdoutChunks, stdoutBytes, maxStdoutBytes, () => onOutputLimit('stdout'));
    stdoutBytes = bytes;
    stdoutTruncated = stdoutTruncated || truncated;
  };

  const onStderr = (/** @type {Buffer} */ chunk) => {
    if (terminalCause.value !== null) return;
    const { bytes, truncated } = accumulate(chunk, stderrChunks, stderrBytes, maxStderrBytes, () => onOutputLimit('stderr'));
    stderrBytes = bytes;
    stderrTruncated = stderrTruncated || truncated;
  };
  stdoutStream.on('data', onStdout);
  stderrStream.on('data', onStderr);

  timeoutHandle = setTimeout(() => {
    claimTerminal('timeout');
  }, timeoutMs);

  /** @type {(() => void) | undefined} */
  let abortHandler;
  if (signal) {
    abortHandler = () => {
      claimTerminal('cancelled');
    };
    signal.addEventListener('abort', abortHandler, { once: true });
    if (signal.aborted) abortHandler();
  }

  try {
    try {
      if (stdinHasPayload) child.stdin.end(input, 'utf8');
      else child.stdin.end();
    } catch (error) {
      const caught = error instanceof Error ? error : new Error('Failed to write process input');
      if (stdinHasPayload || errorCode(caught) !== 'EPIPE') {
        spawnError = caught;
        claimTerminal('spawn_error');
      }
    }
    const cause = await terminalPromise;
    const pid = child.pid;
    const cleanup = pid == null
      ? notStartedResult('spawn_error', spawnError ?? new Error('Process spawn failed')).cleanup
      : await cleanupProcessGroup({
        pgid: pid,
        closePromise,
        closeObserved: () => closeObservation !== null,
        killGraceMs,
        cleanupDeadlineMs,
        backend,
      });

    const cleanupFailed = cleanup.status === 'failed';
    /** @type {Error | null} */
    let error = null;
    if (cleanupFailed) error = codedError('PROCESS_CLEANUP_FAILED', 'Supervised process cleanup failed');
    else if (cause === 'cancelled') error = codedError('CANCELLED', 'Cancelled');
    else if (cause === 'spawn_error') error = spawnError ?? new Error('Process spawn failed');

    const observedClose = /** @type {CloseObservation | null} */ (closeObservation);
    return {
      exitCode: observedClose ? observedClose.code : null,
      exitSignal: observedClose ? observedClose.signal : null,
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
      stdoutBytes,
      stderrBytes,
      stdoutTruncated,
      stderrTruncated,
      timedOut: cause === 'timeout',
      killed: cleanup.signalSequence.length > 0,
      outputLimitHit: cause === 'stdout_limit' ? 'stdout' : cause === 'stderr_limit' ? 'stderr' : undefined,
      error,
      terminalCause: cause,
      supervisorState: cleanupFailed ? 'cleanup_failed' : 'exited',
      cleanup,
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (abortHandler && signal) signal.removeEventListener('abort', abortHandler);
    child.removeListener('close', onClose);
    child.removeListener('error', onChildError);
    child.stdin.removeListener('error', onStdinError);
    stdoutStream.removeListener('data', onStdout);
    stderrStream.removeListener('data', onStderr);
    stdoutStream.resume();
    stderrStream.resume();
  }
}

/**
 * Return the largest prefix length of `buf` that is ≤ `maxBytes` and ends on a
 * valid UTF-8 code-point boundary. This prevents a truncated multi-byte
 * sequence from being replaced by U+FFFD and inflating the decoded byte count
 * beyond the budget (R1-F1-02).
 *
 * @param {Buffer} buf
 * @param {number} maxBytes
 * @returns {number}
 */
function utf8SafePrefix(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf.length;
  let i = maxBytes;
  while (i > 0) {
    const b = /** @type {number} */ (buf[i]);
    // Continuation bytes are 10xxxxxx; if we land on one, the sequence started
    // earlier and we must back up to a start byte or ASCII byte.
    if ((b & 0xc0) !== 0x80) break;
    i--;
  }
  return i;
}

/**
 * Defensive cleanup for a raw process-group identifier. Because this helper no
 * longer owns the ChildProcess handle, its evidence is deliberately marked as
 * unverified ownership and MUST NOT be used to qualify residual-process safety.
 * The main spawnProcess path is the qualification-capable path.
 *
 * @param {{processGroupId:number, killGraceMs?:number, cleanupDeadlineMs?:number}} options
 */
export async function attemptProcessGroupCleanup({
  processGroupId,
  killGraceMs = 3_000,
  cleanupDeadlineMs = 2_000,
}) {
  if (!Number.isSafeInteger(processGroupId) || processGroupId <= 0) {
    throw new Error('processGroupId must be a positive safe integer');
  }
  for (const [name, value] of Object.entries({ killGraceMs, cleanupDeadlineMs })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative safe integer`);
  }
  /** @type {SupervisorBackend} */
  const backend = { spawnImpl: spawn, killImpl: process.kill, platform: process.platform, now: Date.now };
  /** @type {SignalEvidence[]} */
  const signalSequence = [];
  const base = {
    backend: 'posix-process-group-v1',
    processGroupId,
    signalSequence,
    ownership: 'unverified',
    qualificationCapable: false,
  };
  if (!POSIX_PROCESS_GROUP_PLATFORMS.has(process.platform)) {
    return { ...base, status: 'failed', processGroupAbsent: false, failureReason: 'backend_unavailable' };
  }

  const initial = probeProcessGroup(processGroupId, backend.killImpl);
  if (initial.status === 'absent') return { ...base, status: 'not_required', processGroupAbsent: true };
  if (initial.status === 'failed') return { ...base, status: 'failed', processGroupAbsent: false, failureReason: 'group_probe_failed' };

  const startedAt = backend.now();
  const term = signalProcessGroup(processGroupId, 'SIGTERM', backend.killImpl, signalSequence);
  if (term.status === 'failed') return { ...base, status: 'failed', processGroupAbsent: false, failureReason: 'sigterm_failed' };
  let group = term.status === 'absent'
    ? { absent: true }
    : await waitForGroupAbsent(processGroupId, startedAt + killGraceMs, backend);
  if (!group.absent) {
    if (group.errorCode) return { ...base, status: 'failed', processGroupAbsent: false, failureReason: 'group_probe_failed' };
    const kill = signalProcessGroup(processGroupId, 'SIGKILL', backend.killImpl, signalSequence);
    if (kill.status === 'failed') return { ...base, status: 'failed', processGroupAbsent: false, failureReason: 'sigkill_failed' };
    group = kill.status === 'absent'
      ? { absent: true }
      : await waitForGroupAbsent(processGroupId, startedAt + killGraceMs + cleanupDeadlineMs, backend);
  }
  return {
    ...base,
    status: group.absent ? 'completed' : 'failed',
    processGroupAbsent: group.absent,
    ...(group.absent ? {} : { failureReason: group.errorCode ? 'group_probe_failed' : 'process_group_still_present' }),
  };
}

/**
 * @deprecated Boolean compatibility wrapper. `true` means the defensive
 * attempt observed group absence; it is never qualification evidence.
 * @param {number} pid
 * @param {number} [killGraceMs]
 */
export async function reapProcessGroup(pid, killGraceMs = 3_000) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const evidence = await attemptProcessGroupCleanup({ processGroupId: pid, killGraceMs });
  return evidence.processGroupAbsent === true;
}
