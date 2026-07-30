/**
 * One-shot JSON runtime adapter (S2.3).
 *
 * Encapsulates the exact argv/env/cwd construction for an ephemeral Claude
 * consult and returns a normalized result.  The adapter depends on S1's
 * executable identity / capability report to select the correct argv profile.
 *
 * Design reference: deep-design sections 13, 31.2.
 */

import { spawnProcess } from './process-supervisor.mjs';
import { parseClaudeEnvelope } from './setup-probe.mjs';
import { failureEnvelope } from './schema/error-envelope.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_BUDGET_USD = '0.5';

/**
 * Claude Code 2.1.216 validates the schema body but its bundled validator does
 * not register the Draft 2020-12 meta-schema URI. Keep the authoritative
 * schema declaration for local validation and remove only that annotation at
 * the CLI boundary.
 *
 * @param {object|string|undefined} schema
 */
export function serializeClaudeJsonSchema(schema) {
  let parsed = schema;
  if (typeof schema === 'string') {
    try {
      parsed = JSON.parse(schema);
    } catch {
      return schema;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return JSON.stringify(parsed);
  }
  const { $schema: _metaSchema, ...cliSchema } = /** @type {Record<string,unknown>} */ (parsed);
  return JSON.stringify(cliSchema);
}

/**
 * A capsule object from capsule.mjs. We only read `blocks` and `model` here,
 * but the structure carries additional deterministic fields (capsule_hash,
 * schema_version, …). We describe it as a record so a fully-built capsule is
 * assignable without listing every field.
 * @typedef {Record<string, unknown> & {blocks?: Array<{type?:string, content?:string}>, model?:string}} RuntimeCapsule
 */

/**
 * Result shape returned by the process supervisor (process-supervisor.mjs).
 * This is what `spawn(...)` resolves to after reaping the child.
 * @typedef {object} SpawnResult
 * @property {number} exitCode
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
 * @typedef {object} RuntimeOptions
 * @property {string} executable
 * @property {RuntimeCapsule} capsule
 * @property {string} [serializedCapsule] exact pre-measured compact capsule
 * @property {object|string} [outputSchema]
 * @property {string} [model]
 * @property {string} [effort]
 * @property {string|number} [maxBudgetUsd]
 * @property {number} [timeoutMs]
 * @property {number} [maxStdoutBytes]
 * @property {number} [maxStderrBytes]
 * @property {AbortSignal} [signal]
 * @property {(opts:SpawnOptions)=>Promise<SpawnResult>} [spawn]
 * @property {(path:string, options:{recursive:boolean, force:boolean})=>Promise<void>} [removeTempDir]
 */

/**
 * Options forwarded to process-supervisor.spawnProcess. Derived from the public
 * consult options; named so the spawn default param typechecks.
 * @typedef {object} SpawnOptions
 * @property {string} executable
 * @property {string[]} args
 * @property {string} [input]
 * @property {string} [cwd]
 * @property {Record<string, string|null|undefined>} [env]
 * @property {number} [timeoutMs]
 * @property {number} [killGraceMs]
 * @property {number} [maxStdoutBytes]
 * @property {number} [maxStderrBytes]
 * @property {AbortSignal} [signal]
 */

/** @param {RuntimeOptions} opts */
export async function runOneShotConsult({
  executable,
  capsule,
  serializedCapsule,
  outputSchema,
  model = 'sonnet',
  effort = 'medium',
  maxBudgetUsd = DEFAULT_MAX_BUDGET_USD,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxStdoutBytes = 2_097_152,
  maxStderrBytes = 262_144,
  signal,
  spawn = /** @type {(opts: SpawnOptions) => Promise<SpawnResult>} */ (spawnProcess),
  removeTempDir = rm,
}) {
  if (!executable || typeof executable !== 'string') {
    return errorPlane('CLAUDE_NOT_FOUND', 'Claude executable is required');
  }

  let tempDir = '';
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'codex-cc-consult-'));
  } catch (err) {
    return errorPlane('INTERNAL_ERROR', 'Failed to create isolated runtime directory');
  }

  const settings = JSON.stringify({
    disableAllHooks: true,
    autoMemoryEnabled: false,
    includeGitInstructions: false,
  });
  const emptyMcp = JSON.stringify({ mcpServers: {} });

  const args = [
    '-p',
    '--setting-sources',
    'user',
    '--settings',
    settings,
    '--disable-slash-commands',
    '--no-chrome',
    '--strict-mcp-config',
    '--mcp-config',
    emptyMcp,
    '--system-prompt',
    /** @type {Array<{type?: string, content?: string}>} */ (capsule.blocks ?? []).find((b) => b.type === 'system')?.content || buildDefaultSystemPrompt(),
    '--tools',
    '',
    '--permission-mode',
    'dontAsk',
    '--output-format',
    'json',
    '--json-schema',
    serializeClaudeJsonSchema(outputSchema),
    '--model',
    model,
    '--effort',
    effort,
    '--max-budget-usd',
    String(maxBudgetUsd),
    '--no-session-persistence',
  ];

  const promptText = serializedCapsule ?? JSON.stringify(capsule);

  /** @type {SpawnResult | undefined} */
  let result;
  /** @type {unknown} */
  let spawnError;
  /** @type {unknown} */
  let cleanupError;
  try {
    result = await spawn({
      executable,
      args,
      input: promptText,
      cwd: tempDir,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      signal,
    });
  } catch (err) {
    spawnError = err;
  } finally {
    if (tempDir) {
      try {
        await removeTempDir(tempDir, { recursive: true, force: true });
      } catch (err) {
        cleanupError = err;
        process.stderr.write('[runtime-adapter] isolated directory cleanup failed\n');
      }
    }
  }

  if (cleanupError) {
    return errorPlane('PROCESS_CLEANUP_FAILED', 'Isolated runtime directory cleanup failed');
  }
  if (spawnError) {
    const code = (/** @type {Error & {code?:string}} */ (spawnError)).code;
    return code === 'ENOENT'
      ? errorPlane('CLAUDE_NOT_FOUND', 'Claude executable could not be started')
      : errorPlane('CLAUDE_PROCESS_FAILED', 'Claude process could not be started');
  }
  if (!result) {
    return errorPlane('CLAUDE_PROCESS_FAILED', 'Claude process returned no supervision result');
  }

  const supervisorErrorCode = result.error
    ? /** @type {Error & {code?: string}} */ (result.error).code
    : undefined;
  if (supervisorErrorCode === 'PROCESS_CLEANUP_FAILED') {
    return errorPlane('PROCESS_CLEANUP_FAILED', 'Supervised Claude process cleanup failed');
  }
  if (supervisorErrorCode === 'PROCESS_SUPERVISION_UNAVAILABLE') {
    return errorPlane('PROCESS_SUPERVISION_UNAVAILABLE', 'Required process supervision is unavailable');
  }
  if (supervisorErrorCode === 'ENOENT') {
    return errorPlane('CLAUDE_NOT_FOUND', 'Claude executable could not be started');
  }
  if (supervisorErrorCode === 'CANCELLED') {
    return errorPlane('CANCELLED', 'Claude consult was cancelled');
  }
  if (result.timedOut) {
    return errorPlane('TIMEOUT', 'Claude consult timed out');
  }
  if (result.outputLimitHit || result.stdoutTruncated || result.stderrTruncated) {
    return errorPlane('OUTPUT_TOO_LARGE', 'Claude output exceeded the configured byte limit');
  }
  if (result.error) {
    return errorPlane('CLAUDE_PROCESS_FAILED', 'Claude process failed under supervision');
  }
  if (result.exitCode !== 0) {
    if (/not authenticated|not logged in|authentication required|please login/i.test(result.stderr ?? '')) {
      return errorPlane('CLAUDE_AUTH_REQUIRED', 'Claude is not authenticated for non-interactive use');
    }
    return errorPlane('CLAUDE_PROCESS_FAILED', `Claude process exited with code ${result.exitCode}`);
  }

  const envelope = /** @type {{envelope?: object, status?: string, value?: unknown}|null|undefined} */ (parseClaudeEnvelope(result.stdout));
  if (!envelope) {
    return errorPlane('INVALID_CLAUDE_ENVELOPE', 'Claude stdout was not a recognized result envelope');
  }
  if (envelope.status === 'unsupported_version') {
    return errorPlane('UNSUPPORTED_OUTPUT_FORMAT', 'Claude envelope version is not supported');
  }

  const value = envelope.value;
  if (value == null) {
    return errorPlane('INVALID_CLAUDE_ENVELOPE', 'Claude envelope contained no structured output');
  }

  return {
    status: 'success',
    value,
    envelope_type: envelope.status,
    stdoutBytes: result.stdoutBytes,
    stderrBytes: result.stderrBytes,
    usage: extractUsage(/** @type {Record<string, unknown>} */ (envelope.envelope ?? {})),
  };
}

/**
 * Build a SINGLE-level failure plane for the runtime result. Per R2-F2-02 the
 * response must expose exactly one `error` object — never a nested
 * `error.error.code`. The canonical failure builder guarantees callers always
 * get `{status, error:{…}}`.
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 * @returns {{status:'failed', error: Record<string, unknown>}}
 */
function errorPlane(code, message, extra = {}) {
  return failureEnvelope(code, message, extra);
}

/** @param {Record<string, unknown>} [envelope] @returns {{duration_ms:(number|null),cost_usd:(number|null),input_tokens:(number|null),output_tokens:(number|null)}} */
function extractUsage(envelope) {
  if (!envelope || typeof envelope !== 'object') return { duration_ms: null, cost_usd: null, input_tokens: null, output_tokens: null };
  const duration_ms = /** @type {number|undefined} */ (envelope.duration_ms);
  const cost_usd = /** @type {number|undefined} */ (envelope.total_cost_usd);
  const usage = /** @type {Record<string, unknown>|undefined} */ (envelope.usage);
  return {
    duration_ms: duration_ms ?? null,
    cost_usd: cost_usd ?? null,
    input_tokens: (/** @type {number|undefined} */ (usage?.input_tokens)) ?? null,
    output_tokens: (/** @type {number|undefined} */ (usage?.output_tokens)) ?? null,
  };
}

function buildDefaultSystemPrompt() {
  return [
    'You are a subordinate reviewer. Codex remains the coordinator.',
    'You have no tools. Return only the JSON object required by the supplied schema.',
    'Every evidence item must cite an existing source_id and supplied line range.',
  ].join('\n');
}
