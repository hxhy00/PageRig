/**
 * PageRig — MV3 service worker.
 *
 * Responsibilities
 *  - hold one WebSocket to ws://127.0.0.1:17321/ext and execute commands
 *  - read page state in the MAIN world (page globals, element refs)
 *  - record network headers via webRequest and bodies via the MAIN-world hook
 *  - record console output forwarded by the page hook
 *  - simulate input through chrome.debugger (attached per command, detached
 *    immediately so the "debugging this browser" infobar does not stay up)
 */

const DEFAULT_DAEMON_URL = 'ws://127.0.0.1:17321/ext';
const MAX_NET_ENTRIES = 200;
const NET_BYTE_BUDGET = 4 * 1024 * 1024;
const MAX_CON_ENTRIES = 300;
const MAX_HOOK_BODY = 262144;
const SKIP_RESOURCE_TYPES = new Set(['image', 'font', 'stylesheet', 'media']);
const REQ_HEADER_ALLOW = new Set([
  'accept',
  'accept-language',
  'content-type',
  'origin',
  'referer',
  'user-agent',
  'x-requested-with',
  'xs',
  'xt',
  'x-s-common',
  'x-mns-platform',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
]);
const RESP_HEADER_ALLOW = new Set(['content-type', 'content-length', 'location', 'cache-control', 'server']);

let ws = null;
let connecting = false;
let connectTimer = null;
let reconnectDelay = 2000;
let daemonUrl = DEFAULT_DAEMON_URL;
let boundTabId = null;

let rev = 0;
const netEntries = [];
const consoleEntries = [];
const pendingRequests = new Map();
let saveTimer = null;
let stateReady = loadState();
const configReady = (async () => {
  try {
    const data = await chrome.storage.local.get('bbDaemonUrl');
    if (typeof data?.bbDaemonUrl === 'string' && /^wss?:\/\//.test(data.bbDaemonUrl)) {
      daemonUrl = data.bbDaemonUrl;
    }
  } catch {}
})();

// Any top-level throw would stop the script before connect(), leaving the
// extension alive but permanently disconnected. Keep setup defensive.
try {
  chrome.alarms.create('bb-keepalive', { periodInMinutes: 0.5 });
} catch {}
chrome.alarms.onAlarm.addListener(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) connect();
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.storage.onChanged.addListener((changes) => {
  if (changes.bbDaemonUrl) {
    const next = changes.bbDaemonUrl.newValue;
    daemonUrl = typeof next === 'string' && /^wss?:\/\//.test(next) ? next : DEFAULT_DAEMON_URL;
    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }
    connect();
  }
});

// ───────────────────────────── state ─────────────────────────────

async function loadState() {
  try {
    const data = await chrome.storage.session.get('bbState');
    const state = data.bbState;
    if (state) {
      rev = Number(state.rev) || 0;
      if (Array.isArray(state.net)) netEntries.push(...state.net);
      if (Array.isArray(state.con)) consoleEntries.push(...state.con);
    }
  } catch {}
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    // storage.session caps at ~10MB; persist a trimmed tail so a burst of
    // large response bodies cannot silently break state recovery.
    const persistedNet = netEntries.slice(-200).map((entry) => ({
      ...entry,
      reqBody: entry.reqBody ? entry.reqBody.slice(0, 2048) : null,
      respBody: entry.respBody ? entry.respBody.slice(0, 4096) : null,
    }));
    stateReady
      .then(() => chrome.storage.session.set({ bbState: { rev, net: persistedNet, con: consoleEntries.slice(-200) } }))
      .catch(() => {});
  }, 200);
}

function nextRev(entry) {
  entry.rev = ++rev;
  return entry;
}

function trimRing(list, max) {
  if (list.length > max) list.splice(0, list.length - max);
}

function entryBytes(entry) {
  return (entry.respBody ? entry.respBody.length : 0) + (entry.reqBody ? entry.reqBody.length : 0) + 256;
}

/** Keep both the entry count and the total body bytes bounded. */
function trimNet() {
  trimRing(netEntries, MAX_NET_ENTRIES);
  let bytes = 0;
  for (const entry of netEntries) bytes += entryBytes(entry);
  while (bytes > NET_BYTE_BUDGET && netEntries.length > 1) {
    bytes -= entryBytes(netEntries.shift());
  }
}

async function cmdHover(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  if (!selector) throw new Error('selector_or_ref_required');
  const point = await evalInTab(
    tab.id,
    (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    [selector],
  );
  if (!point) throw elementNotFound(selector);
  if (isCdpBlocked(tab)) {
    await evalInTab(
      tab.id,
      (sel) => {
        const el = document.querySelector(sel);
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const options = {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };
        el.dispatchEvent(new MouseEvent('mouseover', options));
        el.dispatchEvent(new MouseEvent('mouseenter', options));
        el.dispatchEvent(new MouseEvent('mousemove', options));
      },
      [selector],
    );
    return { tabId: tab.id, method: 'synthetic', reason: 'cdp_blocked_host' };
  }
  try {
    await withDebugger(tab.id, async (target) => {
      await sendCdp(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0, button: 'none' });
      await sleep(20);
      await sendCdp(target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
        button: 'none',
      });
      await sleep(20);
    });
    return { tabId: tab.id, method: 'cdp' };
  } catch (error) {
    await evalInTab(
      tab.id,
      (sel) => {
        const el = document.querySelector(sel);
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const options = {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };
        el.dispatchEvent(new MouseEvent('mouseover', options));
        el.dispatchEvent(new MouseEvent('mouseenter', options));
        el.dispatchEvent(new MouseEvent('mousemove', options));
      },
      [selector],
    );
    return { tabId: tab.id, method: 'synthetic', warning: String(error?.message || error) };
  }
}

async function cmdScroll(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  const align = ['start', 'center', 'end'].includes(params.align) ? params.align : 'center';
  const state = await evalInTab(
    tab.id,
    (sel, dy, dx, mode, target, smooth) => {
      const options = smooth ? { behavior: 'smooth' } : {};
      if (sel) {
        const el = document.querySelector(sel);
        if (!el) return { found: false, scrollY: window.scrollY, scrollHeight: document.body?.scrollHeight || 0 };
        el.scrollIntoView({ block: mode, inline: 'nearest', ...options });
      } else if (target === 'top') {
        window.scrollTo({ top: 0, ...options });
      } else if (target === 'bottom') {
        window.scrollTo({ top: document.documentElement.scrollHeight, ...options });
      } else {
        window.scrollBy({ top: dy || 0, left: dx || 0, ...options });
      }
      return {
        found: true,
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.body ? document.body.scrollHeight : 0,
      };
    },
    [selector, Number(params.dy || 0), Number(params.dx || 0), align, String(params.to || ''), params.smooth === true],
  );
  if (!state.found) throw elementNotFound(selector);
  return { tabId: tab.id, ...state };
}

async function cmdSelect(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  if (!selector) throw new Error('selector_or_ref_required');
  const hasValue = params.value !== undefined && params.value !== null;
  const hasLabel = params.label !== undefined && params.label !== null;
  if (hasValue === hasLabel) throw new Error('select_value_or_label_required');
  const result = await evalInTab(
    tab.id,
    (sel, value, label) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      if (!(el instanceof HTMLSelectElement)) return { found: true, notSelect: true };
      let selected = null;
      if (value !== null) selected = Array.from(el.options).find((option) => option.value === value);
      if (!selected && label !== null) {
        selected = Array.from(el.options).find((option) => (option.textContent || '').trim() === label);
      }
      if (!selected) {
        return {
          found: true,
          notSelect: false,
          optionNotFound: true,
          options: Array.from(el.options).map((option) => ({
            value: option.value,
            label: option.textContent || '',
          })),
        };
      }
      el.value = selected.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        found: true,
        selected: selected.value,
        options: Array.from(el.options).map((option) => ({
          value: option.value,
          label: option.textContent || '',
          selected: option.selected,
        })),
      };
    },
    [selector, params.value == null ? null : String(params.value), params.label == null ? null : String(params.label)],
  );
  if (!result.found) throw elementNotFound(selector);
  if (result.notSelect) {
    const error = new Error(`not_a_select: ${selector}`);
    error.code = 'NOT_A_SELECT';
    throw error;
  }
  if (result.optionNotFound) {
    const error = new Error(`option_not_found: ${params.value ?? params.label}`);
    error.code = 'OPTION_NOT_FOUND';
    error.hint = `请使用 value 或 label 精确匹配。可选 value：${(result.options || [])
      .slice(0, 10)
      .map((option) => option.value)
      .join(', ')}`;
    throw error;
  }
  return { tabId: tab.id, selected: result.selected, options: (result.options || []).slice(0, 50) };
}

async function cmdCheck(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  if (!selector) throw new Error('selector_or_ref_required');
  const result = await evalInTab(
    tab.id,
    (sel, checked) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      if (!(el instanceof HTMLInputElement) || !['checkbox', 'radio'].includes(el.type)) return { found: true, notCheckable: true };
      const before = el.checked;
      if (before !== checked) el.click();
      return { found: true, before, after: el.checked };
    },
    [selector, params.checked !== false],
  );
  if (!result.found) throw elementNotFound(selector);
  if (result.notCheckable) {
    const error = new Error(`not_a_checkbox_or_radio: ${selector}`);
    error.code = 'NOT_CHECKABLE';
    throw error;
  }
  return { tabId: tab.id, before: result.before, after: result.after };
}

async function cmdText(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  const max = Number(params.max || 20000);
  const result = await evalInTab(
    tab.id,
    (sel, limit) => {
      const source = sel ? document.querySelector(sel) : document.body;
      const raw = source ? (source.innerText || source.textContent || '') : '';
      const text = raw.replace(/\n{3,}/g, '\n\n');
      return {
        found: Boolean(source),
        text: text.slice(0, limit),
        length: text.length,
        truncated: text.length > limit,
      };
    },
    [selector, max],
  );
  if (!result.found) throw elementNotFound(selector);
  return { tabId: tab.id, text: result.text, length: result.length, truncated: result.truncated };
}

async function cmdDom(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  const max = Number(params.max || 50000);
  const result = await evalInTab(
    tab.id,
    (sel, limit, mode) => {
      const el = sel ? document.querySelector(sel) : document.documentElement;
      if (!el) return { found: false };
      const html = mode === 'inner' ? el.innerHTML : el.outerHTML;
      return { found: true, html: html.slice(0, limit), length: html.length, truncated: html.length > limit };
    },
    [selector, max, params.mode === 'inner' ? 'inner' : 'outer'],
  );
  if (!result?.found) throw elementNotFound(selector);
  return { tabId: tab.id, html: result.html, length: result.length, truncated: result.truncated };
}

async function cmdHistory(params) {
  const tab = await resolveTab(params);
  const op = String(params.op || '');
  if (!['back', 'forward', 'reload'].includes(op)) {
    throw new Error('op_must_be_back_forward_or_reload');
  }
  try {
    if (op === 'back') await chrome.tabs.goBack(tab.id);
    else if (op === 'forward') await chrome.tabs.goForward(tab.id);
    else await chrome.tabs.reload(tab.id);
  } catch (error) {
    if (op === 'reload') throw error;
    const wrapped = new Error(`history_unavailable: ${error?.message || error}`);
    wrapped.code = 'HISTORY_UNAVAILABLE';
    wrapped.hint = '当前标签页没有可用的 back/forward 历史记录。';
    throw wrapped;
  }
  await waitForTabComplete(tab.id, Number(params.timeoutMs || 60000)).catch(() => {});
  return { tabId: tab.id, op, url: (await chrome.tabs.get(tab.id)).url };
}

function pushNetEntry(entry) {
  nextRev(entry);
  netEntries.push(entry);
  trimNet();
  scheduleSave();
  return entry;
}

function elementNotFound(selector) {
  const error = new Error(`element_not_found: ${selector}`);
  error.code = 'ELEMENT_NOT_FOUND';
  error.hint = '重新执行 snapshot 获取新的 ref，或检查 CSS selector。';
  return error;
}

function pushConsoleEntry(entry) {
  nextRev(entry);
  consoleEntries.push(entry);
  trimRing(consoleEntries, MAX_CON_ENTRIES);
  scheduleSave();
}

// ─────────────────────── network via webRequest ───────────────────────

function pickHeaders(headers, allow) {
  const out = {};
  for (const header of headers || []) {
    const name = header.name.toLowerCase();
    if (!allow.has(name)) continue;
    out[name] = String(header.value || '').slice(0, 300);
  }
  return out;
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (!/^https?:/i.test(details.url)) return;
    if (SKIP_RESOURCE_TYPES.has(details.type)) return;
    let requestBody = null;
    const rawBytes = details.requestBody?.raw?.[0]?.bytes;
    if (rawBytes) {
      if (rawBytes.byteLength > 65536) {
        requestBody = '[request body too large]';
      } else {
        try {
          requestBody = new TextDecoder().decode(rawBytes).slice(0, 4096);
        } catch {
          requestBody = '[binary]';
        }
      }
    } else if (details.requestBody?.formData) {
      try {
        requestBody = JSON.stringify(details.requestBody.formData).slice(0, 4096);
      } catch {
        requestBody = '[formData]';
      }
    }
    const entry = pushNetEntry({
      ts: Date.now(),
      tabId: details.tabId,
      requestId: details.requestId,
      method: details.method,
      url: details.url,
      type: details.type,
      status: 0,
      reqHeaders: {},
      reqBody: requestBody,
      respBody: null,
      respHeaders: {},
      location: null,
      error: null,
      done: false,
      source: 'webRequest',
    });
    pendingRequests.set(details.requestId, entry);
    if (pendingRequests.size > 300) {
      const first = pendingRequests.keys().next().value;
      pendingRequests.delete(first);
    }
  },
  { urls: ['<all_urls>'] },
  ['requestBody'],
);

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    const entry = pendingRequests.get(details.requestId);
    if (!entry) return;
    entry.reqHeaders = pickHeaders(details.requestHeaders, REQ_HEADER_ALLOW);
    entry.hasCookie = (details.requestHeaders || []).some((h) => h.name.toLowerCase() === 'cookie');
    nextRev(entry);
    scheduleSave();
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const entry = pendingRequests.get(details.requestId);
    if (!entry) return;
    entry.status = details.statusCode;
    entry.respHeaders = pickHeaders(details.responseHeaders, RESP_HEADER_ALLOW);
    const location = (details.responseHeaders || []).find((h) => h.name.toLowerCase() === 'location');
    if (location) entry.location = String(location.value || '').slice(0, 500);
    nextRev(entry);
    scheduleSave();
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders'],
);

function finalizeRequest(details, error) {
  const entry = pendingRequests.get(details.requestId);
  pendingRequests.delete(details.requestId);
  if (!entry) return;
  entry.done = true;
  if (error) entry.error = details.error || 'network_error';
  nextRev(entry);
  scheduleSave();
}

chrome.webRequest.onCompleted.addListener((details) => finalizeRequest(details, false), { urls: ['<all_urls>'] });
chrome.webRequest.onErrorOccurred.addListener((details) => finalizeRequest(details, true), { urls: ['<all_urls>'] });

// ─────────────────────── events forwarded from page ───────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'BB_WAKE') {
    // Content scripts fire this on every page load: a cheap, reliable wake-up
    // for a service worker that was terminated while the daemon was idle.
    if (!ws || ws.readyState !== WebSocket.OPEN) connect();
    sendResponse({ ok: true });
    return true;
  }
  if (msg?.type === 'BB_GET_STATUS') {
    (async () => {
      const response = {
        ok: true,
        connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        boundTabId,
        boundUrl: null,
        boundTitle: null,
        daemonUrl,
        net: netEntries.length,
        console: consoleEntries.length,
      };
      if (boundTabId != null) {
        try {
          const tab = await chrome.tabs.get(boundTabId);
          response.boundUrl = tab?.url || null;
          response.boundTitle = tab?.title || null;
        } catch {}
      }
      sendResponse(response);
    })();
    return true;
  }
  if (msg?.type === 'BB_SET_DAEMON') {
    // Accept http(s) and a bare host:port, and always end up at the /ext path.
    let url = String(msg.url || '').trim().replace(/^http(s?):\/\//i, 'ws$1://');
    url = url.replace(/\/+$/, '');
    if (url && !/\/ext$/.test(url)) url += '/ext';
    if (!/^wss?:\/\/[^/]+/i.test(url)) {
      sendResponse({ ok: false, error: 'daemon_url_must_be_ws_or_wss' });
      return true;
    }
    chrome.storage.local
      .set({ bbDaemonUrl: url })
      .then(() => {
        // Reconnect even when the stored value was unchanged: the storage
        // change event does not fire in that case.
        daemonUrl = url;
        if (ws) {
          try {
            ws.close();
          } catch {}
          ws = null;
        }
        connect();
        sendResponse({ ok: true, url });
      })
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (msg?.type === 'BB_BIND_ACTIVE') {
    if (msg.clear) {
      boundTabId = null;
      sendResponse({ ok: true, tabId: null });
      return false;
    }
    chrome.tabs
      .query({ active: true, lastFocusedWindow: true })
      .then(([tab]) => {
        if (!tab) throw new Error('no_active_tab');
        boundTabId = tab.id;
        sendResponse({ ok: true, tabId: tab.id, url: tab.url, title: tab.title });
      })
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (msg?.type !== 'BB_EVENT') return false;
  const tabId = sender.tab?.id ?? -1;
  const event = msg.event || {};
  if (event.kind === 'net') {
    if (typeof event.respBody === 'string' && event.respBody.length > MAX_HOOK_BODY) {
      event.respBody = `${event.respBody.slice(0, MAX_HOOK_BODY)}…[cut]`;
    }
    ingestHookNet(tabId, event);
  } else if (event.kind === 'console') {
    pushConsoleEntry({
      ts: event.ts || Date.now(),
      tabId,
      level: event.level || 'log',
      text: String(event.text || '').slice(0, 4000),
      url: event.url || '',
    });
  }
  return false;
});

function ingestHookNet(tabId, event) {
  const url = String(event.url || '');
  const method = String(event.method || '?').toUpperCase();
  const now = event.ts || Date.now();
  // Body read happens after the response arrives, so match the in-flight
  // webRequest entry by url (+ method when known) inside a 3s window.
  for (let i = netEntries.length - 1; i >= 0; i--) {
    const entry = netEntries[i];
    if (now - entry.ts > 3000) break;
    if (entry.respBody) continue;
    if (entry.url !== url) continue;
    if (method !== '?' && entry.method !== method) continue;
    entry.respBody = event.respBody ?? null;
    entry.status = entry.status || event.status || 0;
    if (!entry.reqHeaders || Object.keys(entry.reqHeaders).length === 0) {
      entry.reqHeaders = event.reqHeaders || {};
    }
    entry.source = 'merged';
    entry.done = true;
    nextRev(entry);
    trimNet();
    scheduleSave();
    return;
  }
  pushNetEntry({
    ts: now,
    tabId,
    requestId: null,
    method,
    url,
    type: 'xmlhttprequest',
    status: event.status || 0,
    reqHeaders: event.reqHeaders || {},
    reqBody: null,
    respBody: event.respBody ?? null,
    respHeaders: {},
    location: null,
    error: null,
    done: true,
    source: 'hook',
  });
}

// ───────────────────────────── websocket ─────────────────────────────

async function connect() {
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  connecting = true;
  try {
    await configReady;
    let socket;
    try {
      socket = new WebSocket(daemonUrl);
    } catch {
      scheduleReconnect();
      return;
    }
    ws = socket;
    socket.onopen = () => {
      reconnectDelay = 2000;
      socket.send(JSON.stringify({ type: 'hello', version: chrome.runtime.getManifest().version }));
    };
    socket.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        try {
          socket.send(JSON.stringify({ type: 'pong' }));
        } catch {}
        return;
      }
      if (!msg.id) return;
      try {
        await stateReady;
        const data = await handleCommand(msg);
        socket.send(JSON.stringify({ id: msg.id, ok: true, data: data ?? null }));
      } catch (error) {
        socket.send(
          JSON.stringify({
            id: msg.id,
            ok: false,
            error: String(error?.message || error),
            errorCode: error?.code || 'COMMAND_FAILED',
            errorHint: error?.hint,
          }),
        );
      }
    };
    socket.onclose = () => {
      if (ws === socket) ws = null;
      scheduleReconnect();
    };
    socket.onerror = () => {};
  } finally {
    connecting = false;
  }
}

function scheduleReconnect() {
  if (connectTimer) return;
  connectTimer = setTimeout(() => {
    connectTimer = null;
    connect();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay + 1000, 5000);
}

// ───────────────────────────── command router ─────────────────────────────

async function handleCommand(cmd) {
  switch (cmd.action) {
    case 'snapshot':
      return cmdSnapshot(cmd);
    case 'eval':
      return cmdEval(cmd);
    case 'network':
      return cmdNetwork(cmd);
    case 'console':
      return cmdConsoleLog(cmd);
    case 'click':
      return cmdClick(cmd);
    case 'hover':
      return cmdHover(cmd);
    case 'scroll':
      return cmdScroll(cmd);
    case 'select':
      return cmdSelect(cmd);
    case 'check':
      return cmdCheck(cmd);
    case 'type':
      return cmdType(cmd);
    case 'text':
      return cmdText(cmd);
    case 'dom':
      return cmdDom(cmd);
    case 'history':
      return cmdHistory(cmd);
    case 'key':
      return cmdKey(cmd);
    case 'upload':
      return cmdUpload(cmd);
    case 'screenshot':
      return cmdScreenshot(cmd);
    case 'navigate':
      return cmdNavigate(cmd);
    case 'wait':
      return cmdWait(cmd);
    case 'tabs':
      return cmdTabs(cmd);
    case 'bind':
      return cmdBind(cmd);
    case 'cookies':
      return cmdCookies(cmd);
    case 'status':
      return cmdStatus();
    case 'reload':
      // Dev convenience: reload the extension without visiting chrome://extensions.
      setTimeout(() => chrome.runtime.reload(), 200);
      return { reloading: true };
    default:
      throw new Error(`unknown_action: ${cmd.action}`);
  }
}

// ───────────────────────────── helpers ─────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveTab(params = {}) {
  const wanted = params.tabId ?? boundTabId;
  if (wanted != null) {
    try {
      return await chrome.tabs.get(wanted);
    } catch {
      if (boundTabId === wanted) boundTabId = null;
    }
  }
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (focused) return focused;
  const [any] = await chrome.tabs.query({}).catch(() => []);
  if (any) return any;
  throw new Error('no_tab_available');
}

function selectorOf(params) {
  if (params.selector) return params.selector;
  if (params.ref) return `[data-bb-ref="${String(params.ref).replace(/"/g, '')}"]`;
  return null;
}

async function evalInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func,
    args,
  });
  return results?.[0]?.result;
}

async function evalInIsolated(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return results?.[0]?.result;
}

function sendCdp(target, method, params, timeoutMs = 30000) {
  const command = chrome.debugger.sendCommand(target, method, params);
  command.catch(() => {});
  let timer;
  return Promise.race([
    command,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`cdp_timeout: ${method}`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

let debuggerChain = Promise.resolve();

function withDebugger(tabId, fn) {
  const run = async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !/^(https?|file):/i.test(tab.url || '')) {
      throw new Error('cdp_unavailable_for_url');
    }
    const target = { tabId };
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await chrome.debugger.detach(target).catch(() => {});
        await chrome.debugger.attach(target, '1.3');
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        await sleep(400);
      }
    }
    if (lastError) throw lastError;
    try {
      return await fn(target);
    } finally {
      await chrome.debugger.detach(target).catch(() => {});
    }
  };
  // Serialize CDP attach/detach. Concurrent commands on one worker can detach
  // each other's debugger session and destabilize the browser.
  const result = debuggerChain.then(run, run);
  debuggerChain = result.catch(() => {});
  return result;
}

// Hosts that actively detect a chrome.debugger (CDP) attach and break/crash on
// it. On these we NEVER attach the debugger; input/screenshot fall back to
// synthetic DOM dispatch (which needs no CDP) or fail with a clear code.
const CDP_BLOCKED_HOST = /(^|\.)(zhipin\.com|weizhipin\.com|kanzhun\.com|bosszhipin\.com|bosszhipin\.cn)$/i;
function isCdpBlocked(tab) {
  try {
    return CDP_BLOCKED_HOST.test(new URL(tab.url).hostname);
  } catch {
    return false;
  }
}

function waitForTabComplete(tabId, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      if (error) reject(error);
      else resolve(null);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(null);
    };
    chrome.tabs.onUpdated.addListener(listener);
    const deadline = Date.now() + timeoutMs;
    const poll = async () => {
      if (settled) return;
      if (Date.now() > deadline) {
        finish(new Error('navigation_timeout'));
        return;
      }
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && tab.status === 'complete') {
        finish(null);
        return;
      }
      setTimeout(poll, 200);
    };
    setTimeout(poll, 250);
  });
}

// ───────────────────────────── page actions ─────────────────────────────

function pageSnapshot(opts) {
  const max = (opts && opts.maxElements) || 250;
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.05;
  };
  const selector =
    'a,button,input,textarea,select,summary,[role="button"],[role="link"],[role="tab"],[contenteditable="true"],[onclick]';
  // Drop refs from the previous snapshot so a stale rN cannot resolve to a
  // different element after the page changed.
  document.querySelectorAll('[data-bb-ref]').forEach((el) => el.removeAttribute('data-bb-ref'));
  const nodes = Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, max);
  const elements = nodes.map((el, index) => {
    const ref = `r${index + 1}`;
    el.setAttribute('data-bb-ref', ref);
    const rect = el.getBoundingClientRect();
    return {
      ref,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || null,
      role: el.getAttribute('role') || null,
      name: (
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('name') ||
        el.getAttribute('title') ||
        ''
      ).slice(0, 80),
      text: ((el.innerText || el.value || '') + '').trim().slice(0, 120),
      value: 'value' in el ? String(el.value).slice(0, 120) : null,
      disabled: Boolean(el.disabled),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      },
    };
  });
  return {
    url: location.href,
    title: document.title,
    frames: Array.from(document.querySelectorAll('iframe')).slice(0, 50).map((frame, index) => ({
      index,
      src: frame.getAttribute('src') || null,
      name: frame.getAttribute('name') || null,
    })),
    scroll: { y: Math.round(window.scrollY), height: document.body ? document.body.scrollHeight : 0 },
    text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 4000),
    elements,
  };
}

async function cmdSnapshot(params) {
  const tab = await resolveTab(params);
  const data = await evalInTab(tab.id, pageSnapshot, [{ maxElements: params.maxElements || 250 }]);
  return { tabId: tab.id, ...(data || {}) };
}

async function evalInMainWorld(tabId, code) {
  return chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (source) => {
      try {
        // eslint-disable-next-line no-new-func
        const runner = new Function(`return (async () => (${source}))()`);
        const value = await runner();
        try {
          return { ok: true, value: JSON.parse(JSON.stringify(value ?? null)) };
        } catch {
          return { ok: true, value: String(value) };
        }
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    },
    args: [code],
  });
}

async function cmdEval(params) {
  const tab = await resolveTab(params);
  if (typeof params.code !== 'string') throw new Error('code_required');
  const result = (await evalInMainWorld(tab.id, params.code))?.[0]?.result;
  if (result?.ok) return { tabId: tab.id, value: result.value };
  // Some pages ship a CSP that blocks `new Function` in the MAIN world.
  // Retry in the isolated world: no page globals, but no CSP either.
  const fallback = (await evalInIsolated(tab.id, async (source) => {
    try {
      // eslint-disable-next-line no-new-func
      const runner = new Function(`return (async () => (${source}))()`);
      const value = await runner();
      try {
        return { ok: true, value: JSON.parse(JSON.stringify(value ?? null)) };
      } catch {
        return { ok: true, value: String(value) };
      }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }, [params.code]))?.[0]?.result;
  if (fallback?.ok) {
    return { tabId: tab.id, value: fallback.value, note: 'executed_in_isolated_world_csp_blocked_main' };
  }
  const error = new Error(result?.error || fallback?.error || 'eval_failed');
  error.code = 'EVAL_FAILED';
  throw error;
}

function cmdNetwork(params) {
  if (params.clear) {
    const cleared = netEntries.length;
    netEntries.length = 0;
    pendingRequests.clear();
    scheduleSave();
    return { cleared, cursor: rev };
  }
  const cursor = Number(params.cursor || 0);
  const filter = params.filter ? String(params.filter) : null;
  const tabId = params.tabId ?? null;
  const limit = Number(params.limit || 200);
  // Bodies can be hundreds of KB (search APIs ship template config per item);
  // default to a preview so agent context does not explode.
  const bodyLimit = Number(params.bodyLimit || 4000);
  const entries = netEntries
    .filter((entry) => entry.rev > cursor)
    .filter((entry) => (tabId == null ? true : entry.tabId === tabId))
    .filter((entry) => (filter ? entry.url.includes(filter) : true))
    .filter((entry) => (params.method ? entry.method.toLowerCase() === String(params.method).toLowerCase() : true))
    .slice(-limit)
    .map((entry) => ({
      rev: entry.rev,
      ts: entry.ts,
      tabId: entry.tabId,
      method: entry.method,
      url: entry.url,
      status: entry.status,
      type: entry.type,
      done: entry.done,
      source: entry.source,
      error: entry.error,
      reqHeaders: entry.reqHeaders,
      hasCookie: entry.hasCookie || false,
      reqBody: entry.reqBody,
      respBody: entry.respBody ? entry.respBody.slice(0, bodyLimit) : null,
      respBodyLength: entry.respBody ? entry.respBody.length : 0,
      respBodyTruncated: Boolean(entry.respBody && entry.respBody.length > bodyLimit),
      location: entry.location,
    }));
  return { cursor: rev, count: entries.length, entries };
}

function cmdConsoleLog(params) {
  if (params.clear) {
    const cleared = consoleEntries.length;
    consoleEntries.length = 0;
    scheduleSave();
    return { cleared, cursor: rev };
  }
  const cursor = Number(params.cursor || 0);
  const filter = params.filter ? String(params.filter) : null;
  const limit = Number(params.limit || 200);
  const entries = consoleEntries
    .filter((entry) => entry.rev > cursor)
    .filter((entry) => (filter ? entry.text.includes(filter) : true))
    .slice(-limit)
    .map((entry) => ({
      rev: entry.rev,
      ts: entry.ts,
      tabId: entry.tabId,
      level: entry.level,
      text: entry.text,
      url: entry.url,
    }));
  return { cursor: rev, count: entries.length, entries };
}

async function cmdClick(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  if (!selector) throw new Error('selector_or_ref_required');
  const box = await evalInTab(
    tab.id,
    (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    [selector],
  );
  if (!box) {
    throw elementNotFound(selector);
  }
  const buttonName = ['left', 'right', 'middle'].includes(params.button) ? params.button : 'left';
  const double = params.double === true;
  if (isCdpBlocked(tab)) {
    await evalInTab(
      tab.id,
      (sel, isDouble) => {
        const el = document.querySelector(sel);
        if (!el) return;
        el.click();
        // A second synthetic click would undo a checkbox/radio toggle.
        if (isDouble && !/^(checkbox|radio)$/i.test(el.type || '')) el.click();
      },
      [selector, double],
    );
    return { tabId: tab.id, method: 'synthetic', button: buttonName, double, reason: 'cdp_blocked_host' };
  }
  try {
    await withDebugger(tab.id, async (target) => {
      const press = async (clickCount) => {
        await sendCdp(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: box.x,
          y: box.y,
          button: 'none',
        });
        await sendCdp(target, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: box.x,
          y: box.y,
          button: buttonName,
          clickCount,
        });
        await sleep(30);
        await sendCdp(target, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: box.x,
          y: box.y,
          button: buttonName,
          clickCount,
        });
        await sleep(30);
      };
      await press(1);
      if (double) await press(2);
    });
    return { tabId: tab.id, method: 'cdp', button: buttonName, double };
  } catch (error) {
    await evalInTab(
      tab.id,
      (sel, isDouble) => {
        const el = document.querySelector(sel);
        if (!el) return;
        el.click();
        // A second synthetic click would undo a checkbox/radio toggle.
        if (isDouble && !/^(checkbox|radio)$/i.test(el.type || '')) el.click();
      },
      [selector, double],
    );
    return {
      tabId: tab.id,
      method: 'synthetic',
      button: buttonName,
      double,
      warning: String(error?.message || error),
    };
  }
}

async function focusElement(tabId, selector, clear) {
  return evalInTab(
    tabId,
    (sel, shouldClear) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.focus();
      if (shouldClear) {
        if ('value' in el) {
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } else if (el.isContentEditable) {
          document.execCommand('selectAll', false, null);
          document.execCommand('delete', false, null);
        }
      }
      return true;
    },
    [selector, clear],
  );
}

async function cmdType(params) {
  const tab = await resolveTab(params);
  const text = String(params.text ?? '');
  const selector = selectorOf(params);
  if (selector) {
    const found = await focusElement(tab.id, selector, params.clear !== false);
    if (!found) {
      throw elementNotFound(selector);
    }
  }
  if (isCdpBlocked(tab)) {
    if (!selector) throw new Error('typing_requires_selector_on_cdp_blocked_host');
    await evalInTab(
      tab.id,
      (sel, value) => {
        const el = document.querySelector(sel);
        if (!el) return;
        if ('value' in el) {
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      },
      [selector, text],
    );
    return { tabId: tab.id, method: 'synthetic', length: text.length, reason: 'cdp_blocked_host' };
  }
  const bulk = params.delayMs === undefined && text.length > 40;
  const delay = Number(params.delayMs ?? 25);
  try {
    await withDebugger(tab.id, async (target) => {
      if (bulk) {
        await sendCdp(target, 'Input.insertText', { text });
      } else {
        for (const char of text) {
          await sendCdp(target, 'Input.insertText', { text: char });
          await sleep(delay);
        }
      }
    });
    return { tabId: tab.id, method: 'cdp', length: text.length, mode: bulk ? 'bulk' : 'per-char' };
  } catch (error) {
    if (!selector) throw error;
    await evalInTab(
      tab.id,
      (sel, value) => {
        const el = document.querySelector(sel);
        if (!el) return;
        if ('value' in el) {
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      },
      [selector, text],
    );
    return {
      tabId: tab.id,
      method: 'synthetic',
      length: text.length,
      mode: 'synthetic',
      warning: String(error?.message || error),
    };
  }
}

const KEY_MAP = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9, text: '\t' },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
};

async function cmdKey(params) {
  const tab = await resolveTab(params);
  const name = String(params.key || '');
  const info = KEY_MAP[name] || {
    key: name,
    code: name.length === 1 ? `Key${name.toUpperCase()}` : name,
    vk: name.toUpperCase().charCodeAt(0),
    text: name,
  };
  if (isCdpBlocked(tab)) {
    await evalInTab(
      tab.id,
      (keyInfo) => {
        const target = document.activeElement || document.body || document;
        for (const type of ['keydown', 'keypress', 'keyup']) {
          target.dispatchEvent(
            new KeyboardEvent(type, {
              key: keyInfo.key,
              code: keyInfo.code,
              keyCode: keyInfo.vk,
              which: keyInfo.vk,
              bubbles: true,
              cancelable: true,
            }),
          );
        }
      },
      [info],
    );
    return { tabId: tab.id, key: info.key, method: 'synthetic', reason: 'cdp_blocked_host' };
  }
  await withDebugger(tab.id, async (target) => {
    const base = {
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
      modifiers: Number(params.modifiers || 0),
    };
    await sendCdp(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: info.text });
    await sleep(20);
    await sendCdp(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  });
  return { tabId: tab.id, key: info.key };
}

async function cmdUpload(params) {
  const tab = await resolveTab(params);
  const selector = selectorOf(params);
  if (!selector) throw new Error('selector_or_ref_required');
  const files = Array.isArray(params.files) ? params.files : [];
  if (!files.length) throw new Error('files_required');
  if (isCdpBlocked(tab)) throw new Error('upload_requires_cdp_unavailable_on_this_host');
  await withDebugger(tab.id, async (target) => {
    const { root } = await sendCdp(target, 'DOM.getDocument', { depth: 0 });
    const { nodeId } = await sendCdp(target, 'DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) {
      throw elementNotFound(selector);
    }
    await sendCdp(target, 'DOM.setFileInputFiles', { nodeId, files });
  });
  return { tabId: tab.id, files: files.length };
}

async function cmdScreenshot(params) {
  const tab = await resolveTab(params);
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  if (params.fullPage) {
    if (isCdpBlocked(tab)) {
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        return {
          tabId: tab.id,
          format: 'png',
          fullPage: false,
          data: String(dataUrl).split(',')[1] || '',
          note: 'viewport_only_on_cdp_blocked_host',
        };
      } catch {
        throw new Error('screenshot_unavailable_on_cdp_blocked_host');
      }
    }
    const data = await withDebugger(tab.id, async (target) => {
      await sendCdp(target, 'Page.enable');
      const metrics = await sendCdp(target, 'Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize || {};
      const pixels = Number(size.width || 0) * Number(size.height || 0);
      if (pixels > 25000000) {
        const error = new Error('page_too_large_for_full_page_screenshot');
        error.code = 'PAGE_TOO_LARGE';
        error.hint = '页面过大，整页截图可能耗尽内存；请改用视口截图或分段截图。';
        throw error;
      }
      const result = await sendCdp(target, 'Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
      });
      return result.data;
    });
    return { tabId: tab.id, format: 'png', fullPage: true, data };
  }
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return { tabId: tab.id, format: 'png', fullPage: false, data: String(dataUrl).split(',')[1] || '' };
  } catch (error) {
    // Headless / unfocused windows cannot be captured through tabs API.
    if (isCdpBlocked(tab)) throw new Error('screenshot_unavailable_on_cdp_blocked_host');
    const data = await withDebugger(tab.id, async (target) => {
      const result = await sendCdp(target, 'Page.captureScreenshot', { format: 'png' });
      return result.data;
    });
    return { tabId: tab.id, format: 'png', fullPage: false, data, note: String(error?.message || error) };
  }
}

async function cmdNavigate(params) {
  const tab = await resolveTab(params);
  const url = String(params.url || '');
  if (!/^https?:/i.test(url)) throw new Error('only_http_urls_allowed');
  await chrome.tabs.update(tab.id, { url });
  await waitForTabComplete(tab.id, Number(params.timeoutMs || 60000));
  return { tabId: tab.id, url: (await chrome.tabs.get(tab.id)).url };
}

async function cmdWait(params) {
  const kind = String(params.kind || params.what || '');
  const value = String(params.value || '');
  const timeout = Number(params.timeoutMs || 30000);
  const tab = await resolveTab(params);
  if (kind === 'selector' || kind === 'text' || kind === 'idle') {
    const started = Date.now();
    const result = await evalInTab(
      tab.id,
      async (mode, needle, budget) => {
        const start = Date.now();
        let lastSize = -1;
        while (Date.now() - start < budget) {
          if (mode === 'selector' && document.querySelector(needle)) return true;
          if (mode === 'text' && (document.body?.innerText || '').includes(needle)) return true;
          if (mode === 'idle') {
            const size = document.body ? document.body.innerHTML.length : 0;
            if (size > 0 && size === lastSize) return true;
            lastSize = size;
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return false;
      },
      [kind, value, timeout],
    );
    return { tabId: tab.id, kind, matched: Boolean(result), elapsedMs: Date.now() - started };
  }
  if (kind === 'xhr') {
    const startRev = rev;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const hit = netEntries.find((entry) => entry.rev > startRev && entry.url.includes(value));
      if (hit) return { tabId: tab.id, kind, matched: true, url: hit.url, elapsedMs: Date.now() - started };
      await sleep(200);
    }
    return { tabId: tab.id, kind, matched: false, elapsedMs: Date.now() - started };
  }
  if (kind === 'networkidle') {
    const quietMs = Number(params.quietMs ?? 500);
    const started = Date.now();
    let lastCount = netEntries.length;
    let quietStart = Date.now();
    while (Date.now() - started < timeout) {
      if (netEntries.length !== lastCount) {
        lastCount = netEntries.length;
        quietStart = Date.now();
      }
      if (Date.now() - quietStart >= quietMs) {
        return { tabId: tab.id, kind, matched: true, elapsedMs: Date.now() - started };
      }
      await sleep(100);
    }
    return { tabId: tab.id, kind, matched: false, elapsedMs: Date.now() - started };
  }
  throw new Error(`unsupported_wait_kind: ${kind}`);
}

async function cmdTabs(params) {
  const op = String(params.op || 'list');
  if (op === 'list') {
    const tabs = await chrome.tabs.query({});
    return tabs.map((tab) => ({
      tabId: tab.id,
      windowId: tab.windowId,
      active: tab.active,
      title: tab.title,
      url: tab.url,
      bound: tab.id === boundTabId,
    }));
  }
  if (op === 'new') {
    const tab = await chrome.tabs.create({ url: params.url || 'about:blank' });
    if (params.url) await waitForTabComplete(tab.id).catch(() => {});
    return { tabId: tab.id, url: tab.url };
  }
  if (op === 'select') {
    const tabId = Number(params.tabId);
    const tab = await chrome.tabs.update(tabId, { active: true });
    boundTabId = tabId;
    return { tabId, bound: true, url: tab.url };
  }
  if (op === 'close') {
    const tabId = Number(params.tabId ?? boundTabId);
    await chrome.tabs.remove(tabId);
    if (boundTabId === tabId) boundTabId = null;
    return { closed: tabId };
  }
  throw new Error(`unsupported_tabs_op: ${op}`);
}

async function cmdBind(params) {
  const tab = await resolveTab(params);
  boundTabId = tab.id;
  return { tabId: tab.id, url: tab.url, title: tab.title };
}

/**
 * Read cookies for a domain, including HttpOnly ones that page JS cannot see.
 * This is what lets a logged-in browser hand credentials to a backend that
 * signs requests on its own.
 */
async function cmdCookies(params) {
  const query = {};
  if (params.domain) query.domain = String(params.domain);
  if (params.url) query.url = String(params.url);
  const cookies = await chrome.cookies.getAll(query);
  return cookies.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    expirationDate: cookie.expirationDate || null,
  }));
}

async function cmdStatus() {
  const bound = boundTabId == null ? null : await chrome.tabs.get(boundTabId).catch(() => null);
  return {
    connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
    boundTabId,
    tab: bound
      ? {
          tabId: bound.id,
          url: bound.url,
          title: bound.title,
        }
      : null,
    daemonUrl,
    netEntries: netEntries.length,
    consoleEntries: consoleEntries.length,
    rev,
  };
}

connect();
