export const RELEASE_MODES = Object.freeze({
  FULL: 'full',
  ARTIFACT_ONLY: 'artifact-only',
});

/**
 * Decide whether runtime qualification is required for this release run.
 * Full release is fail-closed: missing binaries, skipped probes, provisional
 * probes, and blocked probes can never produce exit code 0.
 *
 * @param {{mode:string,binariesAvailable:boolean,probeStatus?:string|null}} input
 */
export function evaluateRuntimeRelease(input) {
  if (!Object.values(RELEASE_MODES).includes(input.mode)) {
    throw new Error(`unknown release mode: ${String(input.mode)}`);
  }
  if (input.mode === RELEASE_MODES.ARTIFACT_ONLY) {
    return {
      release_status: 'artifact_only',
      probe_step_status: 'not_required',
      exit_code: 0,
    };
  }
  if (!input.binariesAvailable) {
    return {
      release_status: 'environment_blocked',
      probe_step_status: 'skipped',
      exit_code: 2,
    };
  }
  if (input.probeStatus === 'qualified') {
    return {
      release_status: 'qualified',
      probe_step_status: 'passed',
      exit_code: 0,
    };
  }
  return {
    release_status: input.probeStatus === 'blocked' ? 'blocked' : 'provisional',
    probe_step_status: input.probeStatus === 'blocked' ? 'failed' : 'provisional',
    exit_code: 1,
  };
}
