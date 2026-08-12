/**
 * Read-only project dependency/setup snapshot boundary.
 *
 * This module deliberately does not ask a package manager to resolve or
 * install anything.  It hashes only explicitly named, well-known manifest and
 * lockfile basenames.  The caller may select relative paths (for example a
 * monorepo package's `packages/api/package.json`), but the basename must still
 * be on the allowlist and every path component is checked with lstat.
 *
 * The result is suitable for a task artifact: it contains relative paths,
 * sizes and content hashes only.  Absolute workspace paths, dependency tree
 * contents and environment variables are intentionally not included.
 */

import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';

import { hashDomain } from './schema/canonical.mjs';

export const DEPENDENCY_SNAPSHOT_SCHEMA_VERSION = 1;
export const DOMAIN_DEPENDENCY_SNAPSHOT = 'dependency-snapshot';
export const DOMAIN_DEPENDENCY_QUALIFICATION = 'dependency-qualification';

/**
 * Exact basenames accepted by the snapshot boundary.  This is intentionally a
 * finite list rather than a glob: source files, generated output and
 * `node_modules` metadata can never be swept in accidentally.
 */
export const DEPENDENCY_SNAPSHOT_ALLOWED_BASENAMES = Object.freeze([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'poetry.lock',
  'Pipfile',
  'Pipfile.lock',
  'requirements.txt',
  'Gemfile',
  'Gemfile.lock',
  'composer.json',
  'composer.lock',
]);

const ALLOWED_BASENAMES = new Set(DEPENDENCY_SNAPSHOT_ALLOWED_BASENAMES);
const PROTECTED_DIRECTORY_NAMES = new Set([
  '.git',
  '.codex',
  '.claude',
  '.aws',
  '.ssh',
  'node_modules',
]);

/** Hard ceilings; callers cannot weaken the boundary by supplying options. */
export const DEPENDENCY_SNAPSHOT_LIMITS = Object.freeze({
  maxFiles: 32,
  maxBytes: 4 * 1024 * 1024,
  maxDepth: 4,
});

const DEFAULT_LIMITS = Object.freeze({
  maxFiles: 16,
  maxBytes: 2 * 1024 * 1024,
  maxDepth: 2,
});

/** @param {string} path */
function isSafeRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 512) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  const parts = path.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) return false;
  if (parts.some((part) => PROTECTED_DIRECTORY_NAMES.has(part))) return false;
  return true;
}

/** @param {string} path */
function pathDepth(path) {
  return path.split('/').length;
}

/**
 * Normalize and validate caller limits.  Values outside the hard ceiling are
 * rejected rather than silently clamped, so a caller cannot mistake a wider
 * scan for a qualified one.
 * @param {{maxFiles?:number, maxBytes?:number, maxDepth?:number}} options
 * @returns {{ok:true, maxFiles:number, maxBytes:number, maxDepth:number} | {ok:false, code:string, message:string}}
 */
function readLimits(options) {
  const values = {
    maxFiles: options.maxFiles ?? DEFAULT_LIMITS.maxFiles,
    maxBytes: options.maxBytes ?? DEFAULT_LIMITS.maxBytes,
    maxDepth: options.maxDepth ?? DEFAULT_LIMITS.maxDepth,
  };
  for (const [key, value] of Object.entries(values)) {
    const ceiling = DEPENDENCY_SNAPSHOT_LIMITS[/** @type {'maxFiles'|'maxBytes'|'maxDepth'} */ (key)];
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
      return {
        ok: false,
        code: 'DEPENDENCY_SNAPSHOT_LIMIT_INVALID',
        message: `${key} exceeds the read-only snapshot limit`,
      };
    }
  }
  return /** @type {{ok:true, maxFiles:number, maxBytes:number, maxDepth:number}} */ ({ ok: true, ...values });
}

/** @param {string} root @param {string} path */
function pathInside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !rel.includes(`${sep}..${sep}`));
}

/**
 * lstat every component and return the final regular-file stat.  This rejects
 * symlinked directories as well as symlinked files, and refuses hard-linked
 * regular files so the hash cannot be an alias for mutable state elsewhere.
 * @param {string} root
 * @param {string} relativePath
 * @returns {{ok:true, fullPath:string, stat:import('node:fs').Stats} | {ok:false, missing?:boolean, code:string, message:string}}
 */
function inspectPath(root, relativePath) {
  const parts = relativePath.split('/');
  let current = root;
  try {
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (part === undefined) return { ok: false, code: 'DEPENDENCY_SNAPSHOT_PATH_INVALID', message: `dependency snapshot path is invalid: ${relativePath}` };
      current = join(current, part);
      const currentStat = lstatSync(current);
      if (currentStat.isSymbolicLink()) {
        return { ok: false, code: 'DEPENDENCY_SNAPSHOT_SYMLINK', message: `dependency snapshot path is a symlink: ${relativePath}` };
      }
      if (index < parts.length - 1) {
        if (!currentStat.isDirectory()) {
          return { ok: false, code: 'DEPENDENCY_SNAPSHOT_NOT_DIRECTORY', message: `dependency snapshot path component is not a directory: ${relativePath}` };
        }
      } else if (!currentStat.isFile()) {
        return { ok: false, code: 'DEPENDENCY_SNAPSHOT_SPECIAL_FILE', message: `dependency snapshot path is not a regular file: ${relativePath}` };
      } else if (currentStat.nlink > 1) {
        return { ok: false, code: 'DEPENDENCY_SNAPSHOT_HARDLINK', message: `dependency snapshot path is hard-linked: ${relativePath}` };
      }
      if (!pathInside(root, current)) {
        return { ok: false, code: 'DEPENDENCY_SNAPSHOT_PATH_ESCAPE', message: `dependency snapshot path escapes the workspace: ${relativePath}` };
      }
      if (index === parts.length - 1) return { ok: true, fullPath: current, stat: currentStat };
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return { ok: false, missing: true, code: 'DEPENDENCY_SNAPSHOT_MISSING', message: `dependency snapshot file is missing: ${relativePath}` };
    return { ok: false, code: 'DEPENDENCY_SNAPSHOT_UNREADABLE', message: `dependency snapshot file cannot be inspected: ${relativePath}` };
  }
  return { ok: false, code: 'DEPENDENCY_SNAPSHOT_UNREADABLE', message: `dependency snapshot file cannot be inspected: ${relativePath}` };
}

/** @param {import('node:fs').Stats} before @param {import('node:fs').Stats} after */
function sameFile(before, after) {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.nlink === after.nlink
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs;
}

/**
 * Capture a bounded dependency/setup snapshot without running a package
 * manager.  If `paths` is omitted only recognized files at the project root
 * are considered.  If supplied, every path is still restricted to the exact
 * basename allowlist and the depth/file/byte limits.
 *
 * @param {string} projectRoot
 * @param {{paths?:string[], maxFiles?:number, maxBytes?:number, maxDepth?:number}} [options]
 * @returns {{ok:true, status:'qualified', schema_version:number, files:Array<{path:string,sha256:string,size:number}>, total_bytes:number, snapshot_hash:string, qualification_id:string, limits:{maxFiles:number,maxBytes:number,maxDepth:number}} | {ok:false, status:'unavailable'|'rejected', code:string, message:string, limits?:{maxFiles:number,maxBytes:number,maxDepth:number}}}
 */
export function captureDependencySnapshot(projectRoot, options = {}) {
  const safeOptions = /** @type {{paths?:string[], maxFiles?:number, maxBytes?:number, maxDepth?:number}} */ (
    options !== null && typeof options === 'object' && !Array.isArray(options) ? options : {}
  );
  const unknownOptions = Object.keys(safeOptions).filter((key) => !['paths', 'maxFiles', 'maxBytes', 'maxDepth'].includes(key));
  if (unknownOptions.length > 0) {
    return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_OPTIONS_INVALID', message: 'dependency snapshot options contain unknown fields' };
  }
  const limitResult = readLimits(safeOptions);
  if (!limitResult.ok) return { ok: false, status: 'rejected', code: limitResult.code, message: limitResult.message };
  const limits = {
    maxFiles: limitResult.maxFiles,
    maxBytes: limitResult.maxBytes,
    maxDepth: limitResult.maxDepth,
  };
  if (typeof projectRoot !== 'string' || projectRoot.length === 0) {
    return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_ROOT_INVALID', message: 'project root is required', limits };
  }

  let root;
  try {
    const rootStat = lstatSync(projectRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_ROOT_INVALID', message: 'project root must be a real directory', limits };
    }
    root = realpathSync(projectRoot);
  } catch {
    return { ok: false, status: 'unavailable', code: 'DEPENDENCY_SNAPSHOT_ROOT_UNAVAILABLE', message: 'project root is unavailable', limits };
  }

  let selected;
  if (safeOptions.paths !== undefined) {
    if (!Array.isArray(safeOptions.paths) || safeOptions.paths.length === 0) {
      return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_PATHS_INVALID', message: 'paths must be a non-empty array', limits };
    }
    selected = [...safeOptions.paths];
  } else {
    selected = DEPENDENCY_SNAPSHOT_ALLOWED_BASENAMES.filter((name) => {
      try { return lstatSync(join(root, name)) !== undefined; } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return false;
        return true;
      }
    });
  }
  if (selected.length === 0) {
    return { ok: false, status: 'unavailable', code: 'DEPENDENCY_SNAPSHOT_NOT_FOUND', message: 'no explicit dependency manifest or lockfile was found', limits };
  }
  if (selected.length > limits.maxFiles) {
    return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_FILE_LIMIT', message: 'dependency snapshot file count exceeds the limit', limits };
  }

  const unique = new Set();
  /** @type {Array<{path:string,sha256:string,size:number}>} */
  const files = [];
  let totalBytes = 0;
  for (const candidate of selected) {
    if (typeof candidate !== 'string' || !isSafeRelativePath(candidate)) {
      return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_PATH_INVALID', message: 'dependency snapshot paths must be safe relative paths', limits };
    }
    if (unique.has(candidate)) {
      return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_DUPLICATE_PATH', message: `dependency snapshot path is duplicated: ${candidate}`, limits };
    }
    unique.add(candidate);
    const basename = candidate.slice(candidate.lastIndexOf('/') + 1);
    if (!ALLOWED_BASENAMES.has(basename)) {
      return { ok: false, status: 'rejected', code: `DEPENDENCY_SNAPSHOT_FILE_NOT_ALLOWED`, message: `dependency snapshot file is not an allowed manifest or lockfile: ${candidate}`, limits };
    }
    if (pathDepth(candidate) > limits.maxDepth) {
      return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_DEPTH_LIMIT', message: `dependency snapshot path exceeds the depth limit: ${candidate}`, limits };
    }

    const inspected = inspectPath(root, candidate);
    if (!inspected.ok) {
      if (inspected.missing && safeOptions.paths === undefined) continue;
      if (inspected.missing) return { ok: false, status: 'unavailable', code: inspected.code, message: inspected.message, limits };
      return { ok: false, status: 'rejected', code: inspected.code, message: inspected.message, limits };
    }
    if (inspected.stat.size > limits.maxBytes || totalBytes > limits.maxBytes - inspected.stat.size) {
      return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_BYTE_LIMIT', message: 'dependency snapshot bytes exceed the limit', limits };
    }
    let bytes;
    try {
      bytes = readFileSync(inspected.fullPath);
      const after = lstatSync(inspected.fullPath);
      if (!sameFile(inspected.stat, after)) {
        return { ok: false, status: 'rejected', code: 'DEPENDENCY_SNAPSHOT_CHANGED', message: `dependency snapshot file changed while it was read: ${candidate}`, limits };
      }
    } catch {
      return { ok: false, status: 'unavailable', code: 'DEPENDENCY_SNAPSHOT_UNREADABLE', message: `dependency snapshot file cannot be read: ${candidate}`, limits };
    }
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    files.push({ path: candidate, sha256, size: bytes.length });
    totalBytes += bytes.length;
  }
  if (files.length === 0) {
    return { ok: false, status: 'unavailable', code: 'DEPENDENCY_SNAPSHOT_NOT_FOUND', message: 'no explicit dependency manifest or lockfile was found', limits };
  }
  files.sort((left, right) => Buffer.from(left.path).compare(Buffer.from(right.path)));
  const snapshotHash = hashDomain(DOMAIN_DEPENDENCY_SNAPSHOT, {
    schema_version: DEPENDENCY_SNAPSHOT_SCHEMA_VERSION,
    files,
    total_bytes: totalBytes,
  });
  const qualificationId = hashDomain(DOMAIN_DEPENDENCY_QUALIFICATION, {
    schema_version: DEPENDENCY_SNAPSHOT_SCHEMA_VERSION,
    snapshot_hash: snapshotHash,
  });
  return {
    ok: true,
    status: 'qualified',
    schema_version: DEPENDENCY_SNAPSHOT_SCHEMA_VERSION,
    files,
    total_bytes: totalBytes,
    snapshot_hash: snapshotHash,
    qualification_id: qualificationId,
    limits,
  };
}
