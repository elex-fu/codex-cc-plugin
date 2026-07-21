/**
 * Secret canary + workspace manifest (S0.5).
 *
 * Two responsibilities:
 *   1. Build a content-hash manifest of a workspace tree and compare before/
 *      after calls to detect mutation (V-S0-05).
 *   2. Scan text output for known canary tokens or suspicious high-entropy
 *      strings so tests can assert that logs/outputs never leak secrets.
 *
 * The entropy heuristic is simple and conservative: it flags long strings
 * with high Shannon entropy that also look like typical token shapes
 * (base64/hex). It is NOT a semantic secret scanner (design doc 12.4).
 */

import {
  readdirSync,
  lstatSync,
  realpathSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  constants as FS_CONSTANTS,
} from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';

export const DEFAULT_DENY_PATTERNS = Object.freeze([
  '.env',
  '.env.*',
  'id_rsa',
  'id_ed25519',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'credentials.json',
  'credentials.*',
  '.git/objects',
  '.git/config',
  '.codex',
  '.claude',
  '.aws',
]);

/**
 * Compile deny patterns (strings or RegExps) into an array of RegExp.
 * Strings are escaped and anchored (glob `*` → `.*`).
 *
 * @param {ReadonlyArray<string|RegExp>} patterns
 * @returns {RegExp[]}
 */
export function compileDenyPatterns(patterns) {
  return patterns.map((p) => {
    if (p instanceof RegExp) return p;
    if (p.startsWith('/') && p.lastIndexOf('/') > 0) {
      const last = p.lastIndexOf('/');
      const body = p.slice(1, last);
      const flags = p.slice(last + 1);
      return new RegExp(body, flags);
    }
    // glob-like wildcard: escape regex metachars first, then convert * →.*
    const escaped = p
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/(?<!\\)\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i');
  });
}

export const COMPILED_DEFAULT = compileDenyPatterns(DEFAULT_DENY_PATTERNS);

export const WORKSPACE_MANIFEST_POLICY_V2 = Object.freeze({
  version: 'workspace-manifest-policy-v2',
  mode: 'best_effort_trusted-v1',
  allow_symlinks: false,
  allow_special_files: false,
  allow_hard_links: false,
  allow_cross_device: false,
  final_handle_verified: true,
  intermediate_openat_verified: false,
  limits: Object.freeze({
    max_files: 100_000,
    max_file_bytes: 67_108_864,
    max_total_bytes: 1_073_741_824,
    max_depth: 64,
  }),
});

/**
 * Decide whether a relative path matches any deny pattern.
 * Matches full path, any segment, or a path prefix (anchored).
 *
 * @param {string} relPath
 * @param {RegExp[]} patterns
 * @returns {boolean}
 */
export function isSensitivePath(relPath, patterns = COMPILED_DEFAULT) {
  const normalized = relPath.replaceAll('\\', '/');
  const segments = normalized.split('/');
  // Build the set of prefixes: for "a/b/c" → ["a", "a/b", "a/b/c"].
  const prefixes = segments.map((_, i) => segments.slice(0, i + 1).join('/'));
  return patterns.some((re) => {
    // Exact full-path or segment match (compiled patterns are anchored).
    if (normalized.match(re)) return true;
    if (segments.some((seg) => seg.match(re))) return true;
    // Path-prefix match: .git/objects should deny .git/objects/abc too.
    // Use an anchored "starts with" test via a derived prefix regex.
    return prefixes.some((pref) => pref.match(re));
  });
}

/**
 * Build a stable manifest of a directory. Returns entries sorted by path,
 * each with a sha256: content hash, plus a root hash over the joined lines.
 */
/**
 * @param {string} root
 * @param {{ denyPatterns?: RegExp[], limits?:Partial<typeof WORKSPACE_MANIFEST_POLICY_V2.limits> }} [options]
 * @returns {{ root: string, rootHash: string, entries: Array<{path: string, hash: string, bytes: number}>, scannedAt: string, policy:object, metrics:{files:number,bytes:number,max_depth:number} }}
 */
export function buildWorkspaceManifest(root, { denyPatterns = COMPILED_DEFAULT, limits: limitOverrides = {} } = {}) {
  const limits = Object.freeze({ ...WORKSPACE_MANIFEST_POLICY_V2.limits, ...limitOverrides });
  validateManifestLimits(limits);
  if (typeof FS_CONSTANTS.O_NOFOLLOW !== 'number') throw new Error('workspace manifest handle protection is unavailable');

  const suppliedRootStat = lstatSync(root, { bigint: true });
  if (suppliedRootStat.isSymbolicLink()) throw new Error('workspace root symbolic link is forbidden');
  if (!suppliedRootStat.isDirectory()) throw new Error('workspace root must be a directory');
  const canonicalRoot = realpathSync(root);
  const rootStat = lstatSync(canonicalRoot, { bigint: true });

  /** @type {Array<{path: string, hash: string, bytes: number}>} */
  const entries = [];
  const metrics = { files: 0, bytes: 0, max_depth: 0 };
  walkManifest(canonicalRoot, '', 0, entries, denyPatterns, limits, metrics, rootStat.dev);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const hasher = createHash('sha256');
  for (const e of entries) {
    hasher.update(`${e.path}\0${e.hash}\n`);
  }
  return {
    root,
    rootHash: `sha256:${hasher.digest('hex')}`,
    entries,
    scannedAt: new Date().toISOString(),
    policy: Object.freeze({
      version: WORKSPACE_MANIFEST_POLICY_V2.version,
      mode: WORKSPACE_MANIFEST_POLICY_V2.mode,
      allow_symlinks: false,
      allow_special_files: false,
      allow_hard_links: false,
      allow_cross_device: false,
      final_handle_verified: true,
      intermediate_openat_verified: false,
      limits,
    }),
    metrics: Object.freeze({ ...metrics }),
  };
}

/**
 * Recursively walk a directory, appending entries for non-denied files.
 *
 * @param {string} base
 * @param {string} rel
 * @param {number} depth
 * @param {Array<{path: string, hash: string, bytes: number}>} entries
 * @param {RegExp[]} denyPatterns
 * @param {{max_files:number,max_file_bytes:number,max_total_bytes:number,max_depth:number}} limits
 * @param {{files:number,bytes:number,max_depth:number}} metrics
 * @param {bigint} rootDev
 */
function walkManifest(base, rel, depth, entries, denyPatterns, limits, metrics, rootDev) {
  const names = readdirSync(base).sort();
  for (const name of names) {
    const childBase = resolve(base, name);
    const childRel = rel ? `${rel}${sep}${name}` : name;
    const stats = lstatSync(childBase, { bigint: true });
    if (stats.isSymbolicLink()) throw new Error('workspace manifest rejects symbolic links');
    if (stats.dev !== rootDev) throw new Error('workspace manifest rejects cross-device entries');
    if (stats.isDirectory()) {
      if (isSensitivePath(childRel, denyPatterns)) continue;
      const childDepth = depth + 1;
      if (childDepth > limits.max_depth) throw new Error(`manifest_depth exceeds ${limits.max_depth}`);
      metrics.max_depth = Math.max(metrics.max_depth, childDepth);
      walkManifest(childBase, childRel, childDepth, entries, denyPatterns, limits, metrics, rootDev);
    } else if (stats.isFile()) {
      if (stats.nlink !== 1n) throw new Error('workspace manifest rejects hard-linked files');
      if (isSensitivePath(childRel, denyPatterns)) continue;
      if (stats.size > BigInt(limits.max_file_bytes)) throw new Error(`manifest_file_bytes exceeds ${limits.max_file_bytes}`);
      if (metrics.files + 1 > limits.max_files) throw new Error(`manifest_files exceeds ${limits.max_files}`);
      if (BigInt(metrics.bytes) + stats.size > BigInt(limits.max_total_bytes)) {
        throw new Error(`manifest_bytes exceeds ${limits.max_total_bytes}`);
      }
      const content = readManifestFile(childBase, stats, limits.max_file_bytes);
      const hash = createHash('sha256').update(content).digest('hex');
      entries.push({ path: childRel, hash: `sha256:${hash}`, bytes: content.length });
      metrics.files++;
      metrics.bytes += content.length;
    } else {
      throw new Error('workspace manifest rejects special file types');
    }
  }
}

/** @param {{max_files:number,max_file_bytes:number,max_total_bytes:number,max_depth:number}} limits */
function validateManifestLimits(limits) {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid workspace manifest limit: ${name}`);
  }
}

/** @param {string} path @param {import('node:fs').BigIntStats} before @param {number} maxBytes */
function readManifestFile(path, before, maxBytes) {
  let descriptor;
  try {
    descriptor = openSync(path, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code ?? 'unknown';
    throw new Error(`workspace manifest cannot open file: ${code}`);
  }
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  let operationError;
  try {
    const first = fstatSync(descriptor, { bigint: true });
    if (!sameManifestOpenIdentity(before, first)) throw new Error('workspace manifest file identity changed before open');
    while (total <= maxBytes) {
      const requested = Math.min(65_536, maxBytes + 1 - total);
      const chunk = Buffer.allocUnsafe(requested);
      const bytesRead = readSync(descriptor, chunk, 0, requested, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      chunks.push(chunk.subarray(0, bytesRead));
      if (total > maxBytes) throw new Error(`manifest_file_bytes exceeds ${maxBytes}`);
    }
    const last = fstatSync(descriptor, { bigint: true });
    if (!sameManifestHandleState(first, last) || BigInt(total) !== first.size) {
      throw new Error('workspace manifest file changed during read');
    }
  } catch (error) {
    operationError = error;
  }
  try {
    closeSync(descriptor);
  } catch {
    throw new Error('workspace manifest handle cleanup failed');
  }
  if (operationError) throw operationError;
  return Buffer.concat(chunks, total);
}

/** @param {import('node:fs').BigIntStats} before @param {import('node:fs').BigIntStats} opened */
function sameManifestOpenIdentity(before, opened) {
  return before.dev === opened.dev
    && before.ino === opened.ino
    && (before.mode & 0o170000n) === (opened.mode & 0o170000n);
}

/** @param {import('node:fs').BigIntStats} first @param {import('node:fs').BigIntStats} last */
function sameManifestHandleState(first, last) {
  return first.dev === last.dev
    && first.ino === last.ino
    && first.mode === last.mode
    && first.size === last.size
    && first.mtimeNs === last.mtimeNs
    && first.ctimeNs === last.ctimeNs
    && first.nlink === last.nlink;
}

/**
 * Scan text for known canary tokens or high-entropy strings.
 * Returns an array of hits: { type: 'exact-canary' | 'entropy', match }.
 */
/**
 * @param {string} text
 * @param {string[]} canaries
 * @returns {Array<{type: 'exact-canary' | 'entropy', match: string}>}
 */
export function scanForSecrets(text, canaries = []) {
  /** @type {Array<{type: 'exact-canary' | 'entropy', match: string}>} */
  const hits = [];
  for (const canary of canaries) {
    if (canary && text.includes(canary)) {
      hits.push({ type: 'exact-canary', match: canary });
    }
  }
  // entropy scan over candidate tokens
  const candidates = extractTokenCandidates(text);
  for (const candidate of candidates) {
    if (entropyAboveThreshold(candidate)) {
      hits.push({ type: 'entropy', match: candidate.slice(0, 12) + '...' });
    }
  }
  return hits;
}

const TOKEN_RE = /\b([A-Za-z0-9+/=_-]{28,})\b/g;

/**
 * @param {string} text
 * @returns {string[]}
 */
function extractTokenCandidates(text) {
  /** @type {string[]} */
  const out = [];
  let m;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(text)) !== null) {
    out.push(/** @type {string} */ (m[1]));
  }
  return out;
}

/**
 * @param {string} str
 * @returns {boolean}
 */
function entropyAboveThreshold(str) {
  if (str.length < 28) return false;
  const freq = new Map();
  for (const ch of str) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of freq.values()) {
    const p = count / len;
    if (p > 0) entropy -= p * Math.log2(p);
  }
  // base64 random bytes ≈ 6 bits/char; hex tokens ≈ 4 bits/char. Use a
  // threshold that catches hex/.base64 token shapes without flagging natural
  // language (which is filtered by the 28+ char minimum upstream).
  return entropy >= 3.8;
}

/**
 * Decide whether a piece of evidence (string or any object) carries a
 * secret-like payload: known bearer/canary prefixes or high-entropy candidate
 * tokens. Used by the report writer to refuse secret-bearing evidence (R1-F0-05).
 *
 * @param {unknown} evidence
 * @returns {boolean}
 */
export function isSecretLike(evidence) {
  if (evidence === null || evidence === undefined) return false;
  let text;
  if (typeof evidence === 'string') {
    text = evidence;
  } else if (typeof evidence === 'object') {
    try {
      text = JSON.stringify(evidence);
    } catch {
      return false;
    }
  } else {
    return false;
  }
  if (text.length === 0) return false;
  // Known secret shapes: bearer tokens, sk-* API keys, the literal word
  // "canary" paired with a credential tier. These fire regardless of entropy.
  const SECRET_PREFIX_RE = /\b(Bearer\s+(sk-[-A-Za-z0-9_]+|Live|live|test|tok|[-A-Za-z0-9_]{8,})|sk-[-A-Za-z0-9_]{8,})\b/i;
  const CANARY_LITERAL = /canary/i;
  if (SECRET_PREFIX_RE.test(text)) return true;
  if (CANARY_LITERAL.test(text) && /\b(secret|token|key|password|sk-)\b/i.test(text)) return true;

  // High-entropy token candidates are only treated as secret-like when they
  // contain mixed character classes (upper + lower + digit), which excludes
  // clean hex/base64 hashes that legitimately appear in evidence digests.
  const candidates = extractTokenCandidates(text);
  for (const candidate of candidates) {
    if (!entropyAboveThreshold(candidate)) continue;
    const mixedCase = /[a-z]/.test(candidate) && /[A-Z]/.test(candidate);
    const hasDigit = /[0-9]/.test(candidate);
    if (mixedCase && hasDigit) return true;
  }
  return false;
}

/**
 * Assert that none of the supplied canary tokens appear in the given texts.
 * Throws on the first hit so tests fail loudly.
 *
 * @param {{ text?: string, stderr?: string, canaries: string[] }} arg0
 */
export function assertNoLeak({ text = '', stderr = '', canaries }) {
  const combined = [text, stderr];
  for (const haystack of combined) {
    if (!haystack) continue;
    for (const canary of canaries) {
      if (canary && haystack.includes(canary)) {
        throw new Error(`secret canary leaked: ${canary}`);
      }
    }
  }
}
