#!/usr/bin/env node
/**
 * MCP server exposing the PageRig daemon to an agent.
 *
 * Transport: stdio. Requires the daemon (`npm run daemon`) and the extension
 * to be connected; every tool reports that as a readable error otherwise.
 */
import { writeFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { call } from './lib/client.mjs';

const server = new McpServer({ name: 'pagerig', version: '0.1.0' });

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
      limit: z.number().int().min(1).max(500).optional(),
      raw: z.boolean().optional(),
      tabId,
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
    inputSchema: { ref: z.string().optional(), selector: z.string().optional(), tabId },
  },
  (args) => call('click', args).then(ok),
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
      'kind=xhr (a captured request URL contains the value) or kind=idle (DOM stops growing).',
    inputSchema: {
      kind: z.enum(['selector', 'text', 'xhr', 'idle']),
      value: z.string().default(''),
      timeoutMs: z.number().int().min(100).max(120000).optional(),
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

await server.connect(new StdioServerTransport());
