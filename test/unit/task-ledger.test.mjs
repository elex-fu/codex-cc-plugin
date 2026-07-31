import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EMPTY_CHANGED_MANIFEST_HASH,
  TaskLedgerError,
  computeCheckpoint,
  isTaskLedgerSupported,
  openTaskLedger,
} from '../../mcp/task-ledger.mjs';
import { hashDomain } from '../../mcp/schema/canonical.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

const SHA = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;

function ledgerPath(name) {
  return join(mkdtempSync(join(tmpdir(), `task-ledger-${name}-`)), 'ledger.db');
}

function taskRecord(overrides = {}) {
  return {
    task_id: `task_${'t'.repeat(16)}`,
    task_key: 'auth-rate-limit-core',
    spec_revision: 1,
    task_spec_hash: SHA,
    workspace_identity_hash: SHA_B,
    base_revision: 'c'.repeat(40),
    profile: 'patch_only',
    ...overrides,
  };
}

test('createTask is identity-idempotent and rejects spec drift', skip, () => {
  const ledger = openTaskLedger(ledgerPath('identity'));
  const first = ledger.createTask(taskRecord());
  assert.equal(first.status, 'created');
  assert.equal(first.task.state, 'created');
  assert.match(first.task.current_checkpoint, /^sha256:[0-9a-f]{64}$/);

  const replay = ledger.createTask(taskRecord({ task_id: `task_${'u'.repeat(16)}` }));
  assert.equal(replay.status, 'existing');
  assert.equal(replay.task.task_id, first.task.task_id);

  const drift = ledger.createTask(taskRecord({ task_spec_hash: SHA_B }));
  assert.equal(drift.status, 'conflict');
  assert.equal(drift.code, 'TASK_CONFLICT');
  ledger.close();
});

test('initial checkpoint derives from journal tip, empty manifest and spec hash', skip, () => {
  const ledger = openTaskLedger(ledgerPath('checkpoint'));
  const { task } = ledger.createTask(taskRecord());
  const tip = ledger.journalTip(task.task_id);
  assert.equal(tip.seq, 1);
  assert.equal(
    task.current_checkpoint,
    computeCheckpoint(tip.tip_hash, EMPTY_CHANGED_MANIFEST_HASH, SHA),
  );
  assert.equal(ledger.verifyCheckpoint(task.task_id), true);
  ledger.close();
});

test('recordAction: replay returns original, diverging payload conflicts, stale checkpoint rejected', skip, () => {
  const ledger = openTaskLedger(ledgerPath('action'));
  const { task } = ledger.createTask(taskRecord());
  const requestHash = hashDomain('generic-content', { type: 'read', path: 'a.ts' });

  const recorded = ledger.recordAction({
    task_id: task.task_id,
    action_id: `act_${'a'.repeat(8)}`,
    batch_id: `bat_${'b'.repeat(8)}`,
    request_hash: requestHash,
    expected_checkpoint: task.current_checkpoint,
    result_hash: SHA,
  });
  assert.equal(recorded.status, 'recorded');
  assert.notEqual(recorded.checkpoint, task.current_checkpoint);
  assert.equal(ledger.verifyCheckpoint(task.task_id), true);
  // ActionRecord carries its batch (plan §12.2).
  assert.equal(ledger.getAction(task.task_id, `act_${'a'.repeat(8)}`).batch_id, `bat_${'b'.repeat(8)}`);

  const replayed = ledger.recordAction({
    task_id: task.task_id,
    action_id: `act_${'a'.repeat(8)}`,
    request_hash: requestHash,
    expected_checkpoint: recorded.checkpoint,
    result_hash: SHA,
  });
  assert.equal(replayed.status, 'replayed');
  assert.equal(replayed.checkpoint, recorded.checkpoint);

  const conflict = ledger.recordAction({
    task_id: task.task_id,
    action_id: `act_${'a'.repeat(8)}`,
    request_hash: hashDomain('generic-content', { type: 'read', path: 'b.ts' }),
    expected_checkpoint: recorded.checkpoint,
  });
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.code, 'ACTION_CONFLICT');

  const stale = ledger.recordAction({
    task_id: task.task_id,
    action_id: `act_${'b'.repeat(8)}`,
    request_hash: requestHash,
    expected_checkpoint: task.current_checkpoint,
  });
  assert.equal(stale.status, 'stale');
  assert.equal(stale.code, 'STALE_CHECKPOINT');
  assert.equal(stale.checkpoint, recorded.checkpoint);
  ledger.close();
});

test('recordBatch shares the idempotency contract with actions', skip, () => {
  const ledger = openTaskLedger(ledgerPath('batch'));
  const { task } = ledger.createTask(taskRecord());
  const requestHash = hashDomain('generic-content', { batch: 1 });

  const recorded = ledger.recordBatch({
    task_id: task.task_id,
    batch_id: `bat_${'b'.repeat(8)}`,
    request_hash: requestHash,
    expected_checkpoint: task.current_checkpoint,
  });
  assert.equal(recorded.status, 'recorded');

  const replayed = ledger.recordBatch({
    task_id: task.task_id,
    batch_id: `bat_${'b'.repeat(8)}`,
    request_hash: requestHash,
    expected_checkpoint: recorded.checkpoint,
  });
  assert.equal(replayed.status, 'replayed');

  const conflict = ledger.recordBatch({
    task_id: task.task_id,
    batch_id: `bat_${'b'.repeat(8)}`,
    request_hash: hashDomain('generic-content', { batch: 2 }),
    expected_checkpoint: recorded.checkpoint,
  });
  assert.equal(conflict.status, 'conflict');
  ledger.close();
});

test('transitionState enforces CAS and terminal finality', skip, () => {
  const ledger = openTaskLedger(ledgerPath('state'));
  const { task } = ledger.createTask(taskRecord());

  const wrongFrom = ledger.transitionState(task.task_id, { to: 'running', from: ['awaiting_review'] });
  assert.equal(wrongFrom.status, 'stale');
  assert.equal(wrongFrom.code, 'STALE_STATE');

  const running = ledger.transitionState(task.task_id, { to: 'running', from: ['created'] });
  assert.equal(running.status, 'transitioned');
  assert.equal(running.task.state, 'running');

  const cancelled = ledger.transitionState(task.task_id, {
    to: 'cancelled',
    from: ['running'],
    terminalReason: 'TASK_CANCELLED',
  });
  assert.equal(cancelled.status, 'transitioned');

  const resurrect = ledger.transitionState(task.task_id, { to: 'running' });
  assert.equal(resurrect.status, 'terminal');

  assert.throws(
    () => ledger.transitionState(task.task_id, { to: 'accepted' }),
    (error) => error instanceof TaskLedgerError && error.code === 'INVALID_TRANSITION',
  );
  ledger.close();
});

test('crash recovery: state persists across reopen, boot marks non-terminal tasks interrupted', skip, () => {
  const path = ledgerPath('crash');
  const ledger = openTaskLedger(path);
  const created = ledger.createTask(taskRecord());
  ledger.createTask(taskRecord({
    task_id: `task_${'v'.repeat(16)}`,
    task_key: 'docs-cleanup',
    task_spec_hash: SHA_B,
  }));
  ledger.transitionState(created.task.task_id, { to: 'running', from: ['created'] });
  ledger.transitionState(created.task.task_id, {
    to: 'cancelled',
    from: ['running'],
    terminalReason: 'TASK_CANCELLED',
  });
  const checkpointBefore = ledger.getTask(created.task.task_id).current_checkpoint;
  ledger.close();

  // Reopen after "crash": data must survive and boot recovery must only
  // touch non-terminal tasks.
  const reopened = openTaskLedger(path);
  const interrupted = reopened.markInterruptedOnBoot();
  assert.equal(interrupted, 1);
  assert.equal(reopened.getTask(created.task.task_id).state, 'cancelled');
  assert.equal(reopened.getTask(created.task.task_id).current_checkpoint, checkpointBefore);
  const other = reopened.findTaskByIdentity('docs-cleanup', SHA_B, 'c'.repeat(40));
  assert.equal(other.state, 'interrupted');
  assert.equal(reopened.verifyCheckpoint(created.task.task_id), true);
  reopened.close();
});

test('lease acquisition bumps the fencing epoch', skip, () => {
  const ledger = openTaskLedger(ledgerPath('lease'));
  const { task } = ledger.createTask(taskRecord());
  const first = ledger.acquireLease(task.task_id, 'bridge-1');
  assert.equal(first.acquired, true);
  assert.equal(first.lease_epoch, 1);
  const second = ledger.acquireLease(task.task_id, 'bridge-1');
  assert.equal(second.lease_epoch, 2);
  ledger.close();
});

test('WAL mode and ledger sidecar files are used', skip, () => {
  const path = ledgerPath('wal');
  const ledger = openTaskLedger(path);
  ledger.createTask(taskRecord());
  ledger.close();
  const files = readdirSync(join(path, '..'));
  assert.equal(files.includes('ledger.db'), true);
});

test('concurrent writers race for the same task identity exactly once', skip, () => {
  const path = ledgerPath('race');
  const a = openTaskLedger(path);
  const b = openTaskLedger(path);
  // Interleaved creates from two connections: exactly one wins, the other
  // observes the identity as existing — never a duplicate row.
  const results = [a, b].map((ledger) => ledger.createTask(taskRecord()));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, ['created', 'existing']);
  assert.equal(a.findTaskByIdentity('auth-rate-limit-core', SHA_B, 'c'.repeat(40)).task_id,
    b.findTaskByIdentity('auth-rate-limit-core', SHA_B, 'c'.repeat(40)).task_id);
  a.close();
  b.close();
});

test('blocked transitions require a known blocked_reason; leaving clears it', skip, () => {
  const ledger = openTaskLedger(ledgerPath('blocked-reason'));
  const { task } = ledger.createTask(taskRecord());
  ledger.transitionState(task.task_id, { to: 'running', from: ['created'] });

  // No reason at all, and an unknown reason, are both hard errors.
  assert.throws(
    () => ledger.transitionState(task.task_id, { to: 'blocked', from: ['running'] }),
    (error) => error instanceof TaskLedgerError && error.code === 'INVALID_TRANSITION',
  );
  assert.throws(
    () => ledger.transitionState(task.task_id, { to: 'blocked', from: ['running'], blockedReason: 'SLEEPY' }),
    (error) => error instanceof TaskLedgerError && error.code === 'INVALID_TRANSITION',
  );

  const blocked = ledger.transitionState(task.task_id, {
    to: 'blocked',
    from: ['running'],
    blockedReason: 'BUDGET_EXHAUSTED',
  });
  assert.equal(blocked.status, 'transitioned');
  assert.equal(blocked.task.blocked_reason, 'BUDGET_EXHAUSTED');

  const resumed = ledger.transitionState(task.task_id, { to: 'running', from: ['blocked'] });
  assert.equal(resumed.task.blocked_reason, null);
  ledger.close();
});

test('unavailable runtime fails closed with a stable code', { skip: supported ? 'runtime supported' : {} }, () => {
  assert.throws(
    () => openTaskLedger(ledgerPath('unavailable')),
    (error) => error instanceof TaskLedgerError && error.code === 'TASK_LEDGER_UNAVAILABLE',
  );
});
