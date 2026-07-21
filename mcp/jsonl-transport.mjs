/** Bounded newline-delimited JSON transport primitives for MCP stdio. */

const DEFAULT_MAX_FRAME_BYTES = 33_554_432;

/**
 * @param {{maxFrameBytes?:number,onMessage:(message:unknown)=>void,onProtocolError:(error:{code:number,message:string,reason:string})=>void}} options
 */
export function createJsonlReader({
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
  onMessage,
  onProtocolError,
}) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) throw new Error('maxFrameBytes must be a positive safe integer');
  if (typeof onMessage !== 'function' || typeof onProtocolError !== 'function') throw new Error('reader callbacks are required');

  /** @type {Buffer[]} */
  let chunks = [];
  let bytes = 0;
  let discarding = false;

  /** @param {Buffer} segment */
  function append(segment) {
    if (segment.length === 0) return;
    chunks.push(segment);
    bytes += segment.length;
  }

  function reset() {
    chunks = [];
    bytes = 0;
  }

  function emitOversized() {
    onProtocolError({ code: -32600, message: 'JSON-RPC frame exceeds byte limit', reason: 'frame_too_large' });
  }

  function completeFrame() {
    let frame = Buffer.concat(chunks, bytes);
    reset();
    if (frame.length > 0 && frame[frame.length - 1] === 0x0d) frame = frame.subarray(0, -1);
    if (frame.length === 0) return;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(frame);
    } catch {
      onProtocolError({ code: -32700, message: 'JSON-RPC frame is not valid UTF-8', reason: 'invalid_utf8' });
      return;
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      onProtocolError({ code: -32700, message: 'Parse error', reason: 'invalid_json' });
      return;
    }
    if (Array.isArray(value)) {
      onProtocolError({ code: -32600, message: 'JSON-RPC batching is not supported', reason: 'batch_not_supported' });
      return;
    }
    onMessage(value);
  }

  /** @param {Buffer|string|Uint8Array} input */
  function push(input) {
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
    let start = 0;
    for (let index = 0; index < buffer.length; index++) {
      if (buffer[index] !== 0x0a) continue;
      const segment = buffer.subarray(start, index);
      if (discarding) {
        discarding = false;
        reset();
        emitOversized();
      } else if (bytes + segment.length > maxFrameBytes) {
        reset();
        emitOversized();
      } else {
        append(segment);
        completeFrame();
      }
      start = index + 1;
    }
    const remainder = buffer.subarray(start);
    if (discarding) return;
    if (bytes + remainder.length > maxFrameBytes) {
      reset();
      discarding = true;
      return;
    }
    append(remainder);
  }

  function end() {
    reset();
    discarding = false;
  }

  return Object.freeze({ push, end, bufferedBytes: () => bytes });
}

/**
 * @param {import('node:stream').Writable} stream
 */
export function createJsonlWriter(stream) {
  if (!stream || typeof stream.write !== 'function') throw new Error('writable stream is required');
  let tail = Promise.resolve();

  /** @param {unknown} message */
  function send(message) {
    let line;
    try {
      line = `${JSON.stringify(message)}\n`;
    } catch (error) {
      return Promise.reject(error);
    }
    const current = tail.then(() => new Promise((resolve, reject) => {
      stream.write(line, 'utf8', (error) => {
        if (error) reject(error);
        else resolve(undefined);
      });
    }));
    tail = current;
    return current;
  }

  return Object.freeze({ send, flush: () => tail });
}
