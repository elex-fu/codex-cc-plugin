import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  createSourceResolver,
  SourceValidationError,
} from '../../mcp/sources.mjs';

const root = resolve(process.cwd(), '.tmp', 'source-handle');

function fileStat(overrides = {}) {
  return {
    dev: 1n,
    ino: 2n,
    mode: 0o100644n,
    size: 3n,
    mtimeNs: 10n,
    ctimeNs: 20n,
    nlink: 1n,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    ...overrides,
  };
}

function directoryStat(overrides = {}) {
  return {
    ...fileStat({ mode: 0o040755n, ...overrides }),
    isFile: () => false,
    isDirectory: () => true,
  };
}

function fakeIo({ pre, first, last, content = Buffer.from('abc'), postError, closeError } = {}) {
  const state = { openCalls: 0, readCalls: 0, closeCalls: 0, flags: 0 };
  let statCalls = 0;
  let offset = 0;
  const handle = {
    async stat() {
      statCalls++;
      if (statCalls > 1 && postError) throw postError;
      return statCalls === 1 ? (first ?? fileStat()) : (last ?? first ?? fileStat());
    },
    async read(buffer, bufferOffset, length) {
      state.readCalls++;
      const bytesRead = Math.min(length, content.length - offset);
      if (bytesRead > 0) content.copy(buffer, bufferOffset, offset, offset + bytesRead);
      offset += bytesRead;
      return { bytesRead, buffer };
    },
    async close() {
      state.closeCalls++;
      if (closeError) throw closeError;
    },
  };
  return {
    state,
    fs: {
      async realpath() { return root; },
      async stat() { return directoryStat(); },
      async lstat(path) { return path === root ? directoryStat() : (pre ?? fileStat()); },
      async open(_path, flags) {
        state.openCalls++;
        state.flags = flags;
        return handle;
      },
    },
  };
}

const descriptor = { id: 'source', kind: 'file', path: 'source.txt' };
const options = { workspaceRoot: root };

test('file source is unavailable with zero opens when O_NOFOLLOW is absent; inline remains available', async () => {
  const io = fakeIo();
  const resolver = createSourceResolver({ fs: io.fs, constants: { O_RDONLY: 0 } });
  await assert.rejects(
    resolver(descriptor, options),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_PROTECTION_UNAVAILABLE',
  );
  assert.equal(io.state.openCalls, 0);
  const inline = await resolver({ id: 'inline', kind: 'inline', content: 'ok' }, options);
  assert.equal(inline.content, 'ok');
  assert.equal(inline.source_protection, 'inline_only');
});

test('cross-device pre-open source is rejected without opening', async () => {
  const io = fakeIo({ pre: fileStat({ dev: 2n }) });
  const resolver = createSourceResolver({ fs: io.fs, constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000 } });
  await assert.rejects(
    resolver(descriptor, options),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_DENIED',
  );
  assert.equal(io.state.openCalls, 0);
});

test('handle open uses O_NOFOLLOW and rejects pre-open identity replacement before reading', async () => {
  const io = fakeIo({ pre: fileStat({ ino: 2n }), first: fileStat({ ino: 3n }) });
  const resolver = createSourceResolver({ fs: io.fs, constants: { O_RDONLY: 1, O_NOFOLLOW: 0x20000 } });
  await assert.rejects(
    resolver(descriptor, options),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_CHANGED_DURING_READ',
  );
  assert.equal(io.state.flags, 0x20001);
  assert.equal(io.state.readCalls, 0);
  assert.equal(io.state.closeCalls, 1);
});

test('bounded handle read rejects growth beyond the byte limit and always closes', async () => {
  const io = fakeIo({
    pre: fileStat({ size: 3n }),
    first: fileStat({ size: 3n }),
    content: Buffer.from('abcdef'),
  });
  const resolver = createSourceResolver({
    fs: io.fs,
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000 },
    readChunkBytes: 2,
  });
  await assert.rejects(
    resolver(descriptor, { ...options, maxSourceBytes: 5 }),
    (err) => err instanceof SourceValidationError && err.code === 'CONTEXT_TOO_LARGE' && /source_bytes/.test(err.message),
  );
  assert.equal(io.state.closeCalls, 1);
});

test('post-handle metadata mutation and post-stat failure fail closed', async () => {
  for (const io of [
    fakeIo({ first: fileStat(), last: fileStat({ mtimeNs: 11n }) }),
    fakeIo({ postError: new Error('fstat unavailable') }),
  ]) {
    const resolver = createSourceResolver({ fs: io.fs, constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000 } });
    await assert.rejects(
      resolver(descriptor, options),
      (err) => err instanceof SourceValidationError && err.code === 'SOURCE_CHANGED_DURING_READ',
    );
    assert.equal(io.state.closeCalls, 1);
  }
});

test('premature EOF that disagrees with stable fstat size fails closed', async () => {
  const io = fakeIo({
    pre: fileStat({ size: 3n }),
    first: fileStat({ size: 3n }),
    last: fileStat({ size: 3n }),
    content: Buffer.from('ab'),
  });
  const resolver = createSourceResolver({ fs: io.fs, constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000 } });
  await assert.rejects(
    resolver(descriptor, options),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_CHANGED_DURING_READ',
  );
  assert.equal(io.state.closeCalls, 1);
});

test('handle close failure has its own stable error', async () => {
  const io = fakeIo({ closeError: new Error('close failed') });
  const resolver = createSourceResolver({ fs: io.fs, constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000 } });
  await assert.rejects(
    resolver(descriptor, options),
    (err) => err instanceof SourceValidationError && err.code === 'SOURCE_HANDLE_CLEANUP_FAILED',
  );
});

test('fatal UTF-8 decoder rejects malformed byte sequences', async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(resolve(root, 'source.txt'), Buffer.from([0xc3, 0x28]));
  await assert.rejects(
    createSourceResolver()(descriptor, options),
    (err) => err instanceof SourceValidationError && err.code === 'UNSUPPORTED_SOURCE_ENCODING',
  );
});
