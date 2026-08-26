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

export const FULL_ACCESS_EXECUTION_MODE = 'full_access';

export const FULL_ACCESS_LIMITS = Object.freeze({
  task_characters: 262_144,
  model_characters: 128,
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
  const allowed = new Set(['task', 'workspace_root', 'execution_mode', 'model', 'effort']);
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
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;
  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return null;
  if (envelope.type !== 'result'
    || envelope.subtype !== 'success'
    || envelope.is_error === true
    || typeof envelope.result !== 'string') {
    return null;
  }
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
 * network policy, or dollar budget is consulted here.
 *
 * @param {object} options
 * @param {string} options.executable
 * @param {string} options.task
 * @param {string} options.workspaceRoot
 * @param {string} [options.model]
 * @param {string} [options.effort]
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
  const sessionId = typeof envelope.session_id === 'string' && envelope.session_id.length <= 256
    ? envelope.session_id
    : null;
  const permissionDenials = Array.isArray(envelope.permission_denials)
    ? envelope.permission_denials.length
    : null;

  return {
    status: 'success',
    response: envelope.result,
    session_id: sessionId,
    usage: extractUsage(envelope),
    permission_denials: permissionDenials,
    stdout_bytes: result.stdoutBytes,
    stderr_bytes: result.stderrBytes,
  };
}
