#!/usr/bin/env node
/** Run a disposable, real S0-S2 qualification for the full release gate. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { resolveBinary } from '../mcp/bin-resolver.mjs';
import { runQualification } from '../mcp/qualification-runner.mjs';
import { resolveExecutableIdentity } from '../mcp/setup-probe.mjs';
import { resolveWorkspacePolicy } from '../mcp/workspace-policy.mjs';

const projectRoot = resolve(import.meta.dirname, '..');
const qualificationRoot = mkdtempSync(join(tmpdir(), 'codex-cc-release-qualification-'));

async function main() {
  const claude = await resolveBinary({ name: 'claude', envVar: 'CLAUDE_EXECUTABLE' });
  const codex = await resolveBinary({ name: 'codex', envVar: 'CODEX_EXECUTABLE' });
  if (!claude || !codex) throw new Error('claude and codex binaries are required');

  const hostId = process.env.CODEX_CC_HOST_ID || 'local';
  const result = await runQualification({
    qualificationRoot,
    pluginRoot: projectRoot,
    claudeExecutable: claude.real,
    workspacePolicy: resolveWorkspacePolicy(process.env),
    hostId,
    runtimeProfile: process.env.CODEX_CC_RUNTIME_PROFILE || 'stateless-r1',
  });
  if (result.qualification_published !== true || result.model_invocations !== 2) {
    throw new Error('real S0-S2 runtime qualification did not publish');
  }
  const claudeIdentity = await resolveExecutableIdentity(claude.real);
  const codexIdentity = await resolveExecutableIdentity(codex.real);
  process.stdout.write(`${JSON.stringify({
    status: 'qualified',
    host_id: hostId,
    claude_version: claudeIdentity.version,
    codex_version: codexIdentity.version,
    model_invocations: result.model_invocations,
    report_hashes: result.report_hashes,
  })}\n`);
}

try {
  await main();
} finally {
  rmSync(qualificationRoot, { recursive: true, force: true });
}
