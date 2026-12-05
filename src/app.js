import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "Prompt Enhancer", version: "1.1.0" });

const els = {
  workspaceInput: document.getElementById("workspace-input"),
  autoWsBtn: document.getElementById("auto-ws-btn"),
  clearWsBtn: document.getElementById("clear-ws-btn"),
  refreshBtn: document.getElementById("refresh-btn"),
  badges: document.getElementById("workspace-badges"),
  modeBadge: document.getElementById("mode-badge"),
  settingsToggle: document.getElementById("settings-toggle"),
  settingsPanel: document.getElementById("settings-panel"),
  modeSelect: document.getElementById("mode-select"),
  providerSelect: document.getElementById("provider-select"),
  apiBaseInput: document.getElementById("api-base-input"),
  modelInput: document.getElementById("model-input"),
  apiKeyInput: document.getElementById("api-key-input"),
  scanRootsInput: document.getElementById("scan-roots-input"),
  saveSettingsBtn: document.getElementById("save-settings-btn"),
  textarea: document.getElementById("prompt-textarea"),
  stateHint: document.getElementById("state-hint"),
  toggleBtn: document.getElementById("toggle-btn"),
  regenBtn: document.getElementById("regen-btn"),
  sendBtn: document.getElementById("send-btn"),
  contextBtn: document.getElementById("context-btn"),
  copyBtn: document.getElementById("copy-btn"),
  clearBtn: document.getElementById("clear-btn"),
  matchedBox: document.getElementById("matched-box"),
  matchedList: document.getElementById("matched-list"),
  suggestBox: document.getElementById("suggest-box"),
  wbStatus: document.getElementById("wb-status"),
  wbDot: document.getElementById("wb-dot"),
  wbStatusText: document.getElementById("wb-status-text"),
  wbCliInput: document.getElementById("wb-cli-input"),
  wbEffortSelect: document.getElementById("wb-effort-select"),
  wbModelSelect: document.getElementById("wb-model-select"),
  wbModelsRefreshBtn: document.getElementById("wb-models-refresh-btn"),
  wbModelInput: document.getElementById("wb-model-input"),
  wbTimeoutInput: document.getElementById("wb-timeout-input"),
  wbTokenInput: document.getElementById("wb-token-input"),
  wbProbeBtn: document.getElementById("wb-probe-btn"),
  toast: document.getElementById("toast"),
};

const state = {
  phase: "idle", // "idle" | "enhanced" | "reverted"
  originalText: "",
  enhancedText: "",
  busy: false,
  hasApiKey: false,
  mode: "auto",
  capabilities: {},
  matchedFiles: [],
  workbuddy: null,
  workbuddyModels: [],
  loadingModels: false,
  savedWorkbuddyModel: "",
  savedWorkbuddyEffort: "",
  suggestedWorkspaces: [],
  workspaceMode: "auto", // "auto" | "manual" | "none"
  workspaceSource: "",
  lastAutoRefreshAt: 0,
};

function showToast(msg, isError = false) {
  els.toast.textContent = msg;
  els.toast.className = isError ? "toast error show" : "toast show";
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    els.toast.className = "toast";
  }, 2800);
}

function parseToolJson(res) {
  if (res?.structuredContent) return res.structuredContent;
  const txt = res?.content?.find((c) => c.type === "text")?.text;
  if (!txt) return {};
  try {
    return JSON.parse(txt);
  } catch {
    return { message: txt };
  }
}

function renderWorkbuddyStatus(wb) {
  if (!wb) return;
  state.workbuddy = wb;
  let level = "warn";
  let text = "尚未探测";

  if (!wb.found) {
    level = "bad";
    text = "未找到 WorkBuddy CLI，可手动填写路径";
  } else {
    const ver = wb.version ? `v${wb.version}` : "版本未知";
    if (wb.authState === "ok") {
      level = "ok";
      text = `已就绪 · ${ver}`;
    } else if (wb.authState === "auth_required") {
      level = "bad";
      text = `未登录 · ${ver} · 需在终端执行 codebuddy 后输入 /login`;
    } else if (wb.authState === "error") {
      level = "warn";
      text = `上次调用异常 · ${ver}`;
    } else {
      level = "warn";
      text = `已找到 · ${ver} · 登录状态待验证`;
    }
  }

  els.wbDot.className = `dot ${level}`;
  els.wbStatusText.textContent = text;
  els.wbStatusText.title = wb.cliPath || "";
}

function shortDirLabel(fullPath, allPaths) {
  const parts = String(fullPath || "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1] || fullPath;
  const dupCount = allPaths.filter((p) => {
    const segs = String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
    return (segs[segs.length - 1] || p).toLowerCase() === base.toLowerCase();
  }).length;
  if (dupCount > 1 && parts.length >= 2) {
    return `${parts[parts.length - 2]}/${base}`;
  }
  return base;
}

function renderSuggestions(list = []) {
  state.suggestedWorkspaces = list;
  const current = els.workspaceInput.value.trim();
  const usable = list.filter((p) => p.toLowerCase() !== current.toLowerCase());
  if (!usable.length) {
    els.suggestBox.hidden = true;
    els.suggestBox.innerHTML = "";
    return;
  }
  els.suggestBox.hidden = false;
  els.suggestBox.innerHTML = "";
  const shown = usable.slice(0, 10);
  for (const p of shown) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "suggest-chip";
    btn.textContent = shortDirLabel(p, shown);
    btn.title = p;
    btn.addEventListener("click", () => {
      els.workspaceInput.value = p;
      state.workspaceMode = "manual";
      state.phase = "idle";
      refreshState();
    });
    els.suggestBox.appendChild(btn);
  }
}

function formatModelOption(m) {
  const tags = [];
  if (m.isDefault) tags.push("默认");
  if (m.credit === "x0.00") tags.push("免费");
  else if (m.credit) tags.push(m.credit);
  const label = m.name && m.name.toLowerCase() !== m.id.toLowerCase() ? `${m.id} · ${m.name}` : m.id;
  return tags.length ? `${label}（${tags.join(" · ")}）` : label;
}

function syncCustomModelInputVisibility() {
  els.wbModelInput.hidden = els.wbModelSelect.value !== "__custom__";
}

function getSelectedWorkbuddyModelValue() {
  return els.wbModelSelect.value === "__custom__"
    ? els.wbModelInput.value.trim()
    : els.wbModelSelect.value;
}

const ALL_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const FALLBACK_EFFORTS = ["minimal", "low", "medium", "high"];
const EFFORT_LABELS = {
  minimal: "极低 (minimal)",
  low: "低 (low)",
  medium: "中 (medium)",
  high: "高 (high)",
  xhigh: "极高 (xhigh)",
  max: "最高 (max)",
};

function resolveActiveWorkbuddyModelMeta() {
  const val = els.wbModelSelect.value;
  if (val === "") {
    return state.workbuddyModels.find((m) => m.isDefault) || null;
  }
  const targetId = val === "__custom__" ? els.wbModelInput.value.trim() : val;
  if (!targetId) return null;
  return state.workbuddyModels.find((m) => m.id === targetId) || null;
}

function getEffortSpecForModel(meta) {
  if (meta && Array.isArray(meta.supportedEfforts) && meta.supportedEfforts.length === 1) {
    const fixed = meta.supportedEfforts[0];
    return {
      locked: true,
      fixedEffort: fixed,
      options: [],
      defaultEffort: meta.defaultEffort || fixed,
    };
  }
  if (meta && Array.isArray(meta.supportedEfforts) && meta.supportedEfforts.length > 1) {
    return {
      locked: false,
      options: meta.supportedEfforts,
      defaultEffort: meta.defaultEffort || "",
    };
  }
  if (meta) {
    return {
      locked: false,
      options: FALLBACK_EFFORTS,
      defaultEffort: meta.defaultEffort || "",
    };
  }
  return {
    locked: false,
    options: ALL_EFFORTS,
    defaultEffort: "",
  };
}

function renderWorkbuddyEffort(currentEffort) {
  const spec = getEffortSpecForModel(resolveActiveWorkbuddyModelMeta());
  const select = els.wbEffortSelect;
  select.innerHTML = "";

  if (spec.locked) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = `固定: ${spec.fixedEffort}`;
    select.appendChild(opt);
    select.value = "";
    select.disabled = true;
    select.title = `当前模型仅支持固定推理强度（${spec.fixedEffort}），不可切换`;
    return;
  }

  select.disabled = false;
  select.title = "推理强度（随所选模型自动联动）";

  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = spec.defaultEffort ? `默认 (${spec.defaultEffort})` : "默认强度";
  select.appendChild(defOpt);

  for (const eff of spec.options) {
    const opt = document.createElement("option");
    opt.value = eff;
    opt.textContent = EFFORT_LABELS[eff] || eff;
    select.appendChild(opt);
  }

  select.value = currentEffort && spec.options.includes(currentEffort) ? currentEffort : "";
}

function renderWorkbuddyModels(models, currentValue) {
  const list = Array.isArray(models) ? models : [];
  state.workbuddyModels = list;

  const isExplicitCustomEmpty =
    els.wbModelSelect.value === "__custom__" && !els.wbModelInput.value.trim() && !currentValue;

  const select = els.wbModelSelect;
  select.innerHTML = "";

  const defModel = list.find((m) => m.isDefault);
  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = defModel
    ? `跟随 CLI 默认（${defModel.id}${defModel.credit === "x0.00" ? " · 免费" : ""}）`
    : "跟随 CLI 默认";
  select.appendChild(defaultOpt);

  for (const m of list) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = formatModelOption(m);
    select.appendChild(opt);
  }

  const customOpt = document.createElement("option");
  customOpt.value = "__custom__";
  customOpt.textContent = "自定义模型 ID...";
  select.appendChild(customOpt);

  if (isExplicitCustomEmpty) {
    select.value = "__custom__";
  } else if (!currentValue) {
    select.value = "";
  } else if (list.some((m) => m.id === currentValue)) {
    select.value = currentValue;
  } else {
    select.value = "__custom__";
    els.wbModelInput.value = currentValue;
  }
  syncCustomModelInputVisibility();
  renderWorkbuddyEffort(state.savedWorkbuddyEffort);
}

async function loadWorkbuddyModels(force = false) {
  if (state.loadingModels) return;
  state.loadingModels = true;
  const originalText = els.wbModelsRefreshBtn.textContent;
  els.wbModelsRefreshBtn.disabled = true;
  els.wbModelsRefreshBtn.textContent = "加载中...";

  try {
    const res = await app.callServerTool({
      name: "app_list_workbuddy_models",
      arguments: { force },
    });
    const data = parseToolJson(res);
    const models = Array.isArray(data.models) ? data.models : [];
    const current = getSelectedWorkbuddyModelValue() || state.savedWorkbuddyModel;
    renderWorkbuddyModels(models, current);
    if (force) {
      if (models.length) showToast(`已加载 ${models.length} 个可用模型`);
      else showToast("未获取到模型列表，请检查本机 CLI 是否可用", true);
    }
  } catch (err) {
    if (force) showToast(`刷新模型失败: ${err.message}`, true);
  } finally {
    state.loadingModels = false;
    els.wbModelsRefreshBtn.disabled = false;
    els.wbModelsRefreshBtn.textContent = originalText;
  }
}

const WORKSPACE_SOURCE_LABELS = {
  "mcp-roots": "自动 · MCP Roots",
  input: "手动指定",
  saved: "已保存默认",
  recent: "最近使用",
  cwd: "进程目录",
};

function getEffectiveWorkspaceArg() {
  if (state.workspaceMode === "none") return "__NONE__";
  if (state.workspaceMode === "manual") {
    return els.workspaceInput.value.trim() || "__NONE__";
  }
  return undefined;
}

function syncWorkspaceActionButtons() {
  els.autoWsBtn.hidden = state.workspaceMode === "auto";
  els.clearWsBtn.hidden = state.workspaceMode === "none" && !els.workspaceInput.value.trim();
}

function renderWorkspaceInfo(scan, settings, workspaceSource) {
  if (workspaceSource !== undefined) {
    state.workspaceSource = workspaceSource || "";
  }

  if (state.workspaceMode === "none") {
    if (document.activeElement !== els.workspaceInput) {
      els.workspaceInput.value = "";
    }
  } else if (state.workspaceMode === "auto") {
    if (document.activeElement !== els.workspaceInput) {
      els.workspaceInput.value = scan?.workspacePath || "";
    }
  } else if (scan?.workspacePath && !els.workspaceInput.value) {
    els.workspaceInput.value = scan.workspacePath;
  }

  syncWorkspaceActionButtons();

  const chips = [];
  if (scan?.valid) {
    const srcLabel = WORKSPACE_SOURCE_LABELS[state.workspaceSource];
    if (srcLabel) chips.push(`来源: ${srcLabel}`);
    if (scan.techStack?.length) chips.push(scan.techStack.slice(0, 3).join(" · "));
    if (scan.ruleFiles?.length) chips.push(`规则: ${scan.ruleFiles.join(", ")}`);
    if (scan.gitChanged?.length) chips.push(`Git 变更: ${scan.gitChanged.length}`);
  } else if (state.workspaceMode === "none") {
    chips.push("纯对话模式（不关联本地工作区）");
  } else {
    chips.push("未检测到工作区，请选择下方常用目录或手动填入路径");
  }
  els.badges.innerHTML = "";
  for (const label of chips) {
    const span = document.createElement("span");
    span.className = "chip";
    span.textContent = label;
    els.badges.appendChild(span);
  }

  if (settings) {
    state.hasApiKey = Boolean(settings.hasApiKey);
    state.mode = settings.mode || "auto";
    els.modeSelect.value = state.mode;
    els.providerSelect.value = settings.provider || "gemini";
    els.apiBaseInput.value = settings.apiBase || "";
    els.modelInput.value = settings.model || "";
    els.apiKeyInput.placeholder = state.hasApiKey
      ? "已保存（留空则保持不变）"
      : "可选：填写 Gemini 或 OpenAI 兼容 Key";
    if (document.activeElement !== els.scanRootsInput) {
      els.scanRootsInput.value = settings.workspaceScanRoots || "";
    }

    if (document.activeElement !== els.wbCliInput) {
      els.wbCliInput.value = settings.workbuddyCliPath || "";
    }
    state.savedWorkbuddyModel = settings.workbuddyModel || "";
    state.savedWorkbuddyEffort = settings.workbuddyEffort || "";
    if (Array.isArray(settings.workbuddyModels) && settings.workbuddyModels.length) {
      state.workbuddyModels = settings.workbuddyModels;
    }
    if (document.activeElement !== els.wbModelSelect && document.activeElement !== els.wbModelInput) {
      renderWorkbuddyModels(state.workbuddyModels, state.savedWorkbuddyModel);
    } else if (document.activeElement !== els.wbEffortSelect) {
      renderWorkbuddyEffort(state.savedWorkbuddyEffort);
    }
    if (document.activeElement !== els.wbTimeoutInput) {
      els.wbTimeoutInput.value = settings.workbuddyTimeoutMs || "";
    }
    els.wbTokenInput.placeholder = settings.hasWorkbuddyAuthToken
      ? "已保存令牌（留空则保持不变）"
      : "CODEBUDDY_AUTH_TOKEN（可选，CLI 未登录时填）";

    renderWorkbuddyStatus(settings.workbuddy);
    renderSuggestions(settings.suggestedWorkspaces || []);
  }

  els.modeBadge.textContent = describeMode(state.mode, settings?.workbuddy ?? state.workbuddy);
}

function describeMode(mode, wb) {
  const wbReady = wb?.found && wb?.authState !== "auth_required";
  if (mode === "workbuddy") return wbReady ? "WorkBuddy CLI 改写" : "WorkBuddy CLI（未就绪）";
  if (mode === "llm") return "AI 改写 + 项目上下文";
  if (mode === "local") return "本地项目上下文增强";
  if (wbReady) return "WorkBuddy 优先 · 自动回落";
  if (state.hasApiKey) return "AI 改写 + 项目上下文";
  return "本地项目上下文增强";
}

function renderMatchedFiles(files = []) {
  state.matchedFiles = files;
  if (!files.length) {
    els.matchedBox.hidden = true;
    return;
  }
  els.matchedBox.hidden = false;
  els.matchedList.innerHTML = "";
  for (const f of files) {
    const span = document.createElement("span");
    span.className = "file-pill";
    span.textContent = f;
    els.matchedList.appendChild(span);
  }
}

function updateButtons() {
  const val = els.textarea.value;
  const hasText = val.trim().length > 0;
  const isUneditedEnhanced =
    state.phase === "enhanced" && val === state.enhancedText && state.enhancedText !== "";
  const isUneditedReverted =
    state.phase === "reverted" && val === state.originalText && state.enhancedText !== "";

  if (state.busy) {
    els.toggleBtn.disabled = true;
    els.toggleBtn.textContent = "⏳ 正在结合项目增强...";
    els.regenBtn.hidden = true;
    els.stateHint.textContent = "正在扫描当前工作区并生成增强提示词...";
  } else if (isUneditedEnhanced) {
    els.toggleBtn.disabled = false;
    els.toggleBtn.textContent = "↩ 还原原提示词";
    els.toggleBtn.className = "btn primary revert";
    els.regenBtn.hidden = false;
    els.stateHint.textContent = "已增强（未手动修改）· 再次点击按钮可还原原提示词";
  } else if (isUneditedReverted) {
    els.toggleBtn.disabled = false;
    els.toggleBtn.textContent = "✨ 切回增强版";
    els.toggleBtn.className = "btn primary";
    els.regenBtn.hidden = false;
    els.stateHint.textContent = "已还原为原提示词 · 点击按钮可切回增强版";
  } else {
    els.toggleBtn.disabled = !hasText;
    els.toggleBtn.textContent =
      state.phase === "enhanced" ? "✨ 重新增强提示词" : "✨ 增强提示词";
    els.toggleBtn.className = "btn primary";
    els.regenBtn.hidden = true;
    els.stateHint.textContent =
      state.phase === "enhanced"
        ? "检测到已手动修改内容，点击按钮将基于当前文本重新增强"
        : "输入简短需求后点击「增强提示词」";
  }

  const canMessage = Boolean(state.capabilities?.message);
  const canContext = Boolean(state.capabilities?.updateModelContext);
  els.sendBtn.disabled = state.busy || !hasText || !canMessage;
  els.sendBtn.title = canMessage ? "直接作为消息发送到当前对话" : "当前视图不支持直接发消息";
  els.contextBtn.disabled = state.busy || !hasText || !canContext;
  els.copyBtn.disabled = !hasText;
  els.clearBtn.disabled = !hasText && state.phase === "idle";
}

async function refreshState({ silent = false } = {}) {
  try {
    const res = await app.callServerTool({
      name: "app_get_state",
      arguments: {
        workspacePath: getEffectiveWorkspaceArg(),
      },
    });
    if (res.isError) {
      if (!silent) showToast(parseToolJson(res).message || "读取状态失败", true);
      return;
    }
    const data = parseToolJson(res);
    renderWorkspaceInfo(data.scan, data.settings, data.workspaceSource);
    updateButtons();
  } catch (err) {
    if (!silent) showToast(`获取工作区失败: ${err.message}`, true);
  }
}

function maybeAutoRefreshOnReturn() {
  if (state.workspaceMode !== "auto" || state.busy) return;
  const now = Date.now();
  if (now - state.lastAutoRefreshAt < 2000) return;
  state.lastAutoRefreshAt = now;
  refreshState({ silent: true });
}

async function runEnhance(forceFresh = false) {
  const raw = els.textarea.value;
  if (!raw.trim()) return;

  // Toggle back to original if enhanced & unedited
  if (!forceFresh && state.phase === "enhanced" && raw === state.enhancedText) {
    els.textarea.value = state.originalText;
    state.phase = "reverted";
    updateButtons();
    return;
  }

  // Toggle back to cached enhanced if reverted & unedited
  if (!forceFresh && state.phase === "reverted" && raw === state.originalText && state.enhancedText) {
    els.textarea.value = state.enhancedText;
    state.phase = "enhanced";
    updateButtons();
    return;
  }

  // Otherwise run enhancement on current text
  state.originalText = raw;
  state.busy = true;
  updateButtons();

  try {
    const res = await app.callServerTool({
      name: "app_enhance_prompt",
      arguments: {
        prompt: raw,
        workspacePath: getEffectiveWorkspaceArg(),
      },
    });
    const data = parseToolJson(res);
    if (res.isError) {
      showToast(data.message || "增强失败", true);
      state.busy = false;
      updateButtons();
      return;
    }
    state.enhancedText = data.enhancedPrompt || raw;
    els.textarea.value = state.enhancedText;
    state.phase = "enhanced";
    if (data.scan) {
      renderWorkspaceInfo(data.scan, null);
      renderMatchedFiles(data.scan.matchedFiles || []);
    }
    if (data.methodUsed === "workbuddy") {
      const intentLabel = { question: "问答排查", build: "开发修复", refactor: "重构", general: "通用" };
      const effortTag = data.effort ? `effort:${data.effort}` : "";
      const meta = [data.model, effortTag, intentLabel[data.intent] || "通用"].filter(Boolean).join(" · ");
      showToast(`已通过 WorkBuddy 完成增强（${meta}）`);
    } else if (data.methodUsed === "llm") {
      showToast(
        data.model ? `已通过 AI（${data.model}）+ 项目上下文完成增强` : "已通过 AI + 项目上下文完成增强"
      );
    } else if (data.fallback) {
      showToast(`已回落本地增强：${data.fallback.message}`, true);
    } else {
      showToast("已结合当前工作区上下文完成增强");
    }
    if (data.methodUsed !== "workbuddy" && data.fallback?.from === "workbuddy") {
      await refreshState();
    }
  } catch (err) {
    showToast(`增强出错: ${err.message}`, true);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

// Register handlers BEFORE connect()
app.ontoolinput = (params) => {
  const args = params?.arguments || {};
  if (args.workspacePath) {
    els.workspaceInput.value = args.workspacePath;
    state.workspaceMode = "manual";
    syncWorkspaceActionButtons();
  }
  if (args.initialPrompt && !els.textarea.value.trim()) {
    els.textarea.value = args.initialPrompt;
    state.phase = "idle";
    updateButtons();
  }
};

app.ontoolresult = (result) => {
  const data = result?.structuredContent;
  if (data?.scan) {
    renderWorkspaceInfo(data.scan, data.settings || null, data.workspaceSource);
  }
  updateButtons();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

// DOM events
els.textarea.addEventListener("input", () => {
  updateButtons();
});

els.textarea.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    runEnhance(false);
  }
});

els.toggleBtn.addEventListener("click", () => runEnhance(false));
els.regenBtn.addEventListener("click", () => {
  if (state.phase === "reverted" && els.textarea.value === state.originalText) {
    runEnhance(true);
  } else if (state.phase === "enhanced" && state.originalText) {
    els.textarea.value = state.originalText;
    runEnhance(true);
  }
});

els.workspaceInput.addEventListener("input", () => {
  const trimmed = els.workspaceInput.value.trim();
  state.workspaceMode = trimmed ? "manual" : "none";
  syncWorkspaceActionButtons();
});

els.workspaceInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    refreshState();
  }
});

els.autoWsBtn.addEventListener("click", async () => {
  state.workspaceMode = "auto";
  await refreshState();
  showToast("已恢复自动检测工作区");
});

els.clearWsBtn.addEventListener("click", async () => {
  state.workspaceMode = "none";
  els.workspaceInput.value = "";
  await refreshState();
  showToast("已切换为纯对话模式（不关联本地工作区）");
});

els.refreshBtn.addEventListener("click", () => refreshState());

window.addEventListener("focus", maybeAutoRefreshOnReturn);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") maybeAutoRefreshOnReturn();
});

els.settingsToggle.addEventListener("click", () => {
  els.settingsPanel.hidden = !els.settingsPanel.hidden;
  if (!els.settingsPanel.hidden && state.workbuddy?.found && !state.workbuddyModels.length && !state.loadingModels) {
    loadWorkbuddyModels(false);
  }
});

els.wbModelSelect.addEventListener("change", async () => {
  syncCustomModelInputVisibility();
  const selected = els.wbModelSelect.value;
  if (selected === "__custom__") {
    renderWorkbuddyEffort(state.savedWorkbuddyEffort);
    els.wbModelInput.focus();
    return;
  }

  const spec = getEffortSpecForModel(resolveActiveWorkbuddyModelMeta());
  const nextEffort =
    !spec.locked && state.savedWorkbuddyEffort && spec.options.includes(state.savedWorkbuddyEffort)
      ? state.savedWorkbuddyEffort
      : "";

  els.wbModelSelect.disabled = true;
  els.wbEffortSelect.disabled = true;
  try {
    const res = await app.callServerTool({
      name: "app_save_settings",
      arguments: {
        workbuddyModel: selected,
        workbuddyEffort: nextEffort,
      },
    });
    const data = parseToolJson(res);
    if (res.isError) {
      showToast(data.message || "切换模型保存失败", true);
      renderWorkbuddyModels(state.workbuddyModels, state.savedWorkbuddyModel);
      return;
    }
    state.savedWorkbuddyModel = selected;
    state.savedWorkbuddyEffort = nextEffort;
    if (data.settings) {
      renderWorkspaceInfo(data.scan, data.settings, data.workspaceSource);
    } else {
      renderWorkbuddyEffort(nextEffort);
    }
    showToast(selected ? `已切换并保存模型：${selected}` : "已切换并保存：跟随 CLI 默认");
  } catch (err) {
    showToast(`切换模型保存失败: ${err.message}`, true);
    renderWorkbuddyModels(state.workbuddyModels, state.savedWorkbuddyModel);
  } finally {
    els.wbModelSelect.disabled = false;
    if (!getEffortSpecForModel(resolveActiveWorkbuddyModelMeta()).locked) {
      els.wbEffortSelect.disabled = false;
    }
  }
});

els.wbModelInput.addEventListener("input", () => {
  const current = els.wbEffortSelect.disabled ? state.savedWorkbuddyEffort : els.wbEffortSelect.value;
  renderWorkbuddyEffort(current);
});

els.wbEffortSelect.addEventListener("change", async () => {
  if (els.wbEffortSelect.disabled) return;
  const selected = els.wbEffortSelect.value;
  els.wbEffortSelect.disabled = true;
  try {
    const res = await app.callServerTool({
      name: "app_save_settings",
      arguments: { workbuddyEffort: selected },
    });
    const data = parseToolJson(res);
    if (res.isError) {
      showToast(data.message || "切换推理强度保存失败", true);
      renderWorkbuddyEffort(state.savedWorkbuddyEffort);
      return;
    }
    state.savedWorkbuddyEffort = selected;
    if (data.settings) {
      renderWorkspaceInfo(data.scan, data.settings, data.workspaceSource);
    }
    showToast(selected ? `已切换并保存推理强度：${selected}` : "已切换并保存推理强度：默认");
  } catch (err) {
    showToast(`切换推理强度保存失败: ${err.message}`, true);
    renderWorkbuddyEffort(state.savedWorkbuddyEffort);
  } finally {
    if (!getEffortSpecForModel(resolveActiveWorkbuddyModelMeta()).locked) {
      els.wbEffortSelect.disabled = false;
    }
  }
});

els.wbModelsRefreshBtn.addEventListener("click", () => {
  loadWorkbuddyModels(true);
});

els.saveSettingsBtn.addEventListener("click", async () => {
  try {
    const keyInput = els.apiKeyInput.value.trim();
    const tokenInput = els.wbTokenInput.value.trim();
    const res = await app.callServerTool({
      name: "app_save_settings",
      arguments: {
        mode: els.modeSelect.value,
        provider: els.providerSelect.value,
        apiBase: els.apiBaseInput.value.trim(),
        model: els.modelInput.value.trim(),
        apiKey: keyInput ? keyInput : "__KEEP__",
        workspacePath: state.workspaceMode === "manual" ? els.workspaceInput.value.trim() : "",
        workspaceScanRoots: els.scanRootsInput.value.trim(),
        workbuddyCliPath: els.wbCliInput.value.trim(),
        workbuddyModel: getSelectedWorkbuddyModelValue(),
        workbuddyEffort: els.wbEffortSelect.disabled ? "" : els.wbEffortSelect.value,
        workbuddyTimeoutMs: els.wbTimeoutInput.value.trim(),
        workbuddyAuthToken: tokenInput ? tokenInput : "__KEEP__",
      },
    });
    const data = parseToolJson(res);
    if (res.isError) {
      showToast(data.message || "保存设置失败", true);
      return;
    }
    els.apiKeyInput.value = "";
    els.wbTokenInput.value = "";
    renderWorkspaceInfo(data.scan, data.settings, data.workspaceSource);
    els.settingsPanel.hidden = true;
    showToast("设置已保存");
  } catch (err) {
    showToast(`保存失败: ${err.message}`, true);
  }
});

els.wbProbeBtn.addEventListener("click", async () => {
  const original = els.wbProbeBtn.textContent;
  els.wbProbeBtn.disabled = true;
  els.wbProbeBtn.textContent = "检测中...";
  try {
    const res = await app.callServerTool({
      name: "app_probe_workbuddy",
      arguments: {
        workspacePath: getEffectiveWorkspaceArg(),
        deep: true,
      },
    });
    const data = parseToolJson(res);
    if (data.settings) {
      renderWorkspaceInfo(data.scan, data.settings, data.workspaceSource);
    }
    const check = data.workbuddyCheck;
    if (check?.ok) {
      showToast("CLI 可用，已成功返回改写结果");
    } else if (check?.message) {
      showToast(check.message, true);
    } else {
      showToast("已刷新 CLI 状态");
    }
  } catch (err) {
    showToast(`检测失败: ${err.message}`, true);
  } finally {
    els.wbProbeBtn.disabled = false;
    els.wbProbeBtn.textContent = original;
  }
});

els.sendBtn.addEventListener("click", async () => {
  const text = els.textarea.value.trim();
  if (!text) return;
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    if (res?.isError) {
      showToast("宿主拒绝发送该消息", true);
      return;
    }
    showToast("已发送到当前对话");
  } catch (err) {
    showToast(`发送失败: ${err.message}`, true);
  }
});

els.contextBtn.addEventListener("click", async () => {
  const text = els.textarea.value.trim();
  if (!text) return;
  try {
    await app.updateModelContext({
      content: [{ type: "text", text }],
    });
    showToast("已附着为下一条消息的上下文 Pill");
  } catch (err) {
    showToast(`附着上下文失败: ${err.message}`, true);
  }
});

els.copyBtn.addEventListener("click", async () => {
  const text = els.textarea.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast("已复制到剪贴板");
  } catch {
    els.textarea.select();
    document.execCommand("copy");
    showToast("已复制到剪贴板");
  }
});

els.clearBtn.addEventListener("click", () => {
  els.textarea.value = "";
  state.phase = "idle";
  state.originalText = "";
  state.enhancedText = "";
  renderMatchedFiles([]);
  updateButtons();
});

// Connect to Antigravity host
async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  state.capabilities = app.getHostCapabilities() || {};
  updateButtons();
  await refreshState();
  if (state.workbuddy?.found && !state.workbuddyModels.length) {
    loadWorkbuddyModels(false).catch(() => {});
  }
}

init().catch((err) => {
  showToast(`初始化失败: ${err.message}`, true);
});
