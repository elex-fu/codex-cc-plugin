import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createReportWriter } from '../../mcp/stage-report.mjs';
import { computeReceiptHash } from '../../mcp/schema/probe-receipt.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
let scratch;
let reportPath;

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'codex-cc-report-cli-'));
  const writer = createReportWriter({
    stageId: 'S0',
    outDir: join(scratch, 'S0'),
    env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
    runner: { id: 'report-cli-test', version: '1', entrypoint_hash: HASH_A },
    bindings: { source_tree_hash: HASH_A, lockfile_hash: HASH_B },
    now: '2026-07-18T00:00:00.000Z',
  });
  const evidence = {
    'V-S0-01': { result_hash: HASH_A },
    'V-S0-02': { error_code: 'RUNTIME_PROTOCOL_ERROR' },
    'V-S0-03': { residual_processes: 0 },
    'V-S0-04': { leak_count: 0 },
    'V-S0-05': { protocol_violation_detected: true },
    'V-S0-06': { error_registry_hash: HASH_B },
  };
  function makeReceipt(id, item) {
    const body = {
      probe_id: `S0-${id.toLowerCase().replace(/_/g, '-')}`,
      runner_hash: HASH_A,
      fixture_hash: HASH_B,
      start_time: '2026-07-18T00:00:00.000Z',
      end_time: '2026-07-18T00:00:01.000Z',
      outcome: 'passed',
      sanitized_log: [],
      evidence: item,
    };
    return { ...body, receipt_hash: computeReceiptHash(body) };
  }
  for (const [id, item] of Object.entries(evidence)) {
    writer.addCheck({ id, status: 'passed', receipt: makeReceipt(id, item) });
  }
  reportPath = (await writer.finalize()).file_path;
});

after(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
}

test('verify-report CLI distinguishes qualified, stale and invalid reports', async () => {
  const current = run('scripts/verify-report.mjs', [reportPath, '--now', '2026-07-18T00:05:00.000Z']);
  assert.equal(current.status, 0, current.stderr);
  assert.equal(JSON.parse(current.stdout).computed_status, 'qualified');

  const stale = run('scripts/verify-report.mjs', [reportPath, '--now', '2026-07-30T00:00:00.000Z']);
  assert.equal(stale.status, 1, stale.stderr);
  assert.equal(JSON.parse(stale.stdout).computed_status, 'stale');

  const tamperedPath = join(scratch, 'tampered.json');
  const tampered = JSON.parse(await (await import('node:fs/promises')).readFile(reportPath, 'utf8'));
  tampered.checks[0].evidence.result_hash = `sha256:${'c'.repeat(64)}`;
  await writeFile(tamperedPath, JSON.stringify(tampered), 'utf8');
  const invalid = run('scripts/verify-report.mjs', [tamperedPath, '--now', '2026-07-18T00:05:00.000Z']);
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).valid, false);
});

test('verify-through CLI reads the stage tree and verifies dependencies through the target', () => {
  const result = run('scripts/verify-through.mjs', ['S0', '--reports-root', scratch, '--now', '2026-07-18T00:05:00.000Z']);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.computed_status, 'qualified');
  assert.deepEqual(body.verified_stages, ['S0']);
});
