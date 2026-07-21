import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');

test('plugin manifest satisfies the distributable ingestion contract', () => {
  const manifest = JSON.parse(readFileSync(resolve(projectRoot, '.codex-plugin', 'plugin.json'), 'utf8'));
  const packageJson = JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8'));
  const allowedKeys = new Set([
    'id', 'name', 'version', 'description', 'skills', 'apps', 'mcpServers',
    'interface', 'author', 'homepage', 'repository', 'license', 'keywords',
  ]);
  assert.equal(manifest.name, 'claude-delegator');
  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  assert.equal(manifest.version.split('+', 1)[0], packageJson.version);
  assert.deepEqual(Object.keys(manifest).filter((key) => !allowedKeys.has(key)), []);
  assert.equal(typeof manifest.author?.name, 'string');
  assert.ok(manifest.author.name.length > 0);
  for (const field of ['displayName', 'shortDescription', 'longDescription', 'developerName', 'category']) {
    assert.equal(typeof manifest.interface?.[field], 'string', `missing interface.${field}`);
    assert.ok(manifest.interface[field].length > 0, `empty interface.${field}`);
  }
  assert.ok(Array.isArray(manifest.interface.capabilities));
  assert.deepEqual(manifest.interface.capabilities, ['Read']);
  assert.ok(Array.isArray(manifest.interface.defaultPrompt));
  assert.ok(manifest.interface.defaultPrompt.length > 0 && manifest.interface.defaultPrompt.length <= 3);
  assert.ok(manifest.interface.defaultPrompt.every((prompt) => typeof prompt === 'string' && prompt.length <= 128));
  assert.match(packageJson.engines.node, /^>=\d+/);
});

test('plugin component paths remain relative, contained and present', () => {
  const manifest = JSON.parse(readFileSync(resolve(projectRoot, '.codex-plugin', 'plugin.json'), 'utf8'));
  const realRoot = realpathSync(projectRoot);
  for (const field of ['skills', 'mcpServers']) {
    const path = manifest[field];
    assert.match(path, /^\.\//);
    const candidate = resolve(projectRoot, path);
    assert.ok(realpathSync(candidate).startsWith(`${realRoot}/`));
    assert.equal(existsSync(candidate), true);
  }
});

test('.mcp.json points to server.mjs with relative cwd', () => {
  const mcp = JSON.parse(readFileSync(resolve(projectRoot, '.mcp.json'), 'utf8'));
  const server = mcp.mcpServers['claude-delegator'];
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['./mcp/server.mjs']);
  assert.equal(server.cwd, '.');
});

test('skill file exists and references claude_consult', () => {
  const skill = readFileSync(resolve(projectRoot, 'skills', 'delegate-to-claude', 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\nname: delegate-to-claude\ndescription: .+\n---\n/);
  assert.match(skill, /claude_consult/);
  assert.match(skill, /When to use/);
  assert.match(skill, /When NOT to use/);
});
