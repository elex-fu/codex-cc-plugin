/** Pure fail-closed R1 release-readiness evaluator. */

const GATES = Object.freeze([
  'tests', 'typecheck', 'lint', 'artifact', 'audits',
  'plugin_descriptor', 'codex_cli_lifecycle',
]);

/**
 * @param {{automated:Record<string,'passed'|'failed'>,s3_status:'qualified'|'provisional'|'failed',host_trace_imported:boolean}} input
 */
export function evaluateReleaseReadiness(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('release evidence must be an object');
  for (const key of Object.keys(input)) if (!['automated', 's3_status', 'host_trace_imported'].includes(key)) throw new Error(`unknown field: ${key}`);
  if (!input.automated || typeof input.automated !== 'object' || Array.isArray(input.automated)
    || Object.keys(input.automated).sort().join(',') !== [...GATES].sort().join(',')) {
    throw new Error('automated release evidence must be complete');
  }
  for (const gate of GATES) {
    const outcome = input.automated[gate];
    if (outcome !== 'passed' && outcome !== 'failed') throw new Error(`invalid automated gate outcome: ${gate}`);
  }
  if (!['qualified', 'provisional', 'failed'].includes(input.s3_status)) throw new Error('invalid S3 outcome');
  if (typeof input.host_trace_imported !== 'boolean') throw new Error('host_trace_imported must be boolean');

  const failed = GATES.filter((gate) => input.automated[gate] !== 'passed');
  const runtimeReady = failed.length === 0;
  const blockers = failed.map((gate) => `AUTOMATED_GATE_FAILED:${gate}`);
  if (runtimeReady && (input.s3_status !== 'qualified' || !input.host_trace_imported)) blockers.push('REAL_HOST_NEW_TASK_TRACE_REQUIRED');
  const releaseReady = blockers.length === 0;
  return Object.freeze({
    classification: releaseReady ? 'ready' : runtimeReady ? 'conditional' : 'failed',
    runtime_ready: runtimeReady,
    release_ready: releaseReady,
    blockers: Object.freeze(blockers),
  });
}
