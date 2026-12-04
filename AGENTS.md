# AGENTS.md

## Repository map

- `extension/`: Manifest V3 extension, page hooks, and popup.
- `daemon/server.mjs`: loopback HTTP/daemon and extension WebSocket endpoint.
- `lib/client.mjs`: HTTP client shared by CLI and MCP.
- `cli.mjs`: JSON command-line interface.
- `mcp-server.mjs`: stdio MCP adapter.
- `test/e2e.mjs`: real daemon, extension, and Chrome integration test.
- `.github/workflows/`: `ci.yml` (syntax + manifest + e2e on Chrome for Testing) and `release.yml` (zip the extension on a `v*` tag).

## Common commands

```bash
node --check <file>
node cli.mjs health          # spawns the daemon on demand
node cli.mjs daemon status   # process lifecycle, not browser state
npm test
```

Use `CHROME_PATH` to point `npm test` at Chrome for Testing. The test starts an
isolated fixture server and daemon on private ports.

## Conventions

- Pure ESM; no build step and no new runtime dependencies.
- JavaScript uses two-space indentation, single quotes, and semicolons.
- Code comments are English; extension popup UI text is Chinese.
- Preserve existing daemon action names and result fields for compatibility.
- After editing files in `extension/`, reload the unpacked extension manually.
- Keep daemon access loopback-only and preserve the `x-bridge` header contract.
- Clients autostart the daemon (`lib/daemonctl.mjs`); keep `npm test` on `BB_NO_AUTOSTART=1` so the test owns its own instance.
- Do not commit generated test artifacts or fixture/profile state.

## Before submitting

1. Run `node --check` on every changed `.js`/`.mjs` file.
2. Run `npm test` when browser-facing behavior changes.
3. Review `git diff` for unrelated churn and secret material.
