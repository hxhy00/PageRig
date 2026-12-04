// Thin HTTP client for the daemon, shared by the CLI and the MCP server.
//
// The extension cannot listen on a port, so a daemon process is required. It
// is started on demand here: the first command of a session brings the daemon
// up, and it exits again after BB_IDLE_EXIT_MS (default 15 minutes) without an
// extension connection.
import { base } from './endpoint.mjs';
import { ensureDaemon } from './daemonctl.mjs';

const AUTOSTART = process.env.BB_NO_AUTOSTART !== '1';
const ENSURE_TTL_MS = 5000;

let ensuredAt = 0;

async function ensureOnce(force = false) {
  if (!AUTOSTART) return;
  const now = Date.now();
  if (!force && now - ensuredAt < ENSURE_TTL_MS) return;
  await ensureDaemon();
  ensuredAt = now;
}

function isConnectionError(error) {
  return error?.name === 'TypeError' || /fetch failed|ECONNREFUSED|ECONNRESET/i.test(String(error?.message || ''));
}

async function post(action, params, timeoutMs) {
  const headers = { 'content-type': 'application/json', 'x-bridge': '1' };
  if (process.env.BB_TOKEN) headers['x-bridge-token'] = process.env.BB_TOKEN;
  const res = await fetch(`${base()}/command`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action, ...params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({ ok: false, error: 'invalid_json_response' }));
  if (!body.ok) {
    const error = new Error(body.error || `command_failed (${res.status})`);
    error.code = body.errorCode;
    error.hint = body.hint;
    throw error;
  }
  return body.data;
}

export async function health() {
  await ensureOnce();
  const res = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(3000) });
  return res.json();
}

export async function call(action, params = {}, timeoutMs = 120000) {
  await ensureOnce();
  try {
    return await post(action, params, timeoutMs);
  } catch (error) {
    // The daemon may have exited between the probe and this request, or the
    // idle reaper may have just reaped it. Restart once, then report.
    if (!AUTOSTART || !isConnectionError(error)) throw error;
    ensuredAt = 0;
    await ensureOnce(true);
    return post(action, params, timeoutMs);
  }
}
