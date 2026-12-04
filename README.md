# PageRig

Personal Chrome browser-control extension and local agent bridge.

The project connects an agent to the user's already logged-in Chrome session:

```text
Agent / CLI / MCP
        |
        v
local daemon (127.0.0.1:17321)
        |
        v
Chrome MV3 extension
        |
        v
DOM, JavaScript, console, network, tabs, and trusted input
```

## Repository boundary

PageRig is the sole owner of the browser bridge implementation:

- Manifest V3 extension and page hooks in `extension/`
- localhost WebSocket/HTTP daemon in `daemon/`
- CLI and MCP adapters over the daemon
- browser integration tests in `test/`

Reverse-engineering workflows do not belong in this repository. They live in
[`aipluginrig/skills/web-reverse-mcp`](https://github.com/hxhy00/aipluginrig/tree/main/skills/web-reverse-mcp)
and use their own controlled browser runtime.

## Layout

- `extension/` - Manifest V3 extension and page hooks
- `daemon/` - localhost WebSocket/HTTP bridge
- `lib/` - daemon client shared by CLI and MCP
- `cli.mjs` - command-line interface
- `mcp-server.mjs` - stdio MCP server
- `test/` - browser integration tests

## Use

```bash
npm install
```

Load `extension/` from `chrome://extensions` with Developer mode enabled.
Reload the unpacked extension after changing files under `extension/`.

You do not need to start the daemon by hand. The first CLI/MCP command of a
session probes `/health` and spawns `daemon/server.mjs` in the background when
nothing is listening; the daemon exits again after `BB_IDLE_EXIT_MS` without an
extension connection or pending command. Manage it explicitly when needed:

```bash
node cli.mjs health
node cli.mjs snapshot
node cli.mjs eval "document.title"
node cli.mjs net --filter /api/
node cli.mjs console
node cli.mjs click r3
node cli.mjs type "keyword" --ref r1
node cli.mjs shot --full -o /tmp/page.png
```

The daemon listens on `127.0.0.1:17321` by default. Override it with
`BB_HOST` and `BB_PORT` when running an isolated instance; clients resolve the
same variables, so an autostarted daemon follows the port you point at.

## Command reference

All CLI commands print one JSON document. `--tab ID` selects a target tab where
applicable.

| Command | Arguments |
| --- | --- |
| `daemon [start|stop|restart|status]` | daemon process lifecycle (not browser state) |
| `health` | none |
| `status` | none |
| `tabs [list|new|select|close]` | `--tab ID`, `--url URL` |
| `open <url>` | optional `--tab ID` |
| `bind [tabId]` | none |
| `reload` | none |
| `cookies` | `--domain DOMAIN`, `--url URL` |
| `snapshot` | `--max N` |
| `eval "<code>"` | JavaScript source |
| `net` | `--cursor N`, `--filter S`, `--method GET`, `--clear`, `--limit N`, `--raw`, `--bodyLimit N` |
| `console` | `--cursor N`, `--filter S`, `--clear` |
| `click <ref|selector>` | `--double`, `--button left|right|middle` |
| `hover <ref|selector>` | `--ref rN`, `--selector S` |
| `scroll [<ref|selector>]` | `--ref rN`, `--selector S`, `--dy N`, `--dx N`, `--align start|center|end`, `--to top|bottom`, `--smooth` |
| `select <ref|selector>` | `--value V`, `--label LABEL` |
| `check <ref|selector>` | `--off` |
| `text [<ref|selector>]` | `--ref rN`, `--selector S`, `--max N` |
| `dom [<ref|selector>]` | `--inner`, `--ref rN`, `--selector S`, `--max N` |
| `history back|forward|reload` | optional `--tab ID` |
| `type <text>` | `--ref rN`, `--selector S`, `--append`, `--delay ms` |
| `key <key>` | `Enter`, `Tab`, `Escape`, arrow keys, or one character |
| `upload <selector> <file...>` | one or more local files |
| `shot` | `--full`, `-o out.png` |
| `wait` | `--selector S`, `--text T`, `--xhr URL`, `--idle`, `--networkidle`, `--timeout ms`, `--quietMs ms` |

Input commands prefer Chrome CDP. On hosts known to block CDP they use a
synthetic DOM fallback and return `method: synthetic`.

## MCP

Start the daemon first, then configure an MCP client to launch the stdio server:

```json
{
  "mcpServers": {
    "pagerig": {
      "command": "node",
      "args": ["<absolute-path-to-pagerig>/mcp-server.mjs"]
    }
  }
}
```

The MCP surface exposes browser navigation, snapshots, JavaScript evaluation,
network and console capture, trusted input, screenshots, and tab operations.

| Tool | Purpose |
| --- | --- |
| `browser_snapshot` | Read URL, title, text, elements and frame metadata. |
| `browser_eval` | Run JavaScript in MAIN world with isolated-world CSP fallback. |
| `browser_network` | Read or clear captured requests; filter by URL/method. |
| `browser_console` | Read or clear captured console output. |
| `browser_click` | CDP mouse click with synthetic fallback; supports buttons/double-click. |
| `browser_status` | Bound tab, capture counters and connectivity. |
| `browser_hover` | CDP mouse hover with synthetic fallback. |
| `browser_scroll` | Scroll to an element or a document position. |
| `browser_select` | Select a `<select>` option by value or visible label. |
| `browser_check` | Check/uncheck a checkbox or radio. |
| `browser_text` | Read visible text from an element or body. |
| `browser_dom` | Read outerHTML/innerHTML. |
| `browser_history` | Go back, forward, or reload. |
| `browser_cookies` | Read cookies, including HttpOnly cookies. |
| `browser_upload` | Attach files to a file input via CDP. |
| `browser_screenshot` | Capture viewport or full-page PNG. |
| `browser_navigate` | Open an HTTP(S) URL and wait for load. |
| `browser_wait` | Wait for selector, text, request, idle, or network idle. |
| `browser_tabs` | List, open, select, or close tabs. |
| `browser_bind` | Bind subsequent commands to a tab. |
| `browser_type` | Focus and type text; long text uses CDP bulk insert. |
| `browser_key` | Press a keyboard key. |

## Configuration

| Setting | Meaning | Default |
| --- | --- | --- |
| `BB_HOST` | Daemon bind host. | `127.0.0.1` |
| `BB_PORT` | Daemon HTTP/WebSocket port. | `17321` |
| `BB_TOKEN` | Optional shared token; clients send `x-bridge-token`. | unset |
| `BB_TIMEOUT` | Per-command daemon timeout. | `120000` |
| `BB_WAIT_EXT` | Max wait for a previously connected extension to wake. | `35000` |
| `BB_IDLE_EXIT_MS` | Exit after this long with no extension and no pending command; `0` keeps it running. | `900000` |
| `BB_NO_AUTOSTART` | `1` disables spawning the daemon from clients. | unset |
| Popup `daemon 地址` | Extension WebSocket URL, persisted in extension storage; `http(s)://` and a bare `host:port` are converted to `ws(s)://…/ext`. | `ws://127.0.0.1:17321/ext` |

If `BB_TOKEN` is set on the daemon, set the same value for CLI/MCP processes.
Cross-site preflight requests get `204` with no CORS headers, so browser pages
cannot call the daemon from another origin.

## Troubleshooting

- **Extension not connected:** verify the popup daemon URL and reload the
  unpacked extension from `chrome://extensions`; check that the daemon is
  running and `/health` reports `everConnected`.
- **CDP blocked domain:** PageRig avoids attaching to zhipin/weizhipin/kanzhun
  domains and falls back to synthetic events; debugger-only actions such as
  full-page screenshot or file upload are unavailable there.
- **Service worker asleep:** MV3 workers may terminate when idle. Page events
  and the extension alarm wake it; a command may wait briefly for reconnect.
- **Port in use:** stop the existing daemon or run another instance with
  `BB_PORT`; configure the popup URL and `BB_PORT` for clients.
- **npm cache permissions:** check `npm config get cache`; repair the cache
  owner or point `npm_config_cache` to a writable directory before `npm ci`.

## Permissions

The unpacked extension requests `debugger`, `webRequest`, `cookies`, `tabs`,
`scripting`, `storage`, `alarms`, and `<all_urls>`. It is a local personal tool,
not a Chrome Web Store package. The daemon binds to loopback only.

## Test

```bash
npm test
```

The end-to-end test launches a fixture page, an isolated daemon, and Chrome for
Testing with the unpacked extension. Override the browser with `CHROME_PATH`.

## Release

Push a `v*` tag to build `dist/pagerig-<tag>.zip` and attach it to the GitHub
release. Install the extracted directory with **Load unpacked**.

## Migration

The browser bridge was migrated out of the legacy
[`WebReverse`](https://github.com/hxhy00/WebReverse) repository. WebReverse is
kept only as a migration pointer; new browser-control work belongs here.
