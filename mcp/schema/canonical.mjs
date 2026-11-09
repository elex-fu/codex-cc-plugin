/**
 * Canonical JSON v2 (F0.1, F0.6).
 *
 * Single source of truth for every content hash in the plugin. The old
 * `JSON.stringify(value, Object.keys(value).sort())` replacer only sorted the
 * *root* keys, so nested evidence could mutate without changing the hash — the
 * collision dynamically confirmed by R1-F0-01 and R1-F0-06.
 *
 * Guarantees enforced here:
 *   1. DEEP recursive key sort at every object level (no root-key replacer).
 *   2. Stable handling of arrays (order-preserving) and rejection of values
 *      outside the controlled JSON subset (`undefined`, BigInt, Date, etc.).
 *   3. DOMAIN SEPARATOR — every payload is prefixed with its logical domain
 *      string before hashing, so a report and a capsule with the same byte
 *      layout can never collide.
 *   4. CONTENT vs IDENTITY domains are distinct. Security-sensitive callers
 *      construct explicit cores; this module never strips fields heuristically.
 *
 * After this lands, capsule.mjs and stage-report.mjs must route every hash
 * through this module. The root-key replacer pattern is banned (see R1-F0-06).
 */

import { createHash } from 'node:crypto';

/**
 * Canonical domain tags. Appended as a `domain:<tag>` envelope before hashing so
 * objects of different logical types can never produce the same digest. Kept as
 * plain `const` strings (not a frozen map) precisely so `noUncheckedIndexedAccess`
 * can never turn an access into `string | undefined`.
 */
export const HASH_ALGORITHM = 'codex-cc-domain-sha256-v2';
export const HASH_FRAME_VERSION = 'v2';
export const DOMAIN_REPORT = 'report';
export const DOMAIN_REPORT_CORE = 'report-core';
export const DOMAIN_ENVIRONMENT = 'environment-fingerprint';
export const DOMAIN_CAPSULE = 'capsule-content';
export const DOMAIN_CAPSULE_IDENTITY = 'capsule-identity';
export const DOMAIN_BLOCK = 'capsule-block-content';
export const DOMAIN_BLOCK_IDENTITY = 'capsule-block-identity';
export const DOMAIN_CONTENT = 'generic-content';
export const DOMAIN_IDENTITY = 'generic-identity';
export const DOMAIN_QUALIFICATION_MANIFEST = 'qualification-manifest';
export const DOMAIN_CHECK_EVIDENCE = 'check-evidence';
export const DOMAIN_REPORT_CONTENT = 'report-content';
export const DOMAIN_REPORT_IDENTITY = 'report-identity';
export const DOMAIN_ARTIFACT_MANIFEST = 'artifact-manifest';
export const DOMAIN_PLUGIN_DESCRIPTOR = 'plugin-descriptor';
export const DOMAIN_MARKETPLACE_MANIFEST = 'marketplace-manifest';
export const DOMAIN_DISTRIBUTION_MANIFEST = 'distribution-manifest';
export const DOMAIN_MCP_TOOL_RESULT = 'mcp-tool-result';
export const DOMAIN_QUALIFICATION_GENERATION = 'qualification-generation';
export const DOMAIN_QUALIFICATION_POINTER = 'qualification-pointer';
export const DOMAIN_QUALIFICATION_EVIDENCE = 'qualification-evidence';
export const DOMAIN_QUALIFICATION_FIXTURE = 'qualification-fixture';
export const DOMAIN_HOST_QUALIFICATION_TRACE = 'host-qualification-trace';
export const DOMAIN_HOST_IDENTITY = 'host-identity';
export const DOMAIN_S3_AUTOMATION_EVIDENCE = 's3-automation-evidence';
export const DOMAIN_PROBE_RECEIPT = 'probe-receipt';
export const DOMAIN_CONSULT_RESULT = 'consult-result';
export const DOMAIN_FULL_ACCESS_WORKSPACE = 'full-access-workspace';
export const DOMAIN_FULL_ACCESS_SESSION_RECORD = 'full-access-session-record';

/** Back-compat map (kept loose-typed). @type {Record<string,string>} */
export const DOMAINS = {
  report: DOMAIN_REPORT,
  reportCore: DOMAIN_REPORT_CORE,
  environment: DOMAIN_ENVIRONMENT,
  capsule: DOMAIN_CAPSULE,
  capsuleIdentity: DOMAIN_CAPSULE_IDENTITY,
  block: DOMAIN_BLOCK,
  blockIdentity: DOMAIN_BLOCK_IDENTITY,
  content: DOMAIN_CONTENT,
  identity: DOMAIN_IDENTITY,
  qualificationManifest: DOMAIN_QUALIFICATION_MANIFEST,
  checkEvidence: DOMAIN_CHECK_EVIDENCE,
  reportContent: DOMAIN_REPORT_CONTENT,
  reportIdentity: DOMAIN_REPORT_IDENTITY,
  artifactManifest: DOMAIN_ARTIFACT_MANIFEST,
  pluginDescriptor: DOMAIN_PLUGIN_DESCRIPTOR,
  marketplaceManifest: DOMAIN_MARKETPLACE_MANIFEST,
  distributionManifest: DOMAIN_DISTRIBUTION_MANIFEST,
  mcpToolResult: DOMAIN_MCP_TOOL_RESULT,
  qualificationGeneration: DOMAIN_QUALIFICATION_GENERATION,
  qualificationPointer: DOMAIN_QUALIFICATION_POINTER,
  qualificationEvidence: DOMAIN_QUALIFICATION_EVIDENCE,
  qualificationFixture: DOMAIN_QUALIFICATION_FIXTURE,
  hostQualificationTrace: DOMAIN_HOST_QUALIFICATION_TRACE,
  hostIdentity: DOMAIN_HOST_IDENTITY,
  s3AutomationEvidence: DOMAIN_S3_AUTOMATION_EVIDENCE,
  probeReceipt: DOMAIN_PROBE_RECEIPT,
  fullAccessWorkspace: DOMAIN_FULL_ACCESS_WORKSPACE,
  fullAccessSessionRecord: DOMAIN_FULL_ACCESS_SESSION_RECORD,
};

/**
 * Coerce any JSON-safe value into a deeply-canonical form: every object's keys
 * sorted recursively, arrays left order-stable, and non-canonical JSON inputs
 * rejected rather than silently accepted.
 *
 * @param {unknown} value
 * @returns {unknown} a value safe to feed into JSON.stringify()
 */
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return canonicalizeScalar(value);
  if (Array.isArray(value)) {
    const out = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new Error('canonicalize: sparse arrays are not JSON-canonical');
      out.push(canonicalize(value[index]));
    }
    return out;
  }
  if (ArrayBuffer.isView(value)) throw new Error('canonicalize: Buffer/TypedArray is not JSON-canonical');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('canonicalize: value must be a plain JSON object');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error('canonicalize: symbol-keyed properties are not JSON-canonical');
  }
  const obj = /** @type {Record<string, unknown>} */ (value);
  const out = /** @type {Record<string, unknown>} */ ({});
  for (const key of Object.keys(obj).sort()) {
    assertValidUnicode(key);
    out[key] = canonicalize(obj[key]);
  }
  return out;
}

/**
 * Canonicalize a single scalar. Inputs outside the controlled JSON subset fail
 * loudly instead of being omitted or coerced by JSON.stringify.
 * @param {unknown} value
 * @returns {unknown}
 */
function canonicalizeScalar(value) {
  if (value === undefined) throw new Error('canonicalize: undefined is not JSON-canonical');
  if (value === null) return null;
  const t = typeof value;
  if (t === 'bigint') throw new Error('canonicalize: BigInt is not JSON-safe');
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new Error(`canonicalize: ${value} is not JSON-safe`);
    return value;
  }
  if (t === 'boolean') return value;
  if (t === 'string') {
    assertValidUnicode(/** @type {string} */ (value));
    return value;
  }
  if (t === 'symbol' || t === 'function') {
    throw new Error(`canonicalize: ${t} is not JSON-canonical`);
  }
  // typeof null === 'object' is handled above; this is a non-array, non-Date plain object.
  return value;
}

/** Reject unpaired UTF-16 surrogate code units as required by JCS. @param {string} value */
function assertValidUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error('canonicalize: invalid Unicode lone high surrogate');
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error('canonicalize: invalid Unicode lone low surrogate');
    }
  }
}

/**
 * Produce a canonical JSON string from a value, deep-sorted and stable.
 *
 * SECURITY: never use the banned `Object.keys(value).sort()` root replacer —
 * it only sorts the top level and leaves nested mutation invisible.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

/**
 * Hash a value under a domain tag so different logical types cannot collide.
 * @param {string} domain one of DOMAINS values
 * @param {unknown} value
 * @returns {string} sha256:<hex>
 */
export function hashDomain(/** @type {string} */ domain, value) {
  if (typeof domain !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(domain)) {
    throw new Error(`hashDomain: invalid semantic domain: ${String(domain)}`);
  }
  const payload = canonicalJson(value);
  const hash = createHash('sha256');
  hash.update(`codex-cc:${domain}:${HASH_FRAME_VERSION}\0`, 'utf8');
  hash.update(payload, 'utf8');
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Hash the IDENTITY of an object — includes every field, stable across
 * re-runs only if every field (including random UUIDs/paths) matches exactly.
 * Use for tamper-evidence bindings where the raw bytes matter.
 *
 * Convenience wrapper over `hashDomain(DOMAIN_IDENTITY, value)`.
 * @param {unknown} value
 * @returns {string}
 */
export function hashIdentity(value, domain = DOMAIN_IDENTITY) {
  return hashDomain(domain, value);
}

/**
 * Hash the CONTENT of an object with identity fields stripped first. Two
 * capsules/evidence payloads that differ only by `capsule_id` or an absolute
 * host path still produce the same content hash. This is the portable,
 * environment-independent digest the design requires.
 *
 * @param {unknown} value
 * @param {string[]} [identityKeys] keys stripped before hashing
 * @returns {string}
 */
export function hashContent(value, identityKeys = [], domain = DOMAIN_CONTENT) {
  const stripped = stripKeys(value, new Set(identityKeys));
  return hashDomain(domain, stripped);
}

/**
 * Return a deep copy of `value` with the named keys removed at every nesting
 * level (objects only). Arrays and scalars pass through unchanged.
 * @param {unknown} value
 * @param {Set<string>} keys
 * @returns {unknown}
 */
export function stripKeys(value, keys) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stripKeys(item, keys));
  const obj = /** @type {Record<string, unknown>} */ (value);
  const out = /** @type {Record<string, unknown>} */ ({});
  for (const k of Object.keys(obj)) {
    if (keys.has(k)) continue;
    out[k] = stripKeys(obj[k], keys);
  }
  return out;
}
