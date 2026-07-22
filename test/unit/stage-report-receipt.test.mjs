/** Stage report writer receipt-based evidence tests (Phase 1.2). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createReportWriter } from '../../mcp/stage-report.mjs';

const RUNNER = Object.freeze({
  id: 'test-runner',
  version: '1',
  entrypoint_hash: 'sha256:' + 'a'.repeat(64),
});

const BINDINGS = Object.freeze({
  source_tree_hash: 'sha256:' + 'b'.repeat(64),
  lockfile_hash: 'sha256:' + 'c'.repeat(64),
});

function makeReceipt(overrides = {}) {
  return {
    probe_id: 'S0-canonical-mutation-001',
    runner_hash: RUNNER.entrypoint_hash,
    fixture_hash: 'sha256:' + 'd'.repeat(64),
    start_time: '2026-07-22T12:00:00.000Z',
    end_time: '2026-07-22T12:00:01.000Z',
    outcome: 'passed',
    sanitized_log: [],
    evidence: { result_hash: 'sha256:' + 'f'.repeat(64) },
    receipt_hash: 'sha256:' + 'e'.repeat(64),
    ...overrides,
  };
}

function tmpReportsRoot() {
  return mkdtempSync(resolve(tmpdir(), 'stage-report-receipt-'));
}

test('writer accepts a check with a valid probe receipt', async () => {
  const outDir = tmpReportsRoot();
  try {
    const writer = createReportWriter({
      stageId: 'S0',
      outDir,
      env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
      runner: RUNNER,
      bindings: BINDINGS,
    });
    writer.addCheck({
      id: 'V-S0-01',
      status: 'passed',
      receipt: makeReceipt({ probe_id: 'S0-canonical-mutation-001' }),
    });
    const { report } = await writer.finalize();
    assert.equal(report.checks.length, 1);
    assert.ok(report.checks[0].receipt);
    assert.equal(report.checks[0].receipt.outcome, 'passed');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('writer rejects bare evidence without a probe receipt', async () => {
  const outDir = tmpReportsRoot();
  try {
    const writer = createReportWriter({
      stageId: 'S0',
      outDir,
      env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
      runner: RUNNER,
      bindings: BINDINGS,
    });
    assert.throws(
      () => writer.addCheck({
        id: 'V-S0-01',
        status: 'passed',
        evidence: { result_hash: 'sha256:' + 'f'.repeat(64) },
        fixtureHash: 'sha256:' + 'd'.repeat(64),
      }),
      /receipt is required|bare evidence is not allowed/i,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('writer rejects a receipt whose runner_hash does not match the report runner', async () => {
  const outDir = tmpReportsRoot();
  try {
    const writer = createReportWriter({
      stageId: 'S0',
      outDir,
      env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
      runner: RUNNER,
      bindings: BINDINGS,
    });
    assert.throws(
      () => writer.addCheck({
        id: 'V-S0-01',
        status: 'passed',
        receipt: makeReceipt({ runner_hash: 'sha256:' + 'z'.repeat(64) }),
      }),
      /runner_hash|receipt runner/i,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('report qualifies when all required checks have valid receipts', async () => {
  const outDir = tmpReportsRoot();
  try {
    const writer = createReportWriter({
      stageId: 'S0',
      outDir,
      env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
      runner: RUNNER,
      bindings: BINDINGS,
    });
    writer.addCheck({ id: 'V-S0-01', status: 'passed', receipt: makeReceipt({ probe_id: 'S0-canonical-mutation-001', evidence: { result_hash: 'sha256:' + 'f'.repeat(64) } }) });
    writer.addCheck({ id: 'V-S0-02', status: 'passed', receipt: makeReceipt({ probe_id: 'S0-error-code-001', evidence: { error_code: 'INVALID_INPUT' } }) });
    writer.addCheck({ id: 'V-S0-03', status: 'passed', receipt: makeReceipt({ probe_id: 'S0-residual-processes-001', evidence: { residual_processes: 0 } }) });
    writer.addCheck({ id: 'V-S0-04', status: 'passed', receipt: makeReceipt({ probe_id: 'S0-leak-count-001', evidence: { leak_count: 0 } }) });
    writer.addCheck({ id: 'V-S0-05', status: 'passed', receipt: makeReceipt({ probe_id: 'S0-protocol-violation-001', evidence: { protocol_violation_detected: true } }) });
    writer.addCheck({ id: 'V-S0-06', status: 'passed', receipt: makeReceipt({ probe_id: 'S0-error-registry-001', evidence: { error_registry_hash: 'sha256:' + 'f'.repeat(64) } }) });
    const { report } = await writer.finalize();
    assert.equal(report.status, 'qualified');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
