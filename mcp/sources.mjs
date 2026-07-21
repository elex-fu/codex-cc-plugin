/**
 * Source resolver (S2.1).
 *
 * Validates workspace roots and source descriptors, rejects sensitive paths,
 * detects path escapes, and reads file content safely.  This is the sealed
 * context boundary: Claude never receives an unvalidated absolute path.
 *
 * Design reference: deep-design section 12.
 */

import { realpath, stat, lstat, open } from 'node:fs/promises';
import { constants as FS_CONSTANTS } from 'node:fs';
import { resolve, relative, sep, normalize, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { compileDenyPatterns, COMPILED_DEFAULT } from './secret-canary.mjs';

export { compileDenyPatterns, COMPILED_DEFAULT as DEFAULT_DENY_PATTERNS };

export class SourceValidationError extends Error {
  /** @param {string} code @param {string} message @param {Record<string, unknown>} [extra] */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

const MAX_SOURCE_BYTES_DEFAULT = 1_048_576;

/** Versioned, hashable policy descriptor for the current best-effort resolver. */
export const SOURCE_POLICY_V2 = Object.freeze({
  version: 'source-policy-v2',
  mode: 'best_effort_trusted-v1',
  fallback_mode: 'inline_only',
  allow_hard_links: false,
  allow_cross_device: false,
  final_handle_verified: true,
  intermediate_openat_verified: false,
  path_rules: Object.freeze({
    relative_only: true,
    reject_empty_dot_dotdot_segments: true,
    reject_backslash_and_nul: true,
    max_segment_bytes: 255,
  }),
  limits: Object.freeze({
    max_sources: 20,
    max_scanned_bytes_per_source: 1_048_576,
    max_selected_bytes_per_source: 1_048_576,
    max_lines_per_source: 50_000,
    max_total_selected_bytes: 3_670_016,
    max_total_selected_lines: 100_000,
  }),
});

export const ACTIVE_SOURCE_PROTECTION = typeof FS_CONSTANTS.O_NOFOLLOW === 'number'
  ? SOURCE_POLICY_V2.mode
  : SOURCE_POLICY_V2.fallback_mode;

/**
 * A resolved source: the validated descriptor plus read content and metadata.
 * This is the shape returned to callers (capsule builder, secret scanner).
 * @typedef {object} ResolvedSource
 * @property {string} id
 * @property {'file'|'inline'} kind
 * @property {string} [label]
 * @property {string} content
 * @property {number} bytes
 * @property {number} line_start
 * @property {number} line_end
 * @property {string} [path] normalized relative path (file sources)
 * @property {string} [absolute_path_hash] sha256 of realpath (file sources)
 * @property {string} [file_identity_hash] sha256 of device/inode identity (file sources)
 * @property {string} content_hash sha256 of selected content
 * @property {number} selected_lines number of selected logical lines
 * @property {string} source_protection active resolver protection mode
 * @property {number} [total_lines]
 * @property {{final_handle_verified:true,intermediate_openat_verified:false,pre_open_identity_hash:string,first_handle_state_hash:string,last_handle_state_hash:string}} [handle_evidence]
 * @property {false} truncated
 */

/** @typedef {{workspaceRoot:string, allowedRoots?:string[], denyPatterns?:RegExp[], maxSourceBytes?:number}} ResolveSourceOptions */

const DEFAULT_SOURCE_FS = Object.freeze({ realpath, stat, lstat, open });

/**
 * @typedef {object} SourceFs
 * @property {(path:string)=>Promise<string>} realpath
 * @property {(path:string,options?:object)=>Promise<any>} stat
 * @property {(path:string,options?:object)=>Promise<any>} lstat
 * @property {(path:string,flags:number)=>Promise<any>} open
 */

/** @typedef {{fs:SourceFs,constants:{O_RDONLY?:number,O_NOFOLLOW?:number},readChunkBytes:number,protectionMode:string}} SourceRuntime */

/**
 * Construct a resolver with a narrow injectable filesystem boundary. Injection
 * exists for deterministic race/cleanup tests; production uses Node's native
 * promises API and platform constants.
 * @param {{fs?:SourceFs, constants?:{O_RDONLY?:number,O_NOFOLLOW?:number}, readChunkBytes?:number}} [deps]
 */
export function createSourceResolver(deps = {}) {
  const fs = deps.fs ?? DEFAULT_SOURCE_FS;
  const constants = deps.constants ?? FS_CONSTANTS;
  const readChunkBytes = deps.readChunkBytes ?? 65_536;
  const protectionMode = typeof constants.O_NOFOLLOW === 'number'
    ? SOURCE_POLICY_V2.mode
    : SOURCE_POLICY_V2.fallback_mode;
  return (/** @type {RawSource} */ source, /** @type {ResolveSourceOptions} */ opts) => resolveSourceWithIo(
    source,
    opts,
    { fs, constants, readChunkBytes, protectionMode },
  );
}

export const resolveSource = createSourceResolver();

/**
 * Inbound source descriptor before resolution. `id` is required; the rest are
 * kind-dependent. The resolver narrows on `kind` and validates each shape.
 * @typedef {object} RawSource
 * @property {string} id
 * @property {string} [kind]
 * @property {string} [label]
 * @property {string} [path]
 * @property {string} [content]
 * @property {number} [line_start]
 * @property {number} [line_end]
 */

/** @param {string} root @param {string} candidate @returns {boolean} */
function isWithinRoot(root, candidate) {
  const r = `${root}${sep}`;
  return candidate === root || candidate.startsWith(r);
}

/** @param {string[]} segments @returns {boolean} */
function hasPathEscape(segments) {
  return segments.some((s) => s === '..' || s === '');
}

/**
 * Validate and resolve a single file source descriptor.
 * @param {object} source
 * @param {string} source.id logical source id
 * @param {'file'|'inline'} source.kind
 * @param {string} [source.path] relative path within workspace
 * @param {string} [source.content] inline content
 * @param {number} [source.line_start]
 * @param {number} [source.line_end]
 * @param {object} opts
 * @param {string} opts.workspaceRoot absolute trusted root
 * @param {string[]} [opts.allowedRoots]
 * @param {RegExp[]} [opts.denyPatterns]
 * @param {number} [opts.maxSourceBytes]
 * @returns {Promise<ResolvedSource>} resolved source with content and metadata
 */
async function resolveSourceWithIo(
  /** @type {RawSource} */ source,
  /** @type {ResolveSourceOptions} */ opts,
  /** @type {SourceRuntime} */ runtime,
) {
  if (!source || typeof source !== 'object') {
    throw new SourceValidationError('INVALID_INPUT', 'source must be an object');
  }
  if (!source.id || typeof source.id !== 'string') {
    throw new SourceValidationError('INVALID_INPUT', 'source.id is required');
  }

  const {
    workspaceRoot,
    allowedRoots = [workspaceRoot],
    denyPatterns = COMPILED_DEFAULT,
    maxSourceBytes = MAX_SOURCE_BYTES_DEFAULT,
  } = opts;

  if (source.kind === 'inline') {
    if (source.path !== undefined || source.line_start !== undefined || source.line_end !== undefined) {
      throw new SourceValidationError('INVALID_INPUT', `inline source ${source.id} contains file-only fields`);
    }
    if (typeof source.content !== 'string') {
      throw new SourceValidationError('INVALID_INPUT', `inline source ${source.id} must have string content`);
    }
    const bytes = Buffer.byteLength(source.content, 'utf8');
    if (bytes > maxSourceBytes) {
      throw new SourceValidationError('CONTEXT_TOO_LARGE', `inline source ${source.id} exceeds ${maxSourceBytes} bytes`);
    }
    const selectedLines = source.content.split('\n').length;
    return {
      id: source.id,
      kind: 'inline',
      label: source.label || source.id,
      content: source.content,
      bytes,
      line_start: 1,
      line_end: selectedLines,
      selected_lines: selectedLines,
      content_hash: hashString(source.content),
      source_protection: runtime.protectionMode,
      truncated: false,
    };
  }

  if (source.kind !== 'file') {
    throw new SourceValidationError('UNSUPPORTED_PATCH_TYPE', `unsupported source kind: ${source.kind}`);
  }

  if (!source.path || typeof source.path !== 'string') {
    throw new SourceValidationError('INVALID_INPUT', `file source ${source.id} must have a path`);
  }
  if (typeof runtime.constants.O_NOFOLLOW !== 'number' || typeof runtime.fs.open !== 'function') {
    throw new SourceValidationError('SOURCE_PROTECTION_UNAVAILABLE', 'file source protection is unavailable');
  }
  if (isAbsolute(source.path)) {
    throw new SourceValidationError('PATH_ESCAPE_DETECTED', `absolute paths are forbidden: ${source.path}`);
  }

  if (source.path.includes('\0') || source.path.includes('\\')) {
    throw new SourceValidationError('INVALID_INPUT', `source path contains a forbidden character`);
  }
  const segments = source.path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw new SourceValidationError('INVALID_INPUT', 'source path contains an ambiguous segment');
  }
  if (hasPathEscape(segments)) {
    throw new SourceValidationError('PATH_ESCAPE_DETECTED', `path escapes workspace: ${source.path}`);
  }
  if (segments.some((segment) => Buffer.byteLength(segment, 'utf8') > SOURCE_POLICY_V2.path_rules.max_segment_bytes)) {
    throw new SourceValidationError('INVALID_INPUT', 'source path segment exceeds byte limit');
  }
  const normalized = normalize(source.path);

  let canonicalRoot;
  try {
    canonicalRoot = await runtime.fs.realpath(workspaceRoot);
  } catch (err) {
    const e = /** @type {NodeJS.ErrnoException} */ (err);
    throw new SourceValidationError('SOURCE_DENIED', `cannot resolve workspace: ${e.code ?? 'unknown'}`);
  }
  const absPath = resolve(canonicalRoot, normalized);

  // Ensure the lexical candidate is under an administrator-configured root.
  const rootCheck = await Promise.all(allowedRoots.map((r) => runtime.fs.realpath(r)));
  if (!rootCheck.some((r) => isWithinRoot(r, absPath))) {
    throw new SourceValidationError('PATH_ESCAPE_DETECTED', `source path is outside allowed roots`);
  }

  // Deny sensitive paths and segments.
  const relToRoot = relative(canonicalRoot, absPath);
  if (isSensitivePath(relToRoot, denyPatterns)) {
    throw new SourceValidationError('SOURCE_DENIED', `source path is denied: ${source.path}`);
  }

  let rootStats;
  let stats;
  try {
    rootStats = await runtime.fs.stat(canonicalRoot, { bigint: true });
    let cursor = canonicalRoot;
    for (let i = 0; i < segments.length; i++) {
      cursor = resolve(cursor, /** @type {string} */ (segments[i]));
      const component = await runtime.fs.lstat(cursor, { bigint: true });
      if (component.isSymbolicLink()) {
        throw new SourceValidationError('SOURCE_DENIED', 'symbolic links are forbidden in source paths');
      }
      if (component.dev !== rootStats.dev) {
        throw new SourceValidationError('SOURCE_DENIED', 'cross-device source paths are forbidden');
      }
      if (i < segments.length - 1 && !component.isDirectory()) {
        throw new SourceValidationError('UNSUPPORTED_SOURCE_ENCODING', 'intermediate source component is not a directory');
      }
      if (i === segments.length - 1) stats = component;
    }
  } catch (err) {
    if (err instanceof SourceValidationError) throw err;
    const e = /** @type {NodeJS.ErrnoException} */ (err);
    throw new SourceValidationError('SOURCE_DENIED', `cannot inspect source: ${e.code ?? 'unknown'}`);
  }

  if (!stats || !stats.isFile()) {
    throw new SourceValidationError('UNSUPPORTED_SOURCE_ENCODING', `source is not a regular file: ${source.path}`);
  }
  if (toBigInt(stats.nlink) !== 1n) {
    throw new SourceValidationError('SOURCE_DENIED', 'hard-linked sources are forbidden');
  }

  if (toBigInt(stats.size) > BigInt(maxSourceBytes)) {
    throw new SourceValidationError('CONTEXT_TOO_LARGE', `source_bytes exceeds ${maxSourceBytes}`);
  }

  let handle;
  try {
    const flags = (runtime.constants.O_RDONLY ?? 0) | runtime.constants.O_NOFOLLOW;
    handle = await runtime.fs.open(absPath, flags);
  } catch (err) {
    const e = /** @type {NodeJS.ErrnoException} */ (err);
    if (e.code === 'ELOOP') throw new SourceValidationError('SOURCE_DENIED', 'symbolic-link source open was denied');
    throw new SourceValidationError('SOURCE_DENIED', `cannot open source: ${e.code ?? 'unknown'}`);
  }

  let content = '';
  let firstHandleStat;
  let lastHandleStat;
  /** @type {unknown} */
  let operationError;
  try {
    try {
      firstHandleStat = await handle.stat({ bigint: true });
    } catch {
      throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'cannot verify opened source identity');
    }
    if (!sameOpenIdentity(stats, firstHandleStat)) {
      throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'source identity changed before handle verification');
    }
    if (!firstHandleStat.isFile()) {
      throw new SourceValidationError('UNSUPPORTED_SOURCE_ENCODING', 'opened source is not a regular file');
    }
    if (toBigInt(firstHandleStat.nlink) !== 1n) {
      throw new SourceValidationError('SOURCE_DENIED', 'hard-linked sources are forbidden');
    }

    const bytes = await readBoundedHandle(handle, maxSourceBytes, runtime.readChunkBytes);
    try {
      lastHandleStat = await handle.stat({ bigint: true });
    } catch {
      throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'cannot verify source after read');
    }
    if (!sameHandleState(firstHandleStat, lastHandleStat)) {
      throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'source metadata changed during read');
    }
    if (BigInt(bytes.length) !== toBigInt(firstHandleStat.size)) {
      throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'source byte count disagrees with stable metadata');
    }
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new SourceValidationError('UNSUPPORTED_SOURCE_ENCODING', 'source is not valid UTF-8');
    }
    if (hasBinaryContent(content)) {
      throw new SourceValidationError('UNSUPPORTED_SOURCE_ENCODING', `source appears binary: ${source.path}`);
    }
  } catch (err) {
    operationError = err;
  }

  try {
    await handle.close();
  } catch {
    throw new SourceValidationError('SOURCE_HANDLE_CLEANUP_FAILED', 'source handle cleanup failed');
  }
  if (operationError) throw operationError;

  /** @type {Array<[string, number|undefined]>} */
  const rangeFields = [['line_start', source.line_start], ['line_end', source.line_end]];
  for (const [name, value] of rangeFields) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new SourceValidationError('INVALID_INPUT', `${name} must be a safe integer >= 1 for source ${source.id}`);
    }
  }
  if (source.line_start !== undefined && source.line_end !== undefined && source.line_start > source.line_end) {
    throw new SourceValidationError('INVALID_INPUT', `line_start (${source.line_start}) > line_end (${source.line_end}) for source ${source.id}`);
  }

  const lines = content.split('\n');
  const lineStart = source.line_start ?? 1;
  const lineEnd = source.line_end ?? lines.length;
  if (lineStart > lines.length || lineEnd > lines.length) {
    throw new SourceValidationError('INVALID_INPUT', `line range exceeds ${lines.length} lines for source ${source.id}`);
  }
  if (lineStart > lineEnd) {
    throw new SourceValidationError('INVALID_INPUT', `line_start (${lineStart}) > line_end (${lineEnd}) for source ${source.id}`);
  }
  const sliced = lines.slice(lineStart - 1, lineEnd).join('\n');

  return {
    id: source.id,
    kind: 'file',
    path: normalized,
    absolute_path_hash: hashString(absPath),
    file_identity_hash: hashString(`${stats.dev}:${stats.ino}`),
    content: sliced,
    bytes: Buffer.byteLength(sliced, 'utf8'),
    selected_lines: lineEnd - lineStart + 1,
    content_hash: hashString(sliced),
    source_protection: runtime.protectionMode,
    truncated: false,
    line_start: lineStart,
    line_end: lineEnd,
    total_lines: lines.length,
    handle_evidence: {
      final_handle_verified: true,
      intermediate_openat_verified: false,
      pre_open_identity_hash: hashFileState(stats, 'pre-open-identity'),
      first_handle_state_hash: hashFileState(firstHandleStat, 'first-handle-state'),
      last_handle_state_hash: hashFileState(lastHandleStat, 'last-handle-state'),
    },
  };
}

/**
 * Resolve sources sequentially so aggregate limits are deterministic and an
 * over-budget request cannot schedule more file reads after the first failure.
 * @param {RawSource[]} rawSources
 * @param {{workspaceRoot:string, allowedRoots?:string[], denyPatterns?:RegExp[], policy?:typeof SOURCE_POLICY_V2}} opts
 */
export async function resolveSources(rawSources, opts) {
  if (!Array.isArray(rawSources)) throw new SourceValidationError('INVALID_INPUT', 'sources must be an array');
  const policy = opts.policy ?? SOURCE_POLICY_V2;
  const limits = policy.limits;
  if (rawSources.length > limits.max_sources) {
    throw new SourceValidationError('CONTEXT_TOO_LARGE', `source_count exceeds ${limits.max_sources}`);
  }

  const ids = new Set();
  const identities = new Set();
  const sources = [];
  let totalSelectedBytes = 0;
  let totalSelectedLines = 0;

  for (const source of rawSources) {
    if (source && typeof source.id === 'string' && ids.has(source.id)) {
      throw new SourceValidationError('INVALID_INPUT', 'duplicate source id');
    }
    if (source && typeof source.id === 'string') ids.add(source.id);
    const resolved = await resolveSource(source, {
      workspaceRoot: opts.workspaceRoot,
      allowedRoots: opts.allowedRoots,
      denyPatterns: opts.denyPatterns,
      maxSourceBytes: limits.max_scanned_bytes_per_source,
    });
    if (resolved.bytes > limits.max_selected_bytes_per_source) {
      throw new SourceValidationError('CONTEXT_TOO_LARGE', `selected_source_bytes exceeds ${limits.max_selected_bytes_per_source}`);
    }
    if ((resolved.selected_lines ?? 0) > limits.max_lines_per_source) {
      throw new SourceValidationError('CONTEXT_TOO_LARGE', `selected_source_lines exceeds ${limits.max_lines_per_source}`);
    }
    if (resolved.file_identity_hash) {
      if (identities.has(resolved.file_identity_hash)) {
        throw new SourceValidationError('SOURCE_DENIED', 'duplicate file identity');
      }
      identities.add(resolved.file_identity_hash);
    }
    totalSelectedBytes += resolved.bytes;
    totalSelectedLines += resolved.selected_lines ?? 0;
    if (totalSelectedBytes > limits.max_total_selected_bytes) {
      throw new SourceValidationError('CONTEXT_TOO_LARGE', `total_source_bytes exceeds ${limits.max_total_selected_bytes}`);
    }
    if (totalSelectedLines > limits.max_total_selected_lines) {
      throw new SourceValidationError('CONTEXT_TOO_LARGE', `total_source_lines exceeds ${limits.max_total_selected_lines}`);
    }
    sources.push(resolved);
  }

  return Object.freeze({
    sources: Object.freeze(sources),
    budget: Object.freeze({
      source_count: sources.length,
      total_selected_bytes: totalSelectedBytes,
      total_selected_lines: totalSelectedLines,
    }),
    source_protection: sources[0]?.source_protection ?? ACTIVE_SOURCE_PROTECTION,
  });
}

/** @param {unknown} value @returns {bigint} */
function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'source metadata is not safely representable');
}

/** @param {unknown} mode @returns {bigint} */
function fileType(mode) {
  return toBigInt(mode) & 0o170000n;
}

/** @param {Record<string,unknown>} before @param {Record<string,unknown>} opened */
function sameOpenIdentity(before, opened) {
  return toBigInt(before.dev) === toBigInt(opened.dev)
    && toBigInt(before.ino) === toBigInt(opened.ino)
    && fileType(before.mode) === fileType(opened.mode);
}

const HANDLE_STATE_FIELDS = Object.freeze(['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs', 'nlink']);

/** @param {Record<string,unknown>} first @param {Record<string,unknown>} last */
function sameHandleState(first, last) {
  return HANDLE_STATE_FIELDS.every((field) => toBigInt(first[field]) === toBigInt(last[field]));
}

/** @param {Record<string,unknown>} state @param {string} domain @returns {string} */
function hashFileState(state, domain) {
  const material = HANDLE_STATE_FIELDS.map((field) => `${field}=${toBigInt(state[field]).toString()}`).join('|');
  return hashString(`${domain}|${material}`);
}

/**
 * @param {{read:(buffer:Buffer,offset:number,length:number,position:null)=>Promise<{bytesRead:number}>}} handle
 * @param {number} maxBytes
 * @param {number} chunkBytes
 */
async function readBoundedHandle(handle, maxBytes, chunkBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isSafeInteger(chunkBytes) || chunkBytes < 1) {
    throw new SourceValidationError('INVALID_INPUT', 'invalid source byte budget');
  }
  const chunks = [];
  let total = 0;
  while (total <= maxBytes) {
    const requested = Math.min(chunkBytes, maxBytes + 1 - total);
    const buffer = Buffer.allocUnsafe(requested);
    let bytesRead;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, requested, null));
    } catch {
      throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'source handle read failed');
    }
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > requested) {
      throw new SourceValidationError('SOURCE_CHANGED_DURING_READ', 'source handle returned an invalid byte count');
    }
    if (bytesRead === 0) break;
    total += bytesRead;
    chunks.push(buffer.subarray(0, bytesRead));
    if (total > maxBytes) {
      throw new SourceValidationError('CONTEXT_TOO_LARGE', `source_bytes exceeds ${maxBytes}`);
    }
  }
  return Buffer.concat(chunks, total);
}

/** @param {string} relPath @param {RegExp[]} [patterns] @returns {boolean} */
export function isSensitivePath(relPath, patterns = COMPILED_DEFAULT) {
  const normalized = relPath.replaceAll('\\', '/');
  const segments = normalized.split('/');
  const prefixes = segments.map((_, i) => segments.slice(0, i + 1).join('/'));
  return patterns.some((re) => {
    if (normalized.match(re)) return true;
    if (segments.some((seg) => seg.match(re))) return true;
    return prefixes.some((pref) => pref.match(re));
  });
}

/** @param {string} text @returns {boolean} */
function hasBinaryContent(text) {
  if (text.includes('\0')) return true;
  let nonPrintable = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i) ?? 0;
    if (cp < 32 && cp !== 9 && cp !== 10 && cp !== 13) {
      nonPrintable++;
    }
  }
  return nonPrintable > text.length * 0.1;
}

/** @param {string} str @returns {string} */
function hashString(str) {
  return `sha256:${createHash('sha256').update(str).digest('hex')}`;
}
