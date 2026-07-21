/**
 * Consult tool input SSOT (F0.3, F2.3, R2-F3-03/04).
 *
 * Single source of truth for both:
 *   1. The `inputSchema` advertised by `tools/list`, and
 *   2. The runtime validator that rejects bad consult requests.
 *
 * Keeping both in one place guarantees the advertised schema and the enforced
 * schema can never drift. The advertised shape exposes bounded inputs
 * (`task.maxLength`, `sources.maxItems`) and a model allowlist (`model.enum`).
 *
 * Validator: a small in-tree structural validator (no JSON-Schema deps). It
 * checks the fields the audit actually requires — maxLength on task, maxItems
 * on sources, model enum membership, and the `additionalProperties: false`
 * constraint that drops unknown top-level keys like `profile='write-everything'`
 * and `unknown_property`.
 */

/** Allowed review/plan/analyze profiles. */
export const PROFILES = /** @type {['analyze','review','plan']} */ (['analyze', 'review', 'plan']);

/**
 * Runtime shape of a consult `arguments` object, after schema validation has
 * confirmed required fields. Used by server.mjs to document the destructured
 * inputs without constraining the validator's `unknown` input.
 * @typedef {object} ConsultInput
 * @property {string} task
 * @property {string} workspace_root
 * @property {'analyze'|'review'|'plan'} [profile]
 * @property {'ephemeral'} [session_policy]
 * @property {{user_goal?:string, confirmed_facts?:string[], constraints?:string[], questions?:string[]}} [context]
 * @property {Array<{id:string, kind:'file'|'inline', path?:string, label?:string, content?:string, line_start?:number, line_end?:number}>} [sources]
 * @property {'sonnet'|'opus'|'haiku'} [model]
 * @property {'low'|'medium'|'high'} [effort]
 */

/** Allowed runtime models (allowlist, not free-form). */
export const MODELS = /** @type {['sonnet','opus','haiku']} */ (['sonnet', 'opus', 'haiku']);

/** Allowed effort levels. */
export const EFFORTS = /** @type {['low','medium','high']} */ (['low', 'medium', 'high']);

/** Hard input bounds. */
export const LIMITS = Object.freeze({
  TASK_MAX_LENGTH: 8_000,
  TASK_MAX_BYTES: 32_000,
  WORKSPACE_ROOT_MAX_LENGTH: 4_096,
  WORKSPACE_ROOT_MAX_BYTES: 4_096,
  SOURCES_MAX_ITEMS: 20,
  SOURCE_ID_MAX_LENGTH: 128,
  SOURCE_ID_MAX_BYTES: 128,
  SOURCE_PATH_MAX_LENGTH: 4_096,
  SOURCE_PATH_MAX_BYTES: 4_096,
  SOURCE_LABEL_MAX_LENGTH: 512,
  SOURCE_LABEL_MAX_BYTES: 512,
  SOURCE_CONTENT_MAX_LENGTH: 1_048_576,
  SOURCE_MAX_BYTES: 1_048_576,
  SOURCE_MAX_LINES: 50_000,
  TOTAL_SOURCE_MAX_BYTES: 3_670_016,
  TOTAL_SOURCE_MAX_LINES: 100_000,
  CONTEXT_MAX_BYTES: 262_144,
  CONTEXT_ITEM_MAX_LENGTH: 262_144,
  CONTEXT_STRINGS_MAX: 200,
  CAPSULE_MAX_BYTES: 4_194_304,
  PATH_SEGMENT_MAX_BYTES: 255,
});

/**
 * The advertised `inputSchema` for `claude_consult`. Published verbatim by the
 * server's tools/list handler.
 */
export const CONSULT_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task: { type: 'string', description: 'The analysis question or task.', maxLength: LIMITS.TASK_MAX_LENGTH },
    workspace_root: {
      type: 'string',
      description: 'Absolute workspace root.',
      maxLength: LIMITS.WORKSPACE_ROOT_MAX_LENGTH,
    },
    profile: { type: 'string', enum: PROFILES, default: 'review' },
    session_policy: { type: 'string', enum: ['ephemeral'], default: 'ephemeral' },
    context: {
      type: 'object',
      additionalProperties: false,
      properties: {
        user_goal: { type: 'string', maxLength: LIMITS.CONTEXT_ITEM_MAX_LENGTH },
        confirmed_facts: {
          type: 'array',
          maxItems: LIMITS.CONTEXT_STRINGS_MAX,
          items: { type: 'string', maxLength: LIMITS.CONTEXT_ITEM_MAX_LENGTH },
        },
        constraints: {
          type: 'array',
          maxItems: LIMITS.CONTEXT_STRINGS_MAX,
          items: { type: 'string', maxLength: LIMITS.CONTEXT_ITEM_MAX_LENGTH },
        },
        questions: {
          type: 'array',
          maxItems: LIMITS.CONTEXT_STRINGS_MAX,
          items: { type: 'string', maxLength: LIMITS.CONTEXT_ITEM_MAX_LENGTH },
        },
      },
    },
    sources: {
      type: 'array',
      maxItems: LIMITS.SOURCES_MAX_ITEMS,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1, maxLength: LIMITS.SOURCE_ID_MAX_LENGTH },
          kind: { type: 'string', enum: ['file', 'inline'] },
          path: { type: 'string', minLength: 1, maxLength: LIMITS.SOURCE_PATH_MAX_LENGTH },
          label: { type: 'string', maxLength: LIMITS.SOURCE_LABEL_MAX_LENGTH },
          content: { type: 'string', maxLength: LIMITS.SOURCE_CONTENT_MAX_LENGTH },
          line_start: { type: 'integer', minimum: 1 },
          line_end: { type: 'integer', minimum: 1 },
        },
        required: ['id', 'kind'],
      },
    },
    model: { type: 'string', enum: MODELS, default: 'sonnet' },
    effort: { type: 'string', enum: EFFORTS, default: 'medium' },
  },
  required: ['task', 'workspace_root'],
};

/**
 * Validate a raw consult `arguments` object against the advertised schema.
 * Returns a list of human-readable problems (empty == valid).
 *
 * @param {unknown} input
 * @returns {string[]} validation errors, empty when valid
 */
export function validateConsultInput(input) {
  /** @type {string[]} */
  const errs = [];
  if (!input || typeof input !== 'object') return ['input must be an object'];
  const args = /** @type {Record<string, unknown>} */ (input);

  const required = /** @type {string[]} */ (CONSULT_INPUT_SCHEMA.required ?? []);
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) errs.push(`missing required field: ${key}`);
  }

  if (args.task !== undefined) {
    if (typeof args.task !== 'string') errs.push('task must be a string');
    else {
      validateUnicodeString(args.task, 'task', errs, LIMITS.TASK_MAX_LENGTH);
      const bytes = Buffer.byteLength(args.task, 'utf8');
      if (bytes > LIMITS.TASK_MAX_BYTES) errs.push(`task exceeds UTF-8 byte limit ${LIMITS.TASK_MAX_BYTES} (${bytes})`);
    }
  }

  if (args.workspace_root !== undefined) {
    if (typeof args.workspace_root !== 'string') errs.push('workspace_root must be a string');
    else validateUnicodeString(args.workspace_root, 'workspace_root', errs, LIMITS.WORKSPACE_ROOT_MAX_LENGTH, LIMITS.WORKSPACE_ROOT_MAX_BYTES);
  }

  if (args.profile !== undefined && !PROFILES.includes(/** @type {'analyze'|'review'|'plan'} */ (args.profile))) {
    errs.push(`profile must be one of ${PROFILES.join(', ')}`);
  }
  if (args.session_policy !== undefined && args.session_policy !== 'ephemeral') {
    errs.push('session_policy must be "ephemeral"');
  }
  if (args.model !== undefined && !MODELS.includes(/** @type {'sonnet'|'opus'|'haiku'} */ (args.model))) {
    errs.push(`model must be an allowed model: ${MODELS.join(', ')}`);
  }
  if (args.effort !== undefined && !EFFORTS.includes(/** @type {'low'|'medium'|'high'} */ (args.effort))) {
    errs.push(`effort must be one of ${EFFORTS.join(', ')}`);
  }

  if (args.sources !== undefined) {
    if (!Array.isArray(args.sources)) {
      errs.push('sources must be an array');
    } else {
      if (args.sources.length > LIMITS.SOURCES_MAX_ITEMS) {
        errs.push(`sources exceeds maxItems ${LIMITS.SOURCES_MAX_ITEMS} (${args.sources.length})`);
      }
      const seenIds = new Set();
      args.sources.forEach((s, i) => {
        if (!s || typeof s !== 'object') {
          errs.push(`sources[${i}] must be an object`);
          return;
        }
        const src = /** @type {Record<string, unknown>} */ (s);
        if (typeof src.id !== 'string' || src.id.length === 0) errs.push(`sources[${i}].id must be a non-empty string`);
        else {
          validateUnicodeString(src.id, `sources[${i}].id`, errs, LIMITS.SOURCE_ID_MAX_LENGTH, LIMITS.SOURCE_ID_MAX_BYTES);
          if (seenIds.has(src.id)) errs.push(`sources[${i}].id is not unique (${src.id})`);
          else seenIds.add(src.id);
        }
        if (src.kind !== 'file' && src.kind !== 'inline') errs.push(`sources[${i}].kind must be file|inline`);
        if (src.label !== undefined) {
          if (typeof src.label !== 'string') errs.push(`sources[${i}].label must be a string`);
          else validateUnicodeString(src.label, `sources[${i}].label`, errs, LIMITS.SOURCE_LABEL_MAX_LENGTH, LIMITS.SOURCE_LABEL_MAX_BYTES);
        }
        if (src.kind === 'file') {
          if (typeof src.path !== 'string' || src.path.length === 0) errs.push(`sources[${i}].path is required for file sources`);
          else validateUnicodeString(src.path, `sources[${i}].path`, errs, LIMITS.SOURCE_PATH_MAX_LENGTH, LIMITS.SOURCE_PATH_MAX_BYTES);
          if (Object.hasOwn(src, 'content')) errs.push(`sources[${i}].content is forbidden for file sources`);
          validateLineRange(src, i, errs);
        }
        if (src.kind === 'inline') {
          if (typeof src.content !== 'string') errs.push(`sources[${i}].content is required for inline sources`);
          else {
            validateUnicodeString(src.content, `sources[${i}].content`, errs, LIMITS.SOURCE_CONTENT_MAX_LENGTH);
            const bytes = Buffer.byteLength(src.content, 'utf8');
            if (bytes > LIMITS.SOURCE_MAX_BYTES) errs.push(`sources[${i}].content exceeds UTF-8 byte limit ${LIMITS.SOURCE_MAX_BYTES}`);
          }
          for (const key of ['path', 'line_start', 'line_end']) {
            if (Object.hasOwn(src, key)) errs.push(`sources[${i}].${key} is forbidden for inline sources`);
          }
        }
        for (const key of Object.keys(src)) {
          if (!['id', 'kind', 'path', 'label', 'content', 'line_start', 'line_end'].includes(key)) {
            errs.push(`sources[${i}] has unknown property: ${key}`);
          }
        }
      });
    }
  }

  if (args.context !== undefined) {
    if (!args.context || typeof args.context !== 'object' || Array.isArray(args.context)) {
      errs.push('context must be an object');
    } else {
      const ctx = /** @type {Record<string, unknown>} */ (args.context);
      let contextBytes = 0;
      for (const key of Object.keys(ctx)) {
        if (!['user_goal', 'confirmed_facts', 'constraints', 'questions'].includes(key)) {
          errs.push(`context has unknown property: ${key}`);
        }
      }
      if (ctx.user_goal !== undefined) {
        if (typeof ctx.user_goal !== 'string') errs.push('context.user_goal must be a string');
        else {
          validateUnicodeString(ctx.user_goal, 'context.user_goal', errs, LIMITS.CONTEXT_ITEM_MAX_LENGTH);
          contextBytes += Buffer.byteLength(ctx.user_goal, 'utf8');
        }
      }
      for (const key of ['confirmed_facts', 'constraints', 'questions']) {
        const value = ctx[key];
        if (value === undefined) continue;
        if (!Array.isArray(value)) {
          errs.push(`context.${key} must be an array of strings`);
          continue;
        }
        if (value.length > LIMITS.CONTEXT_STRINGS_MAX) {
          errs.push(`context.${key} exceeds maxItems ${LIMITS.CONTEXT_STRINGS_MAX}`);
        }
        value.forEach((item, i) => {
          if (typeof item !== 'string') errs.push(`context.${key}[${i}] must be a string`);
          else {
            validateUnicodeString(item, `context.${key}[${i}]`, errs, LIMITS.CONTEXT_ITEM_MAX_LENGTH);
            contextBytes += Buffer.byteLength(item, 'utf8');
          }
        });
      }
      if (contextBytes > LIMITS.CONTEXT_MAX_BYTES) {
        errs.push(`context UTF-8 bytes exceed limit ${LIMITS.CONTEXT_MAX_BYTES} (${contextBytes})`);
      }
    }
  }

  // Top-level additionalProperties: false — reject `unknown_property` etc.
  for (const key of Object.keys(args)) {
    if (!(key in CONSULT_INPUT_SCHEMA.properties)) {
      errs.push(`unknown property: ${key}`);
    }
  }

  return errs;
}

/** @param {string} value @returns {boolean} */
function hasLoneSurrogate(value) {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** @param {string} value @param {string} field @param {string[]} errs @param {number} maxLength @param {number} [maxBytes] */
function validateUnicodeString(value, field, errs, maxLength, maxBytes) {
  if (value.length > maxLength) errs.push(`${field} exceeds maxLength ${maxLength} (${value.length})`);
  if (hasLoneSurrogate(value)) errs.push(`${field} contains an invalid Unicode surrogate`);
  if (maxBytes !== undefined) {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > maxBytes) errs.push(`${field} UTF-8 bytes exceed limit ${maxBytes} (${bytes})`);
  }
}

/** @param {Record<string, unknown>} source @param {number} index @param {string[]} errs */
function validateLineRange(source, index, errs) {
  for (const field of ['line_start', 'line_end']) {
    const value = source[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 1)) {
      errs.push(`sources[${index}].${field} must be a safe integer >= 1`);
    }
  }
  if (Number.isSafeInteger(source.line_start) && Number.isSafeInteger(source.line_end)
    && /** @type {number} */ (source.line_start) > /** @type {number} */ (source.line_end)) {
    errs.push(`sources[${index}] line range has line_start greater than line_end`);
  }
}
