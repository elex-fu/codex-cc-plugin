import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCapsule, serializeCapsule, CAPSULE_SCHEMA_VERSION } from '../../mcp/capsule.mjs';

test('buildCapsule creates schema_version, id, blocks and hash', () => {
  const capsule = buildCapsule({
    task: 'Check for race conditions',
    context: {
      confirmed_facts: ['S0 is complete'],
      constraints: ['only high confidence'],
    },
    sources: [
      { id: 'supervisor', kind: 'file', path: 'mcp/process-supervisor.mjs', content: 'code', line_start: 1, line_end: 10 },
    ],
    profile: 'review',
  });

  assert.equal(capsule.capsule_schema_version, CAPSULE_SCHEMA_VERSION);
  assert.ok(capsule.capsule_id);
  assert.ok(capsule.turn_id);
  assert.equal(capsule.checkpoint, null);
  assert.equal(capsule.blocks[0].type, 'system');
  assert.equal(capsule.blocks[1].sub_type, 'user_goal');
  assert.equal(capsule.blocks.some((b) => b.type === 'source' && b.source_id === 'supervisor'), true);
  assert.match(capsule.capsule_hash, /^sha256:[a-f0-9]+$/);
  assert.match(capsule.blocks[0].block_hash, /^sha256:[a-f0-9]+$/);
});

test('capsule content hash is stable for identical inputs while identity is unique', () => {
  const inputs = {
    task: 't',
    sources: [{ id: 's', kind: 'inline', label: 'l', content: 'c', line_start: 1, line_end: 1 }],
  };
  const a = buildCapsule(inputs);
  const b = buildCapsule(inputs);
  assert.equal(a.capsule_hash, b.capsule_hash);
  assert.notEqual(a.capsule_identity, b.capsule_identity);
});

test('capsule content hash binds source identity/path/content but excludes random turn identity', () => {
  const base = {
    task: 't',
    turnId: 'turn-one',
    sources: [{ id: 's', kind: 'file', path: 'a.mjs', label: 'l', content: 'first', line_start: 1, line_end: 1 }],
  };
  const original = buildCapsule(base);
  const otherTurn = buildCapsule({ ...base, turnId: 'turn-two' });
  const otherContent = buildCapsule({ ...base, sources: [{ ...base.sources[0], content: 'second' }] });
  const otherSourceId = buildCapsule({ ...base, sources: [{ ...base.sources[0], id: 'other' }] });
  const otherPath = buildCapsule({ ...base, sources: [{ ...base.sources[0], path: 'b.mjs' }] });
  assert.equal(original.capsule_hash, otherTurn.capsule_hash);
  assert.notEqual(original.capsule_identity, otherTurn.capsule_identity);
  assert.notEqual(original.capsule_hash, otherContent.capsule_hash);
  assert.notEqual(original.capsule_hash, otherSourceId.capsule_hash);
  assert.notEqual(original.capsule_hash, otherPath.capsule_hash);
});

test('serializeCapsule is valid JSON and round-trips', () => {
  const capsule = buildCapsule({ task: 't', sources: [] });
  const text = serializeCapsule(capsule);
  const parsed = JSON.parse(text);
  assert.equal(parsed.capsule_id, capsule.capsule_id);
});

test('buildCapsule rejects missing task', () => {
  assert.throws(() => buildCapsule({ sources: [] }), /task is required/);
});

test('capsule content cannot inject JSON boundaries', () => {
  const capsule = buildCapsule({
    task: 'inject',
    sources: [{ id: 'x', kind: 'inline', label: 'x', content: '}"}, {"type": "hacked"', line_start: 1, line_end: 1 }],
  });
  const text = serializeCapsule(capsule);
  const parsed = JSON.parse(text);
  const sourceBlock = parsed.blocks.find((b) => b.type === 'source');
  assert.equal(sourceBlock.content, '}"}, {"type": "hacked"');
  assert.equal(parsed.blocks.filter((b) => b.type === 'hacked').length, 0);
});

test('source blocks disclose protection mode and no-truncation evidence', () => {
  const capsule = buildCapsule({
    task: 'inspect',
    sources: [{
      id: 'sealed',
      kind: 'file',
      path: 'a.txt',
      content: 'a',
      line_start: 1,
      line_end: 1,
      source_protection: 'best_effort_trusted-v1',
      truncated: false,
    }],
  });
  const block = capsule.blocks.find((candidate) => candidate.source_id === 'sealed');
  assert.equal(block.source_protection, 'best_effort_trusted-v1');
  assert.equal(block.truncated, false);
});
