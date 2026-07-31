import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isTaskLedgerSupported, openTaskLedger } from '../../mcp/task-ledger.mjs';
import { collectExpiredTaskDirs } from '../../mcp/task-gc.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

const SHA = `sha256:${'a'.repeat(64)}`;
const PAST = '2020-01-01T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

function makeLedger() {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-gc-'));
  const tasksDir = join(stateRoot, 'tasks');
  mkdirSync(tasksDir, { recursive: true });
  const ledger = openTaskLedger(join(tasksDir, 'ledger.db'));
  return { ledger, tasksDir, stateRoot };
}

function addTask(ledger, tasksDir, taskId, { expiresAt, terminal }) {
  ledger.createTask({
    task_id: taskId,
    task_key: `key-${taskId.slice(-4)}`,
    spec_revision: 1,
    task_spec_hash: SHA,
    workspace_identity_hash: SHA,
    base_revision: 'c'.repeat(40),
    profile: 'patch_only',
    expires_at: expiresAt,
  });
  if (terminal !== null) {
    ledger.transitionState(taskId, { to: 'running', from: ['created'] });
    ledger.transitionState(taskId, { to: terminal, from: ['running'], terminalReason: 'TASK_CANCELLED' });
  }
  const dir = join(tasksDir, taskId);
  mkdirSync(join(dir, 'clone'), { recursive: true });
  writeFileSync(join(dir, 'clone', 'file.ts'), 'content');
  return dir;
}

test('GC removes only expired terminal task dirs, keeps the ledger auditable', skip, () => {
  const { ledger, tasksDir } = makeLedger();
  const expiredTerminal = addTask(ledger, tasksDir, `task_${'a'.repeat(32)}`, { expiresAt: PAST, terminal: 'accepted' });
  const expiredRunning = addTask(ledger, tasksDir, `task_${'b'.repeat(32)}`, { expiresAt: PAST, terminal: null });
  const freshTerminal = addTask(ledger, tasksDir, `task_${'c'.repeat(32)}`, { expiresAt: FUTURE, terminal: 'cancelled' });

  // Dry-run: reports but deletes nothing.
  const dry = collectExpiredTaskDirs(ledger, tasksDir);
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.collected, [`task_${'a'.repeat(32)}`]);
  assert.equal(existsSync(expiredTerminal), true);

  const applied = collectExpiredTaskDirs(ledger, tasksDir, { apply: true });
  assert.equal(applied.dry_run, false);
  assert.deepEqual(applied.collected, [`task_${'a'.repeat(32)}`]);
  assert.equal(existsSync(expiredTerminal), false, 'expired terminal dir removed');
  assert.equal(existsSync(expiredRunning), true, 'non-terminal never collected');
  assert.equal(existsSync(freshTerminal), true, 'unexpired terminal never collected');

  // Audit trail intact: row, journal and checkpoint still verify.
  const task = ledger.getTask(`task_${'a'.repeat(32)}`);
  assert.equal(task.state, 'accepted');
  assert.equal(ledger.verifyCheckpoint(task.task_id), true);
  ledger.close();
});

test('GC refuses symlink targets and never follows escapes', skip, () => {
  const { ledger, tasksDir, stateRoot } = makeLedger();
  const taskId = `task_${'d'.repeat(32)}`;
  ledger.createTask({
    task_id: taskId,
    task_key: 'key-symlink',
    spec_revision: 1,
    task_spec_hash: SHA,
    workspace_identity_hash: SHA,
    base_revision: 'c'.repeat(40),
    profile: 'patch_only',
    expires_at: PAST,
  });
  ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  ledger.transitionState(taskId, { to: 'cancelled', from: ['running'], terminalReason: 'TASK_CANCELLED' });

  // A symlink where the task dir should be: skipped, target untouched.
  const outside = join(stateRoot, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'keep.txt'), 'precious');
  symlinkSync(outside, join(tasksDir, taskId));

  const report = collectExpiredTaskDirs(ledger, tasksDir, { apply: true });
  assert.equal(report.collected.length, 0);
  assert.equal(report.skipped.length, 1);
  assert.match(report.skipped[0].reason, /not a real directory/);
  assert.equal(existsSync(join(outside, 'keep.txt')), true, 'symlink target must survive');
  ledger.close();
});
