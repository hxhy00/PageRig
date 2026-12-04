#!/usr/bin/env node
/**
 * PageRig daemon.
 *
 *   CLI / agent  --HTTP POST /command-->  daemon  --WS /ext-->  extension
 *   CLI / agent  <----- HTTP response ---  daemon  <---- WS ----  extension
 *
 * Binds 127.0.0.1 only. Commands require the `x-bridge: 1` header so a random
 * web page cannot drive the browser through a simple cross-site POST.
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import { pidFile } from '../lib/daemonctl.mjs';

const HOST = process.env.BB_HOST || '127.0.0.1';
const PORT = Number(process.env.BB_PORT || 17321);
const COMMAND_TIMEOUT_MS = Number(process.env.BB_TIMEOUT || 120000);
// MV3 service workers are terminated after ~30s idle, and WebSocket messages
// do not reset that timer (Chrome 116+). The extension reconnects on its alarm
// within ~30s, so a command that arrives while it is asleep waits instead of
// failing outright.
const WAIT_FOR_EXTENSION_MS = Number(process.env.BB_WAIT_EXT || 35000);
const MAX_BODY_BYTES = 1024 * 1024;
const VERSION = '0.1.0';
// Autostarted daemons exit once nothing needs them: no extension connection,
// no in-flight command. 0 disables the timer (useful for debugging).
const IDLE_EXIT_MS = Number(process.env.BB_IDLE_EXIT_MS ?? 900000);
const PID_FILE = pidFile(PORT);


/** @type {import('ws').WebSocket | null} */
let extSocket = null;
let extVersion = null;
let everConnected = false;
const startedAt = Date.now();
const pending = new Map();
let lastActivity = Date.now();

function touch() {
  lastActivity = Date.now();
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function dispatch(command) {
  return new Promise((resolve, reject) => {
    if (!extSocket || extSocket.readyState !== 1) {
      const err = new Error('extension_not_connected');
      err.code = 'EXTENSION_DISCONNECTED';
      reject(err);
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      const err = new Error(`command_timeout after ${COMMAND_TIMEOUT_MS}ms`);
      err.code = 'TIMEOUT';
      reject(err);
    }, COMMAND_TIMEOUT_MS);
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
    extSocket.send(JSON.stringify({ ...command, id }));
  });
}

function waitForExtension(timeoutMs) {
  if (extSocket && extSocket.readyState === 1) return Promise.resolve();
  // A fresh daemon with no extension yet should fail fast. Once we know the
  // extension exists, wait for its MV3 worker to wake up and reconnect.
  if (!everConnected && timeoutMs > 1500) timeoutMs = 1500;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (extSocket && extSocket.readyState === 1) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        const err = new Error('extension_not_connected');
        err.code = 'EXTENSION_DISCONNECTED';
        err.hint = everConnected
          ? '扩展 Service Worker 正在重连。'
          : 'Chrome 未加载 PageRig 扩展。';
        reject(err);
      }
    }, 300);
  });
}

async function handleCommand(req, res) {
  touch();
  if (req.headers['x-bridge'] !== '1') {
    json(res, 403, { ok: false, error: 'missing_x_bridge_header' });
    return;
  }
  const expectedToken = process.env.BB_TOKEN;
  if (expectedToken && req.headers['x-bridge-token'] !== expectedToken) {
    json(res, 401, { ok: false, error: 'bad_token' });
    return;
  }
  let command;
  try {
    command = JSON.parse(await readBody(req));
  } catch (error) {
    json(res, 400, { ok: false, error: String(error.message || error) });
    return;
  }
  if (!command || typeof command.action !== 'string') {
    json(res, 400, { ok: false, error: 'action_required' });
    return;
  }
  try {
    await waitForExtension(WAIT_FOR_EXTENSION_MS);
    const result = await dispatch(command);
    json(res, 200, result);
  } catch (error) {
    const status = error.code === 'EXTENSION_DISCONNECTED' ? 503 : 500;
    json(res, status, {
      ok: false,
      error: String(error.message || error),
      errorCode: error.code || 'COMMAND_FAILED',
      hint:
        error.code === 'EXTENSION_DISCONNECTED'
          ? 'Chrome 未加载 PageRig 扩展，或扩展 Service Worker 正在重连。'
          : undefined,
    });
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    if (req.headers['x-bridge'] !== '1') {
      json(res, 403, { ok: false, error: 'missing_x_bridge_header' });
      return;
    }
    json(res, 200, { ok: true, stopping: true });
    setTimeout(() => shutdown(), 50);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    json(res, 200, {
      ok: true,
      daemon: VERSION,
      extension: Boolean(extSocket && extSocket.readyState === 1),
      extensionVersion: extVersion,
      everConnected,
      uptimeMs: Date.now() - startedAt,
      pending: pending.size,
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/command') {
    await handleCommand(req, res);
    return;
  }
  json(res, 404, { ok: false, error: 'not_found' });
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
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
  touch();
  extSocket = ws;
  everConnected = true;
  ws.lastSeen = Date.now();
  console.log('[daemon] extension connected');
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    ws.lastSeen = Date.now();
    if (msg.type === 'hello') {
      extVersion = msg.version || null;
      console.log(`[daemon] extension hello v${extVersion}`);
      return;
    }
    if (msg.type === 'pong') return;
    if (msg.type === 'log') {
      console.log(`[ext] ${msg.message}`);
      return;
    }
    if (!msg.id) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg);
    else {
      const err = new Error(msg.error || 'command_failed');
      err.code = msg.errorCode || 'COMMAND_FAILED';
      err.hint = msg.errorHint;
      entry.reject(err);
    }
  });
  ws.on('close', () => {
    if (extSocket === ws) extSocket = null;
    console.log('[daemon] extension disconnected');
    for (const [id, entry] of pending) {
      pending.delete(id);
      const err = new Error('extension_disconnected');
      err.code = 'EXTENSION_DISCONNECTED';
      entry.reject(err);
    }
  });
  ws.on('error', () => {});
});

// Keep-alive: MV3 service workers are terminated when idle; a message every
// 20s keeps the extension's event loop warm while a session is in use. A
// browser that died without closing its socket (sleep, crash) is reaped here.
const keepalive = setInterval(() => {
  if (!extSocket || extSocket.readyState !== 1) return;
  if (Date.now() - (extSocket.lastSeen || 0) > 60000) {
    console.log('[daemon] extension heartbeat lost, dropping stale socket');
    try {
      extSocket.terminate();
    } catch {}
    extSocket = null;
    return;
  }
  extSocket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
}, 20000);

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    // Another daemon already serves this port; exit quietly so an autostart
    // race does not print a stack trace or kill the working instance.
    console.error(`[daemon] port ${PORT} already in use, exiting`);
    process.exit(0);
  }
  console.error('[daemon] server error', error);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[daemon] listening on http://${HOST}:${PORT}`);
  try {
    writeFileSync(PID_FILE, String(process.pid));
  } catch {}
});

// Idle reaper: an autostarted daemon should not outlive its usefulness.
const idleTimer = setInterval(() => {
  if (IDLE_EXIT_MS <= 0) return;
  if (extSocket && extSocket.readyState === 1) {
    lastActivity = Date.now();
    return;
  }
  if (pending.size > 0) {
    lastActivity = Date.now();
    return;
  }
  if (Date.now() - lastActivity > IDLE_EXIT_MS) {
    console.log(`[daemon] idle for ${Math.round(IDLE_EXIT_MS / 1000)}s, exiting`);
    shutdown();
  }
}, 30000);
idleTimer.unref?.();

function shutdown() {
  clearInterval(keepalive);
  try {
    unlinkSync(PID_FILE);
  } catch {}
  for (const [, entry] of pending) {
    const err = new Error('daemon_shutdown');
    err.code = 'EXTENSION_DISCONNECTED';
    entry.reject(err);
  }
  pending.clear();
  try {
    extSocket?.close();
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
