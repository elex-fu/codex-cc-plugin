import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseUnifiedDiff, applyPatchTransaction, PatchRejection } from '../../mcp/patch-transaction.mjs';

function makeClone() {
  const dir = mkdtempSync(join(tmpdir(), 'patch-tx-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'one\ntwo\nthree\nfour\n');
  writeFileSync(join(dir, 'src/b.json'), '{\n  "ok": true\n}\n');
  return dir;
}

const allowAll = () => true;

test('parses a standard modify patch', () => {
  const files = parseUnifiedDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    'index 111..222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,4 +1,4 @@',
    ' one',
    '-two',
    '+TWO',
    ' three',
    ' four',
    '',
  ].join('\n'));
  assert.equal(files.length, 1);
  assert.equal(files[0].oldPath, 'src/a.ts');
  assert.equal(files[0].newPath, 'src/a.ts');
  assert.equal(files[0].hunks.length, 1);
  assert.deepEqual(files[0].hunks[0].lines.map((l) => l.type), [' ', '-', '+', ' ', ' ']);
});

test('parses new-file and deleted-file entries', () => {
  const files = parseUnifiedDiff([
    'diff --git a/src/new.ts b/src/new.ts',
    'new file mode 100644',
    'index 000..111 100644',
    '--- /dev/null',
    '+++ b/src/new.ts',
    '@@ -0,0 +1,2 @@',
    '+alpha',
    '+beta',
    'diff --git a/src/old.ts b/src/old.ts',
    'deleted file mode 100644',
    'index 111..000 100644',
    '--- a/src/old.ts',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-gone',
    '',
  ].join('\n'));
  assert.equal(files.length, 2);
  assert.equal(files[0].oldPath, null);
  assert.equal(files[0].newPath, 'src/new.ts');
  assert.equal(files[1].newPath, null);
  assert.equal(files[1].oldPath, 'src/old.ts');
});

test('rejects absolute paths, escapes and duplicate targets', () => {
  assert.throws(() => parseUnifiedDiff('diff --git a//etc/passwd b//etc/passwd\n--- //etc/passwd\n+++ b//etc/passwd\n@@ -1,1 +1,1 @@\n-x\n+y\n'), (e) => e instanceof PatchRejection && e.code === 'PATCH_PATH_DENIED');
  assert.throws(() => parseUnifiedDiff('diff --git a/../x b/../x\n--- a/../x\n+++ b/../x\n@@ -1,1 +1,1 @@\n-x\n+y\n'), (e) => e instanceof PatchRejection && e.code === 'PATCH_PATH_DENIED');
  const dup = [
    'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,1 +1,1 @@', '-one', '+1',
    'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -2,1 +2,1 @@', '-two', '+2', '',
  ].join('\n');
  assert.throws(() => parseUnifiedDiff(dup), (e) => e instanceof PatchRejection && e.code === 'PATCH_PATH_DENIED');
});

test('rejects binary, mode and submodule markers', () => {
  const binary = 'diff --git a/x.bin b/x.bin\nBinary files a/x.bin and b/x.bin differ\n';
  assert.throws(() => parseUnifiedDiff(binary), (e) => e instanceof PatchRejection && e.code === 'PATCH_UNSUPPORTED');
  const mode = 'diff --git a/x.sh b/x.sh\nold mode 100644\nnew mode 100755\n';
  assert.throws(() => parseUnifiedDiff(mode), (e) => e instanceof PatchRejection && e.code === 'PATCH_UNSUPPORTED');
  const submodule = 'diff --git a/vendor b/vendor\n--- a/vendor\n+++ b/vendor\n@@ -1,1 +1,1 @@\n-Subproject commit aaa\n+Subproject commit bbb\n';
  assert.throws(() => parseUnifiedDiff(submodule), (e) => e instanceof PatchRejection && e.code === 'PATCH_UNSUPPORTED');
});

test('applies a modify patch zero-fuzz and rejects context drift', () => {
  const clone = makeClone();
  const good = parseUnifiedDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,4 +1,4 @@',
    ' one',
    '-two',
    '+TWO',
    ' three',
    ' four',
    '',
  ].join('\n'));
  const applied = applyPatchTransaction({ cloneDir: clone, files: good, authorizePath: allowAll });
  assert.deepEqual(applied.changedFiles, ['src/a.ts']);
  assert.equal(readFileSync(join(clone, 'src/a.ts'), 'utf8'), 'one\nTWO\nthree\nfour\n');

  // Same hunk body but wrong starting line: zero-fuzz must reject.
  const drifted = parseUnifiedDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -2,3 +2,3 @@',
    ' two',
    '-three',
    '+THREE',
    ' four',
    '',
  ].join('\n'));
  assert.throws(() => applyPatchTransaction({ cloneDir: clone, files: drifted, authorizePath: allowAll }), (e) => {
    assert.ok(e instanceof PatchRejection && e.code === 'PATCH_CONTEXT_MISMATCH');
    // The feedback names the first diverging line (expected vs actual) so
    // a stateless executor model can self-correct instead of re-reading.
    assert.match(e.message, /line 2: expected "two" vs actual "TWO"/);
    return true;
  });
  assert.equal(readFileSync(join(clone, 'src/a.ts'), 'utf8'), 'one\nTWO\nthree\nfour\n'); // untouched
});

test('multi-file patch is atomic: a late mismatch rolls back every earlier file', () => {
  const clone = makeClone();
  const files = parseUnifiedDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,1 @@',
    '-one',
    '+ONE',
    'diff --git a/src/b.json b/src/b.json',
    '--- a/src/b.json',
    '+++ b/src/b.json',
    '@@ -1,3 +1,3 @@',
    ' {',
    '-  "ok": true',
    '+  "ok": false',
    ' }',
    '',
  ].join('\n'));
  // Valid patch applies both files.
  applyPatchTransaction({ cloneDir: clone, files, authorizePath: allowAll });
  assert.equal(readFileSync(join(clone, 'src/a.ts'), 'utf8'), 'ONE\ntwo\nthree\nfour\n');

  // Now a patch whose second file mismatches must leave the first untouched.
  const partial = parseUnifiedDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,1 @@',
    '-ONE',
    '+CHANGED',
    'diff --git a/src/b.json b/src/b.json',
    '--- a/src/b.json',
    '+++ b/src/b.json',
    '@@ -1,1 +1,1 @@',
    '-not-the-real-content',
    '+x',
    '',
  ].join('\n'));
  assert.throws(() => applyPatchTransaction({ cloneDir: clone, files: partial, authorizePath: allowAll }), (e) => e instanceof PatchRejection && e.code === 'PATCH_CONTEXT_MISMATCH');
  assert.equal(readFileSync(join(clone, 'src/a.ts'), 'utf8'), 'ONE\ntwo\nthree\nfour\n');
});

test('a mid-write failure also removes files this transaction created (plan §7 step 8)', () => {
  const clone = makeClone();
  // 'src/blocker' is a FILE, so the second new-file write fails in phase 3
  // (mkdir of the parent) — AFTER the first new file was already created.
  writeFileSync(join(clone, 'src/blocker'), 'not a directory\n');
  const files = parseUnifiedDiff([
    'diff --git a/src/newfile.ts b/src/newfile.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/newfile.ts',
    '@@ -0,0 +1,1 @@',
    '+created first',
    'diff --git a/src/blocker/y.ts b/src/blocker/y.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/blocker/y.ts',
    '@@ -0,0 +1,1 @@',
    '+fails here',
    '',
  ].join('\n'));
  assert.throws(
    () => applyPatchTransaction({ cloneDir: clone, files, authorizePath: allowAll }),
    (e) => e instanceof PatchRejection && e.code === 'PATCH_CONTEXT_MISMATCH',
  );
  // A rejected patch leaves no tree change: the created file must be gone,
  // not silently folded into the NEXT candidate patch by git add -A.
  assert.equal(existsSync(join(clone, 'src/newfile.ts')), false, 'created-file residue survived the rollback');
});

test('new-file create/delete/rename paths and post-image JSON check', () => {
  const clone = makeClone();
  const create = parseUnifiedDiff([
    'diff --git a/src/c.ts b/src/c.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/c.ts',
    '@@ -0,0 +1,1 @@',
    '+new content',
    '',
  ].join('\n'));
  applyPatchTransaction({ cloneDir: clone, files: create, authorizePath: allowAll });
  assert.equal(readFileSync(join(clone, 'src/c.ts'), 'utf8'), 'new content\n');
  // Re-creating an existing file fails closed.
  assert.throws(() => applyPatchTransaction({ cloneDir: clone, files: create, authorizePath: allowAll }), (e) => e instanceof PatchRejection && e.code === 'PATCH_NEW_FILE_EXISTS');

  const del = parseUnifiedDiff([
    'diff --git a/src/c.ts b/src/c.ts',
    'deleted file mode 100644',
    '--- a/src/c.ts',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-new content',
    '',
  ].join('\n'));
  applyPatchTransaction({ cloneDir: clone, files: del, authorizePath: allowAll });
  assert.equal(existsSync(join(clone, 'src/c.ts')), false);

  const badJson = parseUnifiedDiff([
    'diff --git a/src/b.json b/src/b.json',
    '--- a/src/b.json',
    '+++ b/src/b.json',
    '@@ -1,3 +1,1 @@',
    ' {',
    '-  "ok": true',
    '-}',
    '',
  ].join('\n'));
  assert.throws(() => applyPatchTransaction({ cloneDir: clone, files: badJson, authorizePath: allowAll }), (e) => e instanceof PatchRejection && e.code === 'PATCH_SYNTAX_ERROR');
});

test('allowed_paths enforcement and test-file control point detection', () => {
  const clone = makeClone();
  const files = parseUnifiedDiff([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,1 @@',
    '-one',
    '+ONE',
    '',
  ].join('\n'));
  assert.throws(
    () => applyPatchTransaction({ cloneDir: clone, files, authorizePath: (p) => p.startsWith('other/') }),
    (e) => e instanceof PatchRejection && e.code === 'PATCH_PATH_DENIED',
  );
  const isTest = (p) => p.includes('.test.');
  const applied = applyPatchTransaction({ cloneDir: clone, files, authorizePath: allowAll, isTestFile: isTest });
  assert.deepEqual(applied.testFilesTouched, []);
});
