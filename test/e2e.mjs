/**
 * End-to-end test.
 *
 * Boots a fixture page, the daemon, and a throwaway Chrome profile with the
 * extension loaded, then drives the whole chain through the public HTTP API.
 *
 *   node test/e2e.mjs            # headless
 *   BB_HEADFUL=1 node test/e2e.mjs
 */
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rm, mkdir, readdir, cp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { call, health } from '../lib/client.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXTENSION_DIR = path.join(ROOT, 'extension');
const PLAYWRIGHT_CACHE = path.join(os.homedir(), 'Library/Caches/ms-playwright');

/**
 * Chrome stable (137+) ignores --load-extension, so the automated test uses
 * Chrome for Testing, which still supports it. Override with CHROME_PATH.
 */
async function resolveChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  if (existsSync(PLAYWRIGHT_CACHE)) {
    const entries = await readdir(PLAYWRIGHT_CACHE).catch(() => []);
    const builds = entries.filter((name) => name.startsWith('chromium-')).sort().reverse();
    for (const build of builds) {
      for (const arch of ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac']) {
        const candidate = path.join(
          PLAYWRIGHT_CACHE,
          build,
          arch,
          'Google Chrome for Testing.app',
          'Contents/MacOS/Google Chrome for Testing',
        );
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  for (const candidate of [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
}
const FIXTURE_PORT = 18080;
// Use a private daemon port so a developer's own running daemon (default 17321)
// never receives the test traffic.
const TEST_DAEMON_PORT = 17399;
const EXT_TEST_DIR = '/tmp/bb-e2e-extension';
const PROFILE_DIR = '/tmp/bb-e2e-profile';
const HEADFUL = process.env.BB_HEADFUL === '1';

const FIXTURE = `<!doctype html>
<meta charset="utf-8">
<title>PageRig Fixture</title>
<h1>PageRig Fixture</h1>
<input id="name" placeholder="输入名字">
<select id="pick"><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>
<input id="agree" type="checkbox">
<div id="tall" style="height:3000px"></div>
<div id="hoverbox" style="width:120px;height:40px;background:#eee" onmouseover="document.getElementById('status').textContent='hovered'">hover</div>
<button id="submit" onclick="submitForm()">提交</button>
<div id="status" onmouseover="document.getElementById('status').textContent='hovered'">idle</div>
<iframe id="frame" srcdoc="<p>inner</p>"></iframe>
<script>
window.__TESTVAR = 'ok';
window.__CLICKS = 0;
function submitForm() {
  window.__CLICKS += 1;
  document.getElementById('status').textContent = '已提交:' + document.getElementById('name').value;
}
console.log('hello from page');
fetch('/api/echo?q=1', { method: 'POST', body: JSON.stringify({ ping: 1 }) })
  .then(function (r) { return r.json(); })
  .then(function (d) { console.log('api result', d); });
</script>`;

const SECOND_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>PageRig Second</title>
<h1>Second</h1>`;

const fixtureServer = createServer((req, res) => {
  if (req.url?.startsWith('/api/echo')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pong: true, path: req.url }));
    return;
  }
  if (req.url?.startsWith('/second')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(SECOND_PAGE);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(FIXTURE);
});

const children = [];
let failures = 0;
let checks = 0;

function check(name, condition, detail) {
  checks++;
  if (condition) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnChild(label, command, args, options = {}) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  children.push({ label, child });
  child.stdout.on('data', (data) => {
    if (process.env.BB_DEBUG) process.stdout.write(`[${label}] ${data}`);
  });
  child.stderr.on('data', (data) => {
    if (process.env.BB_DEBUG) process.stderr.write(`[${label}] ${data}`);
  });
  return child;
}

async function waitForExtension(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const status = await health();
      if (status.extension) return status;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`extension did not connect: ${lastError?.message || 'timeout'}`);
}

async function main() {
  await rm(PROFILE_DIR, { recursive: true, force: true });
  await mkdir(PROFILE_DIR, { recursive: true });

  // Patch a copy of the extension so it talks to the test daemon port instead
  // of the developer's long-running daemon.
  await rm(EXT_TEST_DIR, { recursive: true, force: true });
  await cp(EXTENSION_DIR, EXT_TEST_DIR, { recursive: true });
  const backgroundPath = path.join(EXT_TEST_DIR, 'background.js');
  const background = await readFile(backgroundPath, 'utf8');
  await writeFile(
    backgroundPath,
    background.replaceAll('ws://127.0.0.1:17321/ext', `ws://127.0.0.1:${TEST_DAEMON_PORT}/ext`),
  );

  await new Promise((resolve) => fixtureServer.listen(FIXTURE_PORT, '127.0.0.1', resolve));
  console.log(`[e2e] fixture on http://127.0.0.1:${FIXTURE_PORT}`);

  spawnChild('daemon', process.execPath, [path.join(ROOT, 'daemon/server.mjs')], {
    env: { ...process.env, BB_PORT: String(TEST_DAEMON_PORT) },
  });
  await sleep(600);
  process.env.BB_PORT = String(TEST_DAEMON_PORT);
  // The test owns its daemon; autostart would race it on the same port.
  process.env.BB_NO_AUTOSTART = '1';

  const chromeArgs = [
    `--user-data-dir=${PROFILE_DIR}`,
    `--load-extension=${EXT_TEST_DIR}`,
    `--disable-extensions-except=${EXT_TEST_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,OptimizationHints',
    '--window-size=1280,900',
    `http://127.0.0.1:${FIXTURE_PORT}/`,
  ];
  if (!HEADFUL) chromeArgs.push('--headless=new');
  // Containers (CI runners) often run as root, where Chrome refuses to start sandboxed.
  if (process.env.BB_NO_SANDBOX === '1') chromeArgs.push('--no-sandbox', '--disable-dev-shm-usage');
  const chromeBinary = await resolveChrome();
  console.log(`[e2e] browser: ${chromeBinary}`);
  spawnChild('chrome', chromeBinary, chromeArgs);
  console.log(`[e2e] chrome started (${HEADFUL ? 'headful' : 'headless'})`);

  const status = await waitForExtension();
  console.log(`[e2e] extension connected v${status.extensionVersion}`);

  const base = `http://127.0.0.1:${FIXTURE_PORT}/`;

  // 1. navigation
  const nav = await call('navigate', { url: base });
  check('navigate', nav.url.startsWith(base), nav);

  // 2. snapshot
  const snap = await call('snapshot');
  const button = snap.elements.find((el) => (el.text || '').includes('提交'));
  const input = snap.elements.find((el) => el.tag === 'input');
  check('snapshot: title', snap.title === 'PageRig Fixture', snap.title);
  check('snapshot: has button ref', Boolean(button), snap.elements.slice(0, 5));
  check('snapshot: has input ref', Boolean(input), snap.elements.slice(0, 5));
  check(
    'snapshot: frames',
    Array.isArray(snap.frames) && snap.frames.length === 1 && snap.frames[0].index === 0,
    snap.frames,
  );

  // 3. eval in MAIN world
  const testVar = await call('eval', { code: 'window.__TESTVAR' });
  check('eval: page global', testVar.value === 'ok', testVar);

  // 4. network capture (headers from webRequest, body from Response hook).
  // Fire the request after the extension is connected so the assertion does
  // not race the service worker's startup.
  const probe = await call('eval', {
    code: "fetch('/api/echo?probe=1').then((r) => r.json()).then((d) => d.pong)",
  });
  check('eval: async fetch', probe.value === true, probe);
  await sleep(300);
  const net = await call('network', { filter: '/api/echo' });
  const echo = net.entries.find((entry) => entry.url.includes('/api/echo'));
  check('network: request captured', Boolean(echo), net.entries.slice(-3));
  check('network: body captured', Boolean(echo?.respBody?.includes('pong')), echo?.respBody);
  check('network: cursor', typeof net.cursor === 'number' && net.cursor > 0, net.cursor);

  const netAgain = await call('network', { cursor: net.cursor });
  check('network: cursor is incremental', netAgain.count === 0, netAgain.count);

  // 5. console capture
  const con = await call('console', { filter: 'hello from page' });
  check('console: page log', con.entries.some((entry) => entry.text.includes('hello from page')), con.entries);

  // hover
  const hovered = await call('hover', { selector: '#hoverbox' });
  check('hover: via cdp', hovered.method === 'cdp', hovered);
  await sleep(300);
  const hoverText = await call('eval', { code: "document.querySelector('#status').textContent" });
  check('hover: status changed', hoverText.value === 'hovered', hoverText);

  // scroll
  const scrolled = await call('scroll', { to: 'bottom' });
  check('scroll: tall page bottom', scrolled.scrollY > 0, scrolled);
  const scrollValue = await call('eval', { code: 'window.scrollY' });
  check('scroll: viewport moved', scrollValue.value > 0, scrollValue);

  // select and checkbox
  const selected = await call('select', { selector: '#pick', value: 'b' });
  check('select: option applied', selected.selected === 'b', selected);
  const selectedValue = await call('eval', { code: "document.querySelector('#pick').value" });
  check('select: DOM value', selectedValue.value === 'b', selectedValue);
  const checked = await call('check', { selector: '#agree' });
  check('check: checkbox checked', checked.after === true, checked);
  const checkedValue = await call('eval', { code: "document.querySelector('#agree').checked" });
  check('check: DOM state', checkedValue.value === true, checkedValue);

  // text and DOM extraction
  const text = await call('text', { selector: '#status' });
  check('text: element text', text.text.length > 0, text);
  const dom = await call('dom', { selector: '#name' });
  check('dom: outer html', dom.html.includes('id="name"'), dom);

  // 6. real click through CDP
  const clicked = await call('click', { ref: button.ref });
  check('click: via cdp', clicked.method === 'cdp', clicked);
  const clicks = await call('eval', { code: 'window.__CLICKS' });
  check('click: page handler ran', clicks.value === 1, clicks);

  // 7. type into an input
  const typed = await call('type', { ref: input.ref, text: 'abc' });
  check('type: via cdp', typed.method === 'cdp', typed);
  const value = await call('eval', { code: "document.querySelector('#name').value" });
  check('type: value applied', value.value === 'abc', value);

  // long text takes the CDP bulk-insert path and stays fast in tests.
  const bulkTyped = await call('type', { ref: input.ref, text: 'x'.repeat(200) });
  check('type: bulk path', bulkTyped.mode === 'bulk' && bulkTyped.length === 200, bulkTyped);
  const bulkValue = await call('eval', { code: "document.querySelector('#name').value" });
  check('type: bulk length', bulkValue.value.length === 200, bulkValue.value.length);

  // 8. wait
  const waited = await call('wait', { kind: 'text', value: '已提交', timeoutMs: 5000 });
  check('wait: text', waited.matched === true, waited);

  // 9. screenshot
  const shot = await call('screenshot', {});
  check('screenshot: base64 png', typeof shot.data === 'string' && shot.data.length > 1000, shot.data?.length);

  const full = await call('screenshot', { fullPage: true }).catch((error) => ({ error: String(error.message) }));
  check('screenshot: full page', typeof full.data === 'string' && full.data.length > 1000, full.error || full.data?.length);

  // 10. tabs
  const tabs = await call('tabs', { op: 'list' });
  check('tabs: list', Array.isArray(tabs) && tabs.length >= 1, tabs.length);

  // network clear
  const netBefore = await call('network', {});
  const netClear = await call('network', { clear: true });
  check('network: cleared', netClear.cleared > 0, netClear);
  const netAfter = await call('network', {});
  check('network: capture empty', netAfter.count < netBefore.count, { before: netBefore.count, after: netAfter.count });

  // history (status reports the bound tab, so bind explicitly first)
  await call('bind');
  await call('navigate', { url: `${base}second` });
  await call('history', { op: 'back' });
  const historyTab = await call('status');
  check('history: back to fixture', historyTab.tab.url === base, historyTab.tab);

  // 11. CLI surface
  const cliRun = await promisify(execFile)(
    process.execPath,
    [path.join(ROOT, 'cli.mjs'), 'eval', 'window.__TESTVAR'],
    { cwd: ROOT, env: { ...process.env, BB_PORT: String(TEST_DAEMON_PORT) } },
  );
  const cliPayload = JSON.parse(cliRun.stdout);
  check('cli: eval', cliPayload.value === 'ok', cliRun.stdout.slice(0, 200));

  const runCli = async (...args) => {
    const out = await promisify(execFile)(process.execPath, [path.join(ROOT, 'cli.mjs'), ...args], {
      cwd: ROOT,
      env: { ...process.env, BB_PORT: String(TEST_DAEMON_PORT) },
    });
    return JSON.parse(out.stdout);
  };
  const cliText = await runCli('text', '--selector', '#status');
  check('cli: text', typeof cliText.text === 'string', cliText.text);
  // Positional target: `rN` is a ref, anything else is a CSS selector.
  const cliDom = await runCli('dom', '#status');
  check('cli: dom positional selector', cliDom.html.includes('id="status"'), cliDom.html);
  const cliCheck = await runCli('check', '#agree', '--off');
  check('cli: check --off', cliCheck.after === false, cliCheck);

  // 12. MCP surface (stdio) on the same running browser. The capture buffer was
  // cleared above, so fire a fresh probe request for the network tool.
  await call('eval', { code: "fetch('/api/echo?mcp=1').then((r) => r.json()).then((d) => d.pong)" });
  await sleep(300);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'mcp-server.mjs')],
    env: { ...process.env },
  });
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    check('mcp: tools listed', tools.tools.length >= 21, tools.tools.map((tool) => tool.name));
    const snapResult = await client.callTool({ name: 'browser_snapshot', arguments: {} });
    const snapPayload = JSON.parse(snapResult.content[0].text);
    check('mcp: snapshot tool', snapPayload.title === 'PageRig Fixture', snapPayload.title);
    const netResult = await client.callTool({
      name: 'browser_network',
      arguments: { filter: '/api/echo' },
    });
    const netPayload = JSON.parse(netResult.content[0].text);
    check('mcp: network tool', netPayload.count > 0, netPayload.count);
    const textResult = await client.callTool({
      name: 'browser_text',
      arguments: { selector: '#status' },
    });
    const textPayload = JSON.parse(textResult.content[0].text);
    check('mcp: text tool', textPayload.text.length > 0, textPayload);
  } finally {
    await client.close().catch(() => {});
  }
}

main()
  .catch((error) => {
    failures++;
    console.error(`[e2e] fatal: ${error?.stack || error}`);
  })
  .finally(async () => {
    for (const { child } of children) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
    await new Promise((resolve) => fixtureServer.close(resolve));
    await sleep(300);
    console.log(`\n[e2e] ${checks - failures}/${checks} checks passed`);
    process.exit(failures === 0 ? 0 : 1);
  });
