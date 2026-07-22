/**
 * Round 1 design-audit tests.
 *
 * These tests state the required foundation contracts. They intentionally run
 * outside the default `npm test` suite until the implementation satisfies the
 * contracts. A failure is audit evidence, not an accepted regression baseline.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createReportWriter } from '../mcp/stage-report.mjs';
import { spawnProcess } from '../mcp/process-supervisor.mjs';
import { computeReceiptHash } from '../mcp/schema/probe-receipt.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cc-round1-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const RUNNER = { id: 'round1-audit', version: '1', entrypoint_hash: HASH_A };
const EVIDENCE = {
  'V-S0-01': { result_hash: HASH_A },
  'V-S0-02': { error_code: 'RUNTIME_PROTOCOL_ERROR' },
  'V-S0-03': { residual_processes: 0 },
  'V-S0-04': { leak_count: 0 },
  'V-S0-05': { protocol_violation_detected: true },
  'V-S0-06': { error_registry_hash: HASH_B },
};

function makeReceipt(id, evidence) {
  const body = {
    probe_id: `S0-${id.toLowerCase().replace(/_/g, '-')}`,
    runner_hash: RUNNER.entrypoint_hash,
    fixture_hash: HASH_B,
    start_time: '2026-07-18T00:00:00.000Z',
    end_time: '2026-07-18T00:00:01.000Z',
    outcome: 'passed',
    sanitized_log: [],
    evidence,
  };
  return { ...body, receipt_hash: computeReceiptHash(body) };
}

function addPassed(writer, id, evidence = EVIDENCE[id]) {
  writer.addCheck({
    id,
    status: 'passed',
    receipt: makeReceipt(id, evidence),
    startedAt: '2026-07-18T00:00:00.000Z',
    finishedAt: '2026-07-18T00:00:01.000Z',
  });
}

async function createReport(configure = () => {}, { fillRequired = true } = {}) {
  return withTempDir(async (outDir) => {
    const writer = createReportWriter({
      stageId: 'S0',
      outDir,
      env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
      runner: RUNNER,
      bindings: { source_tree_hash: HASH_A, lockfile_hash: HASH_B },
      now: '2026-07-18T00:00:02.000Z',
    });
    configure(writer);
    if (fillRequired) {
      const existing = new Set(configure.ids ?? []);
      for (const id of Object.keys(EVIDENCE)) if (!existing.has(id)) addPassed(writer, id);
    }
    return (await writer.finalize()).report;
  });
}

test('R1-F0-01: nested report evidence must change report_hash', async () => {
  const configureA = (writer) => addPassed(writer, 'V-S0-01', { result_hash: HASH_A, nested: { binary_hash: HASH_A } });
  configureA.ids = ['V-S0-01'];
  const configureB = (writer) => addPassed(writer, 'V-S0-01', { result_hash: HASH_A, nested: { binary_hash: HASH_B } });
  configureB.ids = ['V-S0-01'];
  const first = await createReport(configureA);
  const second = await createReport(configureB);

  assert.notEqual(
    first.report_hash,
    second.report_hash,
    'report_hash collided after nested qualification/evidence changed',
  );
});

test('R1-F0-02: qualified report must reject duplicate check IDs', async () => {
  await assert.rejects(
    () => createReport((writer) => {
      addPassed(writer, 'V-S0-01');
      addPassed(writer, 'V-S0-01');
    }),
    /duplicate|unique/i,
  );
});

test('R1-F0-03: required skipped checks compute provisional, never qualified', async () => {
  const configure = (writer) => writer.addCheck({ id: 'V-S0-01', status: 'skipped', reason: 'host not available', fixtureHash: HASH_B });
  configure.ids = ['V-S0-01'];
  const report = await createReport(configure);
  assert.equal(report.status, 'provisional');
  assert.match(report.status_reasons.join('\n'), /skipped/i);
});

test('R1-F0-04: empty check set computes provisional, never qualified', async () => {
  const report = await createReport(() => {}, { fillRequired: false });
  assert.equal(report.status, 'provisional');
  assert.match(report.status_reasons.join('\n'), /missing required check/i);
});

test('R1-F0-05: report writer must reject secret-bearing evidence', async () => {
  await assert.rejects(
    () => createReport((writer) => {
      writer.addCheck({ id: 'V-S0-01', status: 'passed',
        receipt: makeReceipt('V-S0-01', { authorization: 'Bearer sk-canary-round1-secret' }),
      });
    }),
    /secret|canary|sensitive/i,
  );
});

test('R1-F1-01: stdout overflow must terminate before timeout', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'setInterval(() => process.stdout.write("x".repeat(4096)), 1)'],
    timeoutMs: 750,
    killGraceMs: 50,
    maxStdoutBytes: 1024,
  });

  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.timedOut, false, 'overflow was ignored until the timeout killed the child');
  assert.notEqual(result.exitCode, 0);
});

test('R1-F1-02: stdout byte budget must be exact for multibyte Unicode', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("😀😀😀")'],
    timeoutMs: 2_000,
    maxStdoutBytes: 5,
  });

  assert.ok(result.stdoutBytes <= 5, `captured ${result.stdoutBytes} bytes with a 5-byte budget`);
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 5);
});

test('R1-F1-03: arbitrary caller environment keys must not reach child', async () => {
  const result = await spawnProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write(process.env.SECRET_TOKEN || "absent")'],
    env: { SECRET_TOKEN: 'must-not-cross-boundary' },
    timeoutMs: 2_000,
  });

  assert.equal(result.stdout, 'absent');
});

test('R1-F0-06: production code must not use root-key JSON replacer canonicalization', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = ['mcp/capsule.mjs', 'mcp/stage-report.mjs'];
  const offenders = [];
  for (const relativePath of files) {
    const source = await readFile(join(root, relativePath), 'utf8');
    if (/JSON\.stringify\(value,\s*Object\.keys\(value\)\.sort\(\)\)/.test(source)) {
      offenders.push(relativePath);
    }
  }
  assert.deepEqual(offenders, [], `unsafe canonicalization remains in: ${offenders.join(', ')}`);
});
