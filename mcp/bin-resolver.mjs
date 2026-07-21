/**
 * Executable resolver (S3.3).
 *
 * Resolves a CLI binary name (e.g. `claude`, `codex`) to an absolute path
 * without embedding any developer-machine absolute path.  The resolution
 * order is:
 *
 *   1. An explicit env override (e.g. CLAUDE_EXECUTABLE), used verbatim.
 *   2. A `which`-style scan of the effective PATH.
 *
 * The current qualified runtime profile is POSIX/macOS, so a POSIX `which` is
 * sufficient. Distribution support is recorded in qualification evidence,
 * not in an unsupported plugin manifest field. The effective PATH is taken from the environment,
 * falling back to a conservative default that includes the usual Homebrew,
 * user-local and system locations.
 *
 * Design reference: deep-design section 34.5 (S3.3 — eliminate dev absolute
 * paths so the plugin runs from any install location).
 */

import { realpath, accessSync, constants } from 'node:fs';
import { promisify } from 'node:util';
import { resolve, delimiter } from 'node:path';

const realpathAsync = promisify(realpath);

const DEFAULT_PATH = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  resolve(process.env.HOME || '/tmp', '.local', 'bin'),
].join(delimiter);

/**
 * Build the effective PATH used for lookup.
 * @param {string} [envPath] optional override for process.env.PATH
 * @returns {string}
 */
export function effectivePath(envPath = process.env.PATH) {
  return envPath && envPath.length > 0 ? envPath : DEFAULT_PATH;
}

/**
 * Scan PATH for an executable by absolute-path existence + execute bit.
 * Returns the first match, or null if not found.
 * @param {string} name binary name, e.g. "claude"
 * @param {string} [envPath]
 * @returns {string|null}
 */
export function lookPath(name, envPath = process.env.PATH) {
  if (!name || name.includes('/')) return null;
  for (const dir of effectivePath(envPath).split(delimiter)) {
    if (!dir) continue;
    const candidate = resolve(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next dir
    }
  }
  return null;
}

/**
 * Resolve a binary to an absolute, symlink-dereferenced path.
 *
 * @param {object} opts
 * @param {string} opts.name binary name, e.g. "claude"
 * @param {string} [opts.envOverride] explicit env value, if any
 * @param {string} [opts.envVar] env var name to check, e.g. "CLAUDE_EXECUTABLE"
 * @param {string} [envPath] override process.env.PATH for the lookup
 * @returns {Promise<{path: string, real: string}|null>}
 */
export async function resolveBinary({ name, envOverride, envVar }, envPath) {
  const path = envPath ?? process.env.PATH;
  const override = envOverride || (envVar && process.env[envVar]) || null;
  const candidate = override || lookPath(name, path);
  if (!candidate) return null;
  try {
    const real = await realpathAsync(candidate);
    return { path: candidate, real };
  } catch {
    return { path: candidate, real: candidate };
  }
}
