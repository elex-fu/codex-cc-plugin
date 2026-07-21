import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyMatrix,
  getStatus,
  setStatus,
  canUse,
  requireCapability,
  STATUS,
  HOSTS,
  MATRIX_CAPABILITIES,
} from '../../mcp/host-compat-matrix.mjs';

test('emptyMatrix has every host × capability UNTESTED', () => {
  const m = emptyMatrix();
  assert.equal(m.length, HOSTS.length);
  for (const row of m) {
    for (const cap of MATRIX_CAPABILITIES) {
      assert.equal(row[cap], STATUS.UNTESTED);
    }
  }
});

test('setStatus returns a new matrix and updates only the targeted cell', () => {
  const m0 = emptyMatrix();
  const m1 = setStatus(m0, 'codex_cli', 'discovery', STATUS.QUALIFIED);
  assert.equal(getStatus(m1, 'codex_cli', 'discovery'), STATUS.QUALIFIED);
  // immutability: original unchanged
  assert.equal(getStatus(m0, 'codex_cli', 'discovery'), STATUS.UNTESTED);
  // other hosts unaffected (no inheritance)
  assert.equal(getStatus(m1, 'codex_desktop', 'discovery'), STATUS.UNTESTED);
});

test('V-S3-05: a capability qualified on one host does NOT become available on another', () => {
  let m = emptyMatrix();
  m = setStatus(m, 'codex_cli', 'startup', STATUS.QUALIFIED);

  const cli = canUse(m, 'codex_cli', 'startup');
  assert.equal(cli.available, true);

  const desktop = canUse(m, 'codex_desktop', 'startup');
  assert.equal(desktop.available, false, 'desktop must not inherit cli qualification');

  const claw = canUse(m, 'claw', 'startup');
  assert.equal(claw.available, false, 'claw must not inherit cli qualification');
});

test('canUse only treats QUALIFIED as available (PROVISIONAL is not)', () => {
  let m = emptyMatrix();
  m = setStatus(m, 'codex_cli', 'cancel', STATUS.PROVISIONAL);
  assert.equal(canUse(m, 'codex_cli', 'cancel').available, false);
  m = setStatus(m, 'codex_cli', 'cancel', STATUS.QUALIFIED);
  assert.equal(canUse(m, 'codex_cli', 'cancel').available, true);
});

test('requireCapability throws when not independently qualified (V-S3-05)', () => {
  let m = emptyMatrix();
  m = setStatus(m, 'codex_cli', 'shutdown', STATUS.QUALIFIED);
  // same host, qualified → ok
  requireCapability(m, 'codex_cli', 'shutdown');
  // different host → throws even though cli qualified it
  assert.throws(() => requireCapability(m, 'claw', 'shutdown'), /V-S3-05/);
  // untested capability on a qualified host → throws
  assert.throws(() => requireCapability(m, 'codex_cli', 'cancel'), /V-S3-05/);
});

test('getStatus/setStatus handle unknown host gracefully', () => {
  const m = emptyMatrix();
  assert.equal(getStatus(m, 'nonexistent', 'startup'), STATUS.UNTESTED);
});
