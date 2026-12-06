#!/usr/bin/env node
/**
 * PageRig MCP server.
 *
 * Transport: stdio. This process also owns the loopback WebSocket bridge that
 * the Chrome extension connects to, so browser commands are dispatched
 * in-process. There is no separate daemon and no HTTP command endpoint.
 */
import { writeFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import pkg from './package.json' with { type: 'json' };
import { startBridge } from './lib/bridge.mjs';

const server = new McpServer({ name: 'pagerig', version: pkg.version });
const port = Number(process.env.BB_PORT || 17321);

let bridge = null;
let startupError = null;

try {
  bridge = await startBridge({ port });
} catch (error) {
  startupError = error;
  console.error(`[pagerig] bridge failed to start (${error.code || 'BRIDGE_START_FAILED'}): ${error.message}`);
  if (error.hint) console.error(`[pagerig] ${error.hint}`);
}

async function call(action, params = {}, timeoutMs) {
  if (startupError) throw startupError;
  if (!bridge) {
    const error = new Error('bridge_not_started');
    error.code = 'BRIDGE_NOT_STARTED';
    error.hint = 'PageRig bridge 未启动。';
    throw error;
  }
  return bridge.call(action, params, timeoutMs);
}

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(error) {
  const payload = { ok: false, error: String(error?.message || error) };
  if (error?.code) payload.errorCode = error.code;
  if (error?.hint) payload.hint = error.hint;
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function tool(name, config, handler) {
  server.registerTool(name, config, async (args) => {
    try {
      return await handler(args || {});
    } catch (error) {
      return fail(error);
    }
  });
}

const tabId = z.number().int().optional().describe('Chrome tab id; defaults to the bound tab or the focused tab.');

tool(
  'browser_snapshot',
  {
    description:
      'Read the current page: url, title, visible text and interactive elements with stable refs (r1, r2...). ' +
      'Refs are valid until the next snapshot.',
    inputSchema: { maxElements: z.number().int().min(10).max(500).optional(), tabId },
  },
  (args) => call('snapshot', args).then(ok),
);

tool(
  'browser_eval',
  {
    description:
      'Execute JavaScript in the page MAIN world (can read window.* globals such as app state) and return the JSON result. ' +
      'Wrap expressions in parentheses when needed.',
    inputSchema: { code: z.string(), tabId },
  },
  (args) => call('eval', args).then(ok),
);

tool(
  'browser_network',
  {
    description:
      'Read captured requests incrementally. Pass the returned cursor back to get only new or updated entries. ' +
      'Headers come from webRequest, response bodies from a page hook. Response bodies are previewed to 4KB by default; ' +
      'pass raw=true for the full body (can be hundreds of KB).',
    inputSchema: {
      cursor: z.number().int().optional(),
      filter: z.string().optional().describe('Substring matched against the URL.'),
      method: z.string().optional().describe('Case-insensitive HTTP method filter.'),
      limit: z.number().int().min(1).max(500).optional(),
      clear: z.boolean().optional(),
      tabId,
      raw: z.boolean().optional(),
    },
  },
  (args) => call('network', { ...args, ...(args.raw ? { bodyLimit: 2000000 } : {}) }).then(ok),
);

tool(
  'browser_console',
  {
    description: 'Read captured console output and uncaught errors incrementally (cursor-based).',
    inputSchema: {
      cursor: z.number().int().optional(),
      filter: z.string().optional(),
      clear: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
  },
  (args) => call('console', args).then(ok),
);

tool(
  'browser_click',
  {
    description:
      'Click an element by ref from browser_snapshot or by CSS selector. Uses a real CDP mouse event, with a synthetic fallback.',
    inputSchema: {
      ref: z.string().optional(),
      selector: z.string().optional(),
      double: z.boolean().optional().describe('Double click (two clicks with clickCount 1 then 2).'),
      button: z.enum(['left', 'right', 'middle']).optional(),
      tabId,
    },
  },
  (args) => call('click', args).then(ok),
);

tool(
  'browser_status',
  {
    description:
      'Report the bridge state, bound tab, capture counters and extension connectivity. ' +
      'Works even before the extension connects, and reports PORT_IN_USE when another MCP server owns the port.',
    inputSchema: {},
  },
  async () => {
    const local = bridge
      ? await bridge.status()
      : {
          connected: false,
          everConnected: false,
          extensionVersion: null,
          host: null,
          port,
          role: 'none',
          pending: 0,
          uptimeMs: 0,
        };
    let extension = null;
    if (bridge && local.connected) {
      extension = await bridge.call('status').catch(() => null);
    }
    return ok({
      ...local,
      ...(extension || {}),
      startupError: startupError
        ? {
            code: startupError.code || 'BRIDGE_START_FAILED',
            message: String(startupError.message || startupError),
            hint: startupError.hint,
          }
        : null,
    });
  },
);

tool(
  'browser_type',
  {
    description:
      'Type text into the focused element, or focus ref/selector first. Uses real CDP input; clears the field by default.',
    inputSchema: {
      text: z.string(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      clear: z.boolean().optional(),
      tabId,
    },
  },
  (args) => call('type', args).then(ok),
);

tool(
  'browser_key',
  {
    description: 'Press one key: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, or a single character.',
    inputSchema: { key: z.string(), tabId },
  },
  (args) => call('key', args).then(ok),
);

tool(
  'browser_hover',
  {
    description: 'Hover ref/selector via CDP mouse movement, or synthetic mouseover/mouseenter fallback.',
    inputSchema: { ref: z.string().optional(), selector: z.string().optional(), tabId },
  },
  (args) => call('hover', args).then(ok),
);

tool(
  'browser_scroll',
  {
    description: 'Scroll an element into view or scroll the window; changes viewport and may fire scroll listeners.',
    inputSchema: {
      ref: z.string().optional(),
      selector: z.string().optional(),
      dy: z.number().optional(),
      dx: z.number().optional(),
      align: z.enum(['start', 'center', 'end']).optional(),
      to: z.enum(['top', 'bottom']).optional(),
      smooth: z.boolean().optional(),
      tabId,
    },
  },
  (args) => call('scroll', args).then(ok),
);

tool(
  'browser_select',
  {
    description: 'Select a value or exact visible label in a <select> and dispatch input/change events.',
    inputSchema: {
      ref: z.string().optional(),
      selector: z.string().optional(),
      value: z.string().optional(),
      label: z.string().optional(),
      tabId,
    },
  },
  (args) => call('select', args).then(ok),
);

tool(
  'browser_check',
  {
    description: 'Set a checkbox or radio to checked/unchecked with a native click when the state changes.',
    inputSchema: {
      ref: z.string().optional(),
      selector: z.string().optional(),
      checked: z.boolean().optional(),
      tabId,
    },
  },
  (args) => call('check', args).then(ok),
);

tool(
  'browser_text',
  {
    description: 'Read page or element visible text with repeated blank lines collapsed.',
    inputSchema: {
      ref: z.string().optional(),
      selector: z.string().optional(),
      max: z.number().int().min(1).max(200000).optional(),
      tabId,
    },
  },
  (args) => call('text', args).then(ok),
);

tool(
  'browser_dom',
  {
    description: "Read outerHTML or innerHTML for an element; defaults to the document's root element.",
    inputSchema: {
      ref: z.string().optional(),
      selector: z.string().optional(),
      mode: z.enum(['outer', 'inner']).optional(),
      max: z.number().int().min(1).max(200000).optional(),
      tabId,
    },
  },
  (args) => call('dom', args).then(ok),
);

tool(
  'browser_history',
  {
    description: 'Navigate tab history back/forward or reload it, then wait for the load event.',
    inputSchema: {
      op: z.enum(['back', 'forward', 'reload']),
      timeoutMs: z.number().int().optional(),
      tabId,
    },
  },
  (args) => call('history', args).then(ok),
);

tool(
  'browser_cookies',
  {
    description: 'Read cookies for an optional domain or URL, including HttpOnly cookies.',
    inputSchema: { domain: z.string().optional(), url: z.string().optional() },
  },
  (args) => call('cookies', args).then(ok),
);

tool(
  'browser_upload',
  {
    description: 'Attach local files to an <input type="file"> through CDP without opening the native picker.',
    inputSchema: {
      selector: z.string(),
      files: z.array(z.string()).min(1),
      tabId,
    },
  },
  (args) => call('upload', args).then(ok),
);

tool(
  'browser_screenshot',
  {
    description:
      'Capture a PNG. Returns image content (viewport by default). Pass fullPage for the whole document, ' +
      'or savePath to write the file and avoid a large inline payload.',
    inputSchema: { fullPage: z.boolean().optional(), savePath: z.string().optional(), tabId },
  },
  async (args) => {
    const result = await call('screenshot', { fullPage: Boolean(args.fullPage), tabId: args.tabId });
    if (args.savePath) {
      await writeFile(args.savePath, Buffer.from(result.data, 'base64'));
      return ok({ saved: args.savePath, fullPage: result.fullPage, tabId: result.tabId });
    }
    if (result.data.length > 2_000_000) {
      return ok({
        tabId: result.tabId,
        fullPage: result.fullPage,
        note: 'image too large for inline content; pass savePath to write it to disk',
        base64Length: result.data.length,
      });
    }
    return { content: [{ type: 'image', data: result.data, mimeType: 'image/png' }] };
  },
);

tool(
  'browser_navigate',
  {
    description: 'Navigate the bound/focused tab to an http(s) URL and wait for load completion.',
    inputSchema: { url: z.string(), timeoutMs: z.number().int().optional(), tabId },
  },
  (args) => call('navigate', args).then(ok),
);

tool(
  'browser_wait',
  {
    description:
      'Wait until a condition holds: kind=selector (CSS present), kind=text (body text contains), ' +
      'kind=xhr (a captured request URL contains the value), kind=idle (DOM stops growing) or ' +
      'kind=networkidle (no new captured request for quietMs).',
    inputSchema: {
      kind: z.enum(['selector', 'text', 'xhr', 'idle', 'networkidle']),
      value: z.string().default(''),
      timeoutMs: z.number().int().min(100).max(120000).optional(),
      quietMs: z.number().int().min(100).max(10000).optional(),
      tabId,
    },
  },
  (args) => call('wait', args).then(ok),
);

tool(
  'browser_tabs',
  {
    description: 'List tabs, open a new tab, select one (also binds it), or close one.',
    inputSchema: {
      op: z.enum(['list', 'new', 'select', 'close']),
      tabId: z.number().int().optional(),
      url: z.string().optional(),
    },
  },
  (args) => call('tabs', args).then(ok),
);

tool(
  'browser_bind',
  {
    description: 'Bind subsequent commands to a tab (defaults to the currently focused tab).',
    inputSchema: { tabId: z.number().int().optional() },
  },
  (args) => call('bind', args).then(ok),
);

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await server.close();
  } catch {}
  try {
    await bridge?.close();
  } catch {}
  setTimeout(() => process.exit(0), 50);
}

// StdioServerTransport does not watch stdin for EOF. Without these handlers the
// process can outlive its MCP client and keep the loopback port occupied.
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const transport = new StdioServerTransport();
transport.onclose = shutdown;
await server.connect(transport);
