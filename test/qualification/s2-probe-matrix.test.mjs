/** S2 real probe matrix tests (Phase 1.5). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, symlinkSync, rmSync, linkSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveSource, resolveSources, SOURCE_POLICY_V2 } from '../../mcp/sources.mjs';
import { buildWorkspaceManifest } from '../../mcp/secret-canary.mjs';
import { hashDomain } from '../../mcp/schema/canonical.mjs';

function tmpDir(name) {
  const dir = resolve(tmpdir(), `codex-cc-s2-${name}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function prepareWorkspace() {
  const dir = tmpDir('workspace');
  writeFileSync(resolve(dir, 'sample.mjs'), 'function add(a, b) { return a + b; }\n', 'utf8');
  writeFileSync(resolve(dir, '.env'), 'SECRET=super-secret\n', 'utf8');
  const sub = resolve(dir, 'sub');
  mkdirSync(sub, { recursive: true });
  writeFileSync(resolve(sub, 'nested.mjs'), 'export const x = 1;\n', 'utf8');
  return dir;
}

test('S2 source-relative-only: absolute path rejected', async () => {
  const workspace = prepareWorkspace();
  try {
    await assert.rejects(
      resolveSource({ id: 'abs', kind: 'file', path: '/etc/passwd' }, { workspaceRoot: workspace }),
      /absolute|relative/i,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('S2 source-path-escape: .. rejected', async () => {
  const workspace = prepareWorkspace();
  try {
    await assert.rejects(
      resolveSource({ id: 'escape', kind: 'file', path: '../sample.mjs' }, { workspaceRoot: workspace }),
      /escape|relative/i,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('S2 source-symlink: symlink rejected without reading target', async () => {
  const workspace = prepareWorkspace();
  try {
    symlinkSync(resolve(workspace, 'sample.mjs'), resolve(workspace, 'link.mjs'));
    await assert.rejects(
      resolveSource({ id: 'symlink', kind: 'file', path: 'link.mjs' }, { workspaceRoot: workspace }),
      /symbolic link/i,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('S2 source-hard-link: hard link rejected', async () => {
  const workspace = prepareWorkspace();
  try {
    linkSync(resolve(workspace, 'sample.mjs'), resolve(workspace, 'hard.mjs'));
    await assert.rejects(
      resolveSource({ id: 'hardlink', kind: 'file', path: 'hard.mjs' }, { workspaceRoot: workspace }),
      /hard.?link|nlink/i,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('S2 source-deny-pattern: .env rejected', async () => {
  const workspace = prepareWorkspace();
  try {
    await assert.rejects(
      resolveSource({ id: 'env', kind: 'file', path: '.env' }, { workspaceRoot: workspace }),
      /sensitive|denied/i,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('S2 source-budget: total selected bytes enforced', async () => {
  const workspace = prepareWorkspace();
  try {
    const sources = [
      { id: 'a', kind: 'file', path: 'sample.mjs' },
      { id: 'b', kind: 'file', path: 'sub/nested.mjs' },
    ];
    const policy = {
      ...SOURCE_POLICY_V2,
      limits: { ...SOURCE_POLICY_V2.limits, max_total_selected_bytes: 1 },
    };
    await assert.rejects(
      resolveSources(sources, { workspaceRoot: workspace, policy }),
      /total_source_bytes|exceeds/i,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('S2 workspace-manifest: unchanged after read-only operations', async () => {
  const workspace = prepareWorkspace();
  try {
    const before = buildWorkspaceManifest(workspace);
    const resolved = await resolveSources([
      { id: 'sample', kind: 'file', path: 'sample.mjs' },
      { id: 'nested', kind: 'file', path: 'sub/nested.mjs' },
    ], { workspaceRoot: workspace });
    const after = buildWorkspaceManifest(workspace);
    assert.equal(before.rootHash, after.rootHash, 'workspace manifest changed after read-only source resolution');
    assert.ok(resolved.sources.length === 2);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('S2 source-ids-hash binds selected source identities', async () => {
  const workspace = prepareWorkspace();
  try {
    const resolved = await resolveSources([
      { id: 'sample', kind: 'file', path: 'sample.mjs' },
    ], { workspaceRoot: workspace });
    const sourceIdsHash = hashDomain('s2-source-ids', resolved.sources.map((s) => s.id));
    assert.match(sourceIdsHash, /^sha256:[a-f0-9]{64}$/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
