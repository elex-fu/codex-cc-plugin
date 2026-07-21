import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  authorizeWorkspace,
  resolveWorkspacePolicy,
  workspacePolicyBindingDescriptor,
} from '../../mcp/workspace-policy.mjs';

async function withRoots(fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-cc-workspace-policy-'));
  const allowed = resolve(root, 'allowed');
  const nested = resolve(allowed, 'nested');
  const outside = resolve(root, 'outside');
  mkdirSync(nested, { recursive: true });
  mkdirSync(outside);
  const canonicalAllowed = realpathSync(allowed);
  const canonicalNested = realpathSync(nested);
  const canonicalOutside = realpathSync(outside);
  try { return await fn({ root, allowed, nested, outside, canonicalAllowed, canonicalNested, canonicalOutside }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

test('unset root configuration selects explicit request-scoped workspaces without binding one project', async () => {
  await withRoots(async ({ allowed, outside, canonicalAllowed, canonicalOutside }) => {
    const policy = resolveWorkspacePolicy({});
    assert.equal(policy.mode, 'request_scoped_explicit_v1');
    assert.deepEqual(policy.configured_roots, []);
    assert.deepEqual(workspacePolicyBindingDescriptor(policy), {
      version: 'workspace-policy-v1',
      mode: 'request_scoped_explicit_v1',
      configured_roots: [],
    });

    const first = await authorizeWorkspace(allowed, policy);
    const second = await authorizeWorkspace(outside, policy);
    assert.deepEqual(first, {
      ok: true,
      canonical: canonicalAllowed,
      allowed_roots: [canonicalAllowed],
      policy_mode: 'request_scoped_explicit_v1',
    });
    assert.equal(second.ok, true);
    assert.deepEqual(second.allowed_roots, [canonicalOutside]);
  });
});

test('configured roots are canonicalized, bound, and enforced for nested workspaces', async () => {
  await withRoots(async ({ root, allowed, nested, outside, canonicalAllowed, canonicalNested }) => {
    const alias = resolve(root, 'allowed-alias');
    symlinkSync(allowed, alias, 'dir');
    const policy = resolveWorkspacePolicy({ ALLOWED_WORKSPACE_ROOTS: `${alias}:${allowed}` });
    assert.equal(policy.mode, 'configured_roots_v1');
    assert.deepEqual(workspacePolicyBindingDescriptor(policy), {
      version: 'workspace-policy-v1',
      mode: 'configured_roots_v1',
      configured_roots: [canonicalAllowed],
    });

    const accepted = await authorizeWorkspace(nested, policy);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.canonical, canonicalNested);
    assert.deepEqual(accepted.allowed_roots, [canonicalNested]);

    const denied = await authorizeWorkspace(outside, policy);
    assert.deepEqual(denied, {
      ok: false,
      code: 'WORKSPACE_NOT_ALLOWED',
      message: 'workspace is not allowed',
    });
  });
});

test('workspace policy rejects relative, ambiguous, inaccessible, and invalid configured roots', async () => {
  await withRoots(async ({ allowed }) => {
    const policy = resolveWorkspacePolicy({});
    assert.equal((await authorizeWorkspace('relative/project', policy)).ok, false);
    assert.equal((await authorizeWorkspace(`${allowed}/../other`, policy)).ok, false);
    assert.equal((await authorizeWorkspace(resolve(allowed, 'missing'), policy)).ok, false);
    assert.throws(
      () => resolveWorkspacePolicy({ ALLOWED_WORKSPACE_ROOTS: 'relative/root' }),
      /absolute/i,
    );
    assert.throws(
      () => resolveWorkspacePolicy({ ALLOWED_WORKSPACE_ROOTS: `${allowed}:` }),
      /empty/i,
    );
  });
});
