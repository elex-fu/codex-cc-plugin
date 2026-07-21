import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, linkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import {
  COMPILED_DEFAULT,
  DEFAULT_DENY_PATTERNS,
  isSensitivePath,
  compileDenyPatterns,
  scanForSecrets,
  buildWorkspaceManifest,
  WORKSPACE_MANIFEST_POLICY_V2,
  assertNoLeak,
} from '../../mcp/secret-canary.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tmpRoot = resolve(here, '..', '..', '.tmp', 'secret-canary');

function tmpDir(name) {
  const dir = resolve(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('isSensitivePath flags .env files, keys, and protected dirs', () => {
  assert.equal(isSensitivePath('.env', COMPILED_DEFAULT), true);
  assert.equal(isSensitivePath('.env.local', COMPILED_DEFAULT), true);
  assert.equal(isSensitivePath('id_rsa', COMPILED_DEFAULT), true);
  assert.equal(isSensitivePath('credentials.json', COMPILED_DEFAULT), true);
  assert.equal(isSensitivePath('.git/objects/abc', COMPILED_DEFAULT), true);
  assert.equal(isSensitivePath('.codex/config.toml', COMPILED_DEFAULT), true);
  assert.equal(isSensitivePath('src/main.mjs', COMPILED_DEFAULT), false);
  assert.equal(isSensitivePath('README.md', COMPILED_DEFAULT), false);
});

test('compileDenyPatterns handles patterns AND regex strings', () => {
  const patterns = ['*.key', '/token_/i', /\.seed$/];
  const compiled = compileDenyPatterns(patterns);
  assert.equal(compiled.length, 3);
  assert.equal(compiled[0].test('foo.key'), true);
  assert.equal(compiled[0].test('foo.txt'), false);
  assert.equal(compiled[1].test('TOKEN_value'), true);
  assert.equal(compiled[2].test('app.seed'), true);
});

test('scanForSecrets detects inline high-entropy canary tokens', () => {
  const content = 'before sk-canary-abcdef0123456789 after';
  const hits = scanForSecrets(content, ['sk-canary-abcdef0123456789']);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].type, 'exact-canary');
});

test('scanForSecrets detects base64 high-entropy canary', () => {
  // high-entropy 32-byte base64 string encoded
  const canary = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
  const content = `found value=${canary} end`;
  const hits = scanForSecrets(content, [canary]);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].type, 'exact-canary');
});

test('scanForSecrets detects high-entropy secrets above threshold', () => {
  // 40-char pseudo-random hex above entropy threshold
  const noise = 'a3f9b2c8d1e7f4a6b9c2d5e8f1a4b7c3d6e9f2a5';
  const content = `const token = "${noise}";`;
  const hits = scanForSecrets(content, []);
  // Should flag high-entropy strings as `entropy`
  assert.ok(hits.some((h) => h.type === 'entropy'));
});

test('buildWorkspaceManifest hashes file contents deterministically', () => {
  const dir = tmpDir('manifest');
  writeFileSync(resolve(dir, 'a.txt'), 'hello a');
  writeFileSync(resolve(dir, 'b.txt'), 'hello b');
  const manifest = buildWorkspaceManifest(dir);
  assert.equal(manifest.entries.length, 2);
  const aEntry = manifest.entries.find((e) => e.path === 'a.txt');
  assert.ok(aEntry);
  assert.match(aEntry.hash, /^sha256:/);
  // re-run is deterministic
  const again = buildWorkspaceManifest(dir);
  assert.equal(manifest.rootHash, again.rootHash);
  assert.equal(manifest.policy.version, WORKSPACE_MANIFEST_POLICY_V2.version);
  assert.equal(manifest.metrics.files, 2);
  assert.equal(manifest.metrics.bytes, 14);
});

test('buildWorkspaceManifest skips sensitive paths', () => {
  const dir = tmpDir('manifest-deny');
  writeFileSync(resolve(dir, 'a.txt'), 'hello a');
  writeFileSync(resolve(dir, '.env'), 'SECRET=1');
  const manifest = buildWorkspaceManifest(dir, { denyPatterns: COMPILED_DEFAULT });
  const paths = manifest.entries.map((e) => e.path);
  assert.ok(paths.includes('a.txt'));
  assert.ok(!paths.includes('.env'));
});

test('workspace manifest rejects symlinks before deny filtering and rejects special files', (t) => {
  const dir = tmpDir('manifest-special');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'target.txt'), 'target');
  symlinkSync('target.txt', resolve(dir, '.env'));
  assert.throws(() => buildWorkspaceManifest(dir), /symbolic link/i);
  rmSync(resolve(dir, '.env'));
  symlinkSync('target.txt', resolve(dir, 'linked.txt'));
  assert.throws(() => buildWorkspaceManifest(dir), /symbolic link/i);
  rmSync(resolve(dir, 'linked.txt'));
  if (process.platform !== 'win32') {
    execFileSync('mkfifo', [resolve(dir, 'pipe')]);
    assert.throws(() => buildWorkspaceManifest(dir), /special|regular|type/i);
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
});

test('workspace manifest rejects hard links', () => {
  const dir = tmpDir('manifest-hardlink');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'a.txt'), 'same inode');
  linkSync(resolve(dir, 'a.txt'), resolve(dir, 'b.txt'));
  assert.throws(() => buildWorkspaceManifest(dir), /hard.link/i);
});

test('workspace manifest fails closed on file, byte and depth budgets', () => {
  const dir = tmpDir('manifest-budgets');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(resolve(dir, 'nested', 'deep'), { recursive: true });
  writeFileSync(resolve(dir, 'a.txt'), 'abc');
  writeFileSync(resolve(dir, 'b.txt'), 'def');
  writeFileSync(resolve(dir, 'nested', 'deep', 'c.txt'), 'ghi');

  assert.throws(
    () => buildWorkspaceManifest(dir, { limits: { max_files: 1 } }),
    /manifest_files/,
  );
  assert.throws(
    () => buildWorkspaceManifest(dir, { limits: { max_total_bytes: 5 } }),
    /manifest_bytes/,
  );
  assert.throws(
    () => buildWorkspaceManifest(dir, { limits: { max_depth: 1 } }),
    /manifest_depth/,
  );
});

test('assertNoLeak throws when text contains a canary token', () => {
  const canary = 'sk-canary-test-token-xyz';
  assert.throws(
    () => assertNoLeak({ text: `leaked ${canary} here`, canaries: [canary] }),
    /secret canary leaked/,
  );
});

test('assertNoLeak passes when text is clean', () => {
  assertNoLeak({ text: 'completely safe output', canaries: ['sk-canary-not-present'] });
});

test('assertNoLeak scans multiple text sources', () => {
  const canary = 'sk-canary-multi';
  assert.throws(
    () =>
      assertNoLeak({
        text: 'safe',
        stderr: `error with ${canary}`,
        canaries: [canary],
      }),
    /secret canary leaked/,
  );
});
