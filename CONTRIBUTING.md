# Contributing

1. Keep `launch-chrome-mcp.mjs` zero-dependency Node.js 20+ ESM.
2. Never write diagnostic output to `stdout` in MCP mode (stderr only).
3. Run `npm test` (`node --test tests/*.test.mjs`) before opening a pull request.
