import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  loadSettings,
  saveSettings,
  publicSettings,
  resolveWorkspace,
  scanWorkspace,
  enhanceWithWorkBuddy,
  probeWorkBuddyVersion,
  probeWorkBuddyModels,
  getCachedWorkBuddyModels,
  workbuddyRuntimeState,
  resetWorkBuddyAuthCache,
  suggestWorkspaces,
  rememberWorkspace,
  WorkBuddyError,
} from "./src/workspace.mjs";
import { enhancePromptChain } from "./src/enhance.mjs";
import { ensureDaemon } from "./src/daemon/autostart.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://prompt-enhancer/app.html";

function parseDataDir() {
  const arg = process.argv.find((a) => a.startsWith("--data-dir="));
  if (arg) {
    const val = arg.slice("--data-dir=".length).trim();
    if (val) return val;
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "prompt-enhancer");
}

const DATA_DIR = parseDataDir();
const HTML_PATH = path.join(__dirname, "dist/app.html");

/**
 * Antigravity spawns this MCP server the moment the plugin is used, which is the
 * right cue to make sure the composer chip has a live sidecar (the same thing
 * start-enhancer.cmd does, minus the console window).
 *
 * Fire-and-forget on purpose: starting a daemon must never delay the MCP handshake.
 * Result is cached for 30s so a burst of tool calls does not re-probe every time.
 */
const daemonKick = { at: 0, promise: null };
function kickDaemon() {
  if (daemonKick.promise && Date.now() - daemonKick.at < 30000) return daemonKick.promise;
  daemonKick.at = Date.now();
  daemonKick.promise = ensureDaemon({
    dataDir: DATA_DIR,
    pluginRoot: __dirname,
    log: (msg) => console.error(`[prompt-enhancer] ${msg}`),
  }).catch((err) => {
    console.error(`[prompt-enhancer] 自动启动守护进程失败: ${err.message}`);
    return { alive: false, port: 0, spawned: false, reason: "error" };
  });
  return daemonKick.promise;
}
kickDaemon();

/** Resolve workspace and remember active input / MCP-root picks for cross-process reuse. */
async function resolveAndRememberWorkspace(explicitPath, settings) {
  const resolved = await resolveWorkspace(explicitPath, server, settings, __dirname);
  if (resolved.path && (resolved.source === "input" || resolved.source === "mcp-roots")) {
    rememberWorkspace(DATA_DIR, resolved.path);
  }
  return resolved;
}

/** Everything the panel needs to render: settings + workspace + backend health. */
async function buildState(settings, scan, opts = {}) {
  const wb = await probeWorkBuddyVersion(settings, { force: Boolean(opts.probe) });
  return {
    scan,
    workspaceSource: opts.workspaceSource || (scan?.valid ? "unknown" : "none"),
    settings: publicSettings(settings, {
      workbuddy: { ...wb, ...workbuddyRuntimeState() },
      workbuddyModels: opts.models ?? getCachedWorkBuddyModels(),
      suggestedWorkspaces: suggestWorkspaces(settings),
    }),
  };
}

const server = new McpServer(
  { name: "prompt-enhancer", version: "1.1.0" },
  { capabilities: { tools: {}, resources: {} } }
);

registerAppResource(
  server,
  "Prompt Enhancer App",
  APP_URI,
  {
    description: "Side-pane UI for enhancing prompts with workspace context",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  async () => {
    const html = fs.readFileSync(HTML_PATH, "utf8");
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  }
);

registerAppTool(
  server,
  "open_prompt_enhancer",
  {
    title: "提示词增强",
    description:
      "Open the side-pane Prompt Enhancer panel to enhance drafts using workspace context and toggle between original and enhanced prompts.",
    inputSchema: {
      workspacePath: z.string().optional().describe("Optional active workspace path"),
      initialPrompt: z.string().optional().describe("Optional initial prompt text"),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "提示词增强" }],
      },
    },
  },
  async ({ workspacePath, initialPrompt } = {}) => {
    kickDaemon(); // opening the panel counts as "using the plugin"
    const settings = loadSettings(DATA_DIR);
    const resolved = await resolveAndRememberWorkspace(workspacePath, settings);
    const scan = await scanWorkspace(resolved.path, initialPrompt || "");
    const state = await buildState(settings, scan, { workspaceSource: resolved.source });
    return {
      content: [
        {
          type: "text",
          text: scan.valid
            ? `已打开「提示词增强」侧边栏面板（当前工作区：${scan.workspacePath}）。`
            : "已打开「提示词增强」侧边栏面板。可在面板中填写工作区路径并输入需求。",
        },
      ],
      structuredContent: state,
    };
  }
);

registerAppTool(
  server,
  "app_get_state",
  {
    title: "Get Enhancer State",
    description: "App-only: inspect workspace context, backend health, and non-secret settings.",
    inputSchema: {
      workspacePath: z.string().optional(),
      probe: z.boolean().optional().describe("Re-run CLI detection instead of using the cache"),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ workspacePath, probe } = {}) => {
    const settings = loadSettings(DATA_DIR);
    const resolved = await resolveAndRememberWorkspace(workspacePath, settings);
    const scan = await scanWorkspace(resolved.path);
    const state = await buildState(settings, scan, {
      probe: Boolean(probe),
      workspaceSource: resolved.source,
    });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: state,
    };
  }
);

registerAppTool(
  server,
  "app_save_settings",
  {
    title: "Save Enhancer Settings",
    description: "App-only: persist enhancer mode, workspace path, and optional API settings.",
    inputSchema: {
      mode: z.enum(["auto", "workbuddy", "local", "llm"]).optional(),
      provider: z.enum(["gemini", "openai"]).optional(),
      apiBase: z.string().optional(),
      model: z.string().optional(),
      apiKey: z.string().optional(),
      workspacePath: z.string().optional(),
      workspaceScanRoots: z.string().optional(),
      workbuddyCliPath: z.string().optional(),
      workbuddyModel: z.string().optional(),
      workbuddyEffort: z.enum(["", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
      workbuddyTimeoutMs: z.string().optional(),
      workbuddyAuthToken: z.string().optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async (args = {}) => {
    const updated = saveSettings(DATA_DIR, args);
    if (args.workbuddyCliPath !== undefined || args.workbuddyAuthToken !== undefined) {
      // Re-detect / re-authenticate with the new configuration.
      resetWorkBuddyAuthCache();
    }
    const resolved = await resolveWorkspace(updated.workspacePath, server, updated, __dirname);
    const scan = await scanWorkspace(resolved.path);
    const state = await buildState(updated, scan, {
      probe: Boolean(args.workbuddyCliPath),
      workspaceSource: resolved.source,
    });
    return {
      content: [{ type: "text", text: "saved" }],
      structuredContent: state,
    };
  }
);

registerAppTool(
  server,
  "app_probe_workbuddy",
  {
    title: "Probe WorkBuddy CLI",
    description: "App-only: detect the local WorkBuddy CLI and report its version and auth state.",
    inputSchema: {
      workspacePath: z.string().optional(),
      deep: z.boolean().optional().describe("Also run a tiny prompt to confirm the session is authenticated"),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ workspacePath, deep } = {}) => {
    const settings = loadSettings(DATA_DIR);
    resetWorkBuddyAuthCache();
    const resolved = await resolveAndRememberWorkspace(workspacePath, settings);
    const scan = await scanWorkspace(resolved.path);
    const wb = await probeWorkBuddyVersion(settings, { force: true });

    let check = null;
    if (deep && wb.found) {
      try {
        const r = await enhanceWithWorkBuddy("测试连接：请确认已收到。", scan, settings);
        check = { ok: true, intent: r.intent, ms: r.ms, sample: r.prompt.slice(0, 200) };
      } catch (err) {
        check = {
          ok: false,
          code: err instanceof WorkBuddyError ? err.code : "error",
          message: err.message,
        };
      }
    }

    const models = wb.found ? await probeWorkBuddyModels(settings, { force: true }) : [];
    const state = await buildState(settings, scan, { models, workspaceSource: resolved.source });
    return {
      content: [{ type: "text", text: "probed" }],
      structuredContent: { ...state, workbuddyCheck: check },
    };
  }
);

registerAppTool(
  server,
  "app_list_workbuddy_models",
  {
    title: "List WorkBuddy Models",
    description: "App-only: query supported model IDs from the local WorkBuddy CLI.",
    inputSchema: {
      force: z.boolean().optional().describe("Bypass cache and re-query CLI --help"),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ force } = {}) => {
    const settings = loadSettings(DATA_DIR);
    const models = await probeWorkBuddyModels(settings, { force: Boolean(force) });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { models },
    };
  }
);

registerAppTool(
  server,
  "app_enhance_prompt",
  {
    title: "Enhance Prompt",
    description: "App-only: enhance a prompt using workspace context and optional LLM.",
    inputSchema: {
      prompt: z.string(),
      workspacePath: z.string().optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ["app"],
      },
    },
  },
  async ({ prompt, workspacePath }) => {
    const result = await enhancePromptChain({
      prompt,
      workspacePath,
      dataDir: DATA_DIR,
      pluginRoot: __dirname,
      server,
    });

    if (!result.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: result.message }],
        structuredContent: {
          message: result.message,
          code: result.code,
          detail: result.detail || "",
        },
      };
    }

    const structuredContent = {
      enhancedPrompt: result.enhancedPrompt,
      methodUsed: result.methodUsed,
      scan: result.scan,
      fallback: result.fallback,
    };
    if (result.intent) structuredContent.intent = result.intent;
    if (result.model) structuredContent.model = result.model;
    if (result.effort) structuredContent.effort = result.effort;
    if (result.cliPath) structuredContent.cliPath = result.cliPath;
    if (result.durationMs) structuredContent.durationMs = result.durationMs;

    return {
      content: [{ type: "text", text: "enhanced" }],
      structuredContent,
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
