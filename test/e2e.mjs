/**
 * End-to-end test.
 *
 * Boots a fixture page, one MCP server (which owns the loopback bridge), and a
 * throwaway Chrome profile with the extension loaded. Every browser action goes
 * through the MCP tools; there is no separate daemon or CLI.
 *
 *   node test/e2e.mjs            # headless
 *   BB_HEADFUL=1 node test/e2e.mjs
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { rm, mkdir, readdir, cp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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
// Use a private bridge port so a developer's own running server (default 17321)
// never receives the test traffic.
const TEST_BRIDGE_PORT = 17399;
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
let mcpClient = null;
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

function parseToolResult(result) {
  const text = result.content?.find((item) => item.type === 'text')?.text;
  return text ? JSON.parse(text) : null;
}

async function callTool(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    const text = result.content?.find((item) => item.type === 'text')?.text || 'tool_error';
    throw new Error(`${name}: ${text}`);
  }
  return parseToolResult(result);
}

function callToolRaw(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

function imageLength(result) {
  return result.content?.find((item) => item.type === 'image')?.data?.length || 0;
}

async function waitForExtension(client, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const status = await callTool(client, 'browser_status', {});
      if (status.startupError) {
        throw new Error(`${status.startupError.code}: ${status.startupError.message}`);
      }
      if (status.connected) return status;
    } catch (error) {
      lastError = error;
      if (String(error.message).includes('PORT_IN_USE')) throw error;
    }
    await sleep(500);
  }
  throw new Error(`extension did not connect: ${lastError?.message || 'timeout'}`);
}

function mcpTransport() {
  // BB_BINARY=dist/pagerig runs the same suite against the compiled binary.
  const binary = process.env.BB_BINARY ? path.resolve(ROOT, process.env.BB_BINARY) : null;
  const transport = new StdioClientTransport({
    command: binary || process.execPath,
    args: binary ? [] : [path.join(ROOT, 'mcp-server.mjs')],
    cwd: ROOT,
    env: { ...process.env, BB_PORT: String(TEST_BRIDGE_PORT) },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (data) => {
    if (process.env.BB_DEBUG) process.stderr.write(`[mcp] ${data}`);
  });
  return transport;
}

async function main() {
  await rm(PROFILE_DIR, { recursive: true, force: true });
  await mkdir(PROFILE_DIR, { recursive: true });

  // Patch a copy of the extension so it talks to the test bridge port instead
  // of the developer's long-running server.
  await rm(EXT_TEST_DIR, { recursive: true, force: true });
  await cp(EXTENSION_DIR, EXT_TEST_DIR, { recursive: true });
  const backgroundPath = path.join(EXT_TEST_DIR, 'background.js');
  const background = await readFile(backgroundPath, 'utf8');
  await writeFile(
    backgroundPath,
    background.replaceAll('ws://127.0.0.1:17321/ext', `ws://127.0.0.1:${TEST_BRIDGE_PORT}/ext`),
  );

  await new Promise((resolve) => fixtureServer.listen(FIXTURE_PORT, '127.0.0.1', resolve));
  console.log(`[e2e] fixture on http://127.0.0.1:${FIXTURE_PORT}`);

  mcpClient = new Client({ name: 'e2e', version: '1.0.0' });
  await mcpClient.connect(mcpTransport());
  console.log('[e2e] MCP server connected');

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

  const status = await waitForExtension(mcpClient);
  console.log(`[e2e] extension connected v${status.extensionVersion}`);

  const base = `http://127.0.0.1:${FIXTURE_PORT}/`;

  // 1. navigation
  const nav = await callTool(mcpClient, 'browser_navigate', { url: base });
  check('navigate', nav.url.startsWith(base), nav);

  // 2. snapshot
  const snap = await callTool(mcpClient, 'browser_snapshot');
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
  const testVar = await callTool(mcpClient, 'browser_eval', { code: 'window.__TESTVAR' });
  check('eval: page global', testVar.value === 'ok', testVar);

  // 4. network capture (headers from webRequest, body from Response hook).
  const probe = await callTool(mcpClient, 'browser_eval', {
    code: "fetch('/api/echo?probe=1').then((r) => r.json()).then((d) => d.pong)",
  });
  check('eval: async fetch', probe.value === true, probe);
  await sleep(300);
  const net = await callTool(mcpClient, 'browser_network', { filter: '/api/echo' });
  const echo = net.entries.find((entry) => entry.url.includes('/api/echo'));
  check('network: request captured', Boolean(echo), net.entries.slice(-3));
  check('network: body captured', Boolean(echo?.respBody?.includes('pong')), echo?.respBody);
  check('network: cursor', typeof net.cursor === 'number' && net.cursor > 0, net.cursor);

  const netAgain = await callTool(mcpClient, 'browser_network', { cursor: net.cursor });
  check('network: cursor is incremental', netAgain.count === 0, netAgain.count);

  // 5. console capture
  const con = await callTool(mcpClient, 'browser_console', { filter: 'hello from page' });
  check('console: page log', con.entries.some((entry) => entry.text.includes('hello from page')), con.entries);

  // hover
  const hovered = await callTool(mcpClient, 'browser_hover', { selector: '#hoverbox' });
  check('hover: via cdp', hovered.method === 'cdp', hovered);
  await sleep(300);
  const hoverText = await callTool(mcpClient, 'browser_eval', {
    code: "document.querySelector('#status').textContent",
  });
  check('hover: status changed', hoverText.value === 'hovered', hoverText);

  // scroll
  const scrolled = await callTool(mcpClient, 'browser_scroll', { to: 'bottom' });
  check('scroll: tall page bottom', scrolled.scrollY > 0, scrolled);
  const scrollValue = await callTool(mcpClient, 'browser_eval', { code: 'window.scrollY' });
  check('scroll: viewport moved', scrollValue.value > 0, scrollValue);

  // select and checkbox
  const selected = await callTool(mcpClient, 'browser_select', { selector: '#pick', value: 'b' });
  check('select: option applied', selected.selected === 'b', selected);
  const selectedValue = await callTool(mcpClient, 'browser_eval', {
    code: "document.querySelector('#pick').value",
  });
  check('select: DOM value', selectedValue.value === 'b', selectedValue);
  const checked = await callTool(mcpClient, 'browser_check', { selector: '#agree' });
  check('check: checkbox checked', checked.after === true, checked);
  const checkedValue = await callTool(mcpClient, 'browser_eval', {
    code: "document.querySelector('#agree').checked",
  });
  check('check: DOM state', checkedValue.value === true, checkedValue);

  // text and DOM extraction
  const text = await callTool(mcpClient, 'browser_text', { selector: '#status' });
  check('text: element text', text.text.length > 0, text);
  const dom = await callTool(mcpClient, 'browser_dom', { selector: '#name' });
  check('dom: outer html', dom.html.includes('id="name"'), dom);

  // 6. real click through CDP
  const clicked = await callTool(mcpClient, 'browser_click', { ref: button.ref });
  check('click: via cdp', clicked.method === 'cdp', clicked);
  const clicks = await callTool(mcpClient, 'browser_eval', { code: 'window.__CLICKS' });
  check('click: page handler ran', clicks.value === 1, clicks);

  // 7. type into an input
  const typed = await callTool(mcpClient, 'browser_type', { ref: input.ref, text: 'abc' });
  check('type: via cdp', typed.method === 'cdp', typed);
  const value = await callTool(mcpClient, 'browser_eval', {
    code: "document.querySelector('#name').value",
  });
  check('type: value applied', value.value === 'abc', value);

  // long text takes the CDP bulk-insert path and stays fast in tests.
  const bulkTyped = await callTool(mcpClient, 'browser_type', { ref: input.ref, text: 'x'.repeat(200) });
  check('type: bulk path', bulkTyped.mode === 'bulk' && bulkTyped.length === 200, bulkTyped);
  const bulkValue = await callTool(mcpClient, 'browser_eval', {
    code: "document.querySelector('#name').value",
  });
  check('type: bulk length', bulkValue.value.length === 200, bulkValue.value.length);

  // 8. wait
  const waited = await callTool(mcpClient, 'browser_wait', {
    kind: 'text',
    value: '已提交',
    timeoutMs: 5000,
  });
  check('wait: text', waited.matched === true, waited);

  // 9. screenshot
  const shot = await callToolRaw(mcpClient, 'browser_screenshot', {});
  check('screenshot: base64 png', imageLength(shot) > 1000, shot.content?.[0]?.text);

  const full = await callToolRaw(mcpClient, 'browser_screenshot', { fullPage: true });
  check('screenshot: full page', imageLength(full) > 1000, full.content?.[0]?.text);

  // 10. tabs
  const tabs = await callTool(mcpClient, 'browser_tabs', { op: 'list' });
  check('tabs: list', Array.isArray(tabs) && tabs.length >= 1, tabs.length);

  // network clear
  const netBefore = await callTool(mcpClient, 'browser_network', {});
  const netClear = await callTool(mcpClient, 'browser_network', { clear: true });
  check('network: cleared', netClear.cleared > 0, netClear);
  const netAfter = await callTool(mcpClient, 'browser_network', {});
  check('network: capture empty', netAfter.count < netBefore.count, {
    before: netBefore.count,
    after: netAfter.count,
  });

  // history (status reports the bound tab, so bind explicitly first)
  await callTool(mcpClient, 'browser_bind');
  await callTool(mcpClient, 'browser_navigate', { url: `${base}second` });
  await callTool(mcpClient, 'browser_history', { op: 'back' });
  const historyTab = await callTool(mcpClient, 'browser_status');
  check('history: back to fixture', historyTab.tab.url === base, historyTab.tab);

  // 11. MCP surface: tools, snapshot, network, text.
  const tools = await mcpClient.listTools();
  check('mcp: tools listed', tools.tools.length >= 21, tools.tools.map((tool) => tool.name));

  const snapPayload = await callTool(mcpClient, 'browser_snapshot');
  check('mcp: snapshot tool', snapPayload.title === 'PageRig Fixture', snapPayload.title);

  await callTool(mcpClient, 'browser_eval', {
    code: "fetch('/api/echo?mcp=1').then((r) => r.json()).then((d) => d.pong)",
  });
  await sleep(300);
  const netPayload = await callTool(mcpClient, 'browser_network', { filter: '/api/echo' });
  check('mcp: network tool', netPayload.count > 0, netPayload.count);

  const textPayload = await callTool(mcpClient, 'browser_text', { selector: '#status' });
  check('mcp: text tool', textPayload.text.length > 0, textPayload);

  // 12. Shared bridge: a second MCP server joins as a follower.
  const secondClient = new Client({ name: 'e2e-second', version: '1.0.0' });
  try {
    await secondClient.connect(mcpTransport());
    const secondStatus = await callTool(secondClient, 'browser_status', {});
    check('bridge: second instance joins leader', secondStatus.role === 'follower', secondStatus);
    const proxied = await callTool(secondClient, 'browser_text', { selector: '#status' });
    check('bridge: follower proxies commands', proxied.text.length > 0, proxied);
  } finally {
    await secondClient.close().catch(() => {});
  }
}

main()
  .catch((error) => {
    failures++;
    console.error(`[e2e] fatal: ${error?.stack || error}`);
  })
  .finally(async () => {
    await mcpClient?.close().catch(() => {});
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
