#!/usr/bin/env node
/**
 * Fake Claude runtime (S0.3).
 *
 * Bridges process-supervisor tests and integration tests by simulating
 * documented Claude CLI behaviors without invoking the real binary. Modes
 * match the S0.3 spec: success, slow, invalid-json, schema-error, auth-error,
 * child-process, ignore-term, overflow.
 *
 * The module exports an in-process `runFakeClaude()` for hermetic unit tests;
 * when executed directly it acts as a subprocess fixture that reads a capsule
 * from stdin and writes the appropriate envelope to stdout.
 */

import { fileURLToPath } from 'node:url';
import { spawn as spawnChild } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { CONSULT_OUTPUT_SCHEMA_VERSION } from './schema/consult-result.mjs';
import { computeResultHash } from './result-parser.mjs';

export const FAKE_MODES = Object.freeze([
  'success',
  'invalid-json',
  'schema-error',
  'auth-error',
  'non-zero',
  'slow',
  'ignore-term',
  'child-process',
  'overflow',
]);

const KNOWN_MODES = new Set(FAKE_MODES);

/** @param {string} value @returns {boolean} */
export function isFakeMode(value) {
  return KNOWN_MODES.has(value);
}

/**
 * Build the formal Claude one-shot JSON envelope.
 * @param {string|undefined} task
 * @returns {string}
 */
function buildSuccessEnvelope(task) {
  const structuredOutput = {
    schema_version: CONSULT_OUTPUT_SCHEMA_VERSION,
    status: 'completed',
    summary: `Fake analysis complete for task: ${String(task ?? '').slice(0, 80)}`,
    findings: [],
    uncertainties: [],
    recommended_actions: [],
  };
  const withHash = { ...structuredOutput, result_hash: computeResultHash(structuredOutput) };
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    structured_output: withHash,
  });
}

function buildSchemaErrorEnvelope() {
  const structuredOutput = {
    schema_version: CONSULT_OUTPUT_SCHEMA_VERSION,
    status: 'completed',
    unexpected_field: true,
  };
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    structured_output: structuredOutput,
  });
}

/**
 * Extract the user task from a capsule object.
 * @param {Record<string, unknown>} capsule
 * @returns {string}
 */
function extractTaskFromCapsule(capsule) {
  if (!capsule || typeof capsule !== 'object') return '';
  const blocks = /** @type {Array<Record<string, unknown>>|undefined} */ (capsule.blocks);
  if (!Array.isArray(blocks)) return '';
  const goalBlock = blocks.find((b) => b.type === 'context' && b.sub_type === 'user_goal');
  return typeof goalBlock?.content === 'string' ? goalBlock.content : '';
}

/**
 * Run the fake Claude and resolve once the simulated process "exits".
 * @param {object} opts
 * @param {string} opts.mode one of FAKE_MODES
 * @param {string} [opts.task] task text passed to the envelope
 * @param {number} [opts.delayMs=0] delay before "exiting" (slow mode)
 * @param {number} [opts.hangMs=0] time before second signal handled (ignore-term)
 * @param {string} [opts.markerDir] unused in-process hook; kept for API parity
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string}>}
 */
export async function runFakeClaude({
  mode,
  task = '',
  delayMs = 0,
  hangMs = 0,
  markerDir,
}) {
  if (!KNOWN_MODES.has(mode)) {
    throw new Error(`unknown fake-claude mode: ${mode}`);
  }

  if (delayMs > 0) {
    await sleep(delayMs);
  }

  switch (mode) {
    case 'success':
      return { exitCode: 0, stdout: buildSuccessEnvelope(task), stderr: '' };
    case 'invalid-json':
      return { exitCode: 0, stdout: '{ "status": "completed", broken ', stderr: '' };
    case 'schema-error':
      return {
        exitCode: 0,
        stdout: buildSchemaErrorEnvelope(),
        stderr: '',
      };
    case 'auth-error':
      return { exitCode: 1, stdout: '', stderr: 'Claude Code is not authenticated.' };
    case 'non-zero':
      return { exitCode: 1, stdout: '', stderr: 'simulated failure' };
    case 'slow':
      return { exitCode: 0, stdout: buildSuccessEnvelope(task), stderr: '' };
    case 'ignore-term':
      // Simulate a process that ignores the first TERM forever. In-process we
      // model this as a hang that never resolves under the test deadline.
      return new Promise((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('unreachable fake-claude: still ignoring TERM'));
        }, hangMs + 5000);
        if (timer.unref) timer.unref();
      });
    case 'child-process':
      return { exitCode: 2, stdout: '', stderr: 'child-process mode is available only in the executable fixture' };
    case 'overflow':
      // In-process overflow: emit a large burst that would exceed any reasonable
      // stdout budget and exit. Subprocess overflow writes continuously.
      return {
        exitCode: 0,
        stdout: 'x'.repeat(10_000_000),
        stderr: '',
      };
    default:
      throw new Error(`unhandled fake-claude mode: ${mode}`);
  }
}

/** @param {number} ms @returns {Promise<void>} */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Subprocess entry point. Reads a capsule from stdin, picks the mode from the
 * CLAUDE_FAKE_MODE environment variable, and writes the matching envelope.
 */
async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--version')) {
    process.stdout.write('Claude Code 2.1.206\n');
    return;
  }
  if (args.includes('--help')) {
    process.stdout.write('--setting-sources --settings --disable-slash-commands --no-chrome --strict-mcp-config --mcp-config --system-prompt --tools --permission-mode --output-format --json-schema --model --effort --max-budget-usd --no-session-persistence --session-id --resume --bare\n');
    return;
  }
  const modeIndex = args.indexOf('--fake-mode');
  const selectedMode = modeIndex === -1 ? (process.env.CLAUDE_FAKE_MODE || 'success') : args[modeIndex + 1];
  const mode = typeof selectedMode === 'string' ? selectedMode : '__missing_fake_mode__';
  if (!KNOWN_MODES.has(mode)) {
    process.stderr.write(`unknown fake-claude mode: ${mode}\n`);
    process.exit(2);
  }

  // Read full stdin.
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks).toString('utf8');

  /** @type {Record<string, unknown>} */
  let capsule = {};
  try {
    capsule = JSON.parse(input);
  } catch {
    // If stdin is not valid JSON, proceed with an empty task; this keeps the
    // fixture usable for tests that do not pass a capsule.
  }
  const task = extractTaskFromCapsule(capsule);

  if (mode === 'ignore-term') {
    process.on('SIGTERM', () => {
      // Ignore the first TERM; stay alive until KILL.
    });
    // Keep the event loop alive.
    setInterval(() => {}, 60_000);
    // Never exit.
    await new Promise(() => {});
    return;
  }

  if (mode === 'child-process') {
    const markerIndex = args.indexOf('--marker-dir');
    const markerDir = markerIndex === -1 ? undefined : args[markerIndex + 1];
    if (!markerDir) {
      process.stderr.write('child-process mode requires --marker-dir\n');
      process.exit(2);
    }
    mkdirSync(markerDir, { recursive: true });
    const grandchildMarker = `${markerDir}/grandchild-ready.json`;
    const parentMarker = `${markerDir}/parent-ready.json`;
    const grandchildSource = [
      "const { writeFileSync } = require('node:fs');",
      'const marker = process.argv[1];',
      "process.on('SIGTERM', () => {});",
      "writeFileSync(marker, JSON.stringify({ pid: process.pid, ppid: process.ppid, ready: true }));",
      'setInterval(() => {}, 60000);',
    ].join('\n');
    const grandchild = spawnChild(process.execPath, ['-e', grandchildSource, grandchildMarker], {
      detached: false,
      stdio: 'ignore',
    });
    const readyDeadline = Date.now() + 3_000;
    let grandchildReady = false;
    while (Date.now() < readyDeadline) {
      try {
        const marker = JSON.parse(readFileSync(grandchildMarker, 'utf8'));
        grandchildReady = marker.ready === true && marker.pid === grandchild.pid;
      } catch {
        // Marker is written only after the grandchild SIGTERM handler exists.
      }
      if (grandchildReady) break;
      await sleep(10);
    }
    if (!grandchildReady) {
      try { grandchild.kill('SIGKILL'); } catch {}
      throw new Error('grandchild did not become ready');
    }
    writeFileSync(parentMarker, JSON.stringify({ pid: process.pid, grandchild_pid: grandchild.pid, ready: true }));
    if (args.includes('--parent-exit-after-ready')) {
      process.exit(0);
    }
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
    return;
  }

  if (mode === 'overflow') {
    // Write continuously until killed.
    const chunk = 'x'.repeat(65_536);
    for (;;) {
      process.stdout.write(chunk);
      await sleep(0);
    }
  }

  if (mode === 'slow') {
    const delayMs = Number(process.env.CLAUDE_FAKE_DELAY_MS || 0);
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }

  switch (mode) {
    case 'success':
    case 'slow':
      process.stdout.write(buildSuccessEnvelope(task));
      process.exit(0);
      // falls through
    case 'invalid-json':
      process.stdout.write('{ "status": "completed", broken ');
      process.exit(0);
      // falls through
    case 'schema-error':
      process.stdout.write(buildSchemaErrorEnvelope());
      process.exit(0);
      // falls through
    case 'auth-error':
      process.stderr.write('Claude Code is not authenticated.');
      process.exit(1);
      // falls through
    case 'non-zero':
      process.stderr.write('simulated failure');
      process.exit(1);
      // falls through
    default:
      process.stderr.write(`unhandled fake-claude mode: ${mode}\n`);
      process.exit(2);
  }
}

// Guard: only run main when this file is executed directly, not when imported.
const here = fileURLToPath(import.meta.url);
const invoked = process.argv[1] && here === fileURLToPath(new URL(process.argv[1], 'file://'));
if (invoked) {
  main().catch((err) => {
    process.stderr.write(String(err));
    process.exit(2);
  });
}
