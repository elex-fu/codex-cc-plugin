import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(new URL('../..', import.meta.url).pathname);

test('R3 managed canary exposes repeatable multi-file and segmented-run controls', () => {
  const source = readFileSync(resolve(root, 'scripts', 'canary-managed-task.mjs'), 'utf8');
  for (const marker of [
    "'--scenario'",
    "'--segment-turns'",
    "'--max-segments'",
    "'--task-key'",
    "getCanaryScenario(options.scenario)",
    "run.body.run_outcome !== 'turn_cap_reached'",
    'buildCanarySegmentMetrics',
    'segments',
    'metrics',
    "git', ['apply', '--check'",
    'source workspace was modified',
  ]) {
    assert.ok(source.includes(marker), `missing canary marker: ${marker}`);
  }
  assert.match(source, /multi-file/);
  assert.match(source, /fresh clone/i);
});

test('canary evidence projection does not expose prompt or patch content', () => {
  const source = readFileSync(resolve(root, 'scripts', 'canary-managed-task.mjs'), 'utf8');
  assert.match(source, /candidate:\s*\{/);
  assert.match(source, /patch_hash/);
  assert.doesNotMatch(source, /candidate:\s*\{[\s\S]*?patch:\s*candidate\.patch/);
  assert.doesNotMatch(source, /prompt:\s*candidate/);
});
