/**
 * Page-side injector. Runs inside Antigravity's renderer (injected over CDP).
 *
 * Responsibilities
 *  - put an "增强 / 还原" chip into the native composer toolbar
 *  - read / replace the composer text (Lexical-aware)
 *  - talk to the local sidecar for enhancement, render status toasts
 *
 * Contract with the daemon:
 *   window.__PE_CONFIG__ = { sidecar, token, build, workspacePath? }
 *   window.__promptEnhancer = { version, build, dispose, toggle, diag }
 */
(function () {
  "use strict";

  var VERSION = "1.0.0";
  var cfg = window.__PE_CONFIG__ || {};
  if (!cfg.sidecar) return;

  var prev = window.__promptEnhancer;
  if (prev && prev.build === cfg.build && !prev.dead) return;
  try {
    prev && prev.dispose && prev.dispose();
  } catch (e) {
    /* ignore */
  }

  var COMPOSER_SELECTORS = [
    '[contenteditable="true"][aria-label="Message input"]',
    '.surface-composer-card [contenteditable="true"]',
    '.surface-composer [contenteditable="true"]',
    '[data-ag-cs-caret-host] [contenteditable="true"]',
  ];
  var FOOTER_SELECTOR = ".agy-composer-footer";

  var st = {
    composer: null,
    card: null,
    host: null,
    btn: null,
    phase: "idle", // idle | busy | enhanced
    original: "",
    enhanced: "",
    ticker: 0,
    busyStarted: 0,
    disposed: false,
    watchers: [],
    timers: [],
  };

  /* ------------------------------------------------------------------ utils */

  function frame(n) {
    n = n || 1;
    return new Promise(function (resolve) {
      var left = n;
      var step = function () {
        if (--left <= 0) resolve();
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  function wait(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  function norm(text) {
    return String(text == null ? "" : text)
      .replace(/\r\n/g, "\n")
      .replace(/\u00a0/g, " ")
      .replace(/\u200b/g, "")
      .split("\n")
      .map(function (line) {
        return line.replace(/[ \t]+$/, "");
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function readComposer(el) {
    if (!el) return "";
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return el.value || "";
    return el.innerText || el.textContent || "";
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    var r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 12) return false;
    var cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  }

  /* -------------------------------------------------------------- composer */

  function resolveComposer() {
    for (var i = 0; i < COMPOSER_SELECTORS.length; i++) {
      var nodes = document.querySelectorAll(COMPOSER_SELECTORS[i]);
      for (var j = 0; j < nodes.length; j++) {
        if (visible(nodes[j])) return nodes[j];
      }
    }
    // Heuristic: the lowest visible editable box in the viewport is the composer.
    var best = null;
    var bestBottom = -1;
    var all = document.querySelectorAll('textarea, [contenteditable="true"]');
    for (var k = 0; k < all.length; k++) {
      var node = all[k];
      if (!visible(node)) continue;
      if (node.closest(".pe-float")) continue;
      var rect = node.getBoundingClientRect();
      if (rect.width < 240) continue;
      if (rect.bottom > bestBottom) {
        bestBottom = rect.bottom;
        best = node;
      }
    }
    return best;
  }

  function findFooter(card) {
    if (!card) return null;
    return card.querySelector(FOOTER_SELECTOR) || card.querySelector('[class*="composer-footer"]');
  }

  /** Where to place the chip: first group of the native footer, else floating. */
  function resolveMount(composer) {
    var card =
      composer.closest(".surface-composer-card") ||
      composer.closest(".surface-composer") ||
      composer.parentElement;
    var footer = findFooter(card);
    if (footer) {
      var group = null;
      for (var i = 0; i < footer.children.length; i++) {
        var child = footer.children[i];
        if (child.tagName !== "DIV") continue;
        var cls = String(child.className || "");
        if (cls.indexOf("shrink-0") >= 0) continue; // right-side action group
        group = child;
        break;
      }
      if (group) return { mode: "inline", container: group, card: card };
      return { mode: "inline", container: footer, card: card };
    }
    if (card) return { mode: "float", container: document.body, card: card };
    return null;
  }

  /* ------------------------------------------------------------------ style */

  function ensureStyle() {
    if (document.getElementById("pe-style")) return;
    var css = [
      ".pe-inline-host{display:flex;align-items:center;margin-left:2px;flex:0 0 auto}",
      ".pe-btn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border-radius:999px;",
      "border:1px solid rgba(127,127,127,.32);background:transparent;color:inherit;font:inherit;font-size:11px;",
      "line-height:1;letter-spacing:.2px;cursor:pointer;opacity:.78;transition:opacity .15s,background .15s,border-color .15s;",
      "white-space:nowrap;user-select:none}",
      ".pe-btn:hover{opacity:1;background:rgba(127,127,127,.14)}",
      ".pe-btn:active{transform:translateY(.5px)}",
      '.pe-btn[data-phase="busy"]{opacity:.55;cursor:progress}',
      '.pe-btn[data-phase="busy"] .pe-ico{animation:pe-spin 1s linear infinite;display:inline-block}',
      '.pe-btn[data-phase="enhanced"]{opacity:1;color:#4c8dff;border-color:rgba(76,141,255,.55)}',
      '@keyframes pe-spin{to{transform:rotate(360deg)}}',
      ".pe-float{position:fixed;z-index:2147483000;display:flex;align-items:center;pointer-events:auto}",
      ".pe-toasts{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:2147483001;",
      "display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}",
      ".pe-toast{max-width:520px;padding:8px 14px;border-radius:10px;font:500 12px/1.5 -apple-system,'Segoe UI',system-ui,sans-serif;",
      "background:rgba(24,24,26,.94);color:#f4f4f5;border:1px solid rgba(255,255,255,.1);",
      "box-shadow:0 8px 24px rgba(0,0,0,.32);opacity:0;transform:translateY(6px);transition:opacity .18s,transform .18s}",
      ".pe-toast.pe-show{opacity:1;transform:translateY(0)}",
      ".pe-toast[data-kind='error']{background:rgba(120,26,30,.96);border-color:rgba(255,120,120,.28)}",
      ".pe-toast[data-kind='ok']{border-color:rgba(76,141,255,.35)}",
    ].join("");
    var style = document.createElement("style");
    style.id = "pe-style";
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  /* ------------------------------------------------------------------ toast */

  function toast(text, kind, ms) {
    ensureStyle();
    var wrap = document.getElementById("pe-toasts");
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.id = "pe-toasts";
      wrap.className = "pe-toasts";
      document.body.appendChild(wrap);
    }
    positionToasts(wrap);
    var box = document.createElement("div");
    box.className = "pe-toast";
    box.dataset.kind = kind || "ok";
    box.textContent = text;
    wrap.appendChild(box);
    requestAnimationFrame(function () {
      box.classList.add("pe-show");
    });
    var ttl = ms || 2600;
    setTimeout(function () {
      box.classList.remove("pe-show");
      setTimeout(function () {
        box.remove();
        if (wrap && !wrap.childElementCount) wrap.remove();
      }, 220);
    }, ttl);
  }

  /** Keep status toasts just above the composer instead of covering it. */
  function positionToasts(wrap) {
    if (!wrap) return;
    var card = st.card || (st.composer && st.composer.closest(".surface-composer-card"));
    if (!card) {
      wrap.style.left = "50%";
      wrap.style.bottom = "26px";
      return;
    }
    var r = card.getBoundingClientRect();
    wrap.style.left = Math.round(r.left + r.width / 2) + "px";
    wrap.style.bottom = Math.max(12, Math.round(window.innerHeight - r.top + 10)) + "px";
    wrap.style.maxWidth = Math.round(Math.min(620, Math.max(240, r.width - 24))) + "px";
  }

  /* ------------------------------------------------------------------- chip */

  function setPhase(phase) {
    st.phase = phase;
    if (!st.btn) return;
    st.btn.dataset.phase = phase;
    var icon = st.btn.querySelector(".pe-ico");
    var label = st.btn.querySelector(".pe-txt");
    if (phase === "busy") {
      st.busyStarted = Date.now();
      icon.textContent = "◌";
      label.textContent = "增强中";
      st.btn.disabled = true;
      st.btn.title = "正在结合工作区上下文增强…";
      stopTicker();
      st.ticker = setInterval(function () {
        if (!st.btn) return;
        var s = Math.round((Date.now() - st.busyStarted) / 1000);
        st.btn.querySelector(".pe-txt").textContent = "增强中 " + s + "s";
      }, 1000);
      return;
    }
    stopTicker();
    st.btn.disabled = false;
    if (phase === "enhanced") {
      icon.textContent = "↩";
      label.textContent = "还原";
      st.btn.title = "还原为原始提示词（若已手动编辑则改为再次增强）· Ctrl+Alt+E";
    } else {
      icon.textContent = "✦";
      label.textContent = "增强";
      st.btn.title = "结合当前工作区上下文增强提示词 · Ctrl+Alt+E";
    }
  }

  function stopTicker() {
    if (st.ticker) {
      clearInterval(st.ticker);
      st.ticker = 0;
    }
  }

  function createChip() {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pe-btn";
    btn.dataset.phase = st.phase;
    btn.innerHTML = '<span class="pe-ico">✦</span><span class="pe-txt">增强</span>';
    btn.title = "结合当前工作区上下文增强提示词 · Ctrl+Alt+E";
    btn.addEventListener("mousedown", function (e) {
      e.preventDefault(); // keep the caret in the composer
    });
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      toggle();
    });
    return btn;
  }

  function detachChip() {
    if (st.host) {
      st.host.remove();
      st.host = null;
      st.btn = null;
    }
  }

  /* ------------------------------------------------------------ text writing */

  function clearLexical(editor) {
    if (!editor || typeof editor.update !== "function") return false;
    try {
      editor.update(function () {
        var map = editor._editorState && editor._editorState._nodeMap;
        var root = map && map.get("root");
        if (root && typeof root.clear === "function") root.clear();
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  function selectAll(el) {
    try {
      var sel = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {
      /* ignore */
    }
  }

  function pasteInto(el, text) {
    var dt = new DataTransfer();
    dt.setData("text/plain", text);
    var ev = new ClipboardEvent("paste", {
      clipboardData: dt,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(ev);
  }

  function setNativeValue(el, value) {
    var proto =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** Replace the whole composer content. Returns true when the DOM agrees. */
  async function writeComposer(el, text) {
    if (!el) return false;
    var target = String(text == null ? "" : text);
    try {
      el.focus();
    } catch (e) {
      /* ignore */
    }

    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      setNativeValue(el, target);
      return norm(readComposer(el)) === norm(target);
    }

    var editor = el.__lexicalEditor || el.__lexicalEditor;
    var lexOk = clearLexical(editor);
    if (!lexOk) selectAll(el);
    await frame(2);

    pasteInto(el, target);
    await wait(120);
    if (norm(readComposer(el)) === norm(target)) return true;

    // Fallback for plain contenteditable: native insertText, line by line.
    if (lexOk) clearLexical(editor);
    else selectAll(el);
    await frame(2);
    el.focus();
    var lines = target.split("\n");
    for (var i = 0; i < lines.length; i++) {
      if (lines[i]) document.execCommand("insertText", false, lines[i]);
      if (i < lines.length - 1) document.execCommand("insertLineBreak", false, null);
      await frame(1);
    }
    await wait(120);
    return norm(readComposer(el)) === norm(target);
  }

  /* ------------------------------------------------------------------ mount */

  function mount() {
    if (st.disposed) return;
    var composer = resolveComposer();
    if (!composer) return;
    if (st.composer && st.composer !== composer) detachChip();
    st.composer = composer;

    var plan = resolveMount(composer);
    if (!plan) return;
    st.card = plan.card;

    if (st.host && st.host.isConnected && st.host.parentElement === plan.container) return;

    detachChip();
    ensureStyle();
    var host = document.createElement("div");
    host.className = plan.mode === "inline" ? "pe-inline-host" : "pe-float pe-inline-host";
    var btn = createChip();
    host.appendChild(btn);
    plan.container.appendChild(host);
    st.host = host;
    st.btn = btn;
    setPhase(st.phase === "busy" ? "idle" : st.phase);
    if (plan.mode === "float") placeFloat();
  }

  function placeFloat() {
    if (!st.host || !st.card || st.host.className.indexOf("pe-float") < 0) return;
    var r = st.card.getBoundingClientRect();
    if (!r.width) return;
    st.host.style.left = Math.max(8, r.right - 92) + "px";
    st.host.style.top = Math.max(8, r.top - 30) + "px";
  }

  /* ---------------------------------------------------------------- network */

  function sidecarUrl(p) {
    return String(cfg.sidecar).replace(/\/+$/, "") + p;
  }

  async function post(path, body, timeoutMs) {
    var ac = new AbortController();
    var timer = setTimeout(function () {
      ac.abort();
    }, timeoutMs || 180000);
    try {
      var res = await fetch(sidecarUrl(path), {
        method: "POST",
        headers: { "content-type": "application/json", "x-pe-token": cfg.token || "" },
        body: JSON.stringify(body || {}),
        signal: ac.signal,
      });
      var data = null;
      try {
        data = await res.json();
      } catch (e) {
        data = null;
      }
      if (!res.ok) {
        var msg = (data && (data.message || data.error)) || "sidecar " + res.status;
        throw new Error(msg);
      }
      return data || {};
    } catch (err) {
      if (err && err.name === "AbortError") throw new Error("增强超时，请稍后重试");
      if (err instanceof TypeError) {
        throw new Error("本地守护进程未运行：请执行 start-enhancer.cmd");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function methodLabel(method) {
    if (method === "workbuddy") return "WorkBuddy 已增强";
    if (method === "llm") return "模型已增强";
    return "已按本地模板增强";
  }

  /* ------------------------------------------------------------------- main */

  async function toggle() {
    if (st.phase === "busy") return;
    var el = resolveComposer();
    if (!el) {
      toast("没找到输入框，请先点一下对话输入区", "error");
      return;
    }

    if (st.phase === "enhanced") {
      var current = readComposer(el);
      if (norm(current) === norm(st.enhanced)) {
        var reverted = await writeComposer(el, st.original);
        setPhase("idle");
        toast(reverted ? "已还原原提示词" : "还原写入失败，请手动撤销", reverted ? "ok" : "error");
        return;
      }
      setPhase("idle");
    }

    var prompt = readComposer(el).trim();
    if (!prompt) {
      toast("先在输入框里写点内容，再点增强");
      return;
    }

    setPhase("busy");
    try {
      var data = await post("/enhance", {
        prompt: prompt,
        workspacePath: cfg.workspacePath || "",
      });
      var written = await writeComposer(el, data.enhancedPrompt || "");
      if (!written) throw new Error("已生成增强结果，但写入输入框失败");
      st.original = prompt;
      st.enhanced = data.enhancedPrompt || "";
      setPhase("enhanced");
      var secs = ((data.durationMs || 0) / 1000).toFixed(1);
      toast(methodLabel(data.methodUsed) + " · " + secs + "s", "ok");
    } catch (err) {
      setPhase("idle");
      toast((err && err.message) || String(err), "error", 6000);
    }
  }

  /* --------------------------------------------------------------- watchers */

  function schedule() {
    if (st.disposed || st.pending) return;
    st.pending = true;
    requestAnimationFrame(function () {
      st.pending = false;
      if (!st.disposed) mount();
    });
  }

  function onInput(e) {
    if (st.phase !== "enhanced") return;
    if (!st.composer || (e.target !== st.composer && !st.composer.contains(e.target))) return;
    if (norm(readComposer(st.composer)) !== norm(st.enhanced)) setPhase("idle");
  }

  function onKeydown(e) {
    if (!e.ctrlKey || !e.altKey) return;
    if (String(e.key).toLowerCase() !== "e") return;
    e.preventDefault();
    e.stopPropagation();
    toggle();
  }

  function dispose() {
    st.disposed = true;
    stopTicker();
    st.watchers.forEach(function (w) {
      try {
        w.disconnect();
      } catch (e) {
        /* ignore */
      }
    });
    st.watchers = [];
    st.timers.forEach(function (t) {
      clearInterval(t);
      clearTimeout(t);
    });
    st.timers = [];
    detachChip();
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("keydown", onKeydown, true);
    window.removeEventListener("resize", placeFloat);
    window.removeEventListener("scroll", placeFloat, true);
    var style = document.getElementById("pe-style");
    if (style) style.remove();
    var toasts = document.getElementById("pe-toasts");
    if (toasts) toasts.remove();
    if (window.__promptEnhancer && window.__promptEnhancer.dead !== true) {
      window.__promptEnhancer.dead = true;
    }
  }

  function start() {
    st.disposed = false;
    ensureStyle();
    mount();

    var mo = new MutationObserver(schedule);
    mo.observe(document.documentElement, { childList: true, subtree: true });
    st.watchers.push(mo);

    document.addEventListener("input", onInput, true);
    document.addEventListener("keydown", onKeydown, true);
    window.addEventListener("resize", placeFloat);
    window.addEventListener("scroll", placeFloat, true);

    // Safety net: React re-renders can drop foreign nodes, and the composer can
    // be swapped when switching conversations.
    st.timers.push(setInterval(mount, 1500));
    st.timers.push(setInterval(placeFloat, 500));

    window.__promptEnhancer = {
      version: VERSION,
      build: cfg.build || "",
      token: cfg.token || "",
      sidecar: cfg.sidecar || "",
      dead: false,
      install: start,
      dispose: dispose,
      toggle: toggle,
      read: function () {
        return readComposer(resolveComposer());
      },
      diag: function () {
        var el = resolveComposer();
        var plan = el ? resolveMount(el) : null;
        return {
          version: VERSION,
          build: cfg.build || "",
          sidecar: cfg.sidecar,
          phase: st.phase,
          composer: el
            ? {
                tag: el.tagName,
                aria: el.getAttribute("aria-label") || "",
                lexical: Boolean(el.__lexicalEditor),
                rect: (function (r) {
                  return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
                })(el.getBoundingClientRect()),
              }
            : null,
          mount: plan ? { mode: plan.mode, footer: Boolean(findFooter(plan.card)) } : null,
          mounted: Boolean(st.host && st.host.isConnected),
        };
      },
    };
  }

  try {
    start();
  } catch (err) {
    console.error("[prompt-enhancer] injector failed", err);
  }
})();
