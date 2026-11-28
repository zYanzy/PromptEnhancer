/**
 * Prompt Enhancer daemon.
 *
 * Two jobs, one process:
 *  1. sidecar HTTP API (127.0.0.1) that the injected chip calls to run the
 *     enhancement waterfall (WorkBuddy CLI -> LLM -> local template);
 *  2. CDP injector that keeps the chip present inside Antigravity's native
 *     composer, re-injecting when the renderer reloads or the bundle changes.
 *
 * Usage:
 *   node daemon.mjs [--port=43117] [--cdp-port=9222] [--data-dir=DIR]
 *                   [--launch] [--status] [--verbose]
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { enhancePromptChain, compactScan } from "./src/enhance.mjs";
import { loadSettings } from "./src/workspace.mjs";
import {
  CdpSession,
  discoverCdpPort,
  isWorkbenchTarget,
  listTargets,
  version as cdpVersion,
} from "./src/daemon/cdp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INJECT_PATH = path.join(__dirname, "dist/inject.js");
const DEFAULT_PORT = 43117;
const SERVICE = "prompt-enhancer";

/* ------------------------------------------------------------------- config */

function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const DATA_DIR = (() => {
  const fromArg = argValue("data-dir");
  if (fromArg) return path.resolve(fromArg);
  if (process.env.PE_DATA_DIR) return path.resolve(process.env.PE_DATA_DIR);
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "prompt-enhancer");
})();

const BASE_PORT = Number(argValue("port") || process.env.PE_PORT || DEFAULT_PORT);
const CDP_HINT = Number(argValue("cdp-port") || 0);
const VERBOSE = hasFlag("verbose");

fs.mkdirSync(DATA_DIR, { recursive: true });

// Windows consoles default to cp936; switch the attached console to UTF-8 so the
// Chinese log lines below are readable in the daemon window.
if (process.platform === "win32" && process.stdout.isTTY) {
  try {
    spawnSync("chcp", ["65001"], { stdio: "ignore", windowsHide: true });
  } catch {
    /* cosmetic only */
  }
}

function log(...parts) {
  const line = `[pe ${new Date().toISOString().slice(11, 19)}] ${parts.join(" ")}`;
  console.log(line);
  try {
    const file = path.join(DATA_DIR, "daemon.log");
    if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) fs.writeFileSync(file, "");
    // BOM on first write so Notepad / older editors detect UTF-8 (Chinese log lines).
    const fresh = !fs.existsSync(file) || fs.statSync(file).size === 0;
    fs.appendFileSync(file, (fresh ? "\ufeff" : "") + line + "\n");
  } catch {
    /* logging must never break the daemon */
  }
}
const debug = (...parts) => {
  if (VERBOSE) log(...parts);
};

/* -------------------------------------------------------------------- token */

function loadToken() {
  const file = path.join(DATA_DIR, "daemon.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed.token === "string" && parsed.token.length >= 16) return parsed.token;
  } catch {
    /* regenerate */
  }
  const token = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(file, JSON.stringify({ token }, null, 2), "utf8");
  return token;
}
const TOKEN = loadToken();

/* --------------------------------------------------------------- injection */

// Undocumented knob: the injector lifts Antigravity's 164px cap on the model
// selector label so long names are not cut to "…4 N…". PE_FIT_MODEL=off keeps the
// native truncated label. The flag is folded into the build id so flipping it
// forces a re-injection on the next heartbeat.
const FIT_MODEL = !/^(off|0|false|no)$/i.test(String(process.env.PE_FIT_MODEL || ""));

function readBundle() {
  const src = fs.readFileSync(INJECT_PATH, "utf8");
  const hash = crypto.createHash("sha1").update(src).digest("hex").slice(0, 12);
  return { src, build: FIT_MODEL ? hash : `${hash}n` };
}

function antigravityExe() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const pf = process.env.PROGRAMFILES || "C:\\Program Files";
  const pfx86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const candidates = [
    path.join(local, "Programs", "antigravity", "Antigravity.exe"),
    path.join(local, "Programs", "Antigravity", "Antigravity.exe"),
    path.join(local, "Antigravity", "Antigravity.exe"),
    path.join(pf, "Antigravity", "Antigravity.exe"),
    path.join(pfx86, "Antigravity", "Antigravity.exe"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || "";
}

/** Sessions keyed by CDP target id. */
const sessions = new Map();
let cdpPort = 0;
let launchAttempted = false;
let noPortLoggedAt = 0;

async function injectInto(target, session, build, src) {
  const settings = loadSettings(DATA_DIR);
  const cfg = {
    sidecar: `http://127.0.0.1:${listenPort}`,
    token: TOKEN,
    build,
    workspacePath: settings.workspacePath || "",
    fitModelName: FIT_MODEL,
  };
  await session.evaluate(`window.__PE_CONFIG__ = ${JSON.stringify(cfg)}; true`);
  await session.evaluate(src, { timeoutMs: 25000 });
  const got = await session.evaluate(
    "window.__promptEnhancer ? (window.__promptEnhancer.build + '|' + window.__promptEnhancer.version) : ''"
  );
  if (!got) throw new Error("注入后未检测到 __promptEnhancer");
  log(`已注入 ${target.id.slice(0, 8)} (${got})`);
}

async function attach(target, build, src) {
  const session = new CdpSession(target.webSocketDebuggerUrl);
  await session.connect();
  const hasComposer = await session.evaluate(
    "!!(document.querySelector('.surface-composer-card') || document.querySelector('[contenteditable=\"true\"]'))"
  );
  if (!hasComposer) {
    session.close();
    debug(`跳过 ${target.id.slice(0, 8)}：页面里没有输入框`);
    return null;
  }
  sessions.set(target.id, { session, build });
  session.onClose = () => {
    debug(`连接断开 ${target.id.slice(0, 8)}`);
    sessions.delete(target.id);
  };
  await injectInto(target, session, build, src);
  return session;
}

async function heartbeat(target, entry, build, src) {
  // Compare bundle hash + token + sidecar address: a restarted daemon may serve a
  // new token/port, in which case the page script must be replaced even if the
  // bundle itself is unchanged.
  const expected = `${build}|${TOKEN}|http://127.0.0.1:${listenPort}`;
  const key =
    "window.__promptEnhancer && window.__promptEnhancer.dead === false ? " +
    "(window.__promptEnhancer.build + '|' + window.__promptEnhancer.token + '|' + window.__promptEnhancer.sidecar) : ''";
  let current = "";
  try {
    current = await entry.session.evaluate(key, { timeoutMs: 4000 });
  } catch (err) {
    debug(`心跳失败 ${target.id.slice(0, 8)}: ${err.message}`);
    entry.session.close();
    sessions.delete(target.id);
    return;
  }
  if (current !== expected) {
    log(`检测到页面脚本过期（构建/令牌/端口变化或丢失），重新注入 ${target.id.slice(0, 8)}`);
    try {
      await injectInto(target, entry.session, build, src);
      entry.build = build;
    } catch (err) {
      log(`重新注入失败: ${err.message}`);
      entry.session.close();
      sessions.delete(target.id);
    }
  }
}

async function maybeLaunch() {
  if (launchAttempted || !hasFlag("launch")) return;
  launchAttempted = true;
  const exe = antigravityExe();
  if (!exe) {
    log("找不到 Antigravity.exe，请手动用调试参数启动（见 README）");
    return;
  }
  log(`未检测到调试端口，尝试启动 ${exe}`);
  try {
    const child = spawn(
      exe,
      ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"],
      { detached: true, stdio: "ignore" }
    );
    child.unref();
    setTimeout(() => {
      if (!cdpPort) {
        log(
          "启动后仍未发现调试端口：Antigravity 可能已在无调试参数的情况下运行。" +
            "请完全退出（含托盘）后重新执行 start-enhancer.cmd。"
        );
      }
    }, 10000);
  } catch (err) {
    log(`启动失败: ${err.message}`);
  }
}

async function tick() {
  try {
    if (!cdpPort || !(await cdpVersion(cdpPort))) {
      const found = await discoverCdpPort({ explicit: CDP_HINT, log: debug });
      if (!found) {
        if (sessions.size) {
          for (const [, e] of sessions) e.session.close();
          sessions.clear();
        }
        cdpPort = 0;
        // Antigravity being closed is the common case here — do not spam the log
        // every 2.5s, one reminder per minute is enough.
        if (Date.now() - noPortLoggedAt > 60_000) {
          noPortLoggedAt = Date.now();
          log("未发现 Antigravity 调试端口：请先用带 --remote-debugging-port 的方式启动 Antigravity");
        }
        await maybeLaunch();
        return;
      }
      if (found !== cdpPort) log(`发现调试端口 ${found}`);
      cdpPort = found;
      noPortLoggedAt = 0;
    }

    const targets = ((await listTargets(cdpPort)) || []).filter(isWorkbenchTarget);
    if (!targets.length) {
      debug("没有可注入的页面目标");
      return;
    }

    const { src, build } = readBundle();
    for (const target of targets) {
      const entry = sessions.get(target.id);
      if (entry) await heartbeat(target, entry, build, src);
      else {
        try {
          await attach(target, build, src);
        } catch (err) {
          log(`注入失败 ${target.id.slice(0, 8)}: ${err.message}`);
        }
      }
    }

    // Drop sessions whose target disappeared.
    const live = new Set(targets.map((t) => t.id));
    for (const [id, entry] of sessions) {
      if (!live.has(id)) {
        entry.session.close();
        sessions.delete(id);
      }
    }
  } catch (err) {
    debug(`轮询异常: ${err.message}`);
  }
}

/* ------------------------------------------------------------------- http */

let listenPort = 0;

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function cors(res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, x-pe-token");
  res.setHeader("access-control-max-age", "86400");
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("JSON 解析失败"));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", "http://127.0.0.1");
  const route = url.pathname.replace(/\/+$/, "") || "/";

  if (route === "/health") {
    json(res, 200, {
      ok: true,
      service: SERVICE,
      pid: process.pid,
      port: listenPort,
      cdpPort,
      targets: sessions.size,
      dataDir: DATA_DIR,
      uptimeSec: Math.round(process.uptime()),
    });
    return;
  }

  if (route === "/state") {
    const settings = loadSettings(DATA_DIR);
    json(res, 200, {
      mode: settings.mode || "auto",
      workspacePath: settings.workspacePath || "",
      hasApiKey: Boolean(settings.apiKey),
      cdpPort,
      targets: sessions.size,
    });
    return;
  }

  if (route === "/enhance" && req.method === "POST") {
    if (req.headers["x-pe-token"] !== TOKEN) {
      json(res, 401, { ok: false, message: "token 无效" });
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      json(res, 400, { ok: false, message: err.message });
      return;
    }
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!prompt.trim()) {
      json(res, 400, { ok: false, message: "prompt 为空" });
      return;
    }
    const startedAt = Date.now();
    log(`增强请求 ${prompt.length} 字`);
    try {
      const result = await enhancePromptChain({
        prompt,
        workspacePath: body.workspacePath || "",
        dataDir: DATA_DIR,
        pluginRoot: __dirname,
      });
      if (!result.ok) {
        log(`增强失败 ${result.code}: ${result.message}`);
        json(res, 502, {
          ok: false,
          code: result.code,
          message: result.message,
          detail: result.detail,
        });
        return;
      }
      log(
        `增强完成 ${result.methodUsed} ${Date.now() - startedAt}ms${
          result.fallback ? `（已降级：${result.fallback.from}/${result.fallback.code}）` : ""
        }`
      );
      json(res, 200, {
        ok: true,
        enhancedPrompt: result.enhancedPrompt,
        methodUsed: result.methodUsed,
        intent: result.intent || "",
        durationMs: Date.now() - startedAt,
        fallback: result.fallback || null,
        scan: compactScan(result.scan),
      });
    } catch (err) {
      log(`增强异常: ${err.message}`);
      json(res, 500, { ok: false, message: err.message });
    }
    return;
  }

  json(res, 404, { ok: false, message: "not found" });
});

function listen(port, attemptsLeft = 8) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("error", onError);
      if (err.code === "EADDRINUSE") {
        // Another instance already serving us? Then this one is redundant.
        fetchJson(`http://127.0.0.1:${port}/health`)
          .then((h) => {
            if (h && h.service === SERVICE) {
              resolve({ port, reused: true });
            } else if (attemptsLeft > 0) {
              resolve(listen(port + 1, attemptsLeft - 1));
            } else {
              reject(err);
            }
          })
          .catch(() => {
            if (attemptsLeft > 0) resolve(listen(port + 1, attemptsLeft - 1));
            else reject(err);
          });
        return;
      }
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      resolve({ port, reused: false });
    });
  });
}

async function fetchJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return await res.json();
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------- main */

if (hasFlag("status")) {
  const port = await discoverCdpPort({ explicit: CDP_HINT, log: (m) => console.log(m) });
  const health = port ? await cdpVersion(port) : null;
  console.log(
    JSON.stringify(
      {
        dataDir: DATA_DIR,
        cdpPort: port,
        browser: health?.Browser || null,
        injectBundle: fs.existsSync(INJECT_PATH) ? "ok" : "missing (先运行 node build.mjs)",
      },
      null,
      2
    )
  );
  process.exit(0);
}

if (!fs.existsSync(INJECT_PATH)) {
  log(`缺少 ${INJECT_PATH}，请先运行：node build.mjs`);
}

const started = await listen(BASE_PORT);
if (started.reused) {
  log(`端口 ${started.port} 上已有实例在运行，本次退出`);
  process.exit(0);
}
listenPort = started.port;
fs.writeFileSync(path.join(DATA_DIR, "daemon.port"), String(listenPort), "utf8");
log(`sidecar 监听 http://127.0.0.1:${listenPort}  (data: ${DATA_DIR})`);

await tick();
setInterval(tick, 2500);

const shutdown = () => {
  log("退出");
  for (const [, e] of sessions) e.session.close();
  server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
