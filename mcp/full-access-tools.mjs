/** Shared execution and control surface for synchronous and background runs. */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { FULL_ACCESS_EXECUTION_MODE, FULL_ACCESS_INPUT_SCHEMA, FULL_ACCESS_LIMITS, runFullAccessExecution, validateFullAccessInput } from './full-access-runtime.mjs';
import {
  FullAccessSessionStoreError, fullAccessWorkspaceIdentity, loadFullAccessSession,
  normalizeFullAccessSessionId, recordFullAccessSession,
} from './full-access-session-store.mjs';
import { FullAccessRunError, openFullAccessRunStore, validFullAccessRunId } from './full-access-run-store.mjs';
import { isValidErrorCode } from './errors.mjs';
import { spawnProcess } from './process-supervisor.mjs';
import { hashDomain } from './schema/canonical.mjs';
import { failureEnvelope } from './schema/error-envelope.mjs';
import { TOOL_RESULT_OUTPUT_SCHEMA } from './tool-result-projection.mjs';
import { authorizeWorkspace } from './workspace-policy.mjs';

const WORKER = fileURLToPath(new URL('./full-access-worker.mjs', import.meta.url));
const RESULT_CHARACTERS = 65_536;
const WORKSPACE_FIELD = FULL_ACCESS_INPUT_SCHEMA.properties.workspace_root;
const RUN_CONTROL_INPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: { workspace_root: WORKSPACE_FIELD, run_id: { type: 'string', minLength: 38, maxLength: 52 } },
  required: ['workspace_root', 'run_id'],
};

export const FULL_ACCESS_RUN_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'claude_execute_start',
    description: 'Start a durable full-access Claude run that survives MCP disconnect. Uses current OS user permissions, inherited Claude settings, and may modify the workspace. Requires an idempotency_key. Use the returned run_id to monitor and collect the bounded final result stored by the Bridge.',
    inputSchema: { ...FULL_ACCESS_INPUT_SCHEMA, required: ['task', 'workspace_root', 'idempotency_key'] },
    outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
  },
  {
    name: 'claude_execute_list',
    description: 'Discover recent direct Claude runs in one authorized workspace, including interrupted or running invocations.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { workspace_root: WORKSPACE_FIELD, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
      required: ['workspace_root'],
    },
    outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
  },
  ...Object.entries({
    claude_execute_status: 'Read the phase and cleanup status of one direct Claude run.',
    claude_execute_cancel: 'Request cancellation of one direct Claude run. Poll status until terminal before editing the workspace or resuming.',
    claude_execute_result: 'Read a direct Claude run and its stored terminal result, when available.',
  }).map(([name, description]) => ({
    name, description, inputSchema: RUN_CONTROL_INPUT_SCHEMA, outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
  })),
]);

/** @typedef {import('./full-access-run-store.mjs').Run} Run */
/** @typedef {ReturnType<typeof openFullAccessRunStore>} RunStore */
/** @typedef {{body:Record<string,unknown>, isError:boolean}} ToolOutcome */
/** @typedef {{task:string, effort:string, maxBudgetUsd?:number}} Invocation */
/** @typedef {{signal:AbortSignal}} CallContext */

/** @param {string} code @param {string} message @param {string} [requestId] @returns {ToolOutcome} */
function reject(code, message, requestId = randomUUID().toString()) {
  return { body: failureEnvelope(code, message, { request_id: requestId, claude_started: false }), isError: true };
}

/** @param {Record<string,unknown>} fields @returns {ToolOutcome} */
function reply(fields) {
  return { body: { status: 'completed', request_id: randomUUID(), ...fields }, isError: false };
}

/** @param {unknown} error @param {string} [requestId] */
function stateError(error, requestId) {
  if ((error instanceof FullAccessRunError || error instanceof FullAccessSessionStoreError) && isValidErrorCode(error.code)) {
    return reject(error.code, error.message, requestId);
  }
  return reject('TASK_STATE_CORRUPTED', 'Claude run state could not be accessed safely', requestId);
}

/** @param {string} cwd */
function gitHead(cwd) {
  const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd, encoding: 'utf8', timeout: 2_000, maxBuffer: 4096,
  });
  const head = result.stdout?.trim();
  return result.status === 0 && head && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head) ? head : null;
}

/**
 * A detached Node worker inherits the local Claude configuration. The prompt
 * goes over its private stdin pipe and never becomes a command-line argument.
 * @param {{stateRoot:string, workspace:string, identity:string, executable:string, timeoutMs:number, run:Run, input:Invocation}} options
 */
function launchWorker({ stateRoot, workspace, identity, executable, timeoutMs, run, input }) {
  return new Promise((resolve, rejectLaunch) => {
    const child = spawn(process.execPath, [WORKER, 'run', stateRoot, identity, run.run_id, executable, String(timeoutMs)], {
      cwd: workspace, detached: true, stdio: ['pipe', 'ignore', 'ignore'], shell: false,
    });
    child.once('error', rejectLaunch);
    child.stdin.once('error', rejectLaunch);
    child.stdin.end(JSON.stringify(input), () => resolve(undefined));
    child.unref();
  });
}

/**
 * @param {{stateRoot:string, workspace:string, identity:string, executable:string, timeoutMs:number, store:RunStore, run:Run, input:Invocation, signal?:AbortSignal}} options
 * @returns {Promise<ToolOutcome>}
 */
export async function executeReservedFullAccess({ stateRoot, workspace, identity, executable, timeoutMs, store, run, input, signal }) {
  if (!store.publishClaim(run, 'owner', process.pid)) {
    const saved = store.outcome(run);
    return saved ? { body: saved.body, isError: saved.is_error }
      : reject('RUN_INTERRUPTED', 'The Claude run was closed before the worker could start', run.run_id);
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  function pollCancellation() {
    try {
      if (store.isCancelled(run)) abort();
    } catch {
      abort();
    }
  }
  if (signal?.aborted) abort();
  pollCancellation();
  const timer = setInterval(pollCancellation, 200);
  timer.unref();
  /** @type {ToolOutcome} */
  let outcome;
  let cleanupVerified = true;
  try {
    if (controller.signal.aborted) {
      outcome = reject('CANCELLED', 'Claude run was cancelled before launch', run.run_id);
    } else if (run.git_head !== null && gitHead(workspace) !== run.git_head) {
      outcome = reject('TARGET_DIVERGED', 'Workspace HEAD changed before Claude launched. Inspect the current checkout.', run.run_id);
    } else {
      const runtime = await runFullAccessExecution({
        executable, workspaceRoot: workspace, timeoutMs, ...input, model: run.model,
        resumeSessionId: run.resume ? run.session_id : undefined,
        newSessionId: run.resume ? undefined : run.session_id,
        signal: controller.signal,
        spawn: async (options) => {
          cleanupVerified = false;
          const result = await spawnProcess({
            ...options, executable: process.execPath,
            args: [WORKER, 'claude', stateRoot, identity, run.run_id, String(process.pid), options.executable, ...options.args],
          });
          cleanupVerified = result.cleanup.processGroupAbsent !== false;
          const spawnCode = result.error ? null : store.spawnError(run);
          return spawnCode
            ? { ...result, error: Object.assign(new Error('Claude executable could not be started'), { code: spawnCode }) }
            : result;
        },
      });
      outcome = buildExecutionOutcome(runtime, { stateRoot, identity, workspace, timeoutMs, run, maxBudgetUsd: input.maxBudgetUsd });
    }
  } catch {
    outcome = {
      body: failureEnvelope('CLAUDE_PROCESS_FAILED', 'Claude execution could not be finalized. Inspect the workspace.',
        { request_id: run.run_id, claude_started: store.claim(run, 'child')?.pid != null }),
      isError: true,
    };
  } finally {
    clearInterval(timer);
    signal?.removeEventListener('abort', abort);
  }

  const code = /** @type {{code?:string}|undefined} */ (outcome.body.error)?.code;
  const state = outcome.isError ? code === 'CANCELLED' ? 'cancelled' : 'failed' : 'completed';
  const savedBody = { ...outcome.body };
  if (typeof savedBody.response === 'string') {
    if (run.mode === 'synchronous' && run.idempotency_hash === null) {
      delete savedBody.response;
      savedBody.response_stored = false;
    } else if (savedBody.response.length > RESULT_CHARACTERS) {
      savedBody.response = savedBody.response.slice(0, RESULT_CHARACTERS);
      savedBody.response_truncated = true;
    }
  }
  store.finish(run, { state, body: savedBody, is_error: outcome.isError, cleanup_verified: cleanupVerified });
  return outcome;
}

/**
 * @param {Awaited<ReturnType<typeof runFullAccessExecution>>} runtime
 * @param {{stateRoot:string, identity:string, workspace:string, timeoutMs:number, run:Run, maxBudgetUsd?:number}} context
 * @returns {ToolOutcome}
 */
function buildExecutionOutcome(runtime, { stateRoot, identity, workspace, timeoutMs, run, maxBudgetUsd }) {
  if (runtime.status === 'failed') {
    return { body: { ...runtime, request_id: run.run_id }, isError: true };
  }
  let metadataStatus = 'not_available';
  let resumable = false;
  if (runtime.session_id) {
    try {
      recordFullAccessSession({
        stateRoot, sessionId: runtime.session_id, workspaceIdentity: identity,
        model: run.model, usage: runtime.usage,
      });
      metadataStatus = 'recorded';
      resumable = true;
    } catch {
      metadataStatus = 'update_failed';
      process.stderr.write('[claude-delegator] full-access session metadata update failed\n');
      if (run.resume) {
        try {
          resumable = loadFullAccessSession({ stateRoot, sessionId: run.session_id })?.workspace_identity_hash === identity;
        } catch { /* the session registry is unavailable */ }
      }
    }
  }
  if (runtime.status === 'budget_exceeded') {
    return {
      body: failureEnvelope('BUDGET_EXCEEDED',
        'Claude reached the invocation budget. Inspect the workspace before continuing.',
        { request_id: run.run_id, reason_code: 'CLAUDE_MAX_BUDGET_USD',
          claude_started: true, partial_result_available: metadataStatus === 'recorded' }),
      isError: true,
    };
  }
  return reply({
    request_id: run.run_id,
    run_id: run.run_id,
    execution_mode: FULL_ACCESS_EXECUTION_MODE,
    workspace_root: workspace,
    response: runtime.response,
    session_id: runtime.session_id,
    session: {
      id: runtime.session_id,
      operation: run.resume ? 'resumed' : 'created',
      resumable,
      metadata_status: metadataStatus,
    },
    usage: runtime.usage,
    permission_denials: runtime.permission_denials,
    authority: {
      effective_identity: 'current_os_user',
      bridge_privilege_escalation: false,
      bridge_sandbox: false,
      bridge_path_restrictions: false,
      bridge_command_allowlist: false,
      bridge_network_restrictions: false,
      bridge_budget_cap: false,
      claude_budget_cap_usd: maxBudgetUsd ?? null,
      requested_permission_mode: 'bypassPermissions',
      dangerously_skip_permissions: true,
      settings_sources: ['user', 'project', 'local'],
      tools: 'default',
    },
    operational_limits: {
      timeout_ms: timeoutMs,
      max_budget_usd: maxBudgetUsd ?? null,
      max_stdout_bytes: FULL_ACCESS_LIMITS.stdout_bytes,
      max_stderr_bytes: FULL_ACCESS_LIMITS.stderr_bytes,
      cancellation: true,
      process_group_supervision: true,
    },
  });
}

/**
 * @param {{stateRoot:string, executable:string, timeoutMs:number, workspacePolicy:Parameters<typeof authorizeWorkspace>[1]}} config
 */
export function createFullAccessRunHandlers({ stateRoot, executable, timeoutMs, workspacePolicy }) {
  /** @param {Record<string,unknown>} input @param {CallContext} context @param {'synchronous'|'background'} mode */
  async function start(input, { signal }, mode) {
    const problems = validateFullAccessInput(input);
    if (mode === 'background' && input.idempotency_key === undefined) problems.push('idempotency_key is required');
    if (problems.length) return reject('INVALID_INPUT', problems.join('; '));
    const workspace = await authorizeWorkspace(input.workspace_root, workspacePolicy);
    if (!workspace.ok || !workspace.canonical) return reject(workspace.code ?? 'WORKSPACE_NOT_ALLOWED', workspace.message ?? 'workspace is not allowed');
    if (signal.aborted) return reject('CANCELLED', 'Claude execution was cancelled before admission');
    const identity = fullAccessWorkspaceIdentity(workspace.canonical);
    const store = openFullAccessRunStore(stateRoot, identity);
    const resume = normalizeFullAccessSessionId(input.resume_session_id);
    const model = typeof input.model === 'string' ? input.model : null;
    /** @type {Invocation} */
    const invocation = {
      task: /** @type {string} */ (input.task),
      effort: typeof input.effort === 'string' ? input.effort : 'high',
      ...(typeof input.max_budget_usd === 'number' ? { maxBudgetUsd: input.max_budget_usd } : {}),
    };
    const requestHash = hashDomain('full-access-run-request', { mode, resume, model, ...invocation });
    const keyHash = typeof input.idempotency_key === 'string'
      ? hashDomain('full-access-run-idempotency', input.idempotency_key) : null;
    try {
      let run = store.replay(keyHash, requestHash);
      if (run) return reply({ run: store.inspect(run), replayed: true });

      let previousModel = null;
      if (resume) {
        const session = loadFullAccessSession({ stateRoot, sessionId: resume });
        if (session && session.workspace_identity_hash !== identity) {
          return reject('SESSION_SCOPE_MISMATCH', 'Claude session belongs to another workspace');
        }
        const previous = session ?? store.findSession(resume);
        if (!previous) return reject('SESSION_NOT_FOUND', 'Claude session is not registered for this workspace');
        previousModel = previous.model;
      }
      const reserved = store.reserve({
        mode, session_id: resume ?? randomUUID(), resume: resume !== null,
        model: model ?? previousModel ?? 'sonnet', git_head: gitHead(workspace.canonical),
        request_hash: requestHash, idempotency_hash: keyHash,
      });
      run = reserved.run;
      if (reserved.replayed) return reply({ run: store.inspect(run), replayed: true });

      const options = { stateRoot, workspace: workspace.canonical, identity, executable, timeoutMs, run, input: invocation };
      if (mode === 'synchronous') return await executeReservedFullAccess({ ...options, store, signal });
      try {
        await launchWorker(options);
      } catch {
        if (store.publishClaim(run, 'owner', null)) {
          store.finish(run, {
            state: 'failed', is_error: true, cleanup_verified: true,
            body: reject('CLAUDE_PROCESS_FAILED', 'Claude background worker could not be started', run.run_id).body,
          });
        }
      }
      return reply({ run: store.inspect(run), replayed: false });
    } catch (error) {
      return stateError(error);
    }
  }

  /** @param {Record<string,unknown>} input @param {CallContext} context @param {'list'|'status'|'cancel'|'result'} action */
  async function control(input, { signal }, action) {
    const listing = action === 'list';
    const limit = input.limit;
    const runId = input.run_id;
    const valid = Object.keys(input).every((key) => key === 'workspace_root' || key === (listing ? 'limit' : 'run_id'))
      && (listing ? limit === undefined || (typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1 && limit <= 100)
        : validFullAccessRunId(runId));
    if (!valid) return reject('INVALID_INPUT', 'Invalid Claude run selector');
    const workspace = await authorizeWorkspace(input.workspace_root, workspacePolicy);
    if (!workspace.ok || !workspace.canonical) return reject(workspace.code ?? 'WORKSPACE_NOT_ALLOWED', workspace.message ?? 'workspace is not allowed');
    if (signal.aborted) return reject('CANCELLED', 'Claude run query was cancelled');
    try {
      const store = openFullAccessRunStore(stateRoot, fullAccessWorkspaceIdentity(workspace.canonical));
      if (listing) return reply({ runs: store.list(typeof limit === 'number' ? limit : 20) });
      const run = store.get(/** @type {string} */ (runId));
      if (!run) return reject('TASK_NOT_FOUND', 'Claude run does not exist in this workspace');
      const view = action === 'cancel' ? store.cancel(run) : store.inspect(run);
      if (action === 'result') {
        return reply({ run: view, result: view.finished_at === null ? null : store.outcome(run)?.body ?? null });
      }
      return reply({ run: view });
    } catch (error) {
      return stateError(error);
    }
  }

  /** @type {Record<string,(args:Record<string,unknown>, context:CallContext)=>Promise<ToolOutcome>>} */
  const handlers = {
    claude_execute: (args, ctx) => start(args, ctx, 'synchronous'),
    claude_execute_start: (args, ctx) => start(args, ctx, 'background'),
    claude_execute_list: (args, ctx) => control(args, ctx, 'list'),
    claude_execute_status: (args, ctx) => control(args, ctx, 'status'),
    claude_execute_cancel: (args, ctx) => control(args, ctx, 'cancel'),
    claude_execute_result: (args, ctx) => control(args, ctx, 'result'),
  };
  return new Map(Object.entries(handlers));
}
