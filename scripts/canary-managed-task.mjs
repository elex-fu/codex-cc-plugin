#!/usr/bin/env node
/**
 * R3 real-Claude managed-task canary (plan §15 acceptance gate).
 *
 * Runs a bounded patch_only managed task against the real Claude CLI
 * through the exact production path — ledger, isolated clone, action
 * gate, zero-fuzz patch transaction, turn model adapter — then plays
 * Codex: applies the candidate patch to a fresh clone of the scratch
 * target and retests it. `--scenario multi-file` exercises a repeatable
 * two-file candidate, while `--scenario medium-project` exercises the
 * four-file/40-turn medium profile. `--segment-turns` exercises the
 * production turn_cap_reached → running segmented-run path and records
 * per-segment progress metrics.
 *
 * The tasks are deliberately small so the canary measures PROTOCOL health,
 * not model skill: schema-conformant batches, bounded progress, a candidate
 * that applies and passes retest. The scratch source workspace is never
 * modified by the Bridge; only a fresh Codex-side clone receives the patch.
 *
 * Usage:
 *   node scripts/canary-managed-task.mjs [--state-root <dir>] [--model <id>]
 *     [--scenario single-file|multi-file|medium-project] [--segment-turns <n>]
 *     [--max-segments <n>] [--task-key <key>] [--keep] [--help]
 *
 * Exit 0 only when the full journey succeeds; evidence JSON goes to
 * stdout (and <state-root>/canary/last-canary.json).
 */

import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

import { openManagedTaskLedger, createTaskToolHandlers } from '../mcp/task-tools.mjs';
import { isTaskLedgerSupported } from '../mcp/task-ledger.mjs';
import { createTurnModel } from '../mcp/task-model.mjs';
import {
  buildCanarySegmentMetrics,
  buildCanaryTaskSpec,
  getCanaryScenario,
  verifyCanaryFiles,
} from './lib/managed-canary.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string[]} argv */
function parseArgs(argv) {
  const out = {
    stateRoot: resolve(repoRoot, '.claude-delegator'),
    model: 'sonnet',
    scenario: 'single-file',
    segmentTurns: null,
    maxSegments: 16,
    taskKey: null,
    help: false,
    keep: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state-root' && argv[index + 1] !== undefined) {
      out.stateRoot = resolve(/** @type {string} */ (argv[index + 1]));
      index += 1;
    } else if (argv[index] === '--model' && argv[index + 1] !== undefined) {
      out.model = /** @type {string} */ (argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--scenario' && argv[index + 1] !== undefined) {
      out.scenario = /** @type {string} */ (argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--segment-turns' && argv[index + 1] !== undefined) {
      const value = Number(argv[index + 1]);
      if (Number.isSafeInteger(value) && value > 0 && value <= 1000) out.segmentTurns = value;
      index += 1;
    } else if (argv[index] === '--max-segments' && argv[index + 1] !== undefined) {
      const value = Number(argv[index + 1]);
      if (Number.isSafeInteger(value) && value > 0 && value <= 1000) out.maxSegments = value;
      index += 1;
    } else if (argv[index] === '--task-key' && argv[index + 1] !== undefined) {
      out.taskKey = /** @type {string} */ (argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--help' || argv[index] === '-h') {
      out.help = true;
    } else if (argv[index] === '--keep') {
      out.keep = true;
    }
  }
  return out;
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/canary-managed-task.mjs [options]

Run a bounded real-Claude managed-task canary and retest its candidate patch
in a fresh clone. The scratch source workspace is never modified.

Options:
  --state-root <dir>       Durable ledger/evidence root (default: .claude-delegator)
  --model <id>             Claude model id (default: sonnet)
  --scenario <name>        single-file|multi-file|medium-project
  --segment-turns <n>      Per-run turn cap; repeat segments until review
  --max-segments <n>       Maximum number of segmented runs (default: 16)
  --task-key <key>         Stable task key for repeatable evidence
  --keep                   Reserved for future scratch artifact retention
  --help, -h               Show this help text

Scenarios:
  single-file              1 file, 8 turns / 20 actions (fast probe)
  multi-file               2 files, 16 turns / 40 actions
  medium-project           4 files, 40 turns / 120 actions (30 min / $4)

Example (long segmented canary):
  node scripts/canary-managed-task.mjs --scenario medium-project \\
    --segment-turns 4 --max-segments 12
`);
}

/** @param {string} command @returns {string | null} */
function which(command) {
  const probe = spawnSync('which', [command], { encoding: 'utf8' });
  return probe.status === 0 ? probe.stdout.trim() : null;
}

/** @param {import('./lib/managed-canary.mjs').CanaryScenario} scenario */
function makeScratchRepo(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'canary-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'canary@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'canary'], { cwd: dir });
  for (const file of scenario.files) {
    mkdirSync(dirname(join(dir, file.path)), { recursive: true });
    writeFileSync(join(dir, file.path), file.before);
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

/** @param {string} message */
function fail(message) {
  process.stderr.write(`canary: FAIL — ${message}\n`);
  process.exit(1);
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  printHelp();
  process.exit(0);
}
let scenario;
try {
  scenario = getCanaryScenario(options.scenario);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (!isTaskLedgerSupported()) fail('node:sqlite unavailable on this runtime');
const executable = which('claude');
if (!executable) fail('claude executable not found on PATH');

const startedAt = new Date().toISOString();
const repo = makeScratchRepo(scenario);
const ledger = openManagedTaskLedger(options.stateRoot);
const handlers = createTaskToolHandlers({
  ledger,
  tasksDir: resolve(options.stateRoot, 'tasks'),
  modelFactory: async () => createTurnModel({
    executable,
    model: options.model,
    effort: 'low',
    maxBudgetUsd: '0.5',
    timeoutMs: 180_000,
  }),
});

// --- create -------------------------------------------------------------
const taskKey = options.taskKey ?? `canary-${scenario.name}-${Date.now()}`;
const taskSpec = buildCanaryTaskSpec({
  scenario,
  workspaceRoot: repo.dir,
  baseRevision: repo.baseRevision,
  taskKey,
});
const created = handlers.createTask(taskSpec);
if (created.isError) fail(`create: ${JSON.stringify(created.body)}`);
const taskId = /** @type {string} */ (created.body.task_id);

// --- segmented run -------------------------------------------------------
// A per-call cap is deliberately distinct from TaskSpec.max_turns. When a
// segment reaches its cap the production loop returns turn_cap_reached while
// leaving the task running; the next segment resumes from the ledger
// checkpoint. The default keeps the historical one-call canary behavior.
const requestedTurns = options.segmentTurns ?? scenario.maxTurns;
/** @type {Array<Record<string, unknown>>} */
const segments = [];
let run = null;
for (let segment = 1; segment <= options.maxSegments; segment += 1) {
  const before = /** @type {Record<string, any>} */ (ledger.getTask(taskId));
  const segmentStartedAt = new Date().toISOString();
  run = await handlers.runTask({ task_id: taskId, max_turns: requestedTurns });
  const after = /** @type {Record<string, any>} */ (ledger.getTask(taskId));
  const segmentFinishedAt = new Date().toISOString();
  segments.push(buildCanarySegmentMetrics({
    segment,
    requestedTurns,
    startedAt: segmentStartedAt,
    finishedAt: segmentFinishedAt,
    runOutcome: String(run.body?.run_outcome ?? (run.isError ? 'error' : 'unknown')),
    state: String(after.state),
    phase: typeof run.body?.phase === 'string' ? run.body.phase : undefined,
    before,
    after,
  }));
  if (run.isError) fail(`run segment ${segment}: ${JSON.stringify(run.body)}`);
  if (run.body.run_outcome === 'awaiting_review') break;
  if (run.body.run_outcome !== 'turn_cap_reached') {
    fail(`run segment ${segment}: ${run.body.run_outcome} — ${run.body.run_detail ?? ''}`);
  }
}
if (!run || run.body.run_outcome !== 'awaiting_review') {
  fail(`run did not reach awaiting_review after ${segments.length} segment(s)`);
}

// --- result -------------------------------------------------------------
const result = handlers.taskResult({ task_id: taskId });
if (result.isError) fail(`result: ${JSON.stringify(result.body)}`);
const candidate = /** @type {Record<string, any>} */ (result.body.candidate);
if (!candidate || candidate.artifact_type !== 'candidate_patch_v1' || typeof candidate.patch !== 'string' || candidate.patch.length === 0) {
  fail('result: no candidate_patch_v1 with a patch');
}

// --- Codex side: apply + retest on a FRESH clone -------------------------
const target = mkdtempSync(join(tmpdir(), 'canary-target-'));
execFileSync('git', ['clone', '-q', repo.dir, target]);
execFileSync('git', ['checkout', '-q', '--detach', repo.baseRevision], { cwd: target });
writeFileSync(join(target, 'candidate.patch'), candidate.patch);
const check = spawnSync('git', ['apply', '--check', 'candidate.patch'], { cwd: target, encoding: 'utf8' });
if (check.status !== 0) fail(`candidate does not apply cleanly: ${check.stderr.slice(0, 200)}`);
execFileSync('git', ['apply', 'candidate.patch'], { cwd: target });
const retest = verifyCanaryFiles(scenario, (path) => readFileSync(join(target, path), 'utf8'));
if (!retest.passed) fail(`retest: patched target did not satisfy all files: ${JSON.stringify(retest.files)}`);

// The scratch source repo must be untouched (bridge never writes it).
const sourceCheck = verifyCanaryFiles({ ...scenario, files: scenario.files.map((file) => ({ ...file, after: file.before })) }, (path) => readFileSync(join(repo.dir, path), 'utf8'));
if (!sourceCheck.passed) fail(`source workspace was modified: ${JSON.stringify(sourceCheck.files)}`);

const evidence = {
  schema_version: 1,
  kind: 'real_claude_canary',
  scenario: scenario.name,
  started_at: startedAt,
  finished_at: new Date().toISOString(),
  model: options.model,
  executable,
  task_id: taskId,
  task_key: created.body.task_key,
  state: result.body.state,
  checkpoint: result.body.current_checkpoint,
  checkpoint_consistent: ledger.verifyCheckpoint(taskId),
  segments,
  metrics: {
    segment_count: segments.length,
    requested_turns_per_segment: requestedTurns,
    total_turns: Number(result.body.budget_used?.turns ?? 0),
    total_actions: Number(result.body.budget_used?.actions ?? 0),
    total_cost_usd: Number(result.body.budget_used?.cost_usd ?? 0),
    total_wall_time_ms: Number(result.body.budget_used?.wall_time_ms ?? 0),
  },
  candidate: {
    artifact_type: candidate.artifact_type,
    patch_hash: candidate.patch_hash,
    changed_file_manifest: candidate.changed_file_manifest,
    acceptance_coverage: candidate.acceptance_coverage,
  },
  usage: result.body.budget_used,
  codex_side: {
    applied_cleanly: true,
    retest_passed: true,
    retest_files: retest.files.map((file) => ({ path: file.path, passed: file.passed })),
    source_untouched: true,
  },
};

const canaryDir = join(options.stateRoot, 'canary');
mkdirSync(canaryDir, { recursive: true });
writeFileSync(join(canaryDir, 'last-canary.json'), `${JSON.stringify(evidence, null, 2)}\n`);
// Scratch repos live in temp dirs for the OS cleaner; the ledger state
// under --state-root is the durable evidence (--keep is a no-op reserved
// for future artifact retention).
ledger.close();

process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`canary: PASS (evidence at ${join(canaryDir, 'last-canary.json')})\n`);
