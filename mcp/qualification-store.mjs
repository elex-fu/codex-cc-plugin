/** Transactional, immutable S0 -> S2 qualification generation store. */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';

import {
  DOMAIN_QUALIFICATION_GENERATION,
  DOMAIN_QUALIFICATION_POINTER,
  canonicalJson,
  hashDomain,
} from './schema/canonical.mjs';
import { verifyThrough } from './report-verifier.mjs';

const STAGES = Object.freeze(['S0', 'S1', 'S2']);
const GENERATION_ID = /^g-[0-9]{8}T[0-9]{9}Z-[a-f0-9]{16}$/;
const HASH = /^sha256:[a-f0-9]{64}$/;
const MAX_METADATA_BYTES = 65_536;

/** @param {string} root @param {string} candidate */
function assertInside(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('/')) throw new Error('path escapes qualification root');
}

/** @param {string} path */
function assertDirectory(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('qualification store directory is invalid');
}

/** @param {string} path @param {unknown} value */
function atomicWriteJson(path, value) {
  const directory = dirname(path);
  const temporary = resolve(directory, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  let directoryFd;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, `${canonicalJson(value)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    directoryFd = openSync(directory, 'r');
    fsyncSync(directoryFd);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
    if (directoryFd !== undefined) try { closeSync(directoryFd); } catch {}
    rmSync(temporary, { force: true });
  }
}

/** @param {string} path @param {string} label */
function readStableJson(path, label) {
  let fd;
  try {
    const pathStat = lstatSync(path);
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || pathStat.size > MAX_METADATA_BYTES) throw new Error();
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile() || before.dev !== pathStat.dev || before.ino !== pathStat.ino || before.size !== pathStat.size) throw new Error();
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    if (bytes.length !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error();
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return /** @type {Record<string,any>} */ (parsed);
  } catch {
    throw new Error(`invalid ${label}`);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

/** @param {string|number|Date|undefined} value */
function timestamp(value) {
  const time = value === undefined ? Date.now() : value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) throw new Error('invalid qualification publication time');
  return new Date(/** @type {number} */ (time)).toISOString();
}

/** @param {string} iso */
function generatedId(iso) {
  return `g-${iso.replace(/[-:.]/g, '')}-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

/** @param {string} qualificationRoot */
function prepareStore(qualificationRoot) {
  const root = resolve(qualificationRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertDirectory(root);
  for (const child of ['.transactions', 'generations']) {
    const path = resolve(root, child);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    assertDirectory(path);
  }
  return root;
}

/**
 * @param {{qualificationRoot:string,generationId?:string,now?:string|number|Date}} options
 */
export function beginQualificationTransaction({ qualificationRoot, generationId, now }) {
  const root = prepareStore(qualificationRoot);
  const id = generationId ?? generatedId(timestamp(now));
  if (!GENERATION_ID.test(id)) throw new Error('invalid qualification generation id');
  const transactionRoot = resolve(root, '.transactions', `${id}.${randomUUID()}`);
  assertInside(resolve(root, '.transactions'), transactionRoot);
  mkdirSync(transactionRoot, { mode: 0o700 });
  return Object.freeze({
    qualification_root: root,
    generation_id: id,
    transaction_root: transactionRoot,
    reports_root: transactionRoot,
  });
}

/** @param {string} reportsRoot */
function loadAndVerifyReports(reportsRoot) {
  /** @type {Record<string,Record<string,any>>} */
  const reports = {};
  try {
    assertDirectory(reportsRoot);
    for (const stage of STAGES) {
      const stageRoot = resolve(reportsRoot, stage);
      assertDirectory(stageRoot);
      reports[stage] = readStableJson(resolve(stageRoot, `${stage}-report.json`), `${stage} qualification report`);
    }
    const verification = verifyThrough('S2', { reportsByStage: reports });
    if (!verification.valid || verification.computed_status !== 'qualified') throw new Error();
    return reports;
  } catch {
    throw new Error('transaction does not contain a complete qualified S0-S2 chain');
  }
}

/**
 * @param {{qualificationRoot:string,transaction:{qualification_root:string,generation_id:string,transaction_root:string,reports_root:string},bindingFingerprint:string,now?:string|number|Date}} options
 */
export function publishQualificationGeneration({ qualificationRoot, transaction, bindingFingerprint, now }) {
  const requestedRoot = resolve(qualificationRoot);
  if (!transaction || transaction.qualification_root !== requestedRoot) throw new Error('qualification transaction ownership mismatch');
  const transactionsRoot = resolve(requestedRoot, '.transactions');
  const transactionRoot = resolve(transaction.transaction_root);
  if (transaction.reports_root !== transaction.transaction_root || dirname(transactionRoot) !== transactionsRoot) {
    throw new Error('qualification transaction ownership mismatch');
  }
  assertInside(transactionsRoot, transactionRoot);
  if (!GENERATION_ID.test(transaction.generation_id) || !basename(transactionRoot).startsWith(`${transaction.generation_id}.`)) {
    throw new Error('qualification transaction ownership mismatch');
  }

  let generationRoot;
  try {
    prepareStore(requestedRoot);
    if (!HASH.test(bindingFingerprint)) throw new Error('binding fingerprint must be sha256');
    const reports = loadAndVerifyReports(transactionRoot);
    const createdAt = timestamp(now);
    /** @type {Record<string,string>} */
    const reportHashes = {};
    for (const stage of STAGES) {
      const report = reports[stage];
      if (!report || !HASH.test(report.report_hash)) throw new Error('qualification report hash is invalid');
      reportHashes[stage] = report.report_hash;
    }
    const core = {
      schema_version: 1,
      generation_id: transaction.generation_id,
      created_at: createdAt,
      binding_fingerprint: bindingFingerprint,
      report_hashes: reportHashes,
    };
    const metadata = { ...core, generation_hash: hashDomain(DOMAIN_QUALIFICATION_GENERATION, core) };
    atomicWriteJson(resolve(transactionRoot, 'generation.json'), metadata);

    generationRoot = resolve(requestedRoot, 'generations', transaction.generation_id);
    assertInside(resolve(requestedRoot, 'generations'), generationRoot);
    try { lstatSync(generationRoot); throw new Error('qualification generation already exists'); }
    catch (error) { if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ENOENT') throw error; }
    renameSync(transactionRoot, generationRoot);
    const pointerCore = {
      schema_version: 1,
      generation_id: transaction.generation_id,
      generation_hash: metadata.generation_hash,
      updated_at: createdAt,
    };
    atomicWriteJson(resolve(requestedRoot, 'current.json'), {
      ...pointerCore,
      pointer_hash: hashDomain(DOMAIN_QUALIFICATION_POINTER, pointerCore),
    });
    return Object.freeze({
      generation_id: transaction.generation_id,
      generation_hash: metadata.generation_hash,
      reports_root: generationRoot,
      report_hashes: Object.freeze({ ...metadata.report_hashes }),
    });
  } catch (error) {
    rmSync(transactionRoot, { recursive: true, force: true });
    if (generationRoot) rmSync(generationRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Resolve and authenticate the single current generation. @param {string} qualificationRoot */
export function resolvePublishedReportsRoot(qualificationRoot) {
  const root = resolve(qualificationRoot);
  try {
    assertDirectory(root);
    const pointer = readStableJson(resolve(root, 'current.json'), 'current qualification pointer');
    const pointerKeys = Object.keys(pointer).sort().join(',');
    if (pointerKeys !== 'generation_hash,generation_id,pointer_hash,schema_version,updated_at' || pointer.schema_version !== 1 || !GENERATION_ID.test(pointer.generation_id)) throw new Error();
    const pointerCore = {
      schema_version: pointer.schema_version,
      generation_id: pointer.generation_id,
      generation_hash: pointer.generation_hash,
      updated_at: pointer.updated_at,
    };
    if (!HASH.test(pointer.generation_hash) || pointer.pointer_hash !== hashDomain(DOMAIN_QUALIFICATION_POINTER, pointerCore)) throw new Error();

    const generationRoot = resolve(root, 'generations', pointer.generation_id);
    assertInside(resolve(root, 'generations'), generationRoot);
    assertDirectory(generationRoot);
    const metadata = readStableJson(resolve(generationRoot, 'generation.json'), 'qualification generation metadata');
    const metadataCore = {
      schema_version: metadata.schema_version,
      generation_id: metadata.generation_id,
      created_at: metadata.created_at,
      binding_fingerprint: metadata.binding_fingerprint,
      report_hashes: metadata.report_hashes,
    };
    if (Object.keys(metadata).sort().join(',') !== 'binding_fingerprint,created_at,generation_hash,generation_id,report_hashes,schema_version'
      || metadata.schema_version !== 1
      || metadata.generation_id !== pointer.generation_id
      || metadata.generation_hash !== pointer.generation_hash
      || metadata.generation_hash !== hashDomain(DOMAIN_QUALIFICATION_GENERATION, metadataCore)) throw new Error();
    const reports = loadAndVerifyReports(generationRoot);
    for (const stage of STAGES) {
      const report = reports[stage];
      if (!report || metadata.report_hashes?.[stage] !== report.report_hash) throw new Error();
    }
    return generationRoot;
  } catch {
    throw new Error('invalid current qualification pointer');
  }
}
