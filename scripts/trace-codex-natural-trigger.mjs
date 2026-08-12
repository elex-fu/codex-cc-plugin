#!/usr/bin/env node
/**
 * R3 natural Codex-host acceptance harness.
 *
 * This trace is intentionally different from `trace-codex-e2e.mjs`: the
 * prompt contains only the user request. It never tells Codex which MCP
 * tools to call, never embeds a TaskSpec, and never treats a managed-task
 * call as proof that the Codex Skill was selected.
 *
 * By default the harness performs a static contract check and emits a
 * `manual_required` evidence record. Use `--live` from a separate host
 * process to launch a real `codex exec`. A nested Codex run is refused when
 * `CODEX_NATURAL_TRACE_ACTIVE=1` is already present; this is fail-closed so
 * a Codex session cannot recursively certify its own Skill selection.
 *
 * Usage:
 *   node scripts/trace-codex-natural-trigger.mjs [--trace-root <dir>]
 *     [--plugin-root <dir>] [--codex-home <dir>] [--codex <path>] [--model <id>]
 *     [--service-tier <default|priority>] [--live]
 *     [--app-server-live] [--prepare-qualification] [--probe-only]
 *
 * Exit status:
 *   0  contract/live verification passed
 *   2  manual host verification is required or prerequisites are unavailable
 *   1  harness error
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { lookPath } from '../mcp/bin-resolver.mjs';
import { qualifySandboxBackend, persistSandboxQualification } from '../mcp/sandbox-backend.mjs';
import { runQualification } from '../mcp/qualification-runner.mjs';
import { resolveWorkspacePolicy } from '../mcp/workspace-policy.mjs';

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginId = 'claude-delegator';
const marketplaceId = 'codex-cc-local';
const developmentSkillName = `${pluginId}:develop-with-claude`;
const developmentSkillShortName = 'develop-with-claude';
const naturalPrompt = '使用 Claude 在这个测试仓库中实现冒泡排序并补充测试，完成后由你验证。不要提交或推送。';
const requiredManagedTools = Object.freeze([
  'claude_setup',
  'claude_task_create',
  'claude_task_run',
  'claude_task_result',
  'claude_task_decide',
]);
const allowedElicitationTools = new Set([
  'claude_setup',
  'claude_bridge_status',
  'claude_consult',
  'claude_task_create',
  'claude_task_status',
  'claude_task_list',
  'claude_task_cancel',
  'claude_task_run',
  'claude_task_continue',
  'claude_task_result',
  'claude_task_decide',
]);
const manualAcceptanceGap = Object.freeze([
  'Start a new Codex host session with the natural-language request; do not paste a tool sequence or TaskSpec.',
  'Confirm the installed develop-with-claude Skill is selected by the host (CLI JSON or app-server item events must expose direct Skill evidence).',
  'Confirm Claude changes only the managed clone, then inspect the actual candidate patch and checkpoint binding.',
  'Run independent clone verification and final tests from Codex, then confirm claude_task_decide(accept) binds the reviewed artifact.',
  'Repeat with a normal request that does not mention Claude and confirm the development Skill is not selected.',
  'If the Host reports a remote model/plugin refresh failure, retry from a fresh session after connectivity is restored; never treat a timeout as Skill evidence.',
]);

/** @param {string[]} argv */
function parseArgs(argv) {
  const out = {
    traceRoot: mkdtempSync(join(tmpdir(), 'r3-codex-natural-trace-')),
    pluginRoot,
    codexHome: process.env.CODEX_HOME || resolve(process.env.HOME || tmpdir(), '.codex'),
    // `--codex` remains an explicit override, but the documented optional
    // flag should also work when Codex is already on the effective PATH.
    // The recursive-host guard below still prevents a nested trace from
    // certifying its own Skill selection.
    codex: process.env.CODEX_EXECUTABLE || lookPath('codex'),
    model: process.env.CODEX_MODEL || null,
    serviceTier: process.env.CODEX_SERVICE_TIER || 'priority',
    live: false,
    appServerLive: false,
    contractOnly: false,
    probeOnly: false,
    prepareQualification: false,
    timeoutMs: 1_200_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--trace-root' && argv[index + 1] !== undefined) {
      out.traceRoot = resolve(argv[++index]);
    } else if (arg === '--plugin-root' && argv[index + 1] !== undefined) {
      out.pluginRoot = resolve(argv[++index]);
    } else if (arg === '--codex-home' && argv[index + 1] !== undefined) {
      out.codexHome = resolve(argv[++index]);
    } else if (arg === '--codex' && argv[index + 1] !== undefined) {
      out.codex = resolve(argv[++index]);
    } else if (arg === '--model' && argv[index + 1] !== undefined) {
      const value = String(argv[++index]).trim();
      if (value.length > 0 && value.length <= 128) out.model = value;
    } else if (arg === '--service-tier' && argv[index + 1] !== undefined) {
      const value = String(argv[++index]).trim().toLowerCase();
      if (value === 'default' || value === 'priority') out.serviceTier = value;
      else throw new Error('--service-tier must be default or priority');
    } else if (arg === '--timeout-ms' && argv[index + 1] !== undefined) {
      const value = Number(argv[++index]);
      if (Number.isSafeInteger(value) && value >= 10_000 && value <= 7_200_000) out.timeoutMs = value;
    } else if (arg === '--live') {
      out.live = true;
    } else if (arg === '--app-server-live') {
      out.live = true;
      out.appServerLive = true;
    } else if (arg === '--prepare-qualification') {
      out.live = true;
      out.appServerLive = true;
      out.prepareQualification = true;
    } else if (arg === '--contract-only') {
      out.contractOnly = true;
    } else if (arg === '--probe-only') {
      out.probeOnly = true;
    } else {
      throw new Error(`unknown argument: ${String(arg)}`);
    }
  }
  if (out.contractOnly || out.probeOnly) out.live = false;
  if (out.contractOnly && out.probeOnly) throw new Error('--contract-only and --probe-only are mutually exclusive');
  return out;
}

/**
 * Prepare the disposable state root used by the app-server trace. This is an
 * explicit preflight, never an implicit success shortcut: it qualifies the
 * installed plugin cache and the live sandbox, then the natural-language turn
 * still has to expose direct Skill evidence and complete the managed flow.
 * @param {{stateRoot:string,installedPluginRoot:string}} input
 * @returns {Promise<Record<string,unknown>>}
 */
async function prepareQualification({ stateRoot, installedPluginRoot }) {
  const qualificationRoot = resolve(stateRoot, 'qualification');
  const claudeExecutable = process.env.CLAUDE_EXECUTABLE
    || lookPath('claude')
    || lookPath('claude', '')
    || null;
  if (!claudeExecutable) {
    return {
      requested: true,
      status: 'blocked',
      reason_code: 'CLAUDE_EXECUTABLE_UNAVAILABLE',
      model_invocations: 0,
      sandbox_qualified: false,
    };
  }
  try {
    const qualification = await runQualification({
      qualificationRoot,
      pluginRoot: installedPluginRoot,
      claudeExecutable,
      workspacePolicy: resolveWorkspacePolicy({
        ...process.env,
        CODEX_CC_HOST_ID: 'codex_cli',
        PLUGIN_DATA: stateRoot,
        CLAUDE_PLUGIN_DATA: stateRoot,
      }),
      hostId: 'codex_cli',
      runtimeProfile: process.env.CODEX_CC_RUNTIME_PROFILE || 'stateless-r1',
      dryRun: false,
    });
    let sandbox = qualifySandboxBackend();
    // Seatbelt hostile probes can transiently lose a race with an unrelated
    // process or kernel service. Retry the local, no-network qualification once
    // without repeating the two Claude model calls; a second failure remains
    // fail-closed and is recorded as an unavailable preflight.
    let sandboxAttempts = 1;
    if (sandbox.qualified !== true) {
      sandbox = qualifySandboxBackend();
      sandboxAttempts = 2;
    }
    persistSandboxQualification(stateRoot, sandbox);
    const qualified = qualification.qualification_published === true && sandbox.qualified === true;
    return {
      requested: true,
      status: qualified ? 'qualified' : 'blocked',
      reason_code: qualified ? 'QUALIFIED' : 'QUALIFICATION_NOT_READY',
      model_invocations: qualification.model_invocations ?? 0,
      generation_id: qualification.generation_id ?? null,
      generation_hash: qualification.generation_hash ?? null,
      report_hashes: qualification.report_hashes ?? null,
      sandbox_qualified: sandbox.qualified === true,
      sandbox_attempts: sandboxAttempts,
    };
  } catch (error) {
    return {
      requested: true,
      status: 'blocked',
      reason_code: 'QUALIFICATION_PREFLIGHT_FAILED',
      model_invocations: 0,
      sandbox_qualified: false,
      error_type: error instanceof Error ? error.name : typeof error,
    };
  }
}

/** @param {string} path */
function sha256File(path) {
  if (!existsSync(path)) return null;
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

/** @param {string} path */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Check the installed product surface without claiming that a host selected
 * the Skill. This is deliberately source/cache based and therefore useful
 * even when the Codex CLI is unavailable.
 * @param {{pluginRoot:string,codexHome:string}} input
 */
function inspectPluginContract({ pluginRoot: root, codexHome }) {
  const manifestPath = resolve(root, '.codex-plugin', 'plugin.json');
  const skillPath = resolve(root, 'skills', 'develop-with-claude', 'SKILL.md');
  const manifest = readJson(manifestPath);
  const skill = existsSync(skillPath) ? readFileSync(skillPath, 'utf8') : '';
  const checks = {
    manifest_present: manifest !== null,
    manifest_plugin_id: manifest?.id === pluginId || manifest?.name === pluginId,
    development_skill_present: skill.length > 0,
    development_skill_frontmatter: /^---\nname: develop-with-claude\ndescription: .+\n---\n/.test(skill),
    explicit_claude_development_trigger: /explicitly asks Codex to use Claude for coding/i.test(skill),
    normal_request_non_trigger: /Do not trigger this skill for/i.test(skill),
    bridge_isolation_rule: /Bridge.*isolated clone|Bridge.*(?:never|must not).*main workspace|Never ask the Bridge.*main workspace/i.test(skill),
    no_auto_commit_push: /(?:commit|push).*(?:do not|never|must not)|(?:do not|never|must not).*(?:commit|push)/is.test(skill),
  };
  const cacheBase = resolve(codexHome, 'plugins', 'cache', marketplaceId, pluginId);
  let cachedRoot = null;
  if (existsSync(cacheBase)) {
    const versions = readdirSync(cacheBase, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const version of versions.reverse()) {
      const candidate = resolve(cacheBase, version);
      if (existsSync(resolve(candidate, 'skills', 'develop-with-claude', 'SKILL.md'))) {
        cachedRoot = candidate;
        break;
      }
    }
  }
  return {
    checks,
    passed: Object.values(checks).every(Boolean),
    source: {
      manifest_path: manifestPath,
      skill_path: skillPath,
      manifest_version: typeof manifest?.version === 'string' ? manifest.version : null,
      skill_hash: sha256File(skillPath),
    },
    installed_cache: {
      cache_root: cachedRoot,
      skill_path: cachedRoot ? resolve(cachedRoot, 'skills', 'develop-with-claude', 'SKILL.md') : null,
      skill_hash: cachedRoot ? sha256File(resolve(cachedRoot, 'skills', 'develop-with-claude', 'SKILL.md')) : null,
    },
  };
}

/**
 * The prompt is intentionally opaque to the coordinator protocol. A
 * forbidden token here would turn this into the old exact-tool trace.
 * @param {string} prompt
 */
function inspectNaturalPrompt(prompt) {
  const forbidden = ['claude_task_', 'claude_setup', 'TaskSpec', 'MCP', 'tools/list', 'Call '];
  const hits = forbidden.filter((token) => prompt.includes(token));
  return {
    sha256: `sha256:${createHash('sha256').update(prompt).digest('hex')}`,
    char_count: prompt.length,
    forbidden_tokens: hits,
    natural: hits.length === 0 && /Claude/i.test(prompt) && /实现|implement|修复|fix|test/i.test(prompt),
  };
}

/**
 * Inspect app-server/CLI JSONL events for evidence that the Host emitted the
 * installed development Skill as a user-input item. A `skills/list` result or
 * a nested `skill` object inside an MCP result is not selection evidence.
 *
 * @param {string} log
 * @param {{expectedSkillPath?:string|null}} [options]
 */
function inspectCodexEvents(log, options = {}) {
  const toolCalls = new Set();
  const directSkillEvidence = [];
  const rejectedSkillEvidence = [];
  const eventKinds = new Set();
  const expectedSkillPath = typeof options.expectedSkillPath === 'string' && isAbsolute(options.expectedSkillPath)
    ? resolve(options.expectedSkillPath)
    : null;
  /** @param {string} value */
  function managedToolName(value) {
    const match = value.match(/(?:^|[^a-z0-9_])(claude_[a-z0-9_]+)$/i);
    return match?.[1] ?? null;
  }
  /** @param {unknown} value */
  function collectEventKinds(value) {
    if (Array.isArray(value)) {
      value.forEach(collectEventKinds);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string') {
        if (key === 'type' || key === 'event' || key === 'kind') eventKinds.add(child);
      }
      collectEventKinds(child);
    }
  }
  /** @param {unknown} value */
  function inspectSkillInput(value) {
    if (Array.isArray(value)) {
      value.forEach(inspectSkillInput);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (value.type !== 'skill') return;
    const name = typeof value.name === 'string' ? value.name : null;
    const path = typeof value.path === 'string' ? value.path : null;
    const nameMatches = name === developmentSkillName || name === developmentSkillShortName;
    const pathMatches = expectedSkillPath !== null
      && path !== null
      && isAbsolute(path)
      && resolve(path) === expectedSkillPath;
    const evidence = {
      type: value.type,
      name,
      path,
      name_match: nameMatches,
      path_match: pathMatches,
    };
    if (nameMatches && pathMatches) {
      directSkillEvidence.push(evidence);
    } else {
      rejectedSkillEvidence.push({
        ...evidence,
        reason_code: expectedSkillPath === null ? 'EXPECTED_SKILL_PATH_UNAVAILABLE'
          : !nameMatches ? 'SKILL_NAME_MISMATCH' : 'SKILL_PATH_MISMATCH',
      });
    }
  }
  /** @param {Record<string, unknown>} item */
  function inspectItem(item) {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'skill') inspectSkillInput(item);
    if (item.type === 'userMessage' || item.type === 'user_message') {
      inspectSkillInput(item.content);
    }
    if (item.type === 'mcpToolCall' || item.type === 'mcp_tool_call') {
      const server = typeof item.server === 'string'
        ? item.server
        : typeof item.server_name === 'string' ? item.server_name : '';
      if (!/^claude-delegator(?:@|$)/i.test(server)) return;
      const toolValue = [item.tool, item.tool_name, item.name]
        .find((value) => typeof value === 'string');
      const managed = typeof toolValue === 'string' ? managedToolName(toolValue) : null;
      if (managed) toolCalls.add(managed);
    }
  }
  for (const line of log.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = readJsonFromText(line);
    if (parsed === null) continue;
    collectEventKinds(parsed);
    const eventType = typeof parsed.method === 'string' ? parsed.method : parsed.type;
    if (eventType === 'item/started'
      || eventType === 'item/completed'
      || eventType === 'item.started'
      || eventType === 'item.completed') {
      inspectItem(parsed.params?.item ?? parsed.item);
    }
  }
  return {
    event_kinds: [...eventKinds].slice(0, 64),
    tool_calls: [...toolCalls].sort(),
    required_tools_seen: requiredManagedTools.filter((tool) => toolCalls.has(tool)),
    missing_required_tools: requiredManagedTools.filter((tool) => !toolCalls.has(tool)),
    direct_skill_evidence: directSkillEvidence.slice(0, 16),
    rejected_skill_evidence: rejectedSkillEvidence.slice(0, 16),
    skill_selection_directly_observed: directSkillEvidence.length > 0,
  };
}

/** @param {string} line */
function readJsonFromText(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** @param {string} stderr */
function hasRemoteDependencyFailure(stderr) {
  return /error sending request|failed to refresh (?:cached )?(?:remote plugin|available models)|streamable HTTP .* failed|timeout waiting for child process to exit/i.test(stderr);
}

/** @param {string} codex */
function codexVersion(codex) {
  try {
    return execFileSync(codex, ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
  } catch {
    return null;
  }
}

/**
 * Ask the real Codex app-server for its host-visible Skill inventory. This
 * proves that the installed plugin is discoverable by the host, but it is
 * deliberately not treated as proof that the model selected the Skill for a
 * particular prompt. Direct selection still requires a `type: "skill"`
 * item (or an equivalent explicit Skill event) in the live trace.
 * @param {{codex:string,codexHome:string,cwd:string,timeoutMs:number,extraEnv?:Record<string,string>}}
 * @returns {Promise<Record<string, any>>}
 */
function probeHostSkillInventory({ codex, codexHome, cwd, timeoutMs }) {
  return new Promise((resolveProbe) => {
    const processHandle = spawn(codex, ['app-server', '--listen', 'stdio://'], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let stdoutBuffer = '';
    let initializedSent = false;
    let closeTimer;
    const requestTimer = setTimeout(() => {
      finish({
        available: false,
        reason_code: 'APP_SERVER_INITIALIZE_TIMEOUT',
        message: `initialize did not respond within ${timeoutMs}ms`,
        skill_visible: false,
        skills: [],
      });
      terminate();
    }, timeoutMs);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(requestTimer);
      clearTimeout(closeTimer);
      resolveProbe(result);
    };
    const terminate = () => {
      try { processHandle.kill('SIGTERM'); } catch { /* already closed */ }
      setTimeout(() => {
        try { processHandle.kill('SIGKILL'); } catch { /* already closed */ }
      }, 500).unref?.();
    };
    const inventoryFromResponse = (response, code = null, signal = null) => {
      const entries = Array.isArray(response?.result?.data) ? response.result.data : [];
      const skills = entries.flatMap((entry) => Array.isArray(entry?.skills) ? entry.skills : []);
      const matching = skills.filter((skill) => skill?.name === 'claude-delegator:develop-with-claude');
      return {
        available: response !== undefined,
        reason_code: response !== undefined ? 'APP_SERVER_SKILLS_LISTED' : 'APP_SERVER_SKILLS_RESPONSE_MISSING',
        message: response === undefined
          ? `app-server exited before skills/list response (code=${String(code)}, signal=${String(signal)})`
          : null,
        skill_visible: matching.some((skill) => skill?.enabled === true && typeof skill?.path === 'string'),
        skills: matching.slice(0, 4).map((skill) => ({
          name: skill.name,
          enabled: skill.enabled === true,
          path: skill.path,
          description_hash: typeof skill.description === 'string'
            ? `sha256:${createHash('sha256').update(skill.description).digest('hex')}`
            : null,
        })),
        response_hash: `sha256:${createHash('sha256').update(stdout).digest('hex')}`,
        stderr_bytes: Buffer.byteLength(stderr, 'utf8'),
      };
    };
    const requestSkills = () => {
      if (initializedSent || settled) return;
      initializedSent = true;
      try {
        processHandle.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
        processHandle.stdin.write(`${JSON.stringify({
          id: 'r3-skills',
          method: 'skills/list',
          params: { cwds: [cwd], forceReload: true },
        })}\n`);
      } catch (error) {
        finish({
          available: false,
          reason_code: 'APP_SERVER_REQUEST_FAILED',
          message: error instanceof Error ? error.message : String(error),
          skill_visible: false,
          skills: [],
        });
        terminate();
        return;
      }
      clearTimeout(requestTimer);
      closeTimer = setTimeout(() => {
        finish({
          available: false,
          reason_code: 'APP_SERVER_TIMEOUT',
          message: `skills/list did not respond within ${timeoutMs}ms`,
          skill_visible: false,
          skills: [],
        });
        terminate();
      }, timeoutMs);
    };
    const handleLine = (line) => {
      if (line.trim() === '') return;
      const parsed = readJsonFromText(line);
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.id === 'r3-init') {
        if (parsed.error) {
          finish({
            available: false,
            reason_code: 'APP_SERVER_INITIALIZE_FAILED',
            message: parsed.error.message || JSON.stringify(parsed.error),
            skill_visible: false,
            skills: [],
          });
          terminate();
        } else if (parsed.result) {
          requestSkills();
        }
      } else if (parsed.id === 'r3-skills') {
        finish(inventoryFromResponse(parsed));
        terminate();
      }
    };
    processHandle.stdout.setEncoding('utf8');
    processHandle.stderr.setEncoding('utf8');
    processHandle.stdout.on('data', (chunk) => {
      stdout += chunk;
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
      }
    });
    processHandle.stderr.on('data', (chunk) => { stderr += chunk; });
    processHandle.once('error', (error) => {
      finish({
        available: false,
        reason_code: 'APP_SERVER_UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error),
        skill_visible: false,
        skills: [],
      });
    });
    processHandle.once('close', (code, signal) => {
      if (settled) return;
      if (stdoutBuffer.trim() !== '') handleLine(stdoutBuffer);
      if (settled) return;
      const responses = stdout.split('\n').map(readJsonFromText).filter((value) => value !== null);
      const response = responses.find((value) => value?.id === 'r3-skills');
      finish(inventoryFromResponse(response, code, signal));
    });
    try {
      processHandle.stdin.write(`${JSON.stringify({
        id: 'r3-init',
        method: 'initialize',
        params: { clientInfo: { name: 'r3-natural-host-trace', version: '1' }, capabilities: {} },
      })}\n`);
    } catch (error) {
      finish({
        available: false,
        reason_code: 'APP_SERVER_REQUEST_FAILED',
        message: error instanceof Error ? error.message : String(error),
        skill_visible: false,
        skills: [],
      });
      terminate();
    }
  });
}

/**
 * Build a small user project. The user request, not this fixture, is the
 * only development instruction sent to Codex.
 * @param {string} root
 */
function makeTraceWorkspace(root) {
  const workspace = resolve(root, 'workspace');
  mkdirSync(resolve(workspace, 'src'), { recursive: true });
  mkdirSync(resolve(workspace, 'test'), { recursive: true });
  writeFileSync(resolve(workspace, 'src', 'bubble_sort.py'), [
    'def bubble_sort(values):',
    '    """Return values sorted in ascending order."""',
    '    raise NotImplementedError',
    '',
  ].join('\n'), 'utf8');
  writeFileSync(resolve(workspace, 'test', 'test_bubble_sort.py'), [
    'import unittest',
    'from src.bubble_sort import bubble_sort',
    '',
    'class BubbleSortTest(unittest.TestCase):',
    '    def test_sorts_values(self):',
    '        self.assertEqual(bubble_sort([3, 1, 2]), [1, 2, 3])',
    '',
    'if __name__ == "__main__":',
    '    unittest.main()',
    '',
  ].join('\n'), 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  execFileSync('git', ['config', 'user.email', 'natural-trace@example.com'], { cwd: workspace });
  execFileSync('git', ['config', 'user.name', 'natural-trace'], { cwd: workspace });
  execFileSync('git', ['add', '.'], { cwd: workspace });
  execFileSync('git', ['commit', '-qm', 'natural trace base'], { cwd: workspace });
  return {
    workspace,
    baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim(),
  };
}

/** @param {string} workspace */
function runIndependentTest(workspace) {
  const result = spawnSync('python3', ['-m', 'unittest', '-v'], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return {
    available: result.error === undefined,
    exit_code: typeof result.status === 'number' ? result.status : null,
    passed: result.status === 0,
    output_bytes: Buffer.byteLength(`${result.stdout ?? ''}${result.stderr ?? ''}`, 'utf8'),
  };
}

/** @param {string} workspace */
function gitHead(workspace) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** @param {Record<string, unknown>} evidence @param {string} traceRoot */
function writeEvidence(evidence, traceRoot) {
  mkdirSync(traceRoot, { recursive: true });
  const path = resolve(traceRoot, 'natural-trace-evidence.json');
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({ ...evidence, evidence_path: path }, null, 2)}\n`);
  return path;
}

/** @param {Record<string, any>} options */
function contractEvidence(options) {
  const contract = inspectPluginContract(options);
  const prompt = inspectNaturalPrompt(naturalPrompt);
  const recursionRefused = process.env.CODEX_NATURAL_TRACE_ACTIVE === '1';
  const reasonCode = recursionRefused
    ? 'RECURSIVE_HOST_REFUSED'
    : contract.passed && prompt.natural ? 'MANUAL_HOST_REQUIRED' : 'NATURAL_CONTRACT_INVALID';
  const status = contract.passed && prompt.natural && !recursionRefused ? 'manual_required' : 'blocked';
  return {
    schema_version: 1,
    kind: 'natural_codex_host_trace',
    verification_status: status,
    reason_code: reasonCode,
    host: { codex_executable: options.codex, codex_version: options.codex ? codexVersion(options.codex) : null },
    plugin: { id: pluginId, marketplace: marketplaceId, ...contract },
    natural_prompt: prompt,
    observed: {
      mode: 'contract_only',
      skill_selection_directly_observed: false,
      managed_flow_observed: false,
    },
    manual_acceptance_gap: [...manualAcceptanceGap],
    trace_root: options.traceRoot,
  };
}

/** @param {Record<string, any>} options */
async function hostProbeEvidence(options) {
  const contract = inspectPluginContract(options);
  const prompt = inspectNaturalPrompt(naturalPrompt);
  const base = {
    schema_version: 1,
    kind: 'natural_codex_host_trace',
    host: { codex_executable: options.codex, codex_version: options.codex ? codexVersion(options.codex) : null },
    plugin: { id: pluginId, marketplace: marketplaceId, ...contract },
    natural_prompt: prompt,
    observed: {
      mode: 'app_server_skills_list',
      skill_selection_directly_observed: false,
      managed_flow_observed: false,
    },
    trace_root: options.traceRoot,
  };
  if (process.env.CODEX_NATURAL_TRACE_ACTIVE === '1') {
    return {
      ...base,
      verification_status: 'blocked',
      reason_code: 'RECURSIVE_HOST_REFUSED',
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }
  if (!options.codex || !existsSync(options.codex)) {
    return {
      ...base,
      verification_status: 'manual_required',
      reason_code: 'CODEX_EXECUTABLE_UNAVAILABLE',
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }
  const hostSkillInventory = await probeHostSkillInventory({
    codex: options.codex,
    codexHome: options.codexHome,
    cwd: options.traceRoot,
    timeoutMs: Math.min(options.timeoutMs, 30_000),
  });
  const visible = hostSkillInventory.available && hostSkillInventory.skill_visible;
  return {
    ...base,
    verification_status: visible ? 'manual_required' : 'blocked',
    reason_code: visible ? 'SKILL_SELECTION_NOT_ATTEMPTED' : hostSkillInventory.reason_code,
    host_skill_inventory: hostSkillInventory,
    manual_acceptance_gap: [...manualAcceptanceGap],
  };
}

/**
 * Run one natural-language turn through the Codex app-server protocol. The
 * CLI `exec --json` surface currently exposes only coarse turn events, while
 * app-server emits `item/started`/`item/completed` records whose nested user
 * input can carry the Host's selected `skill` item and whose MCP items expose
 * the managed tool calls. This path never injects a skill or tool sequence;
 * it only sends the same plain user request and records what the Host emits.
 * @param {{codex:string,codexHome:string,cwd:string,timeoutMs:number,model?:string|null,serviceTier?:string}} input
 * @returns {Promise<{stdout:string,stderr:string,status:number|null,signal:string|null,lastMessagePath:null,elicitation_requests:number,elicitation_accepted:number}>}
 */
function runAppServerNaturalTurn({ codex, codexHome, cwd, timeoutMs, model = null, serviceTier = 'priority', extraEnv = {} }) {
  return new Promise((resolveSession) => {
    const processHandle = spawn(codex, [
      'app-server',
      '--listen', 'stdio://',
      '--enable', 'skill_search',
      '--enable', 'plugins',
    ], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv, CODEX_HOME: codexHome },
    });
    let stdout = '';
    let stderr = '';
    let threadId = null;
    let turnSent = false;
    let initializedSent = false;
    let threadSent = false;
    let turnCompleted = false;
    let settled = false;
    let stdoutBuffer = '';
    const timeoutHandle = setTimeout(() => {
      terminate();
      finish(null, 'SIGTERM');
    }, timeoutMs);
    let turnFallbackHandle;
    const readyServers = new Set();
    let elicitationRequests = 0;
    let elicitationAccepted = 0;

    const send = (message) => {
      try {
        processHandle.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {
        // The close/error handler below records the fail-closed outcome.
      }
    };
    const terminate = () => {
      try { processHandle.kill('SIGTERM'); } catch { /* already closed */ }
      setTimeout(() => {
        try { processHandle.kill('SIGKILL'); } catch { /* already closed */ }
      }, 500).unref?.();
    };
    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(turnFallbackHandle);
      resolveSession({
        stdout,
        stderr,
        status,
        signal,
        lastMessagePath: null,
        elicitation_requests: elicitationRequests,
        elicitation_accepted: elicitationAccepted,
        protocol_error: null,
      });
    };
    const finishWithProtocolError = (reasonCode, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(turnFallbackHandle);
      resolveSession({
        stdout,
        stderr,
        status: null,
        signal: null,
        lastMessagePath: null,
        elicitation_requests: elicitationRequests,
        elicitation_accepted: elicitationAccepted,
        protocol_error: { reason_code: reasonCode, message },
      });
      terminate();
    };
    const startTurn = () => {
      if (turnSent || !threadId) return;
      turnSent = true;
      send({
        id: 'r3-natural-turn',
        method: 'turn/start',
        params: {
          threadId,
          input: [{ type: 'text', text: naturalPrompt }],
          effort: 'low',
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
        },
      });
    };
    const handleLine = (line) => {
      if (line.trim() === '') return;
      const parsed = readJsonFromText(line);
      if (!parsed || typeof parsed !== 'object') return;
      // Codex app-server surfaces MCP tool approval as an elicitation request
      // even when the turn uses approvalPolicy=never. This natural trace is a
      // scoped verification harness: accept only the empty form emitted by
      // this plugin's own tool-call approval and leave every other request
      // unanswered (fail-closed). This is not a production approval bypass.
      const requestedSchema = parsed.params?.requestedSchema;
      const emptyApprovalForm = requestedSchema?.type === 'object'
        && requestedSchema.properties
        && typeof requestedSchema.properties === 'object'
        && Object.keys(requestedSchema.properties).length === 0
        && (requestedSchema.required === undefined
          || (Array.isArray(requestedSchema.required) && requestedSchema.required.length === 0));
      const elicitationMeta = parsed.params?._meta;
      const elicitationToolName = typeof parsed.params?.message === 'string'
        ? parsed.params.message.match(/\brun tool\s+"([^"]+)"/i)?.[1] ?? null
        : null;
      if (parsed.method === 'mcpServer/elicitation/request'
        && parsed.id !== undefined
        && parsed.params?.serverName === 'claude-delegator'
        && parsed.params?.mode === 'form'
        && emptyApprovalForm
        && elicitationMeta?.codex_approval_kind === 'mcp_tool_call'
        && typeof elicitationMeta.tool_description === 'string'
        && /plugin\s+`Claude Delegator`/i.test(elicitationMeta.tool_description)
        && allowedElicitationTools.has(elicitationToolName)
        && elicitationMeta.tool_params
        && typeof elicitationMeta.tool_params === 'object'
        && !Array.isArray(elicitationMeta.tool_params)) {
        elicitationRequests += 1;
        send({ id: parsed.id, result: { action: 'accept', content: {} } });
        elicitationAccepted += 1;
      }
      if (parsed.id === 'r3-natural-init') {
        if (parsed.error) {
          finishWithProtocolError(
            'APP_SERVER_INITIALIZE_FAILED',
            parsed.error.message || JSON.stringify(parsed.error),
          );
        } else if (parsed.result && !initializedSent) {
          initializedSent = true;
          send({ method: 'initialized', params: {} });
          if (!threadSent) {
            threadSent = true;
            send({
              id: 'r3-natural-thread',
              method: 'thread/start',
              params: {
                cwd,
                model: model || null,
                ephemeral: true,
                sandbox: 'workspace-write',
                approvalPolicy: 'never',
                serviceTier,
              },
            });
          }
        }
      }
      if (parsed.id === 'r3-natural-thread') {
        if (parsed.error) {
          finishWithProtocolError(
            'APP_SERVER_THREAD_START_FAILED',
            parsed.error.message || JSON.stringify(parsed.error),
          );
        } else if (!parsed.result?.thread?.id) {
          finishWithProtocolError('APP_SERVER_THREAD_START_FAILED', 'thread/start response did not include a thread id');
        } else {
          threadId = parsed.result.thread.id;
        // Wait briefly for the managed MCP server to report ready, but do
        // not make readiness a hidden success condition: the turn itself and
        // the emitted Skill/tool evidence decide the result.
        turnFallbackHandle = setTimeout(startTurn, 2_000);
        if (readyServers.has('claude-delegator')) startTurn();
        }
      }
      if (parsed.id === 'r3-natural-turn' && parsed.error) {
        finishWithProtocolError(
          'APP_SERVER_TURN_START_FAILED',
          parsed.error.message || JSON.stringify(parsed.error),
        );
      }
      if (parsed.method === 'mcpServer/startupStatus/updated'
        && parsed.params?.name === 'claude-delegator'
        && parsed.params?.status === 'ready') {
        readyServers.add('claude-delegator');
        startTurn();
      }
      if (parsed.method === 'turn/completed') {
        turnCompleted = true;
        // Let the final item/completed notifications flush before ending the
        // app-server process; status is represented as a completed turn even
        // though the supervising process receives SIGTERM during cleanup.
        setTimeout(() => {
          terminate();
          finish(0, null);
        }, 150);
      } else if (parsed.method === 'turn/failed' || parsed.method === 'turn/cancelled') {
        terminate();
        finish(null, null);
      }
    };

    processHandle.stdout.setEncoding('utf8');
    processHandle.stderr.setEncoding('utf8');
    processHandle.stdout.on('data', (chunk) => {
      stdout += `${chunk}`;
      stdoutBuffer += `${chunk}`;
      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
      }
    });
    processHandle.stderr.on('data', (chunk) => { stderr += `${chunk}`; });
    processHandle.once('error', () => finish(null, null));
    processHandle.once('close', (code, signal) => {
      if (stdoutBuffer.trim() !== '') handleLine(stdoutBuffer);
      if (!settled) finish(turnCompleted ? 0 : code, signal);
    });
    send({
      id: 'r3-natural-init',
      method: 'initialize',
      params: { clientInfo: { name: 'r3-natural-host-trace', version: '1' }, capabilities: {} },
    });
  });
}

/** @param {Record<string, any>} options */
async function liveEvidence(options) {
  const contract = inspectPluginContract(options);
  const prompt = inspectNaturalPrompt(naturalPrompt);
  const base = {
    schema_version: 1,
    kind: 'natural_codex_host_trace',
    host: {
      codex_executable: options.codex,
      codex_version: options.codex ? codexVersion(options.codex) : null,
      requested_model: options.model || null,
      service_tier: options.serviceTier,
    },
    plugin: { id: pluginId, marketplace: marketplaceId, ...contract },
    natural_prompt: prompt,
    trace_root: options.traceRoot,
  };
  if (process.env.CODEX_NATURAL_TRACE_ACTIVE === '1') {
    return {
      ...base,
      verification_status: 'blocked',
      reason_code: 'RECURSIVE_HOST_REFUSED',
      observed: { mode: 'live_refused', skill_selection_directly_observed: false, managed_flow_observed: false },
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }
  if (!contract.passed || !prompt.natural) {
    return {
      ...base,
      verification_status: 'blocked',
      reason_code: 'NATURAL_CONTRACT_INVALID',
      observed: { mode: 'live_not_started', skill_selection_directly_observed: false, managed_flow_observed: false },
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }
  if (!options.codex || !existsSync(options.codex)) {
    return {
      ...base,
      verification_status: 'manual_required',
      reason_code: 'CODEX_EXECUTABLE_UNAVAILABLE',
      observed: { mode: 'live_not_started', skill_selection_directly_observed: false, managed_flow_observed: false },
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }
  if (!contract.installed_cache.skill_path) {
    return {
      ...base,
      verification_status: 'manual_required',
      reason_code: 'PLUGIN_CACHE_MISSING',
      observed: { mode: 'live_not_started', skill_selection_directly_observed: false, managed_flow_observed: false },
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }

  const fixture = makeTraceWorkspace(options.traceRoot);
  const hostSkillInventory = await probeHostSkillInventory({
    codex: options.codex,
    codexHome: options.codexHome,
    cwd: fixture.workspace,
    timeoutMs: Math.min(options.timeoutMs, 30_000),
  });
  if (!hostSkillInventory.available || !hostSkillInventory.skill_visible) {
    return {
      ...base,
      verification_status: 'manual_required',
      reason_code: hostSkillInventory.available ? 'HOST_SKILL_NOT_VISIBLE' : hostSkillInventory.reason_code,
      host_skill_inventory: hostSkillInventory,
      observed: { mode: 'live_not_started', skill_selection_directly_observed: false, managed_flow_observed: false },
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }

  const stdoutPath = resolve(options.traceRoot, 'codex-exec.jsonl');
  const lastMessagePath = resolve(options.traceRoot, 'codex-last-message.txt');
  const stateRoot = resolve(options.traceRoot, 'state');
  mkdirSync(stateRoot, { recursive: true });
  const qualificationPreflight = options.appServerLive && options.prepareQualification
    ? await prepareQualification({
      stateRoot,
      installedPluginRoot: contract.installed_cache.cache_root,
    })
    : { requested: false, status: 'not_requested' };
  if (qualificationPreflight.status === 'blocked') {
    return {
      ...base,
      verification_status: 'manual_required',
      reason_code: qualificationPreflight.reason_code ?? 'QUALIFICATION_PREFLIGHT_FAILED',
      host_skill_inventory: hostSkillInventory,
      qualification_preflight: qualificationPreflight,
      observed: {
        mode: 'app_server_live',
        skill_selection_directly_observed: false,
        managed_flow_observed: false,
        remote_dependency_unavailable: false,
        elicitation_requests: 0,
        elicitation_accepted: 0,
      },
      manual_acceptance_gap: [...manualAcceptanceGap],
    };
  }
  const session = options.appServerLive
    ? await runAppServerNaturalTurn({
      codex: options.codex,
      codexHome: options.codexHome,
      cwd: fixture.workspace,
      timeoutMs: options.timeoutMs,
      model: options.model,
      serviceTier: options.serviceTier,
      extraEnv: {
        CODEX_NATURAL_TRACE_ACTIVE: '1',
        CODEX_CC_HOST_ID: 'codex_cli',
        PLUGIN_DATA: stateRoot,
        CLAUDE_PLUGIN_DATA: stateRoot,
      },
    })
    : spawnSync(options.codex, [
      'exec',
      '--sandbox', 'workspace-write',
      '--skip-git-repo-check',
      '--ephemeral',
      '--json',
      '-C', fixture.workspace,
      '--output-last-message', lastMessagePath,
      naturalPrompt,
    ], {
      cwd: fixture.workspace,
      encoding: 'utf8',
      timeout: options.timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        CODEX_HOME: options.codexHome,
        CODEX_NATURAL_TRACE_ACTIVE: '1',
        CODEX_CC_HOST_ID: 'codex_cli',
        PLUGIN_DATA: stateRoot,
        CLAUDE_PLUGIN_DATA: stateRoot,
      },
    });
  const eventLog = `${session.stdout ?? ''}\n--- stderr ---\n${session.stderr ?? ''}`;
  writeFileSync(stdoutPath, eventLog, 'utf8');
  const observed = inspectCodexEvents(session.stdout ?? '', {
    expectedSkillPath: contract.installed_cache.skill_path,
  });
  const independentTest = runIndependentTest(fixture.workspace);
  const finalHead = gitHead(fixture.workspace);
  const headUnchanged = finalHead === fixture.baseRevision;
  const flowComplete = observed.missing_required_tools.length === 0;
  const directSkill = observed.skill_selection_directly_observed;
  const remoteDependencyUnavailable = hasRemoteDependencyFailure(session.stderr ?? '');
  const protocolError = session.protocol_error ?? null;
  const passed = session.status === 0 && independentTest.passed && flowComplete && directSkill && headUnchanged;
  const reasonCode = passed
    ? 'NATURAL_HOST_TRACE_PASSED'
    : protocolError?.reason_code
      ?? (!directSkill
      ? remoteDependencyUnavailable ? 'HOST_REMOTE_DEPENDENCY_UNAVAILABLE' : 'SKILL_SELECTION_NOT_EXPOSED'
      : !flowComplete
        ? 'MANAGED_FLOW_INCOMPLETE'
        : !independentTest.passed
            ? 'FINAL_TEST_FAILED'
            : !headUnchanged
              ? 'HOST_COMMITTED_UNEXPECTEDLY'
            : 'CODEX_EXEC_FAILED');
  return {
    ...base,
    verification_status: passed ? 'passed' : 'manual_required',
    reason_code: reasonCode,
    host_skill_inventory: hostSkillInventory,
    qualification_preflight: qualificationPreflight,
    observed: {
      ...observed,
      mode: options.appServerLive ? 'app_server_live' : 'live',
      codex_exit_code: session.status,
      codex_signal: session.signal ?? null,
      skill_cache_hash: contract.installed_cache.skill_hash,
      managed_flow_observed: observed.required_tools_seen.length > 0,
      skill_selection_directly_observed: directSkill,
      remote_dependency_unavailable: remoteDependencyUnavailable,
      protocol_error: protocolError,
      elicitation_requests: session.elicitation_requests ?? 0,
      elicitation_accepted: session.elicitation_accepted ?? 0,
    },
    fixture: {
      workspace: fixture.workspace,
      base_revision: fixture.baseRevision,
      final_revision: finalHead,
      head_unchanged: headUnchanged,
      independent_test: independentTest,
    },
    artifacts: {
      codex_event_log: relative(options.traceRoot, stdoutPath),
      codex_last_message: options.appServerLive || !existsSync(lastMessagePath)
        ? null
        : relative(options.traceRoot, lastMessagePath),
    },
    manual_acceptance_gap: passed ? [] : [...manualAcceptanceGap],
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  mkdirSync(options.traceRoot, { recursive: true });
  const evidence = options.probeOnly
    ? await hostProbeEvidence(options)
    : options.live
      ? await liveEvidence(options)
      : contractEvidence(options);
  const evidencePath = writeEvidence(evidence, options.traceRoot);
  process.stdout.write(`natural-trace: ${evidence.verification_status} (${evidence.reason_code}); evidence at ${evidencePath}\n`);
  process.exitCode = evidence.verification_status === 'passed' ? 0 : 2;
}

main().catch((error) => {
  process.stderr.write(`natural-trace: FAIL — ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
