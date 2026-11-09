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
  assert.equal(manifest.description, packageJson.description);
  assert.deepEqual(Object.keys(manifest).filter((key) => !allowedKeys.has(key)), []);
  assert.equal(typeof manifest.author?.name, 'string');
  assert.ok(manifest.author.name.length > 0);
  for (const keyword of ['development', 'implementation', 'patch', 'testing']) {
    assert.ok(manifest.keywords.includes(keyword), `missing managed-development keyword: ${keyword}`);
  }
  for (const field of ['displayName', 'shortDescription', 'longDescription', 'developerName', 'category']) {
    assert.equal(typeof manifest.interface?.[field], 'string', `missing interface.${field}`);
    assert.ok(manifest.interface[field].length > 0, `empty interface.${field}`);
  }
  assert.ok(Array.isArray(manifest.interface.capabilities));
  assert.deepEqual(manifest.interface.capabilities, ['Read', 'Write']);
  assert.ok(Array.isArray(manifest.interface.defaultPrompt));
  assert.ok(manifest.interface.defaultPrompt.length > 0 && manifest.interface.defaultPrompt.length <= 3);
  assert.ok(manifest.interface.defaultPrompt.every((prompt) => typeof prompt === 'string' && prompt.length <= 128));
  assert.ok(manifest.interface.defaultPrompt.some((prompt) => /implement/i.test(prompt)));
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

test('development skill packages default full-access and requested-restriction orchestration contracts', () => {
  const skill = readFileSync(resolve(projectRoot, 'skills', 'develop-with-claude', 'SKILL.md'), 'utf8');
  const fullAccess = readFileSync(
    resolve(projectRoot, 'skills', 'develop-with-claude', 'references', 'full-access.md'),
    'utf8',
  );
  assert.match(skill, /^---\nname: develop-with-claude\ndescription: .+\n---\n/);
  assert.match(skill, /claude_setup/);
  assert.match(skill, /claude_task_list/);
  assert.match(skill, /claude_task_create/);
  assert.match(skill, /claude_task_status/);
  assert.match(skill, /claude_task_run/);
  assert.match(skill, /claude_task_result/);
  assert.match(skill, /claude_task_continue/);
  assert.match(skill, /claude_task_decide/);
  assert.match(skill, /claude_task_cancel/);
  assert.match(skill, /claude_execute/);
  assert.match(fullAccess, /claude_execute_session_list/);
  assert.match(fullAccess, /resume_session_id/);
  assert.match(skill, /references\/full-access\.md/);
  assert.match(skill, /current operating-system user/);
  assert.match(fullAccess, /optionally `execution_mode: "full_access"` for compatibility; omit it for the default/);
  assert.match(skill, /Use `full_access` by default/);
  assert.match(skill, /honor the stricter stated\s+restriction/);
  assert.match(fullAccess, /not a containment boundary/);
  assert.match(fullAccess, /Do not call `claude_setup` first/);
  assert.match(fullAccess, /max_budget_usd/);
  assert.match(skill, /patch_test/);
  assert.match(skill, /patch_only/);
  assert.match(skill, /workspace_root/);
  assert.match(skill, /project_command_policy/);
  assert.match(skill, /diagnostic evidence only/);
  assert.match(skill, /TARGET_DIVERGED/);
  assert.match(skill, /git apply --check/);
  assert.match(skill, /candidate-verifier/);
  assert.match(skill, /actual candidate patch|actual patch/);
  assert.match(skill, /Never ask the Bridge to write the main workspace/);
  assert.match(skill, /Do not trigger this skill for/);
});

test('README documents restricted managed development and default full-access contracts', () => {
  const readme = readFileSync(resolve(projectRoot, 'README.md'), 'utf8');
  for (const marker of [
    'develop-with-claude',
    'claude_task_list',
    'patch_only',
    'patch_test',
    '.codex/claude-tasks.json',
    'TARGET_DIVERGED',
    'git apply --check',
    'Bridge never writes the main workspace',
    'claude_execute',
    'claude_execute_session_list',
    'resume_session_id',
    'max_budget_usd',
    'execution_mode',
    'full_access',
    'current operating-system user',
  ]) {
    assert.match(readme, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `README is missing ${marker}`);
  }
});
