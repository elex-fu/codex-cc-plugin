import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';

import { resolveRuntimeState } from '../../mcp/runtime-state.mjs';

test('explicit reports root has highest precedence and preserves legacy direct mode', () => {
  const result = resolveRuntimeState({
    env: {
      CODEX_CC_REPORTS_ROOT: '/state/explicit-reports',
      PLUGIN_DATA: '/state/plugin-data',
      CODEX_HOME: '/state/codex-home',
    },
    home: '/home/example',
  });
  assert.deepEqual(result, {
    source: 'explicit_reports_root',
    state_root: '/state',
    qualification_root: '/state/explicit-reports',
    reports_mode: 'direct',
  });
});

test('host plugin data wins over the project CODEX_HOME convention', () => {
  const pluginData = resolve('/state/plugin-data');
  assert.deepEqual(resolveRuntimeState({
    env: { PLUGIN_DATA: pluginData, CODEX_HOME: '/state/codex-home' },
    home: '/home/example',
  }), {
    source: 'plugin_data',
    state_root: pluginData,
    qualification_root: resolve(pluginData, 'qualification'),
    reports_mode: 'generation',
  });
});

test('state root falls back from CODEX_HOME convention to ~/.codex', () => {
  assert.equal(resolveRuntimeState({ env: { CODEX_HOME: '/state/codex' }, home: '/home/example' }).state_root,
    '/state/codex/plugins/data/claude-delegator');
  assert.equal(resolveRuntimeState({ env: {}, home: '/home/example' }).state_root,
    '/home/example/.codex/plugins/data/claude-delegator');
});

test('relative, empty and conflicting host data paths fail closed', () => {
  assert.throws(() => resolveRuntimeState({ env: { CODEX_CC_REPORTS_ROOT: 'relative/reports' }, home: '/home/example' }), /absolute/);
  assert.throws(() => resolveRuntimeState({ env: { PLUGIN_DATA: '/one', CLAUDE_PLUGIN_DATA: '/two' }, home: '/home/example' }), /conflicting/);
  assert.throws(() => resolveRuntimeState({ env: { CODEX_HOME: '' }, home: '' }), /home/);
});
