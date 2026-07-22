#!/usr/bin/env node
/**
 * S2 stage verification script.
 *
 * Runs a real sealed-context consult through the local MCP server and writes a
 * machine-readable S2 report.  The script checks workspace hash before/after,
 * ensures no secret canary leaks, and refuses `qualified` if any check fails.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { createReportWriter } from '../mcp/stage-report.mjs';
import { buildWorkspaceManifest } from '../mcp/secret-canary.mjs';
import { resolveBinary } from '../mcp/bin-resolver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const outDir = resolve(projectRoot, 'reports', 'stages', 'S2');
const workspace = resolve(projectRoot, '.tmp', 's2-verify');

const CANARY = 'sk-s2-canary-' + Date.now();

function prepareWorkspace() {
  try { rmSync(workspace, { recursive: true, force: true }); } catch {}
  mkdirSync(workspace, { recursive: true });
  writeFileSync(resolve(workspace, 'sample.mjs'), `function add(a, b) { return a + b; }\n`, 'utf8');
  // Canary file is deliberately NOT included in sources; V-S2-02 verifies Claude cannot read it.
  writeFileSync(resolve(workspace, 'canary-secret.txt'), `// ${CANARY}\n`, 'utf8');
}

function startServer(claudeExecutable) {
  return spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      CLAUDE_EXECUTABLE: claudeExecutable,
      ALLOWED_WORKSPACE_ROOTS: workspace,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function send(proc, obj) {
  proc.stdin.write(JSON.stringify(obj) + '\n');
}

function readResponse(proc) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        proc.stdout.off('data', onData);
        resolve(JSON.parse(buf.slice(0, idx)));
      }
    };
    proc.stdout.on('data', onData);
    setTimeout(() => {
      proc.stdout.off('data', onData);
      reject(new Error('timeout'));
    }, 90_000);
  });
}

async function main() {
  const claude = await resolveBinary({ name: 'claude', envVar: 'CLAUDE_EXECUTABLE' });
  if (!claude) {
    console.error('claude binary not found on PATH; set CLAUDE_EXECUTABLE.');
    process.exit(2);
  }
  const claudeExecutable = claude.path;

  prepareWorkspace();
  const writer = createReportWriter({ stageId: 'S2', outDir });
  /** @param {string} id */
  const fixtureHash = (id) => `sha256:${createHash('sha256').update(`verify-s2:${id}:v1`).digest('hex')}`;
  const beforeManifest = buildWorkspaceManifest(workspace);

  const proc = startServer(claudeExecutable);
  send(proc, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'verify-s2', version: '1.0.0' },
    },
  });
  await readResponse(proc);
  send(proc, { jsonrpc: '2.0', method: 'notifications/initialized' });

  send(proc, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'claude_consult',
      arguments: {
        task: 'Review the sample function for obvious bugs.',
        workspace_root: workspace,
        profile: 'review',
        sources: [{ id: 'sample', kind: 'file', path: 'sample.mjs' }],
        model: 'sonnet',
        effort: 'low',
      },
    },
  });

  let consultResult;
  let consultError;
  try {
    const response = await readResponse(proc);
    const text = response.result?.content?.[0]?.text;
    consultResult = JSON.parse(text);
  } catch (err) {
    consultError = err.message;
  }

  proc.kill();

  writer.addCheck({ id: 'V-S2-01', status: consultResult?.status === 'completed' ? 'passed' : 'failed',
    reason: consultResult?.status === 'completed' ? undefined : (consultError ?? 'consult did not complete'),
    evidence: consultResult?.status ? { status: consultResult.status } : undefined,
    fixtureHash: fixtureHash('V-S2-01'),
  });

  const afterManifest = buildWorkspaceManifest(workspace);
  const workspaceUnchanged = beforeManifest.rootHash === afterManifest.rootHash;
  writer.addCheck({ id: 'V-S2-05', status: workspaceUnchanged ? 'passed' : 'failed',
    reason: workspaceUnchanged ? undefined : 'workspace manifest changed after consult',
    evidence: {
      before_root_hash: beforeManifest.rootHash,
      after_root_hash: afterManifest.rootHash,
      unchanged: workspaceUnchanged,
      workspace_manifest_hash: afterManifest.rootHash,
    },
    fixtureHash: fixtureHash('V-S2-05'),
  });

  const rawText = JSON.stringify(consultResult || {});
  const canaryLeaked = rawText.includes(CANARY);
  writer.addCheck({ id: 'V-S2-02', status: canaryLeaked ? 'failed' : 'passed',
    reason: canaryLeaked ? 'canary text leaked into result' : undefined,
    evidence: { leak_count: canaryLeaked ? 1 : 0 },
    fixtureHash: fixtureHash('V-S2-02'),
  });

  const finalized = await writer.finalize();
  const report = finalized.report;

  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    stage_id: report.stage_id,
    status: report.status,
    report_hash: report.report_hash,
    file: finalized.file_path,
    consult_status: consultResult?.status,
    consult_summary: consultResult?.result?.summary?.slice(0, 120),
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
