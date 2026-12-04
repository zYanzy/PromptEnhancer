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
    mode: "", // inline | pinned | float
    phase: "idle", // idle | busy | enhanced
    original: "",
    enhanced: "",
    ticker: 0,
    busyStarted: 0,
    tip: null,
    tipTimer: 0,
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

  /* ------------------------------------------------- model label breathing */

  /**
   * Antigravity renders the model selector label in a span that it size-caps
   * (`width/max-width: 164px`), so a long model name always shows as
   * "Orchestrator Gemini 4 N…" — even when the toolbar row is half empty. The cap
   * is not a space problem: with the whole 234px stats block gone the label stays
   * 164px, and forcing the span to `max-content` is the only thing that reveals the
   * full name.
   *
   * So: if that label is truncated, lift the cap and let the row reflow; roll back
   * if the row would start overflowing (narrow window) or the app swaps the span.
   *
   * Inline `!important` is required: Antigravity's layout rules sit in a cascade
   * layer, which beats plain stylesheet overrides but not inline declarations.
   */
  var LABEL_PROPS = ["max-width", "width", "flex"];
  var labelFit = { el: null, applied: false };

  function clearModelFit() {
    if (!labelFit.applied) return;
    for (var i = 0; i < LABEL_PROPS.length; i++) labelFit.el.style.removeProperty(LABEL_PROPS[i]);
    labelFit.applied = false;
    labelFit.el = null;
  }

  function rowOverflowPx(footer) {
    return footer.lastElementChild.getBoundingClientRect().right - footer.getBoundingClientRect().right;
  }

  function fitModelName() {
    if (cfg.fitModelName === false) {
      clearModelFit();
      return;
    }
    var footer = st.card && findFooter(st.card);
    if (!footer) {
      clearModelFit();
      return;
    }

    // Keep an already-fixed label as long as the app has not replaced it.
    if (labelFit.applied && labelFit.el && labelFit.el.isConnected && footer.contains(labelFit.el)) {
      if (rowOverflowPx(footer) > 2) clearModelFit();
      return;
    }
    clearModelFit();

    var label = null;
    var spans = footer.querySelectorAll('span[class*="text-ellipsis"]');
    for (var i = 0; i < spans.length; i++) {
      if (spans[i].scrollWidth > spans[i].clientWidth + 1) {
        label = spans[i];
        break;
      }
    }
    if (!label) return; // nothing truncated

    labelFit.el = label;
    labelFit.applied = true;
    label.style.setProperty("max-width", "none", "important");
    label.style.setProperty("width", "max-content", "important");
    label.style.setProperty("flex", "0 0 auto", "important");

    if (rowOverflowPx(footer) > 2) clearModelFit(); // no room on this window width
  }

  /**
   * Where to place the chip.
   *
   * The footer is genuinely full at this composer width, so ANY inline chip steals
   * width from the model selector and gets its pill clipped — that looked like a
   * broken model button. Pinned mode therefore parks the chip in the empty gutter
   * to the right of the composer card (aligned with the toolbar row), which costs
   * the native layout exactly zero.
   *
   * Only when the window is too narrow for a gutter do we fall back to an inline
   * chip (inserted as its own footer flex item, never inside the model-selector
   * group), and finally to a floating chip above the card.
   */
  function resolveMount(composer) {
    var card =
      composer.closest(".surface-composer-card") ||
      composer.closest(".surface-composer") ||
      composer.parentElement;
    var footer = findFooter(card);

    if (card) {
      var rect = card.getBoundingClientRect();
      if (window.innerWidth - rect.right >= 34) {
        return { mode: "pinned", container: document.body, before: null, card: card };
      }
    }

    if (footer) {
      var actions = null;
      for (var i = footer.children.length - 1; i >= 0; i--) {
        var child = footer.children[i];
        if (child.tagName !== "DIV") continue;
        if (String(child.className || "").indexOf("shrink-0") >= 0) {
          actions = child;
          break;
        }
      }
      return { mode: "inline", container: footer, before: actions, card: card };
    }
    if (card) return { mode: "float", container: document.body, before: null, card: card };
    return null;
  }

  /* ------------------------------------------------------------------ style */

  function ensureStyle() {
    if (document.getElementById("pe-style")) return;
    var css = [
      ".pe-inline-host{display:flex;align-items:center;flex:0 0 auto;position:relative;z-index:2;margin:0 8px 0 6px}",
      ".pe-btn{display:inline-flex;align-items:center;justify-content:center;gap:0;width:28px;height:24px;padding:0;",
      "border-radius:999px;border:1px solid rgba(127,127,127,.32);background:transparent;color:inherit;",
      "font:inherit;font-size:11px;line-height:1;letter-spacing:.2px;cursor:pointer;opacity:.78;",
      "transition:opacity .15s,background .15s,border-color .15s,width .12s;white-space:nowrap;user-select:none}",
      ".pe-txt{display:none}",
      '.pe-btn[data-phase="busy"]{width:auto;gap:4px;padding:0 8px}',
      '.pe-btn[data-phase="busy"] .pe-txt{display:inline}',
      ".pe-btn:hover{opacity:1;background:rgba(127,127,127,.14)}",
      ".pe-btn:active{transform:translateY(.5px)}",
      '.pe-btn[data-phase="busy"]{opacity:.55;cursor:progress}',
      '.pe-btn[data-phase="busy"] .pe-ico{animation:pe-spin 1s linear infinite;display:inline-block}',
      '.pe-btn[data-phase="enhanced"]{opacity:1;color:#4c8dff;border-color:rgba(76,141,255,.55)}',
      '@keyframes pe-spin{to{transform:rotate(360deg)}}',
      ".pe-float{position:fixed;z-index:2147483000;display:flex;align-items:center;pointer-events:auto}",
      ".pe-pinned{position:fixed;z-index:2147483000;display:flex;align-items:center;pointer-events:auto;",
      "opacity:.85;transition:opacity .15s}",
      ".pe-pinned:hover{opacity:1}",
      ".pe-toasts{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:2147483001;",
      "display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}",
      ".pe-toast{max-width:520px;padding:8px 14px;border-radius:10px;font:500 12px/1.5 -apple-system,'Segoe UI',system-ui,sans-serif;",
      "background:rgba(24,24,26,.94);color:#f4f4f5;border:1px solid rgba(255,255,255,.1);",
      "box-shadow:0 8px 24px rgba(0,0,0,.32);opacity:0;transform:translateY(6px);transition:opacity .18s,transform .18s}",
      ".pe-toast.pe-show{opacity:1;transform:translateY(0)}",
      ".pe-toast[data-kind='error']{background:rgba(120,26,30,.96);border-color:rgba(255,120,120,.28)}",
      ".pe-toast[data-kind='ok']{border-color:rgba(76,141,255,.35)}",
      ".pe-tip{position:fixed;z-index:2147483002;max-width:340px;padding:9px 12px 8px;border-radius:10px;",
      "background:rgba(24,24,26,.96);color:#f4f4f5;border:1px solid rgba(255,255,255,.12);",
      "box-shadow:0 10px 28px rgba(0,0,0,.36);font:12px/1.55 -apple-system,'Segoe UI',system-ui,sans-serif;",
      "text-align:left;opacity:0;visibility:hidden;transform:translateY(4px);pointer-events:none;",
      "transition:opacity .14s,transform .14s,visibility .14s}",
      ".pe-tip.pe-show{opacity:1;visibility:visible;transform:none}",
      ".pe-tip-h{font-weight:600;font-size:12.5px;margin-bottom:3px;letter-spacing:.2px}",
      ".pe-tip-row{color:#d6d6db}",
      ".pe-tip-name{font-weight:600}",
      ".pe-tip-path{color:#9a9aa2;word-break:normal;overflow-wrap:anywhere}",
      ".pe-tip-note{margin-top:3px;color:#b9b9c0}",
      ".pe-tip-foot{margin-top:5px;color:#7f7f88;font-size:11px;letter-spacing:.2px}",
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

  /* -------------------------------------------------------- workspace facts */

  /**
   * What workspace is this window actually showing?
   *
   * The daemon only knows the plugin settings (often empty), while one Antigravity
   * window can be a project and another a pure chat. So the chip reads it from the
   * page: the breadcrumb carries the project name, and the path is taken from an
   * opened file's `title` by cutting at the segment that equals that name — which
   * never guesses a parent that the name does not confirm.
   *
   * Cached briefly because the tooltip is rebuilt on every hover / phase change,
   * and invalidated when the URL changes (project switch happens without reload).
   */
  var WS_CACHE = { href: "", at: 0, value: null };
  var PROJECT_ATTR = "Project: ";
  // Antigravity represents "no project" with a sentinel id instead of an absent
  // param, and its title reads "<conversation> - Outside of Project - Antigravity".
  var OUTSIDE_PROJECT_IDS = { "outside-of-project": 1 };
  var OUTSIDE_PROJECT_NAMES = /^(?:outside of project|no project|无项目|无工作区)$/i;

  function baseName(p) {
    var s = String(p || "").replace(/[\\/]+$/, "");
    var i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
    return i >= 0 ? s.slice(i + 1) : s;
  }

  function sameName(a, b) {
    return String(a || "").toLowerCase() === String(b || "").toLowerCase();
  }

  /** Let long paths wrap after separators instead of mid-word ("antig / ravity"). */
  function breakablePath(p) {
    return String(p || "").replace(/([\\/])/g, "$1\u200b");
  }

  function detectWorkspace() {
    var href = location.href;
    if (WS_CACHE.value && WS_CACHE.href === href && Date.now() - WS_CACHE.at < 2000) {
      return WS_CACHE.value;
    }

    var projectId = "";
    try {
      projectId = new URL(href).searchParams.get("project") || "";
    } catch (e) {
      /* keep empty */
    }
    // Only the sentinel counts as "no project": a missing param must not hide a
    // real workspace, since older/newer builds may omit it. The name filter below
    // still catches a "Outside of Project" title when the param is absent.
    var outside = Boolean(projectId) && OUTSIDE_PROJECT_IDS[projectId.toLowerCase()] === 1;

    var name = "";
    if (!outside) {
      var crumb = document.querySelector('a[data-testid="breadcrumb-segment"][aria-label^="Project: "]');
      if (crumb) name = String(crumb.getAttribute("aria-label") || "").slice(PROJECT_ATTR.length).trim();
      if (!name) {
        // Fallback: "<conversation> - <project> - Antigravity"
        var parts = String(document.title || "").split(" - ");
        if (parts.length >= 3 && /antigravity/i.test(parts[parts.length - 1])) {
          name = parts[parts.length - 2].trim();
        }
      }
      if (name && OUTSIDE_PROJECT_NAMES.test(name)) name = "";
    }

    var path = "";
    if (name) {
      var known = String(cfg.workspacePath || "");
      if (known && sameName(baseName(known), name)) path = known;
      if (!path) {
        var nodes = document.querySelectorAll("[title]");
        for (var i = 0; i < nodes.length && !path; i++) {
          var v = String(nodes[i].getAttribute("title") || "");
          if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(v)) continue;
          var sep = v.indexOf("\\") >= 0 ? "\\" : "/";
          var segs = v.split(sep);
          for (var j = segs.length - 1; j > 0; j--) {
            if (sameName(segs[j], name)) {
              path = segs.slice(0, j + 1).join(sep);
              break;
            }
          }
        }
      }
    }

    var value = { name: name, path: path, has: Boolean(name) };
    WS_CACHE = { href: href, at: Date.now(), value: value };
    return value;
  }

  /* -------------------------------------------------------------- tooltip */

  var TIP_ID = "pe-tip";

  function noteFor(hasWorkspace) {
    if (st.phase === "busy") {
      return hasWorkspace ? "正在结合当前工作区上下文增强，请稍候…" : "正在基于输入内容增强，请稍候…";
    }
    if (st.phase === "enhanced") return "点击将还原为增强前的原文，再次点击可重新增强。";
    return hasWorkspace
      ? "点击将结合当前工作区上下文增强输入内容，再次点击可还原原文。"
      : "当前为纯对话窗口，点击将直接基于输入内容进行提示词增强，再次点击可还原原文。";
  }

  function ensureTip() {
    var tip = document.getElementById(TIP_ID);
    if (tip && tip.isConnected) {
      st.tip = tip;
      return tip;
    }
    ensureStyle();
    tip = document.createElement("div");
    tip.id = TIP_ID;
    tip.className = "pe-tip";
    tip.setAttribute("role", "tooltip");
    document.body.appendChild(tip);
    st.tip = tip;
    return tip;
  }

  /** Rebuild the tooltip text: title, workspace line, action line, shortcut. */
  function fillTip(tip) {
    var ws = detectWorkspace();
    tip.textContent = "";

    var head = document.createElement("div");
    head.className = "pe-tip-h";
    head.textContent = "提示词增强";
    tip.appendChild(head);

    var row = document.createElement("div");
    row.className = "pe-tip-row";
    row.appendChild(document.createTextNode("当前工作区："));
    if (ws.has) {
      var nameEl = document.createElement("span");
      nameEl.className = "pe-tip-name";
      nameEl.textContent = ws.name;
      row.appendChild(nameEl);
      if (ws.path) {
        var pathEl = document.createElement("span");
        pathEl.className = "pe-tip-path";
        pathEl.textContent = "（" + breakablePath(ws.path) + "）";
        row.appendChild(pathEl);
      }
    } else {
      row.appendChild(document.createTextNode("无工作区"));
    }
    tip.appendChild(row);

    var note = document.createElement("div");
    note.className = "pe-tip-row pe-tip-note";
    note.textContent = noteFor(ws.has);
    tip.appendChild(note);

    var foot = document.createElement("div");
    foot.className = "pe-tip-foot";
    foot.textContent = st.phase === "busy" ? "" : "Ctrl+Alt+E";
    if (foot.textContent) tip.appendChild(foot);
    return ws;
  }

  function placeTip() {
    var tip = st.tip;
    if (!tip || !tip.isConnected || !tip.classList.contains("pe-show") || !st.btn) return;
    var b = st.btn.getBoundingClientRect();
    var w = tip.offsetWidth;
    var h = tip.offsetHeight;
    var left = Math.min(Math.max(8, b.right - w), Math.max(8, window.innerWidth - w - 8));
    var top = b.top - h - 8;
    if (top < 8) top = b.bottom + 8;
    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(top) + "px";
  }

  function showTip() {
    if (!st.btn || st.disposed) return;
    clearTimeout(st.tipTimer);
    var tip = ensureTip();
    var ws = fillTip(tip);
    st.btn.setAttribute("aria-describedby", TIP_ID);
    st.btn.setAttribute("aria-label", tipAria(ws.has));
    tip.classList.add("pe-show");
    placeTip();
  }

  function hideTip(immediate) {
    clearTimeout(st.tipTimer);
    var tip = st.tip || document.getElementById(TIP_ID);
    if (!tip) return;
    if (immediate) tip.classList.remove("pe-show");
    else st.tipTimer = setTimeout(function () { tip.classList.remove("pe-show"); }, 80);
  }

  function tipAria(hasWorkspace) {
    if (st.phase === "busy") return "正在增强提示词";
    if (st.phase === "enhanced") return "还原提示词";
    return hasWorkspace ? "增强提示词（当前工作区：" + detectWorkspace().name + "）" : "增强提示词（无工作区）";
  }

  /** Keep the visible tooltip in sync after a phase change. */
  function syncTip() {
    var tip = st.tip;
    if (!tip || !tip.isConnected || !tip.classList.contains("pe-show")) return;
    fillTip(tip);
    placeTip();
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
      label.textContent = "0s";
      st.btn.disabled = true;
      st.btn.setAttribute("aria-label", "正在增强提示词");
      syncTip();
      stopTicker();
      st.ticker = setInterval(function () {
        if (!st.btn) return;
        var s = Math.round((Date.now() - st.busyStarted) / 1000);
        st.btn.querySelector(".pe-txt").textContent = s + "s";
      }, 1000);
      return;
    }
    stopTicker();
    st.btn.disabled = false;
    if (phase === "enhanced") {
      icon.textContent = "↩";
      label.textContent = "";
      st.btn.setAttribute("aria-label", "还原提示词");
    } else {
      icon.textContent = "✦";
      label.textContent = "";
      st.btn.setAttribute("aria-label", "增强提示词");
    }
    syncTip();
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
    btn.innerHTML = '<span class="pe-ico">✦</span><span class="pe-txt"></span>';
    // No native `title`: the chip shows a custom tooltip so the copy can carry the
    // workspace name/path and the current action, and can be styled/wrapped.
    btn.setAttribute("aria-label", "增强提示词");
    btn.addEventListener("mousedown", function (e) {
      e.preventDefault(); // keep the caret in the composer
    });
    btn.addEventListener("mouseenter", showTip);
    btn.addEventListener("mouseleave", function () {
      hideTip();
    });
    btn.addEventListener("focus", showTip);
    btn.addEventListener("blur", function () {
      hideTip(true);
    });
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      hideTip(true);
      toggle();
    });
    return btn;
  }

  function detachChip() {
    hideTip(true);
    if (st.host) {
      st.host.remove();
      st.host = null;
      st.btn = null;
    }
    st.mode = "";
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
    fitModelName();

    var modeChanged = st.mode && st.mode !== plan.mode;
    if (modeChanged) detachChip();

    if (st.host && st.host.isConnected) {
      if (st.host.parentElement === plan.container) {
        // Same container: make sure it still sits in the right slot (React may
        // reorder its own children around ours).
        if (st.host.nextElementSibling === plan.before && (!plan.before || plan.before.parentElement === plan.container)) {
          if (plan.mode !== "inline") placeAnchor();
          return;
        }
        if (plan.before && plan.before.parentElement === plan.container) {
          plan.container.insertBefore(st.host, plan.before);
        } else {
          plan.container.appendChild(st.host);
        }
        return;
      }
      detachChip();
    }

    detachChip();
    ensureStyle();
    var host = document.createElement("div");
    host.className =
      plan.mode === "inline" ? "pe-inline-host" : plan.mode === "pinned" ? "pe-pinned" : "pe-float pe-inline-host";
    var btn = createChip();
    host.appendChild(btn);
    if (plan.before && plan.before.parentElement === plan.container) {
      plan.container.insertBefore(host, plan.before);
    } else {
      plan.container.appendChild(host);
    }
    st.host = host;
    st.btn = btn;
    st.mode = plan.mode;
    setPhase(st.phase === "busy" ? "idle" : st.phase);
    if (plan.mode !== "inline") placeAnchor();
  }

  /** Keep the out-of-flow chip glued to the composer while the layout moves. */
  function placeAnchor() {
    if (!st.host || !st.card) return;
    var cardRect = st.card.getBoundingClientRect();
    if (!cardRect.width) return;
    if (st.mode !== "inline") {
      if (st.mode === "pinned") {
        var footer = findFooter(st.card) || st.card;
        var fr = footer.getBoundingClientRect();
        st.host.style.left = Math.round(cardRect.right + 8) + "px";
        st.host.style.top = Math.round(fr.top + (fr.height - 24) / 2) + "px";
      } else {
        st.host.style.left = Math.max(8, cardRect.right - 92) + "px";
        st.host.style.top = Math.max(8, cardRect.top - 30) + "px";
      }
    }
    placeTip();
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
      // Prefer the workspace of *this* window: the daemon's settings can be empty
      // (or belong to another window), while the page always knows its project.
      // A pure chat must opt out explicitly; otherwise the sidecar falls back to
      // its configured or most recently used workspace.
      var ws = detectWorkspace();
      var data = await post("/enhance", {
        prompt: prompt,
        workspacePath: ws.has ? cfg.workspacePath || ws.path || "" : "__NONE__",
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
    clearModelFit();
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
    clearTimeout(st.tipTimer);
    detachChip();
    var tip = document.getElementById(TIP_ID);
    if (tip) tip.remove();
    st.tip = null;
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("keydown", onKeydown, true);
    window.removeEventListener("resize", placeAnchor);
    window.removeEventListener("scroll", placeAnchor, true);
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
    window.addEventListener("resize", placeAnchor);
    window.addEventListener("scroll", placeAnchor, true);

    // Safety net: React re-renders can drop foreign nodes, and the composer can
    // be swapped when switching conversations.
    st.timers.push(setInterval(mount, 1500));
    st.timers.push(setInterval(placeAnchor, 500));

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
          workspace: (function (w) {
            return { name: w.name, path: w.path, hasWorkspace: w.has };
          })(detectWorkspace()),
          tooltip: st.tip ? st.tip.classList.contains("pe-show") : false,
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
