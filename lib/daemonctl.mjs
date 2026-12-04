// Daemon lifecycle helpers: probe, autostart, stop.
//
// The extension itself cannot listen on a port (MV3 limitation), so a small
// local process is unavoidable. This module makes that process invisible:
// any client that needs the daemon starts it on demand and the daemon exits
// again once it has been idle for BB_IDLE_EXIT_MS.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { base, daemonPort } from './endpoint.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DAEMON_ENTRY = path.join(ROOT, 'daemon/server.mjs');

export function pidFile(port = daemonPort()) {
  const dir = process.env.XDG_RUNTIME_DIR || tmpdir();
  return path.join(dir, `pagerig-daemon-${port}.pid`);
}

export function readPid(port = daemonPort()) {
  const file = pidFile(port);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function probe(timeoutMs = 800) {
  try {
    const res = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Return a healthy daemon, starting one in the background when needed.
 * Safe to call repeatedly: an already running daemon short-circuits on probe.
 */
export async function ensureDaemon(options = {}) {
  const running = await probe();
  if (running?.ok) return running;
  const child = spawn(process.execPath, [DAEMON_ENTRY], {
    detached: true,
    stdio: 'ignore',
    cwd: ROOT,
    env: { ...process.env, BB_AUTOSTARTED: '1' },
  });
  child.unref();
  const deadline = Date.now() + (options.waitMs || 10000);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    const health = await probe();
    if (health?.ok) return health;
  }
  const error = new Error('daemon_start_failed');
  error.code = 'DAEMON_START_FAILED';
  error.hint = `无法启动 daemon（${DAEMON_ENTRY}）。检查端口 ${daemonPort()} 是否被占用，或手动运行 node daemon/server.mjs 查看错误。`;
  throw error;
}

/** Stop a running daemon and wait for its port to close. */
export async function stopDaemon(options = {}) {
  const health = await probe();
  const pid = readPid();
  if (!health?.ok && !isAlive(pid)) {
    return { stopped: false, reason: 'not_running' };
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  } else if (health?.ok) {
    // No pid file (started outside our tooling): ask the daemon to shut down.
    try {
      await fetch(`${base()}/shutdown`, {
        method: 'POST',
        headers: { 'x-bridge': '1' },
        signal: AbortSignal.timeout(2000),
      });
    } catch {}
  }
  const deadline = Date.now() + (options.waitMs || 5000);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (!(await probe(300))) return { stopped: true, pid: pid || null };
  }
  return { stopped: false, reason: 'timeout', pid: pid || null };
}
