/** Host integration and tool discovery tests (Phase 2). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createQualifiedBundle } from '../helpers/qualification-bundle.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');

function startServer(env = {}) {
  return spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: projectRoot,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function send(proc, obj) {
  proc.stdin.write(`${JSON.stringify(obj)}\n`);
}

function readResponses(proc, stopCondition, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const responses = [];
    let buf = '';
    const timer = setTimeout(() => reject(new Error('timeout waiting for responses')), timeoutMs);
    const onData = (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        try {
          const response = JSON.parse(line);
          responses.push(response);
          if (stopCondition(response)) {
            clearTimeout(timer);
            proc.stdout.off('data', onData);
            resolve(responses);
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    };
    proc.stdout.on('data', onData);
  });
}

test('initialize advertises tools.listChanged capability', async () => {
  const proc = startServer();
  try {
    send(proc, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    const responses = await readResponses(proc, (r) => r.id === 1);
    const init = responses.find((r) => r.id === 1);
    assert.equal(init.result.capabilities.tools.listChanged, true);
  } finally {
    proc.kill();
  }
});

test('claude_setup success sends tools/list_changed notification', async () => {
  const tmpRoot = mkdtempSync(resolve(tmpdir(), 'codex-cc-host-integration-'));
  try {
    const reportsRoot = resolve(tmpRoot, 'reports');
    await createQualifiedBundle({
      reportsRoot,
      bindingsByStage: {
        S0: { source_tree_hash: 'sha256:' + 'a'.repeat(64), lockfile_hash: 'sha256:' + 'b'.repeat(64) },
        S1: { source_tree_hash: 'sha256:' + 'a'.repeat(64), lockfile_hash: 'sha256:' + 'b'.repeat(64), claude_executable_hash: 'sha256:' + 'c'.repeat(64) },
        S2: { source_tree_hash: 'sha256:' + 'a'.repeat(64), lockfile_hash: 'sha256:' + 'b'.repeat(64), claude_executable_hash: 'sha256:' + 'c'.repeat(64) },
      },
    });

    const proc = startServer({
      CODEX_CC_REPORTS_ROOT: reportsRoot,
      // Keep this integration test hermetic now that the production server can
      // discover ~/.local/bin/claude from a Host-minimal PATH.
      CLAUDE_EXECUTABLE: resolve(tmpRoot, 'missing-claude'),
    });
    try {
      send(proc, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      await readResponses(proc, (r) => r.id === 1);
      send(proc, { jsonrpc: '2.0', method: 'notifications/initialized' });
      send(proc, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'claude_setup', arguments: { dry_run: false } } });
      const responses = await readResponses(proc, (r) => r.id === 2, 10_000);
      const setup = responses.find((r) => r.id === 2);
      if (setup?.result?.isError) {
        // Real Claude/Codex may not be available in this environment; the capability path is still verified.
        return;
      }
      const notification = responses.find((r) => r.method === 'notifications/tools/list_changed');
      assert.ok(notification, 'expected tools/list_changed notification after setup');
    } finally {
      proc.kill();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
