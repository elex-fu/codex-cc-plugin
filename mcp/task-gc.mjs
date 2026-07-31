/**
 * Explicit TTL garbage collection for managed tasks (plan §16).
 *
 * Rules, all fail-closed:
 * - Candidates come ONLY from the ledger: terminal states
 *   (accepted/abandoned/cancelled) whose expires_at has passed.
 * - Only the task's own working directory under the managed tasksDir is
 *   removed; ledger rows, journals and checkpoints stay for audit.
 * - The target must be a real directory literally at tasksDir/<task_id>:
 *   symlinks, escapes and missing entries are skipped, never followed.
 * - We never guess Claude session paths or touch anything outside the
 *   managed task area (plan §16's explicit prohibition).
 */

import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/**
 * @param {import('./task-ledger.mjs').TaskLedger} ledger
 * @param {string} tasksDir
 * @param {{now?: () => number, apply?: boolean}} [options]
 * @returns {{candidates: number, collected: string[], skipped: Array<{task_id: string, reason: string}>, dry_run: boolean}}
 */
export function collectExpiredTaskDirs(ledger, tasksDir, options = {}) {
  const nowIso = new Date(options.now ? options.now() : Date.now()).toISOString();
  const apply = options.apply === true;
  const root = resolve(tasksDir);
  /** Task ids whose working dirs were removed (or would be, on dry-run). @type {string[]} */
  const collected = [];
  /** @type {Array<{task_id: string, reason: string}>} */
  const skipped = [];
  const candidates = ledger.listExpiredTerminalTasks(nowIso);
  for (const task of candidates) {
    const taskId = /** @type {string} */ (task.task_id);
    const target = resolve(join(root, taskId));
    // Containment: the resolved target must be an immediate child of the
    // managed root — anything else means the ledger row was tampered with.
    if (target !== join(root, taskId) || !target.startsWith(root + sep)) {
      skipped.push({ task_id: taskId, reason: 'path escapes the managed task area' });
      continue;
    }
    if (!existsSync(target)) {
      skipped.push({ task_id: taskId, reason: 'working directory already absent' });
      continue;
    }
    if (!lstatSync(target).isDirectory() || lstatSync(target).isSymbolicLink()) {
      skipped.push({ task_id: taskId, reason: 'target is not a real directory' });
      continue;
    }
    if (apply) {
      rmSync(target, { recursive: true, force: true });
    }
    collected.push(taskId);
  }
  return { candidates: candidates.length, collected, skipped, dry_run: !apply };
}
