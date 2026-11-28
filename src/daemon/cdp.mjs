/**
 * Minimal Chrome DevTools Protocol helper for injecting into Antigravity's
 * renderer (Electron).
 *
 * Only two things are needed from CDP:
 *   - GET  /json/list   -> find the workbench page target
 *   - WS   Runtime.evaluate -> run our injector inside that page
 *
 * Uses the built-in global WebSocket (Node >= 22), so no runtime dependency.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Candidate Electron user-data dirs that may hold a DevToolsActivePort file. */
export function candidateUserDataDirs() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const names = ["Antigravity", "antigravity"];
  const dirs = [];
  for (const base of [appData, localAppData]) {
    for (const n of names) dirs.push(path.join(base, n));
  }
  dirs.push(
    path.join(home, ".antigravity"),
    path.join(home, ".config", "Antigravity"),
    path.join(home, "Library", "Application Support", "Antigravity")
  );
  return [...new Set(dirs)];
}

export function readDevToolsPortFile(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8");
    const port = Number(raw.split(/\r?\n/)[0].trim());
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
  } catch {
    return 0;
  }
}

async function fetchJson(url, timeoutMs = 1500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function version(port) {
  return fetchJson(`http://127.0.0.1:${port}/json/version`);
}

export function listTargets(port) {
  return fetchJson(`http://127.0.0.1:${port}/json/list`);
}

/**
 * Resolve the CDP port. Order: explicit arg/env -> DevToolsActivePort files ->
 * well-known ports. Always verified with /json/version so a stale port file
 * pointing at a dead app cannot win.
 */
export async function discoverCdpPort({ explicit = 0, extraDirs = [], log = () => {} } = {}) {
  const fromEnv = Number(process.env.PE_CDP_PORT || 0);
  const hinted = explicit || fromEnv;
  if (hinted) {
    if (await version(hinted)) return hinted;
    log(`hinted CDP port ${hinted} is not answering`);
  }

  for (const dir of [...extraDirs, ...candidateUserDataDirs()]) {
    const port = readDevToolsPortFile(dir);
    if (!port) continue;
    if (await version(port)) return port;
  }

  for (const port of [9222, 9223, 9333, 8315]) {
    if (await version(port)) return port;
  }
  return 0;
}

export function isWorkbenchTarget(t) {
  if (!t || t.type !== "page" || !t.webSocketDebuggerUrl) return false;
  let url;
  try {
    url = new URL(t.url);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(url.protocol)) return false;
  return LOOPBACK_HOSTS.has(url.hostname);
}

/** One CDP websocket, JSON-RPC by message id. */
export class CdpSession {
  constructor(wsUrl, { timeoutMs = 20000 } = {}) {
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.onClose = null;
    this.ws = null;
  }

  static get supported() {
    return typeof WebSocket === "function";
  }

  async connect() {
    if (!CdpSession.supported) {
      throw new Error("当前 Node 不支持全局 WebSocket（需要 Node >= 22）");
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error("CDP connect timeout")), this.timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP socket error: ${ev?.message || "unknown"}`));
      });
      ws.addEventListener("message", (ev) => this.#onMessage(ev));
      ws.addEventListener("close", () => {
        this.closed = true;
        for (const { reject: rj } of this.pending.values()) rj(new Error("CDP closed"));
        this.pending.clear();
        this.onClose?.();
      });
    });
    return this;
  }

  #onMessage(ev) {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
    } catch {
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error("CDP closed"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timeout`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluate in the page. Returns the raw RemoteObject `value` (by value). */
  async evaluate(expression, { awaitPromise = false, timeoutMs } = {}) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise, userGesture: true, includeCommandLineAPI: false },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "evaluation failed";
      throw new Error(desc.split("\n")[0]);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.closed = true;
  }
}
