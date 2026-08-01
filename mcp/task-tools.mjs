/**
 * R2 managed-task MCP tools (plan §4): create / status / cancel / result.
 *
 * M0 scope: validate TaskSpecs, persist them in the task ledger, expose
 * state and cancellation. No model is invoked, no clone is created — run /
 * continue arrive with the Turn Protocol milestone. Because M0 creates no
 * clone, `workspace_snapshot_hash` (plan §6 step 7) stays null until M1;
 * the field is present from the start so the wire shape never changes.
 *
 * Error catalog: plan §13 lives here, NOT in the R1 `errors.mjs` registry —
 * the R1 registry hash is bound into published S0 qualifications and must
 * not drift when R2 evolves. Messages never contain source bodies, patches,
 * prompts or credentials (plan §13).
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

import { hashDomain } from './schema/canonical.mjs';
import {
  TASK_SPEC_SCHEMA,
  validateTaskSpec,
} from './schema/task-protocol.mjs';
import { openTaskLedger } from './task-ledger.mjs';
import { TOOL_RESULT_OUTPUT_SCHEMA } from './tool-result-projection.mjs';
import { CloneRejection, createIsolatedClone } from './task-workspace.mjs';
import { loadCommandPolicy, resolveTaskCommands } from './command-policy.mjs';
import { ModelTurnError } from './task-model.mjs';
import { runTurnLoop, commitApprovedPatch, PatchCommitError } from './turn-runner.mjs';
import { runRegisteredCommand } from './command-runner.mjs';
import { buildSeatbeltProfile, loadSandboxQualification } from './sandbox-backend.mjs';

export const DOMAIN_TASK_SPEC = 'task-spec';
export const DOMAIN_WORKSPACE_IDENTITY = 'workspace-identity';
export const DOMAIN_TASK_SEED_SET = 'task-seed-set';
export const DOMAIN_TASK_GENESIS = 'task-genesis';

/** Plan §13 codes the M0 tools can emit, plus lookup failures. */
export const R2_TASK_ERROR_CODES = Object.freeze([
  'TASK_SPEC_INVALID',
  'TASK_NOT_FOUND',
  'TASK_CONFLICT',
  'TASK_SCOPE_CONFLICT',
  'BASE_REVISION_MISMATCH',
  'STALE_CHECKPOINT',
  'STALE_STATE',
  'ACTION_CONFLICT',
  'TASK_SCOPE_DENIED',
  'TASK_CANCELLED',
  'SEED_ARTIFACT_INVALID',
  'MODEL_UNAVAILABLE',
  'RESIDUAL_PROCESSES',
  'SANDBOX_UNAVAILABLE',
  'INTERNAL_ERROR',
]);

/** Repository-relative paths Claude must never reach (plan §6). */
const PROTECTED_POLICY_FILE = '.codex/claude-tasks.json';
const PROTECTED_POLICY_DIR = '.codex';
const PROTECTED_GIT_DIR = '.git';

/**
 * Failed-task terminal reasons a `retry` decision may resume (plan §4.4:
 * only failures documented as retryable). MODEL_OUTPUT_INVALID must be
 * recreated with a clarified objective (§13); COMMAND_SCOPE_VIOLATION is
 * hostile-write evidence and never resumes the same task.
 */
export const RETRYABLE_TERMINAL_REASONS = Object.freeze(['MODEL_INVOCATION_FAILED']);

/**
 * Live pids whose command line references the managed tasks directory —
 * survivors of a crashed command run or turn. Fail-closed: an
 * unobservable process table is null, which callers treat like a
 * positive finding.
 * @param {string} tasksDir
 * @returns {number[] | null}
 */
function listResidualPids(tasksDir) {
  const probe = spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8', timeout: 10_000 });
  if (probe.status !== 0 || typeof probe.stdout !== 'string') return null;
  /** @type {number[]} */
  const pids = [];
  for (const line of probe.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(/** @type {string} */ (match[1]));
    if (pid === process.pid) continue;
    if (/** @type {string} */ (match[2]).includes(tasksDir)) pids.push(pid);
  }
  return pids;
}

/**
 * Count live processes referencing the managed task area (resume gate,
 * plan §4.4).
 * @param {string} tasksDir
 * @returns {number} residual count, or -1 when the scan itself failed
 */
export function scanResidualProcesses(tasksDir) {
  const pids = listResidualPids(tasksDir);
  return pids === null ? -1 : pids.length;
}

/**
 * Boot recovery reaping (plan §4.1): before interrupted tasks may resume,
 * anything the crashed bridge left behind gets a TERM grace period, then
 * KILL; what survives KILL is reported, never hidden. Matching is
 * targeted at processes whose command line references the managed task
 * area — unrelated processes are never signalled.
 * @param {string} tasksDir @param {{graceMs?: number}} [options]
 * @returns {{reaped: number[], residual: number[], observable: boolean}}
 */
export function reapResidualProcesses(tasksDir, options = {}) {
  const graceMs = options.graceMs ?? 2_000;
  const pids = listResidualPids(tasksDir);
  if (pids === null) return { reaped: [], residual: [], observable: false };
  if (pids.length === 0) return { reaped: [], residual: [], observable: true };
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  const deadline = Date.now() + graceMs;
  // kill(pid, 0) also succeeds for unreaped zombies (our own children die
  // into zombies while the event loop is blocked), so liveness comes from
  // ps state: gone, or a zombie, counts as dead.
  /** @param {number} pid */
  const alive = (pid) => {
    const probe = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
    if (probe.status !== 0 || typeof probe.stdout !== 'string' || probe.stdout.trim() === '') return false;
    return !probe.stdout.trim().startsWith('Z');
  };
  let survivors = pids.filter(alive);
  while (survivors.length > 0 && Date.now() < deadline) {
    spawnSync('sleep', ['0.1']);
    survivors = survivors.filter(alive);
  }
  for (const pid of survivors) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  spawnSync('sleep', ['0.1']);
  const residual = survivors.filter(alive);
  return { reaped: pids.filter((pid) => !residual.includes(pid)), residual, observable: true };
}

/**
 * Static prefix of a glob up to the first wildcard, cut at a path boundary.
 * @param {string} glob
 */
function staticPrefix(glob) {
  const wildcard = glob.search(/[*?[\]{]/);
  const head = wildcard === -1 ? glob : glob.slice(0, wildcard);
  const slash = head.lastIndexOf('/');
  return slash === -1 ? (head.includes('.') ? head : '') : head.slice(0, slash);
}

/**
 * Conservative protected-path check: a path spec is rejected whenever its
 * static prefix could cover the command policy file, the policy directory
 * or `.git` (plan §6 — hard rejection, no discipline reliance).
 * @param {string} pathSpec @returns {string | null} violation reason
 */
export function protectedPathViolation(pathSpec) {
  const prefix = staticPrefix(pathSpec);
  const candidates = [
    { protectedPath: PROTECTED_POLICY_FILE, label: 'command policy file' },
    { protectedPath: PROTECTED_GIT_DIR, label: '.git directory' },
  ];
  for (const { protectedPath, label } of candidates) {
    if (prefix === '' && !pathSpec.includes('/')) {
      // Top-level glob like `*` or `src` — covers nothing protected unless
      // it literally is the protected name.
      if (pathSpec === protectedPath || pathSpec === '*') return `covers ${label}`;
    }
    if (
      protectedPath === prefix
      || protectedPath.startsWith(`${prefix}/`)
      || prefix.startsWith(`${protectedPath}/`)
    ) {
      return `covers ${label}`;
    }
  }
  // The whole policy directory is off-limits because the policy file lives
  // inside it and per-file glob reasoning is not auditable.
  if (prefix === PROTECTED_POLICY_DIR || prefix.startsWith(`${PROTECTED_POLICY_DIR}/`)) {
    return 'covers command policy directory';
  }
  return null;
}

/**
 * @param {string} pathSpec
 * @param {string[]} seedPatchPaths
 * @returns {string | null}
 */
function seedArtifactViolation(pathSpec, seedPatchPaths) {
  const prefix = staticPrefix(pathSpec);
  for (const seedPath of seedPatchPaths) {
    if (seedPath === prefix || seedPath.startsWith(`${prefix}/`)) {
      return 'covers a seed_patches artifact';
    }
  }
  return null;
}

/**
 * Load and hash-verify a seed patch artifact (plan §6 step 6). The patch
 * file is Codex-controlled input resolved inside the workspace; the
 * declared artifact_hash is the authorization binding.
 * @param {string} canonicalRoot @param {{artifact_hash:string, patch_path:string}} seed
 * @returns {{ok:true, content:string} | {ok:false, message:string}}
 */
function loadSeedPatch(canonicalRoot, seed) {
  const segments = seed.patch_path.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..') || seed.patch_path.startsWith('/')) {
    return { ok: false, message: `seed patch_path escapes the workspace: ${seed.patch_path}` };
  }
  const absolute = resolve(canonicalRoot, ...segments);
  let content;
  try {
    if (!statSync(absolute).isFile()) throw new Error('not a file');
    content = readFileSync(absolute, 'utf8');
  } catch {
    return { ok: false, message: `seed patch file is not readable: ${seed.patch_path}` };
  }
  const actual = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  if (actual !== seed.artifact_hash) {
    return { ok: false, message: `seed artifact hash mismatch for ${seed.patch_path}: declared ${seed.artifact_hash}, actual ${actual}` };
  }
  return { ok: true, content };
}

/**
 * Conservative write-scope overlap test for parallel tasks (plan §6):
 * compares static glob prefixes; any ambiguity counts as overlap so the
 * check fails closed (TASK_SCOPE_CONFLICT), never silently allows.
 * @param {string[]} first @param {string[]} second
 */
export function writeScopesOverlap(first, second) {
  for (const a of first) {
    for (const b of second) {
      const pa = staticPrefix(a);
      const pb = staticPrefix(b);
      if (pa === '' || pb === '' || pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) {
        return true;
      }
    }
  }
  return false;
}

/** The task tool descriptors advertised through tools/list. */
export const TASK_TOOL_SCHEMAS = Object.freeze((() => {
  const createInput = /** @type {Record<string, any>} */ (structuredClone(TASK_SPEC_SCHEMA));
  // Wire input follows plan §4.2: schema_version and spec_revision are
  // server-managed (v1 / monotonic), never caller-supplied.
  const properties = /** @type {Record<string, unknown>} */ (createInput.properties);
  delete properties.schema_version;
  delete properties.spec_revision;
  createInput.required = createInput.required.filter((/** @type {string} */ key) => key !== 'schema_version' && key !== 'spec_revision');
  return [
    Object.freeze({
      name: 'claude_task_create',
      description: 'Validate a TaskSpecV1 and create an isolated managed development task (no model use, no clone in M0).',
      outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
      inputSchema: Object.freeze(createInput),
    }),
    Object.freeze({
      name: 'claude_task_status',
      description: 'Query managed task state, budget use and the current checkpoint.',
      outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
      // Honest MCP annotation: status is a pure ledger read. Hosts (e.g.
      // codex exec) auto-approve annotated read-only tools without an
      // interactive elicitation surface.
      annotations: Object.freeze({ readOnlyHint: true }),
      inputSchema: Object.freeze({
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
        additionalProperties: false,
      }),
    }),
    Object.freeze({
      name: 'claude_task_cancel',
      description: 'Cancel a managed task and reclaim it; cancellation is terminal and never auto-retried.',
      outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
      inputSchema: Object.freeze({
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          expected_checkpoint: { type: 'string' },
        },
        required: ['task_id'],
        additionalProperties: false,
      }),
    }),
    Object.freeze({
      name: 'claude_task_run',
      description: 'Run a managed task to its next control point (review, block, budget or failure) through the Turn Protocol.',
      outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
      inputSchema: Object.freeze({
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          expected_checkpoint: { type: 'string' },
          max_turns: { type: 'integer', minimum: 1, maximum: 1000 },
        },
        required: ['task_id'],
        additionalProperties: false,
      }),
    }),
    Object.freeze({
      name: 'claude_task_continue',
      description: 'Resolve a control point: request_changes with feedback (and optional spec revision), approve or reject a blocked test-file modification, approve a scope widening, resume an interrupted task (requires zero residual processes), or retry a failed task with a retryable terminal reason. Resumes the task to running.',
      outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
      inputSchema: Object.freeze({
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          expected_checkpoint: { type: 'string' },
          decision: { type: 'string', enum: ['request_changes', 'approve_test_modification', 'reject_test_modification', 'approve_scope', 'resume', 'retry'] },
          feedback: {
            type: 'array',
            items: {
              oneOf: [
                { type: 'string', minLength: 1 },
                {
                  type: 'object',
                  properties: {
                    id: { type: 'string', minLength: 1, maxLength: 64 },
                    type: { type: 'string', minLength: 1, maxLength: 64 },
                    summary: { type: 'string', minLength: 1, maxLength: 2000 },
                    artifact_hash: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
                  },
                  required: ['summary'],
                  additionalProperties: false,
                },
              ],
            },
            maxItems: 16,
          },
          revised_spec: { type: 'object' },
        },
        required: ['task_id', 'decision'],
        additionalProperties: false,
      }),
    }),
    Object.freeze({
      name: 'claude_task_result',
      description: 'Fetch the candidate patch bundle and verification evidence for a managed task.',
      outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
      // Read-only like status: returns persisted artifacts, mutates nothing.
      annotations: Object.freeze({ readOnlyHint: true }),
      inputSchema: Object.freeze({
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
        additionalProperties: false,
      }),
    }),
    Object.freeze({
      name: 'claude_task_decide',
      description: 'Record the coordinator\'s terminal verdict on the current candidate: accept or abandon. Binds expected_checkpoint and candidate_artifact_hash (candidate.patch_hash for patch profiles, journal_hash for plan_only) so a verdict can never land on a drifted candidate. Never touches the main workspace.',
      outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
      inputSchema: Object.freeze({
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          expected_checkpoint: { type: 'string' },
          candidate_artifact_hash: { type: 'string' },
          decision: { type: 'string', enum: ['accept', 'abandon'] },
          summary: { type: 'string', maxLength: 2000 },
        },
        required: ['task_id', 'expected_checkpoint', 'candidate_artifact_hash', 'decision'],
        additionalProperties: false,
      }),
    }),
  ];
})());

/** @param {string} code @param {string} message @param {string} requestId */
function taskFailure(code, message, requestId) {
  if (!R2_TASK_ERROR_CODES.includes(/** @type {any} */ (code))) {
    throw new Error(`unknown R2 task error code: ${code}`);
  }
  return { status: 'failed', request_id: requestId, error: { code, message } };
}

/**
 * Verify the workspace is a real git repository containing base_revision
 * (plan §6 steps 1–2). Fixed argv, no shell, no network.
 * @param {string} workspaceRoot @param {string} baseRevision
 * @returns {{ok:true, canonicalRoot:string} | {ok:false, code:string, message:string}}
 */
export function verifyWorkspaceRepo(workspaceRoot, baseRevision) {
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(workspaceRoot);
    if (!statSync(canonicalRoot).isDirectory()) throw new Error('not a directory');
    statSync(resolve(canonicalRoot, '.git'));
  } catch {
    return { ok: false, code: 'TASK_SPEC_INVALID', message: 'workspace_root is not an existing git repository' };
  }
  const probe = spawnSync(
    'git',
    ['rev-parse', '--verify', '--quiet', `${baseRevision}^{commit}`],
    { cwd: canonicalRoot, encoding: 'utf8', timeout: 10_000 },
  );
  if (probe.status !== 0) {
    return { ok: false, code: 'BASE_REVISION_MISMATCH', message: 'base_revision is not a commit in workspace_root' };
  }
  return { ok: true, canonicalRoot };
}

/**
 * Checkpoint genesis (plan §5.2): binds the journal chain root to the
 * workspace snapshot at base_revision, the base itself and the seed set.
 * The snapshot component is the base commit's git tree hash — a
 * content-addressed snapshot of the workspace, available before the
 * isolated clone exists (the clone snapshot is sealed separately).
 * @param {string} canonicalRoot @param {string} baseRevision @param {string[]} seedArtifactHashes
 */
export function computeGenesisHash(canonicalRoot, baseRevision, seedArtifactHashes) {
  const probe = spawnSync(
    'git',
    ['rev-parse', '--verify', '--quiet', `${baseRevision}^{tree}`],
    { cwd: canonicalRoot, encoding: 'utf8', timeout: 10_000 },
  );
  if (probe.status !== 0) {
    throw new Error(`base_revision tree unresolvable for genesis: ${baseRevision}`);
  }
  const seedSetHash = hashDomain(DOMAIN_TASK_SEED_SET, [...seedArtifactHashes].sort());
  return hashDomain(DOMAIN_TASK_GENESIS, {
    workspace_snapshot_hash: probe.stdout.trim(),
    base_revision: baseRevision,
    seed_set_hash: seedSetHash,
  });
}

/**
 * Plan §16 binding-drift sweep (run-time half): capability-relevant
 * bindings are re-verified before a task executes. A binding that no
 * longer matches returns drift evidence; the caller BLOCKS the task with
 * VERSION_DRIFT instead of running, keeping control tools available so a
 * fresh qualification or spec revision can recover it (§4.4).
 * @param {{spec: Record<string, any>, taskId: string, tasksDir: string}} input
 * @returns {{signal: string, message: string} | null}
 */
export function detectVersionDrift({ spec, taskId, tasksDir }) {
  if (spec.profile === 'patch_test') {
    const qualification = loadSandboxQualification(resolve(tasksDir, '..'));
    if (!qualification.qualified) {
      return {
        signal: 'sandbox_qualification',
        message: 'sandbox qualification missing, expired, or backend identity changed',
      };
    }
  }
  if (Array.isArray(spec.command_ids) && spec.command_ids.length > 0) {
    const frozenPath = join(tasksDir, taskId, 'artifacts', 'resolved-commands.json');
    if (existsSync(frozenPath)) {
      const frozen = /** @type {{policy_hash?: string}} */ (JSON.parse(readFileSync(frozenPath, 'utf8')));
      const repo = verifyWorkspaceRepo(spec.workspace_root, spec.base_revision);
      if (!repo.ok) {
        return { signal: 'workspace', message: repo.message };
      }
      const live = loadCommandPolicy(repo.canonicalRoot);
      if (!live.ok || live.policyHash !== frozen.policy_hash) {
        return {
          signal: 'command_policy',
          message: 'workspace command policy drifted from the frozen task binding',
        };
      }
    }
  }
  return null;
}

/**
 * Open the ledger under the plugin state root and run boot recovery once:
 * tasks left RUNNING by a previous Bridge process (the only state with
 * possible in-flight execution) become `interrupted` — journaled per task —
 * and wait for an explicit Codex decision (plan §4.1).
 * @param {string} stateRoot @param {{now?: () => number, bridgeInstanceId?: string, reaper?: (tasksDir: string) => {reaped: number[], residual: number[], observable: boolean}}} [options]
 */
export function openManagedTaskLedger(stateRoot, options = {}) {
  const tasksDir = resolve(stateRoot, 'tasks');
  mkdirSync(tasksDir, { recursive: true });
  const ledger = openTaskLedger(resolve(tasksDir, 'ledger.db'), options);
  const interrupted = ledger.markInterruptedOnBoot();
  if (interrupted > 0) {
    // Plan §4.1 boot recovery: running tasks from the crashed bridge
    // become interrupted, and anything they left behind is actively
    // reaped (TERM grace → KILL, survivors reported never hidden). The
    // evidence lands next to the ledger; the resume gate re-verifies
    // live before any interrupted task may run again.
    const reaper = typeof options.reaper === 'function' ? options.reaper : reapResidualProcesses;
    const report = reaper(tasksDir);
    writeFileSync(
      resolve(stateRoot, 'boot-recovery.json'),
      JSON.stringify({ at: new Date().toISOString(), interrupted_tasks: interrupted, ...report }, null, 2),
    );
  }
  return ledger;
}

/**
 * @param {Record<string, any>} task @param {Record<string, any>} [extra]
 */
function taskView(task, extra = {}) {
  return {
    task_id: task.task_id,
    task_key: task.task_key,
    spec_revision: task.spec_revision,
    task_spec_hash: task.task_spec_hash,
    base_revision: task.base_revision,
    workspace_identity_hash: task.workspace_identity_hash,
    workspace_snapshot_hash: task.workspace_snapshot_hash,
    state: task.state,
    profile: task.profile,
    blocked_reason: task.blocked_reason ?? null,
    current_checkpoint: task.current_checkpoint,
    budget_used: JSON.parse(/** @type {string} */ (task.budget_used)),
    terminal_reason: task.terminal_reason,
    created_at: task.created_at,
    updated_at: task.updated_at,
    ...extra,
  };
}

/**
 * Handler factory. The ledger is injected so tests never touch process
 * state; the server wires a lazily opened plugin-data ledger.
 * @param {object} deps
 * @param {import('./task-ledger.mjs').TaskLedger} deps.ledger
 * @param {string} deps.tasksDir
 * @param {(input: {task: Record<string, any>, spec: Record<string, any>, signal?: AbortSignal}) => Promise<((turn: {prompt:string, turnIndex:number, signal?:AbortSignal}) => Promise<any>) | null>} [deps.modelFactory]
 * @param {() => Promise<string | null>} [deps.claudeExecutableIdentity] - resolves the CURRENT Claude executable file hash for model_policy drift checks (plan §2.1); absent → declared identities cannot be verified → fail closed
 * @param {(tasksDir: string) => number} [deps.residualProcessScanner] - counts live processes referencing the managed task area for the resume gate (plan §4.4); -1 = unobservable (fail closed)
 * @param {(stateRoot: string) => boolean} [deps.sandboxQualified] - whether this host holds a CURRENT sandbox qualification; gates patch_test creation (plan §16: capability narrowing), default reads the persisted qualification
 */
export function createTaskToolHandlers({ ledger, tasksDir, modelFactory, claudeExecutableIdentity, residualProcessScanner = scanResidualProcesses, sandboxQualified = (stateRoot) => loadSandboxQualification(stateRoot).qualified }) {
  /**
   * The hash `claude_task_decide` binds a verdict to (plan §4.5): for
   * patch profiles the sha256 of the cumulative candidate.patch artifact
   * (empty string when the candidate carries no patch), for plan_only the
   * journal tip hash (the analysis bundle has no file artifact). Shared
   * by taskResult and taskDecide so the two can never drift apart.
   * @param {Record<string, any>} task
   */
  function candidateArtifactHashFor(task) {
    if (task.profile === 'plan_only') return ledger.journalTip(task.task_id).tip_hash;
    const candidatePatchPath = join(tasksDir, task.task_id, 'artifacts', 'candidate.patch');
    const patchText = existsSync(candidatePatchPath) ? readFileSync(candidatePatchPath, 'utf8') : '';
    return `sha256:${createHash('sha256').update(patchText).digest('hex')}`;
  }

  /**
   * Plan §16: binding drift moves the task to blocked(VERSION_DRIFT) —
   * never a silent failure, never an implicit resume. Control tools stay
   * available; recovery is a fresh qualification or a spec revision.
   * @param {string} taskId @param {string} requestId @param {{signal:string, message:string}} drift
   */
  function blockOnVersionDrift(taskId, requestId, drift) {
    const transition = ledger.transitionState(taskId, {
      to: 'blocked',
      from: ['created', 'running'],
      blockedReason: 'VERSION_DRIFT',
      kind: 'version_drift',
      payload: drift,
    });
    const current = transition.status === 'transitioned'
      ? transition.task
      : /** @type {Record<string, any>} */ (ledger.getTask(taskId));
    return {
      body: {
        status: 'completed',
        request_id: requestId,
        ...taskView(current, { run_outcome: 'blocked', run_detail: drift }),
      },
      isError: false,
    };
  }

  return {
    /** @param {Record<string, unknown>} input */
    createTask(input) {
      const requestId = randomUUID();
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { body: taskFailure('TASK_SPEC_INVALID', 'input must be an object', requestId), isError: true };
      }
      if ('schema_version' in input || 'spec_revision' in input) {
        return { body: taskFailure('TASK_SPEC_INVALID', 'schema_version and spec_revision are server-managed', requestId), isError: true };
      }
      const spec = { ...input, schema_version: 1, spec_revision: 1 };
      const validation = validateTaskSpec(spec);
      if (!validation.valid) {
        const reasons = validation.errors.map((e) => `${e.instance_path}: ${e.message}`).join('; ');
        return { body: taskFailure('TASK_SPEC_INVALID', `TaskSpec validation failed: ${reasons}`, requestId), isError: true };
      }

      const typed = /** @type {Record<string, any>} */ (spec);
      const seedPaths = typed.seed_patches.map(/** @param {{patch_path:string}} s */ (s) => s.patch_path);
      for (const [field, pathSpecs] of [['allowed_paths', typed.allowed_paths], ['read_paths', typed.read_paths]]) {
        for (const pathSpec of /** @type {string[]} */ (pathSpecs)) {
          const violation = protectedPathViolation(pathSpec)
            ?? (field === 'allowed_paths' ? seedArtifactViolation(pathSpec, seedPaths) : null);
          if (violation) {
            return {
              body: taskFailure('TASK_SPEC_INVALID', `${field} entry "${pathSpec}" ${violation}`, requestId),
              isError: true,
            };
          }
        }
      }

      const repo = verifyWorkspaceRepo(typed.workspace_root, typed.base_revision);
      if (!repo.ok) {
        return { body: taskFailure(repo.code, repo.message, requestId), isError: true };
      }

      // Plan §6 step 6: seed artifacts are hash-verified before anything
      // is created; a mismatch fails creation before any side effect.
      /** @type {Array<{artifact_hash:string, content:string}>} */
      const seedPatches = [];
      for (const seed of /** @type {Array<{artifact_hash:string, patch_path:string}>} */ (typed.seed_patches)) {
        const loaded = loadSeedPatch(repo.canonicalRoot, seed);
        if (!loaded.ok) {
          return { body: taskFailure('SEED_ARTIFACT_INVALID', loaded.message, requestId), isError: true };
        }
        seedPatches.push({ artifact_hash: seed.artifact_hash, content: loaded.content });
      }

      const taskSpecHash = hashDomain(DOMAIN_TASK_SPEC, typed);
      const workspaceIdentityHash = hashDomain(DOMAIN_WORKSPACE_IDENTITY, {
        canonical_root: repo.canonicalRoot,
      });

      // Plan §8: command_ids resolve against the workspace command policy
      // at creation; the resolved definitions freeze as a task artifact
      // and the policy hash binds into the journal.
      /** @type {{policyHash:string, resolved:Array<{command_id:string, definition:Record<string, any>, command_definition_hash:string}>} | null} */
      let commandBinding = null;
      if (typed.command_ids.length > 0) {
        const policy = loadCommandPolicy(repo.canonicalRoot);
        if (!policy.ok) {
          return { body: taskFailure(policy.code, policy.message, requestId), isError: true };
        }
        const resolution = resolveTaskCommands(policy.policy, typed.command_ids);
        if ('error' in resolution) {
          return { body: taskFailure('TASK_SPEC_INVALID', resolution.error, requestId), isError: true };
        }
        commandBinding = { policyHash: policy.policyHash, resolved: resolution.resolved };
      }

      // Plan §16 capability narrowing: a binding relevant to the requested
      // profile must be CURRENT at creation — new patch_test tasks are
      // refused while this host lacks a fresh sandbox qualification
      // (in-flight tasks instead block with VERSION_DRIFT at run time).
      if (typed.profile === 'patch_test' && !sandboxQualified(resolve(tasksDir, '..'))) {
        return {
          body: taskFailure('SANDBOX_UNAVAILABLE', 'patch_test requires a current sandbox qualification on this host; qualify the sandbox backend before creating the task (plan §16)', requestId),
          isError: true,
        };
      }

      // Parallel write-scope intersection (plan §6): another active task in
      // the same workspace whose allowed_paths could overlap fails closed.
      if (typed.allowed_paths.length > 0) {
        const seedSetHash = hashDomain(DOMAIN_TASK_SEED_SET, [.../** @type {string[]} */ (typed.seed_patches.map(/** @param {{artifact_hash:string}} s */ (s) => s.artifact_hash))].sort());
        const active = ledger.listActiveTasksByWorkspace(workspaceIdentityHash);
        for (const other of active) {
          // Same identity is idempotent replay, handled by createTask below
          // — and identity includes the seed set (plan §12.1), so a same-key
          // task on a different seed chain is NOT skipped here.
          if (other.task_key === typed.task_key && other.base_revision === typed.base_revision && other.seed_set_hash === seedSetHash) continue;
          let otherAllowed = /** @type {string[]} */ ([]);
          try {
            otherAllowed = JSON.parse(/** @type {string} */ (other.task_spec_json)).allowed_paths ?? [];
          } catch { /* unparsable peer spec: treat as no overlap info → conflict below only if paths exist */ }
          if (otherAllowed.length > 0 && writeScopesOverlap(typed.allowed_paths, otherAllowed)) {
            return {
              body: taskFailure(
                'TASK_SCOPE_CONFLICT',
                `allowed_paths intersect active task ${other.task_id} (${other.task_key}) in the same workspace`,
                requestId,
              ),
              isError: true,
            };
          }
        }
      }
      const outcome = ledger.createTask({
        task_id: `task_${randomUUID().replace(/-/g, '')}`,
        task_key: typed.task_key,
        spec_revision: typed.spec_revision,
        task_spec_hash: taskSpecHash,
        task_spec: typed,
        seed_artifact_hashes: typed.seed_patches.map(/** @param {{artifact_hash:string}} s */ (s) => s.artifact_hash),
        workspace_identity_hash: workspaceIdentityHash,
        base_revision: typed.base_revision,
        profile: typed.profile,
        expires_at: new Date(Date.now() + typed.budgets.max_wall_time_ms * 4).toISOString(),
        genesis_hash: computeGenesisHash(
          repo.canonicalRoot,
          typed.base_revision,
          typed.seed_patches.map(/** @param {{artifact_hash:string}} s */ (s) => s.artifact_hash),
        ),
      });
      if (outcome.status === 'conflict') {
        return {
          body: taskFailure('TASK_CONFLICT', 'task identity already exists with a different TaskSpec hash', requestId),
          isError: true,
        };
      }
      if (outcome.status === 'created') {
        // Plan §6: the isolated clone is part of task creation. A rejection
        // (submodule/LFS/symlink/special file) fails the whole creation and
        // the task record is marked failed with the rejection as evidence.
        try {
          const clone = createIsolatedClone({
            tasksDir,
            taskId: outcome.task.task_id,
            canonicalRoot: repo.canonicalRoot,
            baseRevision: typed.base_revision,
            seedPatches,
          });
          const seal = ledger.sealSnapshot(outcome.task.task_id, clone.snapshotHash);
          if (seal.status === 'conflict') {
            return { body: taskFailure('TASK_CONFLICT', 'snapshot seal conflict', requestId), isError: true };
          }
          if (commandBinding !== null) {
            const artifactsDir = join(tasksDir, outcome.task.task_id, 'artifacts');
            mkdirSync(artifactsDir, { recursive: true });
            writeFileSync(
              join(artifactsDir, 'resolved-commands.json'),
              JSON.stringify({ policy_hash: commandBinding.policyHash, commands: commandBinding.resolved }, null, 2),
              'utf8',
            );
            ledger.sealCommandPolicy(outcome.task.task_id, {
              policy_hash: commandBinding.policyHash,
              resolved: commandBinding.resolved,
            });
          }
          outcome.task = /** @type {Record<string, any>} */ (ledger.getTask(outcome.task.task_id));
        } catch (error) {
          if (error instanceof CloneRejection) {
            ledger.transitionState(outcome.task.task_id, {
              to: 'failed',
              payload: { terminal_reason: 'CLONE_REJECTED', clone_rejection: error.reason },
            });
            const code = error.reason === 'SEED_PATCH_INVALID' ? 'SEED_ARTIFACT_INVALID' : 'TASK_SPEC_INVALID';
            return {
              body: taskFailure(code, `isolated clone rejected: ${error.reason} — ${error.message}`, requestId),
              isError: true,
            };
          }
          throw error;
        }
      }
      return {
        body: {
          status: outcome.status,
          request_id: requestId,
          ...taskView(outcome.task, { next_action: 'run' }),
        },
        isError: false,
      };
    },

    /** @param {Record<string, unknown>} input */
    taskStatus(input) {
      const requestId = randomUUID();
      const taskId = typeof input?.task_id === 'string' ? input.task_id : null;
      const task = taskId ? ledger.getTask(taskId) : null;
      if (!task) {
        return { body: taskFailure('TASK_NOT_FOUND', 'unknown task_id', requestId), isError: true };
      }
      const tip = ledger.journalTip(task.task_id);
      // A blocked task's control-point descriptor must be recoverable from
      // the status view: the run response carried it at block time, but a
      // coordinator resuming after a restart has only status left (§13 —
      // bounded metadata, never patch content).
      /** @type {Record<string, unknown> | undefined} */
      let controlPoint;
      if (task.state === 'blocked' && task.blocked_reason === 'TEST_MODIFICATION_APPROVAL_REQUIRED') {
        const pendingPath = join(tasksDir, /** @type {string} */ (task.task_id), 'artifacts', 'pending-patch.json');
        if (existsSync(pendingPath)) {
          try {
            const pending = /** @type {{test_files_touched?: string[]}} */ (JSON.parse(readFileSync(pendingPath, 'utf8')));
            controlPoint = { type: 'test_modification', files: pending.test_files_touched ?? [] };
          } catch { /* descriptor unavailable; blocked_reason still guides */ }
        }
      } else if (task.state === 'blocked' && task.blocked_reason === 'SCOPE_APPROVAL_REQUIRED') {
        const scopeEntry = ledger.recentJournal(/** @type {string} */ (task.task_id), 16).find((entry) => {
          try {
            return JSON.parse(/** @type {string} */ (entry.payload_json))?.payload?.requested_scope !== undefined;
          } catch {
            return false;
          }
        });
        if (scopeEntry !== undefined) {
          const requested = JSON.parse(/** @type {string} */ (scopeEntry.payload_json)).payload.requested_scope;
          controlPoint = { type: 'scope_approval', requested_scope: requested };
        }
      }
      return {
        body: {
          status: 'completed',
          request_id: requestId,
          ...taskView(task, {
            journal_seq: tip.seq,
            checkpoint_consistent: ledger.verifyCheckpoint(task.task_id),
            ...(controlPoint !== undefined ? { control_point: controlPoint } : {}),
          }),
        },
        isError: false,
      };
    },

    /** @param {Record<string, unknown>} input */
    taskCancel(input) {
      const requestId = randomUUID();
      const taskId = typeof input?.task_id === 'string' ? input.task_id : null;
      const task = taskId ? ledger.getTask(taskId) : null;
      if (!task) {
        return { body: taskFailure('TASK_NOT_FOUND', 'unknown task_id', requestId), isError: true };
      }
      if (typeof input?.expected_checkpoint === 'string' && input.expected_checkpoint !== task.current_checkpoint) {
        return {
          body: taskFailure('STALE_CHECKPOINT', 'expected_checkpoint does not match the current checkpoint', requestId),
          isError: true,
        };
      }
      if (task.state === 'cancelled') {
        // Cancel is idempotent: retrying a cancelled task is a no-op, never
        // an error (plan §13 — TASK_CANCELLED is not auto-retried).
        return { body: { status: 'completed', request_id: requestId, ...taskView(task) }, isError: false };
      }
      const transition = ledger.transitionState(task.task_id, {
        to: 'cancelled',
        terminalReason: 'TASK_CANCELLED',
        payload: { requested_by: 'codex' },
      });
      if (transition.status !== 'transitioned') {
        return {
          body: taskFailure('STALE_STATE', `task is already terminal: ${transition.state}`, requestId),
          isError: true,
        };
      }
      return { body: { status: 'completed', request_id: requestId, ...taskView(transition.task) }, isError: false };
    },

    /**
     * Control-point resolution (plan §4.3): request_changes resumes with
     * coordinator feedback and an optional spec revision; the two approve_*
     * decisions resolve blocked tasks. Every path re-validates fail-closed
     * and journals a continue_decision the resume prompt is built from.
     * @param {Record<string, unknown>} input
     */
    continueTask(input) {
      const requestId = randomUUID();
      const taskId = typeof input?.task_id === 'string' ? input.task_id : null;
      const task = taskId ? ledger.getTask(taskId) : null;
      if (!task) {
        return { body: taskFailure('TASK_NOT_FOUND', 'unknown task_id', requestId), isError: true };
      }
      const id = /** @type {string} */ (task.task_id);
      if (typeof input?.expected_checkpoint === 'string' && input.expected_checkpoint !== task.current_checkpoint) {
        return {
          body: taskFailure('STALE_CHECKPOINT', 'expected_checkpoint does not match the current checkpoint', requestId),
          isError: true,
        };
      }
      const decision = typeof input?.decision === 'string' ? input.decision : '';
      if (!['request_changes', 'approve_test_modification', 'reject_test_modification', 'approve_scope', 'resume', 'retry'].includes(decision)) {
        return { body: taskFailure('TASK_SPEC_INVALID', `unknown decision: ${decision}`, requestId), isError: true };
      }
      const feedbackRaw = Array.isArray(input?.feedback) ? input.feedback.slice(0, 16) : [];
      /** @type {Array<string | {id?: string, type?: string, summary: string, artifact_hash?: string}>} */
      const feedback = [];
      for (const entry of feedbackRaw) {
        if (typeof entry === 'string' && entry.length > 0) {
          feedback.push(entry);
          continue;
        }
        if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
          // Plan §4.4 structured feedback: summary is mandatory; id/type/
          // artifact_hash are optional bindings Codex uses to point at
          // evidence. Unknown keys are rejected by the input schema.
          const record = /** @type {Record<string, unknown>} */ (entry);
          if (typeof record.summary !== 'string' || record.summary.length === 0) {
            return { body: taskFailure('TASK_SPEC_INVALID', 'feedback objects require a non-empty summary', requestId), isError: true };
          }
          /** @type {{id?: string, type?: string, summary: string, artifact_hash?: string}} */
          const item = {};
          if (record.id !== undefined) {
            if (typeof record.id !== 'string' || record.id.length === 0) {
              return { body: taskFailure('TASK_SPEC_INVALID', 'feedback id must be a non-empty string', requestId), isError: true };
            }
            item.id = record.id;
          }
          if (record.type !== undefined) {
            if (typeof record.type !== 'string' || record.type.length === 0) {
              return { body: taskFailure('TASK_SPEC_INVALID', 'feedback type must be a non-empty string', requestId), isError: true };
            }
            item.type = record.type;
          }
          item.summary = record.summary;
          if (record.artifact_hash !== undefined) {
            if (typeof record.artifact_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.artifact_hash)) {
              return { body: taskFailure('TASK_SPEC_INVALID', 'feedback artifact_hash must be a sha256: hex digest', requestId), isError: true };
            }
            item.artifact_hash = record.artifact_hash;
          }
          feedback.push(item);
          continue;
        }
        return { body: taskFailure('TASK_SPEC_INVALID', 'feedback items must be non-empty strings or objects with a summary', requestId), isError: true };
      }

      // --- optional spec revision (request_changes / approve_scope) ----
      const currentSpec = JSON.parse(/** @type {string} */ (task.task_spec_json));
      /** @type {{spec: Record<string, any>, hash: string} | null} */
      let revised = null;
      if (input?.revised_spec !== undefined) {
        if (!input.revised_spec || typeof input.revised_spec !== 'object' || Array.isArray(input.revised_spec)) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'revised_spec must be an object', requestId), isError: true };
        }
        if ('schema_version' in input.revised_spec || 'spec_revision' in input.revised_spec) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'schema_version and spec_revision are server-managed', requestId), isError: true };
        }
        const spec = { ...input.revised_spec, schema_version: 1, spec_revision: Number(task.spec_revision) + 1 };
        const validation = validateTaskSpec(spec);
        if (!validation.valid) {
          const reasons = validation.errors.map((e) => `${e.instance_path}: ${e.message}`).join('; ');
          return { body: taskFailure('TASK_SPEC_INVALID', `revised TaskSpec validation failed: ${reasons}`, requestId), isError: true };
        }
        // Identity and seed binding are immutable across revisions: a new
        // identity is a new task, and seeds are already applied + sealed.
        for (const field of ['task_key', 'workspace_root', 'base_revision', 'profile', 'seed_patches']) {
          if (JSON.stringify(/** @type {Record<string, any>} */ (spec)[field]) !== JSON.stringify(currentSpec[field])) {
            return { body: taskFailure('TASK_SPEC_INVALID', `${field} is immutable across spec revisions`, requestId), isError: true };
          }
        }
        const typed = /** @type {Record<string, any>} */ (spec);
        for (const pathSpec of [...typed.allowed_paths, ...typed.read_paths]) {
          const violation = protectedPathViolation(pathSpec);
          if (violation) {
            return { body: taskFailure('TASK_SPEC_INVALID', `revised path "${pathSpec}" ${violation}`, requestId), isError: true };
          }
        }
        // The revised write scope must not collide with other active tasks.
        const workspaceIdentityHash = /** @type {string} */ (task.workspace_identity_hash);
        for (const other of ledger.listActiveTasksByWorkspace(workspaceIdentityHash)) {
          if (other.task_id === id) continue;
          let otherAllowed = /** @type {string[]} */ ([]);
          try {
            otherAllowed = JSON.parse(/** @type {string} */ (other.task_spec_json)).allowed_paths ?? [];
          } catch { /* no overlap info */ }
          if (typed.allowed_paths.length > 0 && otherAllowed.length > 0 && writeScopesOverlap(typed.allowed_paths, otherAllowed)) {
            return {
              body: taskFailure('TASK_SCOPE_CONFLICT', `revised allowed_paths intersect active task ${other.task_id}`, requestId),
              isError: true,
            };
          }
        }
        revised = { spec: typed, hash: hashDomain(DOMAIN_TASK_SPEC, typed) };
      }

      // Command re-binding (plan §16 recovery): a revision carrying
      // command_ids re-resolves them against the LIVE workspace policy.
      // This is the explicit re-authorization that clears a VERSION_DRIFT
      // command_policy block — without it the frozen artifact could never
      // catch up with a legitimately changed policy file.
      /** @type {{policyHash:string, resolved:Array<{command_id:string, definition:Record<string, any>, command_definition_hash:string}>} | null} */
      let revisedCommandBinding = null;
      if (revised !== null && revised.spec.command_ids.length > 0) {
        const repo = verifyWorkspaceRepo(revised.spec.workspace_root, revised.spec.base_revision);
        if (!repo.ok) {
          return { body: taskFailure(repo.code, repo.message, requestId), isError: true };
        }
        const policy = loadCommandPolicy(repo.canonicalRoot);
        if (!policy.ok) {
          return { body: taskFailure(policy.code, policy.message, requestId), isError: true };
        }
        const resolution = resolveTaskCommands(policy.policy, revised.spec.command_ids);
        if ('error' in resolution) {
          return { body: taskFailure('TASK_SPEC_INVALID', resolution.error, requestId), isError: true };
        }
        revisedCommandBinding = { policyHash: policy.policyHash, resolved: resolution.resolved };
      }

      /** Apply the queued spec revision, mapping ledger conflicts. */
      const applyRevision = () => {
        if (revised === null) return null;
        const outcome = ledger.reviseTaskSpec(id, {
          spec_revision: revised.spec.spec_revision,
          task_spec_hash: revised.hash,
          task_spec: revised.spec,
        });
        if (outcome.status !== 'revised') return outcome;
        if (revisedCommandBinding !== null) {
          const artifactsDir = join(tasksDir, id, 'artifacts');
          mkdirSync(artifactsDir, { recursive: true });
          writeFileSync(
            join(artifactsDir, 'resolved-commands.json'),
            JSON.stringify({ policy_hash: revisedCommandBinding.policyHash, commands: revisedCommandBinding.resolved }, null, 2),
          );
        }
        return null;
      };

      // --- resume: interrupted → running, gated on zero residual -------
      // Plan §4.4: an interrupted task may only resume once there is
      // evidence nothing survived the crash. The scan is live (not
      // boot-cached) so the evidence reflects this exact moment; the
      // journal records what was observed.
      if (decision === 'resume') {
        if (revised !== null || feedback.length > 0) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'resume takes neither feedback nor a revised_spec', requestId), isError: true };
        }
        if (task.state !== 'interrupted') {
          return { body: taskFailure('STALE_STATE', `resume requires an interrupted task, current state: ${task.state}`, requestId), isError: true };
        }
        const residual = residualProcessScanner(tasksDir);
        if (residual !== 0) {
          return {
            body: taskFailure(
              'RESIDUAL_PROCESSES',
              residual === -1
                ? 'residual process evidence unavailable; resume refused (fail-closed)'
                : `${residual} residual process(es) still reference the managed task area`,
              requestId,
            ),
            isError: true,
          };
        }
        const transition = ledger.transitionState(id, {
          to: 'running',
          from: ['interrupted'],
          kind: 'continue_decision',
          payload: { decision, residual_processes: 0 },
        });
        if (transition.status !== 'transitioned') {
          return { body: taskFailure('STALE_STATE', `task left interrupted concurrently: ${transition.status}`, requestId), isError: true };
        }
        return { body: { status: 'completed', request_id: requestId, ...taskView(transition.task) }, isError: false };
      }

      // --- retry: failed → running, only for retryable terminal reasons --
      if (decision === 'retry') {
        if (revised !== null || feedback.length > 0) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'retry takes neither feedback nor a revised_spec', requestId), isError: true };
        }
        if (task.state !== 'failed') {
          return { body: taskFailure('STALE_STATE', `retry requires a failed task, current state: ${task.state}`, requestId), isError: true };
        }
        const reason = /** @type {string | null} */ (task.terminal_reason);
        if (reason === null || !RETRYABLE_TERMINAL_REASONS.includes(reason)) {
          return {
            body: taskFailure(
              'TASK_SPEC_INVALID',
              `terminal_reason ${reason ?? 'null'} is not retryable; recreate the task with a clarified spec or abandon it`,
              requestId,
            ),
            isError: true,
          };
        }
        const transition = ledger.transitionState(id, {
          to: 'running',
          from: ['failed'],
          kind: 'continue_decision',
          payload: { decision, retried_terminal_reason: reason },
        });
        if (transition.status !== 'transitioned') {
          return { body: taskFailure('STALE_STATE', `task left failed concurrently: ${transition.status}`, requestId), isError: true };
        }
        return { body: { status: 'completed', request_id: requestId, ...taskView(transition.task) }, isError: false };
      }

      if (decision === 'approve_test_modification') {
        if (revised !== null) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'approve_test_modification does not take a revised_spec', requestId), isError: true };
        }
        // The decision must bind to the control point it resolves: a bare
        // state check would let a stale pending artifact "resolve" (or
        // commit!) an unrelated BUDGET_EXHAUSTED/VERSION_DRIFT block.
        if (task.state !== 'blocked' || task.blocked_reason !== 'TEST_MODIFICATION_APPROVAL_REQUIRED') {
          return { body: taskFailure('STALE_STATE', `no test-modification control point to approve from state: ${task.state} (${task.blocked_reason ?? 'no blocked_reason'})`, requestId), isError: true };
        }
        const pendingPath = join(tasksDir, id, 'artifacts', 'pending-patch.json');
        if (!existsSync(pendingPath)) {
          return { body: taskFailure('TASK_CONFLICT', 'task is blocked without a pending patch approval', requestId), isError: true };
        }
        const pending = JSON.parse(readFileSync(pendingPath, 'utf8'));
        let committed;
        try {
          committed = commitApprovedPatch({ ledger, task, cloneDir: join(tasksDir, id, 'clone'), batch: pending.batch });
        } catch (error) {
          if (error instanceof PatchCommitError) {
            return { body: taskFailure(error.code, `approved patch no longer commits: ${error.message}`, requestId), isError: true };
          }
          throw error;
        }
        rmSync(pendingPath, { force: true });
        ledger.transitionState(id, {
          to: 'running',
          from: ['blocked'],
          kind: 'continue_decision',
          payload: {
            decision,
            patch_result: committed.action_result,
            checkpoint: committed.checkpoint,
          },
        });
        return {
          body: {
            status: 'completed',
            request_id: requestId,
            ...taskView(/** @type {Record<string, any>} */ (ledger.getTask(id)), {
              next_action: 'run',
              committed_patch: { changed_files: committed.changed_files, patch_hash: committed.patch_hash },
            }),
          },
          isError: false,
        };
      }

      if (decision === 'reject_test_modification') {
        // §4.4 reject path: drop the pending artifact unapplied, inject
        // the rejection reasons into the resume brief, back to running.
        if (revised !== null) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'reject_test_modification does not take a revised_spec', requestId), isError: true };
        }
        if (task.state !== 'blocked' || task.blocked_reason !== 'TEST_MODIFICATION_APPROVAL_REQUIRED') {
          return { body: taskFailure('STALE_STATE', `no test-modification control point to reject from state: ${task.state} (${task.blocked_reason ?? 'no blocked_reason'})`, requestId), isError: true };
        }
        const pendingPath = join(tasksDir, id, 'artifacts', 'pending-patch.json');
        if (!existsSync(pendingPath)) {
          return { body: taskFailure('TASK_CONFLICT', 'task is blocked without a pending patch approval', requestId), isError: true };
        }
        if (feedback.length === 0) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'reject_test_modification requires the rejection reasons as feedback', requestId), isError: true };
        }
        rmSync(pendingPath, { force: true });
        ledger.transitionState(id, {
          to: 'running',
          from: ['blocked'],
          kind: 'continue_decision',
          payload: { decision, feedback },
        });
        return {
          body: { status: 'completed', request_id: requestId, ...taskView(/** @type {Record<string, any>} */ (ledger.getTask(id)), { next_action: 'run' }) },
          isError: false,
        };
      }

      if (decision === 'approve_scope') {
        if (task.state !== 'blocked' || task.blocked_reason !== 'SCOPE_APPROVAL_REQUIRED') {
          return { body: taskFailure('STALE_STATE', `approve_scope requires a scope control point, got: ${task.state} (${task.blocked_reason ?? 'no blocked_reason'})`, requestId), isError: true };
        }
        if (revised === null) {
          return { body: taskFailure('TASK_SPEC_INVALID', 'approve_scope requires a revised_spec with the widened paths', requestId), isError: true };
        }
        const conflict = applyRevision();
        if (conflict !== null) {
          return { body: taskFailure(conflict.code ?? 'TASK_CONFLICT', 'spec revision conflict', requestId), isError: true };
        }
        ledger.transitionState(id, {
          to: 'running',
          from: ['blocked'],
          kind: 'continue_decision',
          payload: {
            decision,
            feedback,
            ...(revisedCommandBinding !== null ? { command_policy_hash: revisedCommandBinding.policyHash } : {}),
          },
        });
        return {
          body: { status: 'completed', request_id: requestId, ...taskView(/** @type {Record<string, any>} */ (ledger.getTask(id)), { next_action: 'run' }) },
          isError: false,
        };
      }

      // request_changes: awaiting_review (or blocked) → running with feedback.
      if (!['awaiting_review', 'blocked'].includes(task.state)) {
        return { body: taskFailure('STALE_STATE', `request_changes requires awaiting_review or blocked, got: ${task.state}`, requestId), isError: true };
      }
      // Feedback is mandatory for a review rejection; a blocked task may
      // instead be resumed by a bare spec revision (plan §4.4 — the
      // revised_task_spec carrier resolves BUDGET_EXHAUSTED and other
      // authorization/budget boundary changes without prose feedback).
      if (feedback.length === 0 && (revised === null || task.state === 'awaiting_review')) {
        return { body: taskFailure('TASK_SPEC_INVALID', 'request_changes requires at least one feedback item', requestId), isError: true };
      }
      const conflict = applyRevision();
      if (conflict !== null) {
        return { body: taskFailure(conflict.code ?? 'TASK_CONFLICT', 'spec revision conflict', requestId), isError: true };
      }
      ledger.transitionState(id, {
        to: 'running',
        from: ['awaiting_review', 'blocked'],
        kind: 'continue_decision',
        payload: {
          decision,
          feedback,
          ...(revisedCommandBinding !== null ? { command_policy_hash: revisedCommandBinding.policyHash } : {}),
        },
      });
      return {
        body: { status: 'completed', request_id: requestId, ...taskView(/** @type {Record<string, any>} */ (ledger.getTask(id)), { next_action: 'run' }) },
        isError: false,
      };
    },

    /**
     * Run to the next control point (plan §4.3). Never a background agent:
     * the loop stops at review, block, budget, failure or the per-call turn
     * cap and reports which.
     * @param {Record<string, unknown>} input
     * @param {{signal?: AbortSignal}} [context]
     */
    async runTask(input, context = {}) {
      const requestId = randomUUID();
      const requestedId = typeof input?.task_id === 'string' ? input.task_id : null;
      const task = requestedId ? ledger.getTask(requestedId) : null;
      if (!task) {
        return { body: taskFailure('TASK_NOT_FOUND', 'unknown task_id', requestId), isError: true };
      }
      const taskId = /** @type {string} */ (task.task_id);
      if (typeof input?.expected_checkpoint === 'string' && input.expected_checkpoint !== task.current_checkpoint) {
        return {
          body: taskFailure('STALE_CHECKPOINT', 'expected_checkpoint does not match the current checkpoint', requestId),
          isError: true,
        };
      }
      // Plan §4.4: interrupted and failed tasks do NOT resume implicitly —
      // they require an explicit Codex decision (resume with zero-residual
      // evidence / retry for retryable terminal reasons) via continue.
      if (task.state === 'interrupted' || task.state === 'failed') {
        return {
          body: taskFailure(
            'STALE_STATE',
            `task is ${task.state}; resume it via claude_task_continue decision=${task.state === 'interrupted' ? 'resume' : 'retry'} first`,
            requestId,
          ),
          isError: true,
        };
      }
      const runnableStates = ['created', 'running'];
      if (!runnableStates.includes(task.state)) {
        return {
          body: taskFailure('STALE_STATE', `task cannot run from state: ${task.state}`, requestId),
          isError: true,
        };
      }
      if (typeof modelFactory !== 'function') {
        return { body: taskFailure('MODEL_UNAVAILABLE', 'no turn model is configured on this bridge', requestId), isError: true };
      }
      const spec = JSON.parse(/** @type {string} */ (task.task_spec_json));
      // Plan §16 binding-drift sweep: sandbox qualification and frozen
      // command policy are re-verified before any execution; drift blocks
      // the task (VERSION_DRIFT) instead of running on stale bindings.
      const drift = detectVersionDrift({ spec, taskId, tasksDir });
      if (drift !== null) {
        return blockOnVersionDrift(taskId, requestId, drift);
      }
      // model_policy executable binding (plan §2.1/§16): a declared identity
      // must match the CURRENT executable. Drift blocks the task with
      // VERSION_DRIFT; an unverifiable identity (no resolver wired) is not
      // drift evidence and fails closed as MODEL_UNAVAILABLE.
      const declaredIdentity = /** @type {string | undefined} */ (spec.model_policy?.claude_executable_identity);
      if (declaredIdentity !== undefined) {
        const currentIdentity = typeof claudeExecutableIdentity === 'function'
          ? await claudeExecutableIdentity().catch(() => null)
          : null;
        if (currentIdentity === null) {
          return { body: taskFailure('MODEL_UNAVAILABLE', 'claude executable identity cannot be verified for this model_policy', requestId), isError: true };
        }
        if (currentIdentity !== declaredIdentity) {
          return blockOnVersionDrift(taskId, requestId, {
            signal: 'claude_executable',
            message: 'claude executable drifted from the TaskSpec model_policy identity',
          });
        }
      }
      const invokeModel = await modelFactory({ task, spec, signal: context.signal });
      if (invokeModel === null) {
        return { body: taskFailure('MODEL_UNAVAILABLE', 'turn model capability is unavailable', requestId), isError: true };
      }

      // Tasks created before M1 (or after data loss) may lack a clone;
      // provision it lazily under the same §6 rules — INCLUDING the seed
      // chain: a rebuilt clone without its seeds would silently diverge
      // from the snapshot sealed at creation. Seed artifacts are
      // re-verified against the workspace by hash; any failure closes.
      const cloneDir = resolve(tasksDir, taskId, 'clone');
      if (!existsSync(cloneDir)) {
        const repo = verifyWorkspaceRepo(spec.workspace_root, spec.base_revision);
        if (!repo.ok) {
          return { body: taskFailure(repo.code, repo.message, requestId), isError: true };
        }
        /** @type {Array<{artifact_hash:string, content:string}>} */
        const seedPatches = [];
        for (const seed of /** @type {Array<{artifact_hash:string, patch_path:string}>} */ (spec.seed_patches ?? [])) {
          const loaded = loadSeedPatch(repo.canonicalRoot, seed);
          if (!loaded.ok) {
            return { body: taskFailure('SEED_ARTIFACT_INVALID', `clone reprovision cannot re-verify seed: ${loaded.message}`, requestId), isError: true };
          }
          seedPatches.push({ artifact_hash: seed.artifact_hash, content: loaded.content });
        }
        const clone = createIsolatedClone({
          tasksDir,
          taskId,
          canonicalRoot: repo.canonicalRoot,
          baseRevision: spec.base_revision,
          seedPatches,
        });
        ledger.sealSnapshot(taskId, clone.snapshotHash);
      }

      if (task.state !== 'running') {
        ledger.transitionState(taskId, { to: 'running', from: runnableStates.filter((s) => s !== 'running') });
      }

      const maxTurns = Number.isSafeInteger(input?.max_turns)
        ? Math.min(Math.max(/** @type {number} */ (input.max_turns), 1), 1000)
        : 1000;
      // M4 capability gate: the patch_test command executor exists only
      // while a fresh sandbox qualification matches this host's backend
      // identity. Unqualified → undefined → commands reject disabled.
      let commandExecutor;
      if (spec.profile === 'patch_test') {
        const qualification = loadSandboxQualification(resolve(tasksDir, '..'));
        if (qualification.qualified) {
          commandExecutor = async (/** @type {Record<string, any>} */ invocation) => runRegisteredCommand(/** @type {any} */ ({
            ...invocation,
            sandboxProfile: buildSeatbeltProfile({
              cloneDir: invocation.cloneDir,
              homeDir: invocation.homeDir,
              writablePaths: /** @type {string[]} */ (invocation.definition.writable_paths ?? []),
            }),
          }));
        }
      }
      try {
        const outcome = await runTurnLoop({
          ledger,
          task: /** @type {Record<string, any>} */ (ledger.getTask(taskId)),
          cloneDir,
          invokeModel,
          signal: context.signal,
          maxTurnsThisRun: maxTurns,
          commandExecutor,
        });
        const body = {
          status: 'completed',
          request_id: requestId,
          ...taskView(/** @type {Record<string, any>} */ (ledger.getTask(taskId)), {
            run_outcome: outcome.outcome,
            run_detail: outcome.detail,
          }),
        };
        return { body, isError: outcome.outcome === 'failed' };
      } catch (error) {
        const caught = /** @type {Record<string, any>} */ (error);
        if (context.signal?.aborted || caught?.name === 'AbortError') {
          // The task stays resumable; cancel remains an explicit Codex act.
          return { body: taskFailure('TASK_CANCELLED', 'run was cancelled', requestId), isError: true };
        }
        if (error instanceof ModelTurnError) {
          ledger.transitionState(taskId, {
            to: 'failed',
            payload: { terminal_reason: 'MODEL_INVOCATION_FAILED', model_error_code: error.code },
          });
          return {
            body: taskFailure('MODEL_UNAVAILABLE', `model invocation failed: ${error.code}`, requestId),
            isError: true,
          };
        }
        throw error;
      }
    },

    /** @param {Record<string, unknown>} input */
    taskResult(input) {
      const requestId = randomUUID();
      const taskId = typeof input?.task_id === 'string' ? input.task_id : null;
      const task = taskId ? ledger.getTask(taskId) : null;
      if (!task) {
        return { body: taskFailure('TASK_NOT_FOUND', 'unknown task_id', requestId), isError: true };
      }
      const tip = ledger.journalTip(task.task_id);
      /** @type {Record<string, any> | null} */
      let candidate = null;
      // The LATEST committed finish: a rework cycle (request_changes → run →
      // finish again) commits one finish per round, and only the newest
      // summary/acceptance_coverage describes the current candidate.
      // (reverse().find(): listActions is a fresh ASC-ordered array; the
      // tsconfig lib predates ES2023 findLast.)
      const finishRecord = ledger.listActions(task.task_id).reverse().find((action) => {
        try {
          return JSON.parse(/** @type {string} */ (action.result_json))?.type === 'finish';
        } catch {
          return false;
        }
      });
      if (finishRecord && task.profile === 'plan_only') {
        const finish = JSON.parse(/** @type {string} */ (finishRecord.result_json));
        candidate = {
          artifact_type: 'analysis_bundle_v1',
          task_id: task.task_id,
          task_key: task.task_key,
          task_spec_hash: task.task_spec_hash,
          spec_revision: task.spec_revision,
          base_revision: task.base_revision,
          checkpoint_hash: task.current_checkpoint,
          summary: finish.summary,
          acceptance_coverage: finish.acceptance_coverage,
          known_risks: finish.known_risks,
          usage: JSON.parse(/** @type {string} */ (task.budget_used)),
          journal_hash: tip.tip_hash,
        };
      }
      if (finishRecord && task.profile !== 'plan_only') {
        // Patch candidate: bind the cumulative candidate.patch artifact to
        // the checkpoint + manifest recorded at finish time (plan §7).
        const finish = JSON.parse(/** @type {string} */ (finishRecord.result_json));
        const candidatePatchPath = join(tasksDir, task.task_id, 'artifacts', 'candidate.patch');
        const manifestPath = join(tasksDir, task.task_id, 'artifacts', 'manifest.json');
        const patchText = existsSync(candidatePatchPath) ? readFileSync(candidatePatchPath, 'utf8') : '';
        // §8 test evidence: each recorded command action contributes its
        // evidence with the resulting checkpoint filled from the ledger row.
        const testEvidence = ledger.listActions(task.task_id)
          .map((action) => {
            try {
              const payload = JSON.parse(/** @type {string} */ (action.result_json));
              return payload?.type === 'run_registered_command'
                ? { ...payload.evidence, resulting_checkpoint_hash: action.resulting_checkpoint }
                : null;
            } catch {
              return null;
            }
          })
          .filter((entry) => entry !== null);
        candidate = {
          artifact_type: 'candidate_patch_v1',
          task_id: task.task_id,
          task_key: task.task_key,
          task_spec_hash: task.task_spec_hash,
          spec_revision: task.spec_revision,
          base_revision: task.base_revision,
          checkpoint_hash: task.current_checkpoint,
          patch: patchText,
          patch_hash: candidateArtifactHashFor(task),
          changed_file_manifest: existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {},
          changed_file_manifest_hash: task.changed_file_manifest_hash,
          test_evidence: testEvidence,
          summary: finish.summary,
          acceptance_coverage: finish.acceptance_coverage,
          known_risks: finish.known_risks,
          usage: JSON.parse(/** @type {string} */ (task.budget_used)),
          journal_hash: tip.tip_hash,
        };
      }
      return {
        body: {
          status: 'completed',
          request_id: requestId,
          ...taskView(task, {
            journal_hash: tip.tip_hash,
            candidate,
          }),
        },
        isError: false,
      };
    },

    /**
     * Terminal verdict on the current candidate (plan §4.5): accept or
     * abandon, exactly once, from awaiting_review, bound to BOTH the
     * current checkpoint and the candidate artifact hash. The decision is
     * an immutable journal event; the bridge never applies anything to
     * the main workspace either way.
     * @param {Record<string, unknown>} input
     */
    taskDecide(input) {
      const requestId = randomUUID();
      const taskId = typeof input?.task_id === 'string' ? input.task_id : null;
      const task = taskId ? ledger.getTask(taskId) : null;
      if (!task) {
        return { body: taskFailure('TASK_NOT_FOUND', 'unknown task_id', requestId), isError: true };
      }
      const id = /** @type {string} */ (task.task_id);
      if (typeof input?.expected_checkpoint !== 'string' || input.expected_checkpoint.length === 0) {
        return { body: taskFailure('TASK_SPEC_INVALID', 'expected_checkpoint is required', requestId), isError: true };
      }
      if (input.expected_checkpoint !== task.current_checkpoint) {
        return {
          body: taskFailure('STALE_CHECKPOINT', 'expected_checkpoint does not match the current checkpoint', requestId),
          isError: true,
        };
      }
      if (typeof input?.candidate_artifact_hash !== 'string' || input.candidate_artifact_hash.length === 0) {
        return { body: taskFailure('TASK_SPEC_INVALID', 'candidate_artifact_hash is required', requestId), isError: true };
      }
      const decision = typeof input?.decision === 'string' ? input.decision : '';
      if (decision !== 'accept' && decision !== 'abandon') {
        return { body: taskFailure('TASK_SPEC_INVALID', `decision must be accept or abandon, got: ${decision}`, requestId), isError: true };
      }
      if (task.state !== 'awaiting_review') {
        return {
          body: taskFailure('STALE_STATE', `decide requires awaiting_review, got: ${task.state}`, requestId),
          isError: true,
        };
      }
      const summary = typeof input?.summary === 'string' ? input.summary.slice(0, 2000) : '';
      const artifactHash = candidateArtifactHashFor(task);
      if (input.candidate_artifact_hash !== artifactHash) {
        return {
          body: taskFailure('TASK_CONFLICT', 'candidate_artifact_hash does not match the current candidate artifact', requestId),
          isError: true,
        };
      }
      const to = decision === 'accept' ? 'accepted' : 'abandoned';
      const transition = ledger.transitionState(id, {
        to,
        from: ['awaiting_review'],
        terminalReason: decision === 'accept' ? 'TASK_ACCEPTED' : 'TASK_ABANDONED',
        kind: 'task_decision',
        payload: { decision, summary, candidate_artifact_hash: artifactHash },
      });
      if (transition.status !== 'transitioned') {
        return {
          body: taskFailure('STALE_STATE', `decision lost a state race: task is ${transition.state}`, requestId),
          isError: true,
        };
      }
      return {
        body: { status: 'completed', request_id: requestId, ...taskView(/** @type {Record<string, any>} */ (transition.task)) },
        isError: false,
      };
    },
  };
}
