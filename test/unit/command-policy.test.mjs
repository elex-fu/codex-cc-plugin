import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  loadCommandPolicy,
  resolveTaskCommands,
  resolveExecutable,
  resolveExecutableIdentity,
  executableQualificationId,
  buildCommandEnvironment,
  resolveCommandCwd,
  COMMAND_POLICY_RELATIVE_PATH,
  COMMAND_FIXED_PATH,
} from '../../mcp/command-policy.mjs';

function makePolicyRoot(commands) {
  const dir = mkdtempSync(join(tmpdir(), 'cmd-policy-'));
  mkdirSync(join(dir, '.codex'), { recursive: true });
  writeFileSync(join(dir, COMMAND_POLICY_RELATIVE_PATH), JSON.stringify({ schema_version: 1, commands }));
  return dir;
}

test('loads a valid policy, hashes the file and resolves registered commands', () => {
  const root = makePolicyRoot({
    'auth-unit': { argv: ['node', '--version'], timeout_ms: 5000 },
  });
  const loaded = loadCommandPolicy(root);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.match(loaded.policyHash, /^sha256:[0-9a-f]{64}$/);

  const resolution = resolveTaskCommands(loaded.policy, ['auth-unit']);
  assert.equal('error' in resolution, false);
  if ('error' in resolution) return;
  assert.equal(resolution.resolved.length, 1);
  assert.equal(resolution.resolved[0].command_id, 'auth-unit');
  assert.equal(resolution.resolved[0].definition.network, 'deny'); // default
  assert.equal(resolution.resolved[0].definition.cwd, '.');
  assert.match(resolution.resolved[0].command_definition_hash, /^sha256:[0-9a-f]{64}$/);
});

test('unknown command_id, missing policy and network allow all fail closed', () => {
  const root = makePolicyRoot({ 'auth-unit': { argv: ['node', '--version'] } });
  const loaded = loadCommandPolicy(root);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const unknown = resolveTaskCommands(loaded.policy, ['not-registered']);
  assert.equal('error' in unknown, true);
  if ('error' in unknown) assert.match(unknown.error, /not registered/);

  const missing = loadCommandPolicy(mkdtempSync(join(tmpdir(), 'cmd-policy-missing-')));
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'COMMAND_POLICY_MISSING');

  const networkAllow = makePolicyRoot({ bad: { argv: ['node', '--version'], network: 'allow' } });
  const loadedBad = loadCommandPolicy(networkAllow);
  assert.equal(loadedBad.ok, false); // enum only accepts "deny"
});

test('argv[0] must be a bare name; cwd and writable_paths must not escape', () => {
  const slashArgv = makePolicyRoot({ bad: { argv: ['/bin/sh', '-c', 'x'] } });
  const loaded = loadCommandPolicy(slashArgv);
  assert.equal(loaded.ok, false);
  if (!loaded.ok) assert.match(loaded.message, /bare executable name/);

  const escapeCwd = makePolicyRoot({ bad: { argv: ['node', '--version'], cwd: '../..' } });
  assert.equal(loadCommandPolicy(escapeCwd).ok, false);

  const escapeWrite = makePolicyRoot({ bad: { argv: ['node', '--version'], writable_paths: ['../out'] } });
  assert.equal(loadCommandPolicy(escapeWrite).ok, false);
});

test('executable resolution uses the fixed PATH only', () => {
  const node = resolveExecutable('node');
  assert.notEqual(node, null);
  assert.equal(COMMAND_FIXED_PATH.split(':').some((dir) => node.startsWith(`${dir}/`)), true);
  assert.equal(resolveExecutable('definitely-not-a-real-binary-m3'), null);
});

test('executable identity binds realpath, content hash and size', () => {
  const identity = resolveExecutableIdentity('node');
  assert.ok(identity);
  assert.match(identity.realpath, /^\//);
  assert.match(identity.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(Number.isSafeInteger(identity.size), true);
  assert.match(identity.qualification_id, /^sha256:[0-9a-f]{64}$/);
  assert.equal(
    identity.qualification_id,
    executableQualificationId('node', identity),
    'qualification ID must be reproducible from the observed identity',
  );
  assert.equal(resolveExecutableIdentity('node').qualification_id, identity.qualification_id);
  assert.equal(resolveExecutableIdentity('definitely-not-a-real-binary-m3'), null);
});

test('command environment is an allowlist: no credentials, no proxies, private HOME', () => {
  process.env.AWS_SECRET_ACCESS_KEY = 'should-not-leak';
  process.env.HTTPS_PROXY = 'http://should-not-leak';
  const { env, environment_hash } = buildCommandEnvironment({ homeDir: '/tmp/private-home' });
  const keys = Object.keys(env).sort();
  assert.deepEqual(keys, ['CI', 'HOME', 'LANG', 'LC_ALL', 'NO_COLOR', 'PATH', 'TMPDIR', 'TZ']);
  assert.equal(env.HOME, '/tmp/private-home');
  assert.equal(env.PATH, COMMAND_FIXED_PATH);
  assert.equal('AWS_SECRET_ACCESS_KEY' in env, false);
  assert.equal('HTTPS_PROXY' in env, false);
  assert.match(environment_hash, /^sha256:[0-9a-f]{64}$/);
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.HTTPS_PROXY;
});

test('cwd resolution is contained inside the clone', () => {
  const clone = mkdtempSync(join(tmpdir(), 'cmd-cwd-'));
  assert.equal(resolveCommandCwd(clone, '.'), clone);
  assert.equal(resolveCommandCwd(clone, 'src/auth'), join(clone, 'src/auth'));
  assert.equal(resolveCommandCwd(clone, '..'), null);
  assert.equal(resolveCommandCwd(clone, '/etc'), null);
});
