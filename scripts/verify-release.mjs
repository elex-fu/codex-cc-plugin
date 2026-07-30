#!/usr/bin/env node
/**
 * Release verification orchestrator (Phase 5).
 *
 * Runs the complete R1 release gate in one command and produces
 * distribution-manifest.json + release-evidence.json in .tmp/release/.
 *
 * Exit codes:
 *   0  release passed
 *   1  release gate failed (see release-evidence.json)
 *   2  environment/setup error
 */

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateRuntimeRelease,
  RELEASE_MODES,
} from './lib/release-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const outDir = resolve(projectRoot, '.tmp', 'release');

const RUNNER_HASH = `sha256:${createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex')}`;
const mode = process.argv.includes('--artifact-only')
  ? RELEASE_MODES.ARTIFACT_ONLY
  : RELEASE_MODES.FULL;
if (process.argv.length > 2 && (process.argv.length !== 3 || mode !== RELEASE_MODES.ARTIFACT_ONLY)) {
  throw new Error('usage: verify-release.mjs [--artifact-only]');
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
}

function npmRun(script) {
  return run(process.execPath, ['--run', script], { env: process.env });
}

function hasBinary(name) {
  return spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0;
}

async function main() {
  const startedAt = Date.now();
  const evidence = {
    schema_version: 1,
    runner_hash: RUNNER_HASH,
    argv: process.argv,
    node_version: process.version,
    platform: process.platform,
    arch: process.arch,
    started_at: new Date(startedAt).toISOString(),
    steps: [],
    artifact_hash: null,
    marketplace_manifest_hash: null,
    report_hash: null,
    setup_status: null,
    release_mode: mode,
    release_status: null,
    exit_code: null,
    finished_at: null,
  };

  function recordStep(name, status, detail = null) {
    const entry = { name, status, elapsed_ms: Date.now() - startedAt };
    if (detail !== null) entry.detail = detail;
    evidence.steps.push(entry);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  try {
    run('npm', ['install']);
    recordStep('npm install', 'passed');
  } catch (err) {
    recordStep('npm install', 'failed', String(err.stderr || err.message));
    return finish(2);
  }

  const checks = [
    ['lint', () => npmRun('lint')],
    ['typecheck', () => npmRun('typecheck')],
    ['test', () => npmRun('test')],
    ['test:audit', () => npmRun('test:audit')],
  ];

  for (const [name, fn] of checks) {
    try {
      fn();
      recordStep(name, 'passed');
    } catch (err) {
      recordStep(name, 'failed', String(err.stderr || err.message).slice(0, 4096));
      return finish(1);
    }
  }

  let packageSummary;
  try {
    packageSummary = JSON.parse(run(process.execPath, ['scripts/package-plugin.mjs', '--pack']));
    evidence.artifact_hash = packageSummary.artifact_hash;
    recordStep('package-plugin', 'passed', { artifact_hash: packageSummary.artifact_hash });
  } catch (err) {
    recordStep('package-plugin', 'failed', String(err.stderr || err.message));
    return finish(1);
  }

  let marketplaceSummary;
  try {
    marketplaceSummary = JSON.parse(run(process.execPath, ['scripts/build-local-marketplace.mjs', '--out-dir', resolve(outDir, 'local-marketplace')]));
    evidence.marketplace_manifest_hash = marketplaceSummary.marketplace_manifest_hash;
    recordStep('build-local-marketplace', 'passed', { marketplace_manifest_hash: marketplaceSummary.marketplace_manifest_hash });
  } catch (err) {
    recordStep('build-local-marketplace', 'failed', String(err.stderr || err.message));
    return finish(1);
  }

  const binariesAvailable = hasBinary('claude') && hasBinary('codex');
  if (mode === RELEASE_MODES.ARTIFACT_ONLY) {
    const decision = evaluateRuntimeRelease({ mode, binariesAvailable });
    evidence.release_status = decision.release_status;
    recordStep('probe-claude', decision.probe_step_status, 'explicit artifact-only verification; runtime qualification not claimed');
  } else if (binariesAvailable) {
    try {
      const probeOut = run(process.execPath, ['scripts/verify-runtime-qualification.mjs']);
      const probeReport = JSON.parse(probeOut);
      evidence.setup_status = probeReport.status;
      evidence.report_hash = probeReport.report_hash ?? probeReport.report_hashes?.S2 ?? null;
      const decision = evaluateRuntimeRelease({ mode, binariesAvailable, probeStatus: probeReport.status });
      evidence.release_status = decision.release_status;
      recordStep('probe-claude', decision.probe_step_status, probeReport);
      if (decision.exit_code !== 0) return finish(decision.exit_code);
    } catch (err) {
      evidence.release_status = 'blocked';
      recordStep('probe-claude', 'failed', String(err.stderr || err.message));
      return finish(1);
    }
  } else {
    const decision = evaluateRuntimeRelease({ mode, binariesAvailable });
    evidence.release_status = decision.release_status;
    recordStep('probe-claude', 'skipped', 'claude or codex binary not found on PATH');
    return finish(decision.exit_code);
  }

  const distributionManifest = {
    schema_version: 1,
    release_id: randomUUID(),
    generated_at: new Date().toISOString(),
    runner_hash: RUNNER_HASH,
    artifact_hash: evidence.artifact_hash,
    marketplace_manifest_hash: evidence.marketplace_manifest_hash,
    report_hash: evidence.report_hash,
    setup_status: evidence.setup_status,
    release_mode: evidence.release_mode,
    release_status: evidence.release_status,
    steps: evidence.steps.map((s) => ({ name: s.name, status: s.status })),
  };

  writeFileSync(resolve(outDir, 'distribution-manifest.json'), `${JSON.stringify(distributionManifest, null, 2)}\n`);
  recordStep('distribution-manifest', 'passed');

  return finish(0);

  function finish(code) {
    evidence.exit_code = code;
    evidence.finished_at = new Date().toISOString();
    writeFileSync(resolve(outDir, 'release-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({
      exit_code: code,
      distribution_manifest: resolve(outDir, 'distribution-manifest.json'),
      release_evidence: resolve(outDir, 'release-evidence.json'),
      artifact_hash: evidence.artifact_hash,
      marketplace_manifest_hash: evidence.marketplace_manifest_hash,
      report_hash: evidence.report_hash,
    }, null, 2));
    process.exitCode = code;
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(2);
});
