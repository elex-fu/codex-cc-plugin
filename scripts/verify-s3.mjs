#!/usr/bin/env node
/** Build an honest S3 report from real CLI-cache evidence and an optional real Host new-task trace. */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { resolvePublishedReportsRoot } from '../mcp/qualification-store.mjs';
import { createS3QualificationReport } from '../mcp/s3-report.mjs';

function parseArgs() {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const reportsRoot = value('--reports-root');
  if (!reportsRoot) throw new Error('--reports-root is required and must contain the qualified S0-S2 dependency chain');
  const known = new Set(['--reports-root', '--out-dir', '--codex', '--host-trace']);
  for (let index = 0; index < args.length; index += 2) {
    if (!known.has(args[index]) || !args[index + 1]) throw new Error('unknown or incomplete verify-s3 argument');
  }
  return {
    reportsRoot: resolve(reportsRoot),
    outDir: resolve(value('--out-dir') ?? 'reports/stages/S3'),
    codex: resolve(value('--codex') ?? '/opt/homebrew/bin/codex'),
    hostTrace: value('--host-trace') ? resolve(value('--host-trace')) : undefined,
  };
}

/** @param {string} path @param {string} label */
function readObject(path, label) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1_048_576) throw new Error(`${label} is not a bounded regular file`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

function dependencyRoot(configuredRoot) {
  if (existsSync(resolve(configuredRoot, 'current.json'))) return resolvePublishedReportsRoot(configuredRoot);
  return configuredRoot;
}

async function main() {
  const options = parseArgs();
  const reportsRoot = dependencyRoot(options.reportsRoot);
  const reports = {};
  for (const stage of ['S0', 'S1', 'S2']) {
    reports[stage] = readObject(resolve(reportsRoot, stage, `${stage}-report.json`), `${stage} report`);
  }

  const lifecycleRoot = mkdtempSync(resolve(tmpdir(), 'codex-cc-s3-cli-lifecycle-'));
  try {
    const lifecycle = JSON.parse(execFileSync(process.execPath, [
      'scripts/verify-codex-cli-lifecycle.mjs',
      '--codex', options.codex,
      '--out-dir', lifecycleRoot,
    ], { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 55_000 }));
    if (!lifecycle.verified || !lifecycle.personal_home_untouched || !lifecycle.automation_evidence) {
      throw new Error('isolated Codex CLI lifecycle did not produce valid automation evidence');
    }
    const hostTrace = options.hostTrace ? readObject(options.hostTrace, 'Host qualification trace') : undefined;
    const finalized = await createS3QualificationReport({
      outDir: options.outDir,
      automationEvidence: lifecycle.automation_evidence,
      hostTrace,
      s2Report: reports.S2,
      dependencyReports: [reports.S0, reports.S1, reports.S2],
    });
    process.stdout.write(`${JSON.stringify({
      stage_id: finalized.report.stage_id,
      status: finalized.report.status,
      report_hash: finalized.report.report_hash,
      automation_evidence_hash: lifecycle.automation_evidence.evidence_hash,
      host_trace_imported: Boolean(hostTrace),
      file: finalized.file_path,
    })}\n`);
  } finally {
    rmSync(lifecycleRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'S3 verification failed'}\n`);
  process.exit(1);
});
