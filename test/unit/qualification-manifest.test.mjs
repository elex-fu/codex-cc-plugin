import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  hashQualificationManifest,
  loadQualificationManifest,
  validateQualificationGraph,
  validateQualificationManifest,
} from '../../mcp/qualification-manifest.mjs';

test('authoritative S0-S3 qualification manifests are valid and form an acyclic chain', () => {
  const loaded = ['S0', 'S1', 'S2', 'S3'].map((stageId) => loadQualificationManifest(stageId));
  for (const { manifest, manifest_hash } of loaded) {
    const validation = validateQualificationManifest(manifest);
    assert.equal(validation.valid, true, `${manifest.stage_id}: ${validation.errors.join('; ')}`);
    assert.match(manifest_hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(manifest.required_checks.length > 0, true);
    assert.deepEqual(manifest.policy.allowed_os, ['darwin', 'linux']);
  }
  const graph = validateQualificationGraph(loaded.map((item) => item.manifest));
  assert.equal(graph.valid, true, graph.errors.join('; '));
});

test('qualification manifest hash binds nested checks, dependencies and policy', () => {
  const { manifest } = loadQualificationManifest('S2');
  const first = hashQualificationManifest(manifest);
  const mutatedCheck = structuredClone(manifest);
  mutatedCheck.required_checks[0].evidence_keys.push('new_required_key');
  const mutatedDependency = structuredClone(manifest);
  mutatedDependency.dependencies[0].stage_id = 'S0';
  const mutatedPolicy = structuredClone(manifest);
  mutatedPolicy.policy.max_age_ms += 1;
  assert.notEqual(hashQualificationManifest(mutatedCheck), first);
  assert.notEqual(hashQualificationManifest(mutatedDependency), first);
  assert.notEqual(hashQualificationManifest(mutatedPolicy), first);
});

test('manifest validation rejects duplicate IDs and dependency cycles', () => {
  const { manifest: s0 } = loadQualificationManifest('S0');
  const duplicate = structuredClone(s0);
  duplicate.optional_checks.push(structuredClone(duplicate.required_checks[0]));
  const duplicateResult = validateQualificationManifest(duplicate);
  assert.equal(duplicateResult.valid, false);
  assert.match(duplicateResult.errors.join('\n'), /duplicate/i);

  const { manifest: s1 } = loadQualificationManifest('S1');
  const cycle0 = structuredClone(s0);
  cycle0.dependencies = [{ stage_id: 'S1', required_status: 'qualified' }];
  const graph = validateQualificationGraph([cycle0, s1]);
  assert.equal(graph.valid, false);
  assert.match(graph.errors.join('\n'), /cycle/i);
});

test('authoritative loader rejects stage path injection and unknown stages', () => {
  assert.throws(() => loadQualificationManifest('../S0'), /stage|invalid/i);
  assert.throws(() => loadQualificationManifest('S999'), /not found|unknown/i);
});
