/**
 * PageRig bridge.
 *
 * The Chrome extension can only make outbound connections, so it connects to a
 * loopback WebSocket served here. The MCP server embeds this bridge and calls
 * into it directly; there is no separate daemon and no HTTP command endpoint.
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 17321;
const DEFAULT_COMMAND_TIMEOUT_MS = 120000;
const DEFAULT_WAIT_EXTENSION_MS = 35000;
const MAX_WAIT_HEARTBEAT_MS = 60000;

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function disconnectedError(message = 'extension_not_connected') {
  const error = new Error(message);
  error.code = 'EXTENSION_DISCONNECTED';
  error.hint = 'Chrome 未加载 PageRig 扩展，或扩展 Service Worker 正在重连。';
  return error;
}

function portInUseError(port, cause) {
  const error = new Error(`port_in_use: ${port}`);
  error.code = 'PORT_IN_USE';
  error.hint = `另一个 PageRig MCP server 已占用 ${port}。关闭那个 agent 会话，或设置 BB_PORT 并同步修改扩展的服务地址。`;
  error.cause = cause;
  return error;
}

function closeWebSocket(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {}
      resolve();
    }, 500);
    ws.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      ws.close();
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Start the loopback WebSocket bridge.
 *
 * @param {object} [options]
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {number} [options.commandTimeoutMs]
 * @param {number} [options.waitForExtensionMs]
 * @param {(message: string) => void} [options.log]
 */
export async function startBridge(options = {}) {
  const host = options.host || process.env.BB_HOST || DEFAULT_HOST;
  const port = positiveNumber(options.port ?? process.env.BB_PORT, DEFAULT_PORT);
  const commandTimeoutMs = positiveNumber(
    options.commandTimeoutMs ?? process.env.BB_TIMEOUT,
    DEFAULT_COMMAND_TIMEOUT_MS,
  );
  const waitForExtensionMs = positiveNumber(
    options.waitForExtensionMs ?? process.env.BB_WAIT_EXT,
    DEFAULT_WAIT_EXTENSION_MS,
  );
  const log = typeof options.log === 'function' ? options.log : (message) => console.error(message);
  const startedAt = Date.now();

  /** @type {import('ws').WebSocket | null} */
  let extSocket = null;
  let extensionVersion = null;
  let everConnected = false;
  let closed = false;
  const pending = new Map();

  const server = createServer((req, res) => {
    // The bridge only speaks WebSocket; plain HTTP requests are not an API.
    const body = JSON.stringify({ ok: false, error: 'not_found' });
    res.writeHead(404, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(body);
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    if (closed) {
      socket.destroy();
      return;
    }
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    if (url.pathname !== '/ext') {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin || '';
    if (origin && !origin.startsWith('chrome-extension://')) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    // The MV3 worker may start more than one socket during startup. Keep the
    // newest one for commands but do not close the older ones, otherwise the
    // extension's reconnect handler can enter a connect/close loop.
    extSocket = ws;
    everConnected = true;
    ws.lastSeen = Date.now();
    log('[bridge] extension connected');

    ws.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      ws.lastSeen = Date.now();
      if (message.type === 'hello') {
        extensionVersion = message.version || null;
        log(`[bridge] extension hello v${extensionVersion}`);
        return;
      }
      if (message.type === 'pong') return;
      if (message.type === 'log') {
        log(`[ext] ${message.message}`);
        return;
      }
      if (!message.id) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.ok) {
        entry.resolve(message.data);
      } else {
        const error = new Error(message.error || 'command_failed');
        error.code = message.errorCode || 'COMMAND_FAILED';
        error.hint = message.errorHint;
        entry.reject(error);
      }
    });

    ws.on('close', () => {
      if (extSocket !== ws) return;
      extSocket = null;
      log('[bridge] extension disconnected');
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(disconnectedError('extension_disconnected'));
      }
    });

    ws.on('error', () => {});
  });

  // MV3 service workers are terminated when idle, and WebSocket messages do
  // not reset that timer (Chrome 116+). A message every 20s keeps the worker
  // warm while a session is in use; a browser that died without closing its
  // socket is reaped here.
  const keepalive = setInterval(() => {
    if (!extSocket || extSocket.readyState !== WebSocket.OPEN) return;
    if (Date.now() - (extSocket.lastSeen || 0) > MAX_WAIT_HEARTBEAT_MS) {
      log('[bridge] extension heartbeat lost, dropping stale socket');
      try {
        extSocket.terminate();
      } catch {}
      extSocket = null;
      return;
    }
    try {
      extSocket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    } catch {}
  }, 20000);
  keepalive.unref?.();

  function waitForExtension(timeoutMs = waitForExtensionMs) {
    if (extSocket && extSocket.readyState === WebSocket.OPEN) return Promise.resolve();
    // A fresh process with no extension yet should fail fast. Once we know the
    // extension exists, wait for its MV3 worker to wake up and reconnect.
    let budget = timeoutMs;
    if (!everConnected && budget > 1500) budget = 1500;
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (extSocket && extSocket.readyState === WebSocket.OPEN) {
          clearInterval(timer);
          resolve();
          return;
        }
        if (closed) {
          clearInterval(timer);
          const error = disconnectedError('bridge_closed');
          error.hint = 'PageRig MCP server 正在关闭。';
          reject(error);
          return;
        }
        if (Date.now() - started > budget) {
          clearInterval(timer);
          const error = disconnectedError();
          error.hint = everConnected
            ? '扩展 Service Worker 正在重连。'
            : 'Chrome 未加载 PageRig 扩展。';
          reject(error);
        }
      }, 300);
    });
  }

  function dispatch(action, params, timeoutMs = commandTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (!extSocket || extSocket.readyState !== WebSocket.OPEN) {
        reject(disconnectedError());
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error(`command_timeout after ${timeoutMs}ms`);
        error.code = 'TIMEOUT';
        reject(error);
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        extSocket.send(JSON.stringify({ action, ...params, id }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async function call(action, params = {}, timeoutMs = commandTimeoutMs) {
    if (closed) {
      const error = disconnectedError('bridge_closed');
      error.hint = 'PageRig MCP server 正在关闭。';
      throw error;
    }
    await waitForExtension();
    return dispatch(action, params, timeoutMs);
  }

  function status() {
    return {
      connected: Boolean(extSocket && extSocket.readyState === WebSocket.OPEN),
      everConnected,
      extensionVersion,
      host,
      port,
      uptimeMs: Date.now() - startedAt,
      pending: pending.size,
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(keepalive);
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(disconnectedError('bridge_closed'));
    }
    await Promise.all([...wss.clients].map(closeWebSocket));
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  }

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      try {
        wss.close();
      } catch {}
      try {
        server.close();
      } catch {}
      if (error.code === 'EADDRINUSE') {
        reject(portInUseError(port, error));
      } else {
        const wrapped = new Error(`bridge_start_failed: ${error.message || error}`);
        wrapped.code = 'BRIDGE_START_FAILED';
        wrapped.cause = error;
        reject(wrapped);
      }
    };
    const onListening = () => {
      server.off('error', onError);
      server.on('error', (error) => log(`[bridge] server error: ${error.message || error}`));
      log(`[bridge] listening on ws://${host}:${port}/ext`);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  return { call, status, close, host, port };
}
