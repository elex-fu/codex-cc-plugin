/** Private worker entry points. Only the Bridge launches these with a run claim. */

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { FULL_ACCESS_LIMITS } from './full-access-runtime.mjs';
import { fullAccessWorkspaceIdentity } from './full-access-session-store.mjs';
import { openFullAccessRunStore } from './full-access-run-store.mjs';
import { executeReservedFullAccess } from './full-access-tools.mjs';

async function main() {
  const [mode, stateRoot, identity, runId, first, second, ...argv] = process.argv.slice(2);
  if (!stateRoot || !identity || !runId || !first || !second) throw new Error('invalid worker invocation');
  const workspace = realpathSync(process.cwd());
  if (fullAccessWorkspaceIdentity(workspace) !== identity) throw new Error('worker workspace changed');
  const store = openFullAccessRunStore(stateRoot, identity);
  const run = store.get(runId);
  if (!run) throw new Error('missing run admission');

  if (mode === 'run') {
    const controller = new AbortController();
    process.once('SIGTERM', () => controller.abort());
    process.once('SIGINT', () => controller.abort());
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > FULL_ACCESS_LIMITS.task_characters * 6 + 4096) throw new Error('worker input too large');
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    await executeReservedFullAccess({
      stateRoot, workspace, identity, store, run, input, executable: first,
      timeoutMs: Number(second), signal: controller.signal,
    });
    return;
  }

  const ownerPid = Number(first);
  if (mode !== 'claude' || process.ppid !== ownerPid || store.claim(run, 'owner')?.pid !== ownerPid
    || !store.publishClaim(run, 'child', process.pid)) {
    process.exitCode = 1;
    return;
  }
  if (store.isCancelled(run)) {
    store.recordSpawnError(run, 'CANCELLED');
    process.exitCode = 1;
    return;
  }

  // We lead the supervisor's POSIX group. Keep the launcher alive to reap the
  // CLI when the group receives TERM, and stop the owned group on owner loss.
  process.on('SIGTERM', () => {});
  process.on('SIGINT', () => {});
  const watchdog = setInterval(() => {
    if (process.ppid !== ownerPid) process.kill(-process.pid, 'SIGKILL');
  }, 150);
  watchdog.unref();
  const child = spawn(second, argv, { stdio: 'inherit', shell: false });
  child.on('error', (error) => {
    store.recordSpawnError(run, (/** @type {NodeJS.ErrnoException} */ (error)).code ?? 'CLAUDE_PROCESS_FAILED');
  });
  child.once('close', (code) => {
    clearInterval(watchdog);
    process.exitCode = code ?? 1;
  });
}

main().catch(() => {
  process.stderr.write('[claude-delegator] full-access worker could not complete its protocol\n');
  process.exitCode = 1;
});
