import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runQualification } from '../../mcp/qualification-runner.mjs';
import { resolvePublishedReportsRoot } from '../../mcp/qualification-store.mjs';
import { computeResultHash } from '../../mcp/result-parser.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;
const BINDINGS = Object.freeze({
  S0: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B }),
  S1: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B, claude_executable_hash: HASH_C, claude_surface_hash: HASH_A }),
  S2: Object.freeze({ server_artifact_hash: HASH_A, capsule_schema_hash: HASH_B, source_policy_hash: HASH_C }),
});

function bindingResult(overrides = {}) {
  return { by_stage: { ...BINDINGS, ...overrides }, binding_fingerprint: HASH_A };
}

function setupSuccess() {
  return {
    model_invocations: 1,
    setupReport: {
      schema_version: 1,
      stage_id: 'S1',
      status: 'provisional',
      claude: { realpath_hash: HASH_C, version: '2.1.0', source: 'fixture' },
      auth: { status: 'authenticated', logged_in: true, method: 'oauth' },
      surface: { status: 'ok', present_flags: ['--json-schema', '--no-session-persistence'], missing_flags: [] },
      canary: { status: 'success', exit_code: 0, schema_ok: true, stdout_bytes: 120, stderr_bytes: 0, secret_token: 'must-not-be-persisted' },
      capabilities: { oneShotJson: true, oauthUserConfig: true },
      next_steps: [],
    },
    probe_duration_ms: 10,
  };
}

function consultSuccess() {
  const raw = {
    schema_version: 1,
    status: 'completed',
    summary: 'Qualification source is bounded.',
    findings: [{ severity: 'info', confidence: 'high', title: 'Bounded input', detail: 'One line.', evidence: [{ source_id: 'qualification-source', line_start: 1, line_end: 1 }] }],
    uncertainties: [],
    recommended_actions: [],
  };
  return {
    status: 'success',
    value: { ...raw, result_hash: computeResultHash(raw) },
    usage: { duration_ms: 11, cost_usd: 0.001, input_tokens: 20, output_tokens: 30 },
  };
}

async function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cc-qualification-runner-'));
  try { return await fn(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function config(root, overrides = {}) {
  return {
    qualificationRoot: join(root, 'qualification'),
    pluginRoot: root,
    claudeExecutable: '/fixture/claude',
    allowedRoots: [root],
    hostId: 'local',
    runtimeProfile: 'stateless-r1',
    generationId: 'g-20260719T020304000Z-aaaaaaaaaaaaaaaa',
    now: new Date().toISOString(),
    ...overrides,
  };
}

test('full qualification performs exactly two bounded model phases and publishes evaluator-produced S0-S2', async () => {
  await withRoot(async (root) => {
    const calls = [];
    const result = await runQualification(config(root), {
      bindingProvider: async () => { calls.push('bindings'); return bindingResult(); },
      setupRunner: async (input) => { calls.push(['setup', input.dryRunCanary]); return setupSuccess(); },
      consultRunner: async (input) => { calls.push(['consult', input.timeoutMs, input.maxBudgetUsd]); return consultSuccess(); },
    });

    assert.equal(result.qualification_published, true);
    assert.equal(result.model_invocations, 2);
    assert.deepEqual(calls.map((entry) => Array.isArray(entry) ? entry[0] : entry), ['bindings', 'setup', 'consult', 'bindings']);
    assert.deepEqual(calls[1], ['setup', false]);
    assert.deepEqual(calls[2], ['consult', 120_000, '0.10']);
    assert.equal(resolvePublishedReportsRoot(join(root, 'qualification')), result.reports_root);

    for (const stage of ['S0', 'S1', 'S2']) {
      const report = JSON.parse(readFileSync(join(result.reports_root, stage, `${stage}-report.json`), 'utf8'));
      assert.equal(report.status, 'qualified');
      assert.equal(report.status_at_creation, 'qualified');
      assert.equal(report.environment.host_id, 'local');
      assert.doesNotMatch(JSON.stringify(report), /must-not-be-persisted|\/fixture\/claude|Qualification source is bounded/);
    }
  });
});

test('failed second model phase removes the transaction and preserves the previous generation', async () => {
  await withRoot(async (root) => {
    const deps = {
      bindingProvider: async () => bindingResult(),
      setupRunner: async () => setupSuccess(),
      consultRunner: async () => consultSuccess(),
    };
    const first = await runQualification(config(root), deps);
    const secondConfig = config(root, { generationId: 'g-20260719T020305000Z-bbbbbbbbbbbbbbbb' });
    await assert.rejects(() => runQualification(secondConfig, {
      ...deps,
      consultRunner: async () => ({ status: 'failed', error: { code: 'INVALID_STRUCTURED_OUTPUT' } }),
    }), /sealed S2 qualification consult failed/);
    assert.equal(resolvePublishedReportsRoot(join(root, 'qualification')), first.reports_root);
    assert.equal(existsSync(join(root, 'qualification', '.transactions', secondConfig.generationId)), false);
  });
});

test('binding drift after probes prevents publication', async () => {
  await withRoot(async (root) => {
    let derivation = 0;
    await assert.rejects(() => runQualification(config(root), {
      bindingProvider: async () => {
        derivation += 1;
        return derivation === 1
          ? bindingResult()
          : { by_stage: { ...BINDINGS, S2: { ...BINDINGS.S2, source_policy_hash: HASH_A } }, binding_fingerprint: HASH_B };
      },
      setupRunner: async () => setupSuccess(),
      consultRunner: async () => consultSuccess(),
    }), /bindings changed during qualification/);
    assert.equal(existsSync(join(root, 'qualification', 'current.json')), false);
  });
});

test('dry run and pre-abort invoke no model and publish no qualification', async () => {
  await withRoot(async (root) => {
    let calls = 0;
    const dependencies = {
      bindingProvider: async () => { calls += 1; return bindingResult(); },
      setupRunner: async () => { calls += 1; return setupSuccess(); },
      consultRunner: async () => { calls += 1; return consultSuccess(); },
    };
    const dry = await runQualification(config(root, { dryRun: true }), dependencies);
    assert.equal(dry.qualification_published, false);
    assert.equal(dry.model_invocations, 0);
    assert.equal(calls, 0);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => runQualification(config(root, { signal: controller.signal }), dependencies), /aborted/i);
    assert.equal(calls, 0);
    assert.equal(existsSync(join(root, 'qualification')), false);
  });
});
