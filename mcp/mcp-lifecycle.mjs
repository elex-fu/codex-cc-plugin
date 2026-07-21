/** MCP 2025-06-18 initialization and shutdown state machine. */

export const MCP_PROTOCOL_VERSION = '2025-06-18';

const DEFAULT_SERVER_INFO = Object.freeze({ name: 'claude-delegator', version: '0.1.0' });

/** @param {unknown} id */
function validRequestId(id) {
  return typeof id === 'string' || Number.isSafeInteger(id);
}

/** @param {unknown} value */
function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} id @param {number} code @param {string} message */
function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id: validRequestId(id) ? id : null, error: { code, message } };
}

/**
 * @param {{serverInfo?:{name:string,version:string},capabilities?:Record<string,unknown>}} [options]
 */
export function createMcpLifecycle({
  serverInfo = DEFAULT_SERVER_INFO,
  capabilities = { tools: {} },
} = {}) {
  let current = 'pre_init';

  /** @param {unknown} raw */
  function accept(raw) {
    if (!plainObject(raw)) return { kind: 'respond', response: errorResponse(null, -32600, 'Invalid Request') };
    const message = /** @type {Record<string,unknown>} */ (raw);
    const hasId = Object.hasOwn(message, 'id');
    const id = message.id;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || message.method.length === 0
      || (hasId && !validRequestId(id))
      || (message.params !== undefined && !plainObject(message.params))) {
      return hasId
        ? { kind: 'respond', response: errorResponse(id, -32600, 'Invalid Request') }
        : { kind: 'ignore' };
    }

    const isRequest = hasId;
    const method = message.method;
    if (current === 'draining' || current === 'closed') {
      return isRequest
        ? { kind: 'respond', response: errorResponse(id, -32000, 'Server is shutting down') }
        : { kind: 'ignore' };
    }

    if (method === 'ping' && isRequest) return { kind: 'dispatch', message };

    if (method === 'initialize') {
      if (!isRequest) return { kind: 'ignore' };
      if (current !== 'pre_init') return { kind: 'respond', response: errorResponse(id, -32600, 'Initialize already completed') };
      const params = /** @type {Record<string,unknown>} */ (message.params ?? {});
      const clientInfo = params.clientInfo;
      if (typeof params.protocolVersion !== 'string'
        || !plainObject(params.capabilities)
        || !plainObject(clientInfo)
        || typeof /** @type {Record<string,unknown>} */ (clientInfo).name !== 'string'
        || typeof /** @type {Record<string,unknown>} */ (clientInfo).version !== 'string') {
        return { kind: 'respond', response: errorResponse(id, -32602, 'Invalid initialize params') };
      }
      current = 'awaiting_initialized';
      return {
        kind: 'respond',
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities,
            serverInfo,
          },
        },
      };
    }

    if (method === 'notifications/initialized') {
      if (!isRequest && current === 'awaiting_initialized') current = 'ready';
      return { kind: 'ignore' };
    }

    if (current !== 'ready') {
      return isRequest
        ? { kind: 'respond', response: errorResponse(id, -32002, 'Server not initialized') }
        : { kind: 'ignore' };
    }
    return { kind: 'dispatch', message };
  }

  return Object.freeze({
    accept,
    state: () => current,
    beginDraining: () => { if (current !== 'closed') current = 'draining'; },
    close: () => { current = 'closed'; },
  });
}
