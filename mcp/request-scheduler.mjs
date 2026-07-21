/** Bounded FIFO scheduler and typed JSON-RPC in-flight registry. */

export class SchedulerError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {string|number} requestId */
function requestKey(requestId) {
  if (typeof requestId === 'string') return `s:${requestId}`;
  if (Number.isSafeInteger(requestId)) return `n:${requestId}`;
  throw new SchedulerError('INVALID_REQUEST_ID', 'request ID must be a string or safe integer');
}

/** @param {number} value @param {string} name @param {boolean} [allowZero] */
function validateLimit(value, name, allowZero = false) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) throw new Error(`${name} is invalid`);
}

/**
 * @param {{maxConcurrent?:number,maxQueue?:number,queueTimeoutMs?:number}} [options]
 */
export function createRequestScheduler({
  maxConcurrent = 1,
  maxQueue = 8,
  queueTimeoutMs = 30_000,
} = {}) {
  validateLimit(maxConcurrent, 'maxConcurrent');
  validateLimit(maxQueue, 'maxQueue', true);
  validateLimit(queueTimeoutMs, 'queueTimeoutMs');

  let schedulerState = 'accepting';
  let running = 0;
  /** @type {Array<any>} */
  const queue = [];
  /** @type {Map<string,any>} */
  const entries = new Map();
  const counters = { accepted: 0, completed: 0, cancelled: 0, rejected: 0, failed: 0 };
  /** @type {Array<() => void>} */
  const idleWaiters = [];

  function notifyIdle() {
    if (entries.size !== 0) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }

  /** @param {any} entry */
  function settleQueuedError(/** @type {any} */ entry, /** @type {unknown} */ error, /** @type {string} */ outcome) {
    if (entry.state !== 'queued') return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.state = 'responding';
    entry.outcome = outcome;
    entry.reject(error);
    drain();
  }

  /** @param {any} entry */
  function start(entry) {
    if (entry.state !== 'queued') return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.state = 'running';
    running++;
    let taskResult;
    try {
      taskResult = entry.run(entry.controller.signal);
    } catch (error) {
      completeRun(entry, error);
      return;
    }
    Promise.resolve(taskResult)
      .then(
        (value) => completeRun(entry, null, value),
        (error) => completeRun(entry, error),
      );
  }

  /** @param {any} entry @param {unknown} error @param {unknown} [value] */
  function completeRun(entry, error, value) {
    running--;
    entry.state = 'responding';
    if (entry.cancelled) {
      entry.outcome = 'cancelled';
      entry.reject(new SchedulerError('CANCELLED', 'request was cancelled'));
    } else if (error !== null) {
      entry.outcome = 'failure';
      entry.reject(error);
    } else {
      entry.outcome = 'success';
      entry.resolve(value);
    }
    drain();
  }

  function drain() {
    while (schedulerState === 'accepting' && running < maxConcurrent && queue.length > 0) {
      const entry = queue.shift();
      if (entry?.state === 'queued') start(entry);
    }
  }

  /**
   * @param {{requestId:string|number,run:(signal:AbortSignal)=>Promise<unknown>|unknown}} job
   */
  function schedule({ requestId, run }) {
    if (schedulerState !== 'accepting') {
      counters.rejected++;
      throw new SchedulerError('SHUTTING_DOWN', 'scheduler is shutting down');
    }
    if (typeof run !== 'function') throw new SchedulerError('INVALID_TASK', 'scheduler task must be a function');
    const key = requestKey(requestId);
    if (entries.has(key)) {
      counters.rejected++;
      throw new SchedulerError('DUPLICATE_REQUEST_ID', 'request ID is already active');
    }
    const canStart = running < maxConcurrent;
    const queuedCount = queue.reduce((count, entry) => count + (entry.state === 'queued' ? 1 : 0), 0);
    if (!canStart && queuedCount >= maxQueue) {
      counters.rejected++;
      throw new SchedulerError('QUEUE_FULL', 'request queue is full');
    }

    let resolveResult;
    let rejectResult;
    const result = new Promise((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    /** @type {any} */
    const entry = {
      key,
      requestId,
      run,
      controller: new AbortController(),
      state: 'queued',
      cancelled: false,
      responseCommitted: false,
      finished: false,
      outcome: null,
      timer: /** @type {NodeJS.Timeout|undefined} */ (undefined),
      resolve: resolveResult,
      reject: rejectResult,
    };
    entries.set(key, entry);
    counters.accepted++;

    if (canStart) {
      start(entry);
    } else {
      queue.push(entry);
      entry.timer = setTimeout(() => {
        if (entry.state !== 'queued') return;
        counters.rejected++;
        settleQueuedError(entry, new SchedulerError('QUEUE_TIMEOUT', 'request expired in queue'), 'queue_timeout');
      }, queueTimeoutMs);
    }

    function commitResponse() {
      if (entry.finished || entry.cancelled || entry.responseCommitted || entry.state !== 'responding') return false;
      entry.responseCommitted = true;
      if (entry.outcome === 'success') counters.completed++;
      else if (entry.outcome === 'failure') counters.failed++;
      return true;
    }

    async function finishResponse() {
      if (entry.finished) return;
      if (entry.state === 'queued' || entry.state === 'running') throw new Error('cannot finish an active scheduler task');
      entry.finished = true;
      if (entry.timer) clearTimeout(entry.timer);
      entries.delete(key);
      notifyIdle();
    }

    return Object.freeze({ requestId, result, commitResponse, finishResponse });
  }

  /** @param {string|number} requestId */
  function cancel(requestId) {
    let key;
    try {
      key = requestKey(requestId);
    } catch {
      return false;
    }
    const entry = entries.get(key);
    if (!entry || entry.finished || entry.cancelled || entry.responseCommitted) return false;
    entry.cancelled = true;
    counters.cancelled++;
    if (entry.state === 'queued') {
      settleQueuedError(entry, new SchedulerError('CANCELLED', 'request was cancelled'), 'cancelled');
    } else if (entry.state === 'running') {
      entry.controller.abort();
    }
    return true;
  }

  function snapshot() {
    const queued = queue.reduce((count, entry) => count + (entry.state === 'queued' ? 1 : 0), 0);
    return Object.freeze({
      state: schedulerState,
      max_concurrent: maxConcurrent,
      max_queue: maxQueue,
      running,
      queued,
      ...counters,
    });
  }

  function waitForIdle() {
    if (entries.size === 0) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(() => resolve(undefined)));
  }

  /** @param {string|number} requestId */
  function hasActive(requestId) {
    try {
      return entries.has(requestKey(requestId));
    } catch {
      return false;
    }
  }

  function beginShutdown() {
    if (schedulerState !== 'accepting') return waitForIdle();
    schedulerState = 'draining';
    for (const entry of entries.values()) cancel(entry.requestId);
    return waitForIdle();
  }

  return Object.freeze({ schedule, cancel, hasActive, snapshot, waitForIdle, beginShutdown });
}
