/**
 * Shared expectation helper for tools/list assertions: R2 managed-task tools
 * are capability-gated on node:sqlite (plan §16), so expected tool lists
 * depend on the runtime running the test.
 */

import { isTaskLedgerSupported } from '../../mcp/task-ledger.mjs';
import { TASK_TOOL_SCHEMAS } from '../../mcp/task-tools.mjs';

export const R2_TASK_TOOL_NAMES = TASK_TOOL_SCHEMAS.map((tool) => tool.name);
export const FULL_ACCESS_TOOL_NAME = 'claude_execute';
export const FULL_ACCESS_SESSION_LIST_TOOL_NAME = 'claude_execute_session_list';
const FULL_ACCESS_RUN_TOOL_NAMES = [
  'claude_execute_start',
  'claude_execute_list',
  'claude_execute_status',
  'claude_execute_cancel',
  'claude_execute_result',
];

/** @param {string[]} baseNames */
export function expectedAdvertisedTools(baseNames) {
  const directNames = baseNames.includes(FULL_ACCESS_TOOL_NAME)
    ? baseNames
    : [...baseNames, FULL_ACCESS_TOOL_NAME];
  const fullAccessNames = directNames.includes(FULL_ACCESS_SESSION_LIST_TOOL_NAME)
    ? directNames
    : [...directNames, FULL_ACCESS_SESSION_LIST_TOOL_NAME];
  const withRuns = [...fullAccessNames, ...FULL_ACCESS_RUN_TOOL_NAMES];
  return isTaskLedgerSupported() ? [...withRuns, ...R2_TASK_TOOL_NAMES] : withRuns;
}
