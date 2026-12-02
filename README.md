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
npm run daemon
```

Load `extension/` from `chrome://extensions` with Developer mode enabled.
Reload the unpacked extension after changing files under `extension/`.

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
`BB_HOST` and `BB_PORT` when running an isolated instance.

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
