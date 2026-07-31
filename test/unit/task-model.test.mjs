import { test } from 'node:test';
import assert from 'node:assert/strict';

import { turnCapsFor } from '../../mcp/task-model.mjs';

const spec = {
  budgets: {
    max_turns: 10,
    max_actions: 20,
    max_wall_time_ms: 600_000,
    max_cost_usd: 0.2,
    max_changed_files: 2,
    max_patch_bytes: 65_536,
  },
};

test('turn caps derive from the remaining task budget, not the adapter default', () => {
  // Fresh task: the tighter of the two ceilings binds — here the task
  // cap ($0.20) is below the adapter default ($0.50).
  const fresh = turnCapsFor(spec, {}, { maxTurnTimeoutMs: 3_600_000 });
  assert.equal(fresh.maxBudgetUsd, '0.2000');
  assert.equal(fresh.timeoutMs, 600_000);

  // Half the cost and most of the wall time spent: the turn ceiling is
  // the REMAINING balance, so one turn can never overspend the TaskSpec.
  const spent = turnCapsFor(spec, { cost_usd: 0.15, wall_time_ms: 590_000 }, { maxTurnTimeoutMs: 3_600_000 });
  assert.equal(spent.maxBudgetUsd, '0.0500');
  assert.equal(spent.timeoutMs, 10_000);

  // Exhausted cost clamps to zero (the loop blocks at its top before any
  // invocation; the cap is defense-in-depth).
  const exhausted = turnCapsFor(spec, { cost_usd: 0.25, wall_time_ms: 700_000 }, { maxTurnTimeoutMs: 3_600_000 });
  assert.equal(exhausted.maxBudgetUsd, '0.0000');
  assert.equal(exhausted.timeoutMs, 1_000); // floor keeps the CLI invocation meaningful
});
