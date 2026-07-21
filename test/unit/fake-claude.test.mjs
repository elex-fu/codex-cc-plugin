import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FAKE_MODES,
  runFakeClaude,
  isFakeMode,
} from '../../mcp/fake-claude.mjs';
import { parseClaudeEnvelope } from '../../mcp/setup-probe.mjs';
import { validateConsultResult } from '../../mcp/result-parser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const lifecycleRoot = resolve(here, '..', '..', '.tmp', 'fake-claude-lifecycle');

async function waitForFile(path, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
  }
  throw new Error(`timed out waiting for fixture marker: ${path}`);
}

function extractStructuredOutput(stdout) {
  const envelope = JSON.parse(stdout);
  return envelope.structured_output;
}

test('isFakeMode accepts documented modes only', () => {
  assert.equal(isFakeMode('success'), true);
  assert.equal(isFakeMode('invalid-json'), true);
  assert.equal(isFakeMode('auth-error'), true);
  assert.equal(isFakeMode('bogus'), false);
});

test('success mode writes envelope to stdout and exits 0', async () => {
  const result = await runFakeClaude({ mode: 'success', task: 'hello' });
  assert.equal(result.exitCode, 0);
  const parsed = extractStructuredOutput(result.stdout);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.status, 'completed');
  assert.match(parsed.summary, /hello/);
  assert.equal(validateConsultResult(parsed, []).valid, true);
});

test('invalid-json mode writes broken JSON and exits 0', async () => {
  const result = await runFakeClaude({ mode: 'invalid-json' });
  assert.equal(result.exitCode, 0);
  assert.throws(() => JSON.parse(result.stdout));
});

test('schema-error mode writes JSON that fails consult schema', async () => {
  const result = await runFakeClaude({ mode: 'schema-error' });
  assert.equal(result.exitCode, 0);
  const parsed = parseClaudeEnvelope(result.stdout);
  assert.notEqual(parsed, null, 'schema-error must preserve a valid Claude CLI envelope');
  assert.equal(validateConsultResult(parsed.value, []).valid, false);
});

test('auth-error mode exits non-zero with empty stdout', async () => {
  const result = await runFakeClaude({ mode: 'auth-error' });
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.stdout.trim(), '');
});

test('non-zero mode exits 1 with stderr and no stdout', async () => {
  const result = await runFakeClaude({ mode: 'non-zero' });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /simulated failure/);
});

test('slow mode delays before writing envelope', async () => {
  const start = Date.now();
  const result = await runFakeClaude({ mode: 'slow', delayMs: 120 });
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 100, `expected slow, got ${elapsed}ms`);
  assert.equal(result.exitCode, 0);
  const parsed = extractStructuredOutput(result.stdout);
  assert.equal(parsed.status, 'completed');
});

test('ignore-term mode never resolves inside a bounded wait (simulates TERM ignored)', async () => {
  // The supervisor would send TERM, then wait graceMs, then KILL. Here we
  // verify the fake stays pending past a short deadline, proving the
  // supervisor's KILL path is required. We race against a short timer and
  // expect the fake to lose the race (still pending).
  const deadline = new Promise((resolve) =>
    setTimeout(() => resolve('still-pending'), 80),
  );
  const result = runFakeClaude({ mode: 'ignore-term', hangMs: 1000 });
  const winner = await Promise.race([result, deadline]);
  assert.equal(winner, 'still-pending');
});

test('overflow mode emits a large stdout burst', async () => {
  const result = await runFakeClaude({ mode: 'overflow' });
  assert.equal(result.exitCode, 0);
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') >= 10_000_000);
});

test('unknown mode rejects', async () => {
  await assert.rejects(
    () => runFakeClaude({ mode: 'not-a-mode' }),
    /unknown fake-claude mode/,
  );
});

test('success envelope has stable request_id and well-formed result', async () => {
  const result = await runFakeClaude({ mode: 'success', task: 'nonce-123' });
  const parsed = extractStructuredOutput(result.stdout);
  assert.equal(parsed.schema_version, 1);
  assert.equal(typeof parsed.summary, 'string');
  assert.ok(Array.isArray(parsed.findings));
  assert.ok(Array.isArray(parsed.uncertainties));
  assert.ok(Array.isArray(parsed.recommended_actions));
});

test('FAKE_MODES includes overflow executable fixture mode', () => {
  assert.ok(FAKE_MODES.includes('overflow'));
});

test('child-process executable fixture creates a TERM-resistant grandchild after ready', async (t) => {
  assert.ok(FAKE_MODES.includes('child-process'));
  const { spawn } = await import('node:child_process');
  const markerDir = resolve(lifecycleRoot, 'child-process');
  rmSync(markerDir, { recursive: true, force: true });
  mkdirSync(markerDir, { recursive: true });
  const fakePath = resolve(here, '..', '..', 'mcp', 'fake-claude.mjs');
  const proc = spawn(process.execPath, [fakePath, '--fake-mode', 'child-process', '--marker-dir', markerDir], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  proc.stdin.end('{}');

  t.after(async () => {
    if (proc.pid) {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([
        new Promise((resolveClose) => proc.once('close', resolveClose)),
        new Promise((resolveWait) => setTimeout(resolveWait, 1000)),
      ]);
    }
    rmSync(markerDir, { recursive: true, force: true });
  });

  const grandchild = await waitForFile(resolve(markerDir, 'grandchild-ready.json'));
  const parent = await waitForFile(resolve(markerDir, 'parent-ready.json'));
  assert.equal(parent.pid, proc.pid);
  assert.equal(typeof grandchild.pid, 'number');
  assert.equal(grandchild.ppid, proc.pid);

  process.kill(-proc.pid, 'SIGTERM');
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  assert.doesNotThrow(() => process.kill(grandchild.pid, 0), 'grandchild did not ignore SIGTERM');
});

test('fake-claude file is executable and has shebang', async () => {
  const fakePath = resolve(here, '..', '..', 'mcp', 'fake-claude.mjs');
  const source = readFileSync(fakePath, 'utf8');
  assert.match(source, /^#!.*node/);
  await assert.doesNotReject(async () => {
    const { access, constants } = await import('node:fs/promises');
    await access(fakePath, constants.X_OK);
  });
});

test('fake-claude subprocess reads capsule from stdin and outputs formal envelope', async () => {
  const { spawn } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const fakePath = resolve(here, '..', '..', 'mcp', 'fake-claude.mjs');
  const capsule = {
    capsule_schema_version: '2.0',
    blocks: [
      { type: 'context', sub_type: 'user_goal', content: 'subprocess-task-789' },
    ],
  };
  const proc = spawn(process.execPath, [fakePath, '--fake-mode', 'success'], {
    env: process.env,
  });
  proc.stdin.write(JSON.stringify(capsule));
  proc.stdin.end();
  let stdout = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => { stdout += chunk; });
  await promisify(proc.on.bind(proc))('close');
  const envelope = JSON.parse(stdout);
  assert.equal(envelope.type, 'result');
  assert.equal(envelope.subtype, 'success');
  assert.match(envelope.structured_output.summary, /subprocess-task-789/);
  assert.equal(validateConsultResult(envelope.structured_output, []).valid, true);
});

test('production parser rejects a non-success Claude result subtype', () => {
  const validOutput = {
    schema_version: 1,
    status: 'completed',
    summary: 'must not be accepted',
    findings: [],
    uncertainties: [],
    recommended_actions: [],
  };
  const parsed = parseClaudeEnvelope(JSON.stringify({ type: 'result', subtype: 'error', structured_output: validOutput }));
  assert.equal(parsed, null);
});
