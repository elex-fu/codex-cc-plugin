import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deriveCurrentBindings } from '../../mcp/capability-bindings.mjs';

const HASH_C = `sha256:${'c'.repeat(64)}`;

async function withFixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cc-capability-bindings-'));
  const workspaceA = join(root, 'workspace-a');
  const workspaceB = join(root, 'workspace-b');
  try {
    for (const path of [
      '.codex-plugin/plugin.json',
      '.mcp.json',
      'package-lock.json',
      'skills/delegate-to-claude/SKILL.md',
      'qualification/stages/S0/qualification-manifest.json',
      'qualification/stages/S1/qualification-manifest.json',
      'qualification/stages/S2/qualification-manifest.json',
      'qualification/stages/S3/qualification-manifest.json',
      'mcp/server.mjs',
      'mcp/capsule.mjs',
      'mcp/result-parser.mjs',
      'mcp/sources.mjs',
      'mcp/workspace-policy.mjs',
      'mcp/secret-canary.mjs',
      'mcp/schema/canonical.mjs',
      'mcp/schema/consult-schema.mjs',
      'mcp/schema/error-envelope.mjs',
    ]) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), `${path}:v1\n`);
    }
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    return await fn({ root, workspaceA, workspaceB });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const deps = {
  resolveIdentity: async () => ({ status: 'ok', fileHash: HASH_C }),
  probeSurface: async () => ({ status: 'ok', presentFlags: ['--tools', '--json-schema'], missingFlags: [] }),
};

test('deriveCurrentBindings returns complete S0-S2 sha256 bindings', async () => {
  await withFixture(async ({ root, workspaceA }) => {
    const result = await deriveCurrentBindings({
      pluginRoot: root,
      claudeExecutable: '/fixture/claude',
      allowedRoots: [workspaceA],
    }, deps);
    assert.deepEqual(Object.keys(result.by_stage), ['S0', 'S1', 'S2']);
    for (const stage of Object.values(result.by_stage)) {
      for (const hash of Object.values(stage)) assert.match(hash, /^sha256:[0-9a-f]{64}$/);
    }
    assert.equal(result.by_stage.S1.claude_executable_hash, HASH_C);
  });
});

test('request-scoped workspace policy binds the authorization mode rather than an installation cwd', async () => {
  await withFixture(async ({ root }) => {
    const first = await deriveCurrentBindings({
      pluginRoot: root,
      claudeExecutable: '/fixture/claude',
      workspacePolicy: { version: 'workspace-policy-v1', mode: 'request_scoped_explicit_v1', configured_roots: [] },
    }, deps);
    const second = await deriveCurrentBindings({
      pluginRoot: root,
      claudeExecutable: '/fixture/claude',
      workspacePolicy: { version: 'workspace-policy-v1', mode: 'request_scoped_explicit_v1', configured_roots: [] },
    }, deps);
    assert.equal(first.by_stage.S2.source_policy_hash, second.by_stage.S2.source_policy_hash);
    assert.equal(first.binding_fingerprint, second.binding_fingerprint);
  });
});

test('runtime and policy mutations invalidate only their intended binding domains', async () => {
  await withFixture(async ({ root, workspaceA, workspaceB }) => {
    const first = await deriveCurrentBindings({ pluginRoot: root, claudeExecutable: '/fixture/claude', allowedRoots: [workspaceA] }, deps);
    writeFileSync(join(root, 'mcp', 'capsule.mjs'), 'capsule:v2\n');
    const codeChanged = await deriveCurrentBindings({ pluginRoot: root, claudeExecutable: '/fixture/claude', allowedRoots: [workspaceA] }, deps);
    assert.notEqual(codeChanged.by_stage.S0.source_tree_hash, first.by_stage.S0.source_tree_hash);
    assert.notEqual(codeChanged.by_stage.S2.capsule_schema_hash, first.by_stage.S2.capsule_schema_hash);
    assert.equal(codeChanged.by_stage.S2.server_artifact_hash, first.by_stage.S2.server_artifact_hash);

    writeFileSync(join(root, 'mcp', 'schema', 'consult-schema.mjs'), 'consult-schema:v2\n');
    const schemaChanged = await deriveCurrentBindings({ pluginRoot: root, claudeExecutable: '/fixture/claude', allowedRoots: [workspaceA] }, deps);
    assert.notEqual(schemaChanged.by_stage.S2.source_policy_hash, codeChanged.by_stage.S2.source_policy_hash);
    assert.notEqual(schemaChanged.by_stage.S2.capsule_schema_hash, codeChanged.by_stage.S2.capsule_schema_hash);

    const rootChanged = await deriveCurrentBindings({ pluginRoot: root, claudeExecutable: '/fixture/claude', allowedRoots: [workspaceB] }, deps);
    assert.notEqual(rootChanged.by_stage.S2.source_policy_hash, schemaChanged.by_stage.S2.source_policy_hash);
    assert.equal(rootChanged.by_stage.S2.capsule_schema_hash, schemaChanged.by_stage.S2.capsule_schema_hash);
  });
});

test('binding resolver rejects symlinks and missing build inputs', async () => {
  await withFixture(async ({ root, workspaceA }) => {
    const target = join(root, 'mcp', 'server.mjs');
    const linked = join(root, 'mcp', 'linked.mjs');
    symlinkSync(target, linked);
    await assert.rejects(
      () => deriveCurrentBindings({ pluginRoot: root, claudeExecutable: '/fixture/claude', allowedRoots: [workspaceA] }, deps),
      /symbolic link/i,
    );
  });

  await withFixture(async ({ root, workspaceA }) => {
    rmSync(join(root, 'package-lock.json'));
    await assert.rejects(
      () => deriveCurrentBindings({ pluginRoot: root, claudeExecutable: '/fixture/claude', allowedRoots: [workspaceA] }, deps),
      /package-lock|missing/i,
    );
  });
});
