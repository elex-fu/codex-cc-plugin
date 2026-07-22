import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import { createReportWriter, buildEnvironmentFingerprint } from '../../mcp/stage-report.mjs';
import { computeReceiptHash } from '../../mcp/schema/probe-receipt.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tmpRoot = resolve(here, '..', '..', '.tmp', 'stage-report-v21');
const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const RUNNER = Object.freeze({ id: 'stage-report-unit', version: '1', entrypoint_hash: HASH_A });
const FIXTURE_HASH = HASH_B;
const START = '2026-07-18T00:00:00.000Z';
const FINISH = '2026-07-18T00:00:01.000Z';

const EVIDENCE = Object.freeze({
  'V-S0-01': { result_hash: HASH_A },
  'V-S0-02': { error_code: 'RUNTIME_PROTOCOL_ERROR' },
  'V-S0-03': { residual_processes: 0 },
  'V-S0-04': { leak_count: 0 },
  'V-S0-05': { protocol_violation_detected: true },
  'V-S0-06': { error_registry_hash: HASH_B },
});

function makeReceipt(id, evidence, overrides = {}) {
  const body = {
    probe_id: `S0-${id.toLowerCase().replace(/_/g, '-')}`,
    runner_hash: RUNNER.entrypoint_hash,
    fixture_hash: FIXTURE_HASH,
    start_time: START,
    end_time: FINISH,
    outcome: 'passed',
    sanitized_log: [],
    evidence,
    ...overrides,
  };
  return { ...body, receipt_hash: computeReceiptHash(body) };
}

function tmpDir(name) {
  const dir = resolve(tmpRoot, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writerFor(name, now = '2026-07-18T00:00:02.000Z') {
  return createReportWriter({
    stageId: 'S0',
    outDir: tmpDir(name),
    env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
    runner: RUNNER,
    bindings: { source_tree_hash: HASH_A, lockfile_hash: HASH_B },
    now,
  });
}

function addPassed(writer, id) {
  writer.addCheck({
    id,
    status: 'passed',
    receipt: makeReceipt(id, EVIDENCE[id]),
    startedAt: START,
    finishedAt: FINISH,
  });
}

function addAllRequired(writer) {
  for (const id of Object.keys(EVIDENCE)) addPassed(writer, id);
}

test('writer loads the fixed S0 manifest and computes qualified internally', async () => {
  const writer = writerFor('basic');
  addAllRequired(writer);
  const result = await writer.finalize();
  const report = result.report;

  assert.equal(report.stage_id, 'S0');
  assert.equal(report.status_at_creation, 'qualified');
  assert.equal(report.evaluator_version, 2);
  assert.equal(report.hash_algorithm, 'codex-cc-domain-sha256-v2');
  assert.equal(report.status, 'qualified');
  assert.equal(report.checks.length, 6);
  assert.match(report.qualification_manifest_hash, /^sha256:[a-f0-9]{64}$/);
  assert.match(report.report_content_hash, /^sha256:[a-f0-9]{64}$/);
  assert.match(report.report_hash, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(report.report_content_hash, report.report_hash);

  const written = JSON.parse(readFileSync(result.file_path, 'utf8'));
  assert.equal(written.report_hash, report.report_hash);
  assert.equal(written.checks[0].runner.id, RUNNER.id);
  assert.match(written.checks[0].evidence_hash, /^sha256:[a-f0-9]{64}$/);
});

test('content hash is stable while identity hash binds report timing', async () => {
  const firstWriter = writerFor('hash-a', '2026-07-18T00:00:02.000Z');
  const secondWriter = writerFor('hash-b', '2026-07-18T00:10:02.000Z');
  addAllRequired(firstWriter);
  addAllRequired(secondWriter);
  const first = (await firstWriter.finalize()).report;
  const second = (await secondWriter.finalize()).report;
  assert.equal(first.report_content_hash, second.report_content_hash);
  assert.notEqual(first.report_hash, second.report_hash);
});

test('caller-selected status, extra and requiredChecks are rejected', async () => {
  assert.throws(
    () => createReportWriter({ stageId: 'S0', outDir: tmpDir('extra'), extra: { status: 'qualified', checks: [] } }),
    /unsupported.*extra|caller/i,
  );
  assert.throws(
    () => createReportWriter({ stageId: 'S0', outDir: tmpDir('required'), requiredChecks: [] }),
    /unsupported.*requiredChecks|caller/i,
  );

  const writer = writerFor('caller-status');
  addPassed(writer, 'V-S0-01');
  await assert.rejects(() => writer.finalize({ status: 'qualified' }), /status|arguments|caller/i);
});

test('arbitrary checks are rejected and missing required checks remain provisional', async () => {
  const writer = writerFor('missing');
  assert.throws(
    () => writer.addCheck({ id: 'ARBITRARY', status: 'passed', receipt: makeReceipt('arbitrary', { result_hash: HASH_A }) }),
    /unknown check/i,
  );
  addPassed(writer, 'V-S0-01');
  const { report } = await writer.finalize();
  assert.equal(report.status_at_creation, 'provisional');
  assert.match(report.status_reasons.join('\n'), /missing required check/i);
});

test('check records enforce timestamps, duplicate IDs, reason and evidence budgets', () => {
  const writer = writerFor('invalid-check');
  assert.throws(
    () => writer.addCheck({
      id: 'V-S0-01',
      status: 'passed',
      receipt: makeReceipt('V-S0-01', EVIDENCE['V-S0-01']),
      startedAt: FINISH,
      finishedAt: START,
    }),
    /timestamp|finished/i,
  );
  assert.throws(
    () => writer.addCheck({ id: 'V-S0-02', status: 'failed' }),
    /reason/i,
  );
  assert.throws(
    () => writer.addCheck({ id: 'V-S0-02', status: 'passed', receipt: makeReceipt('V-S0-02', { error_code: 'x'.repeat(20_000) }) }),
    /budget|large/i,
  );
  addPassed(writer, 'V-S0-01');
  assert.throws(() => addPassed(writer, 'V-S0-01'), /duplicate/i);
});

test('secret-bearing evidence is rejected before any final or temp report is written', () => {
  const outDir = tmpDir('privacy');
  const writer = createReportWriter({
    stageId: 'S0',
    outDir,
    env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
    runner: RUNNER,
    bindings: { source_tree_hash: HASH_A, lockfile_hash: HASH_B },
    now: '2026-07-18T00:00:02.000Z',
  });
  assert.throws(
    () => writer.addCheck({
      id: 'V-S0-04',
      status: 'passed',
      receipt: makeReceipt('V-S0-04', { leak_count: 0, authorization: 'Bearer sk-canary-stage-report-secret' }),
      startedAt: START,
      finishedAt: FINISH,
    }),
    /secret|canary|sensitive/i,
  );
  assert.deepEqual(readdirSync(outDir), []);
});

test('atomic write failure removes the temporary report instead of leaving partial evidence', async () => {
  const outDir = tmpDir('atomic-failure');
  const writer = createReportWriter({
    stageId: 'S0',
    outDir,
    env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
    runner: RUNNER,
    bindings: { source_tree_hash: HASH_A, lockfile_hash: HASH_B },
    now: '2026-07-18T00:00:02.000Z',
  });
  addAllRequired(writer);
  // Force rename(target) to fail without injecting a caller-controlled fs
  // implementation into production code.
  mkdirSync(resolve(outDir, 'S0-report.json'));
  await assert.rejects(() => writer.finalize(), /directory|exist|empty|rename/i);
  assert.deepEqual(
    readdirSync(outDir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

test('finalized return value is immutable and matches the file', async () => {
  const writer = writerFor('immutable');
  addAllRequired(writer);
  const result = await writer.finalize();
  assert.equal(Object.isFrozen(result.report), true);
  assert.throws(() => { result.report.status = 'failed'; }, /read only|extensible|assign/i);
  const written = JSON.parse(readFileSync(result.file_path, 'utf8'));
  assert.equal(written.status, 'qualified');
});

test('buildEnvironmentFingerprint binds Host and runtime profile', () => {
  const fp = buildEnvironmentFingerprint({
    claudeVersion: '2.1.161',
    hostId: 'codex_cli',
    runtimeProfile: 'stateless-r1',
  });
  assert.equal(fp.os, process.platform);
  assert.equal(fp.arch, process.arch);
  assert.equal(fp.host_id, 'codex_cli');
  assert.equal(fp.runtime_profile, 'stateless-r1');
  assert.match(fp.fingerprint, /^sha256:[a-f0-9]{64}$/);
});
