# AGENTS.md

## Repository map

- `extension/`: Manifest V3 extension, page hooks, and popup.
- `lib/bridge.mjs`: loopback WebSocket bridge and in-process command dispatch.
- `mcp-server.mjs`: stdio MCP server; the only public entrypoint.
- `test/e2e.mjs`: real MCP server, extension, and Chrome integration test.
- `.github/workflows/`: `ci.yml` (check + source/binary e2e) and `release.yml` (extension zip, 5-platform binaries, npm, GitHub Release, MCP Registry on a `v*` tag).

## Common commands

```bash
node --check <file>
node mcp-server.mjs          # stdio MCP server; normally launched by an MCP client
npm test
npm run build                # optional single binary via Bun
BB_BINARY=dist/pagerig npm test  # run the e2e suite against the binary
```

Use `CHROME_PATH` to point `npm test` at Chrome for Testing. The test starts an
isolated fixture server, one MCP server, and Chrome on private ports.

## Conventions

- Pure ESM; no build step is required to run from source. The Bun build is an
  optional single-file binary.
- JavaScript uses two-space indentation, single quotes, and semicolons.
- Code comments are English; extension popup UI text is Chinese.
- Preserve existing bridge action names and result fields for compatibility.
- The bridge is loopback-only. The only network surface is the extension
  WebSocket on `BB_PORT`; do not add an HTTP command endpoint.
- MCP stdout is the protocol channel. All logs must go to stderr; never use
  `console.log` in `mcp-server.mjs` or `lib/bridge.mjs`.
- The MCP server owns the bridge lifecycle. Close the bridge on stdin EOF and
  on SIGINT/SIGTERM so the port is released.
- The first MCP process is the bridge leader and owns `BB_PORT`; later
  processes join as followers through the loopback `/proxy` endpoint. Only
  report `PORT_IN_USE` when no leader can be reached.
- Serialize `chrome.debugger` attach/detach across commands, and never attach
  to `chrome://` or extension pages.
- Keep capture buffers bounded; see the resource limits in README.
- After editing files in `extension/`, reload the unpacked extension manually.
- Do not commit generated test artifacts, `dist/`, or fixture/profile state.

## Before submitting

1. Run `node --check` on every changed `.js`/`.mjs` file.
2. Run `npm test` when browser-facing behavior changes.
3. Run `npm run build` and `BB_BINARY=dist/pagerig npm test` when the binary
   entry or bridge lifecycle changes.
4. Run `npm run version:check` and `npm pack --dry-run` when packaging metadata
   changes.
5. Review `git diff` for unrelated churn and secret material. Never commit
   `NPM_TOKEN` or any other credential.
