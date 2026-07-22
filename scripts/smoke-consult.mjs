#!/usr/bin/env node
/**
 * Manual S2 end-to-end smoke test.
 *
 * Sends a claude_consult request to the local MCP server and prints the
 * canonical JSON result.  This script is for manual validation only and is
 * not run by `npm test`.
 */

import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolveBinary } from '../mcp/bin-resolver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const workspace = resolve(projectRoot, '.tmp', 's2-e2e');
mkdirSync(workspace, { recursive: true });
writeFileSync(resolve(workspace, 'sample.mjs'), 'function add(a, b) { return a + b; }\n', 'utf8');

function send(proc, obj) {
  proc.stdin.write(JSON.stringify(obj) + '\n');
}

async function main() {
  const claude = await resolveBinary({ name: 'claude', envVar: 'CLAUDE_EXECUTABLE' });
  if (!claude) {
    console.error('claude binary not found on PATH; set CLAUDE_EXECUTABLE.');
    process.exit(2);
  }

  const proc = spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      CLAUDE_EXECUTABLE: claude.path,
      ALLOWED_WORKSPACE_ROOTS: workspace,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  let consultSent = false;
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      // eslint-disable-next-line no-console
      console.log(line);
      const response = JSON.parse(line);
      if (response.id === 1 && response.result && !consultSent) {
        consultSent = true;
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
      }
    }
  });

  proc.stderr.on('data', (chunk) => {
    console.error('server stderr:', chunk.toString());
  });

  send(proc, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'smoke-consult', version: '1.0.0' },
    },
  });

  setTimeout(() => proc.kill(), 60_000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
