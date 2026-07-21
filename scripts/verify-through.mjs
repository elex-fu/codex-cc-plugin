#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { canonicalJson } from '../mcp/schema/canonical.mjs';
import { verifyThrough } from '../mcp/report-verifier.mjs';

function parseArgs(argv) {
  if (!argv[0] || !/^S\d+$/.test(argv[0])) throw new Error('usage: verify-through.mjs <S0|S1|S2|S3> [--reports-root DIR] [--now ISO]');
  const parsed = { stageId: argv[0], reportsRoot: 'reports/stages', now: undefined };
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag === '--now' || flag === '--reports-root') && value) {
      if (flag === '--now') parsed.now = value;
      else parsed.reportsRoot = value;
      index += 1;
    } else {
      throw new Error(`unknown or incomplete argument: ${flag}`);
    }
  }
  return parsed;
}

function loadReports(root) {
  const reports = {};
  for (const stageId of ['S0', 'S1', 'S2', 'S3']) {
    const path = resolve(root, stageId, `${stageId}-report.json`);
    if (existsSync(path)) reports[stageId] = JSON.parse(readFileSync(path, 'utf8'));
  }
  return reports;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const reportsByStage = loadReports(args.reportsRoot);
  const result = verifyThrough(args.stageId, { reportsByStage, now: args.now });
  process.stdout.write(`${canonicalJson(result)}\n`);
  process.exitCode = result.valid ? (result.computed_status === 'qualified' ? 0 : 1) : 2;
}

try {
  main();
} catch (error) {
  process.stderr.write(`${(/** @type {Error} */ (error)).message}\n`);
  process.exitCode = 2;
}
