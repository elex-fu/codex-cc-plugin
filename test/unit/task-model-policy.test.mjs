/**
 * model_policy determinism binding (plan §2.1/§4.2): a TaskSpec may pin
 * the resolved model id + effort, and optionally the Claude executable
 * file hash. Declared identities are verified at run time; drift (or an
 * unverifiable resolver) fails closed with MODEL_UNAVAILABLE.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { createTaskToolHandlers, openManagedTaskLedger } from '../../mcp/task-tools.mjs';

const supported = isTaskLedgerSupported();
const skip = supported ? {} : { skip: 'node:sqlite unavailable on this runtime' };

const IDENTITY_A = `sha256:${'a'.repeat(64)}`;
const IDENTITY_B = `sha256:${'b'.repeat(64)}`;

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-mp-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return { dir, baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() };
}

function specFor(repo, overrides = {}) {
  return {
    task_key: 'model-policy-task',
    workspace_root: repo.dir,
    base_revision: repo.baseRevision,
    objective: 'Read a file.',
    profile: 'plan_only',
    allowed_paths: [],
    read_paths: ['src/**'],
    acceptance_criteria: [{ id: 'AC-1', text: 'file read' }],
    command_ids: [],
    budgets: {
      max_turns: 4,
      max_actions: 10,
      max_wall_time_ms: 900_000,
      max_cost_usd: 1,
      max_changed_files: 1,
      max_patch_bytes: 65_536,
    },
    depends_on: [],
    seed_patches: [],
    ...overrides,
  };
}

function makeContext({ identity = null, modelOutput = 'not json' } = {}) {
  const stateRoot = mkdtempSync(join(tmpdir(), 'task-mp-state-'));
  const ledger = openManagedTaskLedger(stateRoot);
  const handlers = createTaskToolHandlers({
    ledger,
    tasksDir: join(stateRoot, 'tasks'),
    modelFactory: async () => async () => modelOutput,
    ...(identity !== null ? { claudeExecutableIdentity: async () => identity } : {}),
  });
  return { ledger, handlers };
}

test('model_policy validates: effort enum, required fields, no extras', skip, () => {
  const repo = makeRepo();
  const ctx = makeContext();

  const valid = ctx.handlers.createTask(specFor(repo, {
    model_policy: { resolved_model_id: 'claude-sonnet-4-5', effort: 'low' },
  }));
  assert.equal(valid.isError, false, JSON.stringify(valid.body));

  for (const [label, policy] of [
    ['missing effort', { resolved_model_id: 'x' }],
    ['bad effort', { resolved_model_id: 'x', effort: 'turbo' }],
    ['extra field', { resolved_model_id: 'x', effort: 'low', temperature: 0 }],
    ['bad identity shape', { resolved_model_id: 'x', effort: 'low', claude_executable_identity: 'md5:abc' }],
  ]) {
    const rejected = ctx.handlers.createTask(specFor(repo, {
      task_key: `mp-${String(label).replace(/\W+/g, '-')}`,
      model_policy: policy,
    }));
    assert.equal(/** @type {any} */ (rejected.body).error?.code, 'TASK_SPEC_INVALID', label);
  }
  ctx.ledger.close();
});

test('declared executable identity: match runs, drift and unverifiable fail closed', skip, async () => {
  const repo = makeRepo();
  const policy = { resolved_model_id: 'claude-sonnet-4-5', effort: 'low', claude_executable_identity: IDENTITY_A };

  // Matching identity: the gate passes and the (malformed-output) model
  // is actually invoked — the loop ends MODEL_OUTPUT_INVALID, proving
  // the identity check did not block the run.
  const ok = makeContext({ identity: IDENTITY_A });
  const okTask = ok.handlers.createTask(specFor(repo, { model_policy: policy }));
  const okRun = await ok.handlers.runTask({ task_id: /** @type {string} */ (okTask.body.task_id) });
  assert.equal(okRun.body.run_outcome, 'failed', JSON.stringify(okRun.body));
  assert.equal(/** @type {any} */ (okRun.body.run_detail).terminal_reason, 'MODEL_OUTPUT_INVALID');
  ok.ledger.close();

  // Drifted executable: the task blocks with VERSION_DRIFT (plan §16)
  // before any model invocation — control tools stay available.
  const drifted = makeContext({ identity: IDENTITY_B });
  const driftedTask = drifted.handlers.createTask(specFor(repo, { task_key: 'mp-drift', model_policy: policy }));
  const driftedRun = await drifted.handlers.runTask({ task_id: /** @type {string} */ (driftedTask.body.task_id) });
  assert.equal(driftedRun.isError, false, JSON.stringify(driftedRun.body));
  assert.equal(driftedRun.body.run_outcome, 'blocked');
  assert.equal(driftedRun.body.blocked_reason, 'VERSION_DRIFT');
  assert.equal(/** @type {any} */ (driftedRun.body.run_detail).signal, 'claude_executable');
  drifted.ledger.close();

  // No resolver wired on this bridge: cannot verify → fail closed.
  const blind = makeContext();
  const blindTask = blind.handlers.createTask(specFor(repo, { task_key: 'mp-blind', model_policy: policy }));
  const blindRun = await blind.handlers.runTask({ task_id: /** @type {string} */ (blindTask.body.task_id) });
  assert.equal(/** @type {any} */ (blindRun.body).error.code, 'MODEL_UNAVAILABLE');
  assert.match(/** @type {any} */ (blindRun.body).error.message, /cannot be verified/);
  blind.ledger.close();
});

test('model_policy is revisable through the spec revision chain', skip, async () => {
  const repo = makeRepo();
  const ctx = makeContext();
  const created = ctx.handlers.createTask(specFor(repo, {
    model_policy: { resolved_model_id: 'claude-sonnet-4-5', effort: 'low' },
  }));
  const taskId = /** @type {string} */ (created.body.task_id);
  ctx.ledger.transitionState(taskId, { to: 'running', from: ['created'] });
  ctx.ledger.transitionState(taskId, { to: 'awaiting_review', from: ['running'] });

  const revised = ctx.handlers.continueTask({
    task_id: taskId,
    decision: 'request_changes',
    feedback: ['Switch model for the rework.'],
    revised_spec: specFor(repo, { model_policy: { resolved_model_id: 'claude-opus-4-8', effort: 'high' } }),
  });
  assert.equal(revised.isError, false, JSON.stringify(revised.body));
  const task = /** @type {Record<string, any>} */ (ctx.ledger.getTask(taskId));
  assert.equal(task.spec_revision, 2);
  assert.equal(JSON.parse(task.task_spec_json).model_policy.resolved_model_id, 'claude-opus-4-8');
  ctx.ledger.close();
});
