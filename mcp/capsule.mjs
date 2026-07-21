/**
 * Capsule builder (S2.2).
 *
 * Builds a deterministic, versioned prompt capsule from resolved sources.
 * The capsule is a JSON object so boundary injection is handled by JSON
 * escaping rather than XML-style tags.
 *
 * Design reference: deep-design section 12.3.
 */

import { randomUUID } from 'node:crypto';
import {
  DOMAIN_BLOCK,
  DOMAIN_BLOCK_IDENTITY,
  DOMAIN_CAPSULE,
  DOMAIN_CAPSULE_IDENTITY,
  HASH_ALGORITHM,
  hashDomain,
} from './schema/canonical.mjs';

export const CAPSULE_SCHEMA_VERSION = '2.0';

/**
 * A resolved source descriptor flowing into the capsule. Kept structural (not a
 * full interface) because the builder only reads a fixed field set.
 * @typedef {object} CapsuleSource
 * @property {string} [id] logical source id
 * @property {string} [kind] "file" | "inline"
 * @property {string} [path] file path (file sources)
 * @property {string} [label] human label
 * @property {number} [line_start] inclusive start line
 * @property {number} [line_end] inclusive end line
 * @property {string} [content] textual content (inline, or pre-read file)
 * @property {string} [source_protection] resolver protection mode
 * @property {boolean} [truncated] whether content was truncated
 */

const BLOCK_IDENTITY_FIELDS = Object.freeze([
  'type',
  'sub_type',
  'source_id',
  'source_kind',
  'path',
  'label',
  'line_start',
  'line_end',
]);

/** @param {Record<string,unknown>} value @param {readonly string[]} fields */
function selectDefined(value, fields) {
  return Object.fromEntries(fields.filter((field) => value[field] !== undefined).map((field) => [field, value[field]]));
}

/**
 * Build a capsule from task context and resolved sources.
 * @param {object} opts
 * @param {string} opts.task user task text
 * @param {object} [opts.context]
 * @param {string[]} [opts.context.confirmed_facts]
 * @param {string[]} [opts.context.constraints]
 * @param {string[]} [opts.context.questions]
 * @param {CapsuleSource[]} opts.sources resolved sources from sources.mjs
 * @param {string} [opts.profile] review/analyze/plan
 * @param {string} [opts.model]
 * @param {string} [opts.turnId]
 * @param {string|null} [opts.checkpoint]
 * @returns {{capsule_schema_version:string,capsule_id:string,turn_id:string,checkpoint:(string|null),profile:string,model:string,blocks:Array<object & {block_hash:string,block_identity:string}>,capsule_hash:string,capsule_identity:string}}
 */
export function buildCapsule({
  task,
  context = {},
  sources = [],
  profile = 'review',
  model = 'sonnet',
  turnId = randomUUID(),
  checkpoint = null,
}) {
  if (!task || typeof task !== 'string') {
    throw new Error('task is required');
  }

  const seenSourceIds = new Set();
  for (const src of sources) {
    if (!src.id || typeof src.id !== 'string') continue;
    if (seenSourceIds.has(src.id)) {
      throw new Error(`duplicate source id: ${src.id}`);
    }
    seenSourceIds.add(src.id);
  }

  const capsuleId = randomUUID();
  const blocks = [];

  blocks.push({
    type: 'system',
    content: buildSystemPrompt(profile),
  });

  blocks.push({
    type: 'context',
    sub_type: 'user_goal',
    content: task,
  });

  if (context.confirmed_facts?.length) {
    blocks.push({
      type: 'context',
      sub_type: 'confirmed_facts',
      content: context.confirmed_facts.join('\n'),
    });
  }

  if (context.constraints?.length) {
    blocks.push({
      type: 'context',
      sub_type: 'constraints',
      content: context.constraints.join('\n'),
    });
  }

  if (context.questions?.length) {
    blocks.push({
      type: 'context',
      sub_type: 'questions',
      content: context.questions.join('\n'),
    });
  }

  for (const src of sources) {
    blocks.push(selectDefined({
      type: 'source',
      source_id: src.id,
      source_kind: src.kind,
      path: src.path,
      label: src.label,
      line_start: src.line_start,
      line_end: src.line_end,
      content: src.content,
      source_protection: src.source_protection,
      truncated: src.truncated,
    }, ['type', 'source_id', 'source_kind', 'path', 'label', 'line_start', 'line_end', 'content', 'source_protection', 'truncated']));
  }

  // Compute per-block hashes. `block_hash` binds to content (nested evidence
  // changes it — satisfies R1-F0-01/R1-F0-06). `block_identity` is the stable
  // per-block locator. Identity keys are excluded from the content hash so the
  // same logical evidence across environments matches.
  const blocksWithHash = blocks.map((b) => ({
    ...b,
    block_hash: hashDomain(DOMAIN_BLOCK, b),
    block_identity: hashDomain(DOMAIN_BLOCK_IDENTITY, selectDefined(b, BLOCK_IDENTITY_FIELDS)),
  }));

  const capsule = {
    capsule_schema_version: CAPSULE_SCHEMA_VERSION,
    hash_algorithm: HASH_ALGORITHM,
    capsule_id: capsuleId,
    turn_id: turnId,
    checkpoint,
    profile,
    model,
    blocks: blocksWithHash,
  };

  const capsuleContentCore = {
    capsule_schema_version: capsule.capsule_schema_version,
    hash_algorithm: capsule.hash_algorithm,
    checkpoint: capsule.checkpoint,
    profile: capsule.profile,
    model: capsule.model,
    blocks: capsule.blocks,
  };
  const capsuleHash = hashDomain(DOMAIN_CAPSULE, capsuleContentCore);
  const capsuleIdentityCore = { ...capsule, capsule_hash: capsuleHash };
  return {
    ...capsule,
    capsule_hash: capsuleHash,
    capsule_identity: hashDomain(DOMAIN_CAPSULE_IDENTITY, capsuleIdentityCore),
  };
}

/** @param {string} profile @returns {string} */
function buildSystemPrompt(profile) {
  return [
    'You are a subordinate reviewer. Codex remains the coordinator.',
    'You have no tools. Analyze only the supplied capsule.',
    'Return only the JSON object required by the supplied schema.',
    'Every evidence item must cite an existing source_id and supplied line range.',
    `Profile: ${profile}.`,
  ].join('\n');
}

/**
 * Serialize a capsule to the string sent to Claude via stdin.
 * @param {object} capsule
 * @returns {string}
 */
export function serializeCapsule(capsule) {
  return JSON.stringify(capsule);
}
