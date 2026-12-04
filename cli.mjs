#!/usr/bin/env node
/**
 * bb — thin CLI over the PageRig daemon.
 *
 * All commands print one JSON document on stdout.
 */
import { writeFile } from 'node:fs/promises';
import { call, health } from './lib/client.mjs';
import { ensureDaemon, pidFile, probe, readPid, stopDaemon } from './lib/daemonctl.mjs';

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

function targetParams(flags) {
  return {
    ...(flags.ref ? { ref: String(flags.ref) } : {}),
    ...(flags.selector ? { selector: String(flags.selector) } : {}),
  };
}

/** `r3` is a snapshot ref; anything else is treated as a CSS selector. */
function positionalTarget(target) {
  if (!target) return {};
  return /^r\d+$/.test(target) ? { ref: target } : { selector: target };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);

  switch (command) {
    case 'health':
      return health();
    case 'daemon': {
      // Daemon lifecycle, not browser state: `status` is the browser command.
      const op = positional[0] || 'status';
      if (op === 'start') return ensureDaemon();
      if (op === 'stop') return stopDaemon();
      if (op === 'restart') {
        const stopped = await stopDaemon();
        return { ...(await ensureDaemon()), stopped: stopped.stopped };
      }
      if (op !== 'status') throw new Error('usage: bb daemon <start|stop|restart|status>');
      const state = await probe();
      return {
        running: Boolean(state?.ok),
        pid: readPid(),
        pidFile: pidFile(),
        health: state,
      };
    }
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
        ...(flags.method ? { method: flags.method } : {}),
        ...(flags.clear ? { clear: true } : {}),
        ...(flags.limit ? { limit: Number(flags.limit) } : {}),
        ...(flags.raw ? { bodyLimit: 2000000 } : {}),
        ...(flags.bodyLimit ? { bodyLimit: Number(flags.bodyLimit) } : {}),
      });
    case 'console':
      return call('console', {
        ...tabParams(flags),
        ...(flags.clear ? { clear: true } : {}),
        ...(flags.cursor ? { cursor: Number(flags.cursor) } : {}),
        ...(flags.filter ? { filter: flags.filter } : {}),
      });
    case 'click': {
      const target = positional[0];
      if (!target && !flags.ref && !flags.selector) throw new Error('usage: bb click <ref|selector> [--double] [--button left|right|middle]');
      const params = { ...tabParams(flags), ...targetParams(flags) };
      if (target) {
        if (/^r\d+$/.test(target)) params.ref = target;
        else params.selector = target;
      }
      if (flags.double) params.double = true;
      if (flags.button) params.button = String(flags.button);
      return call('click', params);
    }
    case 'hover': {
      const target = positional[0];
      if (!target && !flags.ref && !flags.selector) throw new Error('usage: bb hover <ref|selector> | --ref rN | --selector S');
      const params = target && /^r\d+$/.test(target) ? { ref: target } : target ? { selector: target } : {};
      return call('hover', { ...params, ...targetParams(flags), ...tabParams(flags) });
    }
    case 'scroll': {
      const params = { ...targetParams(flags), ...positionalTarget(positional[0]) };
      if (flags.dy) params.dy = Number(flags.dy);
      if (flags.dx) params.dx = Number(flags.dx);
      if (flags.align) params.align = flags.align;
      if (flags.to) params.to = flags.to;
      if (flags.smooth) params.smooth = true;
      return call('scroll', { ...params, ...tabParams(flags) });
    }
    case 'select': {
      const params = { ...targetParams(flags), ...positionalTarget(positional[0]) };
      if (!params.ref && !params.selector) throw new Error('usage: bb select <ref|selector> --value a | --label "B"');
      if (flags.value) params.value = String(flags.value);
      if (flags.label) params.label = String(flags.label);
      return call('select', { ...params, ...tabParams(flags) });
    }
    case 'check': {
      const params = { ...targetParams(flags), ...positionalTarget(positional[0]) };
      if (!params.ref && !params.selector) throw new Error('usage: bb check <ref|selector> [--off]');
      params.checked = !flags.off;
      return call('check', { ...params, ...tabParams(flags) });
    }
    case 'text': {
      const params = { ...targetParams(flags), ...positionalTarget(positional[0]) };
      if (flags.max) params.max = Number(flags.max);
      return call('text', { ...params, ...tabParams(flags) });
    }
    case 'dom': {
      const params = { ...targetParams(flags), ...positionalTarget(positional[0]) };
      if (flags.inner) params.mode = 'inner';
      if (flags.max) params.max = Number(flags.max);
      return call('dom', { ...params, ...tabParams(flags) });
    }
    case 'history': {
      const op = positional[0];
      if (!['back', 'forward', 'reload'].includes(op)) throw new Error('usage: bb history back|forward|reload');
      return call('history', { op, ...tabParams(flags) });
    }
    case 'type': {
      const text = positional.join(' ');
      const params = { text, ...targetParams(flags), ...tabParams(flags) };
      if (flags.append) params.clear = false;
      if (flags.delay) params.delayMs = Number(flags.delay);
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
      else if (flags.networkidle) Object.assign(params, { kind: 'networkidle', value: '' });
      else throw new Error('usage: bb wait --selector X | --text Y | --xhr Z');
      if (flags.timeout) params.timeoutMs = Number(flags.timeout);
      if (flags.quietMs) params.quietMs = Number(flags.quietMs);
      return call('wait', params);
    }
    default:
      console.error(
        [
          'bb <command>',
          '  daemon [start|stop|restart|status]',
          '  health | status | tabs [list|new|select|close]',
          '  open <url> | bind [tabId] | reload   （reload 重载扩展，改完 extension/ 免手动刷新）',
          '  cookies [--domain .goofish.com] [--url <url>]',
          '  snapshot [--max N] [--tab ID]',
          '  eval "<code>"',
          '  net [--cursor N] [--filter S] [--limit N] [--raw]',
          '  net --clear',
          '  console [--cursor N] [--filter S]',
          '  console --clear',
          '  click <ref|selector>',
          '  click <ref|selector> [--double] [--button left|right|middle]',
          '  hover <ref|selector> | --ref rN | --selector S',
          '  scroll [--ref rN | --selector S] [--dy N] [--dx N] [--to top|bottom] [--smooth]',
          '  select <ref|selector> [--value V | --label L]',
          '  check <ref|selector> [--off]',
          '  text [--ref rN | --selector S] [--max N]',
          '  dom [--inner] [--ref rN | --selector S] [--max N]',
          '  history back|forward|reload',
          '  type <text> [--ref rN | --selector S] [--append]',
          '  key <Enter|Tab|Escape|Backspace|ArrowUp|...>',
          '  upload <selector> <file...>',
          '  shot [--full] [-o out.png]',
          '  wait --selector X | --text Y | --xhr Z [--timeout ms]',
          '  wait --networkidle [--timeout ms] [--quietMs ms]',
          '',
          'Daemon: BB_HOST, BB_PORT, BB_TOKEN, BB_TIMEOUT, BB_WAIT_EXT. MCP: node mcp-server.mjs.',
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
