#!/usr/bin/env node
/**
 * Explicit TTL cleanup for managed tasks (plan §16).
 *
 * Dry-run by default; pass --apply to actually delete. Only terminal
 * tasks (accepted/abandoned/cancelled) past expires_at lose their
 * on-disk working directories — the ledger and journals stay for audit.
 *
 * Usage:
 *   node scripts/task-gc.mjs --state-root <path> [--apply] [--now <iso>]
 */

import { resolve } from 'node:path';

import { openManagedTaskLedger } from '../mcp/task-tools.mjs';
import { collectExpiredTaskDirs } from '../mcp/task-gc.mjs';

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{stateRoot?: string, apply: boolean, now?: number}} */
  const parsed = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--state-root') {
      parsed.stateRoot = argv[++i];
    } else if (arg === '--apply') {
      parsed.apply = true;
    } else if (arg === '--now') {
      parsed.now = Date.parse(/** @type {string} */ (argv[++i]));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!parsed.stateRoot) throw new Error('--state-root is required');
  return parsed;
}

const args = parseArgs(process.argv.slice(2));
const stateRoot = resolve(args.stateRoot);
const ledger = openManagedTaskLedger(stateRoot);
try {
  const report = collectExpiredTaskDirs(ledger, resolve(stateRoot, 'tasks'), {
    apply: args.apply,
    now: args.now !== undefined ? () => /** @type {number} */ (args.now) : undefined,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.dry_run && report.collected.length > 0) {
    console.error('dry-run: re-run with --apply to remove the listed working directories');
  }
} finally {
  ledger.close();
}
