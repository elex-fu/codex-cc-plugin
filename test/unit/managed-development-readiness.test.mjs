import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildManagedDevelopmentReadiness,
  projectCommandPolicyReadiness,
} from '../../mcp/server.mjs';

test('project command readiness is a stable diagnostic-only projection', () => {
  const notRequested = projectCommandPolicyReadiness(undefined, false);
  assert.deepEqual(notRequested, {
    schema_version: 1,
    diagnostic_only: true,
    requested: false,
    status: 'not_requested',
    code: 'WORKSPACE_ROOT_NOT_PROVIDED',
    policy_hash: null,
    commands: [],
  });

  const qualified = projectCommandPolicyReadiness({
    ok: true,
    status: 'qualified',
    schema_version: 1,
    policy_hash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    commands: [{ command_id: 'unit', status: 'qualified', qualification_id: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }],
  });
  assert.equal(qualified.status, 'qualified');
  assert.equal(qualified.diagnostic_only, true);
  assert.equal(qualified.commands[0].qualification_id.startsWith('sha256:'), true);
  assert.doesNotMatch(JSON.stringify(qualified), /argv|realpath|\/tmp/);

  const unavailable = projectCommandPolicyReadiness({
    ok: false,
    status: 'unavailable',
    code: 'COMMAND_EXECUTABLE_UNAVAILABLE',
    policy_hash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    commands: [{ command_id: 'unit', status: 'unavailable', reason_code: 'COMMAND_EXECUTABLE_UNAVAILABLE' }],
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.code, 'COMMAND_EXECUTABLE_UNAVAILABLE');
  assert.equal(unavailable.commands[0].qualification_id, null);
});

test('managed development readiness reports independent profile gates', () => {
  const ready = buildManagedDevelopmentReadiness(
    { available: true, reason_code: 'QUALIFIED', computed_status: 'qualified' },
    { qualified: false, reason: 'sandbox qualification is unavailable' },
    true,
  );
  assert.equal(ready.ledger.available, true);
  assert.equal(ready.node_runtime.minimum_for_tasks, '22.5.0');
  assert.equal(ready.plan_only.available, true);
  assert.equal(ready.profiles.plan_only.available, true);
  assert.equal(ready.profiles.patch_only.available, true);
  assert.equal(ready.profiles.patch_test.available, false);
  assert.equal(ready.sandbox.available, false);
  assert.equal(ready.sandbox.reason, 'sandbox qualification is unavailable');
  assert.match(ready.profiles.patch_test.reason, /sandbox qualification is unavailable/);
  assert.equal(ready.orchestration.bridge_writes_main_workspace, false);
  assert.equal(ready.orchestration.codex_applies_main_workspace_patch, true);
  assert.equal(ready.project_command_policy.status, 'not_requested');
  assert.equal(ready.project_command_policy.diagnostic_only, true);

  const unavailable = buildManagedDevelopmentReadiness(
    { available: false, reason_code: 'REPORT_MISSING', computed_status: 'failed' },
    { qualified: false, reason: 'no sandbox qualification report' },
    false,
  );
  assert.equal(unavailable.ledger.available, false);
  assert.equal(unavailable.plan_only.available, false);
  assert.equal(unavailable.profiles.plan_only.available, false);
  assert.equal(unavailable.profiles.patch_only.available, false);
  assert.equal(unavailable.profiles.patch_test.available, false);
  assert.match(unavailable.profiles.patch_only.reason, /node:sqlite unavailable/);
  assert.match(unavailable.profiles.patch_only.reason, /REPORT_MISSING/);
});

test('project command probe does not change create/run readiness gates', () => {
  const probe = projectCommandPolicyReadiness({
    ok: false,
    status: 'unavailable',
    code: 'COMMAND_POLICY_MISSING',
    commands: [],
  });
  const ready = buildManagedDevelopmentReadiness(
    { available: true, reason_code: 'QUALIFIED', computed_status: 'qualified' },
    { qualified: true, reason: 'sandbox qualification is available' },
    true,
    probe,
  );
  assert.equal(ready.plan_only.available, true);
  assert.equal(ready.patch_only.available, true);
  assert.equal(ready.patch_test.available, true);
  assert.equal(ready.project_command_policy.status, 'unavailable');
  assert.equal(ready.project_command_policy.diagnostic_only, true);
});
