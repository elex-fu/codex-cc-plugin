import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';
import { hashDomain } from '../../mcp/schema/canonical.mjs';
import { DOMAIN_FINAL_SNAPSHOT, DOMAIN_TASK_DELTA } from '../../mcp/turn-runner.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

const SEED_PATCH = [
  'diff --git a/src/value.txt b/src/value.txt',
  '--- a/src/value.txt',
  '+++ b/src/value.txt',
  '@@ -1 +1,2 @@',
  '-value=1',
  '+value=seeded',
  '+seed-marker=true',
  '',
].join('\n');

const TASK_PATCH = [
  'diff --git a/src/value.txt b/src/value.txt',
  '--- a/src/value.txt',
  '+++ b/src/value.txt',
  '@@ -1,2 +1,2 @@',
  '-value=seeded',
  '+value=final',
  ' seed-marker=true',
  '',
].join('\n');

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-seeded-delta-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'seeded-delta@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'seeded-delta'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/value.txt'), 'value=1\n');
  writeFileSync(join(dir, 'seed.patch'), SEED_PATCH);
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return {
    dir,
    baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
  };
}

function specFor(repo) {
  return {
    task_key: 'seeded-delta-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Apply the seeded baseline and update its value.',
    profile: 'patch_only',
    allowed_paths: ['src/**'],
    read_paths: ['src/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'value is final' }],
    command_ids: [],
    budgets: {
      max_turns: 8,
      max_actions: 20,
      max_wall_time_ms: 600_000,
      max_cost_usd: 1,
      max_changed_files: 2,
      max_patch_bytes: 65_536,
    },
    depends_on: [],
    seed_patches: [{ artifact_hash: sha256(SEED_PATCH), patch_path: 'seed.patch' }],
  };
}

let sequence = 0;
function batchOf(ledger, taskId, actions) {
  sequence += 1;
  const checkpoint = ledger.getTask(taskId).current_checkpoint;
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: `bat_seeded${String(sequence).padStart(8, '0')}`,
    expected_checkpoint: checkpoint,
    actions: actions.map((action, index) => ({
      schema_version: 1,
      task_id: taskId,
      action_id: `act_seeded${String(sequence).padStart(8, '0')}${index}`,
      reason: 'seeded delta integration',
      ...action,
    })),
  });
}

test('managed task result exposes and decides a seeded→final delta binding', skip, async () => {
  const repo = makeRepo();
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-seeded-delta-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  let taskId = '';
  let turn = 0;
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async () => async () => {
      turn += 1;
      if (turn === 1) return batchOf(ledger, taskId, [{ type: 'apply_patch', arguments: { format: 'unified_diff', patch: TASK_PATCH } }]);
      const evidenceHash = [...ledger.listActionResultHashes(taskId)].pop();
      return batchOf(ledger, taskId, [{
        type: 'finish',
        arguments: {
          summary: 'seeded value updated',
          acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: evidenceHash }],
          known_risks: [],
        },
      }]);
    },
  });
  const created = handlers.createTask(specFor(repo));
  assert.equal(created.isError, false, JSON.stringify(created.body));
  taskId = created.body.task_id;
  const run = await handlers.runTask({ task_id: taskId });
  assert.equal(run.isError, false, JSON.stringify(run.body));
  assert.equal(run.body.run_outcome, 'awaiting_review');

  const result = handlers.taskResult({ task_id: taskId });
  assert.equal(result.isError, false, JSON.stringify(result.body));
  const candidate = result.body.candidate;
  assert.equal(candidate.artifact_type, 'candidate_patch_v1');
  assert.match(candidate.patch, /value=final/);
  assert.match(candidate.task_delta, /-value=seeded\n\+value=final/);
  assert.match(candidate.task_delta_hash, /^sha256:[0-9a-f]{64}$/);
  assert.match(candidate.seeded_tree_hash, /^[0-9a-f]{40,64}$/);
  assert.match(candidate.final_tree_hash, /^[0-9a-f]{40,64}$/);
  assert.match(candidate.task_delta_binding_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=1\n');

  const deltaMetadataPath = join(stateRoot, 'tasks', taskId, 'artifacts', 'task-delta.json');
  const deltaMetadata = readFileSync(deltaMetadataPath, 'utf8');
  writeFileSync(deltaMetadataPath, deltaMetadata.replace(candidate.task_delta_hash, 'sha256:' + '0'.repeat(64)));
  const tamperedResult = handlers.taskResult({ task_id: taskId });
  assert.equal(tamperedResult.isError, true);
  assert.equal(tamperedResult.body.error.code, 'TASK_CONFLICT');
  const tamperedDecision = handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: result.body.current_checkpoint,
    candidate_artifact_hash: candidate.patch_hash,
    candidate_delta_hash: candidate.task_delta_hash,
    decision: 'accept',
  });
  assert.equal(tamperedDecision.isError, true);
  assert.equal(tamperedDecision.body.error.code, 'TASK_CONFLICT');
  writeFileSync(deltaMetadataPath, deltaMetadata);

  // Recomputing every delta hash with a different seed context must still
  // fail: the artifact is bound to the task ledger's actual seed chain, not
  // merely to its own self-consistent metadata.
  const rebound = JSON.parse(deltaMetadata);
  const alternateSeedHash = sha256('attacker-seed-context');
  rebound.seed_artifact_hashes = [alternateSeedHash];
  rebound.seed_set_hash = hashDomain('task-seed-set', [alternateSeedHash]);
  rebound.final_snapshot_hash = hashDomain(DOMAIN_FINAL_SNAPSHOT, {
    base_revision: rebound.base_revision,
    seed_set_hash: rebound.seed_set_hash,
    seeded_tree_hash: rebound.seeded_tree_hash,
    seeded_snapshot_hash: rebound.seeded_snapshot_hash,
    final_tree_hash: rebound.final_tree_hash,
  });
  rebound.task_delta_binding_hash = hashDomain(DOMAIN_TASK_DELTA, {
    base_revision: rebound.base_revision,
    seed_set_hash: rebound.seed_set_hash,
    seeded_tree_hash: rebound.seeded_tree_hash,
    seeded_snapshot_hash: rebound.seeded_snapshot_hash,
    final_tree_hash: rebound.final_tree_hash,
    final_snapshot_hash: rebound.final_snapshot_hash,
    task_delta_hash: rebound.task_delta_hash,
  });
  writeFileSync(deltaMetadataPath, JSON.stringify(rebound, null, 2));
  const reboundResult = handlers.taskResult({ task_id: taskId });
  assert.equal(reboundResult.isError, true);
  assert.equal(reboundResult.body.error.code, 'TASK_CONFLICT');
  writeFileSync(deltaMetadataPath, deltaMetadata);

  const decided = handlers.taskDecide({
    task_id: taskId,
    expected_checkpoint: result.body.current_checkpoint,
    candidate_artifact_hash: candidate.patch_hash,
    candidate_delta_hash: candidate.task_delta_hash,
    decision: 'accept',
    summary: 'Codex independently verified both candidate artifacts.',
  });
  assert.equal(decided.isError, false, JSON.stringify(decided.body));
  assert.equal(decided.body.state, 'accepted');
  ledger.close();
});
