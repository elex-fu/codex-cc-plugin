/**
 * Round 2 design-audit tests.
 *
 * This suite follows the evidence from round 1 into source sealing, runtime
 * protocol, MCP dispatch, result quality, and distributable artifact integrity.
 * It is intentionally excluded from the default regression command until the
 * required contracts are implemented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { buildCapsule } from '../mcp/capsule.mjs';
import { resolveSource } from '../mcp/sources.mjs';
import { parseClaudeEnvelope } from '../mcp/setup-probe.mjs';
import { runOneShotConsult } from '../mcp/runtime-adapter.mjs';
import { validateConsultResult, computeResultHash } from '../mcp/result-parser.mjs';
import { buildManifest, validateManifest, verifyManifest } from '../mcp/plugin-manifest.mjs';
import { deriveCurrentBindings } from '../mcp/capability-bindings.mjs';
import { createQualifiedBundle } from '../test/helpers/qualification-bundle.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('..', import.meta.url));

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cc-round2-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function startServer(allowedRoot) {
  const claudeFixture = join(allowedRoot, '.audit-claude.mjs');
  await writeFile(claudeFixture, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Claude Code 2.1.206'); process.exit(0); }
if (args.includes('--help')) { console.log('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare'); process.exit(0); }
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { schema_version: 1, status: 'completed', summary: 'audit', findings: [], uncertainties: [], recommended_actions: [] } }));
`, { mode: 0o755 });
  await chmod(claudeFixture, 0o755);
  const bindings = await deriveCurrentBindings({
    pluginRoot: projectRoot,
    claudeExecutable: claudeFixture,
    allowedRoots: [allowedRoot],
  });
  const reportsRoot = join(allowedRoot, '.audit-reports');
  await createQualifiedBundle({
    reportsRoot,
    bindingsByStage: bindings.by_stage,
    hostId: 'codex_cli',
    now: new Date().toISOString(),
  });
  const proc = execFile(process.execPath, ['mcp/server.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      CLAUDE_EXECUTABLE: claudeFixture,
      ALLOWED_WORKSPACE_ROOTS: allowedRoot,
      CODEX_CC_REPORTS_ROOT: reportsRoot,
      CODEX_CC_HOST_ID: 'codex_cli',
      CODEX_CC_RUNTIME_PROFILE: 'stateless-r1',
    },
  });
  const lines = createInterface({ input: proc.stdout });
  return { proc, lines };
}

async function request(client, message) {
  const nextLine = once(client.lines, 'line');
  client.proc.stdin.write(`${JSON.stringify(message)}\n`);
  const [line] = await nextLine;
  return JSON.parse(line);
}

async function initialize(client) {
  const response = await request(client, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'round2-audit', version: '1.0.0' },
    },
  });
  client.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return response;
}

function closeClient(client) {
  client.lines.close();
  client.proc.kill('SIGTERM');
}

test('R2-F3-01: reversed file line range must be rejected', async () => {
  await withTempDir(async (workspaceRoot) => {
    await writeFile(join(workspaceRoot, 'source.txt'), 'one\ntwo\nthree\n', 'utf8');
    await assert.rejects(
      () => resolveSource(
        { id: 'source', kind: 'file', path: 'source.txt', line_start: 3, line_end: 1 },
        { workspaceRoot },
      ),
      /range|line_start|INVALID_INPUT/i,
    );
  });
});

test('R2-F3-02: duplicate source IDs must be rejected before capsule creation', () => {
  assert.throws(
    () => buildCapsule({
      task: 'review',
      sources: [
        { id: 'same', kind: 'inline', content: 'a' },
        { id: 'same', kind: 'inline', content: 'b' },
      ],
    }),
    /duplicate|source.*id/i,
  );
});

test('R2-F2-01: production envelope parser must reject unversioned direct JSON', () => {
  assert.equal(parseClaudeEnvelope('{"status":"completed"}'), null);
});

test('R2-F2-02: runtime failures must expose one error envelope level', async () => {
  const result = await runOneShotConsult({
    executable: '/fake/claude',
    capsule: buildCapsule({ task: 'review', sources: [] }),
    outputSchema: {},
    spawn: async () => ({
      exitCode: -1,
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      timedOut: true,
      error: null,
    }),
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'TIMEOUT');
  assert.equal(result.error.error, undefined);
});

test('R2-F2-03: runtime must supply an isolated cwd to the child', async () => {
  let captured;
  await runOneShotConsult({
    executable: '/fake/claude',
    capsule: buildCapsule({ task: 'review', sources: [] }),
    outputSchema: {},
    spawn: async (options) => {
      captured = options;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'completed' } }),
        stderr: '',
        stdoutBytes: 100,
        stderrBytes: 0,
        timedOut: false,
        error: null,
      };
    },
  });

  assert.equal(typeof captured.cwd, 'string');
  assert.notEqual(resolve(captured.cwd), resolve(projectRoot));
});

test('R2-F2-04: runtime must propagate AbortSignal to process supervision', async () => {
  const controller = new AbortController();
  let captured;
  await runOneShotConsult({
    executable: '/fake/claude',
    capsule: buildCapsule({ task: 'review', sources: [] }),
    outputSchema: {},
    signal: controller.signal,
    spawn: async (options) => {
      captured = options;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'completed' } }),
        stderr: '',
        stdoutBytes: 100,
        stderrBytes: 0,
        timedOut: false,
        error: null,
      };
    },
  });

  assert.equal(captured.signal, controller.signal);
});

test('R2-F3-03: advertised consult schema must publish bounded inputs and model allowlist', async () => {
  await withTempDir(async (allowedRoot) => {
    const client = await startServer(allowedRoot);
    try {
      await initialize(client);
      const listed = await request(client, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const tool = listed.result.tools.find((item) => item.name === 'claude_consult');
      const properties = tool.inputSchema.properties;
      const missingBounds = [];
      if (!Number.isInteger(properties.task.maxLength)) missingBounds.push('task.maxLength');
      if (!Number.isInteger(properties.sources.maxItems)) missingBounds.push('sources.maxItems');
      if (!Array.isArray(properties.model.enum) || properties.model.enum.length === 0) missingBounds.push('model.enum');
      assert.deepEqual(missingBounds, []);
    } finally {
      closeClient(client);
    }
  });
});

test('R2-F3-04: server must enforce its advertised input schema at runtime', async () => {
  await withTempDir(async (allowedRoot) => {
    const client = await startServer(allowedRoot);
    try {
      await initialize(client);
      const response = await request(client, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'claude_consult',
          arguments: {
            task: 'review',
            workspace_root: allowedRoot,
            profile: 'write-everything',
            unknown_property: true,
          },
        },
      });
      const body = JSON.parse(response.result.content[0].text);
      assert.equal(body.error.code, 'INVALID_INPUT');
    } finally {
      closeClient(client);
    }
  });
});

test('R2-F3-05: workspace authorization must canonicalize before containment check', async () => {
  await withTempDir(async (root) => {
    const allowedRoot = join(root, 'allowed');
    const outsideRoot = join(root, 'outside');
    await mkdir(allowedRoot);
    await mkdir(outsideRoot);
    // Keep the traversal segments in the raw request. path.join/resolve would
    // normalize them before the server sees the value and invalidate the test.
    const lexicalBypass = `${allowedRoot}/../outside`;
    const client = await startServer(allowedRoot);
    try {
      await initialize(client);
      const response = await request(client, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'claude_consult',
          arguments: {
            task: 'review',
            workspace_root: lexicalBypass,
            sources: [{ id: 'inline', kind: 'inline', content: 'safe text' }],
          },
        },
      });
      const body = JSON.parse(response.result.content[0].text);
      assert.equal(body.error.code, 'WORKSPACE_NOT_ALLOWED');
    } finally {
      closeClient(client);
    }
  });
});

test('R2-F2-05: every supported finding must carry bounded source evidence', () => {
  const raw = {
    schema_version: 1,
    status: 'completed',
    summary: 'unsupported finding fixture',
    findings: [{ severity: 'high', title: 'Unproven issue' }],
    uncertainties: [],
    recommended_actions: [],
  };
  const validation = validateConsultResult({ ...raw, result_hash: computeResultHash(raw) }, [{ id: 'source', kind: 'file', line_start: 1, line_end: 10 }]);

  assert.equal(validation.valid, false);
  assert.match(validation.errors.join('\n'), /evidence|unsupported/i);
});

test('R2-F4-01: artifact hash must bind plugin descriptor fields', () => {
  const files = [{ path: 'mcp/server.mjs', content: 'same-content' }];
  const first = buildManifest({ name: 'claude-delegator', version: '0.1.0', description: 'first' }, files);
  const second = buildManifest({ name: 'claude-delegator', version: '0.1.0', description: 'second' }, files);
  assert.notEqual(first.plugin_descriptor_hash, second.plugin_descriptor_hash);
  assert.notEqual(first.artifact_hash, second.artifact_hash);
});

test('R2-F4-02: manifest verification must reject an incomplete supplied file set', () => {
  const files = [
    { path: 'a.mjs', content: 'a' },
    { path: 'b.mjs', content: 'b' },
  ];
  const manifest = buildManifest({ name: 'plugin', version: '1.0.0' }, files);
  const result = verifyManifest(manifest, [files[0]]);
  assert.equal(result.valid, false);
  assert.match(result.errors.join('\n'), /missing|incomplete|b\.mjs/i);
});

test('R2-F4-03: manifest must reject duplicate and traversing paths', () => {
  const hash = `sha256:${'0'.repeat(64)}`;
  const base = {
    schema_version: 3,
    hash_algorithm: 'codex-cc-domain-sha256-v2',
    name: 'plugin',
    version: '1.0.0',
    plugin_descriptor_hash: hash,
    artifact_hash: hash,
  };
  const duplicate = validateManifest({
    ...base,
    files: [
      { path: 'a.mjs', sha256: hash, size: 1, mode: 0o644 },
      { path: 'a.mjs', sha256: hash, size: 1, mode: 0o644 },
    ],
  });
  const traversal = validateManifest({
    ...base,
    files: [{ path: '../outside.mjs', sha256: hash, size: 1, mode: 0o644 }],
  });
  assert.equal(duplicate.valid, false, 'duplicate paths were accepted');
  assert.equal(traversal.valid, false, 'path traversal was accepted');
});

test('R2-F4-04: two package builds from unchanged inputs must be byte-identical', async () => {
  await withTempDir(async (outputRoot) => {
    const firstRun = await execFileAsync(process.execPath, [
      'scripts/package-plugin.mjs', '--pack', '--out-dir', outputRoot,
    ], { cwd: projectRoot, encoding: 'utf8' });
    const firstSummary = JSON.parse(firstRun.stdout);
    const first = await readFile(firstSummary.tarball);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_100));
    const secondRun = await execFileAsync(process.execPath, [
      'scripts/package-plugin.mjs', '--pack', '--out-dir', outputRoot,
    ], { cwd: projectRoot, encoding: 'utf8' });
    const secondSummary = JSON.parse(secondRun.stdout);
    const second = await readFile(secondSummary.tarball);
    assert.equal(sha256(first), sha256(second));
  });
});

test('R2-F4-05: stage reports must not duplicate or pass unexecuted checks', async () => {
  const reportPaths = [
    'reports/stages/S2/S2-report.json',
    'reports/stages/S3/S3-report.json',
  ];
  const problems = [];
  for (const reportPath of reportPaths) {
    let report;
    try {
      report = JSON.parse(await readFile(join(projectRoot, reportPath), 'utf8'));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') continue;
      throw error;
    }
    const ids = report.checks.map((check) => check.id);
    for (const id of new Set(ids)) {
      if (ids.filter((candidate) => candidate === id).length > 1) {
        problems.push(`${report.stage_id}:duplicate:${id}`);
      }
    }
    for (const check of report.checks) {
      const note = check.evidence?.note || '';
      if (check.status === 'passed' && /requires interactive|documented|covered by .*rules/i.test(note)) {
        problems.push(`${report.stage_id}:not-executed-but-passed:${check.id}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('R2-F2-06: fake Claude must be an executable process fixture', async () => {
  const fakePath = join(projectRoot, 'mcp', 'fake-claude.mjs');
  const source = await readFile(fakePath, 'utf8');
  await assert.doesNotReject(() => access(fakePath, fsConstants.X_OK));
  assert.match(source, /^#!.*node/);
});

test('R2-F2-07: MCP surface must expose claude_setup diagnostics', async () => {
  await withTempDir(async (allowedRoot) => {
    const client = await startServer(allowedRoot);
    try {
      await initialize(client);
      const listed = await request(client, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.ok(listed.result.tools.some((tool) => tool.name === 'claude_setup'));
    } finally {
      closeClient(client);
    }
  });
});
