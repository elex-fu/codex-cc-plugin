/**
 * S0 real probe runners (Phase 1.3).
 *
 * Each function performs a concrete runtime observation and returns a
 * ProbeReceipt v2. Receipts are the only evidence a stage report may cite.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnProcess } from './process-supervisor.mjs';
import { hashDomain, DOMAIN_CHECK_EVIDENCE } from './schema/canonical.mjs';
import { computeReceiptHash } from './schema/probe-receipt.mjs';
import { createJsonlReader } from './jsonl-transport.mjs';

/** @returns {number} */
function nowMs() {
  return Date.now();
}

/**
 * Build a receipt from a probe body. The receipt_hash is computed over the body
 * so any mutation after this call is detectable. Undefined fields are omitted.
 * @param {Record<string, unknown>} body
 * @returns {Record<string, unknown>}
 */
function finalizeReceipt(body) {
  const cleaned = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
  return { ...cleaned, receipt_hash: computeReceiptHash(cleaned) };
}

/**
 * S0 canonical mutation probe: verifies that the canonicalization/hash pipeline
 * binds nested evidence. Two objects that differ only in a nested field must
 * produce different content hashes.
 *
 * @param {{runnerHash:string, fixtureHash?:string}} config
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runS0CanonicalMutationProbe({ runnerHash, fixtureHash = hashDomain('qualification-fixture', { probe: 'S0-canonical-mutation' }) }) {
  const startedAt = nowMs();
  const base = { nested: { a: 1, b: 2 }, values: [true, null, 'utf8'] };
  const mutated = { nested: { a: 1, b: 3 }, values: [true, null, 'utf8'] };
  const baseHash = hashDomain(DOMAIN_CHECK_EVIDENCE, base);
  const mutatedHash = hashDomain(DOMAIN_CHECK_EVIDENCE, mutated);
  if (baseHash === mutatedHash) {
    return finalizeReceipt({
      probe_id: 'S0-canonical-mutation-001',
      runner_hash: runnerHash,
      fixture_hash: fixtureHash,
      start_time: new Date(startedAt).toISOString(),
      end_time: new Date(nowMs()).toISOString(),
      outcome: 'failed',
      sanitized_log: ['nested mutation did not change content hash'],
    });
  }
  return finalizeReceipt({
    probe_id: 'S0-canonical-mutation-001',
    runner_hash: runnerHash,
    fixture_hash: fixtureHash,
    start_time: new Date(startedAt).toISOString(),
    end_time: new Date(nowMs()).toISOString(),
    outcome: 'passed',
    sanitized_log: [],
    evidence: { base_hash: baseHash, mutated_hash: mutatedHash },
  });
}

/**
 * S0 supervisor term-reap probe: spawns a TERM-resistant grandchild and verifies
 * the supervisor escalates SIGTERM → SIGKILL and observes process-group absence.
 *
 * @param {{runnerHash:string, fixtureHash?:string, fakeClaudePath:string}} config
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runS0SupervisorTermReapProbe({ runnerHash, fixtureHash = hashDomain('qualification-fixture', { probe: 'S0-supervisor-term-reap' }), fakeClaudePath }) {
  const startedAt = nowMs();
  const markerDir = mkdtempSync(resolve(tmpdir(), 'codex-cc-s0-term-reap-'));
  try {
    const result = await spawnProcess({
      executable: process.execPath,
      args: [fakeClaudePath, '--fake-mode', 'child-process', '--marker-dir', markerDir],
      input: '{}',
      timeoutMs: 600,
      killGraceMs: 80,
      cleanupDeadlineMs: 1200,
    });
    const signals = result.cleanup.signalSequence.map((entry) => entry.signal);
    const passed = result.terminalCause === 'timeout'
      && result.cleanup.processGroupAbsent === true
      && signals.includes('SIGTERM')
      && signals.includes('SIGKILL');
    return finalizeReceipt({
      probe_id: 'S0-supervisor-term-reap-001',
      runner_hash: runnerHash,
      fixture_hash: fixtureHash,
      start_time: new Date(startedAt).toISOString(),
      end_time: new Date(nowMs()).toISOString(),
      outcome: passed ? 'passed' : 'failed',
      sanitized_log: [`terminal_cause=${result.terminalCause}`, `process_group_absent=${result.cleanup.processGroupAbsent}`, `signals=${signals.join(',')}`],
      evidence: passed ? { signal_sequence: signals } : undefined,
    });
  } finally {
    rmSync(markerDir, { recursive: true, force: true });
  }
}

/**
 * S0 canary scan probe: verifies the secret canary rejects a request that
 * contains a secret-like token.
 *
 * @param {{runnerHash:string, fixtureHash?:string, scan:(text:string)=>{leakCount:number}}} config
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runS0CanaryScanProbe({ runnerHash, fixtureHash = hashDomain('qualification-fixture', { probe: 'S0-canary-scan' }), scan }) {
  const startedAt = nowMs();
  const secretText = 'authorization: Bearer sk-' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.repeat(2) + 'abcdef0123456789';
  const hits = scan(secretText);
  const leakCount = Array.isArray(hits) ? hits.length : (hits.leakCount ?? 0);
  const passed = leakCount > 0;
  return finalizeReceipt({
    probe_id: 'S0-canary-scan-001',
    runner_hash: runnerHash,
    fixture_hash: fixtureHash,
    start_time: new Date(startedAt).toISOString(),
    end_time: new Date(nowMs()).toISOString(),
    outcome: passed ? 'passed' : 'failed',
    sanitized_log: [`leak_count=${leakCount}`],
    evidence: passed ? { leak_detected: true } : undefined,
  });
}

/**
 * S0 transport framing probe: verifies the JSONL reader rejects oversized,
 * malformed UTF-8, invalid JSON and batch frames while accepting a valid frame.
 *
 * @param {{runnerHash:string, fixtureHash?:string}} config
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runS0TransportFramingProbe({ runnerHash, fixtureHash = hashDomain('qualification-fixture', { probe: 'S0-transport-framing' }) }) {
  const startedAt = nowMs();
  const messages = [];
  /** @type {Array<{code:number,message:string,reason:string}>} */
  const errors = [];
  const reader = createJsonlReader({
    maxFrameBytes: 64,
    onMessage: (message) => messages.push(message),
    onProtocolError: (error) => errors.push(error),
  });

  reader.push(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
  reader.push('\n');
  reader.push('{ broken json \n');
  reader.push(JSON.stringify([{ jsonrpc: '2.0', id: 2, result: {} }]));
  reader.push('\n');
  reader.push('x'.repeat(80));
  reader.push('\n');
  reader.push(Buffer.from([0xff, 0xfe, 0xfd]));
  reader.push('\n');
  reader.end();

  const passed = messages.length === 1
    && errors.some((error) => error.reason === 'invalid_json')
    && errors.some((error) => error.reason === 'batch_not_supported')
    && errors.some((error) => error.reason === 'frame_too_large')
    && errors.some((error) => error.reason === 'invalid_utf8');

  return finalizeReceipt({
    probe_id: 'S0-transport-framing-001',
    runner_hash: runnerHash,
    fixture_hash: fixtureHash,
    start_time: new Date(startedAt).toISOString(),
    end_time: new Date(nowMs()).toISOString(),
    outcome: passed ? 'passed' : 'failed',
    sanitized_log: [`messages=${messages.length}`, `errors=${errors.map((error) => error.reason).join(',')}`],
    evidence: passed ? { valid_frames: messages.length, protocol_errors: errors.map((error) => error.reason) } : undefined,
  });
}
