import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTION_TYPES,
  BUDGET_LIMITS,
  MAX_BATCH_ACTIONS,
  TASK_PROTOCOL_SCHEMA_HASH,
  validateAction,
  validateBatch,
  validateResultBundle,
  validateTaskSpec,
} from '../../mcp/schema/task-protocol.mjs';

const SHA = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const COMMIT = 'c'.repeat(40);
const TASK_ID = `task_${'t'.repeat(16)}`;

function validTaskSpec() {
  return {
    schema_version: 1,
    task_key: 'auth-rate-limit-core',
    spec_revision: 1,
    workspace_root: '/repo',
    base_revision: COMMIT,
    objective: 'Implement per-account login rate limiting.',
    profile: 'patch_only',
    allowed_paths: ['src/auth/**', 'test/auth/**'],
    read_paths: ['src/auth/**', 'test/auth/**', 'package.json'],
    acceptance_criteria: [
      { id: 'AC-1', text: 'Fifth failed attempt is rejected within the configured window.' },
      { id: 'AC-2', text: 'Successful login resets the failure counter.' },
    ],
    command_ids: [],
    budgets: {
      max_turns: 60,
      max_actions: 300,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1.5,
      max_changed_files: 8,
      max_patch_bytes: 262_144,
    },
    depends_on: [],
    seed_patches: [],
  };
}

function validAction(overrides = {}) {
  return {
    schema_version: 1,
    task_id: TASK_ID,
    action_id: `act_${'a'.repeat(8)}`,
    type: 'read',
    arguments: { path: 'src/auth/service.ts', line_start: 1, line_end: 240 },
    reason: 'Need to locate failed-login state transitions.',
    ...overrides,
  };
}

test('validateTaskSpec accepts the plan §4.2 example shape', () => {
  assert.equal(validateTaskSpec(validTaskSpec()).valid, true);
});

test('validateTaskSpec rejects missing required fields and unknown fields', () => {
  const missing = validTaskSpec();
  delete missing.budgets;
  assert.equal(validateTaskSpec(missing).valid, false);

  const extra = { ...validTaskSpec(), profile_override: 'write-everything' };
  const result = validateTaskSpec(extra);
  assert.equal(result.valid, false);
  assert.equal(result.errors.some((e) => e.keyword === 'additionalProperties'), true);
});

test('validateTaskSpec enforces budget ceilings', () => {
  const spec = validTaskSpec();
  spec.budgets.max_patch_bytes = BUDGET_LIMITS.max_patch_bytes.maximum + 1;
  assert.equal(validateTaskSpec(spec).valid, false);

  spec.budgets.max_patch_bytes = 262_144;
  spec.budgets.max_turns = 0;
  assert.equal(validateTaskSpec(spec).valid, false);
});

test('deep-development turn budget accepts 1000 and rejects 1001', () => {
  const accepted = validTaskSpec();
  accepted.budgets.max_turns = 1000;
  assert.equal(validateTaskSpec(accepted).valid, true);

  const rejected = validTaskSpec();
  rejected.budgets.max_turns = 1001;
  assert.equal(validateTaskSpec(rejected).valid, false);
});

test('validateTaskSpec rejects malformed hashes and revisions', () => {
  const spec = validTaskSpec();
  spec.base_revision = 'abc123';
  assert.equal(validateTaskSpec(spec).valid, false);

  const short = validTaskSpec();
  short.seed_patches = [{ artifact_hash: 'sha256:deadbeef', patch_path: 'p.patch' }];
  assert.equal(validateTaskSpec(short).valid, false);
});

test('validateTaskSpec rejects absolute and escaping paths', () => {
  for (const bad of ['/etc/passwd', 'src/../../secret', '..']) {
    const spec = validTaskSpec();
    spec.allowed_paths = [bad];
    assert.equal(validateTaskSpec(spec).valid, false, `expected ${bad} rejected`);
  }
});

test('validateTaskSpec enforces profile gating for commands and seeds', () => {
  const withCommands = validTaskSpec();
  withCommands.command_ids = ['auth-unit'];
  assert.equal(validateTaskSpec(withCommands).valid, false);

  const seeded = validTaskSpec();
  seeded.profile = 'plan_only';
  seeded.seed_patches = [{ artifact_hash: SHA, patch_path: 'artifacts/candidate.patch' }];
  assert.equal(validateTaskSpec(seeded).valid, false);

  const ok = validTaskSpec();
  ok.profile = 'patch_test';
  ok.command_ids = ['auth-unit'];
  ok.seed_patches = [{ artifact_hash: SHA, patch_path: 'artifacts/candidate.patch' }];
  assert.equal(validateTaskSpec(ok).valid, true);
});

test('validateTaskSpec enforces exactly one seed source', () => {
  const neither = validTaskSpec();
  neither.seed_patches = [{ artifact_hash: SHA }];
  const neitherResult = validateTaskSpec(neither);
  assert.equal(neitherResult.valid, false);
  assert.equal(neitherResult.errors.some((error) => error.keyword === 'seed_source'), true);

  const both = validTaskSpec();
  both.seed_patches = [{ artifact_hash: SHA, patch_path: 'seed.patch', content: 'inline patch' }];
  const bothResult = validateTaskSpec(both);
  assert.equal(bothResult.valid, false);
  assert.equal(bothResult.errors.some((error) => error.keyword === 'seed_source'), true);

  const inline = validTaskSpec();
  inline.seed_patches = [{ artifact_hash: SHA, content: 'inline patch' }];
  assert.equal(validateTaskSpec(inline).valid, true);
});

test('validateTaskSpec applies seed content limits in UTF-8 bytes', () => {
  const maxBytes = BUDGET_LIMITS.max_patch_bytes.maximum;
  const within = '😀'.repeat(Math.floor(maxBytes / 4));
  assert.equal(Buffer.byteLength(within, 'utf8'), maxBytes);
  const accepted = validTaskSpec();
  accepted.seed_patches = [{ artifact_hash: SHA, content: within }];
  assert.equal(validateTaskSpec(accepted).valid, true);

  const over = `${within}😀`;
  assert.equal(Buffer.byteLength(over, 'utf8') > maxBytes, true);
  const rejected = validTaskSpec();
  rejected.seed_patches = [{ artifact_hash: SHA, content: over }];
  const result = validateTaskSpec(rejected);
  assert.equal(result.valid, false);
  assert.equal(result.errors.some((error) => error.keyword === 'maxBytes'), true);
});

test('validateTaskSpec rejects duplicate dependencies, self-dependency and duplicate AC ids', () => {
  const dup = validTaskSpec();
  dup.depends_on = ['contract', 'contract'];
  assert.equal(validateTaskSpec(dup).valid, false);

  const selfDep = validTaskSpec();
  selfDep.depends_on = ['auth-rate-limit-core'];
  assert.equal(validateTaskSpec(selfDep).valid, false);

  const dupAc = validTaskSpec();
  dupAc.acceptance_criteria.push({ id: 'AC-1', text: 'duplicate' });
  assert.equal(validateTaskSpec(dupAc).valid, false);
});

test('validateAction dispatches per-type argument schemas', () => {
  assert.equal(validateAction(validAction()).valid, true);
  assert.equal(ACTION_TYPES.includes('read'), true);

  const badRead = validAction({ arguments: { path: 'src/auth/service.ts', line_start: 100, line_end: 10 } });
  const badReadResult = validateAction(badRead);
  assert.equal(badReadResult.valid, false);
  assert.equal(badReadResult.errors[0].instance_path, '$.arguments.line_end');

  const unknownArg = validAction({ arguments: { path: 'a.ts', shell: 'rm -rf /' } });
  assert.equal(validateAction(unknownArg).valid, false);
});

test('validateAction rejects unknown action types fail-closed', () => {
  const action = validAction({ type: 'delete_workspace', arguments: {} });
  // Envelope enum rejects the type before dispatch; either layer failing is fine.
  assert.equal(validateAction(action).valid, false);
});

test('validateAction finish requires evidence-bound coverage claims', () => {
  const finish = validAction({
    type: 'finish',
    action_id: `act_${'f'.repeat(8)}`,
    arguments: {
      summary: 'Implemented rate limiting.',
      acceptance_coverage: [
        { criterion_id: 'AC-1', evidence_hash: SHA },
        { criterion_id: 'AC-2' },
      ],
      known_risks: [],
    },
  });
  const result = validateAction(finish);
  assert.equal(result.valid, false);
  assert.equal(result.errors.some((e) => e.instance_path.includes('acceptance_coverage[1]')), true);

  finish.arguments.acceptance_coverage[1].artifact_hash = SHA_B;
  assert.equal(validateAction(finish).valid, true);
});

test('validateAction apply_patch bounds patch size and format', () => {
  const patch = validAction({
    type: 'apply_patch',
    action_id: `act_${'p'.repeat(8)}`,
    arguments: { format: 'unified_diff', patch: '--- a\n+++ b\n' },
  });
  assert.equal(validateAction(patch).valid, true);

  const badFormat = validAction({
    type: 'apply_patch',
    action_id: `act_${'p'.repeat(8)}`,
    arguments: { format: 'git_binary', patch: 'x' },
  });
  assert.equal(validateAction(badFormat).valid, false);
});

test('validateBatch enforces batch caps, task_id match and action id uniqueness', () => {
  const batch = {
    schema_version: 1,
    task_id: TASK_ID,
    batch_id: `bat_${'b'.repeat(8)}`,
    expected_checkpoint: SHA,
    actions: [validAction()],
  };
  assert.equal(validateBatch(batch).valid, true);

  const wrongTask = { ...batch, actions: [validAction({ task_id: `task_${'x'.repeat(16)}` })] };
  assert.equal(validateBatch(wrongTask).valid, false);

  const dupIds = { ...batch, actions: [validAction(), validAction()] };
  assert.equal(validateBatch(dupIds).valid, false);

  const oversized = {
    ...batch,
    actions: Array.from({ length: MAX_BATCH_ACTIONS + 1 }, (_, i) =>
      validAction({ action_id: `act_${String(i).padStart(8, '0')}` })),
  };
  assert.equal(validateBatch(oversized).valid, false);
});

test('validateBatch surfaces nested argument errors with batch-relative paths', () => {
  const batch = {
    schema_version: 1,
    task_id: TASK_ID,
    batch_id: `bat_${'b'.repeat(8)}`,
    expected_checkpoint: SHA,
    actions: [validAction({ arguments: { path: '/abs/escape' } })],
  };
  const result = validateBatch(batch);
  assert.equal(result.valid, false);
  assert.equal(result.errors.some((e) => e.instance_path.startsWith('$.actions[0].arguments')), true);
});

test('validateResultBundle accepts a complete candidate bundle', () => {
  const bundle = {
    schema_version: 1,
    artifact_type: 'candidate_patch_v1',
    task_id: TASK_ID,
    task_key: 'auth-rate-limit-core',
    task_spec_hash: SHA,
    spec_revision: 1,
    base_revision: COMMIT,
    checkpoint_hash: SHA,
    patch_hash: SHA_B,
    changed_files: ['src/auth/service.ts', 'test/auth/service.test.ts'],
    patch_path: 'artifacts/candidate.patch',
    acceptance_coverage: [{ criterion_id: 'AC-1', status: 'satisfied', evidence_hash: SHA }],
    test_records: [{
      command_id: 'auth-unit',
      checkpoint_hash: SHA,
      command_definition_hash: SHA,
      environment_hash: SHA,
      exit_code: 0,
      duration_ms: 8421,
      stdout_hash: SHA,
      stderr_hash: SHA,
      truncated: false,
      residual_processes: 0,
    }],
    known_risks: ['Counter reset path not covered for OAuth logins.'],
    usage: { turns: 12, actions: 87, wall_time_ms: 540_000, cost_usd: 0.83 },
    journal_hash: SHA,
  };
  assert.equal(validateResultBundle(bundle).valid, true);

  const extra = { ...bundle, internal_debug: 'nope' };
  assert.equal(validateResultBundle(extra).valid, false);
});

test('schema identity hash is stable and sha256-shaped', () => {
  assert.match(TASK_PROTOCOL_SCHEMA_HASH, /^sha256:[0-9a-f]{64}$/);
});
