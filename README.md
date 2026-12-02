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

```bash
node cli.mjs health
node cli.mjs snapshot
node cli.mjs eval "document.title"
node cli.mjs net --filter /api/
```

Run the MCP server with:

```bash
npm run mcp
```

## Origin

The initial implementation is derived from the browser bridge in the private
`WebReverse` repository. JavaScript reverse-engineering workflows are maintained
separately in `aipluginrig/skills/web-reverse-mcp`.
