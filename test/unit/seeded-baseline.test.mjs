import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  createSeededBaseline,
  createSeededTaskDelta,
  verifySeededTaskDelta,
  DOMAIN_FINAL_SNAPSHOT,
  DOMAIN_SEEDED_SNAPSHOT,
  DOMAIN_TASK_DELTA,
  DOMAIN_TASK_SEED_SET,
} from '../../mcp/seeded-baseline.mjs';
import { hashDomain } from '../../mcp/schema/canonical.mjs';

const SEED_CONTENT = [
  'diff --git a/src/value.txt b/src/value.txt',
  '--- a/src/value.txt',
  '+++ b/src/value.txt',
  '@@ -1 +1 @@',
  '-value=1',
  '+value=seeded',
  '',
].join('\n');
const SEED_HASH = `sha256:${createHash('sha256').update(SEED_CONTENT).digest('hex')}`;

const TASK_DELTA = [
  'diff --git a/src/value.txt b/src/value.txt',
  '--- a/src/value.txt',
  '+++ b/src/value.txt',
  '@@ -1 +1 @@',
  '-value=seeded',
  '+value=final',
  '',
].join('\n');

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'seeded-baseline-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'seeded@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'seeded-baseline'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/value.txt'), 'value=1\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, head };
}

function seed() {
  return [{ artifact_hash: SEED_HASH, content: SEED_CONTENT }];
}

test('hash-bound seed creates a deterministic seeded tree/snapshot outside the source checkout', () => {
  const repo = makeRepo();
  const beforeHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  const beforeStatus = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo.dir, encoding: 'utf8' });
  const first = createSeededBaseline({ workspaceRoot: repo.dir, baseRevision: repo.head, seeds: seed() });
  assert.equal(first.ok, true, JSON.stringify(first));
  if (!first.ok) return;
  assert.equal(first.base_revision, repo.head);
  assert.deepEqual(first.seed_artifact_hashes, [SEED_HASH]);
  assert.equal(first.seed_set_hash, hashDomain(DOMAIN_TASK_SEED_SET, [SEED_HASH]));
  assert.match(first.seeded_tree_hash, /^[0-9a-f]{40,64}$/);
  assert.equal(first.seeded_snapshot_hash, hashDomain(DOMAIN_SEEDED_SNAPSHOT, {
    base_revision: repo.head,
    seed_set_hash: first.seed_set_hash,
    seeded_tree_hash: first.seeded_tree_hash,
  }));
  assert.deepEqual(first.seeded_paths, ['src/value.txt']);
  assert.equal(first.source_untouched, true);
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=1\n');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim(), beforeHead);
  assert.equal(execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo.dir, encoding: 'utf8' }), beforeStatus);

  const second = createSeededBaseline({ workspaceRoot: repo.dir, baseRevision: repo.head, seeds: seed() });
  assert.equal(second.ok, true, JSON.stringify(second));
  if (!second.ok) return;
  assert.equal(second.seeded_tree_hash, first.seeded_tree_hash);
  assert.equal(second.seeded_snapshot_hash, first.seeded_snapshot_hash);
});

test('seed artifact hash mismatch fails closed without touching the source', () => {
  const repo = makeRepo();
  const result = createSeededBaseline({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    seeds: [{ artifact_hash: `sha256:${'0'.repeat(64)}`, content: SEED_CONTENT }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SEED_ARTIFACT_INVALID');
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=1\n');
});

test('hash-bound but malformed seed patch is rejected in the isolated clone', () => {
  const repo = makeRepo();
  const malformed = 'not a unified diff\n';
  const result = createSeededBaseline({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    seeds: [{
      artifact_hash: `sha256:${createHash('sha256').update(malformed).digest('hex')}`,
      content: malformed,
    }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SEED_ARTIFACT_INVALID');
  assert.equal(result.reason, 'SEED_PATCH_INVALID');
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=1\n');
});

test('dirty target is rejected with stable TARGET_DIVERGED before cloning', () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'src/value.txt'), 'value=dirty\n');
  const result = createSeededBaseline({ workspaceRoot: repo.dir, baseRevision: repo.head, seeds: seed() });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TARGET_DIVERGED');
  assert.equal(result.reason, 'DIRTY_WORKTREE');
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=dirty\n');
});

test('HEAD drift is rejected with stable TARGET_DIVERGED before cloning', () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'src/value.txt'), 'value=2\n');
  execFileSync('git', ['add', '.'], { cwd: repo.dir });
  execFileSync('git', ['commit', '-qm', 'drift'], { cwd: repo.dir });
  const result = createSeededBaseline({ workspaceRoot: repo.dir, baseRevision: repo.head, seeds: seed() });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TARGET_DIVERGED');
  assert.equal(result.reason, 'HEAD_CHANGED');
});

test('seeded baseline refuses a temp root inside the target checkout', () => {
  const repo = makeRepo();
  const result = createSeededBaseline({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    seeds: seed(),
    tempRoot: repo.dir,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SEED_BASELINE_FAILED');
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=1\n');
});

test('seeded→final generates a bound task_delta_patch and replays it on a fresh seeded clone', () => {
  const repo = makeRepo();
  const generated = createSeededTaskDelta({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    seeds: seed(),
    finalPatch: TASK_DELTA,
  });
  assert.equal(generated.ok, true, JSON.stringify(generated));
  if (!generated.ok) return;
  assert.equal(generated.base_revision, repo.head);
  assert.deepEqual(generated.seeded_paths, ['src/value.txt']);
  assert.deepEqual(generated.final_paths, ['src/value.txt']);
  assert.match(generated.task_delta_patch, /-value=seeded\n\+value=final/);
  assert.match(generated.task_delta_hash, /^sha256:[0-9a-f]{64}$/);
  assert.match(generated.final_tree_hash, /^[0-9a-f]{40,64}$/);
  assert.equal(generated.final_snapshot_hash, hashDomain(DOMAIN_FINAL_SNAPSHOT, {
    base_revision: repo.head,
    seed_set_hash: generated.seed_set_hash,
    seeded_tree_hash: generated.seeded_tree_hash,
    seeded_snapshot_hash: generated.seeded_snapshot_hash,
    final_tree_hash: generated.final_tree_hash,
  }));
  assert.equal(generated.task_delta_binding_hash, hashDomain(DOMAIN_TASK_DELTA, {
    base_revision: repo.head,
    seed_set_hash: generated.seed_set_hash,
    seeded_tree_hash: generated.seeded_tree_hash,
    seeded_snapshot_hash: generated.seeded_snapshot_hash,
    final_tree_hash: generated.final_tree_hash,
    final_snapshot_hash: generated.final_snapshot_hash,
    task_delta_hash: generated.task_delta_hash,
  }));
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=1\n');

  const verified = verifySeededTaskDelta({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    seeds: seed(),
    taskDeltaPatch: generated.task_delta_patch,
    expected: {
      base_revision: generated.base_revision,
      seed_set_hash: generated.seed_set_hash,
      seeded_tree_hash: generated.seeded_tree_hash,
      seeded_snapshot_hash: generated.seeded_snapshot_hash,
      final_tree_hash: generated.final_tree_hash,
      final_snapshot_hash: generated.final_snapshot_hash,
      task_delta_hash: generated.task_delta_hash,
      task_delta_binding_hash: generated.task_delta_binding_hash,
    },
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  if (!verified.ok) return;
  assert.equal(verified.verified, true);
  assert.equal(verified.final_tree_hash, generated.final_tree_hash);
  assert.equal(verified.task_delta_hash, generated.task_delta_hash);
});

test('seeded task-delta replay rejects a binding mismatch before integration', () => {
  const repo = makeRepo();
  const generated = createSeededTaskDelta({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    seeds: seed(),
    finalPatch: TASK_DELTA,
  });
  assert.equal(generated.ok, true, JSON.stringify(generated));
  if (!generated.ok) return;
  const mismatch = verifySeededTaskDelta({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    seeds: seed(),
    taskDeltaPatch: generated.task_delta_patch,
    expected: {
      base_revision: generated.base_revision,
      seed_set_hash: generated.seed_set_hash,
      seeded_tree_hash: generated.seeded_tree_hash,
      seeded_snapshot_hash: generated.seeded_snapshot_hash,
      final_tree_hash: '0'.repeat(40),
      final_snapshot_hash: generated.final_snapshot_hash,
      task_delta_hash: generated.task_delta_hash,
    },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'SEED_BASELINE_MISMATCH');
  assert.equal(readFileSync(join(repo.dir, 'src/value.txt'), 'utf8'), 'value=1\n');
});
