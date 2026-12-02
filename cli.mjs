#!/usr/bin/env node
/**
 * bb — thin CLI over the PageRig daemon.
 *
 * All commands print one JSON document on stdout.
 */
import { writeFile } from 'node:fs/promises';
import { call, health } from './lib/client.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [rawKey, inlineValue] = arg.slice(2).split('=');
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (inlineValue !== undefined) {
      flags[key] = inlineValue;
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function tabParams(flags) {
  const params = {};
  if (flags.tab !== undefined) params.tabId = Number(flags.tab);
  return params;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);

  switch (command) {
    case 'health':
      return health();
    case 'status':
      return call('status');
    case 'tabs': {
      const op = positional[0] || 'list';
      const params = { op };
      if (flags.tab) params.tabId = Number(flags.tab);
      if (flags.url) params.url = flags.url;
      return call('tabs', { ...params, ...tabParams(flags) });
    }
    case 'open':
      if (!positional[0]) throw new Error('usage: bb open <url>');
      return call('navigate', { url: positional[0], ...tabParams(flags) });
    case 'bind':
      return call('bind', positional[0] ? { tabId: Number(positional[0]) } : {});
    case 'reload':
      return call('reload');
    case 'cookies':
      return call('cookies', {
        ...(flags.domain ? { domain: flags.domain } : {}),
        ...(flags.url ? { url: flags.url } : {}),
      });
    case 'snapshot':
      return call('snapshot', {
        ...tabParams(flags),
        ...(flags.max ? { maxElements: Number(flags.max) } : {}),
      });
    case 'eval':
      if (!positional.length) throw new Error('usage: bb eval "<code>"');
      return call('eval', { code: positional.join(' '), ...tabParams(flags) });
    case 'net':
      return call('network', {
        ...tabParams(flags),
        ...(flags.cursor ? { cursor: Number(flags.cursor) } : {}),
        ...(flags.filter ? { filter: flags.filter } : {}),
        ...(flags.limit ? { limit: Number(flags.limit) } : {}),
        ...(flags.raw ? { bodyLimit: 2000000 } : {}),
        ...(flags.bodyLimit ? { bodyLimit: Number(flags.bodyLimit) } : {}),
      });
    case 'console':
      return call('console', {
        ...tabParams(flags),
        ...(flags.cursor ? { cursor: Number(flags.cursor) } : {}),
        ...(flags.filter ? { filter: flags.filter } : {}),
      });
    case 'click': {
      const target = positional[0];
      if (!target) throw new Error('usage: bb click <ref|selector>');
      const params = { ...tabParams(flags) };
      if (/^r\d+$/.test(target)) params.ref = target;
      else params.selector = target;
      return call('click', params);
    }
    case 'type': {
      const text = positional.join(' ');
      const params = { text, ...tabParams(flags) };
      if (flags.ref) params.ref = flags.ref;
      if (flags.selector) params.selector = flags.selector;
      if (flags.append) params.clear = false;
      return call('type', params);
    }
    case 'key':
      if (!positional[0]) throw new Error('usage: bb key <Enter|Tab|Escape|...>');
      return call('key', { key: positional[0], ...tabParams(flags) });
    case 'upload': {
      const selector = positional[0];
      const files = positional.slice(1);
      if (!selector || !files.length) throw new Error('usage: bb upload <selector> <file...>');
      return call('upload', { selector, files, ...tabParams(flags) });
    }
    case 'shot': {
      const result = await call('screenshot', { fullPage: Boolean(flags.full), ...tabParams(flags) });
      if (flags.out) {
        await writeFile(flags.out, Buffer.from(result.data, 'base64'));
        return { ...result, data: `<written ${flags.out}>` };
      }
      return result;
    }
    case 'wait': {
      const params = { ...tabParams(flags) };
      if (flags.selector) Object.assign(params, { kind: 'selector', value: flags.selector });
      else if (flags.text) Object.assign(params, { kind: 'text', value: flags.text });
      else if (flags.xhr) Object.assign(params, { kind: 'xhr', value: flags.xhr });
      else if (flags.idle) Object.assign(params, { kind: 'idle', value: '' });
      else throw new Error('usage: bb wait --selector X | --text Y | --xhr Z');
      if (flags.timeout) params.timeoutMs = Number(flags.timeout);
      return call('wait', params);
    }
    default:
      console.error(
        [
          'bb <command>',
          '  health | status | tabs [list|new|select|close]',
          '  open <url> | bind [tabId] | reload',
          '  cookies [--domain .goofish.com] [--url <url>]',
          '  snapshot [--max N] [--tab ID]',
          '  eval "<code>"',
          '  net [--cursor N] [--filter S] [--limit N] [--raw]',
          '  console [--cursor N] [--filter S]',
          '  click <ref|selector>',
          '  type <text> [--ref rN | --selector S] [--append]',
          '  key <Enter|Tab|Escape|Backspace|ArrowUp|...>',
          '  upload <selector> <file...>',
          '  shot [--full] [-o out.png]',
          '  wait --selector X | --text Y | --xhr Z [--timeout ms]',
        ].join('\n'),
      );
      process.exitCode = 1;
      return null;
  }
}

main()
  .then((result) => {
    if (result !== null) console.log(JSON.stringify(result, null, 2));
  })
  .catch((error) => {
    console.error(JSON.stringify({ ok: false, error: String(error.message || error), hint: error.hint }, null, 2));
    process.exitCode = 1;
  });
