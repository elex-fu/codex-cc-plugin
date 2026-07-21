import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const projectRoot = resolve(import.meta.dirname, '..', '..');
const codexExecutable = process.env.CODEX_EXECUTABLE || '/opt/homebrew/bin/codex';

test('isolated real Codex CLI lifecycle verifies cache isolation, safe update and removal', {
  skip: process.platform !== 'darwin' || !existsSync(codexExecutable),
  timeout: 60_000,
}, () => {
  const outDir = mkdtempSync(resolve(tmpdir(), 'codex-cc-cli-lifecycle-'));
  try {
    const stdout = execFileSync(process.execPath, [
      'scripts/verify-codex-cli-lifecycle.mjs',
      '--codex', codexExecutable,
      '--out-dir', outDir,
    ], { cwd: projectRoot, encoding: 'utf8', timeout: 55_000 });
    const result = JSON.parse(stdout);
    assert.equal(result.verified, true);
    assert.equal(result.personal_home_untouched, true);
    assert.equal(result.surface_version, '0.132.0');
    assert.equal(result.used_json_flags, false);
    assert.equal(result.initial_install_verified, true);
    assert.equal(result.installed_runtime_started, true);
    assert.equal(result.external_workspace_verified, true);
    assert.equal(result.source_isolation_verified, true);
    assert.equal(result.cachebuster_reinstall_verified, true);
    assert.equal(result.failed_update_preserved_cache, true);
    assert.equal(result.remove_verified, true);
    assert.notEqual(result.initial_artifact_hash, result.updated_artifact_hash);
    assert.equal(result.automation_evidence.setup_status, 'completed');
    assert.equal(result.automation_evidence.consult_status, 'completed');
    assert.equal(result.automation_evidence.residual_processes, 0);
    assert.match(result.automation_evidence.evidence_hash, /^sha256:[a-f0-9]{64}$/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
