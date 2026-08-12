import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildMarketplaceListArgs,
  buildPluginListArgs,
  detectCodexPluginSurface,
  parseMarketplaceList,
  parsePluginList,
} from '../../mcp/codex-plugin-cli.mjs';

test('0.132 legacy surface is detected without inventing documented JSON flags', async () => {
  const calls = [];
  const outputs = new Map([
    ['--version', 'codex-cli 0.132.0\n'],
    ['plugin list --help', 'Usage: codex plugin list [OPTIONS]\n  -m, --marketplace <MARKETPLACE>\n'],
    ['plugin marketplace list --help', 'Usage: codex plugin marketplace list [OPTIONS]\n'],
  ]);
  const surface = await detectCodexPluginSurface('/fixture/codex', {
    run: async (_executable, args) => { calls.push(args); return { exitCode: 0, stdout: outputs.get(args.join(' ')) ?? '', stderr: '' }; },
  });
  assert.equal(surface.version, '0.132.0');
  assert.equal(surface.plugin_list_json, false);
  assert.equal(surface.marketplace_list_json, false);
  assert.deepEqual(buildPluginListArgs(surface, 'local-market'), ['plugin', 'list', '--marketplace', 'local-market']);
  assert.deepEqual(buildMarketplaceListArgs(surface), ['plugin', 'marketplace', 'list']);
  assert.equal(calls.length, 3);
});

test('JSON flags are used only when the running binary advertises them', async () => {
  const surface = await detectCodexPluginSurface('/fixture/codex', {
    run: async (_executable, args) => ({
      exitCode: 0,
      stdout: args[0] === '--version' ? 'codex-cli 0.200.0\n' : 'Options:\n  --json  Print JSON\n',
      stderr: '',
    }),
  });
  assert.deepEqual(buildPluginListArgs(surface), ['plugin', 'list', '--json']);
  assert.deepEqual(buildMarketplaceListArgs(surface), ['plugin', 'marketplace', 'list', '--json']);
});

test('legacy list parsers return structured identities and installation state', () => {
  assert.deepEqual(parseMarketplaceList('codex-cc-local\t/private/tmp/marketplace\n', { json: false }), [
    { name: 'codex-cc-local', root: '/private/tmp/marketplace' },
  ]);
  assert.deepEqual(parsePluginList(`Marketplace \`codex-cc-local\`\nPath: /tmp/marketplace.json\n  claude-delegator@codex-cc-local (installed, enabled)\n  other@codex-cc-local (not installed)\n`, { json: false }), [
    { name: 'claude-delegator', marketplace: 'codex-cc-local', installed: true, enabled: true },
    { name: 'other', marketplace: 'codex-cc-local', installed: false, enabled: false },
  ]);
});

test('current Codex JSON plugin list groups installed and available entries', () => {
  const output = JSON.stringify({
    installed: [{
      pluginId: 'claude-delegator@codex-cc-local',
      name: 'claude-delegator',
      marketplaceName: 'codex-cc-local',
      installed: true,
      enabled: true,
    }],
    available: [{
      pluginId: 'other@codex-cc-local',
      name: 'other',
      marketplaceName: 'codex-cc-local',
    }],
  });
  assert.deepEqual(parsePluginList(output, { json: true }), [
    { name: 'claude-delegator', marketplace: 'codex-cc-local', installed: true, enabled: true },
    { name: 'other', marketplace: 'codex-cc-local', installed: false, enabled: false },
  ]);
});

test('surface detection and parsers fail closed on command or schema mismatch', async () => {
  await assert.rejects(() => detectCodexPluginSurface('/fixture/codex', {
    run: async () => ({ exitCode: 2, stdout: '', stderr: 'sensitive details' }),
  }), /Codex plugin surface probe failed/);
  assert.throws(() => parseMarketplaceList('{"unexpected":true}', { json: true }), /unsupported marketplace JSON/);
  assert.throws(() => parsePluginList('free-form unrecognized output', { json: false }), /unrecognized plugin list/);
});
