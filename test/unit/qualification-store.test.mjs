import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  beginQualificationTransaction,
  publishQualificationGeneration,
  resolvePublishedReportsRoot,
} from '../../mcp/qualification-store.mjs';
import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;
const BINDINGS = Object.freeze({
  S0: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B }),
  S1: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B, claude_executable_hash: HASH_C, claude_surface_hash: HASH_A }),
  S2: Object.freeze({ server_artifact_hash: HASH_A, capsule_schema_hash: HASH_B, source_policy_hash: HASH_C }),
});

async function withStore(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cc-qualification-store-'));
  try { return await fn(join(root, 'qualification')); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

async function qualifiedTransaction(qualificationRoot, generationId) {
  const transaction = beginQualificationTransaction({ qualificationRoot, generationId });
  const reports = await createQualifiedBundle({
    reportsRoot: transaction.reports_root,
    bindingsByStage: BINDINGS,
    now: new Date().toISOString(),
  });
  return { transaction, reports };
}

test('a complete qualified S0-S2 transaction is published as one immutable generation', async () => {
  await withStore(async (qualificationRoot) => {
    const { transaction, reports } = await qualifiedTransaction(qualificationRoot, 'g-20260719T010203000Z-aaaaaaaaaaaaaaaa');
    const published = publishQualificationGeneration({
      qualificationRoot,
      transaction,
      bindingFingerprint: HASH_A,
      now: '2026-07-19T01:02:03.000Z',
    });
    assert.equal(published.generation_id, transaction.generation_id);
    assert.deepEqual(published.report_hashes, {
      S0: reports.S0.report_hash,
      S1: reports.S1.report_hash,
      S2: reports.S2.report_hash,
    });
    assert.equal(resolvePublishedReportsRoot(qualificationRoot), published.reports_root);
    assert.equal(existsSync(transaction.transaction_root), false);
    assert.equal(Object.isFrozen(published), true);
  });
});

test('partial or non-qualified publication fails and preserves the last current generation', async () => {
  await withStore(async (qualificationRoot) => {
    const first = await qualifiedTransaction(qualificationRoot, 'g-20260719T010203000Z-aaaaaaaaaaaaaaaa');
    const current = publishQualificationGeneration({ qualificationRoot, transaction: first.transaction, bindingFingerprint: HASH_A });

    const partial = beginQualificationTransaction({ qualificationRoot, generationId: 'g-20260719T010204000Z-bbbbbbbbbbbbbbbb' });
    mkdirSync(join(partial.reports_root, 'S0'), { recursive: true });
    writeFileSync(join(partial.reports_root, 'S0', 'S0-report.json'), '{}\n');
    assert.throws(() => publishQualificationGeneration({ qualificationRoot, transaction: partial, bindingFingerprint: HASH_B }), /complete qualified S0-S2 chain/);
    assert.equal(resolvePublishedReportsRoot(qualificationRoot), current.reports_root);
    assert.equal(existsSync(partial.transaction_root), false, 'failed transaction must be removed');
  });
});

test('current pointer tampering, traversal and symlinks fail closed', async () => {
  await withStore(async (qualificationRoot) => {
    const complete = await qualifiedTransaction(qualificationRoot, 'g-20260719T010203000Z-aaaaaaaaaaaaaaaa');
    publishQualificationGeneration({ qualificationRoot, transaction: complete.transaction, bindingFingerprint: HASH_A });
    const currentPath = join(qualificationRoot, 'current.json');

    const current = JSON.parse(readFileSync(currentPath, 'utf8'));
    current.generation_id = '../escape';
    writeFileSync(currentPath, JSON.stringify(current));
    assert.throws(() => resolvePublishedReportsRoot(qualificationRoot), /invalid current qualification pointer/);

    rmSync(currentPath, { force: true });
    symlinkSync('/tmp/not-a-qualification-pointer', currentPath);
    assert.throws(() => resolvePublishedReportsRoot(qualificationRoot), /invalid current qualification pointer/);
  });
});

test('generation identifiers and transaction ownership cannot be caller-forged', async () => {
  await withStore(async (qualificationRoot) => {
    assert.throws(() => beginQualificationTransaction({ qualificationRoot, generationId: '../escape' }), /generation id/);
    const outside = beginQualificationTransaction({ qualificationRoot, generationId: 'g-20260719T010203000Z-aaaaaaaaaaaaaaaa' });
    const otherRoot = `${qualificationRoot}-other`;
    assert.throws(() => publishQualificationGeneration({ qualificationRoot: otherRoot, transaction: outside, bindingFingerprint: HASH_A }), /transaction ownership/);
    rmSync(outside.transaction_root, { recursive: true, force: true });
  });
});
