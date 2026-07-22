/** Probe Receipt v2 schema tests (Phase 1.1). */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROBE_RECEIPT_SCHEMA,
  validateProbeReceipt,
  canonicalizeProbeReceipt,
  computeReceiptHash,
} from '../../mcp/schema/probe-receipt.mjs';

const VALID_RECEIPT = {
  probe_id: 'S0-canonical-mutation-001',
  runner_hash: 'sha256:' + 'a'.repeat(64),
  fixture_hash: 'sha256:' + 'b'.repeat(64),
  start_time: '2026-07-22T12:00:00.000Z',
  end_time: '2026-07-22T12:00:01.000Z',
  outcome: 'passed',
  sanitized_log: ['line one', 'line two'],
  receipt_hash: 'sha256:' + 'c'.repeat(64),
};

describe('PROBE_RECEIPT_SCHEMA', () => {
  it('is a valid JSON schema object', () => {
    assert.equal(PROBE_RECEIPT_SCHEMA.type, 'object');
    assert.ok(Array.isArray(PROBE_RECEIPT_SCHEMA.required));
    assert.ok(PROBE_RECEIPT_SCHEMA.required.includes('probe_id'));
  });
});

describe('validateProbeReceipt', () => {
  it('accepts a valid receipt', () => {
    const problems = validateProbeReceipt(VALID_RECEIPT);
    assert.deepEqual(problems, []);
  });

  it('rejects non-object input', () => {
    assert.deepEqual(validateProbeReceipt(null), ['receipt must be an object']);
    assert.deepEqual(validateProbeReceipt('string'), ['receipt must be an object']);
  });

  it('rejects missing required fields', () => {
    const { probe_id: _probe_id, ...rest } = VALID_RECEIPT;
    const problems = validateProbeReceipt(rest);
    assert.ok(problems.some((p) => p.includes('probe_id')), problems.join('; '));
  });

  it('rejects invalid probe_id pattern', () => {
    const problems = validateProbeReceipt({ ...VALID_RECEIPT, probe_id: 'bad-id' });
    assert.ok(problems.some((p) => p.includes('probe_id')), problems.join('; '));
  });

  it('rejects invalid hash format', () => {
    const problems = validateProbeReceipt({ ...VALID_RECEIPT, runner_hash: 'md5:' + 'a'.repeat(32) });
    assert.ok(problems.some((p) => p.includes('runner_hash')), problems.join('; '));
  });

  it('rejects unknown outcome values', () => {
    const problems = validateProbeReceipt({ ...VALID_RECEIPT, outcome: 'skipped' });
    assert.ok(problems.some((p) => p.includes('outcome')), problems.join('; '));
  });

  it('rejects oversized sanitized_log', () => {
    const log = Array.from({ length: 101 }, (_, i) => `line ${i}`);
    const problems = validateProbeReceipt({ ...VALID_RECEIPT, sanitized_log: log });
    assert.ok(problems.some((p) => p.includes('sanitized_log')), problems.join('; '));
  });

  it('rejects end_time before start_time', () => {
    const problems = validateProbeReceipt({
      ...VALID_RECEIPT,
      start_time: '2026-07-22T12:00:02.000Z',
      end_time: '2026-07-22T12:00:01.000Z',
    });
    assert.ok(problems.some((p) => p.includes('end_time')), problems.join('; '));
  });
});

describe('canonicalizeProbeReceipt', () => {
  it('produces deterministic canonical JSON', () => {
    const a = canonicalizeProbeReceipt(VALID_RECEIPT);
    const b = canonicalizeProbeReceipt({ ...VALID_RECEIPT, sanitized_log: [...VALID_RECEIPT.sanitized_log] });
    assert.equal(a, b);
    assert.ok(a.includes('"probe_id"'));
  });

  it('orders keys deterministically', () => {
    const reordered = {
      outcome: VALID_RECEIPT.outcome,
      probe_id: VALID_RECEIPT.probe_id,
      runner_hash: VALID_RECEIPT.runner_hash,
      fixture_hash: VALID_RECEIPT.fixture_hash,
      start_time: VALID_RECEIPT.start_time,
      end_time: VALID_RECEIPT.end_time,
      sanitized_log: VALID_RECEIPT.sanitized_log,
      receipt_hash: VALID_RECEIPT.receipt_hash,
    };
    assert.equal(canonicalizeProbeReceipt(reordered), canonicalizeProbeReceipt(VALID_RECEIPT));
  });
});

describe('computeReceiptHash', () => {
  it('returns a sha256 hash prefixed string', () => {
    const hash = computeReceiptHash(VALID_RECEIPT);
    assert.match(hash, /^sha256:[a-f0-9]{64}$/);
  });

  it('changes when any field changes', () => {
    const base = computeReceiptHash(VALID_RECEIPT);
    const mutated = computeReceiptHash({ ...VALID_RECEIPT, outcome: 'failed' });
    assert.notEqual(base, mutated);
  });

  it('is stable across key order', () => {
    const reordered = {
      outcome: VALID_RECEIPT.outcome,
      probe_id: VALID_RECEIPT.probe_id,
      runner_hash: VALID_RECEIPT.runner_hash,
      fixture_hash: VALID_RECEIPT.fixture_hash,
      start_time: VALID_RECEIPT.start_time,
      end_time: VALID_RECEIPT.end_time,
      sanitized_log: VALID_RECEIPT.sanitized_log,
      receipt_hash: VALID_RECEIPT.receipt_hash,
    };
    assert.equal(computeReceiptHash(reordered), computeReceiptHash(VALID_RECEIPT));
  });
});
