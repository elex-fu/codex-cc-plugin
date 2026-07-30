#!/usr/bin/env node
/**
 * M4 sandbox backend qualification probe (plan §M4).
 *
 * Runs the Seatbelt hostile fixtures and persists the report to
 * `<state_root>/qualification/sandbox-backend.json`. The bridge's
 * patch_test command executor is enabled only while a fresh report with
 * a matching backend identity exists — re-run this after OS upgrades.
 *
 * Usage: node scripts/verify-sandbox-qualification.mjs [--state-root <dir>] [--json]
 * Default state root: <repo>/.claude-delegator (the runtime state root).
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { qualifySandboxBackend, persistSandboxQualification, loadSandboxQualification } from '../mcp/sandbox-backend.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string[]} argv */
function parseArgs(argv) {
  let stateRoot = resolve(repoRoot, '.claude-delegator');
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state-root' && argv[index + 1] !== undefined) {
      stateRoot = resolve(/** @type {string} */ (argv[index + 1]));
      index += 1;
    } else if (argv[index] === '--json') {
      json = true;
    }
  }
  return { stateRoot, json };
}

const { stateRoot, json } = parseArgs(process.argv.slice(2));
const report = qualifySandboxBackend();
persistSandboxQualification(stateRoot, report);
const gate = loadSandboxQualification(stateRoot);

if (json) {
  process.stdout.write(`${JSON.stringify({ report, gate }, null, 2)}\n`);
} else {
  process.stdout.write(`backend_identity_hash: ${report.backend_identity_hash}\n`);
  for (const fixture of /** @type {Array<{id:string, pass:boolean, detail:string}>} */ (report.fixtures)) {
    process.stdout.write(`${fixture.pass ? 'PASS' : 'FAIL'} ${fixture.id} — ${fixture.detail}\n`);
  }
  process.stdout.write(`qualified: ${report.qualified} (gate: ${gate.reason})\n`);
}
process.exit(report.qualified === true && gate.qualified ? 0 : 1);
