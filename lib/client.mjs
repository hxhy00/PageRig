// Resolve per call so tests can point the client at a different daemon port
// without racing ESM import order.
function base() {
  return process.env.BB_URL || `http://127.0.0.1:${process.env.BB_PORT || 17321}`;
}

export async function health() {
  const res = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(3000) });
  return res.json();
}

export async function call(action, params = {}, timeoutMs = 120000) {
  const res = await fetch(`${base()}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge': '1' },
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
