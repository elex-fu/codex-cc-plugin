import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import {
  createJsonlReader,
  createJsonlWriter,
} from '../../mcp/jsonl-transport.mjs';

test('reader reconstructs fragmented frames and emits multiple frames in byte order', () => {
  const messages = [];
  const errors = [];
  const reader = createJsonlReader({
    maxFrameBytes: 1024,
    onMessage: (message) => messages.push(message),
    onProtocolError: (error) => errors.push(error),
  });
  reader.push(Buffer.from('{"jsonrpc":"2.0","id":1,'));
  reader.push(Buffer.from('"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n'));
  assert.deepEqual(messages.map((message) => message.id), [1, 2]);
  assert.deepEqual(errors, []);
});

test('reader rejects malformed UTF-8, JSON and MCP batches without throwing', () => {
  const messages = [];
  const errors = [];
  const reader = createJsonlReader({
    maxFrameBytes: 1024,
    onMessage: (message) => messages.push(message),
    onProtocolError: (error) => errors.push(error),
  });
  reader.push(Buffer.from([0xc3, 0x28, 0x0a]));
  reader.push(Buffer.from('{bad json}\n'));
  reader.push(Buffer.from('[{"jsonrpc":"2.0","id":1,"method":"ping"}]\n'));
  reader.push(Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\r\n'));
  assert.deepEqual(messages.map((message) => message.id), [2]);
  assert.deepEqual(errors.map((error) => error.code), [-32700, -32700, -32600]);
});

test('oversized frame is discarded through LF and the next bounded frame survives', () => {
  const messages = [];
  const errors = [];
  const reader = createJsonlReader({
    maxFrameBytes: 32,
    onMessage: (message) => messages.push(message),
    onProtocolError: (error) => errors.push(error),
  });
  reader.push(Buffer.from('x'.repeat(20)));
  reader.push(Buffer.from(`${'y'.repeat(20)}\n`));
  reader.push(Buffer.from('{"id":1}\n'));
  assert.deepEqual(errors.map((error) => error.reason), ['frame_too_large']);
  assert.deepEqual(messages, [{ id: 1 }]);
  assert.equal(reader.bufferedBytes(), 0);
});

test('writer serializes concurrent sends into complete non-interleaved JSON lines', async () => {
  const stream = new PassThrough({ highWaterMark: 1 });
  const chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  const writer = createJsonlWriter(stream);
  await Promise.all([
    writer.send({ jsonrpc: '2.0', id: 1, result: { text: 'one\ntwo' } }),
    writer.send({ jsonrpc: '2.0', id: 2, result: { value: 2 } }),
    writer.send({ jsonrpc: '2.0', id: 3, result: { value: 3 } }),
  ]);
  await writer.flush();
  const lines = Buffer.concat(chunks).toString('utf8').trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((line) => line.id), [1, 2, 3]);
  assert.equal(lines[0].result.text, 'one\ntwo');
});
