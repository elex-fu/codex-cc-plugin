/** Lint gate behavior tests (Phase 0 baseline). */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const eslintBin = resolve(root, 'node_modules', '.bin', 'eslint');

function runLint(env = {}) {
  return execFileSync(process.execPath, ['scripts/lint.mjs'], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function runLintThrows(env = {}) {
  try {
    runLint(env);
    return { exitCode: 0, stdout: '', stderr: '' };
  } catch (err) {
    return {
      exitCode: /** @type {NodeJS.ErrnoException} */ (err).status ?? 1,
      stdout: String((/** @type {any} */ (err).stdout) ?? ''),
      stderr: String((/** @type {any} */ (err).stderr) ?? ''),
    };
  }
}

describe('lint gate', () => {
  it('fails when eslint binary is missing', () => {
    if (!existsSync(eslintBin)) {
      // If eslint is not installed, just verify the script exits non-zero.
      const result = runLintThrows();
      assert.notEqual(result.exitCode, 0, 'lint should fail if eslint is not installed');
      return;
    }
    // Temporarily hide eslint to simulate a fresh clone without npm install.
    const hidden = `${eslintBin}.hidden`;
    renameSync(eslintBin, hidden);
    try {
      const result = runLintThrows();
      assert.notEqual(result.exitCode, 0, 'lint should fail if eslint is not installed');
      assert.match(
        result.stderr,
        /eslint not installed|ESLint not available|install eslint/i,
        'stderr should tell the user eslint is missing',
      );
    } finally {
      renameSync(hidden, eslintBin);
    }
  });

  it('passes when eslint binary is present and source is clean', () => {
    if (!existsSync(eslintBin)) {
      // If eslint is not installed, skip this assertion rather than fail.
      return;
    }
    const out = runLint();
    assert.equal(out, '', 'eslint success should produce no output on stdout');
  });
});
