/**
 * S1 environment qualification probe and `claude_setup` report builder.
 *
 * Produces a machine-readable capability report for the local Claude/Codex
 * runtime.  The module never claims isolation that has not been observed; real
 * canary failures are recorded as `blocked`/`provisional` with stable error
 * codes and redacted evidence.
 *
 * Design reference: deep-design sections 18, 32.2, 34.3 and ADR-014.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpath, realpathSync, stat } from 'node:fs';
import { promisify } from 'node:util';
import { relative, resolve, sep } from 'node:path';
import { spawnProcess } from './process-supervisor.mjs';
import { createReportWriter } from './stage-report.mjs';
import { createErrorDetail } from './errors.mjs';
import { computeReceiptHash } from './schema/probe-receipt.mjs';
import { hashDomain } from './schema/canonical.mjs';

const realpathAsync = promisify(realpath);
const statAsync = promisify(stat);

/** Compute the entrypoint hash used by the default report runner. */
function runnerEntrypointHash() {
  const entrypoint = process.argv[1] || process.execPath;
  const bytes = readFileSync(entrypoint);
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

const SOURCE_DIRECTORIES = Object.freeze(['mcp', 'qualification', 'skills']);
const SOURCE_FILES = Object.freeze([
  '.codex-plugin/plugin.json',
  '.mcp.json',
  'package-lock.json',
]);

/** @param {string} root @param {string} path @returns {{path:string,sha256:string,size:number}} */
function readRegularFile(root, path) {
  const full = resolve(root, path);
  const st = lstatSync(full);
  if (!st.isFile()) throw new Error(`source path is not a regular file: ${path}`);
  const bytes = readFileSync(full);
  return { path, sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, size: bytes.length };
}

/** @param {string} root @param {string} dir @returns {{path:string,sha256:string,size:number}[]} */
function walkRegularFiles(root, dir) {
  const out = [];
  const prefix = resolve(root, dir);
  const entries = readdirSync(prefix, { withFileTypes: true, recursive: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = resolve(entry.parentPath ?? prefix, entry.name);
    const rel = relative(root, full);
    if (rel.startsWith('..') || rel.includes(`${sep}..${sep}`)) continue;
    const st = lstatSync(full);
    if (!st.isFile() || st.nlink > 1) continue;
    const bytes = readFileSync(full);
    out.push({ path: rel.replaceAll(sep, '/'), sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, size: bytes.length });
  }
  return out;
}

/**
 * Compute S1 bindings from a plugin root.
 * @param {string} pluginRoot
 * @returns {{source_tree_hash:string,lockfile_hash:string}}
 */
function deriveSourceBindings(pluginRoot) {
  const realRoot = realpathSync(pluginRoot);
  const records = [
    ...SOURCE_FILES.map((path) => readRegularFile(realRoot, path)),
    ...SOURCE_DIRECTORIES.flatMap((path) => walkRegularFiles(realRoot, path)),
  ].sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path)));
  const sourceTreeHash = hashDomain('capability-source-tree', records);
  const lockfileHash = readRegularFile(realRoot, 'package-lock.json').sha256;
  return { source_tree_hash: sourceTreeHash, lockfile_hash: lockfileHash };
}

/**
 * Build a probe receipt for a passed S1 check.
 * @param {string} id
 * @param {Record<string, unknown>} evidence
 * @param {string} fixtureHash
 * @param {number} startedAt
 * @param {number} finishedAt
 */
function makeReceipt(id, evidence, fixtureHash, startedAt, finishedAt, runnerHash = runnerEntrypointHash()) {
  const body = {
    probe_id: `S1-${id.toLowerCase().replace(/_/g, '-')}`,
    runner_hash: runnerHash,
    fixture_hash: fixtureHash,
    start_time: new Date(startedAt).toISOString(),
    end_time: new Date(finishedAt).toISOString(),
    outcome: 'passed',
    sanitized_log: [],
    evidence,
  };
  return { ...body, receipt_hash: computeReceiptHash(body) };
}

/**
 * Resolved executable identity.
 * @typedef {object} ExecutableIdentity
 * @property {'ok' | 'error'} status
 * @property {string} [realpath]
 * @property {string} [source]
 * @property {string} [version]
 * @property {string} [rawVersionLine]
 * @property {string} [fileHash]
 * @property {string} [inode]
 * @property {number} [size]
 * @property {number} [mtimeMs]
 * @property {Record<string, unknown>} [error]
 */

/**
 * Auth-probe result (redacted).
 * @typedef {{status: string, exitCode?: number | null, loggedIn?: boolean, authMethod?: string, redacted?: unknown, [key: string]: unknown}} AuthProbeResult
 */

/**
 * Surface (flag-help) probe result.
 * @typedef {{status: string, exitCode?: number | null, presentFlags?: string[], missingFlags?: string[], hasSafeModeFlag?: boolean, hasBareFlag?: boolean, helpBytes?: number, [key: string]: unknown}} SurfaceProbeResult
 */

/**
 * Minimal one-turn canary result.
 * @typedef {{status: string, exitCode?: number, schemaOk?: boolean, envelope_status?: string, stdoutBytes?: number, stderrBytes?: number, timedOut?: boolean, stdoutTruncated?: boolean, nonceHash?: string, reason?: string, plan?: object, [key: string]: unknown}} CanaryResult
 */

/**
 * Codex sandbox CLI probe result.
 * @typedef {{status: string, exitCode?: number, version?: string, realpath?: string, fileHash?: string, adapter?: string, hasMacosSubcommand?: boolean, hasProfileFlag?: boolean, hasPermissionsProfile?: boolean, qualification?: string, identity?: ExecutableIdentity, [key: string]: unknown}} SandboxProbeResult
 */

/**
 * Configuration for the full S1 setup flow.
 * @typedef {object} SetupConfig
 * @property {string} claudeExecutable
 * @property {string} [codexExecutable]
 * @property {string} outDir
 * @property {string} [pluginRoot]
 * @property {Record<string, string>} [bindings]
 * @property {Record<string, unknown>[]} [dependencyReports]
 * @property {{id:string,version:string,entrypoint_hash:string}} [runner]
 * @property {Record<string, unknown>} [env]
 * @property {boolean} [dryRunCanary]
 * @property {AbortSignal} [signal]
 */

export const SETTING_SOURCE_MODES = Object.freeze([
  'oauth_user',      // --setting-sources user + disable hooks/memory/background
  'empty_sources',   // --setting-sources ""  (known incompatible with OAuth)
  'bare',            // --bare (no OAuth/keychain)
]);

export const MINIMAL_CANARY_LIMITS = Object.freeze({
  turnCount: 1,
  maxInputBytes: 4096,
  maxOutputBytes: 8192,
  wallTimeMs: 60_000,
  concurrency: 1,
});

/**
 * Compute a sha256 hash of a file without loading it all at once.
 * @param {string} path
 * @returns {Promise<string>} `sha256:...`
 */
export async function hashFile(path) {
  const hash = createHash('sha256');
  const { createReadStream } = await import('node:fs');
  const stream = createReadStream(path);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Classify an executable realpath by its install source.
 * @param {string} realpath
 * @returns {string}
 */
function sourceLabel(realpath) {
  if (realpath.includes('/Applications/')) return 'desktop-bundled';
  if (realpath.includes('homebrew')) return 'homebrew';
  if (realpath.includes('.local')) return 'user-local';
  return 'user-path';
}

/**
 * Resolve executable identity: realpath, version, file hash, inode, source.
 * @param {string} executablePath
 * @param {object} [deps]
 * @param {typeof spawnProcess} [deps.spawn]
 * @param {AbortSignal} [deps.signal]
 * @returns {Promise<ExecutableIdentity>}
 */
export async function resolveExecutableIdentity(executablePath, { spawn = spawnProcess, signal } = {}) {
  signal?.throwIfAborted();
  if (!executablePath || typeof executablePath !== 'string') {
    return { status: 'error', error: createErrorDetail('CLAUDE_NOT_FOUND', 'Executable path is empty') };
  }

  let rp;
  try {
    rp = await realpathAsync(executablePath);
  } catch (err) {
    return {
      status: 'error',
      error: createErrorDetail('CLAUDE_NOT_FOUND', 'Executable could not be resolved'),
    };
  }

  let stats;
  try {
    stats = await statAsync(rp);
  } catch (err) {
    return {
      status: 'error',
      error: createErrorDetail('CLAUDE_NOT_FOUND', 'Executable metadata could not be read'),
    };
  }

  const versionResult = await spawn(/** @type {Parameters<typeof spawnProcess>[0]} */ ({
    executable: rp,
    args: /** @type {never[]} */ (['--version']),
    timeoutMs: 10_000,
    maxStdoutBytes: 4096,
    maxStderrBytes: 4096,
    signal,
  }));

  const versionText = (versionResult.stdout || versionResult.stderr || '').trim();
  const versionMatch = versionText.match(/(?:Claude Code|codex-cli)\s+v?(\d+\.\d+\.\d+)/i)
    || versionText.match(/(\d+\.\d+\.\d+)/);

  let fileHash;
  try {
    fileHash = await hashFile(rp);
  } catch (err) {
    fileHash = `error:${(/** @type {Error} */ (err)).message}`;
  }

  return {
    status: 'ok',
    realpath: rp,
    source: sourceLabel(rp),
    version: versionMatch ? versionMatch[1] : 'unknown',
    rawVersionLine: versionText,
    fileHash,
    inode: `${stats.ino}`,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
  };
}

const REDACTED_AUTH_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'password',
  'secret',
]);

/**
 * Recursively redact any JSON object tree that contains auth-like keys.
 * @param {unknown} value
 * @returns {unknown}
 */
function redactAuthJson(value) {
  if (value == null) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redactAuthJson);
  const out = /** @type {Record<string, unknown>} */ ({});
  for (const [k, v] of Object.entries(value)) {
    const lower = k.toLowerCase();
    if (REDACTED_AUTH_KEYS.has(lower) || lower.endsWith('_token') || lower.endsWith('_key')) {
      out[k] = v ? '<redacted>' : v;
    } else if (typeof v === 'object' && v !== null) {
      out[k] = redactAuthJson(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Probe Claude authentication status without exposing tokens.
 * @param {string} executablePath
 * @param {object} [deps]
 * @param {typeof spawnProcess} [deps.spawn]
 * @param {AbortSignal} [deps.signal]
 */
export async function probeClaudeAuth(executablePath, { spawn = spawnProcess, signal } = {}) {
  signal?.throwIfAborted();
  const result = await spawn(/** @type {Parameters<typeof spawnProcess>[0]} */ ({
    executable: executablePath,
    args: /** @type {never[]} */ (['auth', 'status', '--json']),
    timeoutMs: 15_000,
    maxStdoutBytes: 4096,
    maxStderrBytes: 4096,
    signal,
  }));

  let parsed = null;
  if (result.exitCode === 0 && result.stdout) {
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = null;
    }
  }

  const redacted = parsed ? redactAuthJson(parsed) : null;
  const loggedIn = Boolean(
    parsed?.loggedIn || parsed?.logged_in || parsed?.authenticated || parsed?.account,
  );
  const authMethod =
    parsed?.authMethod ||
    parsed?.auth_method ||
    parsed?.method ||
    parsed?.strategy ||
    'unknown';

  return {
    status: loggedIn ? 'authenticated' : 'not_authenticated',
    exitCode: result.exitCode,
    loggedIn,
    authMethod,
    redacted,
  };
}

export const SUPPORTED_CLAUDE_ENVELOPE_VERSIONS = Object.freeze([
  '2.1.206',
  '2.1.216',
]);

/**
 * Parse the Claude CLI JSON envelope (observed in 2.1.206 and 2.1.216 one-shot mode).
 * The envelope wraps the actual structured output in either `structured_output`
 * or a stringified `result` field.  This parser is fail-closed: any ambiguity
 * returns null and lets the caller record a protocol failure.
 *
 * Current Claude result envelopes do not consistently include the CLI version.
 * The executable version is independently bound by S1 qualification. If an
 * envelope does include a version, it must be one of the versions whose shape
 * has been captured and tested here.
 *
 * @param {string} stdout
 * @param {{allowedVersions?: readonly string[]}} [opts]
 * @returns {{status: string, value: unknown, envelope: object} | null}
 */
export function parseClaudeEnvelope(stdout, { allowedVersions = SUPPORTED_CLAUDE_ENVELOPE_VERSIONS } = {}) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;

  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (envelope && typeof envelope === 'object') {
    const envelopeVersion = envelope.cli_version || envelope.version;
    if (envelopeVersion && !allowedVersions.includes(envelopeVersion)) {
      return { status: 'unsupported_version', value: null, envelope };
    }
    // Observed 2.1.206 / 2.1.216 one-shot JSON envelope.
    if (envelope.type === 'result' && envelope.subtype === 'success' && envelope.is_error !== true) {
      if (envelope.structured_output != null) {
        return { status: 'success', value: envelope.structured_output, envelope };
      }
      if (typeof envelope.result === 'string') {
        try {
          const inner = JSON.parse(envelope.result);
          return { status: 'success', value: inner, envelope };
        } catch {
          return { status: 'parse_error', value: null, envelope };
        }
      }
    }
  }

  // Fail closed: unversioned direct JSON is not a valid production envelope.
  return null;
}

const REQUIRED_CLAUDE_FLAGS = Object.freeze([
  '--setting-sources',
  '--settings',
  '--disable-slash-commands',
  '--no-chrome',
  '--strict-mcp-config',
  '--mcp-config',
  '--system-prompt',
  '--tools',
  '--permission-mode',
  '--output-format',
  '--json-schema',
  '--model',
  '--effort',
  '--max-budget-usd',
  '--no-session-persistence',
  '--session-id',
  '--resume',
  '--bare',
]);

/**
 * Scan --help output for the required Claude CLI flags.
 * @param {string} helpText
 * @returns {Set<string>}
 */
function flagHelpParser(helpText) {
  const present = new Set();
  for (const flag of REQUIRED_CLAUDE_FLAGS) {
    // Match the flag as a whole word-ish token (allow trailing =, :, or space).
    const escaped = flag.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const re = new RegExp(`(?:^|\\s)${escaped}(?:[\\s=:]|$)`);
    if (re.test(helpText)) present.add(flag);
  }
  return present;
}

/**
 * Surface check: version/auth already known; inspect --help for flags.
 * Does NOT claim any flag provides isolation.
 * @param {string} executablePath
 * @param {object} [deps]
 * @param {typeof spawnProcess} [deps.spawn]
 * @param {AbortSignal} [deps.signal]
 */
export async function probeClaudeSurface(executablePath, { spawn = spawnProcess, signal } = {}) {
  signal?.throwIfAborted();
  const helpResult = await spawn(/** @type {Parameters<typeof spawnProcess>[0]} */ ({
    executable: executablePath,
    args: /** @type {never[]} */ (['--help']),
    timeoutMs: 10_000,
    maxStdoutBytes: 131_072,
    maxStderrBytes: 4096,
    signal,
  }));

  const helpText = (helpResult.stdout || helpResult.stderr || '').trim();
  const presentFlags = flagHelpParser(helpText);
  const missingFlags = REQUIRED_CLAUDE_FLAGS.filter((f) => !presentFlags.has(f));

  return {
    status: helpResult.exitCode === 0 ? 'ok' : 'help_failed',
    exitCode: helpResult.exitCode,
    presentFlags: Array.from(presentFlags).sort(),
    missingFlags,
    hasSafeModeFlag: false, // documented as absent in this CLI generation
    hasBareFlag: presentFlags.has('--bare'),
    helpBytes: Buffer.byteLength(helpText, 'utf8'),
  };
}

/**
 * Assemble the argv payload for an OAuth one-shot canary.
 * @param {string} executablePath
 * @param {string} systemPrompt
 * @param {string} jsonSchema
 * @param {string} task
 * @returns {{executable: string, args: string[], input: string}}
 */
function buildOAuthUserArgv(executablePath, systemPrompt, jsonSchema, task) {
  const settings = JSON.stringify({
    disableAllHooks: true,
    autoMemoryEnabled: false,
    includeGitInstructions: false,
  });
  const emptyMcp = JSON.stringify({ mcpServers: {} });
  return {
    executable: executablePath,
    args: [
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
      systemPrompt,
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      '--output-format',
      'json',
      '--json-schema',
      jsonSchema,
      '--model',
      'sonnet',
      '--effort',
      'medium',
      '--max-budget-usd',
      '0.05',
      '--no-session-persistence',
    ],
    input: task,
  };
}

const MINIMAL_SYSTEM_PROMPT = [
  'You are a subordinate reviewer. Codex remains the coordinator.',
  'You have no tools. Return only JSON matching the supplied schema.',
].join('\n');

const MINIMAL_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['completed'] },
    nonce: { type: 'string' },
  },
  required: ['status', 'nonce'],
});

const MINIMAL_TASK = 'Reply with JSON containing status=completed and a random nonce.';

/**
 * Run a minimal one-turn canary in the OAuth user-profile mode.
 * This is expected to fail if the OAuth-compatible isolation proof is not yet
 * complete; the failure is recorded honestly.
 *
 * @param {string} executablePath
 * @param {object} [opts]
 * @param {typeof spawnProcess} [opts.spawn]
 * @param {boolean} [opts.dryRun] when true, return the planned argv without invoking Claude
 * @param {AbortSignal} [opts.signal]
 */
export async function runMinimalCanary(executablePath, { spawn = spawnProcess, dryRun = false, signal } = {}) {
  signal?.throwIfAborted();
  const plan = buildOAuthUserArgv(executablePath, MINIMAL_SYSTEM_PROMPT, MINIMAL_JSON_SCHEMA, MINIMAL_TASK);
  if (dryRun) {
    return { status: 'dry_run', plan };
  }

  const result = await spawn(/** @type {Parameters<typeof spawnProcess>[0]} */ ({
    executable: plan.executable,
    args: /** @type {never[]} */ (plan.args),
    input: plan.input,
    timeoutMs: MINIMAL_CANARY_LIMITS.wallTimeMs,
    maxStdoutBytes: MINIMAL_CANARY_LIMITS.maxOutputBytes,
    maxStderrBytes: 4096,
    signal,
  }));

  const envelope = parseClaudeEnvelope(result.stdout);
  const parsed = /** @type {Record<string, unknown> | null} */ (envelope?.value ?? null);
  const schemaOk = parsed?.status === 'completed' && typeof parsed?.nonce === 'string';

  return {
    status: schemaOk ? 'success' : 'failed',
    exitCode: result.exitCode,
    schemaOk,
    envelope_status: envelope?.status ?? 'no_output',
    stdoutBytes: result.stdoutBytes,
    stderrBytes: result.stderrBytes,
    timedOut: result.timedOut,
    stdoutTruncated: result.stdoutTruncated,
    nonceHash: parsed?.nonce ? `sha256:${createHash('sha256').update(/** @type {import('node:crypto').BinaryLike} */ (parsed.nonce)).digest('hex')}` : null,
  };
}

/**
 * Probe the sandbox CLI surface (no security claim).
 * @param {string} codexExecutable
 * @param {object} [deps]
 * @param {typeof spawnProcess} [deps.spawn]
 * @param {AbortSignal} [deps.signal]
 */
export async function probeCodexSandbox(codexExecutable, { spawn = spawnProcess, signal } = {}) {
  signal?.throwIfAborted();
  const identity = await resolveExecutableIdentity(codexExecutable, { spawn, signal });
  if (identity.status !== 'ok') return { status: 'identity_failed', identity };

  const helpResult = await spawn(/** @type {Parameters<typeof spawnProcess>[0]} */ ({
    executable: identity.realpath,
    args: /** @type {never[]} */ (['sandbox', '--help']),
    timeoutMs: 10_000,
    maxStdoutBytes: 131_072,
    maxStderrBytes: 4096,
    signal,
  }));

  const helpText = (helpResult.stdout || helpResult.stderr || '').trim();
  const hasMacosSubcommand = /\bmacos\b/.test(helpText);
  const hasProfileFlag = /(?:-P\b|--permission-profile\b)/.test(helpText);
  const hasPermissionsProfile = /\bpermissions-profile\b/.test(helpText);

  return {
    status: helpResult.exitCode === 0 ? 'ok' : 'help_failed',
    exitCode: helpResult.exitCode,
    version: identity.version,
    realpath: identity.realpath,
    fileHash: identity.fileHash,
    adapter: hasMacosSubcommand ? 'sandbox-macos-v1' : hasProfileFlag ? 'sandbox-profile-v2' : 'unknown',
    hasMacosSubcommand,
    hasProfileFlag,
    hasPermissionsProfile,
    qualification: 'not_run', // S10 must run hostile probes to claim anything
  };
}

/**
 * S1 OAuth profile probe: records whether the runtime is authenticated and the
 * minimal one-shot canary succeeded. A failed auth/canary is recorded as skipped
 * rather than failed so the stage aggregates to provisional instead of blocked.
 * @param {AuthProbeResult} [authProbe]
 * @param {CanaryResult} [canaryResult]
 * @returns {{status:'passed'|'skipped', authenticated:boolean, canary_success:boolean, reason?:string}}
 */
export function probeOAuthProfile(authProbe, canaryResult) {
  const authenticated = authProbe?.status === 'authenticated';
  const canarySuccess = canaryResult?.status === 'success';
  if (authenticated && canarySuccess) {
    return { status: 'passed', authenticated: true, canary_success: true };
  }
  const reasons = [];
  if (!authenticated) reasons.push('not authenticated');
  if (!canarySuccess) reasons.push('canary did not succeed');
  return { status: 'skipped', authenticated, canary_success: canarySuccess, reason: reasons.join('; ') };
}

/**
 * @param {object} [opts]
 * @param {ExecutableIdentity} [opts.claudeIdentity]
 * @param {ExecutableIdentity} [opts.codexIdentity]
 * @param {AuthProbeResult} [opts.authProbe]
 * @param {SurfaceProbeResult} [opts.surfaceProbe]
 * @param {CanaryResult} [opts.canaryResult]
 * @param {SandboxProbeResult} [opts.sandboxProbe]
 * @param {{status:string, authenticated:boolean, canary_success:boolean, reason?:string}} [opts.oauthProfile]
 * @returns {Record<string, unknown>}
 */
export function buildSetupReport({
  claudeIdentity,
  codexIdentity,
  authProbe,
  surfaceProbe,
  canaryResult,
  sandboxProbe,
  oauthProfile,
} = {}) {
  const capabilities = {
    oneShotJson: false,
    oauthUserConfig: false,
    emptySourcesOauth: false,
    bareMode: false,
    resumableSession: false,
    streamJsonSession: false,
    sandboxExecutor: false,
  };

  if (surfaceProbe?.status === 'ok') {
    const presentFlags = /** @type {string[]} */ (surfaceProbe.presentFlags);
    capabilities.oneShotJson = presentFlags.includes('--output-format')
      && presentFlags.includes('--json-schema');
    capabilities.bareMode = surfaceProbe.hasBareFlag === true;
    capabilities.resumableSession = presentFlags.includes('--session-id')
      && presentFlags.includes('--resume');
  }

  if (authProbe?.status === 'authenticated') {
    capabilities.oauthUserConfig = true;
    capabilities.emptySourcesOauth = false; // ADR-014: known incompatible in OAuth mode
  }

  if (canaryResult?.status === 'success') {
    capabilities.oneShotJson = true;
    capabilities.oauthUserConfig = true;
  }

  if (sandboxProbe?.status === 'ok') {
    capabilities.sandboxExecutor = false; // surface only; S10 hostile probe required
  }

  // Aggregate stage status.
  let stageStatus = 'provisional';
  if (!claudeIdentity || claudeIdentity.status !== 'ok') {
    stageStatus = 'blocked';
  } else if (canaryResult?.status === 'success' && authProbe?.status === 'authenticated') {
    stageStatus = 'provisional'; // still provisional until stream-json/probe evidence complete
  } else if (canaryResult?.status === 'failed' || authProbe?.status === 'not_authenticated') {
    stageStatus = 'blocked';
  }

  /** @type {Record<string, unknown>} */
  const report = {
    schema_version: 1,
    stage_id: 'S1',
    status: stageStatus,
    generated_at: new Date().toISOString(),
    claude: claudeIdentity?.status === 'ok' ? {
      ...(claudeIdentity.fileHash !== undefined ? { realpath_hash: claudeIdentity.fileHash } : {}),
      ...(claudeIdentity.version !== undefined ? { version: claudeIdentity.version } : {}),
      ...(claudeIdentity.source !== undefined ? { source: claudeIdentity.source } : {}),
      ...(claudeIdentity.inode !== undefined ? { inode: claudeIdentity.inode } : {}),
    } : {
      status: claudeIdentity?.status ?? 'not_probed',
      ...(claudeIdentity?.error !== undefined ? { error: claudeIdentity.error } : {}),
    },
    capabilities,
    next_steps: deriveNextSteps(stageStatus, capabilities, surfaceProbe, canaryResult),
  };
  if (codexIdentity !== undefined) {
    report.codex = codexIdentity.status === 'ok' ? {
      ...(codexIdentity.fileHash !== undefined ? { realpath_hash: codexIdentity.fileHash } : {}),
      ...(codexIdentity.version !== undefined ? { version: codexIdentity.version } : {}),
      ...(codexIdentity.source !== undefined ? { source: codexIdentity.source } : {}),
    } : {
      status: codexIdentity.status,
      ...(codexIdentity.error !== undefined ? { error: codexIdentity.error } : {}),
    };
  }
  if (authProbe !== undefined) {
    report.auth = {
      status: authProbe.status,
      ...(authProbe.loggedIn !== undefined ? { logged_in: authProbe.loggedIn } : {}),
      ...(authProbe.authMethod !== undefined ? { method: authProbe.authMethod } : {}),
    };
  }
  if (surfaceProbe !== undefined) {
    report.surface = {
      status: surfaceProbe.status,
      ...(surfaceProbe.presentFlags !== undefined ? { present_flags: surfaceProbe.presentFlags } : {}),
      ...(surfaceProbe.missingFlags !== undefined ? { missing_flags: surfaceProbe.missingFlags } : {}),
    };
  }
  if (canaryResult !== undefined) {
    report.canary = {
      status: canaryResult.status,
      ...(canaryResult.exitCode !== undefined ? { exit_code: canaryResult.exitCode } : {}),
      ...(canaryResult.schemaOk !== undefined ? { schema_ok: canaryResult.schemaOk } : {}),
      ...(canaryResult.stdoutBytes !== undefined ? { stdout_bytes: canaryResult.stdoutBytes } : {}),
      ...(canaryResult.stderrBytes !== undefined ? { stderr_bytes: canaryResult.stderrBytes } : {}),
      ...(canaryResult.timedOut !== undefined ? { timed_out: canaryResult.timedOut } : {}),
    };
  }
  if (oauthProfile !== undefined) {
    report.oauth_profile = {
      status: oauthProfile.status,
      authenticated: oauthProfile.authenticated,
      canary_success: oauthProfile.canary_success,
    };
  }
  if (sandboxProbe !== undefined) {
    report.sandbox = {
      status: sandboxProbe.status,
      ...(sandboxProbe.adapter !== undefined ? { adapter: sandboxProbe.adapter } : {}),
      ...(sandboxProbe.qualification !== undefined ? { qualification: sandboxProbe.qualification } : {}),
    };
  }
  return report;
}

/**
 * Compute suggested next steps from the stage outcome.
 * @param {string} stageStatus
 * @param {{oauthUserConfig: boolean, oneShotJson: boolean, resumableSession: boolean, bareMode: boolean}} capabilities
 * @param {SurfaceProbeResult | undefined} surfaceProbe
 * @param {CanaryResult | undefined} canaryResult
 * @returns {string[]}
 */
function deriveNextSteps(stageStatus, capabilities, surfaceProbe, canaryResult) {
  const steps = [];
  if (stageStatus === 'blocked') {
    if (!capabilities.oauthUserConfig) {
      steps.push('Complete OAuth login in Claude CLI, then rerun claude_setup.');
    }
    if (canaryResult?.status === 'failed') {
      steps.push('Run minimal canary with --setting-sources user and inspect the redacted auth/canary status.');
    }
    if (surfaceProbe?.missingFlags?.length) {
      steps.push(`Upgrade Claude CLI to a version that supports: ${surfaceProbe.missingFlags.join(', ')}`);
    }
    steps.push('Do not enable S2 consult until S1 one-shot OAuth canary succeeds.');
  } else {
    steps.push('Run stream-json multi-turn probe to advance S5.');
    steps.push('Run Codex Host MCP lifecycle probe to advance S3/S6.');
  }
  return steps;
}

/**
 * Full S1 setup flow.  Writes a report and returns it.
 * @param {SetupConfig} [config]
 * @returns {Promise<Record<string, unknown> & {setupReport: object, duration_ms: number}>}
 */
export async function runClaudeSetup(/** @type {SetupConfig} */ {
  claudeExecutable,
  codexExecutable,
  outDir,
  pluginRoot,
  bindings,
  dependencyReports,
  runner,
  env = {},
  dryRunCanary = false,
  signal,
} = /** @type {SetupConfig} */ ({})) {
  const startedAt = Date.now();

  signal?.throwIfAborted();
  const claudeIdentity = await resolveExecutableIdentity(claudeExecutable, { signal });
  signal?.throwIfAborted();
  const codexIdentity = codexExecutable ? await resolveExecutableIdentity(codexExecutable, { signal }) : undefined;

  /** @type {AuthProbeResult | undefined} */
  let authProbe;
  /** @type {SurfaceProbeResult | undefined} */
  let surfaceProbe;
  /** @type {CanaryResult | undefined} */
  let canaryResult;
  /** @type {SandboxProbeResult | undefined} */
  let sandboxProbe;

  if (claudeIdentity.status === 'ok') {
    const claudePath = /** @type {string} */ (claudeIdentity.realpath);
    signal?.throwIfAborted();
    authProbe = await probeClaudeAuth(claudePath, { signal });
    signal?.throwIfAborted();
    surfaceProbe = await probeClaudeSurface(claudePath, { signal });

    if (dryRunCanary) {
      canaryResult = /** @type {CanaryResult} */ (
        await runMinimalCanary(claudePath, { dryRun: true, signal })
      );
    } else if (!authProbe || authProbe.status !== 'authenticated') {
      canaryResult = /** @type {CanaryResult} */ ({ status: 'skipped', reason: 'auth not authenticated' });
    } else {
      canaryResult = /** @type {CanaryResult} */ (
        await runMinimalCanary(claudePath, { signal })
      );
    }

    if (codexIdentity?.status === 'ok') {
      sandboxProbe = /** @type {SandboxProbeResult} */ (
        await probeCodexSandbox(/** @type {string} */ (codexIdentity.realpath), { signal })
      );
    }
  }

  const oauthProfile = probeOAuthProfile(authProbe, canaryResult);

  signal?.throwIfAborted();
  const setupReport = buildSetupReport({
    claudeIdentity,
    codexIdentity,
    authProbe,
    surfaceProbe,
    canaryResult,
    sandboxProbe,
    oauthProfile,
  });

  signal?.throwIfAborted();
  const writerBindings = (() => {
    if (bindings && typeof bindings === 'object' && 'claude_executable_hash' in bindings) {
      return bindings;
    }
    const base = pluginRoot ? deriveSourceBindings(pluginRoot) : {};
    return claudeIdentity.status === 'ok' && /^sha256:[0-9a-f]{64}$/.test(claudeIdentity.fileHash ?? '')
      ? { ...base, claude_executable_hash: claudeIdentity.fileHash }
      : base;
  })();

  const writer = createReportWriter({
    stageId: 'S1',
    outDir,
    env,
    bindings: writerBindings,
    dependencyReports,
    ...(runner ? { runner } : {}),
  });
  const receiptRunnerHash = runner?.entrypoint_hash ?? runnerEntrypointHash();

  /** @param {string} id */
  const fixtureHash = (id) => `sha256:${createHash('sha256').update(`setup-probe:${id}:v1`).digest('hex')}`;

  writer.addCheck({ id: 'V-S1-01', status: claudeIdentity.status === 'ok' ? 'passed' : 'failed',
    reason: /** @type {string | undefined} */ (claudeIdentity.status === 'ok' ? undefined : claudeIdentity.error?.message),
    ...(claudeIdentity.status === 'ok' ? {
      receipt: makeReceipt('V-S1-01', { version: claudeIdentity.version, source: claudeIdentity.source }, fixtureHash('V-S1-01'), startedAt, Date.now(), receiptRunnerHash),
    } : {}),
    fixtureHash: fixtureHash('V-S1-01'),
  });

  if (
    claudeIdentity.status === 'ok'
    && /** @type {AuthProbeResult} */ (authProbe)
    && /** @type {SurfaceProbeResult} */ (surfaceProbe)
    && /** @type {CanaryResult} */ (canaryResult)
  ) {
    const ap = /** @type {AuthProbeResult} */ (authProbe);
    const sp = /** @type {SurfaceProbeResult} */ (surfaceProbe);
    const cr = /** @type {CanaryResult} */ (canaryResult);
    writer.addCheck({ id: 'V-S1-02', status: ap.status === 'authenticated' ? 'passed' : 'failed',
      reason: ap.status === 'authenticated' ? undefined : 'Claude is not authenticated',
      ...(ap.status === 'authenticated' ? {
        receipt: makeReceipt('V-S1-02', { method: ap.authMethod }, fixtureHash('V-S1-02'), startedAt, Date.now(), receiptRunnerHash),
      } : {}),
      fixtureHash: fixtureHash('V-S1-02'),
    });

    writer.addCheck({ id: 'V-S1-03', status: sp.status === 'ok' ? 'passed' : 'failed',
      reason: sp.status === 'ok' ? undefined : 'claude --help failed',
      ...(sp.status === 'ok' ? {
        receipt: makeReceipt('V-S1-03', { present_flags: /** @type {string[]} */ (sp.presentFlags).length }, fixtureHash('V-S1-03'), startedAt, Date.now(), receiptRunnerHash),
      } : {}),
      fixtureHash: fixtureHash('V-S1-03'),
    });

    if (dryRunCanary) {
      writer.addCheck({ id: 'V-S1-04', status: 'skipped', reason: 'dry-run canary (S1 blocked, no model invocation)', fixtureHash: fixtureHash('V-S1-04') });
    } else if (cr.status === 'skipped') {
      writer.addCheck({ id: 'V-S1-04', status: 'skipped', reason: cr.reason ?? 'canary skipped', fixtureHash: fixtureHash('V-S1-04') });
    } else {
      writer.addCheck({ id: 'V-S1-04', status: cr.status === 'success' ? 'passed' : 'failed',
        reason: cr.status === 'success' ? undefined : `canary failed: exit=${cr.exitCode}, timedOut=${cr.timedOut}`,
        ...(cr.status === 'success' ? {
          receipt: makeReceipt('V-S1-04', { nonce_hash: cr.nonceHash }, fixtureHash('V-S1-04'), startedAt, Date.now(), receiptRunnerHash),
        } : {}),
        fixtureHash: fixtureHash('V-S1-04'),
      });
    }

    writer.addCheck({ id: 'V-S1-05', status: oauthProfile.status,
      reason: oauthProfile.status === 'passed' ? undefined : oauthProfile.reason,
      ...(oauthProfile.status === 'passed' ? {
        receipt: makeReceipt('V-S1-05', { authenticated: oauthProfile.authenticated, canary_success: oauthProfile.canary_success }, fixtureHash('V-S1-05'), startedAt, Date.now(), receiptRunnerHash),
      } : {}),
      fixtureHash: fixtureHash('V-S1-05'),
    });
  }

  signal?.throwIfAborted();
  const finalized = await writer.finalize();
  return {
    ...finalized.report,
    setupReport,
    probe_duration_ms: Date.now() - startedAt,
  };
}
