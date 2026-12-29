#!/usr/bin/env node
// Launch or attach to a dedicated visible Chrome profile on 127.0.0.1:<port>,
// then run chrome-devtools-mcp over stdio. Never writes non-JSON logs to stdout
// in MCP mode; all diagnostics go to stderr.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_PORT = 9223;
const DEFAULT_INITIAL_URL = "about:blank";
const DEFAULT_PROFILE_FOLDER = "Agent-Chrome-Profile";
const PROBE_TIMEOUT_MS = 800;
const POLL_INTERVAL_MS = 250;
const LAUNCH_TIMEOUT_MS = 20_000;
const STALE_LOCK_MS = 25_000;

export function parsePort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_PORT;
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid CHROME_MCP_PORT: "${str}" (expected integer 1024-65535)`);
  }
  const port = Number(str);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid CHROME_MCP_PORT: ${port} (expected integer 1024-65535)`);
  }
  return port;
}

export function candidateChromePaths(env = process.env, platform = process.platform) {
  const candidates = [];
  if (env.CHROME_MCP_CHROME_BIN && env.CHROME_MCP_CHROME_BIN.trim()) {
    candidates.push(env.CHROME_MCP_CHROME_BIN.trim());
  }
  if (platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    );
    if (env.LOCALAPPDATA) {
      candidates.push(path.win32.join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"));
    }
  } else if (platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  return candidates;
}

export function findChromeBinary(env = process.env, existsSync = fs.existsSync, platform = process.platform) {
  if (env.CHROME_MCP_CHROME_BIN && env.CHROME_MCP_CHROME_BIN.trim()) {
    const override = env.CHROME_MCP_CHROME_BIN.trim();
    if (!existsSync(override)) {
      throw new Error(`CHROME_MCP_CHROME_BIN not found: ${override}`);
    }
    return override;
  }
  for (const candidate of candidateChromePaths(env, platform)) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "Google Chrome executable not found. Set CHROME_MCP_CHROME_BIN or install Chrome in a standard location.",
  );
}

export function resolveMcpBin({
  env = process.env,
  scriptDir = path.dirname(fileURLToPath(import.meta.url)),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  if (env.CHROME_MCP_BIN && env.CHROME_MCP_BIN.trim()) {
    const override = path.resolve(env.CHROME_MCP_BIN.trim());
    if (!existsSync(override)) {
      throw new Error(`CHROME_MCP_BIN not found: ${override}`);
    }
    return override;
  }
  const pkgDir = path.join(scriptDir, "node_modules", "chrome-devtools-mcp");
  const pkgPath = path.join(pkgDir, "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(`chrome-devtools-mcp package.json not found at ${pkgPath}`);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const relBin =
    typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["chrome-devtools-mcp"];
  if (!relBin) {
    throw new Error(`chrome-devtools-mcp bin entry missing in ${pkgPath}`);
  }
  const binPath = path.resolve(pkgDir, relBin);
  if (!existsSync(binPath)) {
    throw new Error(`chrome-devtools-mcp binary missing at ${binPath}`);
  }
  return binPath;
}

// See Chromium's docs/user_data_dir.md for the platform and channel defaults.
function browserDataRoots(env, platform) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || path.win32.join(env.USERPROFILE || os.homedir(), "AppData", "Local");
    return ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Dev", "Google/Chrome SxS",
      "Google/Chrome for Testing", "Chromium"].map((name) => path.win32.join(base, name, "User Data"));
  }
  const home = env.HOME || os.homedir();
  if (platform === "darwin") {
    return ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Dev", "Google/Chrome Canary",
      "Google/Chrome for Testing", "Chromium"].map((name) => path.posix.join(home, "Library/Application Support", name));
  }
  const roots = [env.CHROME_USER_DATA_DIR].filter(Boolean);
  const bases = new Set([path.posix.join(home, ".config"), env.XDG_CONFIG_HOME, env.CHROME_CONFIG_HOME]);
  for (const base of bases) {
    if (!base) continue;
    for (const name of ["google-chrome", "google-chrome-beta", "google-chrome-unstable",
      "google-chrome-canary", "google-chrome-for-testing", "chromium"]) {
      roots.push(path.posix.join(base, name));
    }
  }
  return roots;
}

// Resolve existing ancestors even when Chrome has yet to create the profile.
function canonicalPath(dir) {
  let current = path.resolve(dir);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      if (path.dirname(current) === current) {
        return path.join(current, ...rest);
      }
      rest.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
}

function checkProfile(profileDir, env, platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const normalize = (dir) => platform === "linux" ? dir : dir.toLowerCase();
  const inside = (parent, child) => {
    const relative = paths.relative(normalize(parent), normalize(child));
    return relative !== ".." && !relative.startsWith(".." + paths.sep) && !paths.isAbsolute(relative);
  };
  const local = platform === process.platform;
  const target = local ? canonicalPath(profileDir) : profileDir;
  if (target === paths.parse(target).root) throw new Error("Cannot use a root directory as a profile.");
  for (const dir of browserDataRoots(env, platform)) {
    if (inside(dir, profileDir) || (local && inside(canonicalPath(dir), target))) {
      throw new Error("Cannot use the default Chrome User Data directory or a profile inside it.");
    }
  }
}

function checkedInitialUrl(value) {
  const url = value.trim() || DEFAULT_INITIAL_URL;
  if (url.startsWith("-") || url.includes("\0")) {
    throw new Error("CHROME_MCP_INITIAL_URL must be a URL, not a Chrome option.");
  }
  return url;
}

export function resolveConfig({
  env = process.env,
  argv = process.argv.slice(2),
  scriptDir = path.dirname(fileURLToPath(import.meta.url)),
  platform = process.platform,
} = {}) {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const ensureBrowserOnly = argv.includes("--ensure-browser-only");
  const checkBrowserOnly = argv.includes("--check-browser-only");
  const port = parsePort(env.CHROME_MCP_PORT);
  const override = env.CHROME_MCP_PROFILE_DIR?.trim();
  const defaultBase =
    platform === "win32"
      ? env.LOCALAPPDATA?.trim()
      : (env.XDG_CONFIG_HOME?.trim() || (env.HOME ? pathImpl.join(env.HOME, ".config") : ""));
  const base = override || defaultBase;

  if (
    !base ||
    !pathImpl.isAbsolute(base) ||
    pathImpl.resolve(base) === pathImpl.parse(base).root ||
    (platform === "win32" && !/^[a-z]:[\\/]/i.test(base))
  ) {
    throw new Error("CHROME_MCP_PROFILE_DIR (or LOCALAPPDATA / HOME) must be an absolute, non-root local path.");
  }

  const chromeRoot =
    platform === "win32" && env.LOCALAPPDATA?.trim()
      ? pathImpl.join(env.LOCALAPPDATA.trim(), "Google", "Chrome")
      : null;
  const profileDir = override
    ? pathImpl.resolve(override)
    : chromeRoot
      ? pathImpl.join(chromeRoot, DEFAULT_PROFILE_FOLDER)
      : pathImpl.join(pathImpl.resolve(base), DEFAULT_PROFILE_FOLDER);

  checkProfile(profileDir, env, platform);
  const initialUrl = checkedInitialUrl(env.CHROME_MCP_INITIAL_URL || "");
  const taskName = env.CHROME_MCP_TASK_NAME ? env.CHROME_MCP_TASK_NAME.trim() : "";

  return { ensureBrowserOnly, checkBrowserOnly, port, profileDir, initialUrl, taskName, scriptDir, env, platform };
}

export function buildChromeArgs({ profileDir, port, initialUrl = DEFAULT_INITIAL_URL }) {
  return [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    checkedInitialUrl(initialUrl),
  ];
}

export function buildMcpArgs({ mcpBin, port }) {
  return [
    mcpBin,
    `--browserUrl=http://127.0.0.1:${port}`,
    "--no-usage-statistics",
  ];
}

export function probeCdp(port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(info) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(info);
      req.destroy();
    }
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/json/version",
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          finish(null);
          return;
        }
        let body = "";
        res.on("error", () => finish(null));
        res.on("aborted", () => finish(null));
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) {
            finish(null);
          }
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            const target = parsed.webSocketDebuggerUrl;
            const prefix = `ws://127.0.0.1:${port}/devtools/browser/`;
            finish(
              typeof target === "string" &&
                target.startsWith(prefix) &&
                /^[a-zA-Z0-9-]+$/.test(target.slice(prefix.length))
                ? parsed
                : null,
            );
          } catch {
            finish(null);
          }
        });
      },
    );
    req.on("error", () => finish(null));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryAcquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      try {
        const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (ageMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") {
          continue;
        }
      }
      return false;
    }
  }
  return false;
}

function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      process.stderr.write(`[chrome-mcp-launcher] Warning: could not remove lock ${lockPath}: ${err.message}\n`);
    }
  }
}

export function tryLaunchViaScheduledTask(taskName, runner = spawnSync, platform = process.platform) {
  if (!taskName || platform !== "win32") {
    return false;
  }
  const schtasks = path.win32.join(process.env.WINDIR || "C:\\Windows", "System32", "schtasks.exe");
  const res = runner(schtasks, ["/Run", "/TN", taskName], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 5000,
  });
  return res?.status === 0;
}

export async function ensureChrome(config) {
  const existing = await probeCdp(config.port);
  if (existing) {
    return existing;
  }

  fs.mkdirSync(config.profileDir, { recursive: true });
  const lockPath = `${config.profileDir}.launch.lock`;
  const ownsLock = tryAcquireLock(lockPath);

  try {
    if (ownsLock) {
      const recheck = await probeCdp(config.port);
      if (recheck) {
        return recheck;
      }
      const launchedByTask = tryLaunchViaScheduledTask(config.taskName, spawnSync, config.platform);
      if (launchedByTask) {
        process.stderr.write(
          `[chrome-mcp-launcher] Triggered scheduled task "${config.taskName}" for 127.0.0.1:${config.port}\n`,
        );
      } else {
        const chromeBin = findChromeBinary(config.env, fs.existsSync, config.platform);
        const chromeArgs = buildChromeArgs(config);
        process.stderr.write(
          `[chrome-mcp-launcher] Launching Chrome on 127.0.0.1:${config.port} with profile ${config.profileDir}\n`,
        );
        const chrome = spawn(chromeBin, chromeArgs, {
          detached: true,
          stdio: "ignore",
          windowsHide: false,
        });
        chrome.on("error", (err) => {
          process.stderr.write(`[chrome-mcp-launcher] Failed to spawn Chrome: ${err.message}\n`);
        });
        chrome.unref();
      }
    } else {
      process.stderr.write(
        `[chrome-mcp-launcher] Waiting for concurrent Chrome launch on 127.0.0.1:${config.port}\n`,
      );
    }

    const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const info = await probeCdp(config.port);
      if (info) {
        return info;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error(
      `Chrome did not expose CDP on http://127.0.0.1:${config.port}/json/version within ${LAUNCH_TIMEOUT_MS / 1000}s`,
    );
  } finally {
    if (ownsLock) {
      releaseLock(lockPath);
    }
  }
}

async function main() {
  const config = resolveConfig();
  if (config.checkBrowserOnly) {
    const ready = await probeCdp(config.port);
    process.stdout.write(ready ? "ready\n" : "unavailable\n");
    process.exitCode = ready ? 0 : 1;
    return;
  }
  const info = await ensureChrome(config);
  if (config.ensureBrowserOnly) {
    process.stdout.write(`${info.Browser || "Chrome"}\n`);
    return;
  }

  const mcpBin = resolveMcpBin({ env: config.env, scriptDir: config.scriptDir });
  const mcpArgs = buildMcpArgs({ mcpBin, port: config.port });
  const child = spawn(process.execPath, mcpArgs, {
    stdio: "inherit",
    windowsHide: true,
  });

  const forward = (signal) => {
    if (!child.killed) {
      child.kill(signal);
    }
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));

  child.on("error", (err) => {
    process.stderr.write(`[chrome-mcp-launcher] Failed to spawn MCP server: ${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

if (process.argv[1] && fs.existsSync(process.argv[1]) &&
    pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    process.stderr.write(`[chrome-mcp-launcher] ${err.message}\n`);
    process.exit(1);
  });
}
