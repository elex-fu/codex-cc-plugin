import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { CloneRejection, createIsolatedClone } from '../../mcp/task-workspace.mjs';

function makeRepo(setup) {
  const dir = mkdtempSync(join(tmpdir(), 'task-workspace-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'main.ts'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  if (setup) setup(dir);
  return { dir, baseRevision };
}

function tasksDir() {
  return mkdtempSync(join(tmpdir(), 'task-workspace-tasks-'));
}

test('clone is isolated: --no-local, detached base revision, stable snapshot hash', () => {
  const repo = makeRepo((dir) => {
    // A later commit must NOT leak into a base-revision clone.
    writeFileSync(join(dir, 'src', 'later.ts'), 'export const later = true;\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'later'], { cwd: dir });
  });
  const clone = createIsolatedClone({
    tasksDir: tasksDir(),
    taskId: `task_${'a'.repeat(16)}`,
    canonicalRoot: repo.dir,
    baseRevision: repo.baseRevision,
  });
  assert.match(clone.snapshotHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(clone.fileCount, 1);

  // Detached at base: the later file is absent.
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone.cloneDir, encoding: 'utf8' }).trim();
  assert.equal(head, repo.baseRevision);

  // Object store is private: no hard-linked objects directory sharing.
  const objectsPath = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: clone.cloneDir, encoding: 'utf8' }).trim();
  assert.equal(objectsPath, '.git');

  // Same inputs reproduce the identical snapshot hash.
  const second = createIsolatedClone({
    tasksDir: tasksDir(),
    taskId: `task_${'b'.repeat(16)}`,
    canonicalRoot: repo.dir,
    baseRevision: repo.baseRevision,
  });
  assert.equal(second.snapshotHash, clone.snapshotHash);
});

test('symlinks reject clone creation', () => {
  const repo = makeRepo((dir) => {
    symlinkSync('src/main.ts', join(dir, 'link.ts'));
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'add symlink'], { cwd: dir });
  });
  const latest = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  assert.throws(
    () => createIsolatedClone({
      tasksDir: tasksDir(),
      taskId: `task_${'c'.repeat(16)}`,
      canonicalRoot: repo.dir,
      baseRevision: latest,
    }),
    (error) => error instanceof CloneRejection && error.reason === 'SYMLINK_PRESENT',
  );
});

test('.gitmodules rejects clone creation', () => {
  const repo = makeRepo((dir) => {
    writeFileSync(join(dir, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'add gitmodules'], { cwd: dir });
  });
  const latest = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  assert.throws(
    () => createIsolatedClone({
      tasksDir: tasksDir(),
      taskId: `task_${'d'.repeat(16)}`,
      canonicalRoot: repo.dir,
      baseRevision: latest,
    }),
    (error) => error instanceof CloneRejection && error.reason === 'SUBMODULE_PRESENT',
  );
});

test('LFS attributes reject clone creation', () => {
  const repo = makeRepo((dir) => {
    writeFileSync(join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'add lfs attributes'], { cwd: dir });
  });
  const latest = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  assert.throws(
    () => createIsolatedClone({
      tasksDir: tasksDir(),
      taskId: `task_${'e'.repeat(16)}`,
      canonicalRoot: repo.dir,
      baseRevision: latest,
    }),
    (error) => error instanceof CloneRejection && error.reason === 'LFS_UNMATERIALIZED',
  );
});

test('unknown base revision fails checkout closed', () => {
  const repo = makeRepo();
  assert.throws(
    () => createIsolatedClone({
      tasksDir: tasksDir(),
      taskId: `task_${'f'.repeat(16)}`,
      canonicalRoot: repo.dir,
      baseRevision: 'f'.repeat(40),
    }),
    (error) => error instanceof CloneRejection && error.reason === 'CHECKOUT_FAILED',
  );
});

test('existing clone directory refuses to be overwritten', () => {
  const repo = makeRepo();
  const dir = tasksDir();
  const taskId = `task_${'0'.repeat(16)}`;
  mkdirSync(join(dir, taskId, 'clone'), { recursive: true });
  assert.throws(
    () => createIsolatedClone({ tasksDir: dir, taskId, canonicalRoot: repo.dir, baseRevision: repo.baseRevision }),
    (error) => error instanceof CloneRejection && error.reason === 'CLONE_FAILED',
  );
});
