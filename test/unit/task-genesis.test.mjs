import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported, openTaskLedger, EMPTY_CHANGED_MANIFEST_HASH, computeCheckpoint } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger, computeGenesisHash, DOMAIN_TASK_GENESIS, DOMAIN_TASK_SEED_SET } from '../../mcp/task-tools.mjs';
import { hashDomain } from '../../mcp/schema/canonical.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

const SHA = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const GENESIS_A = `sha256:${'1'.repeat(64)}`;
const GENESIS_B = `sha256:${'2'.repeat(64)}`;
const ZERO_ROOT = `sha256:${'0'.repeat(64)}`;

function ledgerPath(name) {
  return join(mkdtempSync(join(tmpdir(), `task-genesis-${name}-`)), 'ledger.db');
}

function taskRecord(overrides = {}) {
  return {
    task_id: `task_${'t'.repeat(16)}`,
    task_key: 'genesis-task',
    spec_revision: 1,
    task_spec_hash: SHA,
    workspace_identity_hash: SHA_B,
    base_revision: 'c'.repeat(40),
    profile: 'patch_only',
    ...overrides,
  };
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-genesis-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

test('journal entry #1 chains from the stored genesis hash (plan §5.2)', skip, () => {
  const ledger = openTaskLedger(ledgerPath('root'));
  const { task } = ledger.createTask(taskRecord({ genesis_hash: GENESIS_A }));
  const [first] = ledger.recentJournal(task.task_id, 1);
  assert.equal(first.seq, 1);
  assert.equal(first.prev_hash, GENESIS_A);
  assert.equal(
    task.current_checkpoint,
    computeCheckpoint(first.entry_hash, EMPTY_CHANGED_MANIFEST_HASH, SHA),
  );
  assert.equal(ledger.verifyCheckpoint(task.task_id), true);

  // A different genesis produces a different chain and initial checkpoint
  // for an otherwise identical spec.
  const other = ledger.createTask(taskRecord({
    task_id: `task_${'u'.repeat(16)}`,
    task_key: 'genesis-task-b',
    genesis_hash: GENESIS_B,
  }));
  assert.notEqual(other.task.current_checkpoint, task.current_checkpoint);
  ledger.close();
});

test('rows without a genesis keep the legacy zero root', skip, () => {
  const ledger = openTaskLedger(ledgerPath('legacy'));
  const { task } = ledger.createTask(taskRecord());
  const [first] = ledger.recentJournal(task.task_id, 1);
  assert.equal(first.prev_hash, ZERO_ROOT);
  assert.equal(ledger.verifyCheckpoint(task.task_id), true);
  ledger.close();
});

test('computeGenesisHash binds the base tree, the base revision and the seed set', skip, () => {
  const repo = makeRepo();
  const genesis = computeGenesisHash(repo.dir, repo.baseRevision, []);
  const treeHash = execFileSync('git', ['rev-parse', `${repo.baseRevision}^{tree}`], { cwd: repo.dir, encoding: 'utf8' }).trim();
  const expected = hashDomain(DOMAIN_TASK_GENESIS, {
    workspace_snapshot_hash: treeHash,
    base_revision: repo.baseRevision,
    seed_set_hash: hashDomain(DOMAIN_TASK_SEED_SET, []),
  });
  assert.equal(genesis, expected);

  // Seed membership changes the genesis.
  const withSeeds = computeGenesisHash(repo.dir, repo.baseRevision, [SHA, SHA_B]);
  assert.notEqual(withSeeds, genesis);
  // Canonical ordering: seed order must not matter.
  assert.equal(computeGenesisHash(repo.dir, repo.baseRevision, [SHA_B, SHA]), withSeeds);

  // A new commit (new base + new tree) changes the genesis.
  writeFileSync(join(repo.dir, 'src/a.ts'), 'export const v = 2;\n');
  execFileSync('git', ['add', '.'], { cwd: repo.dir });
  execFileSync('git', ['commit', '-qm', 'second'], { cwd: repo.dir });
  const head2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  assert.notEqual(computeGenesisHash(repo.dir, head2, []), genesis);
});

test('createTask wires the genesis into the journal root end to end', skip, () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-genesis-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({ ledger, tasksDir: join(stateRoot, 'tasks') });
  const created = handlers.createTask({
    task_key: 'genesis-e2e',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Observe only.',
    profile: 'plan_only',
    allowed_paths: [],
    read_paths: ['src/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'Read done.' }],
    command_ids: [],
    budgets: {
      max_turns: 10,
      max_actions: 20,
      max_wall_time_ms: 600_000,
      max_cost_usd: 1,
      max_changed_files: 2,
      max_patch_bytes: 65_536,
    },
    depends_on: [],
    seed_patches: [],
  });
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const taskId = /** @type {string} */ (created.body.task_id);
  const first = ledger.recentJournal(taskId, 50).find((entry) => entry.seq === 1);
  assert.ok(first, 'task_created journal entry missing');
  assert.equal(first.prev_hash, computeGenesisHash(repo.dir, repo.baseRevision, []));
  assert.notEqual(first.prev_hash, ZERO_ROOT);
  assert.equal(ledger.verifyCheckpoint(taskId), true);
  ledger.close();
});
