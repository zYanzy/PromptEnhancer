/**
 * Plugin-side auto-start for the CDP daemon.
 *
 * Antigravity launches the MCP server (`server.mjs`) whenever the plugin is used,
 * so that moment is the natural hook to make sure the composer chip has a live
 * sidecar. Idempotent and cheap: a `/health` probe first, then a detached spawn.
 *
 * Modes (env `PE_AUTOSTART`):
 *   (unset)  silent — spawn `node daemon.mjs` with no console window  [default]
 *   window   spawn `start-enhancer.cmd` minimized (what manual users see)
 *   off      never spawn (equivalent to `PE_NO_AUTOSTART=1`)
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const SERVICE = "prompt-enhancer";
const DEFAULT_PORT = 43117;
const PORT_TRIES = 8;

async function probe(port, timeoutMs = 400) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
    if (!res.ok) return null;
    const body = await res.json();
    return body && body.service === SERVICE ? body : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function candidatePorts(dataDir) {
  const ports = [];
  try {
    const hinted = Number(fs.readFileSync(path.join(dataDir, "daemon.port"), "utf8").trim());
    if (Number.isInteger(hinted) && hinted > 0) ports.push(hinted);
  } catch {
    /* no port file yet */
  }
  for (let i = 0; i < PORT_TRIES; i++) {
    const p = DEFAULT_PORT + i;
    if (!ports.includes(p)) ports.push(p);
  }
  return ports;
}

function childEnv() {
  const env = { ...process.env };
  // If the MCP server was launched by an Electron binary (ELECTRON_RUN_AS_NODE),
  // process.execPath is that binary: keep the flag so the child stays a Node
  // process instead of opening a window. Harmless for a real node.exe.
  env.ELECTRON_RUN_AS_NODE = "1";
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.NODE_OPTIONS; // --inspect / loaders would hijack the daemon
  return env;
}

function shouldThrottle(dataDir) {
  try {
    const file = path.join(dataDir, "autostart.json");
    const last = Number(JSON.parse(fs.readFileSync(file, "utf8")).lastAttempt || 0);
    return Date.now() - last < 30000;
  } catch {
    return false;
  }
}

function markAttempt(dataDir, extra = {}) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "autostart.json"),
      JSON.stringify({ lastAttempt: Date.now(), ...extra }, null, 2),
      "utf8"
    );
  } catch {
    /* best effort */
  }
}

/**
 * @returns {Promise<{alive: boolean, port: number, spawned: boolean, reason?: string}>}
 */
export async function ensureDaemon({ dataDir, pluginRoot, waitMs = 4000, log = () => {} } = {}) {
  const mode = (process.env.PE_AUTOSTART || "").toLowerCase();
  if (mode === "off" || process.env.PE_NO_AUTOSTART === "1") {
    return { alive: false, port: 0, spawned: false, reason: "disabled" };
  }

  let last = 0;
  for (const port of candidatePorts(dataDir)) {
    const health = await probe(port);
    if (health) return { alive: true, port, spawned: false };
  }

  if (shouldThrottle(dataDir)) {
    // A previous attempt is still in its cool-down; report the current state only.
    return { alive: false, port: 0, spawned: false, reason: "throttled" };
  }
  markAttempt(dataDir, { mode: mode || "silent" });

  const daemonPath = path.join(pluginRoot, "daemon.mjs");
  if (!fs.existsSync(daemonPath)) {
    log(`缺少 ${daemonPath}`);
    return { alive: false, port: 0, spawned: false, reason: "no-daemon-file" };
  }

  try {
    if (mode === "window") {
      const cmdPath = path.join(pluginRoot, "start-enhancer.cmd");
      const child = spawn("cmd", ["/c", "start", "", "/min", cmdPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        cwd: pluginRoot,
        env: childEnv(),
      });
      child.unref();
      log("已打开 start-enhancer.cmd（最小化窗口）");
    } else {
      const child = spawn(process.execPath, [daemonPath, `--data-dir=${dataDir}`], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        cwd: pluginRoot,
        env: childEnv(),
      });
      child.unref();
      log("已后台启动 daemon.mjs");
    }
  } catch (err) {
    return { alive: false, port: 0, spawned: false, reason: `spawn-failed: ${err.message}` };
  }

  // Wait briefly so the caller can report a real port instead of "starting".
  const deadline = Date.now() + waitMs;
  let lastPort = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    for (const port of candidatePorts(dataDir)) {
      const health = await probe(port, 300);
      if (health) {
        lastPort = port;
        log(`守护进程就绪：port ${port}，已注入 ${health.targets} 个页面`);
        return { alive: true, port, spawned: true };
      }
    }
  }
  log("守护进程启动超时，请查看 daemon.log");
  return { alive: false, port: lastPort, spawned: true, reason: "timeout" };
}
