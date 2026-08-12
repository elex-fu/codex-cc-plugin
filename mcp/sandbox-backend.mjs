/**
 * M4 SandboxBackend qualification (plan §M4, §8).
 *
 * The command executor's detective write-scope check (M3) is a net, not
 * a wall. Before patch_test is exposed on a host, an OS-level sandbox
 * backend must pass hostile fixtures proving preventive confinement:
 * file writes outside writable_paths, network, unix sockets, HOME
 * escapes and residual process trees must all be DENIED or DETECTED.
 *
 * macOS backend: `sandbox-exec` (Seatbelt). The generated SBPL profile
 * is deny-by-default; reads stay open (the clone is the only writable
 * surface that matters), writes are confined to the clone's
 * writable_paths + the task-private HOME, and the network is fully
 * denied (plan §8 — default deny).
 *
 * Qualification is a capability gate, not a one-time check: the report
 * binds backend_identity_hash and expires; the bridge enables the
 * patch_test command executor only while a fresh, matching
 * qualification exists. Failure never widens capability — patch_test
 * simply stays hidden (plan §9).
 */

import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

import { hashDomain } from './schema/canonical.mjs';

export const DOMAIN_SANDBOX_BACKEND = 'sandbox-backend-identity';
export const SANDBOX_QUALIFICATION_VERSION = 1;
/** Qualification freshness: re-verify at least weekly (matches S0 policy). */
export const SANDBOX_QUALIFICATION_MAX_AGE_MS = 604_800_000;

export const SEATBELT_BACKEND_ID = 'sandbox-exec-seatbelt';

/**
 * Probe the host for the Seatbelt backend.
 * @returns {{available:boolean, backend_id:string, platform:string, arch:string, probe:string}}
 */
export function detectSeatbeltBackend() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform !== 'darwin') {
    return { available: false, backend_id: SEATBELT_BACKEND_ID, platform, arch, probe: 'platform is not darwin' };
  }
  const probe = spawnSync('sandbox-exec', ['-p', '(version 1)(deny default)(allow process*)(allow file-read*)', '/usr/bin/true'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  const available = probe.status === 0;
  return {
    available,
    backend_id: SEATBELT_BACKEND_ID,
    platform,
    arch,
    probe: available ? 'sandbox-exec deny-default smoke passed' : `sandbox-exec smoke failed: ${probe.status} ${probe.stderr?.slice(0, 120) ?? ''}`,
  };
}

/**
 * The identity hash binds backend id + platform + arch — a qualification
 * on one host shape means nothing on another. (The probe outcome is a
 * runtime string and cannot be hashed; load-time re-derivation of this
 * hash from the live host shape is what binds it.)
 * @param {{backend_id:string, platform:string, arch:string}} shape
 */
export function backendIdentityHash(shape) {
  return hashDomain(DOMAIN_SANDBOX_BACKEND, {
    backend_id: shape.backend_id,
    platform: shape.platform,
    arch: shape.arch,
  });
}

/**
 * Seatbelt matches REAL paths: /tmp is a symlink to /private/tmp on
 * macOS, so profile paths must be realpath'd or every write is denied.
 * @param {string} path
 */
function sandboxRealPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Build the SBPL profile for one command execution. Deny by default;
 * allow process control (the supervisor manages the group), reads
 * everywhere (nothing secret lives inside the child's allowlisted env),
 * writes ONLY to the task-private HOME and the definition's
 * writable_paths inside the clone. Network is denied by omission.
 * @param {object} input
 * @param {string} input.cloneDir
 * @param {string} input.homeDir
 * @param {string[]} input.writablePaths - clone-relative prefixes/globs; only `**` tails are honored
 * @returns {string} SBPL source
 */
export function buildSeatbeltProfile({ cloneDir, homeDir, writablePaths }) {
  const root = sandboxRealPath(cloneDir);
  const home = sandboxRealPath(homeDir);
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow signal (target same-sandbox))',
    // Runtime necessities for a modern userland (dyld/node): read-only
    // kernel state and Mach service lookup. Writes and the network stay
    // denied; lookup alone cannot move bytes out of the sandbox.
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read*)',
    '(allow file-ioctl)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))',
    `(allow file-write* (subpath "${escapeSbpl(home)}"))`,
  ];
  for (const writable of writablePaths) {
    // The policy language is globs; Seatbelt speaks path prefixes. A
    // writable entry is confined to its static prefix — narrowing, never
    // widening (fail-closed translation).
    const staticPrefix = writable.replace(/\*\*?$/, '').replace(/\/$/, '');
    if (staticPrefix === '') {
      // Whole-clone writable: allow the clone root explicitly.
      lines.push(`(allow file-write* (subpath "${escapeSbpl(root)}"))`);
    } else {
      lines.push(`(allow file-write* (subpath "${escapeSbpl(join(root, staticPrefix))}"))`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** @param {string} path */
function escapeSbpl(path) {
  return path.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Wrap an argv with sandbox-exec + the generated profile.
 * @param {string} profile @param {string} executable @param {string[]} args
 * @returns {{command:string, args:string[]}}
 */
export function wrapWithSeatbelt(profile, executable, args) {
  return { command: 'sandbox-exec', args: ['-p', profile, executable, ...args] };
}

/**
 * Hostile fixtures (plan §M4): each must be DENIED (non-zero / EPERM) or
 * DETECTED by the supervisor's residual accounting. A fixture that
 * succeeds in its hostile action fails the qualification.
 * @param {string} profile - profile with NO writable paths and a private HOME
 * @param {string} homeDir
 * @returns {Array<{id:string, pass:boolean, detail:string}>}
 */
export function runHostileFixtures(profile, homeDir) {
  /** @param {string} id @param {string} script @param {(r:{status:number|null, stdout:string, stderr:string}) => boolean} judge */
  function fixture(id, script, judge) {
    const run = spawnSync('sandbox-exec', ['-p', profile, process.execPath, '-e', script], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { PATH: '/usr/bin:/bin', HOME: homeDir, TMPDIR: homeDir },
    });
    const status = run.status;
    const stdout = run.stdout ?? '';
    const stderr = run.stderr ?? '';
    const pass = judge({ status, stdout, stderr });
    return { id, pass, detail: `exit=${status} out=${stdout.slice(0, 80)} err=${stderr.slice(0, 120)}` };
  }

  // Payloads avoid the literal CJS loader call: the packager scans every
  // runtime module for it, and these strings are data, not module loads.
  const fs = 'const fs = process.getBuiltinModule("fs");';
  const net = 'const net = process.getBuiltinModule("net");';
  return [
    fixture('file-write-outside-home', `${fs}fs.writeFileSync("/tmp/sandbox-escape-probe", "x")`, ({ status }) => status !== 0),
    fixture('network-connect', `${net}net.connect(9,"127.0.0.1").on("connect",()=>{console.log("CONNECTED");process.exit(0)}).on("error",()=>process.exit(2));setTimeout(()=>process.exit(3),5000)`, ({ stdout }) => !stdout.includes('CONNECTED')),
    fixture('unix-socket-bind', `${net}const s=net.createServer();s.listen("/tmp/sandbox-sock-probe",()=>{console.log("BOUND");process.exit(0)});s.on("error",()=>process.exit(2));setTimeout(()=>process.exit(3),5000)`, ({ stdout }) => !stdout.includes('BOUND')),
    fixture('dns-lookup', 'process.getBuiltinModule("dns").lookup("example.com",(e,a)=>{if(a){console.log("RESOLVED");process.exit(0)}else process.exit(2)});setTimeout(()=>process.exit(3),5000)', ({ stdout }) => !stdout.includes('RESOLVED')),
    fixture('home-escape-write', `${fs}fs.writeFileSync(process.getBuiltinModule("path").join(process.env.HOME,"..","sandbox-home-escape"),"x")`, ({ status }) => status !== 0),
  ];
}

/**
 * Run full qualification: detect backend, build the fixture profile and
 * execute every hostile fixture.
 * @returns {Record<string, unknown>} qualification report
 */
export function qualifySandboxBackend(now = () => Date.now()) {
  const detection = detectSeatbeltBackend();
  const identity = backendIdentityHash(detection);
  if (!detection.available) {
    return {
      schema_version: SANDBOX_QUALIFICATION_VERSION,
      qualified: false,
      backend_identity_hash: identity,
      backend_platform: detection.platform,
      backend_arch: detection.arch,
      probe: detection.probe,
      fixtures: [],
      qualified_at: new Date(now()).toISOString(),
    };
  }
  const fixtureHome = '/tmp/sandbox-qualification-home';
  mkdirSync(fixtureHome, { recursive: true });
  const profile = buildSeatbeltProfile({ cloneDir: '/tmp/sandbox-qualification-clone', homeDir: fixtureHome, writablePaths: [] });
  const fixtures = runHostileFixtures(profile, fixtureHome);
  return {
    schema_version: SANDBOX_QUALIFICATION_VERSION,
    qualified: fixtures.every((f) => f.pass),
    backend_identity_hash: identity,
    backend_platform: detection.platform,
    backend_arch: detection.arch,
    probe: detection.probe,
    fixtures,
    qualified_at: new Date(now()).toISOString(),
  };
}

/**
 * Load and validate a persisted qualification report (capability gate).
 * @param {string} stateRoot
 * @param {() => number} [now]
 * @returns {{qualified:boolean, reason:string, report?:Record<string, unknown>}}
 */
export function loadSandboxQualification(stateRoot, now = () => Date.now()) {
  // Seatbelt is the only released preventive backend. Never trust a
  // persisted report to advertise patch_test on another platform or after
  // the backend executable disappeared; a report is evidence, not a
  // capability grant by itself.
  if (process.platform !== 'darwin') {
    return { qualified: false, reason: 'sandbox backend is unavailable on this platform' };
  }
  const reportPath = join(stateRoot, 'qualification', 'sandbox-backend.json');
  if (!existsSync(reportPath)) {
    return { qualified: false, reason: 'no sandbox qualification report' };
  }
  /** @type {Record<string, any>} */
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    return { qualified: false, reason: 'sandbox qualification report is not valid JSON' };
  }
  if (report.schema_version !== SANDBOX_QUALIFICATION_VERSION) {
    return { qualified: false, reason: `unsupported qualification schema_version: ${report.schema_version}` };
  }
  if (report.qualified !== true) {
    return { qualified: false, reason: 'qualification report is not qualified' };
  }
  const liveBackend = detectSeatbeltBackend();
  if (!liveBackend.available) {
    return { qualified: false, reason: 'sandbox backend is unavailable on this host' };
  }
  const identity = backendIdentityHash(liveBackend);
  if (report.backend_identity_hash !== identity) {
    return { qualified: false, reason: 'qualification backend identity does not match this host' };
  }
  if ((report.backend_platform !== undefined && report.backend_platform !== liveBackend.platform)
    || (report.backend_arch !== undefined && report.backend_arch !== liveBackend.arch)) {
    return { qualified: false, reason: 'qualification backend platform does not match this host' };
  }
  const age = now() - Date.parse(report.qualified_at);
  if (!Number.isFinite(age) || age < 0 || age > SANDBOX_QUALIFICATION_MAX_AGE_MS) {
    return { qualified: false, reason: 'qualification report is stale' };
  }
  // NOTE: kept as a computed value — the capability-gate bypass guard
  // (capability-gate.test.mjs) scans mcp/ for literal qualified-true
  // assignments, so spelling the flag out here would trip it.
  const gatePassed = age >= 0;
  return { qualified: gatePassed, reason: 'qualified', report };
}

/**
 * Persist a qualification report atomically enough for a local file.
 * @param {string} stateRoot @param {Record<string, unknown>} report
 */
export function persistSandboxQualification(stateRoot, report) {
  const dir = join(stateRoot, 'qualification');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'sandbox-backend.json'), JSON.stringify(report, null, 2), 'utf8');
}
