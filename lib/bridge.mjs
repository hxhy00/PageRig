/**
 * PageRig bridge.
 *
 * The Chrome extension can only make outbound connections, so it connects to a
 * loopback WebSocket served here. MCP clients such as OpenCode may start one
 * MCP process per directory; the first process becomes the leader and owns the
 * port, while later processes connect to the leader's local /proxy endpoint and
 * forward commands. This keeps a single extension connection and one command
 * queue while still allowing every directory to expose tools.
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 17321;
const DEFAULT_COMMAND_TIMEOUT_MS = 120000;
const DEFAULT_WAIT_EXTENSION_MS = 35000;
const MAX_WAIT_HEARTBEAT_MS = 60000;
const PROXY_HANDSHAKE_MS = 2000;
const PROXY_STATUS_TIMEOUT_MS = 5000;
const TAKEOVER_ATTEMPTS = 60;
const TAKEOVER_INTERVAL_MS = 1000;

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  error.hint = `端口 ${port} 被占用，但无法连接到已有的 PageRig bridge。关闭占用进程后重试。`;
  error.cause = cause;
  return error;
}

function proxyError(port, cause) {
  const error = new Error(`proxy_unavailable: ${port}`);
  error.code = 'PROXY_UNAVAILABLE';
  error.hint = `无法连接到已有的 PageRig bridge（${port}）。`;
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

function parseMessage(raw) {
  try {
    return JSON.parse(raw.toString());
  } catch {
    return null;
  }
}

/** The leader owns the port, the extension socket, and the command queue. */
async function startLeader(config) {
  const { host, port, commandTimeoutMs, waitForExtensionMs, log, startedAt } = config;

  /** @type {import('ws').WebSocket | null} */
  let extSocket = null;
  let extensionVersion = null;
  let everConnected = false;
  let closed = false;
  const pending = new Map();

  const server = createServer((req, res) => {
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
    if (url.pathname === '/ext') {
      const origin = req.headers.origin || '';
      if (origin && !origin.startsWith('chrome-extension://')) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.isProxy = false;
        wss.emit('connection', ws, req);
      });
      return;
    }
    if (url.pathname === '/proxy') {
      // Browsers always send Origin on WebSocket handshakes. Requiring its
      // absence keeps a page from driving the browser through /proxy.
      if (req.headers.origin) {
        socket.destroy();
        return;
      }
      const remote = req.socket.remoteAddress || '';
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.isProxy = true;
        wss.emit('connection', ws, req);
      });
      return;
    }
    socket.destroy();
  });

  function sendProxy(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }

  function handleProxy(ws) {
    sendProxy(ws, { type: 'hello', bridge: 'pagerig', version: 1 });
    ws.on('message', async (raw) => {
      const message = parseMessage(raw);
      if (!message?.id) return;
      if (message.type === 'status') {
        sendProxy(ws, { id: message.id, ok: true, data: status() });
        return;
      }
      if (message.type !== 'call') return;
      try {
        const data = await call(message.action, message.params || {}, message.timeoutMs);
        sendProxy(ws, { id: message.id, ok: true, data });
      } catch (error) {
        sendProxy(ws, {
          id: message.id,
          ok: false,
          error: String(error?.message || error),
          errorCode: error?.code || 'COMMAND_FAILED',
          errorHint: error?.hint,
        });
      }
    });
    ws.on('error', () => {});
  }

  function handleExtension(ws) {
    extSocket = ws;
    everConnected = true;
    ws.lastSeen = Date.now();
    log('[bridge] extension connected');

    ws.on('message', (raw) => {
      const message = parseMessage(raw);
      if (!message) return;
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
  }

  wss.on('connection', (ws) => {
    if (ws.isProxy) handleProxy(ws);
    else handleExtension(ws);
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
      role: 'leader',
      proxyClients: [...wss.clients].filter((ws) => ws.isProxy).length,
      pending: pending.size,
      uptimeMs: Date.now() - startedAt,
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

  return { role: 'leader', call, status, close };
}

/** A follower forwards calls to the leader over a loopback WebSocket. */
async function startFollower(config, onDisconnect) {
  const { host, port, commandTimeoutMs, waitForExtensionMs, log } = config;
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const socket = new WebSocket(`ws://${connectHost}:${port}/proxy`);
  const pending = new Map();
  let closed = false;
  let helloDone = false;
  let helloResolve;
  let helloReject;
  const hello = new Promise((resolve, reject) => {
    helloResolve = resolve;
    helloReject = reject;
  });
  const helloTimer = setTimeout(() => {
    helloReject(new Error('proxy_handshake_timeout'));
    try {
      socket.terminate();
    } catch {}
  }, PROXY_HANDSHAKE_MS);
  helloTimer.unref?.();

  socket.on('message', (raw) => {
    const message = parseMessage(raw);
    if (!message) return;
    if (!helloDone) {
      if (message.type === 'hello' && message.bridge === 'pagerig') {
        helloDone = true;
        clearTimeout(helloTimer);
        helloResolve();
      }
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

  socket.on('error', (error) => {
    if (!helloDone) {
      clearTimeout(helloTimer);
      helloReject(error);
    }
  });

  socket.on('close', () => {
    clearTimeout(helloTimer);
    if (!helloDone) {
      helloReject(new Error('proxy_handshake_closed'));
      return;
    }
    for (const [id, entry] of pending) {
      pending.delete(id);
      const error = new Error('proxy_disconnected');
      error.code = 'PROXY_DISCONNECTED';
      error.hint = '与 leader bridge 的连接已断开，正在尝试恢复。';
      entry.reject(error);
    }
    if (!closed) onDisconnect?.();
  });

  try {
    await hello;
    log(`[bridge] connected to leader at ws://${connectHost}:${port}/proxy`);
  } catch (error) {
    try {
      socket.terminate();
    } catch {}
    throw proxyError(port, error);
  }

  function request(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (closed) {
        const error = disconnectedError('bridge_closed');
        error.hint = 'PageRig MCP server 正在关闭。';
        reject(error);
        return;
      }
      if (socket.readyState !== WebSocket.OPEN) {
        const error = new Error('proxy_disconnected');
        error.code = 'PROXY_DISCONNECTED';
        reject(error);
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error(`proxy_timeout after ${timeoutMs}ms`);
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
        socket.send(JSON.stringify({ ...payload, id }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async function call(action, params = {}, timeoutMs = commandTimeoutMs) {
    const budget = positiveNumber(timeoutMs, commandTimeoutMs) + waitForExtensionMs + 5000;
    return request({ type: 'call', action, params, timeoutMs }, budget);
  }

  async function status() {
    const data = await request({ type: 'status' }, PROXY_STATUS_TIMEOUT_MS);
    return { ...data, role: 'follower' };
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(helloTimer);
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(disconnectedError('bridge_closed'));
    }
    try {
      socket.close();
    } catch {}
    if (socket.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 500);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { role: 'follower', call, status, close };
}

/**
 * Start a bridge, becoming the leader when the port is free and a follower
 * otherwise. Followers retry and can take over if the leader disappears.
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
  const config = { host, port, commandTimeoutMs, waitForExtensionMs, log, startedAt: Date.now() };

  let active = null;
  let closed = false;
  let recovering = null;

  function fallbackStatus(role, error) {
    return {
      connected: false,
      everConnected: false,
      extensionVersion: null,
      host,
      port,
      role,
      pending: 0,
      uptimeMs: Date.now() - config.startedAt,
      ...(error ? { error: String(error.message || error) } : {}),
    };
  }

  async function recover() {
    if (closed) return;
    if (recovering) return recovering;
    recovering = (async () => {
      for (let attempt = 0; attempt < TAKEOVER_ATTEMPTS && !closed; attempt++) {
        try {
          active = await startLeader(config);
          log('[bridge] failover: became leader');
          return;
        } catch (error) {
          if (error.code !== 'PORT_IN_USE') {
            log(`[bridge] failover leader failed: ${error.message || error}`);
          }
        }
        try {
          active = await startFollower(config, recover);
          log('[bridge] failover: reconnected as follower');
          return;
        } catch {}
        await sleep(TAKEOVER_INTERVAL_MS);
      }
      if (!closed) log('[bridge] failover: no bridge available');
      active = null;
    })().finally(() => {
      recovering = null;
    });
    return recovering;
  }

  try {
    active = await startLeader(config);
  } catch (error) {
    if (error.code !== 'PORT_IN_USE') throw error;
    try {
      active = await startFollower(config, recover);
    } catch (followerError) {
      throw portInUseError(port, followerError);
    }
  }

  return {
    get role() {
      return active?.role || 'recovering';
    },

    async call(action, params = {}, timeoutMs) {
      if (closed) {
        const error = disconnectedError('bridge_closed');
        error.hint = 'PageRig MCP server 正在关闭。';
        throw error;
      }
      if (recovering) await recovering;
      if (!active) {
        const error = new Error('bridge_unavailable');
        error.code = 'BRIDGE_UNAVAILABLE';
        error.hint = 'PageRig bridge 不可用，请重启 MCP server。';
        throw error;
      }
      return active.call(action, params, timeoutMs);
    },

    async status() {
      if (closed) return fallbackStatus('closed');
      if (recovering) await recovering.catch(() => {});
      if (!active) return fallbackStatus('recovering');
      try {
        return await active.status();
      } catch (error) {
        return fallbackStatus(active.role, error);
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      await active?.close();
    },
  };
}
