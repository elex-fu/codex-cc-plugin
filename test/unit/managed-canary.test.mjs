import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CANARY_SCENARIOS,
  buildCanarySegmentMetrics,
  buildCanaryTaskSpec,
  getCanaryScenario,
  verifyCanaryFiles,
} from '../../scripts/lib/managed-canary.mjs';

test('managed canary exposes deterministic single-, multi-, and medium-file fixtures', () => {
  assert.deepEqual(Object.keys(CANARY_SCENARIOS), ['single-file', 'multi-file', 'medium-project']);
  const single = getCanaryScenario('single-file');
  const multi = getCanaryScenario('multi-file');
  const medium = getCanaryScenario('medium-project');
  assert.equal(single.files.length, 1);
  assert.equal(multi.files.length, 2);
  assert.equal(medium.files.length, 4);
  assert.equal(medium.maxTurns, 40);
  assert.equal(medium.maxActions, 120);
  assert.equal(medium.maxWallTimeMs, 1_800_000);
  assert.equal(medium.maxCostUsd, 4);
  assert.deepEqual(multi.files.map((file) => file.path), ['src/version.txt', 'src/release.txt']);
  assert.deepEqual(multi.files.map((file) => file.before), ['version=1\n', 'release=alpha\n']);
  assert.deepEqual(multi.files.map((file) => file.after), ['version=2\n', 'release=stable\n']);

  // A caller receives a copy; a test or script cannot mutate the shared
  // fixture and make a later canary non-repeatable.
  multi.files[0].before = 'mutated';
  assert.equal(getCanaryScenario('multi-file').files[0].before, 'version=1\n');
  assert.throws(() => getCanaryScenario('unknown'), /unknown canary scenario/);
});

test('multi-file canary TaskSpec has bounded scope and acceptance coverage', () => {
  const scenario = getCanaryScenario('multi-file');
  const spec = buildCanaryTaskSpec({
    scenario,
    workspaceRoot: '/tmp/canary-repo',
    baseRevision: 'a'.repeat(40),
    taskKey: 'canary-multi-fixed',
  });
  assert.equal(spec.profile, 'patch_only');
  assert.deepEqual(spec.allowed_paths, ['src/**']);
  assert.deepEqual(spec.read_paths, ['src/**']);
  assert.deepEqual(spec.acceptance_criteria, [
    { id: 'AC-1', text: 'src/version.txt contains version=2' },
    { id: 'AC-2', text: 'src/release.txt contains release=stable' },
  ]);
  assert.equal(spec.budgets.max_changed_files, 2);
  assert.equal(spec.budgets.max_turns, 16);
});

test('canary verification checks every target file and preserves source values', () => {
  const scenario = getCanaryScenario('multi-file');
  const expected = new Map(scenario.files.map((file) => [file.path, file.after]));
  const passed = verifyCanaryFiles(scenario, (path) => expected.get(path) ?? '');
  assert.equal(passed.passed, true);
  assert.deepEqual(passed.files.map((file) => file.passed), [true, true]);

  expected.set('src/release.txt', 'release=broken\n');
  const failed = verifyCanaryFiles(scenario, (path) => expected.get(path) ?? '');
  assert.equal(failed.passed, false);
  assert.equal(failed.files[1].path, 'src/release.txt');
  assert.equal(failed.files[1].passed, false);
});

test('segmented canary metrics expose bounded deltas and no task content', () => {
  const metrics = buildCanarySegmentMetrics({
    segment: 2,
    requestedTurns: 2,
    startedAt: '2026-08-03T00:00:00.000Z',
    finishedAt: '2026-08-03T00:00:01.250Z',
    runOutcome: 'turn_cap_reached',
    state: 'running',
    phase: 'reading',
    before: { budget_used: { turns: 2, actions: 1, cost_usd: 0.1, wall_time_ms: 1000 } },
    after: { budget_used: { turns: 4, actions: 3, cost_usd: 0.3, wall_time_ms: 2250 } },
  });
  assert.deepEqual(metrics, {
    segment: 2,
    requested_turns: 2,
    started_at: '2026-08-03T00:00:00.000Z',
    finished_at: '2026-08-03T00:00:01.250Z',
    duration_ms: 1250,
    run_outcome: 'turn_cap_reached',
    state: 'running',
    phase: 'reading',
    turns: 2,
    actions: 2,
    cost_usd: 0.19999999999999998,
    wall_time_ms: 1250,
    cumulative: { turns: 4, actions: 3, cost_usd: 0.3, wall_time_ms: 2250 },
  });
  assert.equal('objective' in metrics, false);
  assert.equal('patch' in metrics, false);
});

test('segmented canary metrics parse persisted ledger budget JSON', () => {
  const metrics = buildCanarySegmentMetrics({
    segment: 1,
    requestedTurns: 2,
    startedAt: '2026-08-03T00:00:00.000Z',
    finishedAt: '2026-08-03T00:00:00.500Z',
    runOutcome: 'turn_cap_reached',
    state: 'running',
    before: { budget_used: '{"turns":1,"actions":2,"cost_usd":0.1,"wall_time_ms":100}' },
    after: { budget_used: '{"turns":3,"actions":5,"cost_usd":0.4,"wall_time_ms":700}' },
  });
  assert.equal(metrics.turns, 2);
  assert.equal(metrics.actions, 3);
  assert.equal(metrics.cost_usd, 0.30000000000000004);
  assert.equal(metrics.wall_time_ms, 600);
  assert.deepEqual(metrics.cumulative, { turns: 3, actions: 5, cost_usd: 0.4, wall_time_ms: 700 });
});
