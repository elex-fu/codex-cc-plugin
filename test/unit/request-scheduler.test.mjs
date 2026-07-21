import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SchedulerError,
  createRequestScheduler,
} from '../../mcp/request-scheduler.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('scheduler enforces max concurrency, FIFO queue and queue-full admission', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 1000 });
  const firstGate = deferred();
  const order = [];
  const first = scheduler.schedule({
    requestId: 1,
    run: async () => { order.push('first'); await firstGate.promise; return 'one'; },
  });
  const second = scheduler.schedule({
    requestId: 2,
    run: async () => { order.push('second'); return 'two'; },
  });
  assert.throws(
    () => scheduler.schedule({ requestId: 3, run: async () => 'three' }),
    (error) => error instanceof SchedulerError && error.code === 'QUEUE_FULL',
  );
  assert.deepEqual(order, ['first']);
  assert.deepEqual(scheduler.snapshot(), {
    state: 'accepting', max_concurrent: 1, max_queue: 1,
    running: 1, queued: 1,
    accepted: 2, completed: 0, cancelled: 0, rejected: 1, failed: 0,
  });

  firstGate.resolve();
  assert.equal(await first.result, 'one');
  assert.equal(first.commitResponse(), true);
  await first.finishResponse();
  assert.equal(await second.result, 'two');
  assert.equal(second.commitResponse(), true);
  await second.finishResponse();
  assert.deepEqual(order, ['first', 'second']);
  assert.equal(scheduler.snapshot().running, 0);
  assert.equal(scheduler.snapshot().queued, 0);
});

test('maxQueue zero accepts only a task that can start immediately', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 0, queueTimeoutMs: 1000 });
  const gate = deferred();
  const running = scheduler.schedule({ requestId: 'running', run: async () => gate.promise });
  assert.throws(
    () => scheduler.schedule({ requestId: 'queued', run: async () => null }),
    (error) => error instanceof SchedulerError && error.code === 'QUEUE_FULL',
  );
  gate.resolve('done');
  await running.result;
  running.commitResponse();
  await running.finishResponse();
});

test('queued request times out without calling its handler and releases registry state', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 20 });
  const gate = deferred();
  const running = scheduler.schedule({ requestId: 1, run: async () => gate.promise });
  let queuedRuns = 0;
  const queued = scheduler.schedule({ requestId: 2, run: async () => { queuedRuns++; } });
  await assert.rejects(
    queued.result,
    (error) => error instanceof SchedulerError && error.code === 'QUEUE_TIMEOUT',
  );
  assert.equal(queuedRuns, 0);
  assert.equal(queued.commitResponse(), true);
  await queued.finishResponse();
  assert.equal(scheduler.snapshot().rejected, 1);
  gate.resolve('done');
  await running.result;
  running.commitResponse();
  await running.finishResponse();
});

test('handler failure is isolated and the next FIFO task still runs', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 1000 });
  const failed = scheduler.schedule({ requestId: 1, run: async () => { throw new Error('boom'); } });
  const next = scheduler.schedule({ requestId: 2, run: async () => 'ok' });
  await assert.rejects(failed.result, /boom/);
  assert.equal(failed.commitResponse(), true);
  await failed.finishResponse();
  assert.equal(await next.result, 'ok');
  next.commitResponse();
  await next.finishResponse();
  assert.equal(scheduler.snapshot().failed, 1);
  assert.equal(scheduler.snapshot().completed, 1);
});

test('active request IDs are type-sensitive, duplicate-safe and absent from status snapshot', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 2, maxQueue: 1, queueTimeoutMs: 1000 });
  const gate = deferred();
  const numeric = scheduler.schedule({ requestId: 1, run: async () => gate.promise });
  const string = scheduler.schedule({ requestId: '1', run: async () => gate.promise });
  assert.throws(
    () => scheduler.schedule({ requestId: 1, run: async () => null }),
    (error) => error instanceof SchedulerError && error.code === 'DUPLICATE_REQUEST_ID',
  );
  assert.doesNotMatch(JSON.stringify(scheduler.snapshot()), /request|"1"/i);
  gate.resolve('done');
  await Promise.all([numeric.result, string.result]);
  numeric.commitResponse();
  string.commitResponse();
  await Promise.all([numeric.finishResponse(), string.finishResponse()]);
});

test('queued cancellation executes no handler and suppresses the original response', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 1000 });
  const gate = deferred();
  const running = scheduler.schedule({ requestId: 1, run: async () => gate.promise });
  let queuedRuns = 0;
  const queued = scheduler.schedule({ requestId: 2, run: async () => { queuedRuns++; } });
  assert.equal(scheduler.cancel(2), true);
  assert.equal(scheduler.cancel(2), false);
  assert.equal(scheduler.cancel('missing'), false);
  await assert.rejects(
    queued.result,
    (error) => error instanceof SchedulerError && error.code === 'CANCELLED',
  );
  assert.equal(queuedRuns, 0);
  assert.equal(queued.commitResponse(), false);
  await queued.finishResponse();
  assert.equal(scheduler.snapshot().cancelled, 1);
  gate.resolve('done');
  await running.result;
  running.commitResponse();
  await running.finishResponse();
});

test('running cancellation aborts immediately but result settles only after cleanup', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 0, queueTimeoutMs: 1000 });
  const cleanup = deferred();
  let observedAbort = false;
  const ticket = scheduler.schedule({
    requestId: 'running',
    run: (signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        observedAbort = true;
        cleanup.promise.then(() => resolve('internal-cancelled'));
      }, { once: true });
    }),
  });
  assert.equal(scheduler.cancel('running'), true);
  assert.equal(observedAbort, true);
  let settled = false;
  ticket.result.catch(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  cleanup.resolve();
  await assert.rejects(
    ticket.result,
    (error) => error instanceof SchedulerError && error.code === 'CANCELLED',
  );
  assert.equal(ticket.commitResponse(), false);
  await ticket.finishResponse();
});

test('cancel wins after handler completion but before response commit', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 0, queueTimeoutMs: 1000 });
  const ticket = scheduler.schedule({ requestId: 1, run: async () => 'done' });
  assert.equal(await ticket.result, 'done');
  assert.equal(scheduler.cancel(1), true);
  assert.equal(ticket.commitResponse(), false);
  await ticket.finishResponse();
  assert.equal(scheduler.snapshot().completed, 0);
  assert.equal(scheduler.snapshot().cancelled, 1);
});

test('response commit wins over a later cancel and yields one completed terminal', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 0, queueTimeoutMs: 1000 });
  const ticket = scheduler.schedule({ requestId: 1, run: async () => 'done' });
  assert.equal(await ticket.result, 'done');
  assert.equal(ticket.commitResponse(), true);
  assert.equal(scheduler.cancel(1), false);
  await ticket.finishResponse();
  assert.equal(scheduler.snapshot().completed, 1);
  assert.equal(scheduler.snapshot().cancelled, 0);
});

test('shutdown rejects new work and cancels queued/running entries through the same path', async () => {
  const scheduler = createRequestScheduler({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 1000 });
  const running = scheduler.schedule({
    requestId: 1,
    run: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve('cleaned'), { once: true })),
  });
  const queued = scheduler.schedule({ requestId: 2, run: async () => 'must-not-run' });
  const idle = scheduler.beginShutdown();
  assert.equal(scheduler.snapshot().state, 'draining');
  assert.throws(
    () => scheduler.schedule({ requestId: 3, run: async () => null }),
    (error) => error instanceof SchedulerError && error.code === 'SHUTTING_DOWN',
  );
  await assert.rejects(running.result, (error) => error.code === 'CANCELLED');
  await assert.rejects(queued.result, (error) => error.code === 'CANCELLED');
  await Promise.all([running.finishResponse(), queued.finishResponse()]);
  await idle;
  assert.equal(scheduler.snapshot().cancelled, 2);
});
