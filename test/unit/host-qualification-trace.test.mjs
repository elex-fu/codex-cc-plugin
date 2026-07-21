import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  attachHostQualificationTraceHash,
  validateHostQualificationTrace,
} from '../../mcp/host-qualification-trace.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;

function validCore() {
  return {
    schema_version: 1,
    trace_kind: 'codex_host_new_task_v1',
    host: { product: 'codex_desktop', version: '0.132.0', transport: 'stdio' },
    plugin: {
      name: 'claude-delegator', version: '0.1.0',
      installed_artifact_hash: HASH_A,
      cache_artifact_hash: HASH_A,
      marketplace_manifest_hash: HASH_B,
    },
    task: { new_task: true, task_id_hash: HASH_C, started_at: '2026-07-19T03:00:00.000Z' },
    observations: {
      setup_status: 'completed',
      consult_status: 'completed',
      trigger_trace_hash: HASH_A,
      non_trigger_trace_hash: HASH_B,
      path_matrix_hash: HASH_C,
      lifecycle_trace_hash: HASH_A,
      residual_processes: 0,
      host_matrix_hash: HASH_B,
      restart_trace_hash: HASH_C,
    },
    created_at: '2026-07-19T03:05:00.000Z',
  };
}

test('a complete hash-only new-task trace validates for one explicit Host identity', () => {
  const trace = attachHostQualificationTraceHash(validCore());
  const result = validateHostQualificationTrace(trace);
  assert.equal(result.valid, true, result.errors.join('; '));
  assert.equal(result.trace.host.product, 'codex_desktop');
  assert.equal(Object.isFrozen(result.trace), true);
  assert.doesNotMatch(JSON.stringify(result.trace), /\/Users\/|transcript|prompt|response/);
});

test('raw transcripts, paths, unknown products and unversioned Hosts are rejected', () => {
  for (const mutate of [
    (core) => { core.raw_transcript = 'not evidence'; },
    (core) => { core.host.path = '/Applications/Codex.app'; },
    (core) => { core.host.product = 'claw'; },
    (core) => { core.host.version = 'unknown'; },
    (core) => { core.task.new_task = false; },
  ]) {
    const core = validCore();
    mutate(core);
    const result = validateHostQualificationTrace(attachHostQualificationTraceHash(core));
    assert.equal(result.valid, false, JSON.stringify(core));
  }
});

test('a nested mutation or setStatus-style partial object cannot reuse a valid trace hash', () => {
  const trace = structuredClone(attachHostQualificationTraceHash(validCore()));
  trace.observations.consult_status = 'failed';
  assert.equal(validateHostQualificationTrace(trace).valid, false);
  assert.equal(validateHostQualificationTrace({ host: 'codex_cli', startup: 'qualified' }).valid, false);
  assert.equal(validateHostQualificationTrace({ note: 'tested manually; see documentation' }).valid, false);
});
