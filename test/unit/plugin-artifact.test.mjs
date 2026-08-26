import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import {
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ARTIFACT_MANIFEST_PATH,
  collectRuntimeFiles,
  createTarGz,
  extractTarGz,
} from '../../scripts/lib/plugin-artifact.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-cc-plugin-artifact-unit-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('collectRuntimeFiles recursively includes server dependencies and complete Skill directories', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'mcp', 'schema'), { recursive: true });
    mkdirSync(join(root, '.codex-plugin'), { recursive: true });
    mkdirSync(join(root, 'skills', 's', 'references'), { recursive: true });
    writeFileSync(join(root, '.codex-plugin', 'plugin.json'), '{}');
    writeFileSync(join(root, '.mcp.json'), '{}');
    writeFileSync(join(root, 'skills', 's', 'SKILL.md'), 'skill');
    writeFileSync(join(root, 'skills', 's', 'references', 'mode.md'), 'mode instructions');
    writeFileSync(join(root, 'mcp', 'server.mjs'), "import './schema/a.mjs';\nexport { value } from './runtime.mjs';\n");
    writeFileSync(join(root, 'mcp', 'schema', 'a.mjs'), "import { value } from '../runtime.mjs';\n");
    writeFileSync(join(root, 'mcp', 'runtime.mjs'), 'export const value = 1;\n');

    const files = collectRuntimeFiles({
      projectRoot: root,
      explicitEntries: ['.codex-plugin/plugin.json', '.mcp.json', 'skills/s/SKILL.md'],
      moduleEntries: ['mcp/server.mjs'],
    });
    assert.deepEqual(files.map((file) => file.path), [
      '.codex-plugin/plugin.json',
      '.mcp.json',
      'mcp/runtime.mjs',
      'mcp/schema/a.mjs',
      'mcp/server.mjs',
      'skills/s/SKILL.md',
      'skills/s/references/mode.md',
    ]);
  });
});

test('collectRuntimeFiles rejects symbolic links inside a packaged Skill directory', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'mcp'), { recursive: true });
    mkdirSync(join(root, 'skills', 's', 'references'), { recursive: true });
    writeFileSync(join(root, 'mcp', 'server.mjs'), 'export const value = 1;\n');
    writeFileSync(join(root, 'skills', 's', 'SKILL.md'), 'skill');
    writeFileSync(join(root, 'outside.md'), 'outside');
    symlinkSync(join(root, 'outside.md'), join(root, 'skills', 's', 'references', 'linked.md'));

    assert.throws(
      () => collectRuntimeFiles({
        projectRoot: root,
        explicitEntries: ['skills/s/SKILL.md'],
        moduleEntries: ['mcp/server.mjs'],
      }),
      /skill resource contains a symbolic link/i,
    );
  });
});

test('collectRuntimeFiles fails closed on runtime package dependencies and symlinks', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'mcp'), { recursive: true });
    writeFileSync(join(root, 'mcp', 'server.mjs'), "import value from 'undeclared-package';\n");
    assert.throws(
      () => collectRuntimeFiles({ projectRoot: root, explicitEntries: [], moduleEntries: ['mcp/server.mjs'] }),
      /bare runtime dependency|undeclared-package/,
    );

    writeFileSync(join(root, 'mcp', 'real.mjs'), 'export const value = 1;\n');
    symlinkSync(join(root, 'mcp', 'real.mjs'), join(root, 'mcp', 'linked.mjs'));
    writeFileSync(join(root, 'mcp', 'server.mjs'), "import './linked.mjs';\n");
    assert.throws(
      () => collectRuntimeFiles({ projectRoot: root, explicitEntries: [], moduleEntries: ['mcp/server.mjs'] }),
      /symbolic link/i,
    );
  });
});

test('deterministic ustar roundtrip preserves prefix paths and bytes', () => {
  withTempDir((root) => {
    const longPath = `${'prefix/'.repeat(16)}module.mjs`;
    const entries = [
      { path: 'mcp/server.mjs', content: Buffer.from('server') },
      { path: longPath, content: Buffer.from('long') },
      { path: ARTIFACT_MANIFEST_PATH, content: Buffer.from('{}') },
    ];
    const first = createTarGz(entries);
    const second = createTarGz([...entries].reverse());
    assert.deepEqual(first, second);

    const out = join(root, 'out');
    const extracted = extractTarGz(first, out);
    assert.deepEqual(extracted.sort(), entries.map((entry) => entry.path).sort());
    assert.equal(readFileSync(join(out, longPath), 'utf8'), 'long');
    assert.equal(lstatSync(join(out, longPath)).mode & 0o777, 0o644);
  });
});

test('tar writer rejects traversal and duplicate paths instead of normalizing them', () => {
  assert.throws(
    () => createTarGz([{ path: '../escape', content: Buffer.from('x') }]),
    /unsafe|relative|traversal/i,
  );
  assert.throws(
    () => createTarGz([
      { path: 'same', content: Buffer.from('a') },
      { path: 'same', content: Buffer.from('b') },
    ]),
    /duplicate/i,
  );
});

test('tar extractor rejects a corrupted header checksum', () => {
  withTempDir((root) => {
    const archive = createTarGz([{ path: 'mcp/server.mjs', content: Buffer.from('server') }]);
    const tar = gunzipSync(archive);
    tar[0] ^= 0x01;
    const corrupt = gzipSync(tar, { level: 9 });
    assert.throws(() => extractTarGz(corrupt, join(root, 'out')), /checksum/i);
  });
});
