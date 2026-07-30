import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';
import { expectedAdvertisedTools } from '../helpers/r2-tools.mjs';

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
  const { stdout } = await execFileAsync(process.execPath, ['scripts/package-plugin.mjs', '--pack'], {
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
  fixture = join(scratch, 'hermetic-claude.mjs');
  await writeFile(fixture, `#!/usr/bin/env node
import { computeResultHash } from '${projectRoot.replace(/\\/g, '\\\\')}/mcp/result-parser.mjs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Claude Code 2.1.206'); process.exit(0); }
if (args.includes('--help')) { console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare'); process.exit(0); }
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const capsule = JSON.parse(Buffer.concat(chunks).toString('utf8'));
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

function startArtifactClient(t, reportsRoot) {
  const proc = spawn(process.execPath, [join(extractedRoot, 'mcp', 'server.mjs')], {
    cwd: extractedRoot,
    env: {
      ...process.env,
      CLAUDE_EXECUTABLE: fixture,
      ALLOWED_WORKSPACE_ROOTS: workspace,
      CODEX_CC_REPORTS_ROOT: reportsRoot,
      CODEX_CC_HOST_ID: 'codex_cli',
      CODEX_CC_RUNTIME_PROFILE: 'stateless-r1',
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

  async function request(message) {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    const response = await withTimeout(
      iterator.next(),
      5_000,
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
