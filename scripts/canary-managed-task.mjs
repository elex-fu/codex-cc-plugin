#!/usr/bin/env node
/**
 * R2 real-Claude canary (plan §15 acceptance gate).
 *
 * Runs ONE small patch_only managed task against the real Claude CLI
 * through the exact production path — ledger, isolated clone, action
 * gate, zero-fuzz patch transaction, turn model adapter — then plays
 * Codex: applies the candidate patch to a fresh clone of the scratch
 * target and retests it.
 *
 * The task is deliberately trivial (bump a version constant) so the
 * canary measures PROTOCOL health, not model skill: schema-conformant
 * batches, sane turn count, a candidate that applies and passes retest.
 *
 * Usage:
 *   node scripts/canary-managed-task.mjs [--state-root <dir>] [--model <id>] [--keep]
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

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string[]} argv */
function parseArgs(argv) {
  const out = { stateRoot: resolve(repoRoot, '.claude-delegator'), model: 'sonnet', keep: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state-root' && argv[index + 1] !== undefined) {
      out.stateRoot = resolve(/** @type {string} */ (argv[index + 1]));
      index += 1;
    } else if (argv[index] === '--model' && argv[index + 1] !== undefined) {
      out.model = /** @type {string} */ (argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--keep') {
      out.keep = true;
    }
  }
  return out;
}

/** @param {string} command @returns {string | null} */
function which(command) {
  const probe = spawnSync('which', [command], { encoding: 'utf8' });
  return probe.status === 0 ? probe.stdout.trim() : null;
}

function makeScratchRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'canary-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'canary@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'canary'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/version.txt'), 'version=1\n');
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

if (!isTaskLedgerSupported()) fail('node:sqlite unavailable on this runtime');
const executable = which('claude');
if (!executable) fail('claude executable not found on PATH');

const startedAt = new Date().toISOString();
const repo = makeScratchRepo();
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
const created = handlers.createTask({
  task_key: `canary-${Date.now()}`,
  workspace_root: repo.dir,
  base_revision: repo.baseRevision,
  objective: 'In src/version.txt, change the version number from 1 to 2. Keep the file format exactly "version=<n>" with a trailing newline.',
  profile: 'patch_only',
  allowed_paths: ['src/**'],
  read_paths: ['src/**'],
  acceptance_criteria: [{ id: 'AC-1', text: 'src/version.txt contains version=2' }],
  command_ids: [],
  budgets: {
    max_turns: 8,
    max_actions: 20,
    max_wall_time_ms: 600_000,
    max_cost_usd: 2,
    max_changed_files: 1,
    max_patch_bytes: 65_536,
  },
  depends_on: [],
  seed_patches: [],
});
if (created.isError) fail(`create: ${JSON.stringify(created.body)}`);
const taskId = /** @type {string} */ (created.body.task_id);

// --- run ----------------------------------------------------------------
const run = await handlers.runTask({ task_id: taskId, max_turns: 8 });
if (run.isError) fail(`run: ${JSON.stringify(run.body)}`);
if (run.body.run_outcome !== 'awaiting_review') fail(`run_outcome: ${run.body.run_outcome} — ${run.body.run_detail ?? ''}`);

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
const retested = readFileSync(join(target, 'src/version.txt'), 'utf8') === 'version=2\n';
if (!retested) fail('retest: patched target does not contain version=2');

// The scratch source repo must be untouched (bridge never writes it).
const untouched = readFileSync(join(repo.dir, 'src/version.txt'), 'utf8') === 'version=1\n';
if (!untouched) fail('source workspace was modified');

const evidence = {
  schema_version: 1,
  kind: 'real_claude_canary',
  started_at: startedAt,
  finished_at: new Date().toISOString(),
  model: options.model,
  executable,
  task_id: taskId,
  task_key: created.body.task_key,
  state: result.body.state,
  checkpoint: result.body.current_checkpoint,
  checkpoint_consistent: ledger.verifyCheckpoint(taskId),
  candidate: {
    artifact_type: candidate.artifact_type,
    patch_hash: candidate.patch_hash,
    changed_file_manifest: candidate.changed_file_manifest,
    acceptance_coverage: candidate.acceptance_coverage,
  },
  usage: result.body.budget_used,
  codex_side: { applied_cleanly: true, retest_passed: true, source_untouched: true },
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
