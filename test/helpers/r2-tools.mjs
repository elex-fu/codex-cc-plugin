/**
 * Shared expectation helper for tools/list assertions: R2 managed-task tools
 * are capability-gated on node:sqlite (plan §16), so expected tool lists
 * depend on the runtime running the test.
 */

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { TASK_TOOL_SCHEMAS } from '../../mcp/task-tools.mjs';

export const R2_TASK_TOOL_NAMES = TASK_TOOL_SCHEMAS.map((tool) => tool.name);

/** @param {string[]} baseNames */
export function expectedAdvertisedTools(baseNames) {
  return isTaskLedgerSupported() ? [...baseNames, ...R2_TASK_TOOL_NAMES] : baseNames;
}
