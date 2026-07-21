import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MCP_PROTOCOL_VERSION,
  createMcpLifecycle,
} from '../../mcp/mcp-lifecycle.mjs';

function initialize(id = 1, protocolVersion = MCP_PROTOCOL_VERSION) {
  return {
    jsonrpc: '2.0', id, method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  };
}

test('lifecycle requires initialize then initialized before operation', () => {
  const lifecycle = createMcpLifecycle();
  const early = lifecycle.accept({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(early.kind, 'respond');
  assert.equal(early.response.error.code, -32002);

  const init = lifecycle.accept(initialize(2));
  assert.equal(init.kind, 'respond');
  assert.equal(init.response.result.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.equal(lifecycle.state(), 'awaiting_initialized');

  const stillEarly = lifecycle.accept({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  assert.equal(stillEarly.response.error.code, -32002);
  const notification = lifecycle.accept({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notification.kind, 'ignore');
  assert.equal(lifecycle.state(), 'ready');
  assert.equal(lifecycle.accept({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }).kind, 'dispatch');
});

test('lifecycle validates initialize and negotiates the fixed server version', () => {
  const missing = createMcpLifecycle().accept({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(missing.response.error.code, -32602);

  const lifecycle = createMcpLifecycle();
  const negotiated = lifecycle.accept(initialize('init', '2099-01-01'));
  assert.equal(negotiated.response.result.protocolVersion, MCP_PROTOCOL_VERSION);
  const duplicate = lifecycle.accept(initialize('again'));
  assert.equal(duplicate.response.error.code, -32600);
});

test('lifecycle validates JSON-RPC shape, permits ping and ignores duplicate initialized notifications', () => {
  const lifecycle = createMcpLifecycle();
  assert.equal(lifecycle.accept({ jsonrpc: '1.0', id: 1, method: 'ping' }).response.error.code, -32600);
  assert.equal(lifecycle.accept({ jsonrpc: '2.0', id: {}, method: 'ping' }).response.error.code, -32600);
  assert.equal(lifecycle.accept({ jsonrpc: '2.0', id: 2, method: 'ping' }).kind, 'dispatch');
  lifecycle.accept(initialize(3));
  lifecycle.accept({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(lifecycle.accept({ jsonrpc: '2.0', method: 'notifications/initialized' }).kind, 'ignore');
});

test('draining lifecycle rejects new requests and ignores notifications', () => {
  const lifecycle = createMcpLifecycle();
  lifecycle.beginDraining();
  const request = lifecycle.accept({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(request.response.error.code, -32000);
  assert.equal(lifecycle.accept({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }).kind, 'ignore');
});
