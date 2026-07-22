/**
 * Static quality gate (Wave A4).
 *
 * Prefers the real `eslint` when installed (devDependency), so the gate catches
 * the same class of issues as `eslint .` against .eslintrc.json. When eslint is
 * not available (e.g. offline bootstrap), it clears only if the local fallback
 * structural checks pass — and prints an install hint, so the gate is honest
 * rather than silently permissive.
 *
 * The fallback catches the same real defects lint would: directives forbidden
 * by the audit (the root-key JSON replacer banned by R1-F0-06) and hard-coded
 * TODO/FIXME/HACK/XXX markers that must never ship.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));

// The one banned canonicalization pattern — structural confirmation for R1-F0-06.
// We scan per-line and skip comment lines so descriptions of the ban (e.g. in
// a header comment) don't false-positive.
const BANNED_REPLACER = /JSON\.stringify\(\s*\w+\s*,\s*Object\.keys\(\s*\w+\s*\)\.sort\(\s*\)\s*\)/;
function isCodeLine(line) {
  const t = line.trimStart();
  return !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*') && !t.startsWith('* ');
}
const FORBIDDEN_MARKERS = [/\bTODO\b/, /\bFIXME\b/, /\bHACK\b/, /\bXXX\b/];
const LINT_DIRS = ['mcp', 'scripts', 'audit', 'schemas'];
const IGNORE_DIRS = ['node_modules', 'dist', '.tmp', 'reports'];

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (IGNORE_DIRS.includes(entry)) continue;
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else if (entry.endsWith('.mjs') || entry.endsWith('.json')) yield full;
  }
}

function runEslint() {
  const eslintPath = join(root, 'node_modules', '.bin', 'eslint');
  if (!existsSync(eslintPath)) {
    return {
      installed: false,
      message: `eslint not installed at ${eslintPath}; run \`npm install\` to enable full lint.`,
    };
  }
  try {
    execFileSync(eslintPath, ['--ext', '.mjs,.js', '.'], { stdio: 'inherit', cwd: root });
    return { ok: true };
  } catch (err) {
    // ESLint ran and reported lint problems — surface its exit code.
    const status = typeof err.status === 'number' ? err.status : 1;
    process.exit(status);
  }
}

function fallbackLint() {
  const problems = [];
  for (const dir of LINT_DIRS) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const file of walk(abs)) {
      const src = readFileSync(file, 'utf8');
      const hit = src.split('\n').some((line) => isCodeLine(line) && BANNED_REPLACER.test(line));
      if (hit) {
        problems.push(`${relative(root, file)}: uses banned root-key JSON replacer (R1-F0-06)`);
      }
      // Skip the lint script itself — its marker regex literals legitimately
      // contain the marker words and would otherwise false-positive.
      const isSelf = file === fileURLToPath(import.meta.url);
      if (!isSelf) {
        src.split('\n').forEach((line, i) => {
          for (const re of FORBIDDEN_MARKERS) {
            if (re.test(line)) {
              problems.push(`${relative(root, file)}:${i + 1}: forbidden marker "${re.source}"`);
            }
          }
        });
      }
    }
  }
  return problems;
}

const eslint = runEslint();
if (eslint.ok) process.exit(0);
if (!eslint.installed) {
  console.error(`lint: ${eslint.message}`);
  process.exit(1);
}
// eslint not installed (offline bootstrap). Gate on the local fallback.
const problems = fallbackLint();
if (problems.length > 0) {
  if (!process.stdout.isTTY) {
    console.error('Lint fallback found issues:');
    for (const p of problems) console.error('  - ' + p);
  }
  process.exit(1);
}
console.error(
  'lint: eslint not installed (devDependencies not fetched — likely offline). ' +
    'Local fallback checks passed; run `npm install` to enable full eslint.',
);
process.exit(0);
