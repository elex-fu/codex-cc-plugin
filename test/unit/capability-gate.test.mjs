import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluateCapability } from '../../mcp/capability-gate.mjs';
import { createReportWriter } from '../../mcp/stage-report.mjs';
import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;
const BINDINGS = Object.freeze({
  S0: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B }),
  S1: Object.freeze({ source_tree_hash: HASH_A, lockfile_hash: HASH_B, claude_executable_hash: HASH_C, claude_surface_hash: HASH_A }),
  S2: Object.freeze({ server_artifact_hash: HASH_A, capsule_schema_hash: HASH_B, source_policy_hash: HASH_C }),
});
const NOW = '2026-07-18T00:05:00.000Z';
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cc-gate-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function config(reportsRoot, overrides = {}) {
  return {
    reportsRoot,
    pluginRoot: reportsRoot,
    hostId: 'local',
    runtimeProfile: 'stateless-r1',
    claudeExecutable: '/fixture/claude',
    allowedRoots: [reportsRoot],
    now: NOW,
    ...overrides,
  };
}

const currentBindings = async () => ({ by_stage: BINDINGS, binding_fingerprint: HASH_A });

test('gate defaults unavailable when any required report is missing', async () => {
  await withRoot(async (root) => {
    const result = await evaluateCapability(config(join(root, 'missing')), { bindingProvider: currentBindings });
    assert.deepEqual(result.available, false);
    assert.equal(result.reason_code, 'REPORT_MISSING');
    assert.equal(result.computed_status, 'failed');
  });
});

test('gate uses a valid current clock when now is omitted', async () => {
  await withRoot(async (root) => {
    const input = config(join(root, 'missing'));
    delete input.now;
    const result = await evaluateCapability(input, { bindingProvider: currentBindings });
    assert.equal(result.reason_code, 'REPORT_MISSING');
    assert.match(result.evaluated_at, /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('only an evaluator-produced current S0-S2 chain opens capability', async () => {
  await withRoot(async (root) => {
    const reportsRoot = join(root, 'reports');
    await createQualifiedBundle({ reportsRoot, bindingsByStage: BINDINGS });
    const result = await evaluateCapability(config(reportsRoot), { bindingProvider: currentBindings });
    assert.equal(result.available, true, JSON.stringify(result));
    assert.equal(result.reason_code, 'QUALIFIED');
    assert.equal(result.computed_status, 'qualified');
    assert.deepEqual(result.verified_stages, ['S0', 'S1', 'S2']);
    assert.match(result.report_hash, /^sha256:[0-9a-f]{64}$/);
  });
});

test('host/profile mismatch and binding drift fail closed with stable sanitized reasons', async () => {
  await withRoot(async (root) => {
    const reportsRoot = join(root, 'reports');
    await createQualifiedBundle({ reportsRoot, bindingsByStage: BINDINGS });

    const host = await evaluateCapability(config(reportsRoot, { hostId: 'codex_cli' }), { bindingProvider: currentBindings });
    assert.equal(host.available, false);
    assert.equal(host.reason_code, 'HOST_PROFILE_MISMATCH');

    const drifted = async () => ({
      by_stage: { ...BINDINGS, S2: { ...BINDINGS.S2, source_policy_hash: HASH_A } },
      binding_fingerprint: HASH_B,
    });
    const stale = await evaluateCapability(config(reportsRoot), { bindingProvider: drifted });
    assert.equal(stale.available, false);
    assert.equal(stale.reason_code, 'REPORT_STALE');
    assert.doesNotMatch(JSON.stringify(stale), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

test('expired and tampered chains are distinguished without returning verifier evidence', async () => {
  await withRoot(async (root) => {
    const reportsRoot = join(root, 'reports');
    await createQualifiedBundle({ reportsRoot, bindingsByStage: BINDINGS });
    const expired = await evaluateCapability(config(reportsRoot, { now: '2026-07-30T00:00:00.000Z' }), { bindingProvider: currentBindings });
    assert.equal(expired.reason_code, 'REPORT_STALE');

    const s2Path = join(reportsRoot, 'S2', 'S2-report.json');
    const tampered = JSON.parse(readFileSync(s2Path, 'utf8'));
    tampered.checks[0].evidence.source_ids_hash = HASH_C;
    writeFileSync(s2Path, JSON.stringify(tampered), 'utf8');
    const invalid = await evaluateCapability(config(reportsRoot), { bindingProvider: currentBindings });
    assert.equal(invalid.reason_code, 'REPORT_INVALID');
    assert.equal('errors' in invalid, false);
    assert.equal('evidence' in invalid, false);
  });
});

test('valid provisional reports and binding failures have distinct fail-closed states', async () => {
  await withRoot(async (root) => {
    const reportsRoot = join(root, 'reports');
    const reports = await createQualifiedBundle({ reportsRoot, bindingsByStage: BINDINGS });
    const provisionalWriter = createReportWriter({
      stageId: 'S2',
      outDir: join(reportsRoot, 'S2'),
      env: { hostId: 'local', runtimeProfile: 'stateless-r1' },
      runner: { id: 'gate-provisional', version: '1', entrypoint_hash: HASH_A },
      bindings: BINDINGS.S2,
      dependencyReports: [reports.S0, reports.S1],
      now: '2026-07-18T00:00:00.000Z',
    });
    await provisionalWriter.finalize();
    const provisional = await evaluateCapability(config(reportsRoot), { bindingProvider: currentBindings });
    assert.equal(provisional.reason_code, 'REPORT_NOT_QUALIFIED');
    assert.equal(provisional.computed_status, 'provisional');

    const unavailable = await evaluateCapability(config(reportsRoot), {
      bindingProvider: async () => { throw new Error('sensitive absolute path must not escape'); },
    });
    assert.equal(unavailable.reason_code, 'BINDING_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(unavailable), /sensitive absolute path/i);
  });
});

test('report symbolic links are rejected before parsing', async () => {
  await withRoot(async (root) => {
    const reportsRoot = join(root, 'reports');
    await createQualifiedBundle({ reportsRoot, bindingsByStage: BINDINGS });
    const reportPath = join(reportsRoot, 'S2', 'S2-report.json');
    const targetPath = join(reportsRoot, 'S2', 'S2-report.real.json');
    renameSync(reportPath, targetPath);
    symlinkSync(targetPath, reportPath);
    const result = await evaluateCapability(config(reportsRoot), { bindingProvider: currentBindings });
    assert.equal(result.reason_code, 'REPORT_INVALID');
  });
});

test('production runtime contains no environment-controlled qualification bypass', () => {
  const stack = [join(projectRoot, 'mcp')];
  const violations = [];
  while (stack.length > 0) {
    const directory = stack.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile() && entry.name.endsWith('.mjs')) {
        const source = readFileSync(path, 'utf8');
        if (/(?:DISABLE|SKIP|BYPASS)_(?:CAPABILITY_)?(?:GATE|QUALIFICATION|REPORT)|(?:FORCE_)?QUALIFIED\s*[=:]\s*(?:true|1)/i.test(source)) {
          violations.push(path);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});
