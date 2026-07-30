#!/usr/bin/env node
/**
 * Real-environment S1 probe script.
 *
 * Runs claude_setup against the local Claude/Codex binaries and writes a
 * machine-readable capability report to reports/stages/S1/.  The report is
 * honest about environmental blockers (e.g., OAuth canary not yet proven) and
 * never includes tokens, raw stderr, or absolute paths.
 *
 * Usage:
 *   node scripts/probe-claude.mjs [--dry-run-canary]
 */

import { runClaudeSetup } from '../mcp/setup-probe.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { resolveBinary } from '../mcp/bin-resolver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const outDir = resolve(projectRoot, 'reports', 'stages', 'S1');

const dryRunCanary = process.argv.includes('--dry-run-canary');

async function main() {
  const claude = await resolveBinary({ name: 'claude', envVar: 'CLAUDE_EXECUTABLE' });
  const codex = await resolveBinary({ name: 'codex', envVar: 'CODEX_EXECUTABLE' });
  if (!claude) {
    console.error('claude binary not found on PATH; set CLAUDE_EXECUTABLE.');
    process.exit(2);
  }
  if (!codex) {
    console.error('codex binary not found on PATH; set CODEX_EXECUTABLE.');
    process.exit(2);
  }
  const claudeExecutable = claude.path;
  const codexExecutable = codex.path;

  const report = await runClaudeSetup({
    claudeExecutable,
    codexExecutable,
    pluginRoot: projectRoot,
    outDir,
    dryRunCanary,
    env: {
      claudeVersion: 'probe',
    },
  });

  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    stage_id: report.stage_id,
    status: report.status,
    report_hash: report.report_hash,
    file: resolve(outDir, 'S1-report.json'),
    capabilities: report.setupReport?.capabilities,
    next_steps: report.setupReport?.next_steps,
  }, null, 2));

  if (report.status === 'blocked') {
    process.exitCode = 2;
  } else if (report.status === 'provisional') {
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
