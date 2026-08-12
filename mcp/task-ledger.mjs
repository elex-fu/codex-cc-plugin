/**
 * R2 task ledger (plan §5.1, §5.2, §12).
 *
 * SQLite-backed authoritative state for managed development tasks. Claude
 * sessions are never a state source: this ledger — tasks, actions, batches
 * and the hash-chained journal — is the only record the Bridge trusts.
 *
 * Guarantees:
 *   - Idempotent identity: `(task_key, workspace_identity_hash,
 *     base_revision)` is unique; same TaskSpec + same base retries return
 *     the existing task instead of re-applying actions (plan §2).
 *   - Action/batch idempotency: `(task_id, action_id)` /
 *     `(task_id, batch_id)` unique; identical replay returns the original
 *     result, diverging payload is reported as a conflict (plan §5.1/§5.3).
 *   - Checkpoint consistency: journal append + checkpoint advance happen in
 *     one transaction; the stored checkpoint is always derivable from
 *     `sha256(journal_tip || changed_manifest || task_spec)` (plan §5.2).
 *   - Crash recovery: WAL + synchronous=FULL; on boot all RUNNING tasks
 *     transition to `interrupted` (journaled) and wait for an explicit
 *     Codex resume/cancel decision; quiescent non-terminal states keep
 *     their control-point semantics (plan §4.1).
 *   - Lease/fencing columns are part of the schema from day one; M0 is
 *     single-writer (lease_owner = bridge instance id), multi-worker
 *     executors enable later (plan §12).
 *
 * Requires `node:sqlite` (Node ≥ 22.5). Callers must gate on
 * `isTaskLedgerSupported()` — like every other capability in this plugin,
 * absence fails closed instead of degrading to a weaker store.
 */

import { canonicalJson, hashDomain } from './schema/canonical.mjs';

/**
 * Optional capability load: `node:sqlite` is unavailable below Node 22.5.
 * A literal dynamic import keeps the module packageable (the artifact
 * builder forbids CommonJS-style loading) while the try/catch makes absence
 * fail closed instead of crashing the whole server at import time.
 * @type {typeof import('node:sqlite') | null}
 */
let sqlite = null;
try {
  sqlite = await import('node:sqlite');
} catch {
  sqlite = null;
}

/** @type {typeof import('node:sqlite').DatabaseSync | null} */
const DatabaseSync = sqlite?.DatabaseSync ?? null;

/** Hash domains local to the ledger (see task-protocol.mjs precedent). */
export const DOMAIN_TASK_JOURNAL_ENTRY = 'task-journal-entry';
export const DOMAIN_TASK_CHECKPOINT = 'task-checkpoint';
export const DOMAIN_TASK_CHANGED_MANIFEST = 'task-changed-manifest';

/** Manifest hash before any patch: the canonical empty file set. */
export const EMPTY_CHANGED_MANIFEST_HASH = hashDomain(DOMAIN_TASK_CHANGED_MANIFEST, []);

export const TASK_STATES = Object.freeze([
  'created',
  'running',
  'awaiting_review',
  'failed',
  'cancelled',
  'blocked',
  'interrupted',
  'accepted',
  'abandoned',
]);

/** States a task can never leave (plan §4.1); `failed` is retryable. */
export const TERMINAL_TASK_STATES = Object.freeze(['accepted', 'abandoned', 'cancelled']);

/**
 * The only legitimate reasons a task sits in `blocked` (plan §4.3/§12.1).
 * VERSION_DRIFT is reserved for capability-binding drift handling (§16).
 */
export const BLOCKED_REASONS = Object.freeze([
  'TEST_MODIFICATION_APPROVAL_REQUIRED',
  'SCOPE_APPROVAL_REQUIRED',
  'BUDGET_EXHAUSTED',
  'MODEL_STUCK',
  'VERSION_DRIFT',
]);

/** Ledger-local error codes (plan §13 subset the ledger can produce). */
export const TASK_LEDGER_ERROR_CODES = Object.freeze([
  'TASK_LEDGER_UNAVAILABLE',
  'TASK_NOT_FOUND',
  'TASK_CONFLICT',
  'ACTION_CONFLICT',
  'STALE_CHECKPOINT',
  'STALE_STATE',
  'INVALID_TRANSITION',
]);

/** Error raised only for ledger misuse; expected conflicts are returned. */
export class TaskLedgerError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'TaskLedgerError';
    if (!TASK_LEDGER_ERROR_CODES.includes(/** @type {any} */ (code))) {
      throw new Error(`unknown ledger error code: ${code}`);
    }
    this.code = code;
  }
}

/**
 * Describe the ledger runtime gate without exposing implementation details or
 * host paths. The readiness surface can use this reason while callers that
 * only need a boolean continue to use `isTaskLedgerSupported()`.
 * @returns {{available: boolean, reason: string}}
 */
export function taskLedgerCapability() {
  return DatabaseSync !== null
    ? { available: true, reason: 'node:sqlite available' }
    : { available: false, reason: 'node:sqlite unavailable; requires Node >= 22.5' };
}

/** @returns {boolean} whether `node:sqlite` is available on this runtime */
export function isTaskLedgerSupported() {
  return taskLedgerCapability().available;
}

// The canonical tasks schema — shared by fresh databases and the identity
// migration's table rebuild, so the two can never drift apart. Additive
// columns that older databases gain via ALTER (task_spec_json,
// blocked_reason, genesis_hash, seed_set_hash) live here directly.
const TASKS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  task_key TEXT NOT NULL,
  spec_revision INTEGER NOT NULL,
  task_spec_hash TEXT NOT NULL,
  task_spec_json TEXT,
  parent_task_id TEXT,
  seed_artifact_hashes TEXT NOT NULL DEFAULT '[]',
  workspace_identity_hash TEXT NOT NULL,
  workspace_snapshot_hash TEXT,
  base_revision TEXT NOT NULL,
  state TEXT NOT NULL,
  profile TEXT NOT NULL,
  current_checkpoint TEXT NOT NULL,
  changed_file_manifest_hash TEXT NOT NULL,
  claude_session_id TEXT,
  lease_owner TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  budget_used TEXT NOT NULL DEFAULT '{}',
  terminal_reason TEXT,
  blocked_reason TEXT,
  genesis_hash TEXT,
  seed_set_hash TEXT NOT NULL,
  UNIQUE (task_key, workspace_identity_hash, base_revision, seed_set_hash)
);`;

// Explicit column list for the identity migration's INSERT ... SELECT —
// column ORDER differs between database generations, names do not.
const TASKS_COLUMNS = [
  'task_id', 'task_key', 'spec_revision', 'task_spec_hash', 'task_spec_json',
  'parent_task_id', 'seed_artifact_hashes', 'workspace_identity_hash',
  'workspace_snapshot_hash', 'base_revision', 'state', 'profile',
  'current_checkpoint', 'changed_file_manifest_hash', 'claude_session_id',
  'lease_owner', 'lease_epoch', 'created_at', 'updated_at', 'expires_at',
  'budget_used', 'terminal_reason', 'blocked_reason', 'genesis_hash',
  'seed_set_hash',
].join(', ');

const SCHEMA_SQL = `
${TASKS_TABLE_SQL}
CREATE TABLE IF NOT EXISTS actions (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  action_id TEXT NOT NULL,
  batch_id TEXT,
  request_hash TEXT NOT NULL,
  expected_checkpoint TEXT NOT NULL,
  result_hash TEXT,
  resulting_checkpoint TEXT,
  state TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY (task_id, action_id)
);
CREATE TABLE IF NOT EXISTS batches (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  batch_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  expected_checkpoint TEXT NOT NULL,
  result_hash TEXT,
  resulting_checkpoint TEXT,
  state TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY (task_id, batch_id)
);
CREATE TABLE IF NOT EXISTS journal (
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  seq INTEGER NOT NULL,
  entry_hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, seq)
);
`;

const GENESIS_HASH = `sha256:${'0'.repeat(64)}`;

/** Seed-set identity component (plan §12.1): normalized hash of the sorted seed artifact hashes. */
const DOMAIN_TASK_SEED_SET = 'task-seed-set';

/** @param {string[]} seedArtifactHashes */
function seedSetHashOf(seedArtifactHashes) {
  return hashDomain(DOMAIN_TASK_SEED_SET, [...seedArtifactHashes].sort());
}

/**
 * Journal chain: each entry binds the previous tip so any journal rewrite
 * invalidates every downstream checkpoint (plan §5.2).
 * @param {string} prevHash @param {string} taskId @param {string} kind @param {unknown} payload
 */
function computeEntryHash(prevHash, taskId, kind, payload) {
  return hashDomain(DOMAIN_TASK_JOURNAL_ENTRY, { prev_hash: prevHash, task_id: taskId, kind, payload });
}

/**
 * The single checkpoint definition cited by optimistic concurrency, test
 * evidence and result bundles (plan §5.2).
 * @param {string} journalTipHash @param {string} changedFileManifestHash @param {string} taskSpecHash
 */
export function computeCheckpoint(journalTipHash, changedFileManifestHash, taskSpecHash) {
  return hashDomain(DOMAIN_TASK_CHECKPOINT, {
    journal_tip_hash: journalTipHash,
    changed_file_manifest_hash: changedFileManifestHash,
    task_spec_hash: taskSpecHash,
  });
}

/**
 * @typedef {object} TaskLedger
 * @property {(record: Record<string, any>) => {status:'created'|'existing'|'conflict', task: Record<string, any>}} createTask
 * @property {(taskId: string) => Record<string, any> | null} getTask
 * @property {(taskKey: string, workspaceIdentityHash: string, baseRevision: string, seedSetHash?: string) => Record<string, any> | null} findTaskByIdentity
 * @property {(workspaceIdentityHash: string) => Array<Record<string, any>>} listActiveTasksByWorkspace
 * @property {(workspaceIdentityHash: string, options?: {states?: string[], limit?: number}) => Array<Record<string, any>>} listTasksByWorkspace
 * @property {(nowIso: string) => Array<Record<string, any>>} listExpiredTerminalTasks
 * @property {(input: Record<string, any>) => Record<string, any>} recordAction
 * @property {(input: Record<string, any>) => Record<string, any>} recordPatchAction
 * @property {(input: Record<string, any>) => Record<string, any>} recordCommandAction
 * @property {(input: Record<string, any>) => Record<string, any>} recordBatch
 * @property {(taskId: string, input: {to:string, from?:string[], terminalReason?:string, blockedReason?:string, kind?:string, payload?:unknown}) => Record<string, any>} transitionState
 * @property {(taskId: string) => {tip_hash:string, seq:number}} journalTip
 * @property {(taskId: string, revision: {spec_revision:number, task_spec_hash:string, task_spec:unknown}) => Record<string, any>} reviseTaskSpec
 * @property {(taskId: string, limit?: number) => Array<Record<string, any>>} recentJournal
 * @property {(taskId: string, kind: string) => Record<string, any> | null} latestJournalOfKind
 * @property {(taskId: string, snapshotHash: string) => Record<string, any>} sealSnapshot
 * @property {(taskId: string, binding: {policy_hash:string, resolved:Array<{command_id:string, command_definition_hash:string, executable_identity?:{realpath:string, sha256:string, size:number, qualification_id?:string}}>}) => Record<string, any>} sealCommandPolicy
 * @property {(taskId: string) => boolean} verifyCheckpoint
 * @property {(taskId: string) => {valid: boolean, entries: number, reason?: string}} verifyJournalChain
 * @property {(taskId: string, budgetUsed: Record<string, unknown>) => void} updateBudgetUsed
 * @property {(taskId: string) => Set<string>} listActionResultHashes
 * @property {(taskId: string, batchId: string) => Record<string, any> | null} getBatch
 * @property {(taskId: string, actionId: string) => Record<string, any> | null} getAction
 * @property {(taskId: string) => Array<Record<string, any>>} listActions
 * @property {() => number} markInterruptedOnBoot
 * @property {(taskId: string, owner: string) => {acquired:boolean, lease_epoch:number}} acquireLease
 * @property {() => void} close
 */

/**
 * Open (or create) the ledger at `dbPath`. WAL allows status/cancel readers
 * while the single writer executes (plan §12).
 * @param {string} dbPath
 * @param {{bridgeInstanceId?: string, now?: () => number}} [options]
 * @returns {TaskLedger}
 */
export function openTaskLedger(dbPath, { bridgeInstanceId = 'bridge-local', now = () => Date.now() } = {}) {
  if (!DatabaseSync) {
    throw new TaskLedgerError('TASK_LEDGER_UNAVAILABLE', 'node:sqlite is unavailable on this runtime (requires Node >= 22.5)');
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA_SQL);
  // Schema migration (additive only): M1 stores the validated TaskSpec with
  // the task row — it is the authorization source for the action gate.
  const columns = db.prepare("SELECT name FROM pragma_table_info('tasks')").all()
    .map((row) => /** @type {Record<string, any>} */ (row).name);
  if (!columns.includes('task_spec_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN task_spec_json TEXT');
  }
  // Structured blocked reason (plan §12.1): every transition INTO blocked
  // must name why; leaving blocked clears it.
  if (!columns.includes('blocked_reason')) {
    db.exec('ALTER TABLE tasks ADD COLUMN blocked_reason TEXT');
  }
  // Checkpoint genesis root (plan §5.2): the journal's first entry chains
  // from sha256(workspace_snapshot ‖ base_revision ‖ seed_set). NULL marks
  // pre-genesis rows, whose chains keep the legacy zero root.
  if (!columns.includes('genesis_hash')) {
    db.exec('ALTER TABLE tasks ADD COLUMN genesis_hash TEXT');
  }
  // Task identity includes the seed set (plan §12.1/§4.4): the same
  // task_key on the same base with a DIFFERENT seed chain is a different
  // task, not a conflict. Added nullable, backfilled from
  // seed_artifact_hashes, then enforced by the rebuilt UNIQUE constraint.
  if (!columns.includes('seed_set_hash')) {
    db.exec('ALTER TABLE tasks ADD COLUMN seed_set_hash TEXT');
  }
  {
    const rows = /** @type {Array<Record<string, any>>} */ (
      db.prepare('SELECT task_id, seed_artifact_hashes FROM tasks WHERE seed_set_hash IS NULL').all()
    );
    const backfill = db.prepare('UPDATE tasks SET seed_set_hash = ? WHERE task_id = ?');
    for (const row of rows) {
      backfill.run(seedSetHashOf(JSON.parse(row.seed_artifact_hashes)), row.task_id);
    }
  }
  // SQLite cannot alter a table-level UNIQUE constraint; rebuild the table
  // when the identity key still lacks seed_set_hash. Child tables reference
  // tasks(task_id), so foreign keys are disabled for the swap and the new
  // table keeps the name every child points at.
  {
    const identityUpgraded = db.prepare("SELECT name FROM pragma_index_list('tasks') WHERE [unique] = 1").all()
      .some((row) => {
        const cols = db.prepare(`SELECT name FROM pragma_index_info('${/** @type {Record<string, any>} */ (row).name}')`).all()
          .map((col) => /** @type {Record<string, any>} */ (col).name);
        return cols.includes('seed_set_hash');
      });
    if (!identityUpgraded) {
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN');
      try {
        db.exec(TASKS_TABLE_SQL.replace('CREATE TABLE IF NOT EXISTS tasks (', 'CREATE TABLE tasks_migrated ('));
        db.exec(`INSERT INTO tasks_migrated (${TASKS_COLUMNS}) SELECT ${TASKS_COLUMNS} FROM tasks`);
        db.exec('DROP TABLE tasks');
        db.exec('ALTER TABLE tasks_migrated RENAME TO tasks');
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  // Result payloads are stored so idempotent replays return the original
  // results, not just the original hashes (plan §5.1/§5.3).
  for (const table of ['actions', 'batches']) {
    const tableColumns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()
      .map((row) => /** @type {Record<string, any>} */ (row).name);
    if (!tableColumns.includes('result_json')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN result_json TEXT`);
    }
    // ActionRecord carries its batch (plan §12.2): batch-level queries and
    // audit reconstruction read this instead of inferring via checkpoints.
    if (table === 'actions' && !tableColumns.includes('batch_id')) {
      db.exec('ALTER TABLE actions ADD COLUMN batch_id TEXT');
    }
  }

  const iso = () => new Date(now()).toISOString();

  const statements = {
    insertTask: db.prepare(`
      INSERT INTO tasks (
        task_id, task_key, spec_revision, task_spec_hash, task_spec_json, parent_task_id,
        seed_artifact_hashes, workspace_identity_hash, workspace_snapshot_hash,
        base_revision, state, profile, current_checkpoint, changed_file_manifest_hash,
        lease_owner, created_at, updated_at, expires_at, genesis_hash, seed_set_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (task_key, workspace_identity_hash, base_revision, seed_set_hash) DO NOTHING
    `),
    selectTask: db.prepare('SELECT * FROM tasks WHERE task_id = ?'),
    selectTaskByIdentity: db.prepare(
      'SELECT * FROM tasks WHERE task_key = ? AND workspace_identity_hash = ? AND base_revision = ? AND seed_set_hash = ?',
    ),
    selectActiveTasksByWorkspace: db.prepare(
      "SELECT * FROM tasks WHERE workspace_identity_hash = ? AND state NOT IN ('accepted', 'abandoned', 'cancelled')",
    ),
    selectRecentTasksByWorkspace: db.prepare(
      'SELECT * FROM tasks WHERE workspace_identity_hash = ? ORDER BY updated_at DESC, task_id DESC LIMIT ?',
    ),
    selectRecentTasksByWorkspaceAndState: db.prepare(
      'SELECT * FROM tasks WHERE workspace_identity_hash = ? AND state = ? ORDER BY updated_at DESC, task_id DESC LIMIT ?',
    ),
    selectExpiredTerminalTasks: db.prepare(
      "SELECT * FROM tasks WHERE state IN ('accepted', 'abandoned', 'cancelled') AND expires_at IS NOT NULL AND expires_at < ?",
    ),
    updateTaskCheckpoint: db.prepare(
      'UPDATE tasks SET current_checkpoint = ?, changed_file_manifest_hash = ?, updated_at = ? WHERE task_id = ?',
    ),
    updateTaskSnapshot: db.prepare(
      'UPDATE tasks SET workspace_snapshot_hash = ?, updated_at = ? WHERE task_id = ? AND workspace_snapshot_hash IS NULL',
    ),
    updateTaskState: db.prepare(
      'UPDATE tasks SET state = ?, terminal_reason = ?, blocked_reason = ?, updated_at = ? WHERE task_id = ?',
    ),
    updateTaskSpec: db.prepare(
      'UPDATE tasks SET spec_revision = ?, task_spec_hash = ?, task_spec_json = ?, updated_at = ? WHERE task_id = ?',
    ),
    listJournalRecent: db.prepare(
      'SELECT * FROM journal WHERE task_id = ? ORDER BY seq DESC LIMIT ?',
    ),
    listJournalByKind: db.prepare(
      'SELECT * FROM journal WHERE task_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1',
    ),
    insertAction: db.prepare(`
      INSERT INTO actions (task_id, action_id, batch_id, request_hash, expected_checkpoint, result_hash, result_json, resulting_checkpoint, state, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    selectAction: db.prepare('SELECT * FROM actions WHERE task_id = ? AND action_id = ?'),
    insertBatch: db.prepare(`
      INSERT INTO batches (task_id, batch_id, request_hash, expected_checkpoint, result_hash, result_json, resulting_checkpoint, state, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    selectBatch: db.prepare('SELECT * FROM batches WHERE task_id = ? AND batch_id = ?'),
    journalTipRow: db.prepare(
      'SELECT seq, entry_hash FROM journal WHERE task_id = ? ORDER BY seq DESC LIMIT 1',
    ),
    insertJournal: db.prepare(
      'INSERT INTO journal (task_id, seq, entry_hash, prev_hash, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    listRunningTasks: db.prepare(
      "SELECT task_id FROM tasks WHERE state = 'running'",
    ),
    updateBudgetUsed: db.prepare(
      'UPDATE tasks SET budget_used = ?, updated_at = ? WHERE task_id = ?',
    ),
    listActionResultHashes: db.prepare(
      "SELECT result_hash FROM actions WHERE task_id = ? AND result_hash IS NOT NULL",
    ),
    listActionsStmt: db.prepare(
      'SELECT * FROM actions WHERE task_id = ? ORDER BY started_at ASC',
    ),
    acquireLeaseStmt: db.prepare(
      'UPDATE tasks SET lease_owner = ?, lease_epoch = lease_epoch + 1, updated_at = ? WHERE task_id = ?',
    ),
  };

  /** @template T @param {() => T} fn @returns {T} */
  function inTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* connection already broken */ }
      throw error;
    }
  }

  /** Must be called inside inTransaction. @param {string} taskId @param {string} kind @param {unknown} payload */
  function appendJournal(taskId, kind, payload) {
    const tip = /** @type {{seq:number, entry_hash:string} | undefined} */ (statements.journalTipRow.get(taskId));
    const seq = tip ? tip.seq + 1 : 1;
    // Plan §5.2: the chain root (journal_tip_hash[0]) is the task's genesis
    // hash — sha256(workspace_snapshot ‖ base_revision ‖ seed_set) — not a
    // constant. Rows predating the genesis column keep the zero root.
    const genesis = tip
      ? null
      : /** @type {string} */ (/** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId))?.genesis_hash ?? GENESIS_HASH);
    const prevHash = tip ? tip.entry_hash : /** @type {string} */ (genesis);
    const entryHash = computeEntryHash(prevHash, taskId, kind, payload);
    statements.insertJournal.run(taskId, seq, entryHash, prevHash, kind, canonicalJson(payload), iso());
    return { seq, entry_hash: entryHash, prev_hash: prevHash };
  }

  /** Must be called inside inTransaction. @param {Record<string, any>} task @param {string} journalEntryHash @param {string} [manifestHash] */
  function advanceCheckpoint(task, journalEntryHash, manifestHash) {
    const manifest = manifestHash ?? /** @type {string} */ (task.changed_file_manifest_hash);
    const checkpoint = computeCheckpoint(
      journalEntryHash,
      manifest,
      /** @type {string} */ (task.task_spec_hash),
    );
    statements.updateTaskCheckpoint.run(checkpoint, manifest, iso(), task.task_id);
    task.changed_file_manifest_hash = manifest;
    return checkpoint;
  }

  /**
   * Shared idempotency core for actions and batches (plan §5.1/§5.3):
   * replay returns the original record, diverging payload conflicts, and a
   * checkpoint mismatch is rejected before any write.
   * @param {object} input
   * @param {string} input.taskId
   * @param {string} input.id
   * @param {string | null} [input.batchId] - actions only (plan §12.2)
   * @param {string} input.requestHash
   * @param {string} input.expectedCheckpoint
   * @param {string | null} input.resultHash
   * @param {unknown} [input.resultPayload]
   * @param {string} input.journalKind
   * @param {{get: (taskId: string, id: string) => unknown}} input.selectExisting
   * @param {{run: (...args: any[]) => unknown}} input.insertRecord
   * @param {string} input.idField
   */
  function recordIdempotent({
    taskId, id, batchId, requestHash, expectedCheckpoint, resultHash, resultPayload, journalKind,
    selectExisting, insertRecord, idField,
  }) {
    return inTransaction(() => {
      const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
      if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
      const existing = /** @type {Record<string, any> | undefined} */ (selectExisting.get(taskId, id));
      if (existing) {
        return existing.request_hash === requestHash
          ? { status: 'replayed', record: existing, checkpoint: task.current_checkpoint }
          : { status: 'conflict', code: 'ACTION_CONFLICT', record: existing, checkpoint: task.current_checkpoint };
      }
      if (task.current_checkpoint !== expectedCheckpoint) {
        return { status: 'stale', code: 'STALE_CHECKPOINT', checkpoint: task.current_checkpoint };
      }
      const timestamp = iso();
      const journal = appendJournal(taskId, journalKind, { [idField]: id, request_hash: requestHash, result_hash: resultHash });
      const checkpoint = advanceCheckpoint(task, journal.entry_hash);
      // Only ActionRecord carries batch_id (plan §12.2); the batches table
      // insert keeps its own (batch_id IS the id there).
      const insertArgs = batchId !== undefined ? [taskId, id, batchId] : [taskId, id];
      insertRecord.run(...insertArgs, requestHash, expectedCheckpoint, resultHash ?? null,
        resultPayload !== undefined ? canonicalJson(resultPayload) : null,
        checkpoint, 'completed', timestamp, timestamp);
      return { status: 'recorded', record: selectExisting.get(taskId, id), checkpoint };
    });
  }

  /** @param {string} taskId */
  function readJournalTip(taskId) {
    const tip = /** @type {{seq:number, entry_hash:string} | undefined} */ (statements.journalTipRow.get(taskId));
    return tip ? { tip_hash: tip.entry_hash, seq: tip.seq } : { tip_hash: GENESIS_HASH, seq: 0 };
  }

  const api = /** @type {TaskLedger} */ ({
    createTask(record) {
      const required = ['task_id', 'task_key', 'spec_revision', 'task_spec_hash', 'workspace_identity_hash', 'base_revision', 'profile'];
      for (const field of required) {
        if (record[field] === undefined || record[field] === null) {
          throw new TaskLedgerError('TASK_CONFLICT', `task record missing required field: ${field}`);
        }
      }
      // Identity includes the seed set (plan §12.1/§4.4): callers may pass
      // it explicitly or let it derive from seed_artifact_hashes.
      const seedSetHash = record.seed_set_hash ?? seedSetHashOf(record.seed_artifact_hashes ?? []);
      return inTransaction(() => {
        const existing = /** @type {Record<string, any> | undefined} */ (statements.selectTaskByIdentity.get(
          record.task_key, record.workspace_identity_hash, record.base_revision, seedSetHash,
        ));
        if (existing) {
          return /** @type {Record<string, any>} */ (existing).task_spec_hash === record.task_spec_hash
            ? { status: 'existing', task: existing }
            : { status: 'conflict', code: 'TASK_CONFLICT', task: existing };
        }
        const timestamp = iso();
        const insert = statements.insertTask.run(
          record.task_id,
          record.task_key,
          record.spec_revision,
          record.task_spec_hash,
          record.task_spec !== undefined ? canonicalJson(record.task_spec) : null,
          record.parent_task_id ?? null,
          canonicalJson(record.seed_artifact_hashes ?? []),
          record.workspace_identity_hash,
          record.workspace_snapshot_hash ?? null,
          record.base_revision,
          'created',
          record.profile,
          // Placeholder; replaced by the real checkpoint below before commit.
          GENESIS_HASH,
          EMPTY_CHANGED_MANIFEST_HASH,
          bridgeInstanceId,
          timestamp,
          timestamp,
          record.expires_at ?? null,
          record.genesis_hash ?? null,
          seedSetHash,
        );
        if (Number(insert.changes) !== 1) throw new TaskLedgerError('TASK_CONFLICT', 'task insert lost an identity race');
        const journal = appendJournal(record.task_id, 'task_created', {
          task_key: record.task_key,
          spec_revision: record.spec_revision,
          task_spec_hash: record.task_spec_hash,
          seed_artifact_hashes: record.seed_artifact_hashes ?? [],
        });
        const task = /** @type {Record<string, any>} */ (statements.selectTask.get(record.task_id));
        advanceCheckpoint(task, journal.entry_hash);
        return { status: 'created', task: /** @type {Record<string, any>} */ (statements.selectTask.get(record.task_id)) };
      });
    },

    getTask(taskId) {
      return /** @type {Record<string, any> | null} */ (statements.selectTask.get(taskId) ?? null);
    },

    findTaskByIdentity(taskKey, workspaceIdentityHash, baseRevision, seedSetHash = seedSetHashOf([])) {
      return /** @type {Record<string, any> | null} */ (
        statements.selectTaskByIdentity.get(taskKey, workspaceIdentityHash, baseRevision, seedSetHash) ?? null
      );
    },

    /**
     * Non-terminal tasks in one workspace — the parallel write-scope
     * intersection check (plan §6: TASK_SCOPE_CONFLICT) reads this set.
     * @param {string} workspaceIdentityHash
     */
    listActiveTasksByWorkspace(workspaceIdentityHash) {
      return /** @type {Array<Record<string, any>>} */ (statements.selectActiveTasksByWorkspace.all(workspaceIdentityHash));
    },

    /**
     * Return bounded task metadata for Codex task discovery. State filtering
     * uses bound parameters in a prepared query, so callers cannot inject SQL
     * through an enum list; each query is capped before any projection.
     * @param {string} workspaceIdentityHash
     * @param {{states?: string[], limit?: number}} [options]
     */
    listTasksByWorkspace(workspaceIdentityHash, options = {}) {
      const limit = Math.min(Math.max(Number(options.limit ?? 20), 1), 100);
      const states = Array.isArray(options.states) && options.states.length > 0
        ? [...new Set(options.states)]
        : null;
      if (states === null) {
        return /** @type {Array<Record<string, any>>} */ (
          statements.selectRecentTasksByWorkspace.all(workspaceIdentityHash, limit)
        );
      }

      // Fetch a bounded top slice for each requested state, then merge the
      // slices by the same deterministic ordering as the unfiltered query.
      // Taking the per-state slice avoids the old `LIMIT 100`-then-filter
      // bug, where a large set of newer tasks in another state could hide
      // matching rows beyond the cap.
      const rows = /** @type {Array<Record<string, any>>} */ ([]);
      for (const state of states) {
        rows.push(.../** @type {Array<Record<string, any>>} */ (
          statements.selectRecentTasksByWorkspaceAndState.all(workspaceIdentityHash, state, limit)
        ));
      }
      rows.sort((left, right) => {
        const rightUpdated = String(right.updated_at);
        const leftUpdated = String(left.updated_at);
        const updated = rightUpdated === leftUpdated ? 0 : (rightUpdated < leftUpdated ? -1 : 1);
        return updated !== 0
          ? updated
          : (String(right.task_id) === String(left.task_id)
            ? 0
            : (String(right.task_id) < String(left.task_id) ? -1 : 1));
      });
      return rows.slice(0, limit);
    },

    /**
     * Terminal tasks past their TTL — the explicit GC job's candidate set
     * (plan §16). Ledger rows and journals are NEVER deleted, only the
     * on-disk working directories these rows point at.
     * @param {string} nowIso
     */
    listExpiredTerminalTasks(nowIso) {
      return /** @type {Array<Record<string, any>>} */ (statements.selectExpiredTerminalTasks.all(nowIso));
    },

    recordAction(input) {
      return recordIdempotent({
        taskId: input.task_id,
        id: input.action_id,
        batchId: input.batch_id ?? null,
        requestHash: input.request_hash,
        expectedCheckpoint: input.expected_checkpoint,
        resultHash: input.result_hash ?? null,
        resultPayload: input.result_payload,
        journalKind: 'action',
        selectExisting: statements.selectAction,
        insertRecord: statements.insertAction,
        idField: 'action_id',
      });
    },

    recordBatch(input) {
      return recordIdempotent({
        taskId: input.task_id,
        id: input.batch_id,
        requestHash: input.request_hash,
        expectedCheckpoint: input.expected_checkpoint,
        resultHash: input.result_hash ?? null,
        resultPayload: input.result_payload,
        journalKind: 'batch',
        selectExisting: statements.selectBatch,
        insertRecord: statements.insertBatch,
        idField: 'batch_id',
      });
    },

    /**
     * Record an apply_patch action and swap the changed-file manifest in
     * the same transaction, so the checkpoint never points at a manifest
     * the journal does not cover (plan §7 step 9). Idempotent on
     * (task_id, action_id) with the usual replay/conflict semantics.
     * @param {Record<string, any>} input
     */
    recordPatchAction(input) {
      return inTransaction(() => {
        const taskId = input.task_id;
        const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
        if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
        const existing = /** @type {Record<string, any> | undefined} */ (statements.selectAction.get(taskId, input.action_id));
        if (existing) {
          return existing.request_hash === input.request_hash
            ? { status: 'replayed', record: existing, checkpoint: task.current_checkpoint }
            : { status: 'conflict', code: 'ACTION_CONFLICT', record: existing, checkpoint: task.current_checkpoint };
        }
        if (task.current_checkpoint !== input.expected_checkpoint) {
          return { status: 'stale', code: 'STALE_CHECKPOINT', checkpoint: task.current_checkpoint };
        }
        const timestamp = iso();
        const journal = appendJournal(taskId, 'patch_applied', {
          action_id: input.action_id,
          request_hash: input.request_hash,
          result_hash: input.result_hash ?? null,
          patch_hash: input.patch_hash,
          changed_file_manifest_hash: input.changed_file_manifest_hash,
          changed_files: input.changed_files ?? [],
        });
        const checkpoint = advanceCheckpoint(task, journal.entry_hash, input.changed_file_manifest_hash);
        statements.insertAction.run(taskId, input.action_id, input.batch_id ?? null, input.request_hash, input.expected_checkpoint,
          input.result_hash ?? null,
          input.result_payload !== undefined ? canonicalJson(input.result_payload) : null,
          checkpoint, 'completed', timestamp, timestamp);
        return { status: 'recorded', record: statements.selectAction.get(taskId, input.action_id), checkpoint };
      });
    },

    /**
     * Record a run_registered_command action and swap the changed-file
     * manifest (writable_paths effects) in one transaction — the command
     * analogue of recordPatchAction (plan §8 evidence binding).
     * @param {Record<string, any>} input
     */
    recordCommandAction(input) {
      return inTransaction(() => {
        const taskId = input.task_id;
        const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
        if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
        const existing = /** @type {Record<string, any> | undefined} */ (statements.selectAction.get(taskId, input.action_id));
        if (existing) {
          return existing.request_hash === input.request_hash
            ? { status: 'replayed', record: existing, checkpoint: task.current_checkpoint }
            : { status: 'conflict', code: 'ACTION_CONFLICT', record: existing, checkpoint: task.current_checkpoint };
        }
        if (task.current_checkpoint !== input.expected_checkpoint) {
          return { status: 'stale', code: 'STALE_CHECKPOINT', checkpoint: task.current_checkpoint };
        }
        const timestamp = iso();
        const journal = appendJournal(taskId, 'command_executed', {
          action_id: input.action_id,
          request_hash: input.request_hash,
          result_hash: input.result_hash ?? null,
          command_id: input.command_id,
          command_definition_hash: input.command_definition_hash,
          environment_hash: input.environment_hash,
          exit_code: input.exit_code,
          changed_file_manifest_hash: input.changed_file_manifest_hash,
          changed_files: input.changed_files ?? [],
        });
        const checkpoint = advanceCheckpoint(task, journal.entry_hash, input.changed_file_manifest_hash);
        statements.insertAction.run(taskId, input.action_id, input.batch_id ?? null, input.request_hash, input.expected_checkpoint,
          input.result_hash ?? null,
          input.result_payload !== undefined ? canonicalJson(input.result_payload) : null,
          checkpoint, 'completed', timestamp, timestamp);
        return { status: 'recorded', record: statements.selectAction.get(taskId, input.action_id), checkpoint };
      });
    },

    transitionState(taskId, { to, from, terminalReason, blockedReason, kind = 'state_transition', payload = {} }) {
      if (!TASK_STATES.includes(/** @type {any} */ (to))) {
        throw new TaskLedgerError('INVALID_TRANSITION', `unknown target state: ${to}`);
      }
      if (TERMINAL_TASK_STATES.includes(/** @type {any} */ (to)) && !terminalReason) {
        throw new TaskLedgerError('INVALID_TRANSITION', `terminal state ${to} requires a terminal_reason`);
      }
      if (to === 'blocked' && !BLOCKED_REASONS.includes(/** @type {any} */ (blockedReason))) {
        throw new TaskLedgerError('INVALID_TRANSITION', 'transition to blocked requires a known blocked_reason (plan §12.1)');
      }
      // `failed` is retryable (plan §4.4), so its reason must land in the
      // terminal_reason COLUMN — the retry gate reads the column, not the
      // journal payload. Callers historically carried the reason only in
      // the payload, which silently wedged every production retry; accept
      // either carrier, but refuse a reason-less failure outright.
      const payloadReason = payload !== null && typeof payload === 'object'
        ? /** @type {unknown} */ (/** @type {Record<string, unknown>} */ (payload).terminal_reason)
        : undefined;
      const failureReason = terminalReason ?? (typeof payloadReason === 'string' ? payloadReason : undefined);
      if (to === 'failed' && failureReason === undefined) {
        throw new TaskLedgerError('INVALID_TRANSITION', 'transition to failed requires a terminal_reason (column or payload) — plan §12.1/§4.4');
      }
      return inTransaction(() => {
        const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
        if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
        if (TERMINAL_TASK_STATES.includes(task.state)) {
          return { status: 'terminal', code: 'STALE_STATE', state: task.state };
        }
        if (from && !from.includes(task.state)) {
          return { status: 'stale', code: 'STALE_STATE', state: task.state };
        }
        const journal = appendJournal(taskId, kind, { from: task.state, to, ...(payload ? { payload } : {}) });
        // Every journal append advances the checkpoint so the stored value
        // always re-derives from (journal tip, manifest, spec) — §5.2.
        advanceCheckpoint(task, journal.entry_hash);
        statements.updateTaskState.run(to, terminalReason ?? failureReason ?? null, to === 'blocked' ? /** @type {string} */ (blockedReason) : null, iso(), taskId);
        return { status: 'transitioned', state: to, task: statements.selectTask.get(taskId) };
      });
    },

    journalTip(taskId) {
      return readJournalTip(taskId);
    },

    /**
     * Atomically swap the TaskSpec (request_changes / approve_scope
     * revision chain, plan §4.3): journal the revision, then advance the
     * checkpoint — the spec hash is a checkpoint input, so any revision
     * invalidates every outstanding expected_checkpoint by construction.
     * @param {string} taskId
     * @param {{spec_revision:number, task_spec_hash:string, task_spec:unknown}} revision
     */
    reviseTaskSpec(taskId, revision) {
      return inTransaction(() => {
        const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
        if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
        if (TERMINAL_TASK_STATES.includes(task.state)) {
          return { status: 'terminal', code: 'STALE_STATE', state: task.state };
        }
        if (Number(task.spec_revision) + 1 !== revision.spec_revision) {
          return { status: 'conflict', code: 'TASK_CONFLICT', spec_revision: task.spec_revision };
        }
        const journal = appendJournal(taskId, 'spec_revised', {
          from_spec_hash: task.task_spec_hash,
          to_spec_hash: revision.task_spec_hash,
          spec_revision: revision.spec_revision,
        });
        statements.updateTaskSpec.run(
          revision.spec_revision,
          revision.task_spec_hash,
          canonicalJson(revision.task_spec),
          iso(),
          taskId,
        );
        const updated = /** @type {Record<string, any>} */ (statements.selectTask.get(taskId));
        const checkpoint = advanceCheckpoint(updated, journal.entry_hash);
        return { status: 'revised', checkpoint };
      });
    },

    /**
     * Latest journal entries, newest first — the resume path reads the
     * most recent continue_decision to rebuild the model prompt.
     * @param {string} taskId @param {number} limit
     */
    recentJournal(taskId, limit = 5) {
      return /** @type {Array<Record<string, any>>} */ (statements.listJournalRecent.all(taskId, limit));
    },

    /**
     * Return the latest journal entry of a specific kind without relying on
     * an arbitrary recency window. Resume decisions remain recoverable after
     * noisy long-running tasks.
     * @param {string} taskId @param {string} kind
     */
    latestJournalOfKind(taskId, kind) {
      return /** @type {Record<string, any> | null} */ (statements.listJournalByKind.get(taskId, kind) ?? null);
    },

    /**
     * Bind the isolated-clone snapshot to the task exactly once and advance
     * the checkpoint (plan §6 step 7). Repeat seals are idempotent no-ops
     * when the hash matches, conflicts otherwise.
     * @param {string} taskId @param {string} snapshotHash
     */
    sealSnapshot(taskId, snapshotHash) {
      return inTransaction(() => {
        const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
        if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
        if (task.workspace_snapshot_hash !== null) {
          return task.workspace_snapshot_hash === snapshotHash
            ? { status: 'existing', checkpoint: task.current_checkpoint }
            : { status: 'conflict', code: 'TASK_CONFLICT', checkpoint: task.current_checkpoint };
        }
        const journal = appendJournal(taskId, 'snapshot_sealed', { workspace_snapshot_hash: snapshotHash });
        statements.updateTaskSnapshot.run(snapshotHash, iso(), taskId);
        const checkpoint = advanceCheckpoint(task, journal.entry_hash);
        return { status: 'sealed', checkpoint };
      });
    },

    /**
     * Bind the resolved command policy to the task exactly once (plan §8):
     * the policy file hash and every command_definition_hash are
     * journaled and the checkpoint advances.
     * @param {string} taskId
     * @param {{policy_hash:string, resolved:Array<{command_id:string, command_definition_hash:string, executable_identity?:{realpath:string, sha256:string, size:number, qualification_id?:string}} >}} binding
     */
    sealCommandPolicy(taskId, binding) {
      return inTransaction(() => {
        const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
        if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
        const journal = appendJournal(taskId, 'commands_resolved', {
          policy_hash: binding.policy_hash,
          commands: binding.resolved.map((entry) => ({
            command_id: entry.command_id,
            command_definition_hash: entry.command_definition_hash,
            ...(entry.executable_identity !== undefined ? { executable_identity: entry.executable_identity } : {}),
          })),
        });
        const checkpoint = advanceCheckpoint(task, journal.entry_hash);
        return { status: 'sealed', checkpoint };
      });
    },

    /** Independent re-derivation; a mismatch means journal/manifest drift. */
    verifyCheckpoint(taskId) {
      const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
      if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
      const tip = readJournalTip(taskId);
      return computeCheckpoint(tip.tip_hash, task.changed_file_manifest_hash, task.task_spec_hash) === task.current_checkpoint;
    },

    /**
     * Full-chain audit (plan §5.2): re-derive EVERY journal entry hash
     * from its stored payload and verify the prev_hash linkage from the
     * genesis root, the tip, and the checkpoint. verifyCheckpoint alone
     * only re-derives the tip checkpoint — a tampered MIDDLE entry whose
     * tip value was left intact would pass it; this walk cannot.
     * @param {string} taskId
     * @returns {{valid: boolean, entries: number, reason?: string}}
     */
    verifyJournalChain(taskId) {
      const task = /** @type {Record<string, any> | undefined} */ (statements.selectTask.get(taskId));
      if (!task) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
      const rows = /** @type {Array<Record<string, any>>} */ (
        db.prepare('SELECT seq, entry_hash, prev_hash, kind, payload_json FROM journal WHERE task_id = ? ORDER BY seq ASC').all(taskId)
      );
      let prev = /** @type {string} */ (task.genesis_hash ?? GENESIS_HASH);
      for (const [index, row] of rows.entries()) {
        if (row.seq !== index + 1) return { valid: false, entries: index, reason: `sequence gap: expected ${index + 1}, found ${row.seq}` };
        if (row.prev_hash !== prev) return { valid: false, entries: index, reason: `prev_hash mismatch at seq ${row.seq}` };
        const recomputed = computeEntryHash(prev, taskId, row.kind, JSON.parse(row.payload_json));
        if (recomputed !== row.entry_hash) return { valid: false, entries: index, reason: `entry payload/hash mismatch at seq ${row.seq}` };
        prev = row.entry_hash;
      }
      if (readJournalTip(taskId).tip_hash !== prev) return { valid: false, entries: rows.length, reason: 'tip does not match the walked chain' };
      if (computeCheckpoint(prev, task.changed_file_manifest_hash, task.task_spec_hash) !== task.current_checkpoint) {
        return { valid: false, entries: rows.length, reason: 'checkpoint does not re-derive from the walked tip' };
      }
      return { valid: true, entries: rows.length };
    },

    markInterruptedOnBoot() {
      // Plan §4.1: only RUNNING tasks can have in-flight execution — and
      // therefore residual processes — after a crash. Quiescent states
      // (created, awaiting_review, blocked, failed) keep their semantics:
      // flipping them to interrupted would erase control-point context
      // (blocked_reason) and force pointless resume cycles. Each
      // interruption is journaled like every other state transition, so
      // the audit trail never shows a silent state flip.
      let count = 0;
      for (const row of statements.listRunningTasks.all()) {
        const result = api.transitionState(/** @type {Record<string, any>} */ (row).task_id, {
          to: 'interrupted',
          from: ['running'],
          kind: 'boot_interrupted',
        });
        if (result.status === 'transitioned') count += 1;
      }
      return count;
    },

    /**
     * Budget bookkeeping is ledger state, not process state, so a bridge
     * restart resumes accounting exactly where it stopped (plan §12.1).
     * @param {string} taskId @param {Record<string, unknown>} budgetUsed
     */
    updateBudgetUsed(taskId, budgetUsed) {
      const result = statements.updateBudgetUsed.run(canonicalJson(budgetUsed), iso(), taskId);
      if (Number(result.changes) !== 1) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
    },

    /**
     * Result hashes of every recorded action — the evidence pool finish
     * coverage claims must bind to (plan §5.5).
     * @param {string} taskId @returns {Set<string>}
     */
    listActionResultHashes(taskId) {
      const rows = statements.listActionResultHashes.all(taskId);
      return new Set(rows.map((row) => /** @type {string} */ (/** @type {Record<string, any>} */ (row).result_hash)));
    },

    /**
     * Batch lookup for pre-execution replay checks: an already-recorded
     * batch must return its original results without re-executing actions
     * (plan §5.3).
     * @param {string} taskId @param {string} batchId
     */
    getBatch(taskId, batchId) {
      return /** @type {Record<string, any> | null} */ (statements.selectBatch.get(taskId, batchId) ?? null);
    },

    getAction(taskId, actionId) {
      return /** @type {Record<string, any> | null} */ (statements.selectAction.get(taskId, actionId) ?? null);
    },

    /** @param {string} taskId @returns {Array<Record<string, any>>} */
    listActions(taskId) {
      return statements.listActionsStmt.all(taskId).map((row) => /** @type {Record<string, any>} */ (row));
    },

    acquireLease(taskId, owner) {
      return inTransaction(() => {
        const result = statements.acquireLeaseStmt.run(owner, iso(), taskId);
        if (Number(result.changes) !== 1) throw new TaskLedgerError('TASK_NOT_FOUND', `unknown task: ${taskId}`);
        const task = /** @type {Record<string, any>} */ (statements.selectTask.get(taskId));
        return { acquired: task.lease_owner === owner, lease_epoch: task.lease_epoch };
      });
    },

    close() {
      db.close();
    },
  });
  return api;
}
