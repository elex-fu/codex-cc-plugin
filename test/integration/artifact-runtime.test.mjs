import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';
import { expectedAdvertisedTools } from '../helpers/r2-tools.mjs';
import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');

let scratch;
let extractedRoot;
let packageSummary;
let workspace;
let fixture;

async function withTimeout(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message())), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'codex-cc-artifact-runtime-'));
  const { stdout } = await execFileAsync(process.execPath, [
    'scripts/package-plugin.mjs', '--pack', '--out-dir', join(scratch, 'plugin-dist'),
  ], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  packageSummary = JSON.parse(stdout);
  extractedRoot = join(scratch, 'extracted');
  await execFileAsync('tar', ['-xzf', packageSummary.tarball, '-C', scratch]);
  // The archive root is the plugin payload itself, not an extra versioned
  // directory, so the extraction destination is scratch.
  extractedRoot = scratch;
  workspace = await realpath(await mkdtemp(join(scratch, 'workspace-')));
  await execFileAsync('git', ['init', '-q'], { cwd: workspace });
  await execFileAsync('git', ['config', 'user.email', 'artifact-runtime@example.com'], { cwd: workspace });
  await execFileAsync('git', ['config', 'user.name', 'artifact-runtime'], { cwd: workspace });
  await mkdir(join(workspace, 'src'), { recursive: true });
  await writeFile(join(workspace, 'src', 'version.txt'), 'version=1\n');
  await execFileAsync('git', ['add', '.'], { cwd: workspace });
  await execFileAsync('git', ['commit', '-qm', 'artifact base'], { cwd: workspace });
  fixture = join(scratch, 'hermetic-claude.mjs');
  await writeFile(fixture, `#!/usr/bin/env node
import { computeResultHash } from '${projectRoot.replace(/\\/g, '\\\\')}/mcp/result-parser.mjs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Claude Code 2.1.206'); process.exit(0); }
if (args.includes('--help')) { console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare'); process.exit(0); }
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks).toString('utf8');
const taskId = input.match(/task_id["']?\\s*:\\s*["']?(task_[A-Za-z0-9]{16,64})/)?.[1];
if (taskId) {
  const checkpoint = input.match(/current_checkpoint["']?\\s*:\\s*["']?(sha256:[0-9a-f]{64})/)?.[1];
  const resultHashes = [...input.matchAll(/result_hash["']?\\s*:\\s*["'](sha256:[0-9a-f]{64})["']/g)].map((match) => match[1]);
  const action = input.includes('"patch_hash"')
    ? {
        schema_version: 1,
        task_id: taskId,
        action_id: 'act_artifactFinish',
        type: 'finish',
        reason: 'finish managed artifact task',
        arguments: {
          summary: 'Changed the version to 2.',
          acceptance_coverage: [{ criterion_id: 'AC-1', evidence_hash: resultHashes.at(-1) }],
          known_risks: [],
        },
      }
    : input.includes('turn_results')
      ? {
          schema_version: 1,
          task_id: taskId,
          action_id: 'act_artifactPatch',
          type: 'apply_patch',
          reason: 'apply the requested version change',
          arguments: {
            format: 'unified_diff',
            patch: 'diff --git a/src/version.txt b/src/version.txt\\n--- a/src/version.txt\\n+++ b/src/version.txt\\n@@ -1 +1 @@\\n-version=1\\n+version=2\\n',
          },
        }
      : {
          schema_version: 1,
          task_id: taskId,
          action_id: 'act_artifactRead',
          type: 'read',
          reason: 'read the version file before editing',
          arguments: { path: 'src/version.txt' },
        };
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    structured_output: {
      schema_version: 1,
      task_id: taskId,
      batch_id: action.type === 'read' ? 'bat_artifactRead' : action.type === 'apply_patch' ? 'bat_artifactPatch' : 'bat_artifactFinish',
      expected_checkpoint: checkpoint,
      actions: [action],
    },
  }));
  process.exit(0);
}
const capsule = JSON.parse(input);
const goal = capsule.blocks.find((block) => block.type === 'context' && block.sub_type === 'user_goal')?.content ?? '';
const structuredOutput = {
  schema_version: 1,
  status: 'completed',
  summary: 'artifact consult ok: ' + goal,
  findings: [],
  uncertainties: [],
  recommended_actions: []
};
const resultHash = computeResultHash(structuredOutput);
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  structured_output: { ...structuredOutput, result_hash: resultHash }
}));
`, { encoding: 'utf8', mode: 0o755 });
  await chmod(fixture, 0o755);
  await execFileAsync(process.execPath, ['--check', fixture]);
});

after(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test('packaged archive carries its manifest and complete server module closure', async () => {
  assert.equal(packageSummary.post_extract_verified, true);
  const embedded = JSON.parse(await readFile(join(extractedRoot, 'artifact-manifest.json'), 'utf8'));
  const external = JSON.parse(await readFile(packageSummary.manifest, 'utf8'));
  assert.deepEqual(embedded, external);

  const paths = new Set(embedded.files.map((entry) => entry.path));
  for (const required of [
    'package-lock.json',
    'mcp/candidate-verifier.mjs',
    'mcp/dependency-snapshot.mjs',
    'mcp/project-command-probe.mjs',
    'mcp/seeded-baseline.mjs',
    'skills/delegate-to-claude/SKILL.md',
    'skills/develop-with-claude/SKILL.md',
    'skills/develop-with-claude/references/full-access.md',
    'mcp/full-access-runtime.mjs',
    'mcp/full-access-session-store.mjs',
    'mcp/full-access-run-store.mjs',
    'mcp/full-access-tools.mjs',
    'mcp/full-access-worker.mjs',
    'mcp/capability-bindings.mjs',
    'mcp/capability-gate.mjs',
    'mcp/jsonl-transport.mjs',
    'mcp/mcp-lifecycle.mjs',
    'mcp/request-scheduler.mjs',
    'mcp/tool-result-projection.mjs',
    'mcp/schema/canonical.mjs',
    'mcp/schema/consult-schema.mjs',
    'mcp/schema/error-envelope.mjs',
  ]) {
    assert.ok(paths.has(required), `runtime dependency missing from artifact manifest: ${required}`);
    await assert.doesNotReject(() => readFile(join(extractedRoot, required)));
  }
});

function startArtifactClient(t, reportsRoot, extraEnv = {}) {
  const proc = spawn(process.execPath, [join(extractedRoot, 'mcp', 'server.mjs')], {
    cwd: extractedRoot,
    env: {
      ...process.env,
      CLAUDE_EXECUTABLE: fixture,
      ALLOWED_WORKSPACE_ROOTS: workspace,
      CODEX_CC_REPORTS_ROOT: reportsRoot,
      CODEX_CC_HOST_ID: 'codex_cli',
      CODEX_CC_RUNTIME_PROFILE: 'stateless-r1',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  });

  let stderr = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: proc.stdout });
  const iterator = lines[Symbol.asyncIterator]();

  async function request(message, timeoutMs = 5_000) {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    const response = await withTimeout(
      iterator.next(),
      timeoutMs,
      () => `timeout waiting for artifact server; stderr=${stderr.slice(0, 500)}`,
    );
    assert.equal(response.done, false, `artifact server exited early; stderr=${stderr}`);
    return JSON.parse(response.value);
  }
  function notify(message) {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  }
  return { proc, request, notify, stderr: () => stderr };
}

async function initialize(client) {
  const response = await client.request({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'artifact-runtime-test', version: '1.0.0' },
    },
  });
  client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return response;
}

test('unpacked server is setup-only and rejects direct consult without reports', async (t) => {
  const client = startArtifactClient(t, join(scratch, 'missing-reports'));
  const initialized = await initialize(client);
  assert.equal(initialized.result.serverInfo.name, 'claude-delegator');

  const listed = await client.request({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), expectedAdvertisedTools(['claude_setup', 'claude_bridge_status']));

  const called = await client.request({
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'claude_consult', arguments: {} },
  });
  const body = JSON.parse(called.result.content[0].text);
  assert.equal(body.error.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(body.error.reason_code, 'REPORT_MISSING');
});

test('fresh bindings and reports for the unpacked root enable a sealed consult', async (t) => {
  const bindingModule = await import(`${pathToFileURL(join(extractedRoot, 'mcp', 'capability-bindings.mjs')).href}?artifact-bindings`);
  const writerModule = await import(`${pathToFileURL(join(extractedRoot, 'mcp', 'stage-report.mjs')).href}?artifact-writer`);
  const bindingResult = await bindingModule.deriveCurrentBindings({
    pluginRoot: extractedRoot,
    claudeExecutable: fixture,
    allowedRoots: [workspace],
  });
  const reportsRoot = join(scratch, 'qualified-reports');
  await createQualifiedBundle({
    reportsRoot,
    bindingsByStage: bindingResult.by_stage,
    hostId: 'codex_cli',
    now: new Date().toISOString(),
    writerFactory: writerModule.createReportWriter,
  });

  const client = startArtifactClient(t, reportsRoot);

  const initialized = await initialize(client);
  assert.equal(initialized.result.serverInfo.name, 'claude-delegator');

  const listed = await client.request({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.ok(listed.result.tools.some((tool) => tool.name === 'claude_consult'));

  const called = await client.request({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'claude_consult',
      arguments: {
        task: 'verify unpacked artifact',
        workspace_root: workspace,
        sources: [{ id: 'inline-1', kind: 'inline', content: 'bounded evidence' }],
      },
    },
  });
  assert.equal(called.result.isError, false, JSON.stringify(called));
  const body = JSON.parse(called.result.content[0].text);
  assert.deepEqual(body, called.result.structuredContent);
  assert.equal(body.status, 'completed');
  assert.match(body.result.summary, /artifact consult ok: verify unpacked artifact/);

  client.proc.stdin.end();
  const [code, signal] = await withTimeout(
    new Promise((resolveClose) => client.proc.once('close', (exitCode, exitSignal) => resolveClose([exitCode, exitSignal]))),
    2_000,
    () => 'artifact server did not exit after stdin closed',
  );
  assert.equal(code, 0, `artifact server exited via ${signal}; stderr=${client.stderr()}`);
});

test('packaged server completes a managed task through result and decide without touching the source workspace', {
  skip: isTaskLedgerSupported() ? false : 'node:sqlite unavailable on this runtime',
}, async (t) => {
  const bindingModule = await import(`${pathToFileURL(join(extractedRoot, 'mcp', 'capability-bindings.mjs')).href}?artifact-task-bindings`);
  const writerModule = await import(`${pathToFileURL(join(extractedRoot, 'mcp', 'stage-report.mjs')).href}?artifact-task-writer`);
  const bindingResult = await bindingModule.deriveCurrentBindings({
    pluginRoot: extractedRoot,
    claudeExecutable: fixture,
    allowedRoots: [workspace],
  });
  const reportsRoot = join(scratch, 'qualified-task-reports');
  await createQualifiedBundle({
    reportsRoot,
    bindingsByStage: bindingResult.by_stage,
    hostId: 'codex_cli',
    now: new Date().toISOString(),
    writerFactory: writerModule.createReportWriter,
  });

  const client = startArtifactClient(t, reportsRoot);
  await initialize(client);
  const baseRevision = (await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: workspace,
    encoding: 'utf8',
  })).stdout.trim();
  const created = await client.request({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'claude_task_create',
      arguments: {
        task_key: 'artifact-managed-task',
        workspace_root: workspace,
        base_revision: baseRevision,
        objective: 'Change src/version.txt from version=1 to version=2.',
        profile: 'patch_only',
        allowed_paths: ['src/**'],
        read_paths: ['src/**'],
        acceptance_criteria: [{ id: 'AC-1', text: 'src/version.txt contains version=2.' }],
        command_ids: [],
        budgets: {
          max_turns: 8,
          max_actions: 20,
          max_wall_time_ms: 900_000,
          max_cost_usd: 1,
          max_changed_files: 2,
          max_patch_bytes: 16_384,
        },
        depends_on: [],
        seed_patches: [],
      },
    },
  }, 30_000);
  assert.equal(created.result.isError, false, JSON.stringify(created));
  const taskId = created.result.structuredContent.task_id;
  assert.match(taskId, /^task_[A-Za-z0-9]{16,64}$/);

  const run = await client.request({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'claude_task_run', arguments: { task_id: taskId, max_turns: 8 } },
  }, 30_000);
  assert.equal(run.result.isError, false, JSON.stringify(run));
  assert.equal(run.result.structuredContent.run_outcome, 'awaiting_review', JSON.stringify(run));

  const result = await client.request({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'claude_task_result', arguments: { task_id: taskId } },
  });
  assert.equal(result.result.isError, false, JSON.stringify(result));
  const candidate = result.result.structuredContent.candidate;
  assert.equal(candidate.artifact_type, 'candidate_patch_v1');
  assert.match(candidate.patch, /version=2/);
  assert.match(candidate.patch_hash, /^sha256:[0-9a-f]{64}$/);

  const verificationClone = join(scratch, 'artifact-task-verification-clone');
  await execFileAsync('git', ['clone', '-q', workspace, verificationClone]);
  await writeFile(join(verificationClone, 'candidate.patch'), candidate.patch);
  await execFileAsync('git', ['apply', '--check', 'candidate.patch'], { cwd: verificationClone });
  await execFileAsync('git', ['apply', 'candidate.patch'], { cwd: verificationClone });
  assert.equal(await readFile(join(verificationClone, 'src', 'version.txt'), 'utf8'), 'version=2\n');
  assert.equal(await readFile(join(workspace, 'src', 'version.txt'), 'utf8'), 'version=1\n');

  const decided = await client.request({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'claude_task_decide',
      arguments: {
        task_id: taskId,
        expected_checkpoint: candidate.checkpoint_hash,
        candidate_artifact_hash: candidate.patch_hash,
        decision: 'accept',
        summary: 'Candidate independently applied and verified by Codex.',
      },
    },
  });
  assert.equal(decided.result.isError, false, JSON.stringify(decided));
  assert.equal(decided.result.structuredContent.state, 'accepted');

  client.proc.stdin.end();
  const [code, signal] = await withTimeout(
    new Promise((resolveClose) => client.proc.once('close', (exitCode, exitSignal) => resolveClose([exitCode, exitSignal]))),
    2_000,
    () => 'artifact managed-task server did not exit after stdin closed',
  );
  assert.equal(code, 0, `artifact managed-task server exited via ${signal}; stderr=${client.stderr()}`);
});
