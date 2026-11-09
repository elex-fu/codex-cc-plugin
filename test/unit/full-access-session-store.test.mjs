import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import {
  FullAccessSessionStoreError,
  fullAccessWorkspaceIdentity,
  listFullAccessSessions,
  loadFullAccessSession,
  normalizeFullAccessSessionId,
  recordFullAccessSession,
} from '../../mcp/full-access-session-store.mjs';

const FIRST_SESSION = '11111111-1111-4111-8111-111111111111';
const SECOND_SESSION = '22222222-2222-4222-8222-222222222222';

function stateRoot(t) {
  const root = mkdtempSync(resolve(tmpdir(), 'codex-cc-full-access-sessions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('session ids normalize to a canonical UUID and reject arbitrary values', () => {
  assert.equal(
    normalizeFullAccessSessionId('AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'),
    'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  );
  assert.equal(normalizeFullAccessSessionId('../session'), null);
  assert.equal(normalizeFullAccessSessionId('not-a-uuid'), null);
});

test('session records bind to a workspace hash and aggregate usage without storing content', (t) => {
  const root = stateRoot(t);
  const workspace = '/private/example/workspace';
  const workspaceIdentity = fullAccessWorkspaceIdentity(workspace);
  const first = recordFullAccessSession({
    stateRoot: root,
    sessionId: FIRST_SESSION,
    workspaceIdentity,
    model: 'sonnet',
    usage: { duration_ms: 10, cost_usd: 0.01, input_tokens: 12, output_tokens: 8, turns: 2 },
    now: '2026-09-05T01:00:00.000Z',
  });
  assert.equal(first.invocation_count, 1);
  assert.equal(first.created_at, '2026-09-05T01:00:00.000Z');

  const second = recordFullAccessSession({
    stateRoot: root,
    sessionId: FIRST_SESSION,
    workspaceIdentity,
    model: 'opus',
    usage: { duration_ms: 20, cost_usd: 0.02, input_tokens: 20, output_tokens: 10, turns: 3 },
    now: '2026-09-05T02:00:00.000Z',
  });
  assert.equal(second.invocation_count, 2);
  assert.equal(second.model, 'opus');
  assert.equal(second.created_at, first.created_at);
  assert.deepEqual(second.cumulative_usage, {
    cost_usd: 0.03,
    duration_ms: 30,
    input_tokens: 32,
    output_tokens: 18,
    turns: 5,
  });

  const loaded = loadFullAccessSession({ stateRoot: root, sessionId: FIRST_SESSION });
  assert.deepEqual(loaded, second);
  const raw = readFileSync(resolve(root, 'full-access-sessions', `${FIRST_SESSION}.json`), 'utf8');
  assert.equal(raw.includes(workspace), false);
  assert.equal(raw.includes('task text'), false);
  assert.equal(raw.includes('Claude response'), false);
});

test('session listing filters by workspace and returns recovery metadata only', (t) => {
  const root = stateRoot(t);
  const firstWorkspace = fullAccessWorkspaceIdentity('/workspace/first');
  const secondWorkspace = fullAccessWorkspaceIdentity('/workspace/second');
  recordFullAccessSession({
    stateRoot: root,
    sessionId: FIRST_SESSION,
    workspaceIdentity: firstWorkspace,
    model: 'sonnet',
    usage: {},
    now: '2026-09-05T01:00:00.000Z',
  });
  recordFullAccessSession({
    stateRoot: root,
    sessionId: SECOND_SESSION,
    workspaceIdentity: secondWorkspace,
    model: 'opus',
    usage: {},
    now: '2026-09-05T02:00:00.000Z',
  });

  const listed = listFullAccessSessions({
    stateRoot: root,
    workspaceIdentity: firstWorkspace,
  });
  assert.equal(listed.invalid_record_count, 0);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].session_id, FIRST_SESSION);
  assert.equal(Object.hasOwn(listed.sessions[0], 'workspace_identity_hash'), false);
  assert.equal(Object.hasOwn(listed.sessions[0], 'record_hash'), false);
});

test('session store rejects cross-workspace reuse and counts corrupt recovery records', (t) => {
  const root = stateRoot(t);
  const firstWorkspace = fullAccessWorkspaceIdentity('/workspace/first');
  const secondWorkspace = fullAccessWorkspaceIdentity('/workspace/second');
  recordFullAccessSession({
    stateRoot: root,
    sessionId: FIRST_SESSION,
    workspaceIdentity: firstWorkspace,
    model: 'sonnet',
    usage: {},
  });
  assert.throws(() => recordFullAccessSession({
    stateRoot: root,
    sessionId: FIRST_SESSION,
    workspaceIdentity: secondWorkspace,
    model: 'sonnet',
    usage: {},
  }), (error) => error instanceof FullAccessSessionStoreError
    && error.code === 'SESSION_SCOPE_MISMATCH');

  const path = resolve(root, 'full-access-sessions', `${FIRST_SESSION}.json`);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, `${JSON.stringify({ ...record, model: 'tampered' })}\n`, 'utf8');
  assert.throws(() => loadFullAccessSession({ stateRoot: root, sessionId: FIRST_SESSION }),
    (error) => error instanceof FullAccessSessionStoreError
      && error.code === 'SESSION_VERSION_MISMATCH');
  assert.deepEqual(listFullAccessSessions({ stateRoot: root, workspaceIdentity: firstWorkspace }), {
    sessions: [],
    invalid_record_count: 1,
  });
});
