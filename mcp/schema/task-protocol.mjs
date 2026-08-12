/**
 * R2 managed-development-task protocol SSOT (plan §4, §5, §7, §11, §12).
 *
 * Single source of truth for the four wire shapes exchanged between Codex,
 * the Bridge and Claude:
 *
 *   1. TaskSpecV1      — Codex → Bridge, task creation input;
 *   2. ActionV1        — Claude → Bridge, one gated action;
 *   3. BatchV1         — Claude → Bridge, one turn of ≤32 ordered actions;
 *   4. ResultBundleV1  — Bridge → Codex, candidate artifact + evidence.
 *
 * All schemas are compiled with the fail-closed subset compiler
 * (`json-schema.mjs`): unsupported keywords are compile errors, unknown
 * instance fields are rejected (`additionalProperties: false`), and no
 * coercion ever happens. Semantic checks that the subset cannot express
 * (per-action argument shapes, line-range ordering, finish coverage hash
 * presence) run in the validators below, never in callers.
 *
 * Path semantics (allowlist matching, protected-path denial, glob expansion)
 * are enforced by the workspace policy layer in later milestones; schemas
 * only guarantee relative, non-escaping path strings.
 */

import { compileSchema } from './json-schema.mjs';
import { hashDomain } from './canonical.mjs';

/** Hash domain for the protocol schema identity bound by capability gates. */
export const DOMAIN_TASK_PROTOCOL_SCHEMA = 'task-protocol-schema';

export const TASK_PROTOCOL_VERSION = 1;

export const TASK_KEY_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';
export const SHA256_PATTERN = '^sha256:[0-9a-f]{64}$';
export const COMMIT_SHA_PATTERN = '^[0-9a-f]{40}$';
export const TASK_ID_PATTERN = '^task_[A-Za-z0-9]{16,64}$';
export const ACTION_ID_PATTERN = '^act_[A-Za-z0-9]{8,64}$';
export const BATCH_ID_PATTERN = '^bat_[A-Za-z0-9]{8,64}$';
/** Relative paths only: no leading `/`, no `..` segment, no control chars. */
export const RELATIVE_PATH_PATTERN = '^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[^\\x00-\\x1f]{1,512}$';
export const GLOB_PATTERN = '^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[^\\x00-\\x1f]{1,512}$';
/** Task-owned seed artifacts never belong to the caller's repository scope. */
export const TASK_STATE_SEED_PREFIX = 'artifacts/seed-inputs/';

/**
 * Recognize the task-state seed namespace after harmless `.`/empty path
 * segments are normalized. This is intentionally broader than the canonical
 * path check used when reading persisted artifacts: callers must not smuggle
 * a task-owned path through a spelling variant such as `./artifacts/...`.
 * @param {unknown} path
 * @returns {boolean}
 */
export function isTaskStateSeedPath(path) {
  if (typeof path !== 'string') return false;
  const normalized = path.split('/').filter((segment) => segment !== '' && segment !== '.').join('/');
  const namespace = TASK_STATE_SEED_PREFIX.slice(0, -1);
  return normalized === namespace || normalized.startsWith(TASK_STATE_SEED_PREFIX);
}
export const COMMAND_ID_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';
export const CRITERION_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9-]{0,31}$';

/** Capability profiles; `patch_test` stays hidden until M4 qualification. */
export const TASK_PROFILES = /** @type {const} */ (['plan_only', 'patch_only', 'patch_test']);

/** Bounded budget envelope (plan §4.2). Absolute ceilings, not defaults. */
export const BUDGET_LIMITS = Object.freeze({
  // Deep-development ceiling. Wall time, cost, action count and cancellation
  // remain independent safety controls; this is not an unbounded loop.
  max_turns: Object.freeze({ minimum: 1, maximum: 1000 }),
  max_actions: Object.freeze({ minimum: 1, maximum: 2000 }),
  max_wall_time_ms: Object.freeze({ minimum: 60_000, maximum: 7_200_000 }),
  max_cost_usd: Object.freeze({ minimum: 0.01, maximum: 20 }),
  max_changed_files: Object.freeze({ minimum: 1, maximum: 32 }),
  max_patch_bytes: Object.freeze({ minimum: 1024, maximum: 1_048_576 }),
});

/** Batch execution caps (plan §5.3). */
export const MAX_BATCH_ACTIONS = 32;
export const MAX_ACCEPTANCE_CRITERIA = 5;

const sha256String = Object.freeze({ type: 'string', pattern: SHA256_PATTERN });
const globString = Object.freeze({ type: 'string', pattern: GLOB_PATTERN });
const taskKeyString = Object.freeze({ type: 'string', pattern: TASK_KEY_PATTERN });

export const TASK_SPEC_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    schema_version: { type: 'integer', enum: [TASK_PROTOCOL_VERSION] },
    task_key: taskKeyString,
    spec_revision: { type: 'integer', minimum: 1, maximum: 10_000 },
    workspace_root: { type: 'string', minLength: 1, maxLength: 1024 },
    base_revision: { type: 'string', pattern: COMMIT_SHA_PATTERN },
    objective: { type: 'string', minLength: 1, maxLength: 4096 },
    profile: { type: 'string', enum: [...TASK_PROFILES] },
    // §2.1/§4.2 determinism: when present, the bridge must run the task
    // with EXACTLY this resolved model + effort, and (when declared) the
    // Claude executable whose file hash matches — drift fails closed.
    model_policy: {
      type: 'object',
      properties: {
        resolved_model_id: { type: 'string', minLength: 1, maxLength: 128 },
        effort: { type: 'string', enum: ['low', 'medium', 'high'] },
        claude_executable_identity: sha256String,
      },
      required: ['resolved_model_id', 'effort'],
      additionalProperties: false,
    },
    allowed_paths: {
      type: 'array',
      items: globString,
      minItems: 0,
      maxItems: 64,
    },
    read_paths: {
      type: 'array',
      items: globString,
      minItems: 1,
      maxItems: 64,
    },
    acceptance_criteria: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_ACCEPTANCE_CRITERIA,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: CRITERION_ID_PATTERN },
          text: { type: 'string', minLength: 1, maxLength: 1024 },
        },
        required: ['id', 'text'],
        additionalProperties: false,
      },
    },
    command_ids: {
      type: 'array',
      items: { type: 'string', pattern: COMMAND_ID_PATTERN },
      minItems: 0,
      maxItems: 16,
    },
    budgets: {
      type: 'object',
      properties: {
        max_turns: { type: 'integer', ...BUDGET_LIMITS.max_turns },
        max_actions: { type: 'integer', ...BUDGET_LIMITS.max_actions },
        max_wall_time_ms: { type: 'integer', ...BUDGET_LIMITS.max_wall_time_ms },
        max_cost_usd: { type: 'number', ...BUDGET_LIMITS.max_cost_usd },
        max_changed_files: { type: 'integer', ...BUDGET_LIMITS.max_changed_files },
        max_patch_bytes: { type: 'integer', ...BUDGET_LIMITS.max_patch_bytes },
      },
      required: ['max_turns', 'max_actions', 'max_wall_time_ms', 'max_cost_usd', 'max_changed_files', 'max_patch_bytes'],
      additionalProperties: false,
    },
    depends_on: {
      type: 'array',
      items: taskKeyString,
      minItems: 0,
      maxItems: 16,
    },
    seed_patches: {
      type: 'array',
      minItems: 0,
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          artifact_hash: sha256String,
          patch_path: { type: 'string', pattern: RELATIVE_PATH_PATTERN, maxLength: 1024 },
          // Codex may provide an explicitly approved seed patch inline when
          // the target worktree is dirty. The Bridge hashes and persists it
          // under task state; it never writes this content into the target
          // checkout. `validateTaskSpec` enforces exactly one source.
          content: { type: 'string', minLength: 1, maxLength: BUDGET_LIMITS.max_patch_bytes.maximum },
        },
        required: ['artifact_hash'],
        additionalProperties: false,
      },
    },
  },
  required: [
    'schema_version',
    'task_key',
    'spec_revision',
    'workspace_root',
    'base_revision',
    'objective',
    'profile',
    'allowed_paths',
    'read_paths',
    'acceptance_criteria',
    'command_ids',
    'budgets',
    'depends_on',
    'seed_patches',
  ],
  additionalProperties: false,
});

/** Action types Claude may emit (plan §5). Anything else is rejected. */
export const ACTION_TYPES = /** @type {const} */ ([
  'read',
  'search',
  'apply_patch',
  'run_registered_command',
  'finish',
  'request_scope',
]);

/**
 * Per-type argument schemas. The subset compiler has no `oneOf`, so the
 * ActionV1 envelope schema accepts a generic object here and
 * `validateAction` dispatches on `type` — a type with no entry cannot
 * validate, keeping dispatch fail-closed.
 */
export const ACTION_ARGUMENT_SCHEMAS = Object.freeze({
  read: Object.freeze({
    type: 'object',
    properties: {
      path: { type: 'string', pattern: RELATIVE_PATH_PATTERN },
      line_start: { type: 'integer', minimum: 1, maximum: 1_000_000 },
      line_end: { type: 'integer', minimum: 1, maximum: 1_000_000 },
    },
    required: ['path'],
    additionalProperties: false,
  }),
  search: Object.freeze({
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 512 },
      is_regex: { type: 'boolean' },
      paths: { type: 'array', items: globString, minItems: 0, maxItems: 16 },
      max_results: { type: 'integer', minimum: 1, maximum: 1000 },
    },
    required: ['query'],
    additionalProperties: false,
  }),
  apply_patch: Object.freeze({
    type: 'object',
    properties: {
      format: { type: 'string', enum: ['unified_diff'] },
      patch: { type: 'string', minLength: 1, maxLength: BUDGET_LIMITS.max_patch_bytes.maximum },
    },
    required: ['format', 'patch'],
    additionalProperties: false,
  }),
  run_registered_command: Object.freeze({
    type: 'object',
    properties: {
      command_id: { type: 'string', pattern: COMMAND_ID_PATTERN },
    },
    required: ['command_id'],
    additionalProperties: false,
  }),
  finish: Object.freeze({
    type: 'object',
    properties: {
      summary: { type: 'string', minLength: 1, maxLength: 4096 },
      acceptance_coverage: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_ACCEPTANCE_CRITERIA,
        items: {
          type: 'object',
          properties: {
            criterion_id: { type: 'string', pattern: CRITERION_ID_PATTERN },
            artifact_hash: sha256String,
            evidence_hash: sha256String,
          },
          required: ['criterion_id'],
          additionalProperties: false,
        },
      },
      known_risks: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 1024 },
        minItems: 0,
        maxItems: 32,
      },
    },
    required: ['summary', 'acceptance_coverage', 'known_risks'],
    additionalProperties: false,
  }),
  request_scope: Object.freeze({
    type: 'object',
    properties: {
      requested_allowed_paths: { type: 'array', items: globString, minItems: 0, maxItems: 64 },
      requested_read_paths: { type: 'array', items: globString, minItems: 0, maxItems: 64 },
      requested_command_ids: {
        type: 'array',
        items: { type: 'string', pattern: COMMAND_ID_PATTERN },
        minItems: 0,
        maxItems: 16,
      },
      justification: { type: 'string', minLength: 1, maxLength: 2048 },
    },
    required: ['requested_allowed_paths', 'requested_read_paths', 'requested_command_ids', 'justification'],
    additionalProperties: false,
  }),
});

export const ACTION_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    schema_version: { type: 'integer', enum: [TASK_PROTOCOL_VERSION] },
    task_id: { type: 'string', pattern: TASK_ID_PATTERN },
    action_id: { type: 'string', pattern: ACTION_ID_PATTERN },
    type: { type: 'string', enum: [...ACTION_TYPES] },
    arguments: { type: 'object', properties: {} },
    reason: { type: 'string', minLength: 1, maxLength: 1024 },
  },
  required: ['schema_version', 'task_id', 'action_id', 'type', 'arguments', 'reason'],
  additionalProperties: false,
});

export const BATCH_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    schema_version: { type: 'integer', enum: [TASK_PROTOCOL_VERSION] },
    task_id: { type: 'string', pattern: TASK_ID_PATTERN },
    batch_id: { type: 'string', pattern: BATCH_ID_PATTERN },
    expected_checkpoint: sha256String,
    actions: {
      type: 'array',
      items: ACTION_SCHEMA,
      minItems: 1,
      maxItems: MAX_BATCH_ACTIONS,
    },
  },
  required: ['schema_version', 'task_id', 'batch_id', 'expected_checkpoint', 'actions'],
  additionalProperties: false,
});

/** Test evidence record bound to checkpoint + command definition (plan §8). */
const TEST_RECORD_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    command_id: { type: 'string', pattern: COMMAND_ID_PATTERN },
    checkpoint_hash: sha256String,
    command_definition_hash: sha256String,
    environment_hash: sha256String,
    exit_code: { type: 'integer', minimum: -1, maximum: 255 },
    duration_ms: { type: 'integer', minimum: 0, maximum: 7_200_000 },
    stdout_hash: sha256String,
    stderr_hash: sha256String,
    truncated: { type: 'boolean' },
    residual_processes: { type: 'integer', minimum: 0, maximum: 1024 },
  },
  required: [
    'command_id',
    'checkpoint_hash',
    'command_definition_hash',
    'environment_hash',
    'exit_code',
    'duration_ms',
    'stdout_hash',
    'stderr_hash',
    'truncated',
    'residual_processes',
  ],
  additionalProperties: false,
});

export const RESULT_BUNDLE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    schema_version: { type: 'integer', enum: [TASK_PROTOCOL_VERSION] },
    artifact_type: { type: 'string', enum: ['candidate_patch_v1'] },
    task_id: { type: 'string', pattern: TASK_ID_PATTERN },
    task_key: taskKeyString,
    task_spec_hash: sha256String,
    spec_revision: { type: 'integer', minimum: 1, maximum: 10_000 },
    base_revision: { type: 'string', pattern: COMMIT_SHA_PATTERN },
    checkpoint_hash: sha256String,
    patch_hash: sha256String,
    // Seeded-task compatibility fields. `patch`/`patch_hash` remain the
    // cumulative base→final artifact; these optional fields bind the second
    // seeded→final delta without changing legacy ResultBundle consumers.
    seed_set_hash: sha256String,
    seeded_tree_hash: { type: 'string', pattern: '^[0-9a-f]{40,64}$' },
    seeded_snapshot_hash: sha256String,
    final_tree_hash: { type: 'string', pattern: '^[0-9a-f]{40,64}$' },
    final_snapshot_hash: sha256String,
    task_delta_hash: sha256String,
    task_delta_binding_hash: sha256String,
    task_delta_path: { type: 'string', pattern: RELATIVE_PATH_PATTERN, maxLength: 1024 },
    task_delta: { type: 'string', maxLength: 32 * 1024 * 1024 },
    changed_files: {
      type: 'array',
      items: { type: 'string', pattern: RELATIVE_PATH_PATTERN },
      minItems: 0,
      maxItems: BUDGET_LIMITS.max_changed_files.maximum,
    },
    patch_path: { type: 'string', pattern: RELATIVE_PATH_PATTERN, maxLength: 1024 },
    acceptance_coverage: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_ACCEPTANCE_CRITERIA,
      items: {
        type: 'object',
        properties: {
          criterion_id: { type: 'string', pattern: CRITERION_ID_PATTERN },
          status: { type: 'string', enum: ['satisfied', 'not_verified'] },
          evidence_hash: sha256String,
        },
        required: ['criterion_id', 'status'],
        additionalProperties: false,
      },
    },
    test_records: { type: 'array', items: TEST_RECORD_SCHEMA, minItems: 0, maxItems: 16 },
    known_risks: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 1024 },
      minItems: 0,
      maxItems: 32,
    },
    usage: {
      type: 'object',
      properties: {
        turns: { type: 'integer', minimum: 0, maximum: 100_000 },
        actions: { type: 'integer', minimum: 0, maximum: 1_000_000 },
        wall_time_ms: { type: 'integer', minimum: 0, maximum: 86_400_000 },
        cost_usd: { type: 'number', minimum: 0, maximum: 10_000 },
      },
      required: ['turns', 'actions', 'wall_time_ms', 'cost_usd'],
      additionalProperties: false,
    },
    journal_hash: sha256String,
  },
  required: [
    'schema_version',
    'artifact_type',
    'task_id',
    'task_key',
    'task_spec_hash',
    'spec_revision',
    'base_revision',
    'checkpoint_hash',
    'patch_hash',
    'changed_files',
    'patch_path',
    'acceptance_coverage',
    'test_records',
    'known_risks',
    'usage',
    'journal_hash',
  ],
  additionalProperties: false,
});

/** All four wire schemas, frozen; identity input for capability binding. */
export const TASK_PROTOCOL_SCHEMAS = Object.freeze({
  task_spec: TASK_SPEC_SCHEMA,
  action: ACTION_SCHEMA,
  action_arguments: ACTION_ARGUMENT_SCHEMAS,
  batch: BATCH_SCHEMA,
  result_bundle: RESULT_BUNDLE_SCHEMA,
});

/**
 * Stable schema identity hash. Capability gates bind this so a protocol
 * drift hides the managed-task tools instead of silently reinterpreting
 * persisted journals (plan §16).
 */
export const TASK_PROTOCOL_SCHEMA_HASH = hashDomain(DOMAIN_TASK_PROTOCOL_SCHEMA, TASK_PROTOCOL_SCHEMAS);

const validateTaskSpecCompiled = compileSchema(TASK_SPEC_SCHEMA);
const validateActionEnvelope = compileSchema(ACTION_SCHEMA);
const validateBatchEnvelope = compileSchema(BATCH_SCHEMA);
const validateResultBundleCompiled = compileSchema(RESULT_BUNDLE_SCHEMA);
const argumentValidators = new Map(
  Object.entries(ACTION_ARGUMENT_SCHEMAS).map(([type, schema]) => [type, compileSchema(schema)]),
);

/**
 * Validate a TaskSpec. Persisted task rows may use the task-owned seed
 * namespace after inline content has been normalized; external callers may
 * not submit that namespace as a repository-relative patch_path.
 * @param {unknown} value
 * @param {{allowTaskStateSeedPaths?: boolean}} [options]
 */
export function validateTaskSpec(value, options = {}) {
  const result = validateTaskSpecCompiled(value);
  if (!result.valid) return result;
  const spec = /** @type {Record<string, any>} */ (value);
  /** @type {import('./json-schema.mjs').SchemaValidationError[]} */
  const errors = [];
  if (new Set(spec.depends_on).size !== spec.depends_on.length) {
    errors.push({ instance_path: '$.depends_on', keyword: 'unique', message: 'must not contain duplicate task keys' });
  }
  if (spec.depends_on.includes(spec.task_key)) {
    errors.push({ instance_path: '$.depends_on', keyword: 'acyclic', message: 'task must not depend on itself' });
  }
  if (spec.profile !== 'patch_test' && spec.command_ids.length > 0) {
    errors.push({ instance_path: '$.command_ids', keyword: 'profile', message: 'command_ids require the patch_test profile' });
  }
  if (spec.seed_patches.length > 0 && spec.profile === 'plan_only') {
    errors.push({ instance_path: '$.seed_patches', keyword: 'profile', message: 'seed_patches require patch capability (plan §10.1)' });
  }
  for (const [index, seed] of spec.seed_patches.entries()) {
    const hasPath = typeof seed.patch_path === 'string';
    const hasContent = typeof seed.content === 'string';
    if (hasPath === hasContent) {
      errors.push({
        instance_path: `$.seed_patches[${index}]`,
        keyword: 'seed_source',
        message: 'seed patch must provide exactly one of patch_path or content',
      });
    }
    if (hasPath && !options.allowTaskStateSeedPaths && isTaskStateSeedPath(seed.patch_path)) {
      errors.push({
        instance_path: `$.seed_patches[${index}].patch_path`,
        keyword: 'reserved_path',
        message: 'seed patch_path uses the reserved task-state seed namespace',
      });
    }
    if (hasContent && Buffer.byteLength(seed.content, 'utf8') > BUDGET_LIMITS.max_patch_bytes.maximum) {
      errors.push({
        instance_path: `$.seed_patches[${index}].content`,
        keyword: 'maxBytes',
        message: `seed patch content exceeds ${BUDGET_LIMITS.max_patch_bytes.maximum} UTF-8 bytes`,
      });
    }
  }
  const criterionIds = spec.acceptance_criteria.map(/** @param {{id:string}} c */ (c) => c.id);
  if (new Set(criterionIds).size !== criterionIds.length) {
    errors.push({ instance_path: '$.acceptance_criteria', keyword: 'unique', message: 'criterion ids must be unique' });
  }
  return { valid: errors.length === 0, errors };
}

/** @param {unknown} value */
export function validateAction(value) {
  const envelope = validateActionEnvelope(value);
  if (!envelope.valid) return envelope;
  const action = /** @type {Record<string, any>} */ (value);
  const validateArguments = argumentValidators.get(action.type);
  if (!validateArguments) {
    return { valid: false, errors: [{ instance_path: '$.type', keyword: 'enum', message: 'unknown action type' }] };
  }
  const args = validateArguments(action.arguments);
  if (!args.valid) {
    return {
      valid: false,
      errors: args.errors.map((error) => ({ ...error, instance_path: `$.arguments${error.instance_path.slice(1)}` })),
    };
  }
  /** @type {import('./json-schema.mjs').SchemaValidationError[]} */
  const errors = [];
  if (action.type === 'read') {
    const { line_start, line_end } = action.arguments;
    if (line_start !== undefined && line_end !== undefined && line_end < line_start) {
      errors.push({ instance_path: '$.arguments.line_end', keyword: 'minimum', message: 'must be at least line_start' });
    }
  }
  if (action.type === 'finish') {
    action.arguments.acceptance_coverage.forEach(/** @param {Record<string,any>} claim @param {number} index */ (claim, index) => {
      if (claim.artifact_hash === undefined && claim.evidence_hash === undefined) {
        errors.push({
          instance_path: `$.arguments.acceptance_coverage[${index}]`,
          keyword: 'required',
          message: 'coverage claim must reference an artifact_hash or evidence_hash (plan §5.5)',
        });
      }
    });
  }
  return { valid: errors.length === 0, errors };
}

/** @param {unknown} value */
export function validateBatch(value) {
  const envelope = validateBatchEnvelope(value);
  if (!envelope.valid) return envelope;
  const batch = /** @type {Record<string, any>} */ (value);
  /** @type {import('./json-schema.mjs').SchemaValidationError[]} */
  const errors = [];
  const seenActionIds = new Set();
  batch.actions.forEach(/** @param {Record<string,any>} action @param {number} index */ (action, index) => {
    const actionResult = validateAction(action);
    for (const error of actionResult.errors) {
      errors.push({ ...error, instance_path: `$.actions[${index}]${error.instance_path.slice(1)}` });
    }
    if (action.task_id !== batch.task_id) {
      errors.push({ instance_path: `$.actions[${index}].task_id`, keyword: 'const', message: 'must equal the batch task_id' });
    }
    if (seenActionIds.has(action.action_id)) {
      errors.push({ instance_path: `$.actions[${index}].action_id`, keyword: 'unique', message: 'duplicate action_id within batch' });
    }
    seenActionIds.add(action.action_id);
  });
  return { valid: errors.length === 0, errors };
}

/** @param {unknown} value */
export function validateResultBundle(value) {
  return validateResultBundleCompiled(value);
}
