/**
 * R2 Turn Protocol driver loop (plan §5.3, §5.4, §5.5).
 *
 * Drives Claude through bounded batch turns inside the action loop. The
 * model never gets native tools: it emits one BatchV1 per turn, the gate
 * validates and executes it, and the structured results are injected back
 * as the next turn's feedback.
 *
 * Fail-closed rules enforced here:
 *   - Malformed output (unparseable or schema-invalid) executes nothing;
 *      the parse error is fed back. 3 consecutive or 6 cumulative malformed
 *      turns fail the task with MODEL_OUTPUT_INVALID (plan §5.4).
 *   - Any action validation failure rejects the whole batch: checkpoint
 *      unchanged, already-produced read/search results returned with the
 *      rejection reason, nothing journaled (plan §5.3).
 *   - finish is never self-reported: acceptance coverage must cover every
 *      TaskSpec AC and each claim must bind to a recorded action result
 *      hash (plan §5.5).
 *   - Batch replay is idempotent: a recorded (task_id, batch_id) returns
 *      its original results without re-executing actions; a diverging
 *      payload is ACTION_CONFLICT.
 *   - Turns, actions and malformed counters live in the ledger's
 *      budget_used, so a bridge restart resumes accounting exactly.
 *
 * The model is an injected async function — this module is deterministic
 * and testable with a fake Claude; the real adapter wiring lives in the
 * run-tool integration.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { executeGatedAction, isTestFilePath, isPathAuthorized } from './action-gate.mjs';
import { applyPatchTransaction } from './patch-transaction.mjs';
import { currentIndexTreeHash, renderCumulativePatch, renderSeededTaskDeltaPatch } from './task-workspace.mjs';
import { validateBatch, validateAction } from './schema/task-protocol.mjs';
import { hashDomain } from './schema/canonical.mjs';
import { TaskLedgerError, DOMAIN_TASK_CHANGED_MANIFEST } from './task-ledger.mjs';

export const DOMAIN_TURN_ACTION_RESULT = 'turn-action-result';
export const DOMAIN_TURN_BATCH_RESULT = 'turn-batch-result';
export const DOMAIN_TURN_BATCH_REQUEST = 'turn-batch-request';
export const DOMAIN_TASK_DELTA = 'task-delta-patch';
export const DOMAIN_FINAL_SNAPSHOT = 'seeded-final-snapshot';

/** Plan §5.4 malformed-output thresholds. */
export const MALFORMED_CONSECUTIVE_LIMIT = 3;
export const MALFORMED_TOTAL_LIMIT = 6;

/** Single model output above this size is truncated — i.e. malformed. */
export const MAX_MODEL_OUTPUT_BYTES = 262_144;

export const TURN_OUTCOMES = Object.freeze([
  'awaiting_review',
  'blocked',
  'failed',
  'budget_exhausted',
  'turn_cap_reached',
  'cancelled',
]);

/** Action types handled by the loop itself rather than the gate. */
const LOOP_CONTROL_TYPES = new Set(['finish', 'request_scope']);

/** Actions that must be the sole action of their batch (§5.3 atomicity). */
const SOLE_ACTION_TYPES = new Set(['finish', 'request_scope', 'apply_patch', 'run_registered_command']);
const PATCH_RECOVERY_CODES = new Set(['PATCH_PARSE_ERROR', 'PATCH_CONTEXT_MISMATCH']);

/** A model that repeats the same protocol failure is no longer making progress. */
export const REPEATED_PATCH_REJECTION_LIMIT = 3;
/** A cached read must not consume another turn while recovering a patch. */
export const REDUNDANT_READ_LIMIT = 2;
/** Working context is prompt state, not an unbounded source exfiltration channel. */
export const WORKING_CONTEXT_MAX_ENTRIES = 8;
export const WORKING_CONTEXT_MAX_BYTES = 131_072;

/**
 * Persist a seeded→final delta for a patch candidate. The baseline metadata
 * is created by `createIsolatedClone` inside the disposable task directory;
 * this function never reads or writes the user's workspace.
 * @param {{cloneDir:string, artifactsDir:string, baseRevision:string}} input
 * @returns {{seeded_tree_hash:string, seeded_snapshot_hash:string, seed_set_hash:string, final_tree_hash:string, final_snapshot_hash:string, task_delta_hash:string, task_delta_binding_hash:string, task_delta_path:string} | null}
 */
function persistSeededDeltaArtifact({ cloneDir, artifactsDir, baseRevision }) {
  const baselinePath = join(artifactsDir, 'seeded-baseline.json');
  if (!existsSync(baselinePath)) return null;
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch {
    throw new PatchCommitError('ACTION_INVALID', 'seeded baseline metadata is unreadable');
  }
  if (
    baseline.base_revision !== baseRevision
    || typeof baseline.seed_set_hash !== 'string'
    || typeof baseline.seeded_tree_hash !== 'string'
    || typeof baseline.seeded_snapshot_hash !== 'string'
  ) {
    throw new PatchCommitError('ACTION_INVALID', 'seeded baseline metadata does not match the task base');
  }
  const taskDeltaPatch = renderSeededTaskDeltaPatch(cloneDir, baseline.seeded_tree_hash);
  const finalTreeHash = currentIndexTreeHash(cloneDir);
  const taskDeltaHash = `sha256:${createHash('sha256').update(taskDeltaPatch).digest('hex')}`;
  const finalSnapshotHash = hashDomain(DOMAIN_FINAL_SNAPSHOT, {
    base_revision: baseRevision,
    seed_set_hash: baseline.seed_set_hash,
    seeded_tree_hash: baseline.seeded_tree_hash,
    seeded_snapshot_hash: baseline.seeded_snapshot_hash,
    final_tree_hash: finalTreeHash,
  });
  const taskDeltaBindingHash = hashDomain(DOMAIN_TASK_DELTA, {
    base_revision: baseRevision,
    seed_set_hash: baseline.seed_set_hash,
    seeded_tree_hash: baseline.seeded_tree_hash,
    seeded_snapshot_hash: baseline.seeded_snapshot_hash,
    final_tree_hash: finalTreeHash,
    final_snapshot_hash: finalSnapshotHash,
    task_delta_hash: taskDeltaHash,
  });
  const taskDeltaPath = 'artifacts/task-delta.patch';
  writeFileSync(join(dirname(artifactsDir), taskDeltaPath), taskDeltaPatch, 'utf8');
  writeFileSync(join(artifactsDir, 'task-delta.json'), JSON.stringify({
    schema_version: 1,
    base_revision: baseRevision,
    seed_artifact_hashes: baseline.seed_artifact_hashes ?? [],
    seed_set_hash: baseline.seed_set_hash,
    seeded_tree_hash: baseline.seeded_tree_hash,
    seeded_snapshot_hash: baseline.seeded_snapshot_hash,
    final_tree_hash: finalTreeHash,
    final_snapshot_hash: finalSnapshotHash,
    task_delta_path: taskDeltaPath,
    task_delta_hash: taskDeltaHash,
    task_delta_binding_hash: taskDeltaBindingHash,
  }, null, 2), 'utf8');
  return {
    seeded_tree_hash: baseline.seeded_tree_hash,
    seeded_snapshot_hash: baseline.seeded_snapshot_hash,
    seed_set_hash: baseline.seed_set_hash,
    final_tree_hash: finalTreeHash,
    final_snapshot_hash: finalSnapshotHash,
    task_delta_hash: taskDeltaHash,
    task_delta_binding_hash: taskDeltaBindingHash,
    task_delta_path: taskDeltaPath,
  };
}

/** Action types the gate may execute per profile (M2: patch profiles gain apply_patch). */
const PROFILE_GATE_TYPES = Object.freeze({
  plan_only: Object.freeze(['read', 'search']),
  patch_only: Object.freeze(['read', 'search', 'apply_patch']),
  patch_test: Object.freeze(['read', 'search', 'apply_patch']),
});

/**
 * The exact action contract for a profile, as one string per action
 * shape. Shared by the first-turn brief and every later injection: the
 * model is stateless, and a contract shown only on turn 1 is forgotten
 * by turn 2 (observed live: invented {path, content} patch arguments
 * and a made-up format enum value two turns later).
 * @param {string} profile @param {string[]} [commandIds]
 * @returns {string[]}
 */
function actionContract(profile, commandIds = []) {
  const lines = [
    'reply with exactly one JSON object (BatchV1), no prose:',
    '{"schema_version":1,"task_id":"<task_id>","batch_id":"bat_<unique>","expected_checkpoint":"<current_checkpoint>","actions":[...]}',
    'every action needs "action_id":"act_<unique>", "reason" and "schema_version":1',
    'batch_id and every action_id must be unique across the WHOLE TASK, never renumbered per turn — reusing one with different content is rejected',
    '{"type":"read","arguments":{"path","line_start?","line_end?"}}',
    '{"type":"search","arguments":{"query","is_regex"?,"paths"?,"max_results?"}}',
    '{"type":"finish","arguments":{"summary","acceptance_coverage":[{"criterion_id","evidence_hash"}],"known_risks":[]}} as the sole action of its batch;',
    'finish coverage must name every acceptance criterion and bind each claim to the evidence_hash of a prior action result',
  ];
  if (profile !== 'plan_only') {
    lines.push(
      '{"type":"apply_patch","arguments":{"format":"unified_diff","patch":"<full git-style unified diff>"}} as the sole action of its batch;',
      'apply_patch patch format is strict: the first line MUST be "diff --git a/<path> b/<path>", followed by "--- a/<path>", "+++ b/<path>", and one or more "@@" hunks; a bare ---/+++ fragment is invalid;',
      'minimal patch shape example (replace paths, line numbers, context and content with the actual file):',
      'diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n@@ -1,1 +1,1 @@\n-old\n+new',
      'patch targets must stay inside allowed_paths, match current file content exactly (zero-fuzz) and contain no binary/mode/submodule changes;',
      'modifying an existing test file pauses the task for coordinator approval (control point)',
    );
  }
  if (profile === 'patch_test') {
    lines.push(
      '{"type":"run_registered_command","arguments":{"command_id":"<id>"}} as the sole action of its batch;',
      `registered command_ids for this task: ${JSON.stringify(commandIds)}. Only these ids are accepted`,
    );
  }
  return lines;
}

/**
 * The protocol brief injected as the first turn's prompt. Deliberately
 * explicit: Claude sees no tool list, only this contract.
 * @param {Record<string, any>} spec @param {string} checkpoint
 * @param {{feedback?: Array<string | {id?: string, type?: string, summary: string, artifact_hash?: string}>, workingContext?: Array<Record<string, unknown>>}} [resume] - latest continue_decision payload
 */
export function buildInitialPrompt(spec, checkpoint, resume = {}) {
  const lines = [
    'You are executing a managed development task. You have NO native tools.',
    'Each turn, reply with exactly one BatchV1 JSON object:',
    ...actionContract(spec.profile, spec.command_ids ?? []),
    '',
    `task_id: ${spec.__task_id}`,
    `objective: ${spec.objective}`,
    `read_paths: ${JSON.stringify(spec.read_paths)}`,
    `allowed_paths: ${JSON.stringify(spec.allowed_paths ?? [])}`,
    `acceptance_criteria: ${JSON.stringify(spec.acceptance_criteria)}`,
    `current_checkpoint: ${checkpoint}`,
  ];
  if (Array.isArray(resume.feedback) && resume.feedback.length > 0) {
    lines.push('', 'coordinator feedback (request_changes) — address every point before finishing:');
    for (const item of resume.feedback) {
      // Structured items (plan §4.4) render with their bindings intact:
      // - [test_failure] FB-1: summary (evidence: sha256:...)
      if (typeof item === 'string') {
        lines.push(`- ${item}`);
      } else {
        const prefix = [item.type !== undefined ? `[${item.type}]` : null, item.id !== undefined ? `${item.id}:` : null]
          .filter(Boolean)
          .join(' ');
        const suffix = item.artifact_hash !== undefined ? ` (evidence: ${item.artifact_hash})` : '';
        lines.push(`- ${prefix !== '' ? `${prefix} ` : ''}${item.summary}${suffix}`);
      }
    }
  }
  if (Array.isArray(resume.workingContext) && resume.workingContext.length > 0) {
    lines.push('', 'working_context (successful reads from this task; unchanged files do not need to be read again):');
    lines.push(JSON.stringify(resume.workingContext));
  }
  return lines.join('\n');
}

/**
 * @param {Record<string, any>} budgetUsed
 */
function normalizeBudget(budgetUsed) {
  return {
    turns: Number(budgetUsed.turns ?? 0),
    actions: Number(budgetUsed.actions ?? 0),
    malformed_consecutive: Number(budgetUsed.malformed_consecutive ?? 0),
    malformed_total: Number(budgetUsed.malformed_total ?? 0),
    cost_usd: Number(budgetUsed.cost_usd ?? 0),
    wall_time_ms: Number(budgetUsed.wall_time_ms ?? 0),
  };
}

/**
 * Read the latest continue_decision journal entry and shape the resume
 * context: coordinator feedback goes into the brief; an approved patch
 * returns a prompt payload carrying the recorded patch result so the
 * model sees exactly what was committed on its behalf.
 * @param {import('./task-ledger.mjs').TaskLedger} ledger @param {string} taskId
 * @returns {{feedback?: Array<string | {id?: string, type?: string, summary: string, artifact_hash?: string}>, promptPayload?: Record<string, unknown>}}
 */
function resumeContext(ledger, taskId) {
  const decisionEntry = ledger.latestJournalOfKind(taskId, 'continue_decision');
  if (!decisionEntry) return {};
  try {
    const outer = JSON.parse(/** @type {string} */ (decisionEntry.payload_json));
    const payload = outer.payload ?? {};
    if (payload.decision === 'approve_test_modification' && payload.patch_result !== undefined) {
      return {
        promptPayload: {
          turn_results: [payload.patch_result],
          approved_control_point: 'test_modification',
          current_checkpoint: payload.checkpoint,
        },
      };
    }
    return { feedback: Array.isArray(payload.feedback) ? payload.feedback : [] };
  } catch {
    return {};
  }
}

/**
 * Run the turn loop until a control point (plan §4.3).
 * @param {object} input
 * @param {import('./task-ledger.mjs').TaskLedger} input.ledger
 * @param {Record<string, any>} input.task - ledger row; must be state 'running'
 * @param {string} input.cloneDir
 * @param {(turn: {prompt:string, turnIndex:number, signal?:AbortSignal}) => Promise<string | {text:string, usage?:Record<string, number | null>}>} input.invokeModel
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.maxTurnsThisRun] - run-tool invocation cap, distinct from the spec budget
 * @param {(inv: {cloneDir:string, homeDir:string, commandId:string, definition:Record<string, any>, commandDefinitionHash:string, inputCheckpointHash:string, expectedExecutableIdentity?:{realpath:string,sha256:string,size:number,qualification_id?:string}, timeoutMs?:number, signal?:AbortSignal}) => Promise<{evidence:Record<string, any>, stdout:string, stderr:string, scopeDiff:{changed:string[], created:string[], deleted:string[]}}>} [input.commandExecutor] - M3; patch_test only. Absent → run_registered_command is disabled (M4 qualifies the backend).
 * @returns {Promise<{outcome:string, state:string, detail:Record<string, unknown>}>}
 */
export async function runTurnLoop({ ledger, task, cloneDir, invokeModel, signal, maxTurnsThisRun = 1000, commandExecutor }) {
  const taskId = /** @type {string} */ (task.task_id);
  const spec = JSON.parse(/** @type {string} */ (task.task_spec_json));
  spec.__task_id = taskId;
  const budgets = spec.budgets;
  const readPaths = /** @type {string[]} */ (spec.read_paths);
  const gateTypes = new Set((/** @type {Record<string, readonly string[]>} */ (/** @type {unknown} */ (PROFILE_GATE_TYPES)))[task.profile] ?? []);
  const budget = normalizeBudget(JSON.parse(/** @type {string} */ (task.budget_used)));

  // M2: patch artifacts live beside the clone; the changed-file manifest
  // is the incremental state the checkpoint binds (plan §5.2/§7).
  const artifactsDir = join(dirname(cloneDir), 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });

  // Claude turns are intentionally stateless. Keep a bounded, reconstructible
  // read cache so a rejected patch can be corrected without making the model
  // spend another turn rediscovering unchanged source. The cache is rebuilt
  // from ledger action results after a bridge restart; it never widens the
  // task's read scope because every entry came from a gated read action.
  /** @type {Map<string, Record<string, unknown>>} */
  const workingContext = new Map();
  /** @param {Record<string, unknown>} result @param {string | null | undefined} resultHash */
  function rememberReadResult(result, resultHash) {
    if (typeof result.path !== 'string' || typeof result.content !== 'string') return;
    const key = `${result.path}:${String(result.line_start ?? 1)}:${String(result.line_end ?? '')}`;
    workingContext.delete(key);
    workingContext.set(key, {
      path: result.path,
      line_start: result.line_start,
      line_end: result.line_end,
      total_lines: result.total_lines,
      content: result.content,
      truncated: result.truncated === true,
      ...(typeof resultHash === 'string' ? { evidence_hash: resultHash } : {}),
    });
    while (workingContext.size > WORKING_CONTEXT_MAX_ENTRIES) {
      const oldest = workingContext.keys().next().value;
      if (typeof oldest === 'string') workingContext.delete(oldest);
      else break;
    }
  }
  function restoreWorkingContext() {
    for (const action of ledger.listActions(taskId)) {
      if (typeof action.result_json !== 'string') continue;
      try {
        const result = JSON.parse(action.result_json);
        rememberReadResult(result, action.result_hash);
      } catch {
        // A malformed historical result cannot be used as model context; the
        // hash-chain and action record remain authoritative.
      }
    }
  }
  /** @returns {Array<Record<string, unknown>>} */
  function promptWorkingContext() {
    const selected = [];
    let bytes = 0;
    for (const entry of Array.from(workingContext.values()).reverse()) {
      const serialized = JSON.stringify(entry);
      const entryBytes = Buffer.byteLength(serialized, 'utf8');
      if (selected.length > 0 && bytes + entryBytes > WORKING_CONTEXT_MAX_BYTES) continue;
      selected.push(entry);
      bytes += entryBytes;
      if (bytes >= WORKING_CONTEXT_MAX_BYTES) break;
    }
    return selected.reverse();
  }
  /** @param {Record<string, unknown>} args */
  function hasCachedRead(args) {
    if (typeof args.path !== 'string') return false;
    const lineStart = Number(args.line_start ?? 1);
    const requestedEnd = args.line_end === undefined ? null : Number(args.line_end);
    return Array.from(workingContext.values()).some((entry) => (
      entry.path === args.path
      && Number(entry.line_start ?? 1) <= lineStart
      && (requestedEnd === null
        ? Number(entry.line_end ?? -1) === Number(entry.total_lines ?? entry.line_end ?? -1)
        : Number(entry.line_end ?? entry.total_lines ?? -1) >= requestedEnd)
    ));
  }
  restoreWorkingContext();

  // Debug side-channel: every turn's outcome lands in turn-trace.jsonl.
  // This is deliberately NOT the hash-chained journal — plan §5.3 forbids
  // checkpoint advances for statically rejected batches, so those turns
  // leave no journal trace and the feedback loop would otherwise be a
  // black box (observed live: a model re-read the same file 14 times
  // across 30 turns with zero journal evidence of the rejected patch
  // attempts in between).
  const tracePath = join(artifactsDir, 'turn-trace.jsonl');
  let traceSeq = 0;
  /** @param {Record<string, unknown>} entry */
  function noteTurn(entry) {
    traceSeq += 1;
    appendFileSync(tracePath, `${JSON.stringify({ seq: traceSeq, at: new Date().toISOString(), turn: budget.turns, ...entry })}\n`, 'utf8');
  }
  const manifestPath = join(artifactsDir, 'manifest.json');
  /** @type {Record<string, string>} */
  const changedManifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : {};
  const patchContext = {
    allowedPaths: /** @type {string[]} */ (spec.allowed_paths ?? []),
    maxPatchBytes: Number(budgets.max_patch_bytes),
    maxChangedFiles: Number(budgets.max_changed_files),
    existingChangedFiles: Object.keys(changedManifest),
    isTestFile: isTestFilePath,
  };

  /** Persist the manifest artifact and return its domain hash. */
  function commitManifest() {
    writeFileSync(manifestPath, JSON.stringify(changedManifest), 'utf8');
    const entries = Object.keys(changedManifest).sort().map((path) => ({ path, content_hash: changedManifest[path] }));
    return hashDomain(DOMAIN_TASK_CHANGED_MANIFEST, entries);
  }

  /** @param {string[]} paths */
  function rehashIntoManifest(paths) {
    for (const path of paths) {
      changedManifest[path] = `sha256:${createHash('sha256').update(readFileSync(join(cloneDir, path))).digest('hex')}`;
    }
  }

  /**
   * M3 command path: validate, authorize against the frozen definitions
   * and execute through the injected backend. Manifest updates reflect
   * only writable_paths effects — the executor has already fail-closed
   * on any out-of-scope byte.
   * @param {Record<string, any>} action
   * @returns {Promise<{ok:true, result:Record<string, unknown>, commit:Record<string, unknown>} | {ok:false, rejection:{code:string,message:string}}>}
   */
  async function executeCommandAction(action) {
    if (task.profile !== 'patch_test' || typeof commandExecutor !== 'function') {
      return { ok: false, rejection: { code: 'ACTION_TYPE_DISABLED', message: 'run_registered_command is not enabled on this bridge (backend unqualified)' } };
    }
    const validation = validateAction(action);
    if (!validation.valid) {
      return { ok: false, rejection: { code: 'ACTION_INVALID', message: validation.errors.map((e) => `${e.instance_path}: ${e.message}`).join('; ') } };
    }
    const commandId = /** @type {string} */ (action.arguments.command_id);
    if (!/** @type {string[]} */ (spec.command_ids).includes(commandId)) {
      return { ok: false, rejection: { code: 'COMMAND_NOT_REGISTERED', message: `command_id is not in this task's command_ids: ${commandId}` } };
    }
    const resolvedPath = join(artifactsDir, 'resolved-commands.json');
    const resolved = existsSync(resolvedPath)
      ? /** @type {Array<{command_id:string, definition:Record<string, any>, command_definition_hash:string, executable_identity?:{realpath:string,sha256:string,size:number,qualification_id?:string}}>} */ (JSON.parse(readFileSync(resolvedPath, 'utf8')).commands)
      : [];
    const entry = resolved.find((candidate) => candidate.command_id === commandId);
    if (!entry) {
      return { ok: false, rejection: { code: 'COMMAND_NOT_REGISTERED', message: `no frozen definition for command_id: ${commandId}` } };
    }
    const executed = await commandExecutor({
      cloneDir,
      homeDir: join(artifactsDir, 'home'),
      commandId,
      definition: entry.definition,
      commandDefinitionHash: entry.command_definition_hash,
      expectedExecutableIdentity: entry.executable_identity,
      inputCheckpointHash: /** @type {string} */ (/** @type {Record<string, any>} */ (ledger.getTask(taskId)).current_checkpoint),
      timeoutMs: Math.max(1, Number(budgets.max_wall_time_ms) - budget.wall_time_ms),
      signal,
    });
    // Command wall time debits the task budget exactly like model time
    // (plan §4.2): max_wall_time_ms covers the whole task, and the
    // loop-top check can only fire between turns — without this debit a
    // command-heavy task would outrun its wall budget undetected.
    const commandWallMs = Number(executed.evidence?.duration_ms ?? 0);
    if (commandWallMs > 0) persistBudget({ wall_time_ms: budget.wall_time_ms + commandWallMs });
    for (const path of executed.scopeDiff.deleted) delete changedManifest[path];
    rehashIntoManifest([...executed.scopeDiff.changed, ...executed.scopeDiff.created]);
    const manifestHash = commitManifest();
    const result = {
      type: 'run_registered_command',
      command_id: commandId,
      evidence: executed.evidence,
      stdout: executed.stdout,
      stderr: executed.stderr,
    };
    return {
      ok: true,
      result,
      commit: {
        manifest_hash: manifestHash,
        command_id: commandId,
        command_definition_hash: entry.command_definition_hash,
        environment_hash: executed.evidence.environment_hash,
        exit_code: executed.evidence.exit_code,
        changed_files: [...executed.scopeDiff.changed, ...executed.scopeDiff.created, ...executed.scopeDiff.deleted],
      },
    };
  }


  /** @param {Record<string, unknown>} detail @param {string} outcome */
  function stop(outcome, detail) {
    noteTurn({ kind: 'run_stop', outcome, blocked_reason: detail.blocked_reason, terminal_reason: detail.terminal_reason, control_point: detail.control_point });
    return { outcome, state: /** @type {Record<string, any>} */ (ledger.getTask(taskId)).state, detail };
  }

  /**
   * Budget exhaustion is a control point (plan §4.3): the task BLOCKS
   * with reason BUDGET_EXHAUSTED and waits for Codex to either submit a
   * budget revision (revised_spec via claude_task_continue) or cancel —
   * it must not silently stay runnable, or the next run would burn the
   * same exhausted budget into an opaque loop.
   * @param {Record<string, unknown>} detail
   */
  function blockOnBudget(detail) {
    ledger.transitionState(taskId, {
      to: 'blocked',
      from: ['running'],
      blockedReason: 'BUDGET_EXHAUSTED',
      payload: { blocked_reason: 'BUDGET_EXHAUSTED', ...detail },
    });
    return stop('blocked', { blocked_reason: 'BUDGET_EXHAUSTED', ...detail });
  }

  /**
   * A repeated protocol rejection is different from ordinary budget
   * exhaustion: raising max_turns cannot repair a model that is emitting the
   * same invalid shape. Surface a resumable control point with the actual
   * trigger so Codex can revise the task or model policy deliberately.
   * @param {Record<string, unknown>} detail
   */
  function blockOnModelStuck(detail) {
    ledger.transitionState(taskId, {
      to: 'blocked',
      from: ['running'],
      blockedReason: 'MODEL_STUCK',
      payload: { blocked_reason: 'MODEL_STUCK', ...detail },
    });
    return stop('blocked', { blocked_reason: 'MODEL_STUCK', ...detail });
  }

  /** @param {Partial<typeof budget>} patch */
  function persistBudget(patch) {
    Object.assign(budget, patch);
    ledger.updateBudgetUsed(taskId, budget);
  }

  const resume = resumeContext(ledger, taskId);

  /** @type {Map<string, number>} */
  const rejectionCounts = new Map();
  /** @type {{code:string, count:number} | null} */
  let patchRecovery = null;
  let redundantReadCount = 0;

  // §2.2: every model invocation is a FRESH, stateless one-shot — context
  // lives only in the prompt. A bare results/error injection leaves the
  // model with no idea what the task is (observed live: the model read
  // the target file on turn 1, then request_scope'd on turn 2 claiming
  // "no task context received"). Every post-first-turn prompt therefore
  // re-carries the task brief alongside the payload.
  const taskBrief = {
    task_id: taskId,
    objective: spec.objective,
    profile: task.profile,
    read_paths: spec.read_paths,
    allowed_paths: spec.allowed_paths ?? [],
    acceptance_criteria: spec.acceptance_criteria,
    action_contract: actionContract(task.profile, /** @type {string[]} */ (spec.command_ids ?? [])),
  };
  /** @param {Record<string, unknown>} payload */
  function injectPrompt(payload) {
    noteTurn({
      kind: 'turn_feedback',
      turn_error: payload.turn_error ?? null,
      replayed: payload.replayed === true ? true : undefined,
      message: typeof payload.message === 'string' ? payload.message.slice(0, 300) : undefined,
    });
    const context = promptWorkingContext();
    return JSON.stringify({
      task: taskBrief,
      ...(context.length > 0 ? { working_context: context } : {}),
      ...payload,
    });
  }

  let prompt = resume.promptPayload
    ? injectPrompt({ ...resume.promptPayload, note: 'the control point was approved and your patch committed; continue the task per this brief' })
    : buildInitialPrompt(spec, task.current_checkpoint, { ...resume, workingContext: promptWorkingContext() });
  let turnsThisRun = 0;

  for (;;) {
    signal?.throwIfAborted();
    const current = /** @type {Record<string, any>} */ (ledger.getTask(taskId));

    // Cooperative cancellation (plan §4.1): claude_task_cancel is a
    // separate control call that lands while a turn is in flight. The
    // loop stops at the next turn boundary — no new model invocations,
    // no finish transition after the terminal state.
    if (current.state !== 'running') {
      return stop('cancelled', { state: current.state, terminal_reason: current.terminal_reason ?? null });
    }

    if (budget.turns >= budgets.max_turns) return blockOnBudget({ budget: 'max_turns', turns: budget.turns });
    if (budget.actions >= budgets.max_actions) return blockOnBudget({ budget: 'max_actions', actions: budget.actions });
    if (budget.cost_usd >= budgets.max_cost_usd) return blockOnBudget({ budget: 'max_cost_usd', cost_usd: budget.cost_usd });
    if (budget.wall_time_ms >= budgets.max_wall_time_ms) return blockOnBudget({ budget: 'max_wall_time_ms', wall_time_ms: budget.wall_time_ms });
    if (turnsThisRun >= maxTurnsThisRun) return stop('turn_cap_reached', { turns_this_run: turnsThisRun });

    const invocation = await invokeModel({ prompt, turnIndex: budget.turns, signal });
    // Fake models may answer with a bare string; the real adapter returns
    // text plus per-turn usage for budget accounting.
    const rawOutput = typeof invocation === 'string' ? invocation : invocation.text;
    const usage = typeof invocation === 'string' ? null : invocation.usage;
    turnsThisRun += 1;
    persistBudget({
      turns: budget.turns + 1,
      cost_usd: budget.cost_usd + (usage?.cost_usd ?? 0),
      wall_time_ms: budget.wall_time_ms + (usage?.duration_ms ?? 0),
    });

    // Cancellation lands during the model await: discard this turn's
    // output UNEXECUTED — no new actions, no patch writes, no finish
    // transition after the terminal state. (A command that already ran
    // still commits its evidence; cancellation takes effect at turn
    // boundaries.)
    if (/** @type {Record<string, any>} */ (ledger.getTask(taskId)).state !== 'running') {
      return stop('cancelled', { state: 'cancelled', discarded_turn: true });
    }

    // --- malformed handling (plan §5.4) -------------------------------
    /** @type {unknown} */
    let parsed = null;
    let malformedReason = null;
    if (Buffer.byteLength(rawOutput, 'utf8') > MAX_MODEL_OUTPUT_BYTES) {
      malformedReason = 'model output exceeds the length limit';
    } else {
      try {
        parsed = JSON.parse(rawOutput);
      } catch {
        malformedReason = 'output is not valid JSON';
      }
    }
    if (malformedReason === null) {
      const batchValidation = validateBatch(parsed);
      if (!batchValidation.valid) {
        malformedReason = `not a valid BatchV1: ${batchValidation.errors.map((e) => `${e.instance_path}: ${e.message}`).join('; ')}`;
      }
    }
    if (malformedReason !== null) {
      noteTurn({ kind: 'malformed', reason: malformedReason.slice(0, 300) });
      const malformedConsecutive = budget.malformed_consecutive + 1;
      const malformedTotal = budget.malformed_total + 1;
      persistBudget({ malformed_consecutive: malformedConsecutive, malformed_total: malformedTotal });
      if (malformedConsecutive >= MALFORMED_CONSECUTIVE_LIMIT || malformedTotal >= MALFORMED_TOTAL_LIMIT) {
        ledger.transitionState(taskId, {
          to: 'failed',
          payload: { terminal_reason: 'MODEL_OUTPUT_INVALID', malformed_consecutive: malformedConsecutive, malformed_total: malformedTotal },
        });
        return stop('failed', { terminal_reason: 'MODEL_OUTPUT_INVALID', malformed_consecutive: malformedConsecutive, malformed_total: malformedTotal });
      }
      prompt = injectPrompt({
        turn_error: 'MALFORMED_BATCH',
        message: malformedReason,
        malformed_consecutive: malformedConsecutive,
        malformed_total: malformedTotal,
        current_checkpoint: current.current_checkpoint,
      });
      continue;
    }
    persistBudget({ malformed_consecutive: 0 });

    const batch = /** @type {Record<string, any>} */ (parsed);
    noteTurn({
      kind: 'model_batch',
      batch_id: batch.batch_id,
      actions: batch.actions.map((/** @type {Record<string, any>} */ a) => `${a.action_id}:${a.type}`),
    });

    // --- batch replay idempotency (plan §5.3) -------------------------
    // Replay is checked BEFORE staleness: a genuine retry carries the
    // batch's original (now stale) checkpoint and must still return its
    // original results rather than a STALE_CHECKPOINT loop.
    const requestHash = hashDomain(DOMAIN_TURN_BATCH_REQUEST, batch);
    const existingBatch = ledger.getBatch(taskId, batch.batch_id);
    if (existingBatch) {
      if (existingBatch.request_hash !== requestHash) {
        prompt = injectPrompt({
          turn_error: 'ACTION_CONFLICT',
          message: `batch_id ${batch.batch_id} was already used with a different payload`,
          current_checkpoint: current.current_checkpoint,
        });
        continue;
      }
      prompt = injectPrompt({
        turn_results: JSON.parse(/** @type {string} */ (existingBatch.result_json)),
        replayed: true,
        current_checkpoint: existingBatch.resulting_checkpoint,
      });
      continue;
    }

    // --- optimistic concurrency (plan §5.3) ---------------------------
    if (batch.expected_checkpoint !== current.current_checkpoint) {
      prompt = injectPrompt({
        turn_error: 'STALE_CHECKPOINT',
        message: 'expected_checkpoint does not match; re-issue the batch with the current checkpoint',
        current_checkpoint: current.current_checkpoint,
      });
      continue;
    }

    // --- sole-action rule (finish / request_scope / apply_patch) ------
    // A patch-bearing batch must contain exactly one action: whole-batch
    // rejection with an unchanged checkpoint (§5.3) is only meaningful if
    // no sibling action can have consumed the pre-patch state.
    const soleActions = batch.actions.filter((/** @type {Record<string,any>} */ a) => SOLE_ACTION_TYPES.has(a.type));
    if (soleActions.length > 0 && batch.actions.length > 1) {
      prompt = injectPrompt({
        turn_error: 'BATCH_REJECTED',
        message: 'finish, request_scope, apply_patch and run_registered_command must each be the sole action of their batch',
        current_checkpoint: current.current_checkpoint,
      });
      continue;
    }
    const controlActions = batch.actions.filter((/** @type {Record<string,any>} */ a) => LOOP_CONTROL_TYPES.has(a.type));
    // --- action id pre-flight (plan §5.1/§13) -------------------------
    // (task_id, action_id) is unique for the task's lifetime. Models
    // naturally renumber ids per turn, so a diverging reuse MUST be an
    // action-level rejection fed back as turn context — never a crash
    // after the batch already executed. Identical id+payload replays of
    // PURE actions (read/search) are harmless; but a side-effecting
    // action (run_registered_command, apply_patch) replayed identically
    // would re-execute before the commit phase could return the recorded
    // result — running the same command twice. The batch-level replay
    // path above already covers genuine whole-batch retries, so any
    // side-effecting id reuse is rejected here.
    /** @type {string | null} */
    let conflictingActionId = null;
    for (const action of batch.actions) {
      const existing = ledger.getAction(taskId, /** @type {string} */ (action.action_id));
      if (existing === null) continue;
      const diverged = existing.request_hash !== hashDomain(DOMAIN_TURN_BATCH_REQUEST, action);
      if (diverged || action.type === 'run_registered_command' || action.type === 'apply_patch') {
        conflictingActionId = /** @type {string} */ (action.action_id);
        break;
      }
    }
    if (conflictingActionId !== null) {
      prompt = injectPrompt({
        turn_error: 'ACTION_CONFLICT',
        message: `action_id ${conflictingActionId} was already used in this task; issue a fresh action_id unique across the whole task (re-issuing a side-effecting action would execute it again)`,
        current_checkpoint: current.current_checkpoint,
      });
      continue;
    }

    // After a patch-format rejection the clone is unchanged and the latest
    // successful read is already in working_context. Reject an identical
    // read before it consumes an action/checkpoint, and stop after a second
    // such attempt rather than allowing an unproductive read → retry loop.
    if (patchRecovery !== null && batch.actions.length === 1 && batch.actions[0].type === 'read'
      && hasCachedRead(batch.actions[0].arguments)) {
      redundantReadCount += 1;
      const redundantMessage = 'the requested file window is already present in working_context and the failed patch did not change the clone; emit a new apply_patch with a full git-style diff instead of reading again';
      noteTurn({ kind: 'redundant_read', path: batch.actions[0].arguments.path, count: redundantReadCount });
      if (redundantReadCount >= REDUNDANT_READ_LIMIT) {
        return blockOnModelStuck({
          trigger: 'REDUNDANT_READ',
          rejection_code: patchRecovery.code,
          rejection_count: patchRecovery.count,
          redundant_read_count: redundantReadCount,
        });
      }
      prompt = injectPrompt({
        turn_error: 'REDUNDANT_READ',
        message: redundantMessage,
        recovery: {
          mode: 'patch_recovery',
          do_not_read_again: true,
          required_action: 'apply_patch',
          patch_rejection_code: patchRecovery.code,
          patch_rejection_count: patchRecovery.count,
        },
        current_checkpoint: current.current_checkpoint,
      });
      continue;
    }
    // --- validate + execute through the gate (plan §5.3) --------------
    /** @type {Array<Record<string, unknown>>} */
    const actionResults = [];
    /** @type {{files: import('./patch-transaction.mjs').FilePatch[], testFilesTouched: string[]} | null} */
    let patchPlan = null;
    let batchRejected = null;
    for (const action of batch.actions) {
      if (LOOP_CONTROL_TYPES.has(action.type)) continue;
      if (action.type === 'run_registered_command') {
        try {
          const commandOutcome = await executeCommandAction(action);
          if (!commandOutcome.ok) {
            batchRejected = { action_id: action.action_id, rejection: commandOutcome.rejection };
            actionResults.push({ action_id: action.action_id, ok: false, rejection: commandOutcome.rejection });
            break;
          }
          const resultHash = hashDomain(DOMAIN_TURN_ACTION_RESULT, { action_id: action.action_id, result: commandOutcome.result });
          actionResults.push({ action_id: action.action_id, ok: true, result: commandOutcome.result, result_hash: resultHash, command_commit: commandOutcome.commit });
        } catch (error) {
          const named = /** @type {{name?:string, code?:string, message?:string}} */ (error);
          if (named?.name === 'CommandExecutionError') {
            if (named.code === 'TASK_CANCELLED') throw error;
            if (named.code === 'COMMAND_SCOPE_VIOLATION') {
              // Fail-closed: out-of-scope writes are journaled as the
              // terminal reason; the result is never committed (§8).
              ledger.transitionState(taskId, {
                to: 'failed',
                payload: { terminal_reason: 'COMMAND_SCOPE_VIOLATION', message: named.message },
              });
              return stop('failed', { terminal_reason: 'COMMAND_SCOPE_VIOLATION', message: named.message });
            }
            if (named.code === 'COMMAND_EXECUTABLE_DRIFT') {
              ledger.transitionState(taskId, {
                to: 'blocked',
                from: ['running'],
                blockedReason: 'VERSION_DRIFT',
                payload: {
                  blocked_reason: 'VERSION_DRIFT',
                  signal: 'command_executable',
                  message: named.message,
                },
              });
              return stop('blocked', {
                blocked_reason: 'VERSION_DRIFT',
                signal: 'command_executable',
                message: named.message,
              });
            }
            if (named.code === 'SANDBOX_QUALIFICATION_DRIFT') {
              ledger.transitionState(taskId, {
                to: 'blocked',
                from: ['running'],
                blockedReason: 'VERSION_DRIFT',
                payload: {
                  blocked_reason: 'VERSION_DRIFT',
                  signal: 'sandbox_qualification',
                  message: named.message,
                },
              });
              return stop('blocked', {
                blocked_reason: 'VERSION_DRIFT',
                signal: 'sandbox_qualification',
                message: named.message,
              });
            }
            batchRejected = { action_id: action.action_id, rejection: { code: /** @type {string} */ (named.code), message: /** @type {string} */ (named.message) } };
            actionResults.push({ action_id: action.action_id, ok: false, rejection: { code: named.code, message: named.message } });
            break;
          }
          throw error;
        }
        continue;
      }
      const gated = executeGatedAction({ cloneDir, readPaths, action, enabledTypes: gateTypes, patchContext });
      if (!gated.ok) {
        batchRejected = { action_id: action.action_id, rejection: gated.rejection };
        actionResults.push({ action_id: action.action_id, ok: false, rejection: gated.rejection });
        break;
      }
      if (action.type === 'apply_patch') patchPlan = /** @type {any} */ (gated.plan);
      const resultHash = hashDomain(DOMAIN_TURN_ACTION_RESULT, { action_id: action.action_id, result: gated.result });
      actionResults.push({ action_id: action.action_id, ok: true, result: gated.result, result_hash: resultHash });
    }
    if (batchRejected !== null) {
      const rejectionCode = batchRejected.rejection.code;
      const rejectionCount = (rejectionCounts.get(rejectionCode) ?? 0) + 1;
      rejectionCounts.set(rejectionCode, rejectionCount);
      if (PATCH_RECOVERY_CODES.has(rejectionCode)) {
        patchRecovery = { code: rejectionCode, count: rejectionCount };
        if (rejectionCount >= REPEATED_PATCH_REJECTION_LIMIT) {
          return blockOnModelStuck({
            trigger: 'REPEATED_REJECTION',
            rejection_code: rejectionCode,
            rejection_count: rejectionCount,
          });
        }
      }
      const recovery = PATCH_RECOVERY_CODES.has(rejectionCode)
        ? {
          mode: 'patch_recovery',
          do_not_read_again: true,
          required_action: 'apply_patch',
          ...(rejectionCode === 'PATCH_PARSE_ERROR' ? {
            required_prefix: [
              'diff --git a/<path> b/<path>',
              '--- a/<path>',
              '+++ b/<path>',
              '@@ -oldStart,oldCount +newStart,newCount @@',
            ],
          } : {
            repair_hint: 'adjust the hunk line numbers/context to match the cached source; use the first-divergence detail in the rejection message',
          }),
          patch_rejection_code: rejectionCode,
          patch_rejection_count: rejectionCount,
        }
        : undefined;
      prompt = injectPrompt({
        turn_error: 'BATCH_REJECTED',
        message: `action ${batchRejected.action_id} rejected: ${batchRejected.rejection.code} — ${batchRejected.rejection.message}`,
        partial_results: actionResults,
        checkpoint_unchanged: true,
        current_checkpoint: current.current_checkpoint,
        ...(recovery !== undefined ? { recovery } : {}),
      });
      continue;
    }

    // --- apply_patch: control point, atomic write, manifest (plan §7) --
    if (patchPlan !== null) {
      const patchAction = /** @type {Record<string, any>} */ (batch.actions[0]);
      if (patchPlan.testFilesTouched.length > 0) {
        // §4.3 control point: pause BEFORE any byte is written. Nothing
        // is journaled; the pending batch is persisted for the approval
        // flow (claude_task_continue, M2 unit 4).
        writeFileSync(
          join(artifactsDir, 'pending-patch.json'),
          JSON.stringify({ batch, test_files_touched: patchPlan.testFilesTouched }, null, 2),
          'utf8',
        );
        ledger.transitionState(taskId, {
          to: 'blocked',
          from: ['running'],
          blockedReason: 'TEST_MODIFICATION_APPROVAL_REQUIRED',
          payload: { control_point: 'test_modification', files: patchPlan.testFilesTouched, action_id: patchAction.action_id },
        });
        return stop('blocked', { control_point: 'test_modification', files: patchPlan.testFilesTouched });
      }
      const applied = applyPatchTransaction({
        cloneDir,
        files: patchPlan.files,
        authorizePath: (/** @type {string} */ path) => isPathAuthorized(path, patchContext.allowedPaths),
        isTestFile: isTestFilePath,
        workDir: join(artifactsDir, 'tmp'),
      });
      for (const path of applied.deletedFiles) delete changedManifest[path];
      for (const path of applied.changedFiles) {
        if (applied.deletedFiles.includes(path)) continue;
        changedManifest[path] = `sha256:${createHash('sha256').update(readFileSync(join(cloneDir, path))).digest('hex')}`;
      }
      writeFileSync(manifestPath, JSON.stringify(changedManifest), 'utf8');
      const manifestEntries = Object.keys(changedManifest).sort().map((path) => ({ path, content_hash: changedManifest[path] }));
      const manifestHash = hashDomain(DOMAIN_TASK_CHANGED_MANIFEST, manifestEntries);
      mkdirSync(join(artifactsDir, 'patches'), { recursive: true });
      writeFileSync(join(artifactsDir, 'patches', `${patchAction.action_id}.patch`), /** @type {string} */ (patchAction.arguments.patch), 'utf8');
      const candidatePatch = renderCumulativePatch(cloneDir, /** @type {string} */ (spec.base_revision));
      writeFileSync(join(artifactsDir, 'candidate.patch'), candidatePatch, 'utf8');
      const patchHash = `sha256:${createHash('sha256').update(candidatePatch).digest('hex')}`;
      patchContext.existingChangedFiles = Object.keys(changedManifest);
      const firstResult = /** @type {Record<string, any>} */ (actionResults[0]);
      const finalPayload = {
        .../** @type {Record<string, unknown>} */ (firstResult.result),
        patch_hash: patchHash,
        changed_file_manifest_hash: manifestHash,
      };
      firstResult.result = finalPayload;
      firstResult.result_hash = hashDomain(DOMAIN_TURN_ACTION_RESULT, { action_id: patchAction.action_id, result: finalPayload });
      firstResult.patch_commit = { manifest_hash: manifestHash, patch_hash: patchHash, changed_files: applied.changedFiles };
    }

    // --- finish: forced acceptance validation (plan §5.5) -------------
    if (controlActions.length === 1 && controlActions[0].type === 'finish') {
      const finishAction = controlActions[0];
      const coverage = /** @type {Array<Record<string,any>>} */ (finishAction.arguments.acceptance_coverage);
      const requiredIds = new Set(spec.acceptance_criteria.map(/** @param {{id:string}} c */ (c) => c.id));
      const coveredIds = new Set(coverage.map((claim) => claim.criterion_id));
      const missing = [...requiredIds].filter((id) => !coveredIds.has(id));
      const evidencePool = ledger.listActionResultHashes(taskId);
      const unbound = coverage
        .filter((claim) => claim.evidence_hash !== undefined && !evidencePool.has(claim.evidence_hash))
        .map((claim) => claim.criterion_id);
      // plan_only produces no artifacts: evidence_hash is the only binding.
      const missingEvidence = task.profile === 'plan_only'
        ? coverage.filter((claim) => claim.evidence_hash === undefined).map((claim) => claim.criterion_id)
        : [];
      if (missing.length > 0 || unbound.length > 0 || missingEvidence.length > 0) {
        prompt = injectPrompt({
          turn_error: 'FINISH_REJECTED',
          message: 'finish validation failed',
          missing_acceptance_criteria: missing,
          unbound_evidence_claims: unbound,
          missing_evidence_binding: missingEvidence,
          current_checkpoint: current.current_checkpoint,
        });
        continue;
      }
      // Patch candidates created from a seeded clone carry a second artifact:
      // the delta from the sealed seeded tree to the final tree. It is
      // generated before finish is journaled so a malformed baseline cannot
      // be presented as a reviewable candidate.
      if (task.profile !== 'plan_only') {
        try {
          persistSeededDeltaArtifact({ cloneDir, artifactsDir, baseRevision: spec.base_revision });
        } catch (error) {
          prompt = injectPrompt({
            turn_error: 'FINISH_REJECTED',
            message: error instanceof Error ? error.message : 'seeded delta artifact generation failed',
            current_checkpoint: current.current_checkpoint,
          });
          continue;
        }
      }
      const finishHash = hashDomain(DOMAIN_TURN_ACTION_RESULT, { action_id: finishAction.action_id, result: finishAction.arguments });
      const recorded = ledger.recordAction({
        task_id: taskId,
        action_id: finishAction.action_id,
        batch_id: batch.batch_id,
        request_hash: hashDomain(DOMAIN_TURN_BATCH_REQUEST, finishAction),
        expected_checkpoint: current.current_checkpoint,
        result_hash: finishHash,
        result_payload: { type: 'finish', ...finishAction.arguments },
      });
      if (recorded.status !== 'recorded' && recorded.status !== 'replayed') {
        prompt = injectPrompt({ turn_error: recorded.code ?? 'STALE_CHECKPOINT', current_checkpoint: recorded.checkpoint });
        continue;
      }
      ledger.transitionState(taskId, {
        to: 'awaiting_review',
        from: ['running'],
        payload: { finish_summary: finishAction.arguments.summary },
      });
      return stop('awaiting_review', { coverage: coverage.map((c) => c.criterion_id), actions: budget.actions });
    }

    // --- request_scope: block and wait for Codex (plan §5) ------------
    if (controlActions.length === 1 && controlActions[0].type === 'request_scope') {
      ledger.transitionState(taskId, {
        to: 'blocked',
        from: ['running'],
        blockedReason: 'SCOPE_APPROVAL_REQUIRED',
        payload: { requested_scope: controlActions[0].arguments },
      });
      return stop('blocked', { requested_scope: controlActions[0].arguments });
    }

    // --- commit the executed batch atomically -------------------------
    const resultHash = hashDomain(DOMAIN_TURN_BATCH_RESULT, actionResults);
    const batchRecord = ledger.recordBatch({
      task_id: taskId,
      batch_id: batch.batch_id,
      request_hash: requestHash,
      expected_checkpoint: current.current_checkpoint,
      result_hash: resultHash,
      result_payload: actionResults,
    });
    if (batchRecord.status === 'stale') {
      prompt = injectPrompt({ turn_error: 'STALE_CHECKPOINT', current_checkpoint: batchRecord.checkpoint });
      continue;
    }
    if (batchRecord.status !== 'recorded') {
      prompt = injectPrompt({ turn_error: batchRecord.code ?? 'ACTION_CONFLICT', current_checkpoint: current.current_checkpoint });
      continue;
    }
    let checkpoint = /** @type {string} */ (batchRecord.checkpoint);
    for (const [index, action] of batch.actions.entries()) {
      const result = /** @type {Record<string, any>} */ (actionResults[index]);
      const patchCommit = /** @type {{manifest_hash:string, patch_hash:string, changed_files:string[]} | undefined} */ (result.patch_commit);
      const commandCommit = /** @type {{manifest_hash:string, command_id:string, command_definition_hash:string, environment_hash:string, exit_code:number, changed_files:string[]} | undefined} */ (result.command_commit);
      const recorded = patchCommit !== undefined
        ? ledger.recordPatchAction({
          task_id: taskId,
          action_id: action.action_id,
          batch_id: batch.batch_id,
          request_hash: hashDomain(DOMAIN_TURN_BATCH_REQUEST, action),
          expected_checkpoint: checkpoint,
          result_hash: /** @type {string} */ (result.result_hash),
          result_payload: result.result,
          patch_hash: patchCommit.patch_hash,
          changed_file_manifest_hash: patchCommit.manifest_hash,
          changed_files: patchCommit.changed_files,
        })
        : commandCommit !== undefined
          ? ledger.recordCommandAction({
            task_id: taskId,
            action_id: action.action_id,
            batch_id: batch.batch_id,
            request_hash: hashDomain(DOMAIN_TURN_BATCH_REQUEST, action),
            expected_checkpoint: checkpoint,
            result_hash: /** @type {string} */ (result.result_hash),
            result_payload: result.result,
            command_id: commandCommit.command_id,
            command_definition_hash: commandCommit.command_definition_hash,
            environment_hash: commandCommit.environment_hash,
            exit_code: commandCommit.exit_code,
            changed_file_manifest_hash: commandCommit.manifest_hash,
            changed_files: commandCommit.changed_files,
          })
          : ledger.recordAction({
            task_id: taskId,
            action_id: action.action_id,
            batch_id: batch.batch_id,
            request_hash: hashDomain(DOMAIN_TURN_BATCH_REQUEST, action),
            expected_checkpoint: checkpoint,
            result_hash: /** @type {string} */ (result.result_hash),
            result_payload: result.result,
          });
      if (recorded.status !== 'recorded' && recorded.status !== 'replayed') {
        // Invariant backstop: the pre-flight check feeds conflicts back as
        // turn context, so reaching this means a genuine race (or a bug).
        throw new TaskLedgerError(
          recorded.status === 'conflict' ? 'ACTION_CONFLICT' : 'STALE_CHECKPOINT',
          recorded.status === 'conflict'
            ? `action commit conflict: ${action.action_id}`
            : `action commit lost checkpoint race: ${action.action_id}`,
        );
      }
      checkpoint = /** @type {string} */ (recorded.checkpoint);
      if (action.type === 'read' && result.ok === true) {
        rememberReadResult(/** @type {Record<string, unknown>} */ (result.result), /** @type {string | undefined} */ (result.result_hash));
      }
    }
    persistBudget({ actions: budget.actions + batch.actions.length });
    if (batch.actions.some((/** @type {Record<string, any>} */ action) => action.type === 'apply_patch')) {
      patchRecovery = null;
      redundantReadCount = 0;
    } else if (batch.actions.some((/** @type {Record<string, any>} */ action) => action.type !== 'read')) {
      // A search/finish/request_scope is meaningful progress or a new
      // control path; do not carry a stale redundant-read streak across it.
      redundantReadCount = 0;
    }
    prompt = injectPrompt({ turn_results: actionResults, current_checkpoint: checkpoint });
  }
}

/** Approval-flow commit failure with a stable R2 error code. */
export class PatchCommitError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'PatchCommitError';
    this.code = code;
  }
}

/**
 * Commit a previously blocked (§4.3 test-modification) patch batch after
 * Codex approval. Runs the same gate plan + atomic transaction + ledger
 * commit as the live loop, minus the control point: approval IS the
 * control point resolution. Nothing here trusts the persisted batch
 * beyond bytes — it is re-validated, re-planned and committed under the
 * CURRENT checkpoint, so any drift since the block fails closed.
 * @param {object} input
 * @param {import('./task-ledger.mjs').TaskLedger} input.ledger
 * @param {Record<string, any>} input.task - ledger row
 * @param {string} input.cloneDir
 * @param {Record<string, any>} input.batch - the persisted pending BatchV1
 * @returns {{checkpoint:string, changed_files:string[], patch_hash:string, action_result:Record<string, unknown>}}
 */
export function commitApprovedPatch({ ledger, task, cloneDir, batch }) {
  const taskId = /** @type {string} */ (task.task_id);
  const spec = JSON.parse(/** @type {string} */ (task.task_spec_json));
  const validation = validateBatch(batch);
  if (!validation.valid) {
    throw new PatchCommitError('ACTION_INVALID', `pending batch no longer validates: ${validation.errors.map((e) => e.message).join('; ')}`);
  }
  if (batch.task_id !== taskId || batch.actions.length !== 1 || batch.actions[0].type !== 'apply_patch') {
    throw new PatchCommitError('ACTION_INVALID', 'pending batch must be a sole apply_patch action for this task');
  }
  const artifactsDir = join(dirname(cloneDir), 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const manifestPath = join(artifactsDir, 'manifest.json');
  /** @type {Record<string, string>} */
  const changedManifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
  const allowedPaths = /** @type {string[]} */ (spec.allowed_paths ?? []);
  const patchAction = /** @type {Record<string, any>} */ (batch.actions[0]);
  const gated = executeGatedAction({
    cloneDir,
    readPaths: /** @type {string[]} */ (spec.read_paths),
    action: patchAction,
    enabledTypes: new Set(['apply_patch']),
    patchContext: {
      allowedPaths,
      maxPatchBytes: Number(spec.budgets.max_patch_bytes),
      maxChangedFiles: Number(spec.budgets.max_changed_files),
      existingChangedFiles: Object.keys(changedManifest),
      isTestFile: () => false, // approval already resolved the control point
    },
  });
  if (!gated.ok) {
    throw new PatchCommitError(gated.rejection.code, gated.rejection.message);
  }
  const plan = /** @type {{files: import('./patch-transaction.mjs').FilePatch[], testFilesTouched: string[]}} */ (gated.plan);
  const applied = applyPatchTransaction({
    cloneDir,
    files: plan.files,
    authorizePath: (/** @type {string} */ path) => isPathAuthorized(path, allowedPaths),
    isTestFile: isTestFilePath,
    workDir: join(artifactsDir, 'tmp'),
  });
  for (const path of applied.deletedFiles) delete changedManifest[path];
  for (const path of applied.changedFiles) {
    if (applied.deletedFiles.includes(path)) continue;
    changedManifest[path] = `sha256:${createHash('sha256').update(readFileSync(join(cloneDir, path))).digest('hex')}`;
  }
  writeFileSync(manifestPath, JSON.stringify(changedManifest), 'utf8');
  const manifestEntries = Object.keys(changedManifest).sort().map((path) => ({ path, content_hash: changedManifest[path] }));
  const manifestHash = hashDomain(DOMAIN_TASK_CHANGED_MANIFEST, manifestEntries);
  mkdirSync(join(artifactsDir, 'patches'), { recursive: true });
  writeFileSync(join(artifactsDir, 'patches', `${patchAction.action_id}.patch`), /** @type {string} */ (patchAction.arguments.patch), 'utf8');
  const candidatePatch = renderCumulativePatch(cloneDir, /** @type {string} */ (spec.base_revision));
  writeFileSync(join(artifactsDir, 'candidate.patch'), candidatePatch, 'utf8');
  const patchHash = `sha256:${createHash('sha256').update(candidatePatch).digest('hex')}`;

  const finalPayload = {
    .../** @type {Record<string, unknown>} */ (gated.result),
    patch_hash: patchHash,
    changed_file_manifest_hash: manifestHash,
  };
  const actionResult = {
    action_id: patchAction.action_id,
    ok: true,
    result: finalPayload,
    result_hash: hashDomain(DOMAIN_TURN_ACTION_RESULT, { action_id: patchAction.action_id, result: finalPayload }),
  };
  // The pending batch carries the checkpoint from BEFORE the blocked
  // transition, but blocking itself journaled (and advanced) the
  // checkpoint. The dry-run above re-validated the patch against the
  // current tree, so the commit binds to the CURRENT checkpoint; any
  // concurrent drift still fails closed inside recordBatch.
  const currentCheckpoint = /** @type {string} */ (/** @type {Record<string, any>} */ (ledger.getTask(taskId)).current_checkpoint);
  const batchRecord = ledger.recordBatch({
    task_id: taskId,
    batch_id: batch.batch_id,
    request_hash: hashDomain(DOMAIN_TURN_BATCH_REQUEST, batch),
    expected_checkpoint: currentCheckpoint,
    result_hash: hashDomain(DOMAIN_TURN_BATCH_RESULT, [actionResult]),
    result_payload: [actionResult],
  });
  if (batchRecord.status !== 'recorded') {
    throw new PatchCommitError(batchRecord.code ?? 'STALE_CHECKPOINT', `approved patch lost the checkpoint race: ${batchRecord.status}`);
  }
  const recorded = ledger.recordPatchAction({
    task_id: taskId,
    action_id: patchAction.action_id,
    batch_id: batch.batch_id,
    request_hash: hashDomain(DOMAIN_TURN_BATCH_REQUEST, patchAction),
    expected_checkpoint: /** @type {string} */ (batchRecord.checkpoint),
    result_hash: actionResult.result_hash,
    result_payload: finalPayload,
    patch_hash: patchHash,
    changed_file_manifest_hash: manifestHash,
    changed_files: applied.changedFiles,
  });
  if (recorded.status !== 'recorded' && recorded.status !== 'replayed') {
    throw new PatchCommitError(recorded.code ?? 'STALE_CHECKPOINT', `approved patch action commit failed: ${recorded.status}`);
  }
  return {
    checkpoint: /** @type {string} */ (recorded.checkpoint),
    changed_files: applied.changedFiles,
    patch_hash: patchHash,
    action_result: actionResult,
  };
}
