import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  detectSeatbeltBackend,
  backendIdentityHash,
  buildSeatbeltProfile,
  qualifySandboxBackend,
  loadSandboxQualification,
  persistSandboxQualification,
  SANDBOX_QUALIFICATION_VERSION,
} from '../../mcp/sandbox-backend.mjs';
import { runRegisteredCommand } from '../../mcp/command-runner.mjs';
import { commandDefinitionHash } from '../../mcp/command-policy.mjs';

const detection = detectSeatbeltBackend();
const sandboxed = detection.available ? {} : { skip: `sandbox-exec unavailable: ${detection.probe}` };

test('profile builder is deny-default and confines writes', () => {
  const profile = buildSeatbeltProfile({
    cloneDir: '/tmp/clone-x',
    homeDir: '/tmp/home-x',
    writablePaths: ['.tmp/**', 'out'],
  });
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /\(allow file-write\* \(subpath "\/tmp\/home-x"\)\)/);
  assert.match(profile, /\(allow file-write\* \(subpath "\/tmp\/clone-x\/\.tmp"\)\)/);
  assert.match(profile, /\(allow file-write\* \(subpath "\/tmp\/clone-x\/out"\)\)/);
  // No network allow rules may ever appear.
  assert.doesNotMatch(profile, /allow network/);
  // Whole-clone wildcard narrows to the clone root subpath.
  const whole = buildSeatbeltProfile({ cloneDir: '/tmp/c', homeDir: '/tmp/h', writablePaths: ['**'] });
  assert.match(whole, /\(allow file-write\* \(subpath "\/tmp\/c"\)\)/);
});

test('backend identity hash binds id, platform and arch', () => {
  const a = backendIdentityHash({ backend_id: 'sandbox-exec-seatbelt', platform: 'darwin', arch: 'arm64' });
  const b = backendIdentityHash({ backend_id: 'sandbox-exec-seatbelt', platform: 'darwin', arch: 'x64' });
  const c = backendIdentityHash({ backend_id: 'other', platform: 'darwin', arch: 'arm64' });
  assert.match(a, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

test('qualification gate: missing, stale, mismatched and fresh reports', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'sandbox-gate-'));
  assert.equal(loadSandboxQualification(stateRoot).qualified, false);

  const identity = backendIdentityHash({ backend_id: 'sandbox-exec-seatbelt', platform: process.platform, arch: process.arch });
  const now = Date.now();
  const fresh = {
    schema_version: SANDBOX_QUALIFICATION_VERSION,
    qualified: true,
    backend_identity_hash: identity,
    probe: 'test',
    fixtures: [],
    qualified_at: new Date(now).toISOString(),
  };
  persistSandboxQualification(stateRoot, fresh);
  assert.equal(loadSandboxQualification(stateRoot, () => now).qualified, detection.available);
  // Stale: beyond the max age.
  assert.equal(loadSandboxQualification(stateRoot, () => now + 8 * 24 * 3600 * 1000).qualified, false);
  // Identity mismatch: report from a different host shape.
  persistSandboxQualification(stateRoot, { ...fresh, backend_identity_hash: 'sha256:' + '0'.repeat(64) });
  assert.equal(loadSandboxQualification(stateRoot, () => now).qualified, false);
  // Not qualified.
  persistSandboxQualification(stateRoot, { ...fresh, qualified: false });
  assert.equal(loadSandboxQualification(stateRoot, () => now).qualified, false);
});

test('non-darwin hosts fail closed even when a fresh qualified report is forged', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'sandbox-nondarwin-gate-'));
  const now = Date.now();
  persistSandboxQualification(stateRoot, {
    schema_version: SANDBOX_QUALIFICATION_VERSION,
    qualified: true,
    backend_identity_hash: backendIdentityHash({ backend_id: 'sandbox-exec-seatbelt', platform: 'linux', arch: process.arch }),
    backend_platform: 'linux',
    backend_arch: process.arch,
    probe: 'forged',
    fixtures: [],
    qualified_at: new Date(now).toISOString(),
  });
  const originalPlatform = process.platform;
  try {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
    assert.equal(loadSandboxQualification(stateRoot, () => now).qualified, false);
  } finally {
    Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform });
  }
});

test('hostile fixtures: file, network, socket, DNS and HOME escape all denied', sandboxed, () => {
  const report = qualifySandboxBackend();
  assert.equal(report.qualified, true, JSON.stringify(report.fixtures, null, 2));
  const ids = /** @type {Array<{id:string, pass:boolean}>} */ (report.fixtures).map((f) => f.id);
  for (const expected of ['file-write-outside-home', 'network-connect', 'unix-socket-bind', 'dns-lookup', 'home-escape-write']) {
    assert.ok(ids.includes(expected), `fixture missing: ${expected}`);
  }
});

test('sandboxed command: writable_paths work, outside writes are prevented', sandboxed, async () => {
  const clone = mkdtempSync(join(tmpdir(), 'sandbox-cmd-clone-'));
  const home = mkdtempSync(join(tmpdir(), 'sandbox-cmd-home-'));
  mkdirSync(join(clone, 'src'), { recursive: true });
  mkdirSync(join(clone, '.tmp'), { recursive: true });
  writeFileSync(join(clone, 'src/a.ts'), 'export const a = 1;\n');

  const definition = {
    argv: ['node', '-e', 'require("fs").writeFileSync(".tmp/ok.txt","ok");try{require("fs").writeFileSync("src/a.ts","pwned")}catch(e){console.log("DENIED:"+e.code)}'],
    cwd: '.',
    timeout_ms: 30_000,
    network: 'deny',
    writable_paths: ['.tmp/**'],
    max_stdout_bytes: 65_536,
    max_stderr_bytes: 65_536,
  };
  const profile = buildSeatbeltProfile({ cloneDir: clone, homeDir: home, writablePaths: definition.writable_paths });
  const { evidence, stdout } = await runRegisteredCommand({
    cloneDir: clone,
    homeDir: home,
    commandId: 'sandboxed-test',
    definition,
    commandDefinitionHash: commandDefinitionHash(definition),
    inputCheckpointHash: 'sha256:' + '0'.repeat(64),
    sandboxProfile: profile,
  });
  // The in-scope write landed; the out-of-scope write was DENIED by the
  // OS (preventive), so the detective diff found nothing to fail on.
  assert.equal(readFileSync(join(clone, '.tmp/ok.txt'), 'utf8'), 'ok');
  assert.equal(readFileSync(join(clone, 'src/a.ts'), 'utf8'), 'export const a = 1;\n');
  assert.match(stdout, /DENIED:/);
  assert.equal(evidence.sandbox_backend, 'sandbox-exec-seatbelt');
  assert.equal(evidence.exit_code, 0);
});

test('sandbox qualification persists for the bridge gate', sandboxed, () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'sandbox-persist-'));
  const report = qualifySandboxBackend();
  persistSandboxQualification(stateRoot, report);
  assert.equal(existsSync(join(stateRoot, 'qualification', 'sandbox-backend.json')), true);
  const gate = loadSandboxQualification(stateRoot);
  assert.equal(gate.qualified, report.qualified === true, gate.reason);
});
