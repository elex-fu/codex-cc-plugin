import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  executeGatedAction,
  executeRead,
  executeSearch,
  globToRegExp,
  isPathAuthorized,
} from '../../mcp/action-gate.mjs';

const READ_PATHS = ['src/auth/**', 'test/auth/**', 'package.json'];
const TASK_ID = `task_${'t'.repeat(16)}`;

function makeClone() {
  const dir = mkdtempSync(join(tmpdir(), 'action-gate-clone-'));
  mkdirSync(join(dir, 'src/auth'), { recursive: true });
  mkdirSync(join(dir, 'src/admin'), { recursive: true });
  mkdirSync(join(dir, 'test/auth'), { recursive: true });
  writeFileSync(join(dir, 'src/auth/service.ts'), Array.from({ length: 20 }, (_, i) => `// line ${i + 1} login`).join('\n') + '\n');
  writeFileSync(join(dir, 'src/admin/panel.ts'), 'const secret = "admin-only";\n');
  writeFileSync(join(dir, 'test/auth/service.test.ts'), 'test("login resets counter", () => {});\n');
  writeFileSync(join(dir, 'package.json'), '{"name":"fixture"}\n');
  writeFileSync(join(dir, 'src/binary.dat'), Buffer.from([0x89, 0x00, 0x01, 0x02]));
  return dir;
}

function readAction(args, overrides = {}) {
  return {
    schema_version: 1,
    task_id: TASK_ID,
    action_id: `act_${'a'.repeat(8)}`,
    type: 'read',
    arguments: args,
    reason: 'locate the login flow',
    ...overrides,
  };
}

test('globToRegExp matches TaskSpec glob shapes', () => {
  assert.equal(globToRegExp('src/**').test('src/auth/service.ts'), true);
  assert.equal(globToRegExp('src/**').test('other/x.ts'), false);
  assert.equal(globToRegExp('package.json').test('package.json'), true);
  assert.equal(globToRegExp('src/*.ts').test('src/a.ts'), true);
  assert.equal(globToRegExp('src/*.ts').test('src/auth/a.ts'), false);
  assert.equal(isPathAuthorized('test/auth/x.test.ts', READ_PATHS), true);
  assert.equal(isPathAuthorized('src/admin/panel.ts', ['src/auth/**']), false);
});

test('read returns the requested window with totals', () => {
  const clone = makeClone();
  const result = executeRead(clone, READ_PATHS, { path: 'src/auth/service.ts', line_start: 3, line_end: 7 });
  assert.equal(result.line_start, 3);
  assert.equal(result.line_end, 7);
  assert.equal(result.total_lines, 21); // trailing newline
  assert.match(result.content, /line 3/);
  assert.doesNotMatch(result.content, /line 8/);
  assert.equal(result.truncated, false);
});

test('read authorizes against read_paths and rejects escapes', () => {
  const clone = makeClone();
  for (const path of ['src/admin/panel.ts', '/etc/passwd', 'src/../package.json', '..\\x']) {
    const outcome = executeGatedAction({ cloneDir: clone, readPaths: READ_PATHS, action: readAction({ path }) });
    assert.equal(outcome.ok, false, `expected rejection for ${path}`);
  }
  const denied = executeGatedAction({ cloneDir: clone, readPaths: READ_PATHS, action: readAction({ path: 'src/admin/panel.ts' }) });
  assert.equal(denied.ok === false && denied.rejection.code, 'PATH_NOT_AUTHORIZED');
});

test('read missing file and directory are structured rejections', () => {
  const clone = makeClone();
  const missing = executeGatedAction({ cloneDir: clone, readPaths: READ_PATHS, action: readAction({ path: 'src/auth/nope.ts' }) });
  assert.equal(missing.ok === false && missing.rejection.code, 'NOT_FOUND');
  const directory = executeGatedAction({ cloneDir: clone, readPaths: [...READ_PATHS, 'src/auth'], action: readAction({ path: 'src/auth' }) });
  assert.equal(directory.ok === false && directory.rejection.code, 'NOT_A_FILE');
});

test('search fixed string finds matches only inside authorized scope', () => {
  const clone = makeClone();
  const result = executeSearch(clone, READ_PATHS, { query: 'login' });
  assert.equal(result.is_regex, false);
  assert.equal(result.results.length > 0, true);
  for (const hit of result.results) {
    assert.equal(isPathAuthorized(hit.path, READ_PATHS), true);
  }
  // admin file is outside scope even though it exists in the clone
  const admin = executeSearch(clone, READ_PATHS, { query: 'admin-only' });
  assert.equal(admin.results.length, 0);
  // binary file is skipped
  const binary = executeSearch(clone, ['src/auth/**', 'src/binary.dat'], { query: '\x01' });
  assert.equal(binary.results.length, 0);
});

test('search regex mode and ReDoS guard', () => {
  const clone = makeClone();
  const regex = executeSearch(clone, READ_PATHS, { query: 'line 1[0-9]', is_regex: true });
  assert.equal(regex.results.length >= 1, true);

  const unsafe = executeGatedAction({
    cloneDir: clone,
    readPaths: READ_PATHS,
    action: {
      ...readAction({ path: 'x' }),
      type: 'search',
      action_id: `act_${'s'.repeat(8)}`,
      arguments: { query: '(a+)+$', is_regex: true },
    },
  });
  assert.equal(unsafe.ok === false && unsafe.rejection.code, 'REGEX_UNSAFE');

  // Quantified alternation backtracks exponentially too (the gate runs
  // synchronously on the bridge event loop — a hung regex stalls everything).
  const alternation = executeGatedAction({
    cloneDir: clone,
    readPaths: READ_PATHS,
    action: {
      ...readAction({ path: 'x' }),
      type: 'search',
      action_id: `act_${'r'.repeat(8)}`,
      arguments: { query: '(a|aa)+$', is_regex: true },
    },
  });
  assert.equal(alternation.ok === false && alternation.rejection.code, 'REGEX_UNSAFE');
});

test('search scope widening is rejected; scope narrowing is allowed', () => {
  const clone = makeClone();
  const narrowed = executeSearch(clone, READ_PATHS, { query: 'login', paths: ['src/auth/**'] });
  assert.equal(narrowed.results.every((r) => r.path.startsWith('src/auth/')), true);

  const widened = executeGatedAction({
    cloneDir: clone,
    readPaths: READ_PATHS,
    action: {
      ...readAction({ path: 'x' }),
      type: 'search',
      action_id: `act_${'w'.repeat(8)}`,
      arguments: { query: 'login', paths: ['src/**', '.git/**'] },
    },
  });
  assert.equal(widened.ok === false && widened.rejection.code, 'PATH_NOT_AUTHORIZED');
});

test('search per-file gate binds read_paths even when the subset pre-filter passes (empty literal prefix)', () => {
  const clone = makeClone();
  // read_paths whose literal prefix is empty: the subset pre-filter passes
  // ANY requested scope, so per-file authorization against read_paths is
  // the only thing standing between the model and a widened read surface.
  const rootOnly = executeSearch(clone, ['*.ts'], { query: 'secret', paths: ['src/**'] });
  assert.equal(rootOnly.results.length, 0, 'model-chosen scope must not widen beyond read_paths');
  // The authorized file itself is still reachable through the scope.
  writeFileSync(join(clone, 'root.ts'), 'const secret = "root-level";\n');
  const authorized = executeSearch(clone, ['*.ts'], { query: 'secret', paths: ['**'] });
  assert.deepEqual(authorized.results.map((r) => r.path), ['root.ts']);
});

test('search max_results truncates deterministically', () => {
  const clone = makeClone();
  const result = executeSearch(clone, READ_PATHS, { query: 'line', max_results: 5 });
  assert.equal(result.results.length, 5);
  assert.equal(result.truncated, true);
});

test('gate rejects write/command actions until their milestones', () => {
  const clone = makeClone();
  const patch = executeGatedAction({
    cloneDir: clone,
    readPaths: READ_PATHS,
    action: {
      ...readAction({ path: 'x' }),
      type: 'apply_patch',
      action_id: `act_${'p'.repeat(8)}`,
      arguments: { format: 'unified_diff', patch: '--- a\n+++ b\n' },
    },
  });
  assert.equal(patch.ok === false && patch.rejection.code, 'ACTION_TYPE_DISABLED');

  const malformed = executeGatedAction({ cloneDir: clone, readPaths: READ_PATHS, action: { type: 'read' } });
  assert.equal(malformed.ok === false && malformed.rejection.code, 'ACTION_INVALID');
});
