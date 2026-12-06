/**
 * Shared prompt-enhancement chain.
 *
 * Both the MCP server (side-pane panel) and the CDP daemon (in-composer button)
 * must behave identically, so the backend waterfall lives here:
 *   1. WorkBuddy CLI  -> 2. Gemini / OpenAI-compatible API  -> 3. local template
 */
import {
  loadSettings,
  resolveWorkspace,
  scanWorkspace,
  enhanceLocally,
  enhanceWithLlm,
  enhanceWithWorkBuddy,
  rememberWorkspace,
  shouldSkipWorkBuddy,
  WorkBuddyError,
} from "./workspace.mjs";

/**
 * @param {object} opts
 * @param {string} opts.prompt            Raw draft coming from the composer.
 * @param {string} [opts.workspacePath]   Explicit workspace override.
 * @param {string} opts.dataDir           Plugin data dir (settings.json lives here).
 * @param {string} opts.pluginRoot        Directory of the plugin (for workspace fallback).
 * @param {object} [opts.server]          MCP server handle (roots capability); optional.
 * @param {object} [opts.settings]        Pre-loaded settings to avoid re-reading.
 * @returns {Promise<{
 *   ok: boolean, enhancedPrompt?: string, methodUsed?: "workbuddy"|"llm"|"local",
 *   intent?: string, cliPath?: string, durationMs: number, scan: object,
 *   fallback?: null | {from: string, code: string, message: string, detail: string},
 *   code?: string, message?: string, detail?: string
 * }>}
 */
export async function enhancePromptChain({
  prompt,
  workspacePath = "",
  dataDir,
  pluginRoot,
  server = null,
  settings,
}) {
  const startedAt = Date.now();
  const cfg = settings || loadSettings(dataDir);
  const resolved = await resolveWorkspace(workspacePath, server, cfg, pluginRoot);
  const scan = await scanWorkspace(resolved.path, prompt);
  if (scan.valid) {
    rememberWorkspace(dataDir, scan.workspacePath);
  }

  const mode = cfg.mode || "auto";
  let fallback = null;

  // 1) WorkBuddy CLI (consumes the local WorkBuddy quota, best context grounding)
  const wantWorkBuddy = mode === "workbuddy" || mode === "auto";
  if (wantWorkBuddy) {
    if (mode === "auto" && shouldSkipWorkBuddy()) {
      return {
        ok: false,
        code: "workbuddy_unavailable",
        message: "当前未能使用 WorkBuddy，未进行提示词强化。",
        detail: "",
        durationMs: Date.now() - startedAt,
        scan,
      };
    }
    try {
      const r = await enhanceWithWorkBuddy(prompt, scan, cfg);
      return {
        ok: true,
        enhancedPrompt: r.prompt,
        methodUsed: "workbuddy",
        intent: r.intent,
        model: r.model || cfg.workbuddyModel || "",
        effort: r.effort || "",
        cliPath: r.cliPath,
        durationMs: r.ms,
        scan,
        fallback: null,
      };
    } catch (err) {
      const code = err instanceof WorkBuddyError ? err.code : "workbuddy_error";
      const reason = err?.message || String(err);
      const detail = err?.detail || reason;
      console.error(`[prompt-enhancer] workbuddy backend failed (${code}): ${reason}`);
      return {
        ok: false,
        code,
        message: "当前未能使用 WorkBuddy，未进行提示词强化。",
        detail,
        durationMs: Date.now() - startedAt,
        scan,
      };
    }
  }

  // 2) Explicit Gemini / OpenAI-compatible endpoint
  const wantLlm = mode === "llm" || (mode === "auto" && Boolean(cfg.apiKey));
  if (wantLlm) {
    try {
      const enhancedPrompt = await enhanceWithLlm(prompt, scan, cfg);
      const llmModel = cfg.model || ((cfg.provider || "gemini") === "gemini" ? "gemini-2.5-flash" : "gpt-4o-mini");
      return {
        ok: true,
        enhancedPrompt,
        methodUsed: "llm",
        model: llmModel,
        durationMs: Date.now() - startedAt,
        scan,
        fallback,
      };
    } catch (err) {
      const message = err?.message || String(err);
      console.error(`[prompt-enhancer] llm backend failed: ${message}`);
      if (mode === "llm") {
        return {
          ok: false,
          code: "llm_error",
          message,
          detail: "",
          durationMs: Date.now() - startedAt,
          scan,
        };
      }
      fallback = fallback || { from: "llm", code: "llm_error", message, detail: "" };
    }
  }

  // 3) Zero-cost local template
  return {
    ok: true,
    enhancedPrompt: enhanceLocally(prompt, scan),
    methodUsed: "local",
    durationMs: Date.now() - startedAt,
    scan,
    fallback,
  };
}

/** Compact scan snapshot for HTTP payloads (the panel needs less than MCP does). */
export function compactScan(scan) {
  if (!scan || typeof scan !== "object") return null;
  return {
    valid: Boolean(scan.valid),
    workspacePath: scan.workspacePath || "",
    projectName: scan.projectName || "",
    techStack: scan.techStack || [],
    ruleFiles: scan.ruleFiles || [],
    matchedFiles: scan.matchedFiles || [],
    verifyCommands: scan.verifyCommands || [],
    gitChanged: (scan.gitChanged || []).slice(0, 20),
  };
}
