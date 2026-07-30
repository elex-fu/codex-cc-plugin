/**
 * R2 turn-model adapter (plan §5.4).
 *
 * Bridges the deterministic turn loop to the real Claude CLI through the
 * existing sealed one-shot runtime adapter: every turn is a fresh,
 * stateless, fully-confined invocation (`--tools ''`, empty MCP config,
 * no hooks/memory/git instructions, ephemeral cwd, process-group
 * supervision). Context lives only in the prompt the runner injects —
 * never in a Claude session (plan §2.2: sessions are not state).
 *
 * The adapter's `--json-schema` enforcement gives the protocol a second
 * malformed-output barrier before the runner's own BatchV1 validation.
 */

import { runOneShotConsult } from './runtime-adapter.mjs';
import { BATCH_SCHEMA } from './schema/task-protocol.mjs';

/** System prompt for managed-task turns: protocol-only, no tool illusion. */
export const TURN_SYSTEM_PROMPT = [
  'You are a managed task executor inside a locked-down bridge. Codex is the coordinator and final decision maker.',
  'You have no tools and no filesystem access. The ONLY way to act is to reply with one BatchV1 JSON object per turn.',
  'Never output prose, markdown fences or explanations outside the JSON object.',
  'The bridge executes your batch and injects the structured results as the next user message.',
].join('\n');

export class ModelTurnError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'ModelTurnError';
    this.code = code;
  }
}

/**
 * @typedef {object} TurnUsage
 * @property {number | null} duration_ms
 * @property {number | null} cost_usd
 * @property {number | null} input_tokens
 * @property {number | null} output_tokens
 */

/**
 * Create the invokeModel function consumed by runTurnLoop.
 * @param {object} config
 * @param {string} config.executable
 * @param {string} [config.model]
 * @param {'low'|'medium'|'high'} [config.effort]
 * @param {string} [config.maxBudgetUsd] - per-turn CLI budget ceiling
 * @param {number} [config.timeoutMs]
 * @param {(opts: any) => Promise<any>} [config.spawn] - test seam
 * @returns {(turn: {prompt:string, turnIndex:number, signal?:AbortSignal}) => Promise<{text:string, usage:TurnUsage}>}
 */
export function createTurnModel({
  executable,
  model = 'sonnet',
  effort = 'medium',
  maxBudgetUsd = '0.5',
  timeoutMs = 300_000,
  spawn,
}) {
  return async ({ prompt, signal }) => {
    const capsule = { blocks: [{ type: 'system', content: TURN_SYSTEM_PROMPT }] };
    const result = await runOneShotConsult({
      executable,
      capsule,
      serializedCapsule: prompt,
      outputSchema: BATCH_SCHEMA,
      model,
      effort,
      maxBudgetUsd,
      timeoutMs,
      maxStdoutBytes: 1_048_576,
      signal,
      ...(spawn ? { spawn } : {}),
    });
    if (result.status !== 'success') {
      const failure = /** @type {Record<string, any>} */ (result);
      throw new ModelTurnError(
        typeof failure.error?.code === 'string' ? failure.error.code : 'MODEL_UNAVAILABLE',
        typeof failure.error?.message === 'string' ? failure.error.message : 'turn model invocation failed',
      );
    }
    // The adapter parsed the envelope against the batch schema; the runner
    // re-validates the canonical serialization fail-closed.
    return {
      text: JSON.stringify(result.value),
      usage: /** @type {TurnUsage} */ (result.usage),
    };
  };
}
