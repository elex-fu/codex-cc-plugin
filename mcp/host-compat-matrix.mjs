/**
 * Host compatibility matrix (S3.5).
 *
 * Tracks, per Host adapter, the independently-observed qualification of the
 * capabilities the Bridge depends on.  The single most important invariant
 * (V-S3-05): a capability qualified on one Host must NOT be inferred on
 * another Host.  Each Host carries its own status; `qualified`/`blocked` do
 * not inherit across rows.
 *
 * Design reference: deep-design sections 31.12, 34.5.
 */

/** Capabilities a Host may be probed on. */
export const MATRIX_CAPABILITIES = Object.freeze([
  'discovery', // plugin discoverable + server starts
  'result_encoding', // structured + canonical-JSON-text fallback preserved
  'startup', // stdio MCP lifecycle: initialize → tools/list → call
  'cancel', // request handle maps to cancellation notification
  'shutdown', // host disconnect reaps whole process group
]);

/** Per-capability status. */
export const STATUS = Object.freeze({
  QUALIFIED: 'qualified',
  PROVISIONAL: 'provisional',
  UNSUPPORTED: 'unsupported',
  BLOCKED: 'blocked',
  UNTESTED: 'untested',
});

/** Known host adapters. */
export const HOSTS = Object.freeze([
  'codex_cli',
  'codex_desktop',
  'claw',
]);

/**
 * @typedef {Object} HostRow
 * @property {string} host
 * @property {'qualified'|'provisional'|'unsupported'|'blocked'|'untested'} discovery
 * @property {'qualified'|'provisional'|'unsupported'|'blocked'|'untested'} result_encoding
 * @property {'qualified'|'provisional'|'unsupported'|'blocked'|'untested'} startup
 * @property {'qualified'|'provisional'|'unsupported'|'blocked'|'untested'} cancel
 * @property {'qualified'|'provisional'|'unsupported'|'blocked'|'untested'} shutdown
 */

/**
 * Build an empty matrix: every host × capability starts UNTESTED.
 * @returns {HostRow[]}
 */
export function emptyMatrix() {
  return HOSTS.map((host) => ({
    host,
    discovery: STATUS.UNTESTED,
    result_encoding: STATUS.UNTESTED,
    startup: STATUS.UNTESTED,
    cancel: STATUS.UNTESTED,
    shutdown: STATUS.UNTESTED,
  }));
}

/**
 * Look up the status of one capability on one host.
 * @param {HostRow[]} matrix
 * @param {string} host
 * @param {'discovery'|'result_encoding'|'startup'|'cancel'|'shutdown'} capability
 * @returns {string} status (STATUS.UNTESTED if unknown)
 */
export function getStatus(matrix, host, capability) {
  const row = matrix.find((r) => r.host === host);
  if (!row) return STATUS.UNTESTED;
  return row[capability] ?? STATUS.UNTESTED;
}

/**
 * Set a single host × capability status (returns a new matrix; immutable).
 * @param {HostRow[]} matrix
 * @param {string} host
 * @param {'discovery'|'result_encoding'|'startup'|'cancel'|'shutdown'} capability
 * @param {string} status
 * @returns {HostRow[]}
 */
export function setStatus(matrix, host, capability, status) {
  return matrix.map((r) => (r.host === host ? { ...r, [capability]: status } : r));
}

/**
 * Decide whether a given capability is available on a Host.  Only QUALIFIED
 * counts as available; PROVISIONAL is reported separately.  Crucially this
 * never reads another Host's row.
 *
 * @param {HostRow[]} matrix
 * @param {string} host
 * @param {'discovery'|'result_encoding'|'startup'|'cancel'|'shutdown'} capability
 * @returns {{available: boolean, status: string}}
 */
export function canUse(matrix, host, capability) {
  const status = getStatus(matrix, host, capability);
  return { available: status === STATUS.QUALIFIED, status };
}

/**
 * Guard a capability use: throw if the Host has not independently qualified
 * it.  This is the in-process enforcement of V-S3-05.
 *
 * @param {HostRow[]} matrix
 * @param {string} host
 * @param {'discovery'|'result_encoding'|'startup'|'cancel'|'shutdown'} capability
 */
export function requireCapability(matrix, host, capability) {
  const { available, status } = canUse(matrix, host, capability);
  if (!available) {
    throw new Error(
      `host ${host} has not independently qualified ${capability} (status: ${status}); V-S3-05 forbids inferring it from another host`,
    );
  }
}
