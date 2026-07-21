import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync, symlinkSync, linkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import {
  resolveSource,
  resolveSources,
  SOURCE_POLICY_V2,
  isSensitivePath,
  SourceValidationError,
} from '../../mcp/sources.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tmpRoot = resolve(here, '..', '..', '.tmp', 'sources');

function tmpDir(name) {
  const dir = resolve(tmpRoot, name);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('resolveSource reads a file source and returns lines', async () => {
  const dir = tmpDir('file-ok');
  writeFileSync(resolve(dir, 'a.mjs'), 'line1\nline2\nline3\n', 'utf8');

  const source = await resolveSource(
    { id: 'a', kind: 'file', path: 'a.mjs', line_start: 1, line_end: 2 },
    { workspaceRoot: dir },
  );

  assert.equal(source.id, 'a');
  assert.equal(source.kind, 'file');
  assert.equal(source.content, 'line1\nline2');
  assert.equal(source.line_start, 1);
  assert.equal(source.line_end, 2);
  assert.equal(source.total_lines, 4); // trailing newline creates empty last line
});

test('file line ranges reject zero, negative, reversed and beyond EOF without clamping', async () => {
  const dir = tmpDir('strict-ranges');
  writeFileSync(resolve(dir, 'a.txt'), 'one\ntwo\nthree', 'utf8');
  for (const range of [
    { line_start: 0, line_end: 1 },
    { line_start: -1, line_end: 1 },
    { line_start: 3, line_end: 2 },
    { line_start: 1, line_end: 4 },
    { line_start: 4, line_end: 4 },
  ]) {
    await assert.rejects(
      resolveSource({ id: 'a', kind: 'file', path: 'a.txt', ...range }, { workspaceRoot: dir }),
      (err) => err instanceof SourceValidationError && err.code === 'INVALID_INPUT',
    );
  }
});

test('resolveSource rejects absolute path', async () => {
  const dir = tmpDir('abs-path');
  await assert.rejects(
    resolveSource({ id: 'a', kind: 'file', path: '/etc/passwd' }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'PATH_ESCAPE_DETECTED',
  );
});

test('resolveSource rejects path escape', async () => {
  const dir = tmpDir('escape');
  await assert.rejects(
    resolveSource({ id: 'a', kind: 'file', path: '../outside' }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'PATH_ESCAPE_DETECTED',
  );
});

test('resolveSource rejects ambiguous raw path segments before filesystem resolution', async () => {
  const dir = tmpDir('raw-path-grammar');
  mkdirSync(resolve(dir, 'a'));
  writeFileSync(resolve(dir, 'a', 'b.txt'), 'content', 'utf8');
  for (const path of ['a//b.txt', 'a/./b.txt', './a/b.txt', 'a\\b.txt', 'a\0b.txt']) {
    await assert.rejects(
      resolveSource({ id: 'a', kind: 'file', path }, { workspaceRoot: dir }),
      (err) => err instanceof SourceValidationError
        && (err.code === 'INVALID_INPUT' || err.code === 'PATH_ESCAPE_DETECTED'),
      path,
    );
  }
});

test('resolveSource rejects final and intermediate symbolic links without reading targets', async () => {
  const dir = tmpDir('symlinks');
  writeFileSync(resolve(dir, 'target.txt'), 'must not be selected', 'utf8');
  symlinkSync('target.txt', resolve(dir, 'final.txt'));
  mkdirSync(resolve(dir, 'real-dir'));
  writeFileSync(resolve(dir, 'real-dir', 'nested.txt'), 'must not be selected', 'utf8');
  symlinkSync('real-dir', resolve(dir, 'linked-dir'));

  for (const path of ['final.txt', 'linked-dir/nested.txt']) {
    await assert.rejects(
      resolveSource({ id: path, kind: 'file', path }, { workspaceRoot: dir }),
      (err) => err instanceof SourceValidationError && err.code === 'SOURCE_DENIED',
      path,
    );
  }
});

test('resolveSource rejects symlink loops, directories and FIFOs without blocking', async (t) => {
  const dir = tmpDir('special-files');
  symlinkSync('loop-b', resolve(dir, 'loop-a'));
  symlinkSync('loop-a', resolve(dir, 'loop-b'));
  mkdirSync(resolve(dir, 'directory'));
  if (process.platform !== 'win32') execFileSync('mkfifo', [resolve(dir, 'pipe')]);

  await assert.rejects(
    resolveSource({ id: 'loop', kind: 'file', path: 'loop-a' }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_DENIED',
  );
  for (const path of ['directory', ...(process.platform === 'win32' ? [] : ['pipe'])]) {
    await assert.rejects(
      resolveSource({ id: path, kind: 'file', path }, { workspaceRoot: dir }),
      (err) => err instanceof SourceValidationError && err.code === 'UNSUPPORTED_SOURCE_ENCODING',
      path,
    );
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
});

test('resolveSource rejects hard-linked regular files', async () => {
  const dir = tmpDir('hard-links');
  writeFileSync(resolve(dir, 'original.txt'), 'shared inode', 'utf8');
  linkSync(resolve(dir, 'original.txt'), resolve(dir, 'alias.txt'));
  await assert.rejects(
    resolveSource({ id: 'alias', kind: 'file', path: 'alias.txt' }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_DENIED',
  );
});

test('resolveSource rejects denied sensitive path', async () => {
  const dir = tmpDir('deny');
  mkdirSync(resolve(dir, '.env'));
  writeFileSync(resolve(dir, '.env', 'secret'), 'x', 'utf8');

  await assert.rejects(
    resolveSource({ id: 'a', kind: 'file', path: '.env/secret' }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_DENIED',
  );
});

test('resolveSource rejects binary content', async () => {
  const dir = tmpDir('binary');
  writeFileSync(resolve(dir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

  await assert.rejects(
    resolveSource({ id: 'a', kind: 'file', path: 'bin.dat' }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'UNSUPPORTED_SOURCE_ENCODING',
  );
});

test('resolveSource detects oversized source', async () => {
  const dir = tmpDir('oversized');
  writeFileSync(resolve(dir, 'big.txt'), 'x'.repeat(100), 'utf8');

  await assert.rejects(
    resolveSource({ id: 'a', kind: 'file', path: 'big.txt' }, { workspaceRoot: dir, maxSourceBytes: 50 }),
    (err) => err instanceof SourceValidationError && err.code === 'CONTEXT_TOO_LARGE',
  );
});

test('resolveSource handles inline source', async () => {
  const dir = tmpDir('inline');
  const source = await resolveSource(
    { id: 'diff', kind: 'inline', label: 'git diff', content: '- old\n+ new' },
    { workspaceRoot: dir },
  );

  assert.equal(source.kind, 'inline');
  assert.equal(source.content, '- old\n+ new');
  assert.equal(source.bytes, 11);
});

test('inline source rejects file-only path and range fields', async () => {
  const dir = tmpDir('inline-shape');
  await assert.rejects(
    resolveSource({ id: 'inline', kind: 'inline', content: 'x', path: 'a.txt' }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    resolveSource({ id: 'inline', kind: 'inline', content: 'x', line_start: 1 }, { workspaceRoot: dir }),
    (err) => err instanceof SourceValidationError && err.code === 'INVALID_INPUT',
  );
});

test('resolveSources preserves order and reports aggregate budget evidence', async () => {
  const dir = tmpDir('aggregate-ok');
  const result = await resolveSources([
    { id: 'first', kind: 'inline', content: 'a\nb' },
    { id: 'second', kind: 'inline', content: 'ccc' },
  ], {
    workspaceRoot: dir,
    policy: SOURCE_POLICY_V2,
  });
  assert.deepEqual(result.sources.map((source) => source.id), ['first', 'second']);
  assert.equal(result.budget.source_count, 2);
  assert.equal(result.budget.total_selected_bytes, 6);
  assert.equal(result.budget.total_selected_lines, 3);
  assert.equal(result.source_protection, 'best_effort_trusted-v1');
});

test('resolveSources rejects duplicate IDs and duplicate file identity', async () => {
  const dir = tmpDir('aggregate-duplicates');
  writeFileSync(resolve(dir, 'a.txt'), 'same file', 'utf8');
  await assert.rejects(
    resolveSources([
      { id: 'same', kind: 'inline', content: 'a' },
      { id: 'same', kind: 'inline', content: 'b' },
    ], { workspaceRoot: dir, policy: SOURCE_POLICY_V2 }),
    (err) => err instanceof SourceValidationError && err.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    resolveSources([
      { id: 'one', kind: 'file', path: 'a.txt' },
      { id: 'two', kind: 'file', path: 'a.txt' },
    ], { workspaceRoot: dir, policy: SOURCE_POLICY_V2 }),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_DENIED',
  );
});

test('resolveSources enforces total selected byte and line budgets', async () => {
  const dir = tmpDir('aggregate-limits');
  const tinyPolicy = {
    ...SOURCE_POLICY_V2,
    limits: {
      ...SOURCE_POLICY_V2.limits,
      max_total_selected_bytes: 5,
      max_total_selected_lines: 2,
    },
  };
  await assert.rejects(
    resolveSources([
      { id: 'a', kind: 'inline', content: 'abc' },
      { id: 'b', kind: 'inline', content: 'def' },
    ], { workspaceRoot: dir, policy: tinyPolicy }),
    (err) => err instanceof SourceValidationError
      && err.code === 'CONTEXT_TOO_LARGE'
      && /total_source_bytes/.test(err.message),
  );
  await assert.rejects(
    resolveSources([
      { id: 'a', kind: 'inline', content: 'a\nb' },
      { id: 'b', kind: 'inline', content: 'c' },
    ], { workspaceRoot: dir, policy: tinyPolicy }),
    (err) => err instanceof SourceValidationError
      && err.code === 'CONTEXT_TOO_LARGE'
      && /total_source_lines/.test(err.message),
  );
});

test('isSensitivePath matches prefixes and segments', () => {
  assert.equal(isSensitivePath('.env'), true);
  assert.equal(isSensitivePath('.env.local'), true);
  assert.equal(isSensitivePath('src/.env'), true);
  assert.equal(isSensitivePath('.git/objects/deadbeef'), true);
  assert.equal(isSensitivePath('src/main.mjs'), false);
});
