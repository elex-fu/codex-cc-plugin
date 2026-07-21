/**
 * Test fixture loader.
 *
 * Provides a single source for fake-runtime fixtures (S0.3) and later
 * capability probe golden files. Fixtures live under test/fixtures and are
 * resolved relative to the project root so tests are stable regardless of cwd.
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
/** Project root = parent of the `mcp/` dir. */
export const projectRoot = resolve(here, '..');
/** Absolute path to the test/fixtures directory. */
export const fixturesDir = resolve(projectRoot, 'test', 'fixtures');

/**
 * Load and parse a JSON fixture by file name.
 * @param {string} name file name inside test/fixtures
 * @returns {unknown} parsed JSON value
 */
export function loadFixture(name) {
  if (name.includes('/') || name.includes('\\')) {
    throw new Error('fixture name must be a plain file name, no path segments');
  }
  const path = resolve(fixturesDir, name);
  let raw;
  try {
    raw = require('node:fs').readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`fixture not found: ${name}`, { cause: err });
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid fixture JSON: ${name}`, { cause: err });
  }
}

/**
 * Resolve an absolute path for a fixture file (used by fake runtime that
 * reads fixture contents as a fake Claude binary's stdout).
 * @param {string} name
 * @returns {string}
 */
export function fixturePath(name) {
  if (name.includes('/') || name.includes('\\')) {
    throw new Error('fixture name must be a plain file name, no path segments');
  }
  return resolve(fixturesDir, name);
}
