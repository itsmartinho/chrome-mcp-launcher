import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  parsePort,
  resolveConfig,
  buildChromeArgs,
  buildMcpArgs,
  probeCdp,
  tryLaunchViaScheduledTask,
} from "../launch-chrome-mcp.mjs";

test("parsePort accepts defaults and valid ports, rejects invalid values", () => {
  assert.equal(parsePort(undefined), 9223);
  assert.equal(parsePort(""), 9223);
  assert.equal(parsePort("9333"), 9333);
  assert.throws(() => parsePort("80"), /Invalid CHROME_MCP_PORT/);
  assert.throws(() => parsePort("70000"), /Invalid CHROME_MCP_PORT/);
  assert.throws(() => parsePort("abc"), /Invalid CHROME_MCP_PORT/);
});

test("resolveConfig enforces non-default absolute profile path", () => {
  const cfg = resolveConfig({
    env: { CHROME_MCP_PROFILE_DIR: "/tmp/agent-chrome-profile", CHROME_MCP_PORT: "9229" },
    argv: ["--check-browser-only"],
    platform: "linux",
  });
  assert.equal(cfg.port, 9229);
  assert.equal(cfg.checkBrowserOnly, true);
  assert.match(cfg.profileDir, /agent-chrome-profile/);

  assert.throws(
    () =>
      resolveConfig({
        env: { CHROME_MCP_PROFILE_DIR: "relative/path" },
        argv: [],
        platform: "linux",
      }),
    /absolute/,
  );

  assert.throws(
    () =>
      resolveConfig({
        env: {
          LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
          CHROME_MCP_PROFILE_DIR: "C:\\Users\\demo\\AppData\\Local\\Google\\Chrome\\User Data",
        },
        argv: [],
        platform: "win32",
      }),
    /default Chrome User Data/,
  );
});

test("buildChromeArgs and buildMcpArgs enforce 127.0.0.1 loopback binding", () => {
  const cArgs = buildChromeArgs({ profileDir: "/tmp/p", port: 9223 });
  assert.ok(cArgs.includes("--remote-debugging-address=127.0.0.1"));
  assert.ok(cArgs.includes("--remote-debugging-port=9223"));
  const mArgs = buildMcpArgs({ mcpBin: "/opt/mcp.js", port: 9223 });
  assert.deepEqual(mArgs, [
    "/opt/mcp.js",
    "--browserUrl=http://127.0.0.1:9223",
    "--no-usage-statistics",
  ]);
});

test("probeCdp validates loopback WebSocket debugger URL", async () => {
  const server = http.createServer((req, res) => {
    const port = server.address().port;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        Browser: "Chrome/159.0.0.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc-123`,
      }),
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = server.address().port;
    const info = await probeCdp(port, 1000);
    assert.equal(info?.Browser, "Chrome/159.0.0.0");
  } finally {
    server.close();
  }
});

test("tryLaunchViaScheduledTask skips non-Windows and invokes schtasks on win32", () => {
  assert.equal(tryLaunchViaScheduledTask("AgentChrome", () => ({ status: 0 }), "linux"), false);
  assert.equal(tryLaunchViaScheduledTask("", () => ({ status: 0 }), "win32"), false);
  let called = null;
  const ok = tryLaunchViaScheduledTask(
    "AgentChrome",
    (cmd, args) => {
      called = { cmd, args };
      return { status: 0 };
    },
    "win32",
  );
  assert.equal(ok, true);
  assert.deepEqual(called.args, ["/Run", "/TN", "AgentChrome"]);
});
