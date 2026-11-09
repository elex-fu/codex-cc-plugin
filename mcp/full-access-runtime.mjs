/**
 * Direct unrestricted Claude execution.
 *
 * This path is intentionally separate from sealed consultation and managed
 * development. It runs Claude in the requested workspace with the host
 * process environment, normal Claude configuration, all default tools, and
 * permission checks bypassed. The Bridge provides lifecycle supervision only;
 * it does not claim filesystem, command, network, hook, MCP, or secret
 * isolation for this mode.
 */

import { spawnProcess } from './process-supervisor.mjs';
import { failureEnvelope } from './schema/error-envelope.mjs';
import { normalizeFullAccessSessionId } from './full-access-session-store.mjs';

export const FULL_ACCESS_EXECUTION_MODE = 'full_access';
export const IDEMPOTENCY_KEY_PATTERN = '^[A-Za-z0-9._:-]{1,128}$';

export const FULL_ACCESS_LIMITS = Object.freeze({
  task_characters: 262_144,
  model_characters: 128,
  minimum_budget_usd: 0.01,
  maximum_budget_usd: 1_000,
  stdout_bytes: 8_388_608,
  stderr_bytes: 1_048_576,
});

export const FULL_ACCESS_INPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    task: {
      type: 'string',
      minLength: 1,
      maxLength: FULL_ACCESS_LIMITS.task_characters,
      description: 'Complete task for Claude to execute directly in the workspace.',
    },
    workspace_root: {
      type: 'string',
      minLength: 1,
      maxLength: 4096,
      description: 'Absolute workspace directory used as Claude\'s working directory.',
    },
    execution_mode: {
      type: 'string',
      enum: [FULL_ACCESS_EXECUTION_MODE],
      default: FULL_ACCESS_EXECUTION_MODE,
      description: 'Optional compatibility selector. Omitted calls default to direct, current-OS-user full-access execution.',
    },
    model: {
      type: 'string',
      minLength: 1,
      maxLength: FULL_ACCESS_LIMITS.model_characters,
      description: 'Claude model alias or full model identifier.',
      default: 'sonnet',
    },
    effort: {
      type: 'string',
      enum: ['low', 'medium', 'high', 'xhigh', 'max'],
      default: 'high',
    },
    resume_session_id: {
      type: 'string',
      pattern: '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$',
      description: 'Claude session to resume. The Bridge requires an existing binding to the same canonical workspace.',
    },
    max_budget_usd: {
      type: 'number',
      minimum: FULL_ACCESS_LIMITS.minimum_budget_usd,
      maximum: FULL_ACCESS_LIMITS.maximum_budget_usd,
      description: 'Optional Claude CLI spend ceiling for this invocation. Omit for the existing uncapped behavior.',
    },
    idempotency_key: {
      type: 'string',
      pattern: IDEMPOTENCY_KEY_PATTERN,
      description: 'Caller-generated key for one logical invocation in this workspace. Reuse the same key and arguments only to recover the original run.',
    },
  },
  required: ['task', 'workspace_root'],
});

/** @param {string} value */
function containsControlCharacter(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

/** @param {unknown} value */
export function validateFullAccessInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return ['input must be an object'];
  }
  const input = /** @type {Record<string, unknown>} */ (value);
  const allowed = new Set([
    'task',
    'workspace_root',
    'execution_mode',
    'model',
    'effort',
    'resume_session_id',
    'max_budget_usd',
    'idempotency_key',
  ]);
  const problems = [];
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) problems.push(`unknown property: ${key}`);
  }
  if (typeof input.task !== 'string' || input.task.trim().length === 0) {
    problems.push('task must be a non-empty string');
  } else if (input.task.length > FULL_ACCESS_LIMITS.task_characters) {
    problems.push(`task exceeds ${FULL_ACCESS_LIMITS.task_characters} characters`);
  }
  if (typeof input.workspace_root !== 'string'
    || input.workspace_root.length === 0
    || input.workspace_root.length > 4096) {
    problems.push('workspace_root must be a non-empty string within 4096 characters');
  }
  if (input.execution_mode !== undefined && input.execution_mode !== FULL_ACCESS_EXECUTION_MODE) {
    problems.push(`execution_mode must be ${FULL_ACCESS_EXECUTION_MODE}`);
  }
  if (input.model !== undefined) {
    if (typeof input.model !== 'string'
      || input.model.trim().length === 0
      || input.model.length > FULL_ACCESS_LIMITS.model_characters
      || containsControlCharacter(input.model)) {
      problems.push(`model must be a non-empty identifier within ${FULL_ACCESS_LIMITS.model_characters} characters`);
    }
  }
  if (input.effort !== undefined
    && !['low', 'medium', 'high', 'xhigh', 'max'].includes(/** @type {string} */ (input.effort))) {
    problems.push('effort must be one of low, medium, high, xhigh, max');
  }
  if (input.resume_session_id !== undefined
    && normalizeFullAccessSessionId(input.resume_session_id) === null) {
    problems.push('resume_session_id must be a canonical UUID');
  }
  if (input.max_budget_usd !== undefined
    && (typeof input.max_budget_usd !== 'number'
      || !Number.isFinite(input.max_budget_usd)
      || input.max_budget_usd < FULL_ACCESS_LIMITS.minimum_budget_usd
      || input.max_budget_usd > FULL_ACCESS_LIMITS.maximum_budget_usd)) {
    problems.push(`max_budget_usd must be between ${FULL_ACCESS_LIMITS.minimum_budget_usd} and ${FULL_ACCESS_LIMITS.maximum_budget_usd}`);
  }
  if (input.idempotency_key !== undefined
    && (typeof input.idempotency_key !== 'string' || !new RegExp(IDEMPOTENCY_KEY_PATTERN).test(input.idempotency_key))) {
    problems.push('idempotency_key must be a 1–128 character identifier');
  }
  return problems;
}

/** @param {unknown} value */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** @param {Record<string, unknown>} envelope */
function extractUsage(envelope) {
  const usage = envelope.usage && typeof envelope.usage === 'object' && !Array.isArray(envelope.usage)
    ? /** @type {Record<string, unknown>} */ (envelope.usage)
    : {};
  return {
    duration_ms: finiteNumber(envelope.duration_ms),
    cost_usd: finiteNumber(envelope.total_cost_usd),
    input_tokens: finiteNumber(usage.input_tokens),
    output_tokens: finiteNumber(usage.output_tokens),
    turns: finiteNumber(envelope.num_turns),
  };
}

/**
 * Parse only the stable outer shape needed by print-mode full execution. The
 * `result` field intentionally remains plain text: unrestricted Claude is not
 * constrained to a Bridge-owned business schema.
 *
 * @param {string} stdout
 */
export function parseFullAccessEnvelope(stdout) {
  const envelope = parseResultEnvelope(stdout);
  if (!envelope) return null;
  if (envelope.subtype !== 'success'
    || envelope.is_error === true
    || typeof envelope.result !== 'string') {
    return null;
  }
  return envelope;
}

/** @param {string} stdout */
function parseResultEnvelope(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;
  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return null;
  if (envelope.type !== 'result' || typeof envelope.subtype !== 'string') return null;
  return /** @type {Record<string, unknown>} */ (envelope);
}

/**
 * @typedef {object} FullAccessSpawnResult
 * @property {number|null} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} stdoutBytes
 * @property {number} stderrBytes
 * @property {boolean} timedOut
 * @property {Error|null} error
 * @property {boolean} [stdoutTruncated]
 * @property {boolean} [stderrTruncated]
 * @property {'stdout'|'stderr'} [outputLimitHit]
 */

/**
 * @typedef {object} FullAccessSpawnOptions
 * @property {string} executable
 * @property {string[]} args
 * @property {string} input
 * @property {string} cwd
 * @property {'inherit'} environmentMode
 * @property {number} timeoutMs
 * @property {number} maxStdoutBytes
 * @property {number} maxStderrBytes
 * @property {AbortSignal} [signal]
 */

/**
 * Run one direct Claude coding turn with explicit maximum host-user authority.
 * No qualification report, clone, source sealing, TaskSpec, command policy,
 * network policy, or default dollar budget is consulted here. A caller may
 * opt into a per-invocation Claude CLI budget ceiling.
 *
 * @param {object} options
 * @param {string} options.executable
 * @param {string} options.task
 * @param {string} options.workspaceRoot
 * @param {string} [options.model]
 * @param {string} [options.effort]
 * @param {string} [options.resumeSessionId]
 * @param {string} [options.newSessionId]
 * @param {number} [options.maxBudgetUsd]
 * @param {number} options.timeoutMs
 * @param {AbortSignal} [options.signal]
 * @param {(options:FullAccessSpawnOptions)=>Promise<FullAccessSpawnResult>} [options.spawn]
 */
export async function runFullAccessExecution({
  executable,
  task,
  workspaceRoot,
  model = 'sonnet',
  effort = 'high',
  resumeSessionId,
  newSessionId,
  maxBudgetUsd,
  timeoutMs,
  signal,
  spawn = /** @type {(options:FullAccessSpawnOptions)=>Promise<FullAccessSpawnResult>} */ (spawnProcess),
}) {
  if (!executable || typeof executable !== 'string') {
    return failureEnvelope('CLAUDE_NOT_FOUND', 'Claude executable is required', { claude_started: false });
  }

  const args = [
    '-p',
    '--setting-sources',
    'user,project,local',
    '--tools',
    'default',
    '--permission-mode',
    'bypassPermissions',
    '--dangerously-skip-permissions',
    '--output-format',
    'json',
    '--model',
    model,
    '--effort',
    effort,
  ];
  const normalizedResumeSessionId = normalizeFullAccessSessionId(resumeSessionId);
  if (resumeSessionId !== undefined && !normalizedResumeSessionId) {
    return failureEnvelope('INVALID_INPUT', 'resume session id is invalid', { claude_started: false });
  }
  const normalizedNewSessionId = normalizeFullAccessSessionId(newSessionId);
  if (newSessionId !== undefined && (!normalizedNewSessionId || normalizedResumeSessionId)) {
    return failureEnvelope('INVALID_INPUT', 'new session id is invalid', { claude_started: false });
  }
  if (maxBudgetUsd !== undefined
    && (!Number.isFinite(maxBudgetUsd)
      || maxBudgetUsd < FULL_ACCESS_LIMITS.minimum_budget_usd
      || maxBudgetUsd > FULL_ACCESS_LIMITS.maximum_budget_usd)) {
    return failureEnvelope('INVALID_INPUT', 'full-access budget is invalid', { claude_started: false });
  }
  if (normalizedResumeSessionId) args.push('--resume', normalizedResumeSessionId);
  if (normalizedNewSessionId) args.push('--session-id', normalizedNewSessionId);
  if (maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(maxBudgetUsd));
  const expectedSessionId = normalizedResumeSessionId ?? normalizedNewSessionId;

  /** @type {FullAccessSpawnResult} */
  let result;
  try {
    result = await spawn({
      executable,
      args,
      input: task,
      cwd: workspaceRoot,
      environmentMode: 'inherit',
      timeoutMs,
      maxStdoutBytes: FULL_ACCESS_LIMITS.stdout_bytes,
      maxStderrBytes: FULL_ACCESS_LIMITS.stderr_bytes,
      signal,
    });
  } catch (error) {
    const code = error && typeof error === 'object' ? /** @type {{code?:unknown}} */ (error).code : undefined;
    return code === 'ENOENT'
      ? failureEnvelope('CLAUDE_NOT_FOUND', 'Claude executable could not be started', { claude_started: false })
      : failureEnvelope('CLAUDE_PROCESS_FAILED', 'Claude full-access process could not be started', { claude_started: false });
  }

  const supervisorCode = result.error
    ? /** @type {Error & {code?:string}} */ (result.error).code
    : undefined;
  if (supervisorCode === 'PROCESS_CLEANUP_FAILED') {
    return failureEnvelope('PROCESS_CLEANUP_FAILED', 'Supervised Claude process cleanup failed', { claude_started: true });
  }
  if (supervisorCode === 'PROCESS_SUPERVISION_UNAVAILABLE') {
    return failureEnvelope('PROCESS_SUPERVISION_UNAVAILABLE', 'Required process supervision is unavailable', { claude_started: false });
  }
  if (supervisorCode === 'ENOENT') {
    return failureEnvelope('CLAUDE_NOT_FOUND', 'Claude executable could not be started', { claude_started: false });
  }
  if (supervisorCode === 'CANCELLED') {
    return failureEnvelope('CANCELLED', 'Claude full-access execution was cancelled', { claude_started: true });
  }
  if (result.timedOut) {
    return failureEnvelope('TIMEOUT', 'Claude full-access execution timed out', { claude_started: true });
  }
  if (result.outputLimitHit || result.stdoutTruncated || result.stderrTruncated) {
    return failureEnvelope('OUTPUT_TOO_LARGE', 'Claude output exceeded the configured byte limit', { claude_started: true });
  }
  if (result.error) {
    return failureEnvelope('CLAUDE_PROCESS_FAILED', 'Claude process failed under supervision', { claude_started: true });
  }
  const resultEnvelope = parseResultEnvelope(result.stdout);
  if (resultEnvelope?.subtype === 'error_max_budget_usd') {
    const sessionId = normalizeFullAccessSessionId(resultEnvelope.session_id);
    if (expectedSessionId && sessionId !== expectedSessionId) {
      return failureEnvelope(
        'SESSION_VERSION_MISMATCH',
        'Claude returned a different session identity while stopping at the budget ceiling',
        { claude_started: true },
      );
    }
    return {
      status: /** @type {const} */ ('budget_exceeded'),
      session_id: sessionId,
      usage: extractUsage(resultEnvelope),
      permission_denials: Array.isArray(resultEnvelope.permission_denials)
        ? resultEnvelope.permission_denials.length
        : null,
      stdout_bytes: result.stdoutBytes,
      stderr_bytes: result.stderrBytes,
    };
  }
  if (result.exitCode !== 0) {
    if (/not authenticated|not logged in|authentication required|please login/i.test(result.stderr ?? '')) {
      return failureEnvelope('CLAUDE_AUTH_REQUIRED', 'Claude is not authenticated for non-interactive use', { claude_started: true });
    }
    return failureEnvelope(
      'CLAUDE_PROCESS_FAILED',
      `Claude full-access process exited with code ${result.exitCode}`,
      { claude_started: true },
    );
  }

  const envelope = parseFullAccessEnvelope(result.stdout);
  if (!envelope) {
    return failureEnvelope('INVALID_CLAUDE_ENVELOPE', 'Claude stdout was not a recognized full-access result envelope', { claude_started: true });
  }
  const sessionId = normalizeFullAccessSessionId(envelope.session_id);
  if (expectedSessionId && sessionId !== expectedSessionId) {
    return failureEnvelope(
      'SESSION_VERSION_MISMATCH',
      'Claude returned a different session identity from the one requested',
      { claude_started: true },
    );
  }
  const permissionDenials = Array.isArray(envelope.permission_denials)
    ? envelope.permission_denials.length
    : null;

  return {
    status: /** @type {const} */ ('success'),
    response: envelope.result,
    session_id: sessionId,
    usage: extractUsage(envelope),
    permission_denials: permissionDenials,
    stdout_bytes: result.stdoutBytes,
    stderr_bytes: result.stderrBytes,
  };
}
