// Shared daemon endpoint resolution. Kept in its own module so the CLI, MCP
// server and the autostart helper all agree on where the daemon lives.
export function base() {
  return process.env.BB_URL || `http://127.0.0.1:${process.env.BB_PORT || 17321}`;
}

export function daemonPort() {
  return Number(process.env.BB_PORT || 17321);
}
