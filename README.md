# chrome-mcp-launcher

Zero-dependency Node.js ESM launcher for [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp) that manages a **dedicated, loopback-only (`127.0.0.1`) visible Chrome profile** and survives **Windows Job Object session teardown**.

## Why?
1. **No blocking `--autoConnect` dialogs:** Chrome 144+ shows a modal "Allow remote debugging?" prompt on every new CDP connection to the default profile. Using a dedicated non-default `--user-data-dir` on `127.0.0.1:<port>` avoids repeated prompts and keeps your personal browser tabs isolated.
2. **Survives Windows Job Object teardown:** When an MCP host closes a stdio session on Windows, child processes spawned directly inside that Job Object are terminated — killing Chrome between agent sessions. Setting `CHROME_MCP_TASK_NAME` triggers a user-scope Windows Scheduled Task (`schtasks /Run /TN <name>`) so Chrome runs outside the MCP child Job Object.
3. **Pure stdio JSON-RPC:** All launcher diagnostics go strictly to `stderr`; `stdout` stays clean for MCP framing.
4. **Concurrent launch safety:** Uses an atomic lockfile with stale-lock recovery so parallel agent sessions wait for one Chrome launch instead of racing.

## Usage

```bash
# Check if the dedicated Chrome CDP endpoint is ready (exit 0 = ready, 1 = unavailable)
node launch-chrome-mcp.mjs --check-browser-only

# Ensure Chrome is running without starting chrome-devtools-mcp
node launch-chrome-mcp.mjs --ensure-browser-only

# Normal MCP stdio mode (launch/attach Chrome, then exec chrome-devtools-mcp)
node launch-chrome-mcp.mjs
```

## Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `CHROME_MCP_PORT` | `9223` | Loopback CDP port (`1024`–`65535`) |
| `CHROME_MCP_PROFILE_DIR` | `%LOCALAPPDATA%\Google\Chrome\Agent-Chrome-Profile` (Win) / `~/.config/Agent-Chrome-Profile` | Dedicated non-default profile path (refuses default `User Data`) |
| `CHROME_MCP_CHROME_BIN` | Auto-detected | Explicit Chrome/Chromium executable path |
| `CHROME_MCP_BIN` | `./node_modules/chrome-devtools-mcp/...` | Explicit `chrome-devtools-mcp` binary path |
| `CHROME_MCP_TASK_NAME` | *(unset)* | Optional Windows user Scheduled Task name to launch Chrome outside the MCP Job Object |
| `CHROME_MCP_INITIAL_URL` | `about:blank` | Initial tab URL on cold launch |

## Testing

```bash
npm test
```

## License

MIT — see [LICENSE](LICENSE).
