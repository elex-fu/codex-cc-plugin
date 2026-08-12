/**
 * M3 registered-command executor (plan §8).
 *
 * Runs a frozen command definition inside the isolated clone under a
 * supervised process group: fixed PATH resolution, allowlisted
 * environment, private HOME, output caps with truncation flags, timeout
 * and abort kill the whole group, and residual processes are reaped and
 * counted for the evidence record.
 *
 * Without a qualified OS sandbox (M4) write-scope enforcement is
 * DETECTIVE but fail-closed: the clone tree is hashed before and after
 * execution and any byte changed outside writable_paths fails the task
 * with COMMAND_SCOPE_VIOLATION — the evidence of the violation is
 * journaled, the result is never committed.
 */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

import {
  buildCommandEnvironment,
  executableIdentityMatches,
  resolveCommandCwd,
  resolveExecutable,
  resolveExecutableIdentity,
} from './command-policy.mjs';
import { isPathAuthorized } from './action-gate.mjs';

export const DOMAIN_COMMAND_STDIO = 'command-stdio';

export class CommandExecutionError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'CommandExecutionError';
    this.code = code;
  }
}

/** Grace period between SIGTERM and SIGKILL for the process group. */
const KILL_GRACE_MS = 2000;
/** Cap for the tree scan; mirrors the workspace snapshot walk. */
const MAX_TREE_FILES = 200_000;

/**
 * Hash every regular file in the clone (excluding `.git/`).
 * @param {string} cloneDir @returns {Map<string, string>} path → content hash
 */
export function hashCloneTree(cloneDir) {
  /** @type {Map<string, string>} */
  const files = new Map();
  let count = 0;
  /** @param {string} dir @param {string} prefix */
  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== '.git') walk(join(dir, entry.name), rel);
        continue;
      }
      const absolute = join(dir, entry.name);
      if (!entry.isFile() || !lstatSync(absolute).isFile()) continue;
      count += 1;
      if (count > MAX_TREE_FILES) {
        throw new CommandExecutionError('COMMAND_SCOPE_VIOLATION', `clone has more than ${MAX_TREE_FILES} files`);
      }
      files.set(rel, `sha256:${createHash('sha256').update(readFileSync(absolute)).digest('hex')}`);
    }
  }
  walk(cloneDir, '');
  return files;
}

/**
 * Diff two tree hashes into {changed, created, deleted} path lists.
 * @param {Map<string, string>} before @param {Map<string, string>} after
 */
export function diffTreeHashes(before, after) {
  /** @type {string[]} */
  const changed = [];
  /** @type {string[]} */
  const created = [];
  /** @type {string[]} */
  const deleted = [];
  for (const [path, hash] of after) {
    if (!before.has(path)) created.push(path);
    else if (before.get(path) !== hash) changed.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) deleted.push(path);
  }
  return { changed: changed.sort(), created: created.sort(), deleted: deleted.sort() };
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolvePromise) => { setTimeout(resolvePromise, ms); });
}

/**
 * Execute one frozen command definition and return the evidence record
 * (plan §8 test-evidence shape) plus bounded stdio for the model.
 * @param {object} input
 * @param {string} input.cloneDir
 * @param {string} input.homeDir - task-private directory
 * @param {string} input.commandId
 * @param {Record<string, any>} input.definition - resolved, frozen definition
 * @param {string} input.commandDefinitionHash
 * @param {string} input.inputCheckpointHash - checkpoint before execution
 * @param {{realpath:string, sha256:string, size:number, qualification_id?:string}} [input.expectedExecutableIdentity] - identity frozen at task creation
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.timeoutMs] - task-level remaining wall-time cap
 * @param {string} [input.sandboxProfile] - M4: SBPL profile; when present the command runs under sandbox-exec
 * @returns {Promise<{evidence: Record<string, unknown>, stdout: string, stderr: string, scopeDiff: {changed:string[], created:string[], deleted:string[]}}>}
 */
export async function runRegisteredCommand({
  cloneDir, homeDir, commandId, definition, commandDefinitionHash, inputCheckpointHash, expectedExecutableIdentity, signal, timeoutMs: taskTimeoutMs, sandboxProfile,
}) {
  const argv = /** @type {string[]} */ (definition.argv);
  const executable = resolveExecutable(/** @type {string} */ (argv[0]));
  if (executable === null) {
    throw new CommandExecutionError('COMMAND_NOT_EXECUTABLE', `argv[0] does not resolve via the fixed PATH: ${argv[0]}`);
  }
  // The task-level drift sweep runs before a model turn, but a command can
  // execute much later in that turn. Re-read the executable identity at the
  // final spawn boundary so a replaced binary is rejected instead of being
  // run under stale evidence. This is fail-closed; it does not claim to
  // eliminate the OS-level rename race after the check.
  if (expectedExecutableIdentity !== undefined) {
    const currentIdentity = resolveExecutableIdentity(/** @type {string} */ (argv[0]));
    if (!executableIdentityMatches(expectedExecutableIdentity, currentIdentity)) {
      throw new CommandExecutionError(
        'COMMAND_EXECUTABLE_DRIFT',
        `argv[0] executable identity changed since task binding: ${argv[0]}`,
      );
    }
  }
  const cwd = resolveCommandCwd(cloneDir, /** @type {string} */ (definition.cwd ?? '.'));
  if (cwd === null || !existsSyncDir(cwd)) {
    throw new CommandExecutionError('COMMAND_CWD_INVALID', `cwd does not resolve inside the clone: ${definition.cwd ?? '.'}`);
  }
  mkdirSync(homeDir, { recursive: true });
  const { env, environment_hash } = buildCommandEnvironment({ homeDir });
  const maxStdout = Number(definition.max_stdout_bytes);
  const maxStderr = Number(definition.max_stderr_bytes);
  const definitionTimeoutMs = Number(definition.timeout_ms);
  const timeoutMs = taskTimeoutMs === undefined
    ? definitionTimeoutMs
    : Math.min(definitionTimeoutMs, Math.max(1, Number(taskTimeoutMs)));

  const before = hashCloneTree(cloneDir);
  const startedAt = Date.now();

  // M4: with a qualified sandbox the spawn is wrapped preventively; the
  // detective diff below stays on as the second barrier either way.
  const spawnCommand = sandboxProfile !== undefined ? 'sandbox-exec' : executable;
  const spawnArgs = sandboxProfile !== undefined ? ['-p', sandboxProfile, executable, ...argv.slice(1)] : argv.slice(1);
  const child = spawn(spawnCommand, spawnArgs, {
    cwd,
    env,
    shell: false,
    detached: true, // own process group: timeout/cancel kills the tree
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  /** @type {Buffer[]} */
  const stdoutChunks = [];
  /** @type {Buffer[]} */
  const stderrChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  child.stdout.on('data', (chunk) => {
    if (stdoutBytes < maxStdout) {
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    } else {
      stdoutTruncated = true;
    }
  });
  child.stderr.on('data', (chunk) => {
    if (stderrBytes < maxStderr) {
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    } else {
      stderrTruncated = true;
    }
  });

  /** @param {'SIGTERM'|'SIGKILL'} sig */
  function killGroup(sig) {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, sig);
    } catch { /* group already gone */ }
  }

  let timedOut = false;
  let aborted = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let killEscalation;
  /** TERM the group, then guarantee KILL escalation: a child that traps
   * SIGTERM must not hang the run past the grace window — timeout/cancel
   * manage the WHOLE group (plan §8), including a resistant direct child. */
  function termGroup() {
    killGroup('SIGTERM');
    if (killEscalation === undefined) {
      killEscalation = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
    }
  }
  const timeout = setTimeout(() => {
    timedOut = true;
    termGroup();
  }, timeoutMs);
  /** Kill the group when the caller's signal aborts. */
  const onAbort = () => {
    aborted = true;
    termGroup();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  /** @type {number} */
  let exitCode;
  try {
    exitCode = await new Promise((resolvePromise, rejectPromise) => {
      child.on('error', rejectPromise);
      child.on('close', (code) => resolvePromise(code ?? -1));
    });
  } catch (error) {
    clearTimeout(timeout);
    if (killEscalation !== undefined) clearTimeout(killEscalation);
    signal?.removeEventListener('abort', onAbort);
    throw new CommandExecutionError('COMMAND_SPAWN_FAILED', `spawn failed: ${/** @type {Error} */ (error).message}`);
  }
  clearTimeout(timeout);
  if (killEscalation !== undefined) clearTimeout(killEscalation);
  signal?.removeEventListener('abort', onAbort);

  // Reap anything the group left behind, then count what survived.
  let residual = 0;
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 0); // group still alive → something resisted
      residual = 1;
      await sleep(KILL_GRACE_MS);
      killGroup('SIGKILL');
      try {
        process.kill(-child.pid, 0);
        residual = 2; // still alive after SIGKILL: report, never hide
      } catch {
        residual = 1;
      }
    } catch {
      residual = 0; // ESRCH: group fully reaped
    }
  }
  const durationMs = Date.now() - startedAt;

  const stdout = Buffer.concat(stdoutChunks).subarray(0, maxStdout).toString('utf8');
  const stderr = Buffer.concat(stderrChunks).subarray(0, maxStderr).toString('utf8');

  // Detective write-scope enforcement (pre-M4): any change outside
  // writable_paths fails the task; the diff becomes journal evidence.
  const after = hashCloneTree(cloneDir);
  const scopeDiff = diffTreeHashes(before, after);
  const writable = /** @type {string[]} */ (definition.writable_paths ?? []);
  const outOfScope = [...scopeDiff.changed, ...scopeDiff.created, ...scopeDiff.deleted]
    .filter((path) => !isPathAuthorized(path, writable));
  if (outOfScope.length > 0) {
    throw new CommandExecutionError(
      'COMMAND_SCOPE_VIOLATION',
      `command wrote outside writable_paths: ${outOfScope.slice(0, 8).join(', ')}${outOfScope.length > 8 ? ` (+${outOfScope.length - 8} more)` : ''}`,
    );
  }
  if (aborted) {
    throw new CommandExecutionError('TASK_CANCELLED', 'command aborted by caller signal');
  }

  const evidence = {
    command_id: commandId,
    input_checkpoint_hash: inputCheckpointHash,
    resulting_checkpoint_hash: null, // filled by the ledger commit
    command_definition_hash: commandDefinitionHash,
    environment_hash,
    exit_code: exitCode,
    timed_out: timedOut,
    duration_ms: durationMs,
    stdout_hash: `sha256:${createHash('sha256').update(stdout).digest('hex')}`,
    stderr_hash: `sha256:${createHash('sha256').update(stderr).digest('hex')}`,
    truncated: stdoutTruncated || stderrTruncated,
    stdout_truncated: stdoutTruncated,
    stderr_truncated: stderrTruncated,
    residual_processes: residual,
    sandbox_backend: sandboxProfile !== undefined ? 'sandbox-exec-seatbelt' : null,
  };
  return { evidence, stdout, stderr, scopeDiff };
}

/** @param {string} path */
function existsSyncDir(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}
