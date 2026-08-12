/** S1 real probe matrix tests (Phase 1.4). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import {
  resolveExecutableIdentity,
  probeClaudeAuth,
  probeClaudeSurface,
  runMinimalCanary,
  probeCodexSandbox,
} from '../../mcp/setup-probe.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
const tmpRoot = resolve(projectRoot, '.tmp', 's1-probe-matrix');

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
  const scriptPath = resolve(dir, `${name}.mjs`);
  writeFileSync(scriptPath, js, 'utf8');
  const wrapper = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"`;
  return makeFakeBinary(dir, name, wrapper);
}

function makeClaudeBinary(dir, name, { authenticated = true, canarySuccess = true, helpFlags = [] } = {}) {
  return makeNodeBinary(dir, name, `
    const args = process.argv.slice(2);
    if (args[0] === '--version') { process.stdout.write('Claude Code 2.1.206\\n'); process.exit(0); }
    if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--json') {
      process.stdout.write(JSON.stringify({ logged_in: ${authenticated}, auth_method: 'oauth_token', access_token: 'super-secret' }));
      process.exit(0);
    }
    if (args[0] === '--help') {
      process.stdout.write(${JSON.stringify(helpFlags.join(' '))});
      process.exit(0);
    }
    process.stdin.resume();
    process.stdin.on('end', () => {
      if (${canarySuccess}) {
        const envelope = {
          type: 'result',
          subtype: 'success',
          structured_output: { status: 'completed', nonce: 'nonce-abc' },
        };
        process.stdout.write(JSON.stringify(envelope));
        process.exit(0);
      } else {
        process.stdout.write('invalid');
        process.exit(1);
      }
    });
  `);
}

test('S1 binary identity probe resolves executable realpath, version and file hash', async () => {
  const dir = tmpDir('identity');
  const bin = makeClaudeBinary(dir, 'claude', { helpFlags: ['--version', '--help'] });
  // Keep this matrix test deterministic under the repository's parallel test
  // load.  Actual child-process execution is covered by setup-probe unit and
  // integration tests; identity itself only needs the bounded --version
  // result while it hashes and stats the real executable.
  const identity = await resolveExecutableIdentity(bin, {
    spawn: async () => ({
      exitCode: 0,
      stdout: 'Claude Code 2.1.206\n',
      stderr: '',
      stdoutBytes: 21,
      stderrBytes: 0,
      timedOut: false,
      error: null,
    }),
  });
  assert.equal(identity.status, 'ok');
  assert.match(identity.version, /^\d+\.\d+\.\d+/);
  assert.match(identity.fileHash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(identity.source, 'user-path');
});

test('S1 auth probe redacts tokens and reports authentication', async () => {
  const dir = tmpDir('auth');
  const bin = makeClaudeBinary(dir, 'claude');
  const auth = await probeClaudeAuth(bin);
  assert.equal(auth.status, 'authenticated');
  assert.equal(auth.loggedIn, true);
  assert.equal(auth.authMethod, 'oauth_token');
  const raw = JSON.stringify(auth);
  assert.doesNotMatch(raw, /super-secret/);
});

test('S1 auth probe reports not_authenticated without leaking stderr', async () => {
  const dir = tmpDir('auth-fail');
  const bin = makeNodeBinary(dir, 'claude', `
    const args = process.argv.slice(2);
    if (args[0] === 'auth' && args[1] === 'status' && args[2] === '--json') {
      process.stderr.write('some diagnostic');
      process.exit(1);
    }
    process.exit(0);
  `);
  const auth = await probeClaudeAuth(bin);
  assert.equal(auth.status, 'not_authenticated');
  assert.equal(auth.loggedIn, false);
  assert.doesNotMatch(JSON.stringify(auth), /diagnostic/);
});

test('S1 surface probe detects documented flags', async () => {
  const dir = tmpDir('surface');
  const flags = ['--version', '--help', '--bare', '--setting-sources', '--settings', '--disable-slash-commands', '--no-chrome', '--strict-mcp-config', '--mcp-config', '--system-prompt', '--tools', '--permission-mode', '--output-format', '--json-schema', '--model', '--effort', '--max-budget-usd', '--no-session-persistence', '--session-id', '--resume'];
  const bin = makeClaudeBinary(dir, 'claude', { helpFlags: flags });
  const surface = await probeClaudeSurface(bin);
  assert.equal(surface.status, 'ok');
  assert.ok(surface.presentFlags.includes('--bare'));
  assert.ok(surface.presentFlags.includes('--json-schema'));
  assert.equal(surface.hasBareFlag, true);
});

test('S1 minimal canary returns success with valid JSON envelope', async () => {
  const dir = tmpDir('canary');
  const bin = makeClaudeBinary(dir, 'claude');
  const canary = await runMinimalCanary(bin);
  assert.equal(canary.status, 'success');
  assert.equal(canary.schemaOk, true);
  assert.match(canary.nonceHash, /^sha256:[a-f0-9]{64}$/);
});

test('S1 minimal canary fails on invalid stdout', async () => {
  const dir = tmpDir('canary-fail');
  const bin = makeClaudeBinary(dir, 'claude', { canarySuccess: false, helpFlags: ['--help'] });
  const canary = await runMinimalCanary(bin);
  assert.equal(canary.status, 'failed');
  assert.equal(canary.schemaOk, false);
});

test('S1 minimal canary dry run returns planned argv without invocation', async () => {
  const dir = tmpDir('canary-dry');
  const bin = makeClaudeBinary(dir, 'claude');
  const canary = await runMinimalCanary(bin, { dryRun: true });
  assert.equal(canary.status, 'dry_run');
  assert.ok(canary.plan);
  assert.ok(canary.plan.args.includes('--setting-sources'));
  assert.ok(canary.plan.args.includes('--strict-mcp-config'));
});

test('S1 Codex sandbox probe selects adapter from help surface', async () => {
  const dir = tmpDir('sandbox');
  const bin = makeNodeBinary(dir, 'codex', `
    const args = process.argv.slice(2);
    if (args[0] === '--version') { process.stdout.write('codex-cli 0.132.0\\n'); process.exit(0); }
    if (args[0] === 'sandbox' && args[1] === '--help') {
      process.stdout.write('Usage: codex sandbox macos ... -P, --permission-profile ...');
      process.exit(0);
    }
    process.exit(0);
  `);
  const sandbox = await probeCodexSandbox(bin);
  assert.equal(sandbox.status, 'ok');
  assert.equal(sandbox.adapter, 'sandbox-macos-v1');
  assert.equal(sandbox.hasMacosSubcommand, true);
});

test('S1 Codex sandbox probe fails identity when binary missing', async () => {
  const sandbox = await probeCodexSandbox(resolve(tmpRoot, 'missing-codex'));
  assert.equal(sandbox.status, 'identity_failed');
});

test('S1 setup report aggregates probes without raw tokens', async () => {
  const dir = tmpDir('setup-aggregate');
  const bin = makeClaudeBinary(dir, 'claude');
  const identity = await resolveExecutableIdentity(bin);
  const auth = await probeClaudeAuth(bin);
  const surface = await probeClaudeSurface(bin);
  const canary = await runMinimalCanary(bin);
  const { buildSetupReport } = await import('../../mcp/setup-probe.mjs');
  const report = buildSetupReport({ claudeIdentity: identity, authProbe: auth, surfaceProbe: surface, canaryResult: canary });
  assert.equal(report.stage_id, 'S1');
  const raw = JSON.stringify(report);
  assert.doesNotMatch(raw, /super-secret/);
  assert.doesNotMatch(raw, /nonce-abc/);
});
