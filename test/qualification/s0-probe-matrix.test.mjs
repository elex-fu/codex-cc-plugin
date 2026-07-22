/** S0 real probe matrix tests (Phase 1.3). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { validateProbeReceipt } from '../../mcp/schema/probe-receipt.mjs';
import { scanForSecrets } from '../../mcp/secret-canary.mjs';
import {
  runS0CanonicalMutationProbe,
  runS0SupervisorTermReapProbe,
  runS0CanaryScanProbe,
} from '../../mcp/probe-runner.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
const fakeClaudePath = resolve(projectRoot, 'mcp', 'fake-claude.mjs');
const RUNNER_HASH = 'sha256:' + 'a'.repeat(64);

function assertValidReceipt(receipt) {
  const problems = validateProbeReceipt(receipt);
  assert.deepEqual(problems, [], problems.join('; '));
}

test('S0 canonical mutation probe detects nested hash difference', async () => {
  const receipt = await runS0CanonicalMutationProbe({ runnerHash: RUNNER_HASH });
  assertValidReceipt(receipt);
  assert.equal(receipt.outcome, 'passed');
  assert.notEqual(receipt.evidence.base_hash, receipt.evidence.mutated_hash);
});

test('S0 supervisor term-reap probe observes TERM→KILL→reap', async () => {
  const receipt = await runS0SupervisorTermReapProbe({ runnerHash: RUNNER_HASH, fakeClaudePath });
  assertValidReceipt(receipt);
  assert.equal(receipt.outcome, 'passed');
  assert.deepEqual(receipt.evidence.signal_sequence, ['SIGTERM', 'SIGKILL']);
});

test('S0 canary scan probe detects secret-like token', async () => {
  const receipt = await runS0CanaryScanProbe({ runnerHash: RUNNER_HASH, scan: scanForSecrets });
  assertValidReceipt(receipt);
  assert.equal(receipt.outcome, 'passed');
});

test('S0 canary scan probe fails when scanner does not detect secret', async () => {
  const receipt = await runS0CanaryScanProbe({ runnerHash: RUNNER_HASH, scan: () => ({ leakCount: 0 }) });
  assertValidReceipt(receipt);
  assert.equal(receipt.outcome, 'failed');
});
