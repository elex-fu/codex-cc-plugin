import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';
import {
  buildCanaryTaskSpec,
  getCanaryScenario,
  verifyCanaryFiles,
} from '../../scripts/lib/managed-canary.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

function makeRepo(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'managed-canary-e2e-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'canary@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'canary'], { cwd: dir });
  for (const file of scenario.files) {
    mkdirSync(dirname(join(dir, file.path)), { recursive: true });
    writeFileSync(join(dir, file.path), file.before);
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return {
    dir,
    baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
  };
}

let batchCounter = 0;
function batchOf(taskId, checkpoint, actions) {
  batchCounter += 1;
  const suffix = String(batchCounter).padStart(5, '0');
  return JSON.stringify({
    schema_version: 1,
    task_id: taskId,
    batch_id: `bat_canary${suffix}`,
    expected_checkpoint: checkpoint,
    actions: actions.map((action, index) => ({
      schema_version: 1,
      task_id: taskId,
      action_id: `act_canary${suffix}${index}`,
      reason: 'managed canary integration test',
      ...action,
    })),
  });
}

const MULTI_FILE_PATCH = [
  'diff --git a/src/version.txt b/src/version.txt',
  '--- a/src/version.txt',
  '+++ b/src/version.txt',
  '@@ -1,1 +1,1 @@',
  '-version=1',
  '+version=2',
  'diff --git a/src/release.txt b/src/release.txt',
  '--- a/src/release.txt',
  '+++ b/src/release.txt',
  '@@ -1,1 +1,1 @@',
  '-release=alpha',
  '+release=stable',
  '',
].join('\n');

const MEDIUM_PROJECT_PATCH = [
  'diff --git a/src/version.txt b/src/version.txt',
  '--- a/src/version.txt',
  '+++ b/src/version.txt',
  '@@ -1,1 +1,1 @@',
  '-version=1',
  '+version=2',
  'diff --git a/src/release.txt b/src/release.txt',
  '--- a/src/release.txt',
  '+++ b/src/release.txt',
  '@@ -1,1 +1,1 @@',
  '-release=alpha',
  '+release=stable',
  'diff --git a/src/feature.txt b/src/feature.txt',
  '--- a/src/feature.txt',
  '+++ b/src/feature.txt',
  '@@ -1,1 +1,1 @@',
  '-feature=legacy',
  '+feature=enabled',
  'diff --git a/src/owner.txt b/src/owner.txt',
  '--- a/src/owner.txt',
  '+++ b/src/owner.txt',
  '@@ -1,1 +1,1 @@',
  '-owner=platform',
  '+owner=runtime',
  '',
].join('\n');

test('multi-file canary completes across bounded run segments and isolated retest', skip, async () => {
  const scenario = getCanaryScenario('multi-file');
  const repo = makeRepo(scenario);
  const stateRoot = mkdtempSync(join(tmpdir(), 'managed-canary-e2e-state-'));
  let taskId = '';
  let modelTurn = 0;
  const ledger = openManagedTaskLedger(stateRoot);
  const modelFactory = async () => async () => {
    modelTurn += 1;
    const task = ledger.getTask(taskId);
    if (modelTurn === 1) {
      return batchOf(taskId, task.current_checkpoint, [{
        type: 'read',
        arguments: { path: 'src/version.txt' },
      }]);
    }
    if (modelTurn === 2) {
      return batchOf(taskId, task.current_checkpoint, [{
        type: 'apply_patch',
        arguments: { format: 'unified_diff', patch: MULTI_FILE_PATCH },
      }]);
    }
    const evidence = [...ledger.listActionResultHashes(taskId)].at(-1);
    return batchOf(taskId, task.current_checkpoint, [{
      type: 'finish',
      arguments: {
        summary: 'Updated both release markers.',
        acceptance_coverage: scenario.files.map((file) => ({
          criterion_id: file.criterionId,
          evidence_hash: evidence,
        })),
        known_risks: [],
      },
    }]);
  };
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory,
  });
  const spec = buildCanaryTaskSpec({
    scenario,
    workspaceRoot: repo.dir,
    baseRevision: repo.baseRevision,
    taskKey: 'multi-file-segmented-canary',
  });
  const created = handlers.createTask(spec);
  assert.equal(created.isError, false, JSON.stringify(created.body));
  taskId = created.body.task_id;

  const firstSegment = await handlers.runTask({ task_id: taskId, max_turns: 1 });
  assert.equal(firstSegment.isError, false, JSON.stringify(firstSegment.body));
  assert.equal(firstSegment.body.run_outcome, 'turn_cap_reached');
  assert.equal(firstSegment.body.state, 'running');
  assert.equal(firstSegment.body.budget_used.turns, 1);

  const secondSegment = await handlers.runTask({ task_id: taskId, max_turns: 1 });
  assert.equal(secondSegment.isError, false, JSON.stringify(secondSegment.body));
  assert.equal(secondSegment.body.run_outcome, 'turn_cap_reached');
  const progressAfterPatch = handlers.taskStatus({ task_id: taskId });
  assert.equal(progressAfterPatch.isError, false, JSON.stringify(progressAfterPatch.body));
  assert.equal(progressAfterPatch.body.changed_file_count, 2, JSON.stringify({ status: progressAfterPatch.body, actions: ledger.listActions(taskId) }));

  const finalSegment = await handlers.runTask({ task_id: taskId, max_turns: 1 });
  assert.equal(finalSegment.isError, false, JSON.stringify(finalSegment.body));
  assert.equal(finalSegment.body.run_outcome, 'awaiting_review');
  assert.equal(finalSegment.body.state, 'awaiting_review');

  const result = handlers.taskResult({ task_id: taskId });
  assert.equal(result.isError, false, JSON.stringify(result.body));
  const candidate = result.body.candidate;
  assert.equal(candidate.artifact_type, 'candidate_patch_v1');
  assert.equal(Object.keys(candidate.changed_file_manifest).length, 2);

  const target = mkdtempSync(join(tmpdir(), 'managed-canary-e2e-target-'));
  execFileSync('git', ['clone', '-q', repo.dir, target]);
  execFileSync('git', ['checkout', '-q', '--detach', repo.baseRevision], { cwd: target });
  writeFileSync(join(target, 'candidate.patch'), candidate.patch);
  execFileSync('git', ['apply', '--check', 'candidate.patch'], { cwd: target });
  execFileSync('git', ['apply', 'candidate.patch'], { cwd: target });
  assert.equal(verifyCanaryFiles(scenario, (path) => readFileSync(join(target, path), 'utf8')).passed, true);
  assert.equal(scenario.files.every((file) => readFileSync(join(repo.dir, file.path), 'utf8') === file.before), true);
  assert.equal(ledger.verifyCheckpoint(taskId), true);
  ledger.close();
});

test('medium-project canary is a bounded four-file segmented journey', skip, async () => {
  const scenario = getCanaryScenario('medium-project');
  assert.equal(scenario.files.length, 4);
  assert.equal(scenario.maxTurns, 40);
  assert.equal(scenario.maxActions, 120);
  assert.equal(scenario.maxWallTimeMs, 1_800_000);
  assert.equal(scenario.maxCostUsd, 4);
  assert.equal(scenario.maxChangedFiles, 4);

  const repo = makeRepo(scenario);
  const stateRoot = mkdtempSync(join(tmpdir(), 'managed-canary-medium-state-'));
  let taskId = '';
  let modelTurn = 0;
  const ledger = openManagedTaskLedger(stateRoot);
  const modelFactory = async () => async () => {
    modelTurn += 1;
    const task = ledger.getTask(taskId);
    const readPaths = scenario.files.map((file) => file.path);
    if (modelTurn <= readPaths.length) {
      return batchOf(taskId, task.current_checkpoint, [{
        type: 'read',
        arguments: { path: readPaths[modelTurn - 1] },
      }]);
    }
    if (modelTurn === readPaths.length + 1) {
      return batchOf(taskId, task.current_checkpoint, [{
        type: 'apply_patch',
        arguments: { format: 'unified_diff', patch: MEDIUM_PROJECT_PATCH },
      }]);
    }
    const evidence = [...ledger.listActionResultHashes(taskId)].at(-1);
    return batchOf(taskId, task.current_checkpoint, [{
      type: 'finish',
      arguments: {
        summary: 'Updated all four medium-project markers.',
        acceptance_coverage: scenario.files.map((file) => ({
          criterion_id: file.criterionId,
          evidence_hash: evidence,
        })),
        known_risks: [],
      },
    }]);
  };
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory,
  });
  const spec = buildCanaryTaskSpec({
    scenario,
    workspaceRoot: repo.dir,
    baseRevision: repo.baseRevision,
    taskKey: 'medium-project-segmented-canary',
  });
  assert.deepEqual(spec.budgets, {
    max_turns: 40,
    max_actions: 120,
    max_wall_time_ms: 1_800_000,
    max_cost_usd: 4,
    max_changed_files: 4,
    max_patch_bytes: 65_536,
  });
  const created = handlers.createTask(spec);
  assert.equal(created.isError, false, JSON.stringify(created.body));
  taskId = created.body.task_id;

  const segments = [];
  for (let index = 0; index < 5; index += 1) {
    const segment = await handlers.runTask({ task_id: taskId, max_turns: 1 });
    assert.equal(segment.isError, false, JSON.stringify(segment.body));
    assert.equal(segment.body.run_outcome, 'turn_cap_reached');
    assert.equal(segment.body.state, 'running');
    segments.push(segment.body);
  }
  const progressAfterPatch = handlers.taskStatus({ task_id: taskId });
  assert.equal(progressAfterPatch.isError, false, JSON.stringify(progressAfterPatch.body));
  assert.equal(progressAfterPatch.body.changed_file_count, 4, JSON.stringify({ status: progressAfterPatch.body, actions: ledger.listActions(taskId) }));

  const finalSegment = await handlers.runTask({ task_id: taskId, max_turns: 1 });
  assert.equal(finalSegment.isError, false, JSON.stringify(finalSegment.body));
  assert.equal(finalSegment.body.run_outcome, 'awaiting_review');
  assert.equal(finalSegment.body.state, 'awaiting_review');
  segments.push(finalSegment.body);
  assert.equal(segments.filter((segment) => segment.run_outcome === 'turn_cap_reached').length, 5);

  const result = handlers.taskResult({ task_id: taskId });
  assert.equal(result.isError, false, JSON.stringify(result.body));
  const candidate = result.body.candidate;
  assert.equal(candidate.artifact_type, 'candidate_patch_v1');
  assert.equal(Object.keys(candidate.changed_file_manifest).length, 4);

  const target = mkdtempSync(join(tmpdir(), 'managed-canary-medium-target-'));
  execFileSync('git', ['clone', '-q', repo.dir, target]);
  execFileSync('git', ['checkout', '-q', '--detach', repo.baseRevision], { cwd: target });
  writeFileSync(join(target, 'candidate.patch'), candidate.patch);
  execFileSync('git', ['apply', '--check', 'candidate.patch'], { cwd: target });
  execFileSync('git', ['apply', 'candidate.patch'], { cwd: target });
  const retest = verifyCanaryFiles(scenario, (path) => readFileSync(join(target, path), 'utf8'));
  assert.equal(retest.passed, true, JSON.stringify(retest.files));
  assert.equal(scenario.files.every((file) => readFileSync(join(repo.dir, file.path), 'utf8') === file.before), true);
  assert.equal(ledger.verifyCheckpoint(taskId), true);
  ledger.close();
});

test('medium-project scenario and segmented controls are present in CLI help contract', () => {
  const script = fileURLToPath(new URL('../../scripts/canary-managed-task.mjs', import.meta.url));
  const source = readFileSync(script, 'utf8');
  for (const marker of [
    'medium-project',
    '--segment-turns',
    '--max-segments',
    'buildCanarySegmentMetrics',
    "['apply', '--check'",
  ]) {
    assert.ok(source.includes(marker), `missing medium canary marker: ${marker}`);
  }
  const help = execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.match(help, /medium-project/);
  assert.match(help, /4 files, 40 turns \/ 120 actions/);
  assert.match(help, /--segment-turns/);
});
