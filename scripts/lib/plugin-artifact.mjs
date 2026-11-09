/**
 * Deterministic plugin artifact primitives.
 *
 * This module deliberately supports a narrow runtime module contract: static
 * ESM imports/exports and string-literal dynamic imports. Unsupported loading
 * mechanisms fail closed so a package cannot be declared self-contained while
 * silently omitting a dependency.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

import { verifyManifest } from '../../mcp/plugin-manifest.mjs';

export const ARTIFACT_MANIFEST_PATH = 'artifact-manifest.json';

export const DEFAULT_EXPLICIT_ENTRIES = Object.freeze([
  '.codex-plugin/plugin.json',
  '.mcp.json',
  'package-lock.json',
  'qualification/stages/S0/qualification-manifest.json',
  'qualification/stages/S1/qualification-manifest.json',
  'qualification/stages/S2/qualification-manifest.json',
  'qualification/stages/S3/qualification-manifest.json',
  'mcp/candidate-verifier.mjs',
  'mcp/dependency-snapshot.mjs',
  'mcp/seeded-baseline.mjs',
  'skills/delegate-to-claude/SKILL.md',
  'skills/develop-with-claude/SKILL.md',
]);

export const DEFAULT_MODULE_ENTRIES = Object.freeze([
  'mcp/server.mjs',
  'mcp/full-access-worker.mjs',
]);

const STATIC_SPECIFIER = /\b(?:import|export)\s+(?:[^'";]*?\s+from\s+)?(['"])([^'"\n]+)\1/g;
const DYNAMIC_SPECIFIER = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;

function toPosix(path) {
  return path.split(sep).join('/');
}

function assertSafeRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('artifact path must be a non-empty string');
  }
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/')) {
    throw new Error(`unsafe artifact path: ${path}`);
  }
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`artifact path contains traversal or empty segment: ${path}`);
  }
}

function assertNoSymlinkSegments(realRoot, relPath) {
  let cursor = realRoot;
  for (const segment of relPath.split('/')) {
    cursor = resolve(cursor, segment);
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw new Error(`runtime path contains a symbolic link: ${relPath}`);
    }
  }
}

function resolveProjectFile(realRoot, relPath) {
  const posixPath = toPosix(relPath);
  assertSafeRelativePath(posixPath);
  const candidate = resolve(realRoot, ...posixPath.split('/'));
  const escaped = relative(realRoot, candidate);
  if (escaped.startsWith(`..${sep}`) || escaped === '..' || escaped.startsWith('/')) {
    throw new Error(`runtime path escapes project root: ${relPath}`);
  }
  assertNoSymlinkSegments(realRoot, posixPath);
  const resolvedRealpath = realpathSync(candidate);
  const realEscaped = relative(realRoot, resolvedRealpath);
  if (realEscaped.startsWith(`..${sep}`) || realEscaped === '..' || realEscaped.startsWith('/')) {
    throw new Error(`runtime path resolves outside project root: ${relPath}`);
  }
  const stat = lstatSync(candidate);
  if (!stat.isFile()) throw new Error(`runtime path is not a regular file: ${relPath}`);
  return candidate;
}

/**
 * A packaged Skill is a directory contract, not just its SKILL.md entrypoint.
 * Include references, scripts, and assets recursively while rejecting links
 * and special files so the installed Skill cannot silently lose instructions
 * or redirect packaging outside the project tree.
 *
 * @param {string} realRoot
 * @param {string[]} explicitEntries
 */
function collectSkillResourcePaths(realRoot, explicitEntries) {
  const skillRoots = [...new Set(explicitEntries
    .map(toPosix)
    .filter((path) => /^skills\/[^/]+\/SKILL\.md$/.test(path))
    .map((path) => dirname(path)))];
  const collected = [];

  /** @param {string} directoryRel */
  function walk(directoryRel) {
    assertSafeRelativePath(directoryRel);
    const directoryAbs = resolve(realRoot, ...directoryRel.split('/'));
    assertNoSymlinkSegments(realRoot, directoryRel);
    const directoryStat = lstatSync(directoryAbs);
    if (!directoryStat.isDirectory()) throw new Error(`skill path is not a directory: ${directoryRel}`);

    for (const entry of readdirSync(directoryAbs, { withFileTypes: true })) {
      const rel = `${directoryRel}/${entry.name}`;
      assertSafeRelativePath(rel);
      const stat = lstatSync(resolve(directoryAbs, entry.name));
      if (stat.isSymbolicLink()) throw new Error(`skill resource contains a symbolic link: ${rel}`);
      if (stat.isDirectory()) walk(rel);
      else if (stat.isFile()) collected.push(rel);
      else throw new Error(`skill resource is not a regular file: ${rel}`);
    }
  }

  for (const skillRoot of skillRoots) walk(skillRoot);
  return collected;
}

function moduleSpecifiers(source, modulePath) {
  if (/\brequire\s*\(/.test(source) || /\bcreateRequire\b/.test(source)) {
    throw new Error(`unsupported runtime module loading mechanism in ${modulePath}`);
  }

  const found = [];
  for (const pattern of [STATIC_SPECIFIER, DYNAMIC_SPECIFIER]) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) found.push(match[2]);
  }

  const dynamicCallCount = [...source.matchAll(/\bimport\s*\(/g)].length;
  DYNAMIC_SPECIFIER.lastIndex = 0;
  const literalDynamicCount = [...source.matchAll(DYNAMIC_SPECIFIER)].length;
  if (dynamicCallCount !== literalDynamicCount) {
    throw new Error(`non-literal dynamic import is not packageable: ${modulePath}`);
  }
  return [...new Set(found)];
}

/**
 * Collect the complete local runtime dependency closure.
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {string[]} [options.explicitEntries]
 * @param {string[]} [options.moduleEntries]
 * @returns {Array<{path:string, content:Buffer}>}
 */
export function collectRuntimeFiles({
  projectRoot,
  explicitEntries = [...DEFAULT_EXPLICIT_ENTRIES],
  moduleEntries = [...DEFAULT_MODULE_ENTRIES],
}) {
  const realRoot = realpathSync(projectRoot);
  const queuedModules = [...moduleEntries];
  const visitedModules = new Set();
  const allPaths = new Set([
    ...explicitEntries,
    ...collectSkillResourcePaths(realRoot, explicitEntries),
  ]);

  while (queuedModules.length > 0) {
    const relModule = toPosix(queuedModules.shift());
    if (visitedModules.has(relModule)) continue;
    const absModule = resolveProjectFile(realRoot, relModule);
    const source = readFileSync(absModule, 'utf8');
    visitedModules.add(relModule);
    allPaths.add(relModule);

    for (const specifier of moduleSpecifiers(source, relModule)) {
      if (specifier.startsWith('node:')) continue;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        throw new Error(`bare runtime dependency is not vendored: ${specifier} (from ${relModule})`);
      }
      const dependencyAbs = resolve(dirname(absModule), specifier);
      const dependencyRel = toPosix(relative(realRoot, dependencyAbs));
      if (!dependencyRel.endsWith('.mjs')) {
        throw new Error(`relative runtime dependency must name an explicit .mjs file: ${specifier} (from ${relModule})`);
      }
      resolveProjectFile(realRoot, dependencyRel);
      queuedModules.push(dependencyRel);
    }
  }

  return [...allPaths]
    .sort((a, b) => Buffer.from(a).compare(Buffer.from(b)))
    .map((path) => ({ path, content: readFileSync(resolveProjectFile(realRoot, path)) }));
}

function splitUstarPath(path) {
  assertSafeRelativePath(path);
  if (Buffer.byteLength(path, 'utf8') <= 100) return { name: path, prefix: '' };
  const slashes = [];
  for (let index = 0; index < path.length; index += 1) {
    if (path[index] === '/') slashes.push(index);
  }
  for (let index = slashes.length - 1; index >= 0; index -= 1) {
    const splitAt = slashes[index];
    const prefix = path.slice(0, splitAt);
    const name = path.slice(splitAt + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`artifact path cannot be represented by POSIX ustar: ${path}`);
}

function writeString(header, value, offset, width, field) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > width) throw new Error(`${field} exceeds ustar field width`);
  bytes.copy(header, offset);
}

function writeOctal(header, value, offset, width, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${field} is not a safe non-negative integer`);
  const encoded = value.toString(8);
  if (encoded.length > width - 1) throw new Error(`${field} exceeds ustar field width`);
  writeString(header, `${encoded.padStart(width - 1, '0')}\0`, offset, width, field);
}

function tarRecord(path, content) {
  const { name, prefix } = splitUstarPath(path);
  const header = Buffer.alloc(512);
  writeString(header, name, 0, 100, 'name');
  writeOctal(header, 0o644, 100, 8, 'mode');
  writeOctal(header, 0, 108, 8, 'uid');
  writeOctal(header, 0, 116, 8, 'gid');
  writeOctal(header, content.length, 124, 12, 'size');
  writeOctal(header, 0, 136, 12, 'mtime');
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  writeString(header, 'ustar\0', 257, 6, 'magic');
  writeString(header, '00', 263, 2, 'version');
  writeString(header, prefix, 345, 155, 'prefix');

  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumField = `${checksum.toString(8).padStart(6, '0')}\0 `;
  writeString(header, checksumField, 148, 8, 'checksum');

  const padding = (512 - (content.length % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padding)]);
}

/**
 * Create a deterministic gzip-compressed POSIX ustar archive.
 * @param {Array<{path:string,content:Buffer|string}>} entries
 * @returns {Buffer}
 */
export function createTarGz(entries) {
  const seen = new Set();
  const normalized = entries.map((entry) => {
    assertSafeRelativePath(entry.path);
    if (seen.has(entry.path)) throw new Error(`duplicate artifact path: ${entry.path}`);
    seen.add(entry.path);
    return {
      path: entry.path,
      content: Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8'),
    };
  }).sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path)));

  const tar = Buffer.concat([
    ...normalized.map((entry) => tarRecord(entry.path, entry.content)),
    Buffer.alloc(1024),
  ]);
  const gzip = gzipSync(tar, { level: 9 });
  // gzip metadata is not part of the payload CRC. Fix it so output remains
  // deterministic across invocations on the same Node/zlib runtime.
  Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]).copy(gzip, 0);
  return gzip;
}

function readString(header, offset, width) {
  const field = header.subarray(offset, offset + width);
  const nul = field.indexOf(0);
  return field.subarray(0, nul === -1 ? field.length : nul).toString('utf8');
}

function readOctal(header, offset, width, field) {
  const value = readString(header, offset, width).trim();
  if (!/^[0-7]+$/.test(value)) throw new Error(`invalid ustar ${field}`);
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed)) throw new Error(`unsafe ustar ${field}`);
  return parsed;
}

function isZeroBlock(block) {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

/**
 * Safely extract the constrained ustar format emitted by createTarGz.
 * @param {Buffer} archive
 * @param {string} destination
 * @returns {string[]} extracted relative paths
 */
export function extractTarGz(archive, destination) {
  if (existsSync(destination) && readdirSync(destination).length > 0) {
    throw new Error('artifact extraction destination must be empty');
  }
  mkdirSync(destination, { recursive: true });
  const root = realpathSync(destination);
  const tar = gunzipSync(archive);
  const extracted = [];
  const seen = new Set();
  let offset = 0;
  let zeroBlocks = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (isZeroBlock(header)) {
      zeroBlocks += 1;
      if (zeroBlocks === 2) {
        if (!isZeroBlock(tar.subarray(offset))) throw new Error('non-zero data follows ustar terminator');
        return extracted.sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
      }
      continue;
    }
    if (zeroBlocks !== 0) throw new Error('invalid single zero block inside ustar archive');

    const expectedChecksum = readOctal(header, 148, 8, 'checksum');
    const checksumHeader = Buffer.from(header);
    checksumHeader.fill(0x20, 148, 156);
    let actualChecksum = 0;
    for (const byte of checksumHeader) actualChecksum += byte;
    if (actualChecksum !== expectedChecksum) throw new Error('ustar header checksum mismatch');

    const magic = readString(header, 257, 6);
    if (magic !== 'ustar') throw new Error('unsupported tar format: expected POSIX ustar');
    const typeflag = header[156];
    if (typeflag !== 0 && typeflag !== 0x30) throw new Error(`unsupported ustar entry type: ${typeflag}`);

    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    assertSafeRelativePath(path);
    if (seen.has(path)) throw new Error(`duplicate ustar entry: ${path}`);
    seen.add(path);

    const size = readOctal(header, 124, 12, 'size');
    const dataEnd = offset + size;
    if (dataEnd > tar.length) throw new Error(`truncated ustar entry: ${path}`);
    const content = tar.subarray(offset, dataEnd);
    const padding = (512 - (size % 512)) % 512;
    const paddedEnd = dataEnd + padding;
    if (paddedEnd > tar.length) throw new Error(`truncated ustar padding: ${path}`);
    if (!isZeroBlock(tar.subarray(dataEnd, paddedEnd))) throw new Error(`non-zero ustar padding: ${path}`);
    offset = paddedEnd;

    const output = resolve(root, ...path.split('/'));
    const escaped = relative(root, output);
    if (escaped.startsWith(`..${sep}`) || escaped === '..' || escaped.startsWith('/')) {
      throw new Error(`ustar entry escapes extraction root: ${path}`);
    }
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, content, { flag: 'wx', mode: 0o644 });
    extracted.push(path);
  }
  throw new Error('ustar archive is missing its two-block terminator');
}

function listExtractedFiles(root, current = root, prefix = '') {
  const files = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = resolve(current, entry.name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) throw new Error(`extracted artifact contains a symbolic link: ${rel}`);
    if (stat.isDirectory()) files.push(...listExtractedFiles(root, abs, rel));
    else if (stat.isFile()) files.push(rel);
    else throw new Error(`extracted artifact contains a special file: ${rel}`);
  }
  return files;
}

/**
 * Verify an extracted artifact using only its embedded manifest and bytes.
 * @param {string} root
 * @returns {{valid:boolean,errors:string[],manifest?:Record<string,unknown>}}
 */
export function verifyExtractedArtifact(root) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(resolve(root, ARTIFACT_MANIFEST_PATH), 'utf8'));
  } catch (error) {
    return { valid: false, errors: [`cannot read embedded artifact manifest: ${error.message}`] };
  }

  let actualFiles;
  try {
    actualFiles = listExtractedFiles(root).sort();
  } catch (error) {
    return { valid: false, errors: [error.message], manifest };
  }
  const expectedFiles = new Set([
    ...manifest.files.map((entry) => entry.path),
    ARTIFACT_MANIFEST_PATH,
  ]);
  for (const path of actualFiles) {
    if (!expectedFiles.delete(path)) errors.push(`unexpected file in extracted artifact: ${path}`);
  }
  for (const missing of expectedFiles) errors.push(`missing file in extracted artifact: ${missing}`);

  const payload = manifest.files
    .filter((entry) => actualFiles.includes(entry.path))
    .map((entry) => {
      const abs = resolve(root, entry.path);
      return {
        path: entry.path,
        content: readFileSync(abs),
        mode: lstatSync(abs).mode & 0o7777,
      };
    });
  const verified = verifyManifest(manifest, payload);
  errors.push(...verified.errors);
  return { valid: errors.length === 0, errors, manifest };
}
