import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, chmodSync, rmSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import {
  SUPPORTED_CLAUDE_ENVELOPE_VERSIONS,
  resolveExecutableIdentity,
  probeClaudeAuth,
  probeClaudeSurface,
  runMinimalCanary,
  probeCodexSandbox,
  buildSetupReport,
  runClaudeSetup,
  parseClaudeEnvelope,
} from '../../mcp/setup-probe.mjs';
import { loadFixture } from '../../mcp/fixtures.mjs';
import { createReportWriter } from '../../mcp/stage-report.mjs';
import { computeReceiptHash } from '../../mcp/schema/probe-receipt.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
const tmpRoot = resolve(projectRoot, '.tmp', 'setup-probe');

function tmpDir(name) {
  const dir = resolve(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeFakeBinary(dir, name, script) {
  const path = resolve(dir, name);
  writeFileSync(path, script, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

function makeNodeBinary(dir, name, js) {
  // Write JS to a real .mjs file and create a shell wrapper that invokes it
  // with the absolute Node path.  This avoids relying on PATH for shebang
  // resolution, which spawnProcess intentionally does not inherit.
  const scriptPath = resolve(dir, `${name}.mjs`);
  writeFileSync(scriptPath, js, 'utf8');
  const wrapper = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"`;
  return makeFakeBinary(dir, name, wrapper);
}

function makeS0Report(outDir, bindings, now = new Date().toISOString()) {
  const RUNNER = { id: 'setup-test-runner', version: '1', entrypoint_hash: `sha256:${'a'.repeat(64)}` };
  // Report freshness is evaluator-enforced (S0 max_age_ms = 7 days): the
  // default `now` must track the real clock or the S1 dependency check
  // marks the downstream report stale once the fixed date ages out.
  const start = now;
  const end = new Date(Date.parse(now) + 1000).toISOString();
  const evidence = {
    'V-S0-01': { result_hash: `sha256:${'a'.repeat(64)}` },
    'V-S0-02': { error_code: 'RUNTIME_PROTOCOL_ERROR' },
    'V-S0-03': { residual_processes: 0 },
    'V-S0-04': { leak_count: 0 },
    'V-S0-05': { protocol_violation_detected: true },
    'V-S0-06': { error_registry_hash: `sha256:${'b'.repeat(64)}` },
  };
  const writer = createReportWriter({
    stageId: 'S0',
    outDir,
    env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
    runner: RUNNER,
    bindings,
    now,
  });
  for (const [id, ev] of Object.entries(evidence)) {
    const fixtureHash = `sha256:${'f'.repeat(64)}`;
    const body = {
      probe_id: `S0-${id.toLowerCase().replace(/_/g, '-')}`,
      runner_hash: RUNNER.entrypoint_hash,
      fixture_hash: fixtureHash,
      start_time: start,
      end_time: end,
      outcome: 'passed',
      sanitized_log: [],
      evidence: ev,
    };
    writer.addCheck({ id, status: 'passed', receipt: { ...body, receipt_hash: computeReceiptHash(body) }, fixtureHash });
  }
  return writer.finalize().then((r) => r.report);
}

test('parseClaudeEnvelope extracts structured_output from 2.1.206 envelope', () => {
  const fixture = loadFixture('claude-2.1.206-success.json');
  const parsed = parseClaudeEnvelope(JSON.stringify(fixture));
  assert.equal(parsed.status, 'success');
  assert.equal(parsed.value.status, 'completed');
  assert.equal(parsed.value.nonce, 'x7k9m2p4q8r1t6w3');
});

test('parseClaudeEnvelope accepts the observed Claude Code 2.1.216 envelope', () => {
  const fixture = loadFixture('claude-2.1.216-success.json');
  const parsed = parseClaudeEnvelope(JSON.stringify(fixture));
  assert.equal(parsed.status, 'success');
  assert.deepEqual(parsed.value, { status: 'ok', nonce: 'codex-cc-216' });
  assert.deepEqual(SUPPORTED_CLAUDE_ENVELOPE_VERSIONS, ['2.1.206', '2.1.216']);
});

test('parseClaudeEnvelope rejects an explicit unknown CLI envelope version', () => {
  const fixture = loadFixture('claude-2.1.216-success.json');
  const parsed = parseClaudeEnvelope(JSON.stringify({ ...fixture, cli_version: '2.1.999' }));
  assert.equal(parsed.status, 'unsupported_version');
  assert.equal(parsed.value, null);
});

test('parseClaudeEnvelope returns null for unversioned direct JSON', () => {
  const parsed = parseClaudeEnvelope(JSON.stringify({ status: 'completed', nonce: 'abc' }));
  assert.equal(parsed, null);
});

test('parseClaudeEnvelope returns null for invalid JSON', () => {
  const parsed = parseClaudeEnvelope('not json');
  assert.equal(parsed, null);
});

test('resolveExecutableIdentity returns realpath, version and file hash', async () => {
  const dir = tmpDir('identity-ok');
  const bin = makeNodeBinary(dir, 'claude', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') {
      process.stdout.write('Claude Code 2.1.206\\n');
      process.exit(0);
    }
    process.exit(1);
  `);

  const identity = await resolveExecutableIdentity(bin);
  assert.equal(identity.status, 'ok');
  assert.equal(identity.version, '2.1.206');
  assert.equal(identity.source, 'user-path');
  assert.match(identity.fileHash, /^sha256:[a-f0-9]+$/);
  assert.ok(identity.inode);
});

test('probe helpers forward the caller AbortSignal to supervised processes', async () => {
  const dir = tmpDir('signal-forwarding');
  const bin = makeFakeBinary(dir, 'claude', '#!/bin/sh\nexit 0\n');
  const controller = new AbortController();
  const observedSignals = [];
  const fakeSpawn = async (options) => {
    observedSignals.push(options.signal);
    return {
      exitCode: 0,
      stdout: options.args.includes('--version')
        ? 'Claude Code 2.1.206\n'
        : '--tools --json-schema',
      stderr: '',
      stdoutBytes: 24,
      stderrBytes: 0,
      timedOut: false,
      error: null,
    };
  };

  await resolveExecutableIdentity(bin, { spawn: fakeSpawn, signal: controller.signal });
  await probeClaudeSurface(bin, { spawn: fakeSpawn, signal: controller.signal });

  assert.equal(observedSignals.length, 2);
  assert.ok(observedSignals.every((signal) => signal === controller.signal));
});

test('resolveExecutableIdentity returns CLAUDE_NOT_FOUND for missing path', async () => {
  const identity = await resolveExecutableIdentity('/nonexistent/claude-binary-0000');
  assert.equal(identity.status, 'error');
  assert.equal(identity.error.code, 'CLAUDE_NOT_FOUND');
  assert.equal(identity.error.error, undefined);
});

test('probeClaudeAuth parses authenticated JSON and redacts tokens', async () => {
  const dir = tmpDir('auth-ok');
  const bin = makeNodeBinary(dir, 'claude', `
    const args = process.argv.slice(2);
    if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--json') {
      process.stdout.write(JSON.stringify({
        logged_in: true,
        auth_method: 'oauth_token',
        account: 'user@example.com',
        access_token: 'sk-canary-super-secret-12345',
      }));
      process.exit(0);
    }
    process.exit(1);
  `);

  const auth = await probeClaudeAuth(bin);
  assert.equal(auth.status, 'authenticated');
  assert.equal(auth.loggedIn, true);
  assert.equal(auth.authMethod, 'oauth_token');
  assert.equal(auth.redacted.access_token, '<redacted>');
  assert.equal(auth.redacted.account, 'user@example.com');
});

test('probeClaudeAuth reports not_authenticated on exit 1', async () => {
  const dir = tmpDir('auth-fail');
  const bin = makeNodeBinary(dir, 'claude', `
    process.stderr.write('Not logged in');
    process.exit(1);
  `);

  const auth = await probeClaudeAuth(bin);
  assert.equal(auth.status, 'not_authenticated');
  assert.equal(auth.loggedIn, false);
});

test('probeClaudeAuth never returns raw stderr diagnostics', async () => {
  const secret = 'sk-secret-from-auth-stderr-12345';
  const auth = await probeClaudeAuth('/fake/claude', {
    spawn: async () => ({
      exitCode: 1,
      stdout: '',
      stderr: `authentication failed: ${secret}`,
      stdoutBytes: 0,
      stderrBytes: secret.length,
      timedOut: false,
      error: null,
    }),
  });

  assert.equal('stderrHint' in auth, false);
  assert.doesNotMatch(JSON.stringify(auth), new RegExp(secret));
});

test('probeClaudeSurface detects documented flags from --help', async () => {
  const dir = tmpDir('surface-ok');
  const helpText = [
    '--version --help --bare --setting-sources --settings',
    '--disable-slash-commands --no-chrome --strict-mcp-config --mcp-config',
    '--system-prompt --tools --permission-mode --output-format --json-schema',
    '--model --effort --max-budget-usd --no-session-persistence --session-id --resume',
  ].join(' ');
  const bin = makeNodeBinary(dir, 'claude', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') {
      process.stdout.write('Claude Code 2.1.206\\n');
      process.exit(0);
    }
    if (args[0] === '--help') {
      process.stdout.write(${JSON.stringify(helpText)});
      process.exit(0);
    }
    process.exit(1);
  `);

  const surface = await probeClaudeSurface(bin);
  assert.equal(surface.status, 'ok');
  assert.equal(surface.hasBareFlag, true);
  assert.equal(surface.hasSafeModeFlag, false);
  assert.ok(surface.presentFlags.includes('--json-schema'));
  assert.ok(surface.presentFlags.includes('--tools'));
  assert.equal(surface.missingFlags.length, 0);
});

test('runMinimalCanary dryRun returns planned argv without invocation', async () => {
  const dir = tmpDir('canary-dry');
  const bin = makeNodeBinary(dir, 'claude', `process.exit(1);`);

  const result = await runMinimalCanary(bin, { dryRun: true });
  assert.equal(result.status, 'dry_run');
  assert.ok(result.plan.args.includes('--setting-sources'));
  assert.ok(result.plan.args.includes('user'));
  assert.ok(result.plan.args.includes('--tools'));
  assert.equal(result.plan.args[result.plan.args.indexOf('--tools') + 1], '');
});

test('runMinimalCanary succeeds with fake compliant binary', async () => {
  const dir = tmpDir('canary-success');
  const bin = makeNodeBinary(dir, 'claude', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') { process.stdout.write('Claude Code 2.1.206\\n'); process.exit(0); }
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      const envelope = {
        type: 'result',
        subtype: 'success',
        structured_output: { status: 'completed', nonce: 'fake-nonce-12345' },
      };
      process.stdout.write(JSON.stringify(envelope));
      process.exit(0);
    });
  `);

  const result = await runMinimalCanary(bin);
  assert.equal(result.status, 'success');
  assert.equal(result.schemaOk, true);
  assert.match(result.nonceHash, /^sha256:[a-f0-9]+$/);
});

test('runMinimalCanary fails when stdout is invalid JSON', async () => {
  const dir = tmpDir('canary-invalid');
  const bin = makeNodeBinary(dir, 'claude', `
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.stdout.write('not json');
      process.exit(0);
    });
  `);

  const result = await runMinimalCanary(bin);
  assert.equal(result.status, 'failed');
  assert.equal(result.schemaOk, false);
});

test('runMinimalCanary never returns raw stderr diagnostics', async () => {
  const secret = 'canary-stderr-secret-67890';
  const result = await runMinimalCanary('/fake/claude', {
    spawn: async () => ({
      exitCode: 1,
      stdout: '',
      stderr: `canary failed: ${secret}`,
      stdoutBytes: 0,
      stderrBytes: secret.length,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      error: null,
    }),
  });

  assert.equal('stderrHint' in result, false);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
});

test('probeCodexSandbox selects v1 adapter when macos subcommand present', async () => {
  const dir = tmpDir('sandbox-v1');
  const bin = makeNodeBinary(dir, 'codex', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') { process.stdout.write('codex-cli 0.132.0\\n'); process.exit(0); }
    if (args[0] === 'sandbox' && args[1] === '--help') {
      process.stdout.write('Usage: codex sandbox macos --permissions-profile <name>');
      process.exit(0);
    }
    process.exit(1);
  `);

  const probe = await probeCodexSandbox(bin);
  assert.equal(probe.status, 'ok');
  assert.equal(probe.adapter, 'sandbox-macos-v1');
  assert.equal(probe.qualification, 'not_run');
});

test('probeCodexSandbox selects v2 adapter when -P flag present', async () => {
  const dir = tmpDir('sandbox-v2');
  const bin = makeNodeBinary(dir, 'codex', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') { process.stdout.write('codex-cli 0.144.2\\n'); process.exit(0); }
    if (args[0] === 'sandbox' && args[1] === '--help') {
      process.stdout.write('Usage: codex sandbox -P,--permission-profile <name>');
      process.exit(0);
    }
    process.exit(1);
  `);

  const probe = await probeCodexSandbox(bin);
  assert.equal(probe.status, 'ok');
  assert.equal(probe.adapter, 'sandbox-profile-v2');
});

test('Codex sandbox surface evidence never grants executor capability before qualification', async () => {
  const dir = tmpDir('sandbox-surface-only');
  const bin = makeNodeBinary(dir, 'codex', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') { process.stdout.write('codex-cli 0.146.0\\n'); process.exit(0); }
    if (args[0] === 'sandbox' && args[1] === '--help') {
      process.stdout.write('Usage: codex sandbox -P,--permission-profile <name>');
      process.exit(0);
    }
    process.exit(1);
  `);

  const sandboxProbe = await probeCodexSandbox(bin);
  const report = buildSetupReport({
    claudeIdentity: { status: 'ok', version: '2.1.216', fileHash: 'sha256:abc' },
    authProbe: { status: 'authenticated', loggedIn: true, authMethod: 'oauth_token' },
    surfaceProbe: { status: 'ok', presentFlags: ['--tools', '--json-schema'], hasBareFlag: true },
    canaryResult: { status: 'success', schemaOk: true },
    sandboxProbe,
  });
  assert.equal(sandboxProbe.status, 'ok');
  assert.equal(sandboxProbe.qualification, 'not_run');
  assert.equal(report.sandbox.qualification, 'not_run');
  assert.equal(report.capabilities.sandboxExecutor, false);
});

test('buildSetupReport marks blocked when canary fails', () => {
  const report = buildSetupReport({
    claudeIdentity: { status: 'ok', version: '2.1.206', fileHash: 'sha256:abc' },
    authProbe: { status: 'authenticated', loggedIn: true, authMethod: 'oauth_token' },
    surfaceProbe: { status: 'ok', presentFlags: ['--tools', '--json-schema'], hasBareFlag: true },
    canaryResult: { status: 'failed', exitCode: 1, schemaOk: false },
  });

  assert.equal(report.status, 'blocked');
  assert.equal(report.capabilities.oneShotJson, false);
  assert.equal(report.capabilities.oauthUserConfig, true);
  assert.equal(report.next_steps.length > 0, true);
});

test('buildSetupReport marks provisional when auth ok but no canary success', () => {
  const report = buildSetupReport({
    claudeIdentity: { status: 'ok', version: '2.1.206', fileHash: 'sha256:abc' },
    authProbe: { status: 'authenticated', loggedIn: true, authMethod: 'oauth_token' },
    surfaceProbe: { status: 'ok', presentFlags: ['--tools', '--json-schema'], hasBareFlag: true },
    canaryResult: { status: 'skipped', reason: 'dry run' },
  });

  assert.equal(report.status, 'provisional');
});

test('runClaudeSetup writes qualified S1 report and never includes raw tokens', async () => {
  const dir = tmpDir('setup-full');
  const s0Dir = tmpDir('setup-full-s0');
  const binDir = tmpDir('setup-full-bin');
  const s0Report = await makeS0Report(s0Dir, {
    source_tree_hash: `sha256:${'a'.repeat(64)}`,
    lockfile_hash: `sha256:${'b'.repeat(64)}`,
  });
  const claudeBin = makeNodeBinary(binDir, 'claude', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') { process.stdout.write('Claude Code 2.1.206\\n'); process.exit(0); }
    if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--json') {
      process.stdout.write(JSON.stringify({ logged_in: true, auth_method: 'oauth_token', access_token: 'super-secret' }));
      process.exit(0);
    }
    if (args[0] === '--help') {
      process.stdout.write('--version --help --bare --setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume');
      process.exit(0);
    }
    process.stdin.resume();
    process.stdin.on('end', () => {
      const envelope = {
        type: 'result',
        subtype: 'success',
        structured_output: { status: 'completed', nonce: 'nonce-abc' },
      };
      process.stdout.write(JSON.stringify(envelope));
      process.exit(0);
    });
  `);

  const report = await runClaudeSetup({
    claudeExecutable: claudeBin,
    pluginRoot: projectRoot,
    outDir: dir,
    dependencyReports: [s0Report],
    dryRunCanary: false,
  });

  assert.equal(report.stage_id, 'S1');
  assert.equal(report.status, 'qualified');
  const raw = JSON.stringify(report);
  assert.doesNotMatch(raw, /super-secret/);
  assert.doesNotMatch(raw, /nonce-abc/);
  assert.ok(report.report_hash);
  assert.equal(report.setupReport.capabilities.oneShotJson, true);
});

test('runClaudeSetup rejects a pre-aborted request before writing a report', async () => {
  const dir = tmpDir('setup-pre-aborted');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const controller = new AbortController();
  controller.abort(new Error('cancel setup'));

  await assert.rejects(
    runClaudeSetup({
      claudeExecutable: process.execPath,
      outDir: dir,
      signal: controller.signal,
    }),
    /cancel setup/,
  );
  assert.deepEqual(readdirSync(dir), []);
});
