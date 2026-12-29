import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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

test("refuse default data directories, channel profiles and their descendants", () => {
  const win = { LOCALAPPDATA: "C:/Local" };
  const linux = { HOME: "/home/demo", CHROME_CONFIG_HOME: "/test/config", XDG_CONFIG_HOME: "/test/xdg" };
  for (const [platform, env, dir] of [
    ["win32", win, "C:/Local/Google/Chrome/User Data/Default"],
    ["win32", win, "c:/local/Google/Chrome Beta/User Data/Profile 2"],
    ["win32", win, "C:/Local/Chromium/User Data"],
    ["darwin", { HOME: "/Users/demo" }, "/Users/demo/Library/Application Support/Google/Chrome"],
    ["darwin", { HOME: "/Users/demo" }, "/Users/demo/Library/Application Support/chromium/Default"],
    ["linux", linux, "/home/demo/.config/google-chrome"],
    ["linux", linux, "/home/demo/.config/chromium/Default"],
    ["linux", linux, "/test/config/google-chrome-beta/temp/../Default"],
    ["linux", linux, "/test/xdg/google-chrome-unstable"],
    ["linux", { ...linux, CHROME_USER_DATA_DIR: "/custom" }, "/custom/Profile 3"],
  ]) {
    assert.throws(() => resolveConfig({
      platform, env: { ...env, CHROME_MCP_PROFILE_DIR: dir }, argv: [],
    }), /default Chrome User Data/, dir);
  }
  const distinct = "/home/demo/.config/google-chrome-agent";
  assert.equal(resolveConfig({
    platform: "linux", env: { ...linux, CHROME_MCP_PROFILE_DIR: distinct },
  }).profileDir, distinct);
  assert.equal(resolveConfig({ platform: "win32", env: win }).profileDir,
    "C:\\Local\\Google\\Chrome\\Agent-Chrome-Profile");
  assert.equal(
    resolveConfig({
      platform: "win32",
      env: { LOCALAPPDATA: "Q:\\NonExistentLocalAppData", CHROME_MCP_PROFILE_DIR: "C:\\Temp\\Agent-Profile" },
    }).profileDir,
    "C:\\Temp\\Agent-Profile",
  );
});

test("a profile below a link into normal browser data is rejected before creation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-test-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const data = process.platform === "win32" ? path.join(root, "Chromium", "User Data")
    : process.platform === "darwin" ? path.join(root, "Library", "Application Support", "Chromium")
    : path.join(root, ".config", "chromium");
  fs.mkdirSync(data, { recursive: true });
  const alias = path.join(root, "alias");
  fs.symlinkSync(data, alias, "junction");
  const profile = path.join(alias, "new");
  const env = { LOCALAPPDATA: root, HOME: root, CHROME_MCP_PROFILE_DIR: profile };
  assert.throws(() => resolveConfig({ env }), /default Chrome User Data/);
  assert.equal(fs.existsSync(profile), false);
});

test("initial URL cannot be used as an extra browser switch", () => {
  for (const initialUrl of ["--no-first-run", "  -flag", "about:blank\0tail"]) {
    const env = { HOME: "/home/demo", CHROME_MCP_INITIAL_URL: initialUrl };
    assert.throws(() => resolveConfig({ env, platform: "linux" }), /CHROME_MCP_INITIAL_URL/);
    assert.throws(() => buildChromeArgs({ profileDir: "/tmp/p", port: 9223, initialUrl }),
      /CHROME_MCP_INITIAL_URL/);
  }
  assert.equal(buildChromeArgs({ profileDir: "/tmp/p", port: 9223 }).at(-1), "about:blank");
});

test("the command still runs through a linked installation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-test-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const link = path.join(root, "linked");
  const install = path.join(root, "install");
  fs.mkdirSync(install);
  fs.copyFileSync(fileURLToPath(new URL("../launch-chrome-mcp.mjs", import.meta.url)),
    path.join(install, "launch-chrome-mcp.mjs"));
  fs.symlinkSync(install, link, "junction");
  const result = spawnSync(process.execPath, [path.join(link, "launch-chrome-mcp.mjs"), "--check-browser-only"],
    { env: { ...process.env, CHROME_MCP_PORT: "invalid" }, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid CHROME_MCP_PORT/);
  assert.equal(result.stdout, "");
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

test("probeCdp rejects endpoints outside the expected browser on the requested port", async () => {
  let response = "";
  const server = http.createServer((req, res) => res.end(response));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = server.address().port;
    for (const url of [
      `ws://example.org:${port}/devtools/browser/abc`,
      `ws://127.0.0.1:${port + 1}/devtools/browser/abc`,
      `ws://127.0.0.1:${port}/devtools/page/abc`,
      `ws://127.0.0.1:${port}/devtools/browser/abc?query`,
    ]) {
      response = JSON.stringify({ webSocketDebuggerUrl: url });
      assert.equal(await probeCdp(port, 1000), null);
    }
    response = "{";
    assert.equal(await probeCdp(port, 1000), null);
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
