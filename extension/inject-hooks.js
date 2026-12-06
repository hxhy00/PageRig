/**
 * MAIN world recorder (document_start) — stealth build.
 *
 * Merges the old inject-net.js + inject-console.js into ONE closure so that no
 * per-file marker globals are needed. Adds a stealth layer so a page's native-
 * integrity checks cannot see the hooks:
 *
 *   1. Function.prototype.toString is patched once; every wrapped function is
 *      registered in a WeakMap and reports its ORIGINAL "[native code]" source,
 *      so `XHR.prototype.send.toString()` etc. look untouched.
 *   2. Wrapped methods keep the original `name`, `length`, and property
 *      descriptor flags (enumerable/writable/configurable) — no tell-tales.
 *   3. No `window.__bb*` strings. Install flags live on Symbols.
 *   4. Hosts known to hard-fail on ANY main-world tampering (BOSS直聘 等) are
 *      skipped entirely — zero footprint — unless forcibly enabled.
 *
 * Captured events are still delivered to the isolated relay via
 * window.postMessage({ source:'bb:page', ... }).
 */
(() => {
  // ── Hosts where ANY main-world hook triggers anti-bot / crashes ──────────
  // BOSS直聘 (zhipin / weizhipin / kanzhun) ships warlock + browser-check and
  // reacts to prototype tampering. Skip by default; set the global below to
  // true from devtools if you knowingly want stealth hooks there.
  const HOSTILE_HOST = /(^|\.)(zhipin\.com|weizhipin\.com|kanzhun\.com|bosszhipin\.com|bosszhipin\.cn)$/i;
  const FORCE = window.__BB_FORCE_STEALTH_HOOKS__ === true;

  // ZERO-FOOTPRINT BAIL: on hostile hosts we must not define a single property,
  // symbol, or wrapper on the page. Return before touching anything.
  if (HOSTILE_HOST.test(location.hostname) && !FORCE) return;

  const INSTALLED = Symbol.for('@@hooks');
  if (window[INSTALLED]) return;

  // ───────────────────────── stealth layer ─────────────────────────
  const nativeToString = Function.prototype.toString;
  const masks = new WeakMap();

  function markNative(fn, src) {
    try { masks.set(fn, src); } catch {}
    return fn;
  }

  const patchedToString = function toString() {
    let src;
    try { src = masks.get(this); } catch {}
    return typeof src === 'string' ? src : nativeToString.call(this);
  };
  markNative(patchedToString, 'function toString() { [native code] }');
  try { Object.defineProperty(patchedToString, 'name', { value: 'toString', configurable: true }); } catch {}
  try { Object.defineProperty(patchedToString, 'length', { value: 0, configurable: true }); } catch {}
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: patchedToString, writable: true, enumerable: false, configurable: true,
    });
  } catch {}

  /** Replace owner[key] with wrapper but make it indistinguishable from native. */
  function replaceMethod(owner, key, wrapper, originalFn) {
    markNative(wrapper, nativeToString.call(originalFn));
    try { Object.defineProperty(wrapper, 'name', { value: originalFn.name, configurable: true }); } catch {}
    try { Object.defineProperty(wrapper, 'length', { value: originalFn.length, configurable: true }); } catch {}
    const desc = Object.getOwnPropertyDescriptor(owner, key) || {};
    try {
      Object.defineProperty(owner, key, {
        value: wrapper,
        writable: desc.writable !== false,
        enumerable: desc.enumerable === true,
        configurable: desc.configurable !== false,
      });
    } catch {
      owner[key] = wrapper;
    }
  }

  // Install flag on a non-enumerable symbol key (invisible to Object.keys /
  // getOwnPropertyNames; the common tamper scanners never look at symbols).
  try { Object.defineProperty(window, INSTALLED, { value: true, enumerable: false, configurable: false }); } catch {}

  // ───────────────────────── shared plumbing ─────────────────────────
  // Keep early-capture memory bounded. The content script runs at
  // document_idle, so fetches made during startup can otherwise queue a lot of
  // response bodies before the first READY message.
  const BODY_LIMIT = 262144;
  const ARG_LIMIT = 600;
  const PENDING_EVENT_LIMIT = 50;
  const PENDING_BYTE_LIMIT = 4 * 1024 * 1024;
  const pending = [];
  let pendingBytes = 0;
  let ready = false;

  function payloadSize(payload) {
    return (payload.respBody ? payload.respBody.length : 0) + (payload.text ? payload.text.length : 0);
  }

  function emit(payload) {
    payload.ts = Date.now();
    if (ready) {
      try { window.postMessage({ source: 'bb:page', ...payload }, '*'); } catch {}
      return;
    }
    if (pending.length >= PENDING_EVENT_LIMIT || pendingBytes + payloadSize(payload) > PENDING_BYTE_LIMIT) {
      if (payload.kind !== 'net') return;
      payload.respBody = '[dropped: capture buffer full]';
    }
    pending.push(payload);
    pendingBytes += payloadSize(payload);
  }

  function flush() {
    ready = true;
    while (pending.length) {
      const payload = pending.shift();
      pendingBytes -= payloadSize(payload);
      try { window.postMessage({ source: 'bb:page', ...payload }, '*'); } catch {}
    }
    pendingBytes = 0;
  }

  window.addEventListener('message', (event) => {
    if (event.data?.source === 'bb:content' && event.data.type === 'READY') flush();
  });
  setTimeout(flush, 1500);

  function absolute(url) {
    try { return new URL(url, location.href).href; } catch { return String(url); }
  }
  function cut(value) {
    const text = typeof value === 'string' ? value : String(value ?? '');
    return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}…[cut]` : text;
  }
  function httpOnly(url) { return /^https?:/i.test(url); }

  // ───────────────────────── network: fetch body ─────────────────────────
  function isTextResponse(contentType) {
    const type = String(contentType || '').toLowerCase();
    return (
      type.includes('json') ||
      type.includes('xml') ||
      type.includes('javascript') ||
      type.includes('x-www-form-urlencoded') ||
      type.startsWith('text/')
    );
  }

  function reportResponse(res, body) {
    try {
      const url = res.url || '';
      if (!httpOnly(url)) return;
      if (!isTextResponse(res.headers.get('content-type'))) return;
      emit({ kind: 'net', url, method: '?', status: res.status, respBody: cut(body), reqHeaders: {} });
    } catch {}
  }

  const nativeText = Response.prototype.text;
  const nativeJson = Response.prototype.json;

  replaceMethod(Response.prototype, 'text', function text() {
    return nativeText.apply(this, arguments).then((body) => { reportResponse(this, body); return body; });
  }, nativeText);

  replaceMethod(Response.prototype, 'json', function json() {
    return nativeJson.apply(this, arguments).then((data) => {
      let body;
      try { body = JSON.stringify(data); } catch { body = '[unserializable]'; }
      reportResponse(this, body);
      return data;
    });
  }, nativeJson);

  // ───────────────────────── network: XHR ─────────────────────────
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  const nativeSetHeader = XMLHttpRequest.prototype.setRequestHeader;

  replaceMethod(XMLHttpRequest.prototype, 'open', function open(method, url) {
    this.__bbMeta = { method: String(method || 'GET').toUpperCase(), url: absolute(url), headers: {} };
    return nativeOpen.apply(this, arguments);
  }, nativeOpen);

  replaceMethod(XMLHttpRequest.prototype, 'setRequestHeader', function setRequestHeader(name, value) {
    if (this.__bbMeta) this.__bbMeta.headers[name] = value;
    return nativeSetHeader.apply(this, arguments);
  }, nativeSetHeader);

  replaceMethod(XMLHttpRequest.prototype, 'send', function send() {
    const meta = this.__bbMeta;
    if (meta) {
      this.addEventListener('loadend', () => {
        if (!httpOnly(meta.url)) return;
        if (this.responseType && this.responseType !== 'text') return;
        let contentType = '';
        try { contentType = this.getResponseHeader('content-type') || ''; } catch {}
        if (contentType && !isTextResponse(contentType)) return;
        let body = '';
        try { body = this.responseText || ''; } catch { body = '[unreadable]'; }
        emit({ kind: 'net', url: meta.url, method: meta.method, status: this.status, respBody: cut(body), reqHeaders: meta.headers });
      });
    }
    return nativeSend.apply(this, arguments);
  }, nativeSend);

  // ───────────────────────── console ─────────────────────────
  function serialize(value, depth = 0, seen = new WeakSet()) {
    try {
      const type = typeof value;
      if (value === null) return 'null';
      if (type === 'undefined') return 'undefined';
      if (type === 'string') return value.length > ARG_LIMIT ? `${value.slice(0, ARG_LIMIT)}…` : value;
      if (type === 'number' || type === 'boolean' || type === 'bigint') return String(value);
      if (type === 'function') return `[Function ${value.name || 'anonymous'}]`;
      if (type === 'symbol') return value.toString();
      if (value instanceof Error) return `${value.name}: ${value.message}`;
      if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]';
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
      if (Array.isArray(value)) {
        const items = value.slice(0, 20).map((item) => serialize(item, depth + 1, seen));
        return `[${items.join(', ')}${value.length > 20 ? ', …' : ''}]`;
      }
      const keys = Object.keys(value);
      const entries = keys.slice(0, 20).map((key) => {
        let inner;
        try { inner = serialize(value[key], depth + 1, seen); } catch { inner = '[GetterError]'; }
        return `${key}: ${inner}`;
      });
      return `{${entries.join(', ')}${keys.length > 20 ? ', …' : ''}}`;
    } catch { return '[Unserializable]'; }
  }

  function push(level, args) {
    let text;
    try { text = args.map((arg) => serialize(arg)).join(' '); } catch { text = '[Unserializable]'; }
    emit({ kind: 'console', level, text: text.slice(0, 4000), url: location.href });
  }

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    if (typeof original !== 'function') continue;
    replaceMethod(console, level, function (...args) {
      push(level, args);
      return original.apply(console, args);
    }, original);
  }

  window.addEventListener('error', (event) => {
    const target = event.target;
    if (target && target !== window && target.tagName) {
      emit({ kind: 'console', level: 'error', text: `Resource failed: <${String(target.tagName).toLowerCase()}> ${target.src || target.href || ''}`, url: location.href });
      return;
    }
    emit({ kind: 'console', level: 'error', text: `${event.message} @ ${event.filename || ''}:${event.lineno || 0}:${event.colno || 0}`, url: location.href });
  });

  window.addEventListener('unhandledrejection', (event) => {
    emit({ kind: 'console', level: 'error', text: `UnhandledRejection: ${serialize(event.reason)}`, url: location.href });
  });
})();
