/**
 * Deterministic fixtures shared by the managed-task canaries.
 *
 * The real canary intentionally keeps the Claude invocation and the task
 * state machine in `scripts/canary-managed-task.mjs`; this module only owns
 * scenario data and pure projections so the multi-file journey can be
 * validated without requiring a Claude login in the test process.  The
 * medium-project fixture deliberately stays text-only and deterministic: it
 * is large enough to exercise a long, segmented run while remaining cheap to
 * replay in an offline integration test.
 */

/**
 * @typedef {{path:string, before:string, after:string, criterionId:string, criterionText:string}} CanaryFile
 * @typedef {{name:string, objective:string, files:CanaryFile[], maxTurns:number, maxActions:number, maxWallTimeMs:number, maxCostUsd:number, maxChangedFiles:number}} CanaryScenario
 */

/** @type {Readonly<Record<string, CanaryScenario>>} */
export const CANARY_SCENARIOS = Object.freeze({
  'single-file': Object.freeze({
    name: 'single-file',
    objective: 'In src/version.txt, change the version number from 1 to 2. Keep the file format exactly "version=<n>" with a trailing newline.',
    files: Object.freeze([Object.freeze({
      path: 'src/version.txt',
      before: 'version=1\n',
      after: 'version=2\n',
      criterionId: 'AC-1',
      criterionText: 'src/version.txt contains version=2',
    })]),
    maxTurns: 8,
    maxActions: 20,
    maxWallTimeMs: 600_000,
    maxCostUsd: 2,
    maxChangedFiles: 1,
  }),
  'multi-file': Object.freeze({
    name: 'multi-file',
    objective: 'Update both canary release markers: change src/version.txt from version=1 to version=2 and src/release.txt from release=alpha to release=stable. Preserve each file format and trailing newline.',
    files: Object.freeze([
      Object.freeze({
        path: 'src/version.txt',
        before: 'version=1\n',
        after: 'version=2\n',
        criterionId: 'AC-1',
        criterionText: 'src/version.txt contains version=2',
      }),
      Object.freeze({
        path: 'src/release.txt',
        before: 'release=alpha\n',
        after: 'release=stable\n',
        criterionId: 'AC-2',
        criterionText: 'src/release.txt contains release=stable',
      }),
    ]),
    maxTurns: 16,
    maxActions: 40,
    maxWallTimeMs: 600_000,
    maxCostUsd: 2,
    maxChangedFiles: 2,
  }),
  'medium-project': Object.freeze({
    name: 'medium-project',
    objective: 'Update all four canary project markers: change src/version.txt from version=1 to version=2, src/release.txt from release=alpha to release=stable, src/feature.txt from feature=legacy to feature=enabled, and src/owner.txt from owner=platform to owner=runtime. Preserve each file format and trailing newline.',
    files: Object.freeze([
      Object.freeze({
        path: 'src/version.txt',
        before: 'version=1\n',
        after: 'version=2\n',
        criterionId: 'AC-1',
        criterionText: 'src/version.txt contains version=2',
      }),
      Object.freeze({
        path: 'src/release.txt',
        before: 'release=alpha\n',
        after: 'release=stable\n',
        criterionId: 'AC-2',
        criterionText: 'src/release.txt contains release=stable',
      }),
      Object.freeze({
        path: 'src/feature.txt',
        before: 'feature=legacy\n',
        after: 'feature=enabled\n',
        criterionId: 'AC-3',
        criterionText: 'src/feature.txt contains feature=enabled',
      }),
      Object.freeze({
        path: 'src/owner.txt',
        before: 'owner=platform\n',
        after: 'owner=runtime\n',
        criterionId: 'AC-4',
        criterionText: 'src/owner.txt contains owner=runtime',
      }),
    ]),
    // Keep the medium profile aligned with the R3 budget table: 4–8 files,
    // 40 turns, 120 actions, 30 minutes and a $4 model ceiling.
    maxTurns: 40,
    maxActions: 120,
    maxWallTimeMs: 1_800_000,
    maxCostUsd: 4,
    maxChangedFiles: 4,
  }),
});

/**
 * Return a scenario by name, defaulting to the fast one-file probe.
 * A fresh object is returned so callers cannot mutate the shared fixture.
 * @param {unknown} name
 * @returns {CanaryScenario}
 */
export function getCanaryScenario(name = 'single-file') {
  if (typeof name !== 'string' || !Object.hasOwn(CANARY_SCENARIOS, name)) {
    throw new Error(`unknown canary scenario: ${String(name)} (expected ${Object.keys(CANARY_SCENARIOS).join(' or ')})`);
  }
  const source = CANARY_SCENARIOS[name];
  return {
    name: source.name,
    objective: source.objective,
    files: source.files.map((file) => ({ ...file })),
    maxTurns: source.maxTurns,
    maxActions: source.maxActions,
    maxWallTimeMs: source.maxWallTimeMs,
    maxCostUsd: source.maxCostUsd,
    maxChangedFiles: source.maxChangedFiles,
  };
}

/**
 * Build the production TaskSpec for a canary scenario.
 * @param {{scenario:CanaryScenario, workspaceRoot:string, baseRevision:string, taskKey:string}} input
 * @returns {Record<string, unknown>}
 */
export function buildCanaryTaskSpec({ scenario, workspaceRoot, baseRevision, taskKey }) {
  return {
    task_key: taskKey,
    workspace_root: workspaceRoot,
    base_revision: baseRevision,
    objective: scenario.objective,
    profile: 'patch_only',
    allowed_paths: ['src/**'],
    read_paths: ['src/**'],
    acceptance_criteria: scenario.files.map((file) => ({
      id: file.criterionId,
      text: file.criterionText,
    })),
    command_ids: [],
    budgets: {
      max_turns: scenario.maxTurns,
      max_actions: scenario.maxActions,
      // Keep accepting the pre-R3 fixture shape when callers provide an
      // ad-hoc scenario: the original single/multi helpers always used these
      // bounded defaults.
      max_wall_time_ms: scenario.maxWallTimeMs ?? 600_000,
      max_cost_usd: scenario.maxCostUsd ?? 2,
      max_changed_files: scenario.maxChangedFiles,
      max_patch_bytes: 65_536,
    },
    depends_on: [],
    seed_patches: [],
  };
}

/**
 * Check all expected files in a candidate target clone.
 * @param {CanaryScenario} scenario
 * @param {(path:string) => string} readFile
 * @returns {{passed:boolean, files:Array<{path:string, expected:string, actual:string, passed:boolean}>}}
 */
export function verifyCanaryFiles(scenario, readFile) {
  const files = scenario.files.map((file) => {
    let actual = '';
    try {
      actual = readFile(file.path);
    } catch {
      actual = '';
    }
    return {
      path: file.path,
      expected: file.after,
      actual,
      passed: actual === file.after,
    };
  });
  return { passed: files.every((file) => file.passed), files };
}

/**
 * Build bounded metrics for a segmented run. The function intentionally
 * keeps only counters/timestamps and never includes objective, prompts,
 * source content or patch bytes.
 * @param {{segment:number, requestedTurns:number, startedAt:string, finishedAt:string, runOutcome:string, state:string, phase?:string, before:Record<string, any>, after:Record<string, any>}} input
 * @returns {Record<string, unknown>}
 */
export function buildCanarySegmentMetrics(input) {
  const parseBudget = (value) => {
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  };
  const beforeBudget = parseBudget(input.before.budget_used);
  const afterBudget = parseBudget(input.after.budget_used);
  const delta = (key) => Number(afterBudget[key] ?? 0) - Number(beforeBudget[key] ?? 0);
  return {
    segment: input.segment,
    requested_turns: input.requestedTurns,
    started_at: input.startedAt,
    finished_at: input.finishedAt,
    duration_ms: Math.max(0, Date.parse(input.finishedAt) - Date.parse(input.startedAt)),
    run_outcome: input.runOutcome,
    state: input.state,
    phase: input.phase ?? null,
    turns: delta('turns'),
    actions: delta('actions'),
    cost_usd: delta('cost_usd'),
    wall_time_ms: delta('wall_time_ms'),
    cumulative: {
      turns: Number(afterBudget.turns ?? 0),
      actions: Number(afterBudget.actions ?? 0),
      cost_usd: Number(afterBudget.cost_usd ?? 0),
      wall_time_ms: Number(afterBudget.wall_time_ms ?? 0),
    },
  };
}
