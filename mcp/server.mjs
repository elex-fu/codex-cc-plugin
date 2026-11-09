/** MCP 2025-06-18 server for sealed, managed, and direct full-access Claude execution. */

import { appendFileSync, lstatSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveSources, SOURCE_POLICY_V2 } from './sources.mjs';
import { buildCapsule, serializeCapsule } from './capsule.mjs';
import { runOneShotConsult } from './runtime-adapter.mjs';
import { FULL_ACCESS_INPUT_SCHEMA } from './full-access-runtime.mjs';
import { fullAccessWorkspaceIdentity, listFullAccessSessions } from './full-access-session-store.mjs';
import { createFullAccessRunHandlers, FULL_ACCESS_RUN_TOOL_SCHEMAS } from './full-access-tools.mjs';
import {
  validateConsultResult,
  buildConsultResult,
  CONSULT_OUTPUT_SCHEMA,
  sealConsultResult,
} from './result-parser.mjs';
import { scanForSecrets } from './secret-canary.mjs';
import { CONSULT_INPUT_SCHEMA, LIMITS, validateConsultInput } from './schema/consult-schema.mjs';
import { evaluateCapability } from './capability-gate.mjs';
import { resolveExecutableIdentity } from './setup-probe.mjs';
import { assertValidFailureEnvelope, failureEnvelope } from './schema/error-envelope.mjs';
import { isValidErrorCode } from './errors.mjs';
import { createJsonlReader, createJsonlWriter } from './jsonl-transport.mjs';
import { createMcpLifecycle } from './mcp-lifecycle.mjs';
import { SchedulerError, createRequestScheduler } from './request-scheduler.mjs';
import { projectToolResult, TOOL_RESULT_OUTPUT_SCHEMA } from './tool-result-projection.mjs';
import { resolveRuntimeState } from './runtime-state.mjs';
import { resolvePublishedReportsRoot } from './qualification-store.mjs';
import { runQualification } from './qualification-runner.mjs';
import { authorizeWorkspace, resolveWorkspacePolicy } from './workspace-policy.mjs';
import { lookPath } from './bin-resolver.mjs';
import { isTaskLedgerSupported, taskLedgerCapability } from './task-ledger.mjs';
import { createTurnModel, turnCapsFor } from './task-model.mjs';
import { loadSandboxQualification } from './sandbox-backend.mjs';
import { probeProjectCommandPolicy } from './project-command-probe.mjs';
import {
  TASK_TOOL_SCHEMAS,
  createTaskToolHandlers,
  openManagedTaskLedger,
} from './task-tools.mjs';

/** @typedef {import('./schema/consult-schema.mjs').ConsultInput} ConsultInput */
/** @typedef {{code?:string,message?:string}} UnknownError */

const CLAUDE_EXECUTABLE = process.env.CLAUDE_EXECUTABLE
  || lookPath('claude')
  || lookPath('claude', '')
  || 'claude';
const WORKSPACE_POLICY = resolveWorkspacePolicy(process.env);
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_STATE = resolveRuntimeState();
const HOST_ID = process.env.CODEX_CC_HOST_ID || 'local';
const ALLOWED_HOST_IDS = new Set(['local', 'codex_cli', 'codex_desktop']);
if (!ALLOWED_HOST_IDS.has(HOST_ID)) {
  throw new Error(`invalid CODEX_CC_HOST_ID: ${HOST_ID}; must be one of ${[...ALLOWED_HOST_IDS].join(', ')}`);
}
const RUNTIME_PROFILE = process.env.CODEX_CC_RUNTIME_PROFILE || 'stateless-r1';

/** @param {string} name @param {number} fallback @param {number} minimum @param {number} maximum */
function integerConfig(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`invalid ${name}`);
  return value;
}

const MAX_CONCURRENT = integerConfig('CODEX_CC_MAX_CONCURRENT', 1, 1, 4);
const MAX_QUEUE = integerConfig('CODEX_CC_MAX_QUEUE', 8, 0, 64);
const QUEUE_TIMEOUT_MS = integerConfig('CODEX_CC_QUEUE_TIMEOUT_MS', 30_000, 1, 300_000);
const SHUTDOWN_TIMEOUT_MS = integerConfig('CODEX_CC_SHUTDOWN_TIMEOUT_MS', 15_000, 1_000, 120_000);
const MAX_FRAME_BYTES = integerConfig('CODEX_CC_MAX_FRAME_BYTES', 33_554_432, 1_048_576, 67_108_864);
const CONSULT_TIMEOUT_MS = integerConfig('CODEX_CC_CONSULT_TIMEOUT_MS', 3_600_000, 1_000, 3_600_000);
const EXECUTE_TIMEOUT_MS = integerConfig('CODEX_CC_EXECUTE_TIMEOUT_MS', 3_600_000, 1_000, 7_200_000);
const FULL_ACCESS_HANDLERS = createFullAccessRunHandlers({
  stateRoot: RUNTIME_STATE.state_root,
  executable: CLAUDE_EXECUTABLE,
  timeoutMs: EXECUTE_TIMEOUT_MS,
  workspacePolicy: WORKSPACE_POLICY,
});

const SERVER_INFO = Object.freeze({ name: 'claude-delegator', version: '0.1.0' });
const SERVER_CAPABILITIES = Object.freeze({ tools: { listChanged: true } });

const CLAUDE_SETUP_TOOL_SCHEMA = Object.freeze({
  name: 'claude_setup',
  description: 'Plan qualification without model use (dry_run=true), or run and atomically publish bounded S0-S2 qualification using at most two model calls (dry_run=false). An optional workspace_root adds a read-only project command-policy readiness diagnostic.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      dry_run: { type: 'boolean', description: 'Plan the setup canary without invoking the model.', default: true },
      workspace_root: {
        type: 'string',
        minLength: 1,
        maxLength: 4096,
        description: 'Optional absolute project root for read-only command-policy/executable readiness diagnostics.',
      },
    },
  },
  outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
});

const BRIDGE_STATUS_TOOL_SCHEMA = Object.freeze({
  name: 'claude_bridge_status',
  description: 'Return non-sensitive bridge queue and lifecycle status.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
});

const CONSULT_TOOL_SCHEMA = Object.freeze({
  name: 'claude_consult',
  description: 'Delegate a bounded, sealed-context analysis to the local Claude Code CLI.',
  inputSchema: CONSULT_INPUT_SCHEMA,
  outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
});

const FULL_ACCESS_TOOL_SCHEMA = Object.freeze({
  name: 'claude_execute',
  description: 'Default Claude development execution: run or resume Claude directly in the requested workspace as the current OS user, with all default tools, host environment, user/project/local settings, hooks and configured MCP available, permission checks bypassed, and no Bridge path, command, network, qualification, or default dollar-budget gate. May directly modify files and external systems. execution_mode is optional and defaults to "full_access"; use sealed consultation or managed task tools when the user requests restrictions.',
  inputSchema: FULL_ACCESS_INPUT_SCHEMA,
  outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
});

const FULL_ACCESS_SESSION_LIST_TOOL_SCHEMA = Object.freeze({
  name: 'claude_execute_session_list',
  description: 'List resumable Claude full-access sessions bound to one authorized canonical workspace. The session index contains metadata and aggregate usage only.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      workspace_root: {
        type: 'string',
        minLength: 1,
        maxLength: 4096,
        description: 'Absolute workspace directory whose resumable sessions should be listed.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        default: 20,
      },
    },
    required: ['workspace_root'],
  },
  outputSchema: TOOL_RESULT_OUTPUT_SCHEMA,
});

/** @param {AbortSignal} [signal] */
async function consultCapability(signal) {
  signal?.throwIfAborted();
  let reportsRoot;
  try {
    let pointerExists = false;
    try { lstatSync(resolve(RUNTIME_STATE.qualification_root, 'current.json')); pointerExists = true; }
    catch (error) {
      if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ENOENT') throw error;
    }
    if (RUNTIME_STATE.reports_mode === 'direct' && !pointerExists) {
      reportsRoot = RUNTIME_STATE.qualification_root;
    } else {
      if (!pointerExists) {
        return { available: false, reason_code: 'REPORT_MISSING', computed_status: 'failed', verified_stages: [], report_hash: null };
      }
      reportsRoot = resolvePublishedReportsRoot(RUNTIME_STATE.qualification_root);
    }
  } catch {
    return { available: false, reason_code: 'REPORT_INVALID', computed_status: 'failed', verified_stages: [], report_hash: null };
  }
  try {
    return await evaluateCapability({
      reportsRoot,
      pluginRoot: PLUGIN_ROOT,
      hostId: HOST_ID,
      runtimeProfile: RUNTIME_PROFILE,
      claudeExecutable: CLAUDE_EXECUTABLE,
      workspacePolicy: WORKSPACE_POLICY,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      available: false,
      reason_code: 'BINDING_UNAVAILABLE',
      computed_status: 'failed',
      verified_stages: [],
      report_hash: null,
    };
  }
}

/**
 * Stable, setup-level projection of the project command-policy probe.  The
 * probe result is intentionally reduced to hashes, command IDs and bounded
 * availability states: argv, executable paths and policy bodies never cross
 * the MCP boundary.  This object is diagnostic evidence only; it is never
 * consulted by task creation or task-run gates.
 */
export const PROJECT_COMMAND_READINESS_SCHEMA_VERSION = 1;

/** @param {unknown} probe @param {boolean} requested */
export function projectCommandPolicyReadiness(probe, requested = true) {
  const base = {
    schema_version: PROJECT_COMMAND_READINESS_SCHEMA_VERSION,
    diagnostic_only: true,
    requested,
    policy_hash: null,
    commands: [],
  };
  if (!requested) {
    return {
      ...base,
      status: 'not_requested',
      code: 'WORKSPACE_ROOT_NOT_PROVIDED',
    };
  }
  if (!probe || typeof probe !== 'object' || Array.isArray(probe)) {
    return {
      ...base,
      status: 'rejected',
      code: 'PROJECT_COMMAND_PROBE_INVALID',
    };
  }
  const value = /** @type {Record<string, unknown>} */ (probe);
  const status = value.status;
  if (status !== 'qualified' && status !== 'unavailable' && status !== 'rejected') {
    return {
      ...base,
      status: 'rejected',
      code: 'PROJECT_COMMAND_PROBE_INVALID',
    };
  }
  const policyHash = value.policy_hash;
  const commandsValue = value.commands;
  /** @type {Array<{command_id:string,status:'qualified'|'unavailable',qualification_id:string|null,reason_code:string|null}>} */
  const commands = [];
  if (commandsValue !== undefined) {
    if (!Array.isArray(commandsValue) || commandsValue.length > 32) {
      return {
        ...base,
        status: 'rejected',
        code: 'PROJECT_COMMAND_PROBE_INVALID',
      };
    }
    for (const entry of commandsValue) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          ...base,
          status: 'rejected',
          code: 'PROJECT_COMMAND_PROBE_INVALID',
        };
      }
      const command = /** @type {Record<string, unknown>} */ (entry);
      if (typeof command.command_id !== 'string' || command.command_id.length === 0 || command.command_id.length > 128) {
        return {
          ...base,
          status: 'rejected',
          code: 'PROJECT_COMMAND_PROBE_INVALID',
        };
      }
      if (command.status !== 'qualified' && command.status !== 'unavailable') {
        return {
          ...base,
          status: 'rejected',
          code: 'PROJECT_COMMAND_PROBE_INVALID',
        };
      }
      const qualificationId = command.qualification_id;
      const reasonCode = command.reason_code;
      if (qualificationId !== undefined
        && (typeof qualificationId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(qualificationId))) {
        return {
          ...base,
          status: 'rejected',
          code: 'PROJECT_COMMAND_PROBE_INVALID',
        };
      }
      if (reasonCode !== undefined
        && (typeof reasonCode !== 'string' || reasonCode.length === 0 || reasonCode.length > 128)) {
        return {
          ...base,
          status: 'rejected',
          code: 'PROJECT_COMMAND_PROBE_INVALID',
        };
      }
      commands.push({
        command_id: command.command_id,
        status: command.status,
        qualification_id: qualificationId ?? null,
        reason_code: reasonCode ?? null,
      });
    }
  }
  return {
    ...base,
    status,
    code: typeof value.code === 'string' && value.code.length > 0 && value.code.length <= 128
      ? value.code
      : null,
    policy_hash: typeof policyHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(policyHash) ? policyHash : null,
    commands,
  };
}

/**
 * Project the current capability gates into the Codex-facing development
 * readiness contract. The bridge never claims that a profile is available
 * when one of its independent gates is missing; the missing reasons are
 * intentionally actionable and contain no host paths or credentials.
 * @param {{available:boolean, reason_code?:string, computed_status?:string}} modelGate
 * @param {{qualified:boolean, reason?:string}} sandboxGate
 * @param {boolean} [ledgerAvailable]
 * @param {Record<string, unknown>} [projectCommandPolicy]
 */
export function buildManagedDevelopmentReadiness(
  modelGate,
  sandboxGate,
  ledgerAvailable = isTaskLedgerSupported(),
  projectCommandPolicy = projectCommandPolicyReadiness(undefined, false),
) {
  const ledgerCapability = taskLedgerCapability();
  const ledgerReason = ledgerAvailable
    ? ledgerCapability.reason
    : 'node:sqlite unavailable; managed task ledger is disabled';
  const modelReason = modelGate.available
    ? 'current S0-S2 consult qualification is available'
    : `consult qualification unavailable (${modelGate.reason_code ?? modelGate.computed_status ?? 'unknown'})`;
  const sandboxReason = sandboxGate.qualified
    ? 'current sandbox backend qualification is available'
    : (sandboxGate.reason ?? 'sandbox backend is not qualified');
  const baseAvailable = ledgerAvailable && modelGate.available;
  const profiles = {
    plan_only: { available: baseAvailable, reason: baseAvailable ? 'ready' : `${ledgerReason}; ${modelReason}` },
    patch_only: { available: baseAvailable, reason: baseAvailable ? 'ready' : `${ledgerReason}; ${modelReason}` },
    patch_test: {
      available: baseAvailable && sandboxGate.qualified,
      reason: baseAvailable && sandboxGate.qualified ? 'ready' : `${ledgerReason}; ${modelReason}; ${sandboxReason}`,
    },
  };
  return {
    ledger: { available: ledgerAvailable, reason: ledgerReason },
    model: { available: modelGate.available, reason: modelReason },
    sandbox: { available: sandboxGate.qualified, reason: sandboxReason },
    plan_only: profiles.plan_only,
    patch_only: profiles.patch_only,
    patch_test: profiles.patch_test,
    node_runtime: { version: process.versions.node, minimum_for_tasks: '22.5.0' },
    // Keep the grouped view for clients that render profile cards; the
    // top-level fields above are the stable wire contract used by Skill code.
    profiles,
    project_command_policy: projectCommandPolicy,
    orchestration: {
      task_tools: ledgerAvailable,
      codex_applies_main_workspace_patch: true,
      bridge_writes_main_workspace: false,
      recovery_requires_explicit_decision: true,
    },
  };
}

/** @param {Record<string,unknown>} gate @param {string} requestId */
function capabilityUnavailable(gate, requestId) {
  return failureEnvelope(
    'CAPABILITY_UNAVAILABLE',
    'claude_consult is unavailable until claude_setup qualification succeeds',
    {
      request_id: requestId,
      reason_code: gate.reason_code,
      computed_status: gate.computed_status,
      ...(typeof gate.report_hash === 'string' ? { report_hash: gate.report_hash } : {}),
    },
  );
}

/** @param {string} requestId @param {string} message */
function cancelledBody(requestId, message = 'Claude consult was cancelled') {
  return failureEnvelope('CANCELLED', message, { request_id: requestId, claude_started: false });
}

/**
 * @param {Record<string,unknown>} input
 * @param {{signal:AbortSignal}} context
 * @returns {Promise<{body:Record<string,unknown>,isError:boolean}>}
 */
async function handleConsult(input, { signal }) {
  const requestId = randomUUID();
  if (signal.aborted) return { body: cancelledBody(requestId), isError: true };
  const schemaProblems = validateConsultInput(input);
  if (schemaProblems.length > 0) {
    return { body: failureEnvelope('INVALID_INPUT', schemaProblems.join('; '), { request_id: requestId }), isError: true };
  }

  const {
    task,
    workspace_root,
    profile = 'review',
    context = {},
    sources = [],
    model = 'sonnet',
    effort = 'medium',
  } = /** @type {ConsultInput} */ (input);

  const workspace = await authorizeWorkspace(workspace_root, WORKSPACE_POLICY);
  if (!workspace.ok) {
    return {
      body: failureEnvelope(
        workspace.code || 'WORKSPACE_NOT_ALLOWED',
        workspace.message || 'workspace is not allowed',
        { request_id: requestId },
      ),
      isError: true,
    };
  }
  if (signal.aborted) return { body: cancelledBody(requestId), isError: true };

  let sourceResolution;
  try {
    sourceResolution = await resolveSources(sources, {
      workspaceRoot: /** @type {string} */ (workspace.canonical),
      allowedRoots: workspace.allowed_roots,
      policy: SOURCE_POLICY_V2,
    });
  } catch (error) {
    const caught = /** @type {UnknownError} */ (error);
    const code = isValidErrorCode(caught.code) ? caught.code : 'INTERNAL_ERROR';
    return {
      body: failureEnvelope(
        code,
        code === 'INTERNAL_ERROR' ? 'Source resolution failed' : 'Source request rejected',
        { request_id: requestId },
      ),
      isError: true,
    };
  }
  if (signal.aborted) return { body: cancelledBody(requestId), isError: true };
  const resolvedSources = [...sourceResolution.sources];

  const secretSourceIds = new Set();
  for (const source of resolvedSources) {
    if (scanForSecrets(source.content).length > 0) secretSourceIds.add(source.id);
  }
  if (secretSourceIds.size > 0) {
    return {
      body: failureEnvelope(
        'SOURCE_DENIED',
        `secret-like content detected in ${secretSourceIds.size} source(s)`,
        { request_id: requestId },
      ),
      isError: true,
    };
  }

  const capsule = buildCapsule({ task, context, sources: resolvedSources, profile, model });
  const serializedCapsule = serializeCapsule(capsule);
  const capsuleBytes = Buffer.byteLength(serializedCapsule, 'utf8');
  if (capsuleBytes > LIMITS.CAPSULE_MAX_BYTES) {
    return {
      body: failureEnvelope(
        'CONTEXT_TOO_LARGE',
        `capsule_bytes exceeds ${LIMITS.CAPSULE_MAX_BYTES}`,
        { request_id: requestId, claude_started: false },
      ),
      isError: true,
    };
  }

  const adapterResult = await runOneShotConsult({
    executable: CLAUDE_EXECUTABLE,
    capsule: /** @type {import('./runtime-adapter.mjs').RuntimeCapsule} */ (capsule),
    serializedCapsule,
    outputSchema: CONSULT_OUTPUT_SCHEMA,
    model,
    effort,
    timeoutMs: CONSULT_TIMEOUT_MS,
    signal,
  });
  if (adapterResult.status !== 'success') {
    const failure = { ...adapterResult, request_id: requestId };
    assertValidFailureEnvelope(failure);
    return { body: failure, isError: true };
  }

  const sealedResult = sealConsultResult(
    /** @type {Record<string,unknown>} */ (adapterResult.value),
  );
  const validation = validateConsultResult(
    sealedResult,
    /** @type {Parameters<typeof validateConsultResult>[1]} */ (resolvedSources),
  );
  const result = buildConsultResult({
    requestId,
    validation,
    raw: sealedResult,
    usage: adapterResult.usage,
    sourcePolicy: {
      version: SOURCE_POLICY_V2.version,
      protection: sourceResolution.source_protection,
      source_count: sourceResolution.budget.source_count,
      total_selected_bytes: sourceResolution.budget.total_selected_bytes,
      total_selected_lines: sourceResolution.budget.total_selected_lines,
      capsule_bytes: capsuleBytes,
    },
  });
  return { body: result, isError: result.status === 'failed' };
}

/**
 * @param {Record<string,unknown>} input
 * @param {{signal:AbortSignal}} context
 * @returns {Promise<{body:Record<string,unknown>,isError:boolean}>}
 */
async function handleFullAccessSessionList(input, { signal }) {
  const requestId = randomUUID();
  const suppliedLimit = input.limit;
  const validLimit = suppliedLimit === undefined
    || (typeof suppliedLimit === 'number'
      && Number.isSafeInteger(suppliedLimit)
      && suppliedLimit >= 1
      && suppliedLimit <= 100);
  if (Object.keys(input).some((key) => !['workspace_root', 'limit'].includes(key))
    || typeof input.workspace_root !== 'string'
    || input.workspace_root.length < 1
    || input.workspace_root.length > 4096
    || !validLimit) {
    return {
      body: failureEnvelope('INVALID_INPUT', 'session list input is invalid', {
        request_id: requestId,
        claude_started: false,
      }),
      isError: true,
    };
  }
  if (signal.aborted) {
    return {
      body: failureEnvelope('CANCELLED', 'session listing was cancelled', {
        request_id: requestId,
        claude_started: false,
      }),
      isError: true,
    };
  }
  const workspace = await authorizeWorkspace(input.workspace_root, WORKSPACE_POLICY);
  if (!workspace.ok || typeof workspace.canonical !== 'string') {
    return {
      body: failureEnvelope(
        workspace.code || 'WORKSPACE_NOT_ALLOWED',
        workspace.message || 'workspace is not allowed',
        { request_id: requestId, claude_started: false },
      ),
      isError: true,
    };
  }
  try {
    const result = listFullAccessSessions({
      stateRoot: RUNTIME_STATE.state_root,
      workspaceIdentity: fullAccessWorkspaceIdentity(workspace.canonical),
      limit: typeof input.limit === 'number' ? input.limit : 20,
    });
    return {
      body: {
        status: 'completed',
        request_id: requestId,
        workspace_root: workspace.canonical,
        sessions: result.sessions,
        invalid_record_count: result.invalid_record_count,
        privacy: {
          task_text_stored: false,
          response_text_stored: false,
          workspace_path_stored_in_session_record: false,
        },
      },
      isError: false,
    };
  } catch {
    return {
      body: failureEnvelope('SESSION_VERSION_MISMATCH', 'Claude session metadata could not be listed safely', {
        request_id: requestId,
        claude_started: false,
      }),
      isError: true,
    };
  }
}

/**
 * Collect the optional setup-level project command diagnostic without ever
 * allowing it to influence qualification or task gates.  Workspace
 * authorization is the same explicit policy used by claude_consult; a
 * rejected root is represented in readiness rather than used for probing.
 * @param {unknown} workspaceRoot
 * @param {AbortSignal} signal
 */
async function setupProjectCommandReadiness(workspaceRoot, signal) {
  if (workspaceRoot === undefined) return projectCommandPolicyReadiness(undefined, false);
  signal.throwIfAborted();
  let workspace;
  try {
    workspace = await authorizeWorkspace(workspaceRoot, WORKSPACE_POLICY);
  } catch {
    workspace = { ok: false, code: 'WORKSPACE_NOT_ALLOWED' };
  }
  if (!workspace.ok) {
    return projectCommandPolicyReadiness({
      ok: false,
      status: 'rejected',
      code: workspace.code || 'WORKSPACE_NOT_ALLOWED',
    });
  }
  try {
    const canonicalWorkspace = workspace.canonical;
    if (typeof canonicalWorkspace !== 'string') {
      return projectCommandPolicyReadiness({
        ok: false,
        status: 'rejected',
        code: 'WORKSPACE_NOT_ALLOWED',
      });
    }
    const probe = probeProjectCommandPolicy(canonicalWorkspace);
    signal.throwIfAborted();
    return projectCommandPolicyReadiness(probe);
  } catch (error) {
    if (signal.aborted) throw error;
    return projectCommandPolicyReadiness({
      ok: false,
      status: 'rejected',
      code: 'PROJECT_COMMAND_PROBE_FAILED',
    });
  }
}

/** @param {Record<string,unknown>} input @param {{signal:AbortSignal}} context */
async function handleSetup(input, { signal }) {
  const requestId = randomUUID();
  if (Object.keys(input).some((key) => !['dry_run', 'workspace_root'].includes(key))
    || (input.dry_run !== undefined && typeof input.dry_run !== 'boolean')
    || (input.workspace_root !== undefined
      && (typeof input.workspace_root !== 'string'
        || input.workspace_root.length < 1
        || input.workspace_root.length > 4096))) {
    return { body: failureEnvelope('INVALID_INPUT', 'claude_setup input is invalid', { request_id: requestId }), isError: true };
  }
  try {
    const qualification = await runQualification({
      qualificationRoot: RUNTIME_STATE.qualification_root,
      pluginRoot: PLUGIN_ROOT,
      claudeExecutable: CLAUDE_EXECUTABLE,
      workspacePolicy: WORKSPACE_POLICY,
      hostId: HOST_ID,
      runtimeProfile: RUNTIME_PROFILE,
      dryRun: input.dry_run !== false,
      signal,
    });
    const modelGate = await consultCapability(signal);
    const sandboxGate = loadSandboxQualification(RUNTIME_STATE.state_root);
    const projectCommandPolicy = await setupProjectCommandReadiness(input.workspace_root, signal);
    const managedDevelopment = buildManagedDevelopmentReadiness(modelGate, sandboxGate, undefined, projectCommandPolicy);
    const body = qualification.qualification_published
      ? {
          qualification_published: true,
          model_invocations: qualification.model_invocations,
          generation_id: qualification.generation_id,
          generation_hash: qualification.generation_hash,
          report_hashes: qualification.report_hashes,
          managed_development: managedDevelopment,
          request_id: requestId,
        }
      : {
          qualification_published: false,
          model_invocations: 0,
          plan: qualification.plan,
          managed_development: managedDevelopment,
          request_id: requestId,
        };
    return { body, isError: false };
  } catch (error) {
    const caught = /** @type {UnknownError} */ (error);
    const code = signal.aborted ? 'CANCELLED' : isValidErrorCode(caught.code) ? caught.code : 'CAPABILITY_PROBE_FAILED';
    // Keep the public message generic, but project a bounded diagnostic code
    // so a Host can distinguish a stale/invalid qualification, binding
    // failure, or S1 canary failure without receiving raw paths, stderr, or
    // provider details.  This never turns a failed setup into authorization.
    const message = typeof caught.message === 'string' ? caught.message : '';
    const reasonCode = code === 'CANCELLED'
      ? 'CANCELLED'
      : /binding/i.test(message)
        ? 'BINDING_UNAVAILABLE'
        : /minimal S1 qualification canary/i.test(message)
          ? 'S1_CANARY_FAILED'
          : /invalid current qualification|qualification report|REPORT_INVALID/i.test(message)
            ? 'REPORT_INVALID'
            : 'QUALIFICATION_FAILED';
    return {
      body: failureEnvelope(code, 'claude_setup failed', {
        request_id: requestId,
        reason_code: reasonCode,
        computed_status: 'failed',
      }),
      isError: true,
    };
  }
}

/** @param {Record<string,unknown>} params */
function parseToolCall(params) {
  const name = params.name;
  const args = params.arguments ?? {};
  if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) return null;
  return { name, args: /** @type {Record<string,unknown>} */ (args) };
}

/** @param {string|number} id */
function typedId(id) {
  return typeof id === 'string' ? `s:${id}` : `n:${id}`;
}

function main() {
  const scheduler = createRequestScheduler({
    maxConcurrent: MAX_CONCURRENT,
    maxQueue: MAX_QUEUE,
    queueTimeoutMs: QUEUE_TIMEOUT_MS,
  });
  // Control-plane calls must remain observable while a long managed turn
  // occupies the execution lane.  Without a separate scheduler, status,
  // result and cancel requests queue behind the Claude process and can hit
  // QUEUE_TIMEOUT even though the task itself is healthy.
  const controlScheduler = createRequestScheduler({
    maxConcurrent: 1,
    maxQueue: Math.max(8, MAX_QUEUE),
    queueTimeoutMs: QUEUE_TIMEOUT_MS,
  });
  const lifecycle = createMcpLifecycle({ serverInfo: SERVER_INFO, capabilities: SERVER_CAPABILITIES });
  const writer = createJsonlWriter(process.stdout);
  const controlActive = new Set();
  /** @type {Promise<void>|undefined} */
  let shutdownPromise;
  let exitCode = 0;

  // R2 managed-task tools: capability-gated on node:sqlite (plan §16 —
  // tools appear only when the ledger backend is qualified). The ledger is
  // opened lazily so hosts that never use R2 pay nothing, and boot recovery
  // (running → interrupted, journaled) runs exactly once on first open.
  /** @type {{ledger: import('./task-ledger.mjs').TaskLedger, handlers: ReturnType<typeof createTaskToolHandlers>} | null} */
  let taskToolState = null;
  function taskHandlers() {
    if (!isTaskLedgerSupported()) return null;
    if (!taskToolState) {
      const ledger = openManagedTaskLedger(RUNTIME_STATE.state_root);
      taskToolState = {
        ledger,
        handlers: createTaskToolHandlers({
          ledger,
          tasksDir: resolve(RUNTIME_STATE.state_root, 'tasks'),
          // The run tool spawns Claude, so it inherits the consult
          // capability gate: no current S0-S2 qualification, no model.
          // A TaskSpec model_policy pins the resolved model + effort
          // (plan §2.1); the executable identity is checked in runTask.
          modelFactory: async ({ task, spec, signal }) => {
            const gate = await consultCapability(signal);
            if (!gate.available) return null;
            // Per-turn CLI ceilings track the task budget's remaining
            // balance, so a single turn can never overspend the TaskSpec
            // cap (plan §4.2) before the loop's loop-top check fires.
            const caps = turnCapsFor(spec, JSON.parse(/** @type {string} */ (task.budget_used)), { maxTurnTimeoutMs: CONSULT_TIMEOUT_MS });
            return createTurnModel({
              executable: CLAUDE_EXECUTABLE,
              timeoutMs: caps.timeoutMs,
              maxBudgetUsd: caps.maxBudgetUsd,
              ...(spec.model_policy?.resolved_model_id ? { model: spec.model_policy.resolved_model_id } : {}),
              ...(spec.model_policy?.effort ? { effort: spec.model_policy.effort } : {}),
            });
          },
          claudeExecutableIdentity: async () => {
            const identity = await resolveExecutableIdentity(CLAUDE_EXECUTABLE);
            return identity.status === 'ok' && typeof identity.fileHash === 'string' ? identity.fileHash : null;
          },
        }),
      };
    }
    return taskToolState.handlers;
  }

  const TASK_TOOL_HANDLERS = Object.freeze({
    claude_task_create: 'createTask',
    claude_task_status: 'taskStatus',
    claude_task_list: 'taskList',
    claude_task_cancel: 'taskCancel',
    claude_task_run: 'runTask',
    claude_task_continue: 'continueTask',
    claude_task_result: 'taskResult',
    claude_task_decide: 'taskDecide',
  });

  /** @param {Record<string,unknown>} response @param {string} [controlKey] */
  function sendResponse(response, controlKey) {
    const promise = writer.send(response);
    promise
      .catch(() => beginShutdown('writer_failure', 1))
      .finally(() => { if (controlKey) controlActive.delete(controlKey); });
    return promise;
  }

  /** @param {unknown} id @param {number} code @param {string} message */
  function protocolError(id, code, message) {
    return { jsonrpc: '2.0', id: typeof id === 'string' || Number.isSafeInteger(id) ? id : null, error: { code, message } };
  }

  function statusOutcome() {
    return projectToolResult({
      status: 'completed',
      request_id: randomUUID(),
      bridge: scheduler.snapshot(),
    });
  }

  /** @param {Record<string,unknown>} message @param {AbortSignal} signal */
  async function runData(message, signal) {
    if (message.method === 'tools/list') {
      const gate = await consultCapability(signal);
      const r1Tools = gate.available
        ? [CLAUDE_SETUP_TOOL_SCHEMA, BRIDGE_STATUS_TOOL_SCHEMA, CONSULT_TOOL_SCHEMA]
        : [CLAUDE_SETUP_TOOL_SCHEMA, BRIDGE_STATUS_TOOL_SCHEMA];
      const directTools = [
        ...r1Tools,
        FULL_ACCESS_TOOL_SCHEMA,
        FULL_ACCESS_SESSION_LIST_TOOL_SCHEMA,
        ...FULL_ACCESS_RUN_TOOL_SCHEMAS,
      ];
      const tools = isTaskLedgerSupported() ? [...directTools, ...TASK_TOOL_SCHEMAS] : directTools;
      return { jsonrpc: '2.0', id: message.id, result: { tools } };
    }
    const params = /** @type {Record<string,unknown>} */ (message.params ?? {});
    const call = parseToolCall(params);
    if (!call) return protocolError(message.id, -32602, 'Invalid tool call params');
    const taskHandlerName = /** @type {Record<string,string>} */ (TASK_TOOL_HANDLERS)[call.name];
    if (taskHandlerName) {
      const handlers = taskHandlers();
      if (!handlers) return protocolError(message.id, -32601, 'tool not found');
      const outcome = await /** @type {(input: Record<string,unknown>, context: {signal: AbortSignal}) => Promise<{body:Record<string,unknown>,isError:boolean}>} */ (
        /** @type {Record<string, unknown>} */ (handlers)[taskHandlerName]
      )(call.args, { signal });
      return { jsonrpc: '2.0', id: message.id, result: projectToolResult(outcome.body, { isError: outcome.isError }) };
    }
    if (call.name === 'claude_setup') {
      const outcome = await handleSetup(call.args, { signal });
      return { jsonrpc: '2.0', id: message.id, result: projectToolResult(outcome.body, { isError: outcome.isError }) };
    }
    const fullAccessHandler = FULL_ACCESS_HANDLERS.get(call.name);
    if (fullAccessHandler) {
      const outcome = await fullAccessHandler(call.args, { signal });
      return { jsonrpc: '2.0', id: message.id, result: projectToolResult(outcome.body, { isError: outcome.isError }) };
    }
    if (call.name === 'claude_execute_session_list') {
      const outcome = await handleFullAccessSessionList(call.args, { signal });
      return { jsonrpc: '2.0', id: message.id, result: projectToolResult(outcome.body, { isError: outcome.isError }) };
    }
    if (call.name === 'claude_consult') {
      const gate = await consultCapability(signal);
      if (!gate.available) {
        const body = capabilityUnavailable(gate, randomUUID());
        return { jsonrpc: '2.0', id: message.id, result: projectToolResult(body, { isError: true }) };
      }
      const outcome = await handleConsult(call.args, { signal });
      return { jsonrpc: '2.0', id: message.id, result: projectToolResult(outcome.body, { isError: outcome.isError }) };
    }
    return protocolError(message.id, -32601, 'tool not found');
  }

  /** @param {Record<string,unknown>} message @param {SchedulerError|unknown} error */
  function scheduledErrorResponse(message, error) {
    const code = error instanceof SchedulerError ? error.code : 'INTERNAL_ERROR';
    if (code === 'INTERNAL_ERROR') {
      // The client envelope stays generic (no internals leak), but the
      // original error MUST reach the operator — stderr is the MCP log
      // channel, and hosts don't always forward it, so also append to a
      // state-root log file. Masking it here cost a full trace run to
      // diagnose once already.
      try {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        const line = `${new Date().toISOString()} unhandled tool error: ${detail}\n`;
        process.stderr.write(`[claude-delegator] ${line}`);
        appendFileSync(resolve(RUNTIME_STATE.state_root, 'bridge-error.log'), line);
      } catch { /* logging must never throw */ }
    }
    if (message.method === 'tools/call') {
      const stableCode = code === 'QUEUE_FULL' || code === 'QUEUE_TIMEOUT' ? code : 'INTERNAL_ERROR';
      const body = failureEnvelope(
        stableCode,
        stableCode === 'QUEUE_FULL' ? 'bridge request queue is full'
          : stableCode === 'QUEUE_TIMEOUT' ? 'bridge request expired in queue'
            : 'tool request failed',
        { request_id: randomUUID(), claude_started: false },
      );
      return { jsonrpc: '2.0', id: message.id, result: projectToolResult(body, { isError: true }) };
    }
    return protocolError(message.id, code === 'QUEUE_FULL' || code === 'QUEUE_TIMEOUT' ? -32001 : -32603,
      code === 'QUEUE_FULL' ? 'Server busy' : code === 'QUEUE_TIMEOUT' ? 'Request queue timeout' : 'Internal error');
  }

  /** @param {Record<string,unknown>} message */
  function scheduleData(message, activeScheduler = scheduler) {
    const id = /** @type {string|number} */ (message.id);
    const key = typedId(id);
    if (controlActive.has(key) || scheduler.hasActive(id) || controlScheduler.hasActive(id)) {
      void sendResponse(protocolError(id, -32600, 'Duplicate active request ID'));
      return;
    }
    const isSetupCall = message.method === 'tools/call'
      && parseToolCall(/** @type {Record<string,unknown>} */ (message.params ?? {}))?.name === 'claude_setup';
    let ticket;
    try {
      ticket = activeScheduler.schedule({ requestId: id, run: (signal) => runData(message, signal) });
    } catch (error) {
      void sendResponse(scheduledErrorResponse(message, error));
      return;
    }

    void (async () => {
      let response;
      try {
        response = await ticket.result;
      } catch (error) {
        if (error instanceof SchedulerError && error.code === 'CANCELLED') {
          await ticket.finishResponse();
          return;
        }
        response = scheduledErrorResponse(message, error);
      }
      if (!ticket.commitResponse()) {
        await ticket.finishResponse();
        return;
      }
      try {
        await writer.send(response);
        if (isSetupCall && response.result && !response.result.isError) {
          const body = response.result.content?.[0]?.text;
          if (body && body.includes('"qualification_published":true')) {
            await writer.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
          }
        }
      } catch {
        void beginShutdown('writer_failure', 1);
      } finally {
        await ticket.finishResponse();
      }
    })().catch(() => beginShutdown('dispatcher_failure', 1));
  }

  /** @param {Record<string,unknown>} message */
  function handleDispatched(message) {
    const method = message.method;
    const hasId = Object.hasOwn(message, 'id');
    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const params = message.params;
        if (params && typeof params === 'object' && !Array.isArray(params)) {
          const requestId = /** @type {Record<string,unknown>} */ (params).requestId;
          if (typeof requestId === 'string' || Number.isSafeInteger(requestId)) {
            scheduler.cancel(/** @type {string|number} */ (requestId));
            controlScheduler.cancel(/** @type {string|number} */ (requestId));
          }
        }
      }
      return;
    }
    const id = /** @type {string|number} */ (message.id);
    const key = typedId(id);
    if (method === 'ping') {
      if (controlActive.has(key) || scheduler.hasActive(id)) {
        void sendResponse(protocolError(id, -32600, 'Duplicate active request ID'));
        return;
      }
      controlActive.add(key);
      void sendResponse({ jsonrpc: '2.0', id, result: {} }, key);
      return;
    }
    if (method === 'tools/call') {
      const params = /** @type {Record<string,unknown>} */ (message.params ?? {});
      const call = parseToolCall(params);
      if (call?.name === 'claude_bridge_status') {
        if (controlActive.has(key) || scheduler.hasActive(id) || controlScheduler.hasActive(id)) {
          void sendResponse(protocolError(id, -32600, 'Duplicate active request ID'));
          return;
        }
        const valid = Object.keys(call.args).length === 0;
        const result = valid
          ? statusOutcome()
          : projectToolResult(failureEnvelope('INVALID_INPUT', 'status input must be empty', { request_id: randomUUID() }), { isError: true });
        controlActive.add(key);
        void sendResponse({ jsonrpc: '2.0', id, result }, key);
        return;
      }
      const controlCall = new Set([
        'claude_execute_session_list',
        ...FULL_ACCESS_RUN_TOOL_SCHEMAS.map((tool) => tool.name),
        'claude_task_status',
        'claude_task_list',
        'claude_task_result',
        'claude_task_cancel',
        'claude_task_continue',
      ]);
      if (!call || (!FULL_ACCESS_HANDLERS.has(call.name) && ![
        ...Object.keys(TASK_TOOL_HANDLERS),
        'claude_setup',
        'claude_consult',
        'claude_execute_session_list',
      ].includes(call.name))) {
        void sendResponse(protocolError(id, -32601, 'tool not found'));
        return;
      }
      scheduleData(message, controlCall.has(call.name) ? controlScheduler : scheduler);
      return;
    }
    if (method === 'tools/list') {
      scheduleData(message);
      return;
    }
    void sendResponse(protocolError(id, -32601, 'method not found'));
  }

  /** @param {unknown} raw */
  function onMessage(raw) {
    const decision = lifecycle.accept(raw);
    if (decision.kind === 'respond') {
      void sendResponse(/** @type {Record<string,unknown>} */ (decision.response));
    } else if (decision.kind === 'dispatch') {
      handleDispatched(/** @type {Record<string,unknown>} */ (decision.message));
    }
  }

  const reader = createJsonlReader({
    maxFrameBytes: MAX_FRAME_BYTES,
    onMessage,
    onProtocolError: (error) => { void sendResponse(protocolError(null, error.code, error.message)); },
  });

  /** @param {string} cause @param {number} code */
  function beginShutdown(cause, code = 0) {
    if (shutdownPromise) return shutdownPromise;
    exitCode = code;
    lifecycle.beginDraining();
    process.stdin.off('data', onData);
    process.stdin.pause();
    reader.end();
    const deadline = setTimeout(() => {
      process.stderr.write('[mcp-server] shutdown deadline exceeded\n');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    shutdownPromise = (async () => {
      try {
        await scheduler.beginShutdown();
        await controlScheduler.beginShutdown();
        await writer.flush();
      } catch {
        exitCode = 1;
      } finally {
        clearTimeout(deadline);
        try { taskToolState?.ledger.close(); } catch { /* best-effort close */ }
        lifecycle.close();
      }
      process.exit(exitCode);
    })();
    return shutdownPromise;
  }

  /** @param {Buffer} chunk */
  function onData(chunk) {
    reader.push(chunk);
  }

  process.stdin.on('data', onData);
  process.stdin.once('end', () => { void beginShutdown('stdin_eof', 0); });
  process.stdin.once('error', () => { void beginShutdown('stdin_error', 1); });
  process.once('SIGTERM', () => { void beginShutdown('sigterm', 0); });
  process.once('SIGINT', () => { void beginShutdown('sigint', 0); });
  process.once('uncaughtException', () => {
    process.stderr.write('[mcp-server] fatal uncaught exception\n');
    void beginShutdown('uncaught_exception', 1);
  });
  process.once('unhandledRejection', () => {
    process.stderr.write('[mcp-server] fatal unhandled rejection\n');
    void beginShutdown('unhandled_rejection', 1);
  });
  process.stdin.resume();
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
let invokedDirectly = false;
if (invokedPath) {
  try {
    invokedDirectly = realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    invokedDirectly = invokedPath === fileURLToPath(import.meta.url);
  }
}
if (invokedDirectly) main();
