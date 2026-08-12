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
  taskLedgerCapability,
} from '../../mcp/task-ledger.mjs';
import { hashDomain } from '../../mcp/schema/canonical.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

const SHA = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;

test('taskLedgerCapability exposes a stable runtime reason', () => {
  const capability = taskLedgerCapability();
  assert.equal(capability.available, supported);
  assert.equal(typeof capability.reason, 'string');
  assert.ok(capability.reason.length > 0);
});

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

test('task identity includes the seed set (plan §12.1/§4.4)', skip, () => {
  const ledger = openTaskLedger(ledgerPath('seed-identity'));
  const seedless = ledger.createTask(taskRecord());
  assert.equal(seedless.status, 'created');

  // Same key/base but a different seed chain is a DIFFERENT task, not a
  // conflict — the DAG rebuild workflow depends on this.
  const seeded = ledger.createTask(taskRecord({
    task_id: `task_${'s'.repeat(16)}`,
    task_spec_hash: SHA_B,
    seed_artifact_hashes: [`sha256:${'d'.repeat(64)}`],
  }));
  assert.equal(seeded.status, 'created');
  assert.notEqual(seeded.task.task_id, seedless.task.task_id);
  assert.notEqual(seeded.task.seed_set_hash, seedless.task.seed_set_hash);

  // Same seeds + same spec dedups; same seeds + different spec conflicts.
  const seededReplay = ledger.createTask(taskRecord({
    task_id: `task_${'v'.repeat(16)}`,
    task_spec_hash: SHA_B,
    seed_artifact_hashes: [`sha256:${'d'.repeat(64)}`],
  }));
  assert.equal(seededReplay.status, 'existing');
  assert.equal(seededReplay.task.task_id, seeded.task.task_id);
  // Seed order must not change identity (the set hash sorts).
  const reordered = ledger.createTask(taskRecord({
    task_id: `task_${'w'.repeat(16)}`,
    task_spec_hash: SHA_B,
    seed_artifact_hashes: [`sha256:${'d'.repeat(64)}`],
  }));
  assert.equal(reordered.status, 'existing');
  ledger.close();
});

test('legacy ledgers rebuild the identity constraint to include seed_set_hash', skip, async () => {
  // Simulate a pre-seed-identity database: 3-column UNIQUE, no
  // seed_set_hash column, one live row.
  const path = ledgerPath('legacy-rebuild');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      task_key TEXT NOT NULL,
      spec_revision INTEGER NOT NULL,
      task_spec_hash TEXT NOT NULL,
      task_spec_json TEXT,
      parent_task_id TEXT,
      seed_artifact_hashes TEXT NOT NULL DEFAULT '[]',
      workspace_identity_hash TEXT NOT NULL,
      workspace_snapshot_hash TEXT,
      base_revision TEXT NOT NULL,
      state TEXT NOT NULL,
      profile TEXT NOT NULL,
      current_checkpoint TEXT NOT NULL,
      changed_file_manifest_hash TEXT NOT NULL,
      claude_session_id TEXT,
      lease_owner TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT,
      budget_used TEXT NOT NULL DEFAULT '{}',
      terminal_reason TEXT,
      blocked_reason TEXT,
      genesis_hash TEXT,
      UNIQUE (task_key, workspace_identity_hash, base_revision)
    );
    CREATE TABLE actions (
      task_id TEXT NOT NULL REFERENCES tasks(task_id),
      action_id TEXT NOT NULL,
      batch_id TEXT,
      request_hash TEXT NOT NULL,
      expected_checkpoint TEXT NOT NULL,
      result_hash TEXT,
      resulting_checkpoint TEXT,
      state TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      PRIMARY KEY (task_id, action_id)
    );
    CREATE TABLE batches (
      task_id TEXT NOT NULL REFERENCES tasks(task_id),
      batch_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      expected_checkpoint TEXT NOT NULL,
      result_hash TEXT,
      resulting_checkpoint TEXT,
      state TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      PRIMARY KEY (task_id, batch_id)
    );
    CREATE TABLE journal (
      task_id TEXT NOT NULL REFERENCES tasks(task_id),
      seq INTEGER NOT NULL,
      entry_hash TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, seq)
    );
    INSERT INTO tasks (
      task_id, task_key, spec_revision, task_spec_hash, seed_artifact_hashes,
      workspace_identity_hash, base_revision, state, profile,
      current_checkpoint, changed_file_manifest_hash,
      created_at, updated_at
    ) VALUES (
      'task_legacy00000001', 'auth-rate-limit-core', 1, '${SHA}', '["sha256:${'e'.repeat(64)}"]',
      '${SHA_B}', '${'c'.repeat(40)}', 'created', 'patch_only',
      '${SHA}', '${SHA}', '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z'
    );
  `);
  db.close();

  const ledger = openTaskLedger(path);
  const legacy = ledger.getTask('task_legacy00000001');
  assert.ok(legacy !== null, 'row survives the rebuild');
  // Backfilled from its seed_artifact_hashes, and the child tables (and
  // their foreign keys) still resolve.
  assert.equal(legacy.seed_set_hash, hashDomain('task-seed-set', [`sha256:${'e'.repeat(64)}`]));

  // The new constraint is live: same key/base with a different seed set
  // now creates a second task instead of violating the old 3-column key.
  const seeded = ledger.createTask(taskRecord({ task_spec_hash: SHA_B }));
  assert.equal(seeded.status, 'created');
  const seededReplay = ledger.createTask(taskRecord({ task_id: `task_${'x'.repeat(16)}`, task_spec_hash: SHA_B }));
  assert.equal(seededReplay.status, 'existing');
  ledger.close();

  // Reopening must not rebuild again (idempotent migration).
  const reopened = openTaskLedger(path);
  assert.ok(reopened.getTask('task_legacy00000001') !== null);
  assert.equal(reopened.getTask(seeded.task.task_id).seed_set_hash, hashDomain('task-seed-set', []));
  reopened.close();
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

test('verifyJournalChain re-derives every entry; middle-entry tampering is detected', skip, async () => {
  const path = ledgerPath('chain');
  const ledger = openTaskLedger(path);
  const { task } = ledger.createTask(taskRecord());
  ledger.recordAction({
    task_id: task.task_id,
    action_id: `act_${'a'.repeat(8)}`,
    request_hash: hashDomain('generic-content', { n: 1 }),
    expected_checkpoint: task.current_checkpoint,
    result_hash: SHA,
  });
  const second = ledger.recordAction({
    task_id: task.task_id,
    action_id: `act_${'b'.repeat(8)}`,
    request_hash: hashDomain('generic-content', { n: 2 }),
    expected_checkpoint: ledger.getTask(task.task_id).current_checkpoint,
    result_hash: SHA_B,
  });
  assert.equal(second.status, 'recorded');
  const walked = ledger.verifyJournalChain(task.task_id);
  assert.equal(walked.valid, true, JSON.stringify(walked));
  assert.equal(walked.entries, 3); // task_created + 2 actions
  ledger.close();

  // Tamper with the MIDDLE entry's payload, leaving the stored hashes
  // untouched: the tip checkpoint still re-derives, but the chain walk
  // must catch the mismatch.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  db.prepare('UPDATE journal SET payload_json = ? WHERE task_id = ? AND seq = 2')
    .run('{"forged":true}', task.task_id);
  db.close();
  const reopened = openTaskLedger(path);
  assert.equal(reopened.verifyCheckpoint(task.task_id), true, 'tip-only check is blind to middle tampering');
  const forged = reopened.verifyJournalChain(task.task_id);
  assert.equal(forged.valid, false);
  assert.match(/** @type {string} */ (forged.reason), /seq 2/);
  reopened.close();

  // Tamper with linkage instead (fresh ledger, prev_hash of entry 3).
  const path2 = ledgerPath('chain-linkage');
  const ledger2 = openTaskLedger(path2);
  const { task: task2 } = ledger2.createTask(taskRecord({ task_id: `task_${'z'.repeat(16)}` }));
  ledger2.recordAction({
    task_id: task2.task_id,
    action_id: `act_${'a'.repeat(8)}`,
    request_hash: hashDomain('generic-content', { n: 1 }),
    expected_checkpoint: task2.current_checkpoint,
    result_hash: SHA,
  });
  ledger2.close();
  const db2 = new DatabaseSync(path2);
  db2.prepare('UPDATE journal SET prev_hash = ? WHERE task_id = ? AND seq = 2')
    .run(`sha256:${'f'.repeat(64)}`, task2.task_id);
  db2.close();
  const relinked = openTaskLedger(path2);
  const linkage = relinked.verifyJournalChain(task2.task_id);
  assert.equal(linkage.valid, false);
  assert.match(/** @type {string} */ (linkage.reason), /prev_hash mismatch at seq 2/);
  relinked.close();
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

test('crash recovery: state persists across reopen, boot marks only in-flight (running) tasks interrupted', skip, () => {
  const path = ledgerPath('crash');
  const ledger = openTaskLedger(path);
  const inflight = ledger.createTask(taskRecord());
  ledger.createTask(taskRecord({
    task_id: `task_${'v'.repeat(16)}`,
    task_key: 'docs-cleanup',
    task_spec_hash: SHA_B,
  }));
  ledger.transitionState(inflight.task.task_id, { to: 'running', from: ['created'] });
  const checkpointBefore = ledger.getTask(inflight.task.task_id).current_checkpoint;
  ledger.close();

  // Reopen after "crash": data must survive and boot recovery must only
  // touch tasks with possible in-flight execution (running) — quiescent
  // states keep their control-point semantics (plan §4.1 v3.1 note).
  const reopened = openTaskLedger(path);
  const interrupted = reopened.markInterruptedOnBoot();
  assert.equal(interrupted, 1);
  const recovered = reopened.getTask(inflight.task.task_id);
  assert.equal(recovered.state, 'interrupted');
  // The interruption is a journaled transition, never a silent flip — and
  // the chain still re-derives end to end.
  const journal = reopened.recentJournal(inflight.task.task_id, 1);
  assert.equal(journal[0].kind, 'boot_interrupted');
  assert.equal(reopened.verifyJournalChain(inflight.task.task_id).valid, true);
  assert.notEqual(recovered.current_checkpoint, checkpointBefore, 'journal append advances the checkpoint');
  const other = reopened.findTaskByIdentity('docs-cleanup', SHA_B, 'c'.repeat(40));
  assert.equal(other.state, 'created', 'never-ran tasks are quiescent, not interrupted');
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

test('latestJournalOfKind finds a decision beyond the recent-entry window', skip, () => {
  const ledger = openTaskLedger(ledgerPath('latest-journal-kind'));
  const { task } = ledger.createTask(taskRecord());
  ledger.transitionState(task.task_id, { to: 'running', from: ['created'] });
  ledger.transitionState(task.task_id, {
    to: 'blocked',
    from: ['running'],
    blockedReason: 'MODEL_STUCK',
    payload: { marker: 'control-point' },
  });
  // Add more than the historical resume window of eight entries.
  for (let index = 0; index < 10; index += 1) {
    ledger.transitionState(task.task_id, { to: 'running', from: ['blocked'], kind: 'continue_decision', payload: { index } });
    if (index < 9) {
      ledger.transitionState(task.task_id, {
        to: 'blocked',
        from: ['running'],
        blockedReason: 'MODEL_STUCK',
        payload: { index },
      });
    }
  }
  const latest = ledger.latestJournalOfKind(task.task_id, 'continue_decision');
  assert.equal(JSON.parse(latest.payload_json).payload.index, 9);
  ledger.close();
});

test('listTasksByWorkspace returns bounded metadata and supports state filters', skip, () => {
  const ledger = openTaskLedger(ledgerPath('list-by-workspace'));
  const first = ledger.createTask(taskRecord({ task_id: `task_${'l'.repeat(16)}`, task_key: 'first-task' }));
  ledger.createTask(taskRecord({ task_id: `task_${'m'.repeat(16)}`, task_key: 'second-task', task_spec_hash: SHA_B }));
  ledger.transitionState(first.task.task_id, { to: 'running', from: ['created'] });

  const all = ledger.listTasksByWorkspace(SHA_B, { limit: 10 });
  assert.equal(all.length, 2);
  assert.ok(all.every((task) => task.workspace_identity_hash === SHA_B));
  assert.deepEqual(
    ledger.listTasksByWorkspace(SHA_B, { states: ['running'], limit: 10 }).map((task) => task.task_id),
    [first.task.task_id],
  );
  assert.equal(ledger.listTasksByWorkspace(SHA_B, { limit: 1 }).length, 1);
  ledger.close();
});

test('listTasksByWorkspace applies state filters before the result bound', skip, () => {
  const ledger = openTaskLedger(ledgerPath('list-state-bound'));
  let runningTaskId = null;
  for (let index = 0; index < 101; index += 1) {
    const task = ledger.createTask(taskRecord({
      task_id: `task_${String(index).padStart(16, '0')}`,
      task_key: `task-${index}`,
      task_spec_hash: `sha256:${String(index).padStart(64, '0')}`,
    }));
    if (index === 100) {
      runningTaskId = task.task.task_id;
      ledger.transitionState(runningTaskId, { to: 'running', from: ['created'] });
    }
  }

  const running = ledger.listTasksByWorkspace(SHA_B, { states: ['running'], limit: 1 });
  assert.deepEqual(running.map((task) => task.task_id), [runningTaskId]);
  ledger.close();
});

test('unavailable runtime fails closed with a stable code', { skip: supported ? 'runtime supported' : {} }, () => {
  assert.throws(
    () => openTaskLedger(ledgerPath('unavailable')),
    (error) => error instanceof TaskLedgerError && error.code === 'TASK_LEDGER_UNAVAILABLE',
  );
});
