export const HTML_PREVIEW_ANNOTATE_SCRIPT = String.raw`// @alook-annotate-script-start
  let annotating = false;
  let nextPickId = 0;
  const pickedEls = new Map();
  let pinIds = [];
  let activePinId = null;
  let hoveredEl = null;
  let overlayHost = null;
  let cursorStyle = null;
  let hoverBox = null;
  let pinsLayer = null;
  let hoverRaf = 0;
  let redrawRaf = 0;
  let flushRaf = 0;
  let flushTimer = 0;
  let savedOpacity = null;
  let lastPtX = -1;
  let lastPtY = -1;
  const CURSOR_CSS =
    'html[data-alook-annotating="1"],html[data-alook-annotating="1"] *' +
    "{cursor:crosshair!important;user-select:none!important}";
  const ANNOTATE_CSS =
    ":host{position:fixed!important;inset:0!important;display:block!important;margin:0!important;" +
    "padding:0!important;border:0!important;background:transparent!important;" +
    "pointer-events:none!important;z-index:2147483647!important}" +
    ".ov{position:fixed;inset:0;pointer-events:none;overflow:hidden}" +
    ".hv,.hl{position:fixed;box-sizing:border-box;border-radius:4px;pointer-events:none}" +
    ".hv{display:none;border:2px solid var(--alook-annotate-accent,#2563eb);" +
    "background:color-mix(in oklab,var(--alook-annotate-accent,#2563eb) 10%,transparent)}" +
    ".hl{border:1.5px solid var(--alook-annotate-accent,#2563eb);" +
    "background:color-mix(in oklab,var(--alook-annotate-accent,#2563eb) 6%,transparent)}" +
    ".hl.on{border-width:2px;" +
    "background:color-mix(in oklab,var(--alook-annotate-accent,#2563eb) 14%,transparent)}" +
    ".pin{position:fixed;display:flex;align-items:center;justify-content:center;min-width:18px;height:18px;" +
    "padding:0 5px;border-radius:999px;background:var(--alook-annotate-accent,#2563eb);" +
    "color:var(--alook-annotate-fg,#fff);" +
    "font:600 11px/1 system-ui,-apple-system,sans-serif;box-shadow:0 1px 3px rgb(0 0 0 / 28%);" +
    "pointer-events:none}" +
    ".pin.on{transform:scale(1.12);outline:2px solid var(--alook-annotate-ring,#fff)}";
  const BLOCKED_EVENTS = ["pointerdown", "mousedown", "pointerup", "mouseup", "dblclick", "contextmenu", "submit"];
  const SRC_ROOTS = new Set(["src", "app", "pages", "components", "lib", "packages", "features", "views", "routes"]);
  const SKIP_NAV_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "TEMPLATE", "HEAD", "BR", "WBR"]);
  const SKIP_FIBERS = new Set([
    "Fragment", "Suspense", "StrictMode", "Profiler", "Portal", "Slot", "Primitive", "Presence", "Provider",
    "Consumer", "Context", "ErrorBoundary", "RedirectBoundary", "NotFoundBoundary", "LayoutRouter",
    "OuterLayoutRouter", "InnerLayoutRouter", "AppRouter", "HotReload", "ReactDevOverlay",
    "ScrollAndFocusHandler", "RenderFromTemplateContext",
  ]);
  const isPosInt = (n) => typeof n === "number" && Number.isInteger(n) && n > 0;
  const cleanField = (raw, maxLen) =>
    String(raw || "").slice(0, maxLen * 4).replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
  const cssEsc = (val) =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(val)
      : String(val).replace(/([^\w-])/g, "\\$1");
  function isHashToken(cls) {
    if (!cls || cls.length > 40 || /[:[\]()]/.test(cls)) return true;
    if (/^(?:css|sc|tw)-[a-z0-9]{4,}$/i.test(cls) || /_[a-z0-9]{5,}$/i.test(cls)) return true;
    return cls.length >= 8 && /[a-z]/i.test(cls) && /\d/.test(cls) && !/[-_]/.test(cls);
  }
  function buildSelector(el) {
    const parts = [];
    for (let cur = el, depth = 0; cur && cur.nodeType === 1 && depth < 4; depth += 1, cur = cur.parentElement) {
      if (cur === document.body || cur === document.documentElement) break;
      const id = typeof cur.id === "string" ? cur.id.trim() : "";
      if (id && id.length <= 48 && !/^\d+$/.test(id) && !isHashToken(id)) {
        parts.unshift("#" + cssEsc(id));
        break;
      }
      let seg = cleanField(cur.tagName, 32).toLowerCase() || "el";
      const classes = [];
      for (let i = 0; cur.classList && i < cur.classList.length && classes.length < 2; i += 1) {
        if (!isHashToken(cur.classList[i])) classes.push("." + cssEsc(cur.classList[i]));
      }
      if (classes.length) {
        seg += classes.join("");
      } else if (cur.parentElement) {
        let same = 0;
        let idx = 1;
        for (const sib of cur.parentElement.children) {
          if (sib.tagName !== cur.tagName) continue;
          same += 1;
          if (sib === cur) idx = same;
        }
        if (same > 1) seg += ":nth-of-type(" + idx + ")";
      }
      parts.unshift(seg);
    }
    return cleanField(parts.join(" > "), 200);
  }
  function extractElementText(el) {
    const direct = cleanField(typeof el.innerText === "string" ? el.innerText : el.textContent, 160);
    if (direct || typeof el.getAttribute !== "function") return direct;
    const fb = el.getAttribute("aria-label") || el.getAttribute("alt")
      || el.getAttribute("title") || el.getAttribute("placeholder") || "";
    return cleanField(fb, 160);
  }
  function sanitizeSource(rawFile, rawLine) {
    if (typeof rawFile !== "string" || !rawFile) return "";
    let s = rawFile.slice(0, 512).replace(/\\/g, "/");
    const q = s.search(/[?#]/);
    if (q >= 0) s = s.slice(0, q);
    const scheme = s.indexOf("://");
    if (scheme >= 0) {
      const after = s.slice(scheme + 3);
      const slash = after.indexOf("/");
      s = slash >= 0 ? after.slice(slash) : "";
    }
    const segs = s.split("/").filter((seg) => seg && seg !== "." && seg !== "..");
    if (!segs.length || segs.some((seg) => seg.toLowerCase() === "node_modules")) return "";
    if (segs[0] === "@fs") segs.shift();
    if (segs[0] && /^[a-zA-Z](?::|%3a)$/i.test(segs[0])) segs.shift();
    if (!segs.length) return "";
    const firstSrc = segs.slice(0, -1).findIndex((seg) => SRC_ROOTS.has(seg.toLowerCase()));
    const firstHome = segs.findIndex((seg) => {
      const low = seg.toLowerCase();
      return low === "users" || low === "home";
    });
    if (firstHome >= 0 && (firstSrc < 0 || firstHome < firstSrc)) {
      if (firstHome + 2 >= segs.length) return "";
      segs.splice(0, firstHome + 2);
    }
    const anchor = segs.slice(0, -1).findIndex((seg) => SRC_ROOTS.has(seg.toLowerCase()));
    const file = cleanField((anchor >= 0 ? segs.slice(anchor) : segs.slice(-2)).join("/"), 184);
    return !file ? "" : isPosInt(rawLine) ? file + ":" + rawLine : file;
  }
  function parseDebugStack(err) {
    const stack = err && typeof err.stack === "string" ? err.stack : "";
    if (!stack) return "";
    for (const raw of stack.slice(0, 2048).split("\n").slice(0, 16)) {
      let line = raw.trim();
      if (!line || line.startsWith("Error")) continue;
      if (line.endsWith(")")) {
        const open = line.lastIndexOf("(");
        if (open >= 0) line = line.slice(open + 1, -1);
      } else {
        const at = line.indexOf("@");
        const sc = line.indexOf("://");
        if (at >= 0 && (sc < 0 || at < sc)) line = line.slice(at + 1);
        else if (line.startsWith("at ")) line = line.slice(3).trim();
      }
      const c2 = line.lastIndexOf(":");
      const c1 = c2 > 0 ? line.lastIndexOf(":", c2 - 1) : -1;
      const lineNo = c1 > 0 ? Number(line.slice(c1 + 1, c2)) : 0;
      if (!isPosInt(lineNo) || !isPosInt(Number(line.slice(c2 + 1)))) continue;
      const src = sanitizeSource(line.slice(0, c1), lineNo);
      if (src) return src;
    }
    return "";
  }
  function readFiberName(type, depth) {
    if (!type || depth > 3) return "";
    if (typeof type === "function") return typeof type.displayName === "string" ? type.displayName : type.name || "";
    if (typeof type !== "object") return "";
    if (typeof type.displayName === "string" && type.displayName) return type.displayName;
    return type.render ? readFiberName(type.render, depth + 1) : type.type ? readFiberName(type.type, depth + 1) : "";
  }
  function extractReactContext(el) {
    try {
      const key = Object.keys(el)
        .find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
      const fiber = key ? el[key] : null;
      if (!fiber || typeof fiber !== "object") return null;
      const names = [];
      let source = "";
      const seen = new Set();
      for (let cur = fiber, steps = 0; cur && typeof cur === "object" && steps < 64 && !seen.has(cur); steps += 1) {
        seen.add(cur);
        if (!source) {
          const ds = cur._debugSource || (cur._debugOwner && cur._debugOwner._debugSource);
          if (ds && typeof ds === "object") source = sanitizeSource(ds.fileName, ds.lineNumber);
          if (!source && cur._debugStack) source = parseDebugStack(cur._debugStack);
        }
        const raw = cleanField(readFiberName(cur.type, 0), 64);
        if (raw.length >= 2 && /^[A-Z][A-Za-z0-9_$]*$/.test(raw) && !SKIP_FIBERS.has(raw) && names[0] !== raw) {
          if (names.length < 4) names.unshift(raw);
        }
        if (names.length >= 4 && source) break;
        cur = cur.return;
      }
      const components = names.length ? cleanField(names.join(" > "), 200) : "";
      return components || source ? { components, source } : null;
    } catch {
      return null;
    }
  }
  function hitTestElement(x, y) {
    const root = document.documentElement;
    if (!root || x < 0 || y < 0 || x >= root.clientWidth || y >= root.clientHeight) return null;
    if (typeof document.elementFromPoint !== "function") return null;
    let el = document.elementFromPoint(x, y);
    for (let d = 0; d < 8 && el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === "function"; d += 1) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el || el === root || el === document.body) return null;
    if (typeof el.closest === "function" && el.closest("[data-alook-annotator]")) return null;
    if (el.namespaceURI === "http://www.w3.org/2000/svg" && typeof el.closest === "function") {
      el = el.closest("svg") || el;
    }
    return el;
  }
  function cancelRaf(id) {
    if (id && typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
    return 0;
  }
  function makeEl(tag, cls) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }
  function applyRect(node, r) {
    node.style.left = r.left + "px";
    node.style.top = r.top + "px";
    node.style.width = r.width + "px";
    node.style.height = r.height + "px";
  }
  function makeBox(cls, r) {
    const node = makeEl("div", cls);
    applyRect(node, r);
    return node;
  }
  function rectOf(el) {
    const r = el && el.isConnected ? el.getBoundingClientRect() : null;
    return r && (r.width > 0 || r.height > 0) ? r : null;
  }
  function renderHoverBox() {
    if (!hoverBox) return;
    const r = rectOf(hoveredEl);
    if (!r) {
      hoverBox.style.display = "none";
      return;
    }
    applyRect(hoverBox, r);
    hoverBox.style.display = "block";
  }
  function viewSize() {
    const root = document.documentElement;
    return [root ? root.clientWidth : window.innerWidth || 0, root ? root.clientHeight : window.innerHeight || 0];
  }
  function isInViewport(r, viewW, viewH) {
    return r.bottom > 0 && r.top < viewH && r.right > 0 && r.left < viewW;
  }
  function isNavTarget(el) {
    if (!el || el.nodeType !== 1 || el === document.documentElement || el === document.body) return false;
    if (SKIP_NAV_TAGS.has(el.tagName)) return false;
    if (typeof el.closest === "function" && el.closest("[data-alook-annotator]")) return false;
    if (!rectOf(el)) return false;
    if (typeof getComputedStyle === "function") {
      const vis = getComputedStyle(el).visibility;
      if (vis === "hidden" || vis === "collapse") return false;
    }
    return true;
  }
  function firstNavChild(parent) {
    if (!parent || parent.namespaceURI === "http://www.w3.org/2000/svg") return null;
    const lists = parent.shadowRoot && parent.shadowRoot.children
      ? [parent.shadowRoot.children, parent.children]
      : [parent.children];
    for (const list of lists) {
      if (!list) continue;
      for (let i = 0; i < list.length; i += 1) {
        if (isNavTarget(list[i])) return list[i];
      }
    }
    return null;
  }
  function findNavTarget(el, key) {
    if (key === "ArrowUp") {
      for (let cur = el.parentElement; cur; cur = cur.parentElement) {
        if (isNavTarget(cur)) return cur;
      }
      const root = typeof el.getRootNode === "function" ? el.getRootNode() : null;
      return root && root.host && isNavTarget(root.host) ? root.host : null;
    }
    if (key === "ArrowDown") return firstNavChild(el);
    const prop = key === "ArrowLeft" ? "previousElementSibling" : "nextElementSibling";
    for (let sib = el[prop]; sib; sib = sib[prop]) {
      if (isNavTarget(sib)) return sib;
    }
    return null;
  }
  function renderPins() {
    if (!pinsLayer) return;
    pinsLayer.textContent = "";
    const [viewW, viewH] = viewSize();
    const drawn = new Set();
    for (let i = 0; i < pinIds.length; i += 1) {
      const id = pinIds[i];
      const r = rectOf(pickedEls.get(id));
      if (!r || !isInViewport(r, viewW, viewH)) continue;
      drawn.add(id);
      const isActive = id === activePinId;
      pinsLayer.appendChild(makeBox(isActive ? "hl on" : "hl", r));
      const badge = document.createElement("div");
      badge.className = isActive ? "pin on" : "pin";
      badge.textContent = String(i + 1);
      badge.style.left = Math.max(2, Math.min(Math.max(2, viewW - 22), r.left - 8)) + "px";
      badge.style.top = Math.max(2, Math.min(Math.max(2, viewH - 22), r.top - 8)) + "px";
      pinsLayer.appendChild(badge);
    }
    if (activePinId !== null && !drawn.has(activePinId)) {
      const r = rectOf(pickedEls.get(activePinId));
      if (r && isInViewport(r, viewW, viewH)) pinsLayer.appendChild(makeBox("hl on", r));
    }
  }
  function scheduleAnnotateRedraw() {
    if (!annotating || redrawRaf) return;
    redrawRaf = requestAnimationFrame(() => {
      redrawRaf = 0;
      if (annotating) {
        renderHoverBox();
        renderPins();
      }
    });
  }
  function cancelRepaintFlush() {
    flushRaf = cancelRaf(flushRaf);
    if (flushTimer && typeof clearTimeout === "function") clearTimeout(flushTimer);
    flushTimer = 0;
    const root = document.documentElement;
    if (!root || savedOpacity === null) return;
    if (savedOpacity.value) root.style.setProperty("opacity", savedOpacity.value, savedOpacity.priority);
    else root.style.removeProperty("opacity");
    root.removeAttribute("data-alook-repaint");
    savedOpacity = null;
  }
  function triggerRepaintFlush(root) {
    cancelRepaintFlush();
    if (!root) return;
    void root.offsetHeight;
    savedOpacity = {
      value: root.style.getPropertyValue("opacity"),
      priority: root.style.getPropertyPriority("opacity"),
    };
    root.setAttribute("data-alook-repaint", "1");
    root.style.setProperty("opacity", "0.9999");
    void root.offsetHeight;
    if (typeof requestAnimationFrame === "function") {
      flushRaf = requestAnimationFrame(() => {
        flushRaf = 0;
        cancelRepaintFlush();
      });
      if (typeof setTimeout === "function") flushTimer = setTimeout(cancelRepaintFlush, 40);
    } else {
      cancelRepaintFlush();
    }
  }
  function onAnnotateMove(e) {
    lastPtX = e.clientX;
    lastPtY = e.clientY;
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (!annotating) return;
      hoveredEl = hitTestElement(lastPtX, lastPtY);
      renderHoverBox();
    });
  }
  function onAnnotateMouseOut(e) {
    if (!e.relatedTarget) {
      hoveredEl = null;
      renderHoverBox();
    }
  }
  function stopEvent(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  function onAnnotateBlock(e) {
    if ((e.type === "pointerdown" || e.type === "pointerup") && e.pointerType === "touch") return;
    stopEvent(e);
  }
  function pickElement(el) {
    const tag = cleanField(el.tagName, 32).toLowerCase();
    const selector = buildSelector(el);
    if (!tag || !selector) return;
    const id = ++nextPickId;
    pickedEls.set(id, el);
    if (pickedEls.size > 32) {
      for (const k of pickedEls.keys()) {
        if (pickedEls.size <= 32) break;
        if (k !== id && k !== activePinId && !pinIds.includes(k)) pickedEls.delete(k);
      }
    }
    const payload = { id, tag, selector, text: extractElementText(el) };
    const reactCtx = extractReactContext(el);
    if (reactCtx && reactCtx.components) payload.components = reactCtx.components;
    if (reactCtx && reactCtx.source) payload.source = reactCtx.source;
    send("alook-html-annotate-pick", payload);
  }
  function onAnnotateClick(e) {
    stopEvent(e);
    if (e.button !== 0) return;
    const el = hitTestElement(e.clientX, e.clientY);
    if (!el) return;
    hoveredEl = el;
    pickElement(el);
  }
  function isEditableEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      return true;
    }
    const ce = typeof el.closest === "function" ? el.closest("[contenteditable]") : null;
    return Boolean(ce && String(ce.getAttribute("contenteditable") || "").toLowerCase() !== "false");
  }
  function onAnnotateKeyDown(e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { stopEvent(e); send("alook-html-annotate-escape"); return; }
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const composed = typeof e.composedPath === "function" ? e.composedPath()[0] : null;
    if (isEditableEl(e.target) || isEditableEl(document.activeElement) || isEditableEl(composed)) return;
    if (e.key === "Enter" && hoveredEl && isNavTarget(hoveredEl)) { stopEvent(e); pickElement(hoveredEl); return; }
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown" && e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (!hoveredEl || !hoveredEl.isConnected) {
      hoveredEl = (lastPtX >= 0 && lastPtY >= 0 ? hitTestElement(lastPtX, lastPtY) : null)
        || firstNavChild(document.body);
      if (hoveredEl) { stopEvent(e); renderHoverBox(); }
      return;
    }
    stopEvent(e);
    const next = findNavTarget(hoveredEl, e.key);
    if (!next || next === hoveredEl) return;
    hoveredEl = next;
    const r = rectOf(next);
    const [viewW, viewH] = viewSize();
    if (r && !isInViewport(r, viewW, viewH) && typeof next.scrollIntoView === "function") {
      next.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    renderHoverBox();
  }
  function toggleAnnotateListeners(on) {
    const fn = on ? "addEventListener" : "removeEventListener";
    const passiveCap = on ? { capture: true, passive: true } : true;
    window[fn]("pointermove", onAnnotateMove, passiveCap);
    window[fn]("mouseout", onAnnotateMouseOut, passiveCap);
    window[fn]("scroll", scheduleAnnotateRedraw, passiveCap);
    window[fn]("resize", scheduleAnnotateRedraw, on ? { passive: true } : false);
    window[fn]("click", onAnnotateClick, true);
    window[fn]("keydown", onAnnotateKeyDown, true);
    for (const ev of BLOCKED_EVENTS) window[fn](ev, onAnnotateBlock, true);
  }
  function setAnnotateMode(enabled) {
    const next = enabled === true;
    if (next === annotating) return;
    annotating = next;
    const root = document.documentElement;
    if (next) {
      cancelRepaintFlush();
      if (typeof onEnterAnnotate === "function") onEnterAnnotate();
      if (root) root.setAttribute("data-alook-annotating", "1");
      if (root && !cursorStyle) {
        cursorStyle = makeEl("style");
        cursorStyle.setAttribute("data-alook-annotator", "1");
        cursorStyle.textContent = CURSOR_CSS;
        root.appendChild(cursorStyle);
      }
      if (root && !overlayHost) {
        overlayHost = makeEl("alook-annotate-overlay");
        overlayHost.setAttribute("data-alook-annotator", "1");
        const shadow = typeof overlayHost.attachShadow === "function"
          ? overlayHost.attachShadow({ mode: "closed" })
          : overlayHost;
        const styleEl = makeEl("style");
        styleEl.textContent = ANNOTATE_CSS;
        const wrap = makeEl("div", "ov");
        hoverBox = makeEl("div", "hv");
        pinsLayer = makeEl("div");
        wrap.append(hoverBox, pinsLayer);
        shadow.append(styleEl, wrap);
        root.appendChild(overlayHost);
      }
      toggleAnnotateListeners(true);
      renderHoverBox();
      renderPins();
      if (pinIds.length > 0 || activePinId !== null) triggerRepaintFlush(root);
      return;
    }
    toggleAnnotateListeners(false);
    hoverRaf = cancelRaf(hoverRaf);
    redrawRaf = cancelRaf(redrawRaf);
    hoveredEl = null;
    if (pinsLayer) pinsLayer.textContent = "";
    if (hoverBox) hoverBox.style.display = "none";
    if (overlayHost) {
      overlayHost.style.display = "none";
      overlayHost.style.visibility = "hidden";
      overlayHost.remove();
    }
    if (cursorStyle) cursorStyle.remove();
    overlayHost = cursorStyle = hoverBox = pinsLayer = null;
    if (root) root.removeAttribute("data-alook-annotating");
    triggerRepaintFlush(root);
  }
  function setAnnotatePins(rawIds, rawActiveId) {
    pinIds = Array.isArray(rawIds) ? rawIds.filter(isPosInt) : [];
    activePinId = isPosInt(rawActiveId) ? rawActiveId : null;
    const keep = new Set(pinIds);
    if (activePinId !== null) keep.add(activePinId);
    let maxKeep = 0;
    for (const k of keep) {
      if (k > maxKeep) maxKeep = k;
    }
    for (const k of pickedEls.keys()) {
      if (!keep.has(k) && (keep.size === 0 || k <= maxKeep)) pickedEls.delete(k);
    }
    if (annotating) {
      renderPins();
      triggerRepaintFlush(document.documentElement);
    }
  }
// @alook-annotate-script-end`
