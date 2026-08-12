import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  TARGET_DIVERGED,
  assertTargetUnchanged,
  captureTargetBaseline,
  inspectTargetForIntegration,
  verifyCandidatePatch,
} from '../../mcp/candidate-verifier.mjs';

const VERSION_PATCH = [
  'diff --git a/src/version.txt b/src/version.txt',
  '--- a/src/version.txt',
  '+++ b/src/version.txt',
  '@@ -1 +1 @@',
  '-version=1',
  '+version=2',
  '',
].join('\n');

const OUT_OF_SCOPE_PATCH = [
  'diff --git a/docs/notes.txt b/docs/notes.txt',
  '--- a/docs/notes.txt',
  '+++ b/docs/notes.txt',
  '@@ -1 +1 @@',
  '-base',
  '+candidate',
  '',
].join('\n');

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'candidate-verifier-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'candidate@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'candidate-verifier'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'src/version.txt'), 'version=1\n');
  writeFileSync(join(dir, 'docs/notes.txt'), 'base\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, head };
}

test('clean target passes integration pre-flight and unchanged baseline check', () => {
  const repo = makeRepo();
  const baseline = captureTargetBaseline({ workspaceRoot: repo.dir, touchedPaths: ['src/version.txt'] });
  assert.equal(baseline.ok, true);
  if (!baseline.ok) return;
  const ready = inspectTargetForIntegration({
    workspaceRoot: repo.dir,
    expectedHead: repo.head,
    touchedPaths: ['src/version.txt'],
  });
  assert.equal(ready.ok, true);
  const unchanged = assertTargetUnchanged({ workspaceRoot: repo.dir, baseline: baseline.baseline });
  assert.equal(unchanged.ok, true);
});

test('dirty candidate path returns stable TARGET_DIVERGED without changing the target', () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'src/version.txt'), 'version=local\n');
  const result = inspectTargetForIntegration({
    workspaceRoot: repo.dir,
    expectedHead: repo.head,
    touchedPaths: ['src/version.txt'],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, TARGET_DIVERGED);
  assert.equal(result.reason, 'TOUCHED_FILES_CHANGED');
  assert.equal(readFileSync(join(repo.dir, 'src/version.txt'), 'utf8'), 'version=local\n');
});

test('HEAD drift returns stable TARGET_DIVERGED before any integration write', () => {
  const repo = makeRepo();
  writeFileSync(join(repo.dir, 'src/version.txt'), 'version=3\n');
  execFileSync('git', ['add', '.'], { cwd: repo.dir });
  execFileSync('git', ['commit', '-qm', 'unrelated drift'], { cwd: repo.dir });
  const result = inspectTargetForIntegration({
    workspaceRoot: repo.dir,
    expectedHead: repo.head,
    touchedPaths: ['src/version.txt'],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, TARGET_DIVERGED);
  assert.equal(result.reason, 'HEAD_CHANGED');
});

test('baseline detects touched-file drift after capture', () => {
  const repo = makeRepo();
  const baseline = captureTargetBaseline({ workspaceRoot: repo.dir, touchedPaths: ['src/version.txt'] });
  assert.equal(baseline.ok, true);
  if (!baseline.ok) return;
  writeFileSync(join(repo.dir, 'src/version.txt'), 'version=9\n');
  const result = assertTargetUnchanged({ workspaceRoot: repo.dir, baseline: baseline.baseline });
  assert.equal(result.ok, false);
  assert.equal(result.code, TARGET_DIVERGED);
  assert.equal(result.reason, 'TOUCHED_FILES_CHANGED');
});

test('candidate verification applies only in an independent clone and leaves source untouched', () => {
  const repo = makeRepo();
  const beforeHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  const beforeStatus = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo.dir, encoding: 'utf8' });
  const result = verifyCandidatePatch({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    patch: VERSION_PATCH,
    touchedPaths: ['src/version.txt'],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.equal(result.applied_cleanly, true);
  assert.equal(result.source_untouched, true);
  assert.deepEqual(result.changed_paths, ['src/version.txt']);
  assert.match(result.patch_hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim(), beforeHead);
  assert.equal(execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo.dir, encoding: 'utf8' }), beforeStatus);
  assert.equal(readFileSync(join(repo.dir, 'src/version.txt'), 'utf8'), 'version=1\n');
});

test('invalid candidate fails git apply --check and does not touch source', () => {
  const repo = makeRepo();
  const result = verifyCandidatePatch({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    patch: VERSION_PATCH.replace('version=1', 'version=missing'),
    touchedPaths: ['src/version.txt'],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANDIDATE_INVALID');
  assert.equal(readFileSync(join(repo.dir, 'src/version.txt'), 'utf8'), 'version=1\n');
});

test('candidate changed files outside its declared touched paths are rejected', () => {
  const repo = makeRepo();
  const result = verifyCandidatePatch({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    patch: OUT_OF_SCOPE_PATCH,
    touchedPaths: ['src/version.txt'],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANDIDATE_SCOPE_VIOLATION');
  assert.deepEqual(result.changed_paths, ['docs/notes.txt']);
  assert.equal(readFileSync(join(repo.dir, 'docs/notes.txt'), 'utf8'), 'base\n');
});

test('verification clone cannot be redirected into the target checkout', () => {
  const repo = makeRepo();
  const result = verifyCandidatePatch({
    workspaceRoot: repo.dir,
    baseRevision: repo.head,
    patch: VERSION_PATCH,
    touchedPaths: ['src/version.txt'],
    tempRoot: repo.dir,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANDIDATE_VERIFICATION_FAILED');
  assert.equal(readFileSync(join(repo.dir, 'src/version.txt'), 'utf8'), 'version=1\n');
});
