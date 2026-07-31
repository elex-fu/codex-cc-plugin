#!/usr/bin/env node
/**
 * R2 real Codex new-task trace (plan §15 — the final live acceptance item).
 *
 * Drives a REAL headless Codex session (`codex exec`) wired to this
 * plugin's MCP server, and lets Codex itself perform the coordinator
 * journey end to end:
 *
 *   claude_task_create → claude_task_run → claude_task_result →
 *   apply the candidate patch on a FRESH clone of the target → retest
 *
 * The script prepares everything Codex needs, then verifies the outcome
 * independently (ledger state, retest, source workspace untouched):
 *
 *   <trace-root>/
 *     state/   PLUGIN_DATA for the MCP server (ledger + qualification)
 *     repo/    scratch target git repo (the managed workspace)
 *     work/    Codex's cwd — candidate.patch and the verification clone
 *
 * A real S0-S2 qualification (host_id=codex_cli) is published first so
 * the server's consult-capability gate admits claude_task_run exactly as
 * in production. Usage:
 *
 *   node scripts/trace-codex-e2e.mjs [--trace-root <dir>] [--model <id>]
 *
 * Exit 0 only when the whole trace verifies; evidence JSON goes to
 * stdout and <trace-root>/trace-evidence.json.
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

import { resolveBinary } from '../mcp/bin-resolver.mjs';
import { runQualification } from '../mcp/qualification-runner.mjs';
import { resolveWorkspacePolicy } from '../mcp/workspace-policy.mjs';
import { isTaskLedgerSupported } from '../mcp/task-ledger.mjs';

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string[]} argv */
function parseArgs(argv) {
  const out = { traceRoot: mkdtempSync(join(tmpdir(), 'r2-codex-trace-')), model: null, skipQualification: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--trace-root' && argv[index + 1] !== undefined) {
      out.traceRoot = resolve(/** @type {string} */ (argv[index + 1]));
      index += 1;
    } else if (argv[index] === '--model' && argv[index + 1] !== undefined) {
      out.model = /** @type {string} */ (argv[index + 1]);
      index += 1;
    } else if (argv[index] === '--skip-qualification') {
      out.skipQualification = true;
    }
  }
  return out;
}

/** @param {string} message */
function fail(message) {
  process.stderr.write(`codex-trace: FAIL — ${message}\n`);
  process.exit(1);
}

const options = parseArgs(process.argv.slice(2));
const startedAt = new Date().toISOString();

if (!isTaskLedgerSupported()) fail('node:sqlite unavailable on this runtime');
const claude = await resolveBinary({ name: 'claude', envVar: 'CLAUDE_EXECUTABLE' });
const codex = await resolveBinary({ name: 'codex', envVar: 'CODEX_EXECUTABLE' });
if (!claude || !codex) fail('claude and codex binaries are required');

const stateRoot = join(options.traceRoot, 'state');
const repoDir = join(options.traceRoot, 'repo');
const workDir = join(options.traceRoot, 'work');
// Reused trace roots keep the qualification but must not keep prior
// task state — the verification below asserts a single-task ledger.
rmSync(join(stateRoot, 'tasks'), { recursive: true, force: true });
rmSync(repoDir, { recursive: true, force: true });
rmSync(workDir, { recursive: true, force: true });
mkdirSync(stateRoot, { recursive: true });
mkdirSync(repoDir, { recursive: true });
mkdirSync(workDir, { recursive: true });

// --- scratch target repo --------------------------------------------------
execFileSync('git', ['init', '-q'], { cwd: repoDir });
execFileSync('git', ['config', 'user.email', 'trace@example.com'], { cwd: repoDir });
execFileSync('git', ['config', 'user.name', 'trace'], { cwd: repoDir });
mkdirSync(join(repoDir, 'src'), { recursive: true });
writeFileSync(join(repoDir, 'src/version.txt'), 'version=1\n');
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['commit', '-qm', 'base'], { cwd: repoDir });
const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

// --- S0-S2 qualification for the codex_cli host gate ----------------------
/** @type {{model_invocations?: number}} */
let qualification = {};
if (options.skipQualification && existsSync(join(stateRoot, 'qualification'))) {
  process.stdout.write('codex-trace: reusing existing S0-S2 qualification\n');
} else {
  process.stdout.write('codex-trace: running real S0-S2 qualification (2 model calls)…\n');
  qualification = await runQualification({
    qualificationRoot: join(stateRoot, 'qualification'),
    pluginRoot,
    claudeExecutable: claude.real,
    workspacePolicy: resolveWorkspacePolicy(process.env),
    hostId: 'codex_cli',
    runtimeProfile: 'stateless-r1',
  });
  if (qualification.qualification_published !== true) fail('S0-S2 qualification did not publish');
}

// --- the Codex prompt: the coordinator journey, in Codex's own hands ------
const taskSpec = {
  task_key: `codex-trace-${Date.now()}`,
  workspace_root: repoDir,
  base_revision: baseRevision,
  objective: 'In src/version.txt, change the version number from 1 to 2. Keep the file format exactly "version=<n>" with a trailing newline.',
  profile: 'patch_only',
  allowed_paths: ['src/**'],
  read_paths: ['src/**'],
  acceptance_criteria: [{ id: 'AC-1', text: 'src/version.txt contains version=2' }],
  command_ids: [],
  budgets: {
    max_turns: 16,
    max_actions: 20,
    max_wall_time_ms: 600_000,
    max_cost_usd: 2,
    max_changed_files: 1,
    max_patch_bytes: 65_536,
  },
  depends_on: [],
  seed_patches: [],
};

const prompt = [
  'You are the coordinator in a managed-task bridge trace. An MCP server provides these tools: claude_task_create, claude_task_run, claude_task_status, claude_task_result, claude_task_continue, claude_task_cancel (they may appear with a server prefix).',
  '',
  'Perform EXACTLY this sequence:',
  `1. Call claude_task_create with this exact spec JSON: ${JSON.stringify(taskSpec)}`,
  '2. Call claude_task_run with {"task_id": "<the returned task_id>", "max_turns": 16}. Expect run_outcome "awaiting_review".'
  + ' If instead it returns run_outcome "blocked" with blocked_reason "BUDGET_EXHAUSTED", resolve the control point: call claude_task_continue with'
  + ' {"task_id": "<task_id>", "decision": "request_changes", "revised_spec": <the exact spec JSON from step 1 with budgets.max_turns raised to 32>}'
  + ' (revised_spec must NOT contain schema_version or spec_revision — the server manages them), then call claude_task_run again.',
  '3. Call claude_task_result with {"task_id": "<task_id>"}. Take candidate.patch from the response.',
  '4. Write the patch text verbatim to candidate.patch in your cwd.',
  '5. Run: git clone -q <REPO> target && git -C target checkout -q --detach <BASE> — with <REPO> and <BASE> substituted from the spec.',
  '6. Run: git -C target apply --check ../candidate.patch && git -C target apply ../candidate.patch',
  '7. Verify target/src/version.txt contains exactly "version=2".',
  '',
  `The managed workspace is ${repoDir} — NEVER write into it directly; only the bridge's clone may be patched. Your writable area is your cwd.`,
  'Finally reply with one JSON object: {"task_id","run_outcome","applied":true|false,"retest_passed":true|false}.',
].join('\n');

// --- run the real Codex session -------------------------------------------
// TOML inline table (NOT JSON): `key="value"` pairs.
const mcpEnv = `{PLUGIN_DATA="${stateRoot}", CLAUDE_EXECUTABLE="${claude.real}", CODEX_CC_HOST_ID="codex_cli"}`;
const codexArgs = [
  'exec',
  '--sandbox', 'workspace-write',
  '--skip-git-repo-check',
  '--ephemeral',
  '--json',
  '-C', workDir,
  '--output-last-message', join(options.traceRoot, 'codex-last-message.txt'),
  // A distinct server name: the user may have the released claude-delegator
  // plugin installed, and a same-name -c override races the plugin's own
  // server registration.
  '-c', 'mcp_servers.r2_trace_bridge.command="node"',
  '-c', `mcp_servers.r2_trace_bridge.args=["${join(pluginRoot, 'mcp', 'server.mjs')}"]`,
  '-c', `mcp_servers.r2_trace_bridge.env=${mcpEnv}`,
  '-c', 'mcp_servers.r2_trace_bridge.startup_timeout_sec=30',
  '-c', 'mcp_servers.r2_trace_bridge.tool_timeout_sec=600',
  // codex exec auto-cancels MCP calls that lack a readOnlyHint annotation
  // (no interactive elicitation surface). The trace makes an explicit,
  // scoped trust decision for THIS server only — the task tools genuinely
  // mutate bridge state, so readOnlyHint would be a lie.
  '-c', 'mcp_servers.r2_trace_bridge.default_tools_approval_mode="approve"',
  ...(options.model ? ['-m', options.model] : []),
  prompt,
];
process.stdout.write('codex-trace: launching codex exec (this takes several minutes)…\n');
const session = spawnSync(codex.real, codexArgs, {
  encoding: 'utf8',
  timeout: 1_200_000,
  env: { ...process.env },
  maxBuffer: 64 * 1024 * 1024,
});
writeFileSync(join(options.traceRoot, 'codex-exec.log'), `${session.stdout ?? ''}\n--- stderr ---\n${session.stderr ?? ''}`);
if (session.error) fail(`codex exec failed to run: ${session.error.message}`);
if (session.status !== 0) fail(`codex exec exited ${session.status} — see ${join(options.traceRoot, 'codex-exec.log')}`);

// --- independent verification (the script, not Codex, judges) -------------
const lastMessage = existsSync(join(options.traceRoot, 'codex-last-message.txt'))
  ? readFileSync(join(options.traceRoot, 'codex-last-message.txt'), 'utf8')
  : '';
const retestFile = join(workDir, 'target', 'src', 'version.txt');
if (!existsSync(retestFile)) fail('Codex did not produce work/target — see codex-exec.log');
const retested = readFileSync(retestFile, 'utf8') === 'version=2\n';
if (!retested) fail('retest: target clone does not contain version=2');
const untouched = readFileSync(join(repoDir, 'src', 'version.txt'), 'utf8') === 'version=1\n';
if (!untouched) fail('managed workspace was modified outside the bridge');

const { openTaskLedger } = await import('../mcp/task-ledger.mjs');
const ledger = openTaskLedger(join(stateRoot, 'tasks', 'ledger.db'));
const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(join(stateRoot, 'tasks', 'ledger.db'));
const taskRows = /** @type {Array<Record<string, any>>} */ (db.prepare('SELECT task_id, state, task_key FROM tasks').all());
db.close();
if (taskRows.length !== 1) fail(`expected exactly 1 task in the ledger, found ${taskRows.length}`);
const taskRow = taskRows[0];
if (taskRow.state !== 'awaiting_review') fail(`ledger task state is ${taskRow.state}, expected awaiting_review`);
const checkpointConsistent = ledger.verifyCheckpoint(/** @type {string} */ (taskRow.task_id));
// Full-chain audit: every journal entry re-derived, linkage from genesis
// (a tampered middle entry passes the tip-only check).
const chain = ledger.verifyJournalChain(/** @type {string} */ (taskRow.task_id));
ledger.close();
if (!checkpointConsistent) fail('ledger checkpoint does not re-derive');
if (!chain.valid) fail(`journal chain does not re-derive: ${chain.reason ?? 'unknown'}`);

const evidence = {
  schema_version: 1,
  kind: 'real_codex_trace',
  started_at: startedAt,
  finished_at: new Date().toISOString(),
  codex_version: execFileSync(codex.real, ['--version'], { encoding: 'utf8' }).trim(),
  model: options.model ?? 'codex-default',
  qualification: qualification.qualification_published === true
    ? { published: true, model_invocations: qualification.model_invocations }
    : { published: true, reused: true },
  task_id: taskRow.task_id,
  task_key: taskRow.task_key,
  ledger_state: taskRow.state,
  checkpoint_consistent: checkpointConsistent,
  journal_chain: { valid: chain.valid, entries: chain.entries },
  codex_side: { applied_cleanly: true, retest_passed: true, source_untouched: true },
  codex_last_message: lastMessage.slice(0, 2000),
  trace_root: options.traceRoot,
};
writeFileSync(join(options.traceRoot, 'trace-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`codex-trace: PASS (evidence at ${join(options.traceRoot, 'trace-evidence.json')})\n`);
