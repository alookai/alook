import { contentDisposition } from "./content-disposition"
import {
  hasForbiddenHtmlPreviewViewportHeight,
  HTML_PREVIEW_CSS_SOURCE_RE,
  HTML_PREVIEW_VIEWPORT_HEIGHT_ERROR,
  HTML_PREVIEW_VIEWPORT_HEIGHT_RE,
  HtmlPreviewValidationError,
  isHtmlPreviewFile,
  MAX_HTML_PREVIEW_BYTES,
  readHtmlPreview,
} from "./html-preview-rules"
import { HTML_PREVIEW_ANNOTATE_SCRIPT } from "./html-preview-annotate-script"
import { HTML_PREVIEW_BASE_CSS } from "./html-preview-base-css"
import { buildHtmlPreviewCsp, HTML_PREVIEW_CSP, HTML_PREVIEW_SANDBOX } from "./html-preview-csp"
import { withR2Retry } from "./r2-retry"

export {
  buildHtmlPreviewCsp,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_SANDBOX,
  HtmlPreviewValidationError,
  readHtmlPreview,
}

const MAX_SELECTION_QUOTE_CHARS = 1_000
const HTML_PREVIEW_CACHE_CONTROL = "private, no-store"
const HTML_PREVIEW_SANDBOX_IMMUTABLE_CACHE_CONTROL = "private, max-age=31536000, immutable"
const HTML_PREVIEW_SANDBOX_REVALIDATE_CACHE_CONTROL = "private, max-age=300, must-revalidate"
const HTML_PREVIEW_MAX_CACHE_AGE_SEC = 900
const HTML_PREVIEW_DOCTYPE_RE = /^\s*<!doctype[^>]*>/i
const HTML_PREVIEW_PREFIX_HEAD = [
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  `<style>${HTML_PREVIEW_BASE_CSS}</style>`,
  '<style id="alook-preview-theme"></style>',
  '<style id="alook-preview-fonts"></style>',
].join("")
const HTML_PREVIEW_SCRIPT_CLOSE = "</" + "script>"

export interface HtmlPreviewAttachmentRow {
  filename: string
  contentType: string | null
  size: number | null
  r2Key: string
}

export interface HtmlPreviewMediaBucket {
  get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null>
}

const BOOTSTRAP_BODY = String.raw`  const framed = window.parent !== window;
  const themeStyle = document.getElementById("alook-preview-theme");
  const fontStyle = document.getElementById("alook-preview-fonts");
  const darkQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const MAX_SELECTION_CHARS = ${MAX_SELECTION_QUOTE_CHARS};
  const OVERFLOW_EPSILON = 2;
  const MAX_OVERFLOW_SCAN = 500;
  const BLOCK_OVERFLOW_DISPLAY = { block: 1, "flow-root": 1, flex: 1, "inline-flex": 1, grid: 1, "inline-grid": 1, "list-item": 1 };
  const SKIP_CONTAINER_TAG = { TABLE: 1, THEAD: 1, TBODY: 1, TFOOT: 1, TR: 1, TD: 1, TH: 1, CAPTION: 1, COLGROUP: 1, COL: 1, SVG: 1, IMG: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1, IFRAME: 1, SCRIPT: 1, STYLE: 1, INPUT: 1, TEXTAREA: 1, SELECT: 1, BUTTON: 1 };
  const overflowNeededWidths = typeof WeakMap === "function" ? new WeakMap() : null;
  const MAX_INLINE_HEIGHT = 2000;
  const MAX_FULLSCREEN_HEIGHT = 20000;
  let lastHeight = 0;
  let lastNaturalHeight = 0;
  let lastScrollTop = -1;
  let lastScrollHeight = -1;
  let lastClientHeight = -1;
  let lastColorScheme = "";
  let lastSelectionKey = "";
  let pending = false;
  let scrollPending = false;
  let selectionPending = false;
  let selectionFrameId = 0;
  function send(type, fields) {
    if (framed) parent.postMessage({ type, ...fields }, PARENT_ORIGIN);
  }
  function usedColorScheme() {
    const root = document.documentElement;
    if (!root) return "light";
    const raw = typeof getComputedStyle === "function" ? String(getComputedStyle(root).colorScheme || "").trim().toLowerCase() : "";
    if (!raw) return root.classList.contains("dark") ? "dark" : "light";
    const tokens = raw.split(/\s+/);
    const hasLight = tokens.includes("light");
    const hasDark = tokens.includes("dark");
    if (hasDark && !hasLight) return "dark";
    if (hasLight && !hasDark) return "light";
    if (hasLight && hasDark) return darkQuery && darkQuery.matches ? "dark" : "light";
    return "light";
  }
  function reportColorScheme() {
    if (!lastColorScheme) return;
    const colorScheme = usedColorScheme();
    if (colorScheme === lastColorScheme) return;
    lastColorScheme = colorScheme;
    send("alook-html-scheme", { colorScheme });
  }
  function hasTransparentBackground(element) {
    const bg = element.style.getPropertyValue("background");
    if (bg === "transparent" && element.style.getPropertyPriority("background") === "important") return true;
    const color = element.style.getPropertyValue("background-color");
    const image = element.style.getPropertyValue("background-image");
    return (color === "transparent" || color === "rgba(0, 0, 0, 0)")
      && element.style.getPropertyPriority("background-color") === "important"
      && (!image || image === "none" || image === "initial")
      && (!image || element.style.getPropertyPriority("background-image") === "important");
  }
  function reportScroll() {
    scrollPending = false;
    const root = document.documentElement;
    if (!root) return;
    const scrollTop = Math.max(0, window.scrollY || root.scrollTop || 0);
    const scrollHeight = Math.max(0, root.scrollHeight || 0);
    const clientHeight = Math.max(0, root.clientHeight || window.innerHeight || 0);
    if (scrollTop === lastScrollTop && scrollHeight === lastScrollHeight && clientHeight === lastClientHeight) return;
    lastScrollTop = scrollTop;
    lastScrollHeight = scrollHeight;
    lastClientHeight = clientHeight;
    send("alook-html-scroll", { scrollTop, scrollHeight, clientHeight });
  }
  function scheduleScroll() {
    if (scrollPending) return;
    scrollPending = true;
    requestAnimationFrame(reportScroll);
  }
  function sliceSelectionSafely(value, maxUnits) {
    if (value.length <= maxUnits) return value;
    let end = maxUnits;
    if (end > 0) {
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    return value.slice(0, end);
  }
  function normalizeSelectionText(raw) {
    const normalized = String(raw || "").replace(/\r\n?/g, "\n").trim();
    if (!normalized || MAX_SELECTION_CHARS <= 0) return "";
    if (normalized.length <= MAX_SELECTION_CHARS) return normalized;
    if (MAX_SELECTION_CHARS === 1) return sliceSelectionSafely(normalized, 1);
    return sliceSelectionSafely(normalized, MAX_SELECTION_CHARS - 1).trimEnd() + "\u2026";
  }
  function nodeElement(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement || null;
  }
  function isFormControlElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "OPTION") return true;
    if (el.isContentEditable) return true;
    if (typeof el.getAttribute === "function") {
      const ce = el.getAttribute("contenteditable");
      if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
    }
    return false;
  }
  function isInsideFormControl(node) {
    let el = nodeElement(node);
    while (el) {
      if (isFormControlElement(el)) return true;
      el = el.parentElement;
    }
    return false;
  }
  function isFormInputSelection(range) {
    if (
      isInsideFormControl(range.startContainer)
      || isInsideFormControl(range.endContainer)
      || isInsideFormControl(range.commonAncestorContainer)
    ) {
      return true;
    }
    if (
      range.startContainer
      && range.startContainer === range.endContainer
      && range.startContainer.nodeType === 1
      && range.startOffset < range.endOffset
    ) {
      const children = range.startContainer.childNodes;
      for (let i = range.startOffset; i < range.endOffset && i < children.length; i += 1) {
        if (isFormControlElement(children[i])) return true;
      }
    }
    const active = document.activeElement;
    if (active && isFormControlElement(active)) {
      if (active.tagName === "INPUT" || active.tagName === "TEXTAREA") {
        try {
          if (typeof active.selectionStart === "number" && typeof active.selectionEnd === "number" && active.selectionStart !== active.selectionEnd) {
            return true;
          }
        } catch {}
      }
      if (typeof range.intersectsNode === "function") {
        try {
          if (range.intersectsNode(active)) return true;
        } catch {}
      }
    }
    return false;
  }
  function extractSelectionRect(range) {
    const bounding = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    if (
      bounding
      && Number.isFinite(bounding.top)
      && Number.isFinite(bounding.left)
      && Number.isFinite(bounding.right)
      && Number.isFinite(bounding.bottom)
      && bounding.width > 0
      && bounding.height > 0
    ) {
      return {
        top: bounding.top,
        left: bounding.left,
        right: bounding.right,
        bottom: bounding.bottom,
        width: bounding.width,
        height: bounding.height,
      };
    }
    if (typeof range.getClientRects !== "function") return null;
    const rawRects = range.getClientRects();
    let top = Infinity;
    let left = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let found = false;
    for (let i = 0; i < rawRects.length; i += 1) {
      const r = rawRects[i];
      if (!r || !(r.width > 0 && r.height > 0)) continue;
      if (!Number.isFinite(r.top) || !Number.isFinite(r.left) || !Number.isFinite(r.right) || !Number.isFinite(r.bottom)) continue;
      found = true;
      if (r.top < top) top = r.top;
      if (r.left < left) left = r.left;
      if (r.right > right) right = r.right;
      if (r.bottom > bottom) bottom = r.bottom;
    }
    if (!found) return null;
    return {
      top,
      left,
      right,
      bottom,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    };
  }
  function emitEmptySelection(reason) {
    if (!lastSelectionKey) return;
    lastSelectionKey = "";
    send("alook-html-selection", reason === "blur" ? { text: "", rect: null, reason: "blur" } : { text: "", rect: null });
  }
  function reportSelection() {
    selectionPending = false;
    selectionFrameId = 0;
    const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      emitEmptySelection("selection");
      return;
    }
    let range = null;
    for (let i = 0; i < sel.rangeCount; i += 1) {
      const candidate = sel.getRangeAt(i);
      if (candidate && !candidate.collapsed) {
        range = candidate;
        break;
      }
    }
    if (!range || isFormInputSelection(range)) {
      emitEmptySelection("selection");
      return;
    }
    const text = normalizeSelectionText(sel.toString());
    if (!text) {
      emitEmptySelection("selection");
      return;
    }
    const rect = extractSelectionRect(range);
    if (!rect) {
      emitEmptySelection("selection");
      return;
    }
    const key = text + "|" + Math.round(rect.top) + "," + Math.round(rect.left) + "," + Math.round(rect.right) + "," + Math.round(rect.bottom);
    if (key === lastSelectionKey) return;
    lastSelectionKey = key;
    send("alook-html-selection", { text, rect });
  }
  function clearSelectionState() {
    if (selectionPending) {
      selectionPending = false;
      if (selectionFrameId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(selectionFrameId);
      selectionFrameId = 0;
    }
    lastSelectionKey = "";
    const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (sel && typeof sel.removeAllRanges === "function") {
      try { sel.removeAllRanges(); } catch {}
    }
  }
  function scheduleSelection() {
    if (selectionPending || annotating) return;
    selectionPending = true;
    selectionFrameId = requestAnimationFrame(reportSelection);
  }
  function handleWindowBlur() {
    if (selectionPending) {
      selectionPending = false;
      if (selectionFrameId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(selectionFrameId);
      selectionFrameId = 0;
    }
    emitEmptySelection("blur");
  }
  function isHorizontalScrollBox(el) {
    if (!el || typeof getComputedStyle !== "function") return false;
    const ox = getComputedStyle(el).overflowX;
    return ox === "auto" || ox === "scroll";
  }
  function hasHorizontalScrollAncestor(el) {
    let cur = el ? el.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.hasAttribute("data-alook-overflow-x") || isHorizontalScrollBox(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function getContentBoxMetrics(el) {
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    const padLeft = cs ? (parseFloat(cs.paddingLeft) || 0) : 0;
    const padRight = cs ? (parseFloat(cs.paddingRight) || 0) : 0;
    const borderRight = cs ? (parseFloat(cs.borderRightWidth) || 0) : 0;
    const boxWidth = el.clientWidth > 0 ? el.clientWidth : (rect ? rect.width : 0);
    return {
      width: Math.max(0, boxWidth - padLeft - padRight),
      right: rect ? (rect.right - borderRight - padRight) : 0,
    };
  }
  function restoreOverflowElement(el, viewportWidth) {
    if (!overflowNeededWidths) return false;
    const needed = overflowNeededWidths.get(el) || 0;
    const sw = el.scrollWidth || 0;
    const cw = el.clientWidth || 0;
    if (cw > 0 && sw > cw + OVERFLOW_EPSILON) {
      if (sw > needed) overflowNeededWidths.set(el, Math.ceil(sw));
      return false;
    }
    const parent = el.parentElement;
    const parentWidth = parent && parent !== document.documentElement ? getContentBoxMetrics(parent).width : viewportWidth;
    const available = parentWidth > 0 && viewportWidth > 0 ? Math.min(parentWidth, viewportWidth) : (parentWidth || viewportWidth);
    if (needed > 0 && available >= needed + OVERFLOW_EPSILON) {
      el.removeAttribute("data-alook-overflow-x");
      overflowNeededWidths.delete(el);
      return true;
    }
    return false;
  }
  function containHorizontalOverflow() {
    const root = document.documentElement;
    const body = document.body;
    if (!root || !body) return;
    const viewportWidth = root.clientWidth || window.innerWidth || 0;
    if (viewportWidth <= 0) return;
    const scrollX = Math.max(0, window.scrollX || root.scrollLeft || 0);

    const tables = body.getElementsByTagName("table");
    for (let i = 0; i < tables.length; i += 1) {
      const table = tables[i];
      if (table.getAttribute("data-alook-overflow-x") === "table") {
        restoreOverflowElement(table, viewportWidth);
        continue;
      }
      if (hasHorizontalScrollAncestor(table)) continue;
      const rect = typeof table.getBoundingClientRect === "function" ? table.getBoundingClientRect() : null;
      const rectWidth = rect ? rect.width : 0;
      const rectHeight = rect ? rect.height : 0;
      const tableWidth = Math.max(table.scrollWidth || 0, rectWidth);
      if (tableWidth <= 0 || (rect && rectWidth === 0 && rectHeight === 0)) continue;
      const parent = table.parentElement;
      const parentBox = parent && parent !== root ? getContentBoxMetrics(parent) : null;
      const overflowsParentWidth = Boolean(parentBox && parentBox.width > 0 && tableWidth > parentBox.width + OVERFLOW_EPSILON);
      const overflowsParentRight = Boolean(rect && parentBox && parentBox.right > 0 && rect.right > parentBox.right + OVERFLOW_EPSILON);
      const overflowsViewport = tableWidth > viewportWidth + OVERFLOW_EPSILON
        || Boolean(rect && rect.right + scrollX > viewportWidth + OVERFLOW_EPSILON);
      if (overflowsParentWidth || overflowsParentRight || overflowsViewport) {
        if (overflowNeededWidths) overflowNeededWidths.set(table, Math.ceil(tableWidth));
        table.setAttribute("data-alook-overflow-x", "table");
      }
    }

    const markedContainers = body.querySelectorAll('[data-alook-overflow-x="container"]');
    for (let i = 0; i < markedContainers.length; i += 1) {
      restoreOverflowElement(markedContainers[i], viewportWidth);
    }

    if ((root.scrollWidth || 0) <= viewportWidth + OVERFLOW_EPSILON) return;

    let visited = 0;
    function scanContainers(parent) {
      if (visited >= MAX_OVERFLOW_SCAN) return;
      const children = parent.children;
      for (let i = 0; i < children.length && visited < MAX_OVERFLOW_SCAN; i += 1) {
        const el = children[i];
        visited += 1;
        if (!el || SKIP_CONTAINER_TAG[el.tagName]) continue;
        if (el.hasAttribute("data-alook-overflow-x")) continue;
        const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
        if (cs && (cs.overflowX === "auto" || cs.overflowX === "scroll")) continue;
        scanContainers(el);
        if (!cs || !BLOCK_OVERFLOW_DISPLAY[cs.display] || cs.overflowX !== "visible") continue;
        if (cs.position === "fixed" || cs.position === "absolute") continue;
        const cw = el.clientWidth || 0;
        const sw = el.scrollWidth || 0;
        if (cw > 0 && sw > cw + OVERFLOW_EPSILON) {
          if (overflowNeededWidths) overflowNeededWidths.set(el, Math.ceil(sw));
          el.setAttribute("data-alook-overflow-x", "container");
        }
      }
    }
    scanContainers(body);
  }
  function measure() {
    pending = false;
    if (!document.body) return;
    reportColorScheme();
    containHorizontalOverflow();
    const root = document.documentElement;
    const rootRect = root.getBoundingClientRect().height;
    const measured = Math.ceil(root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, rootRect) : Math.max(rootRect, document.body.scrollHeight));
    const height = Math.max(80, Math.min(MAX_INLINE_HEIGHT, measured));
    const naturalHeight = Math.max(80, Math.min(MAX_FULLSCREEN_HEIGHT, measured));
    if (height !== lastHeight || naturalHeight !== lastNaturalHeight) {
      lastHeight = height;
      lastNaturalHeight = naturalHeight;
      send("alook-html-height", naturalHeight > MAX_INLINE_HEIGHT ? { height, naturalHeight } : { height });
    }
    reportScroll();
  }
  function schedule() {
    if (typeof document === "undefined" || !document.documentElement) return;
    for (const element of [document.documentElement, document.body]) {
      if (element && !hasTransparentBackground(element)) {
        element.style.setProperty("background", "transparent", "important");
      }
    }
    if (pending) return;
    pending = true;
    requestAnimationFrame(measure);
  }
  function onEnterAnnotate() {
    emitEmptySelection("selection");
    clearSelectionState();
  }
  function isAnnotatorMutation(m, hasRepaintAttr) {
    if (m.type === "attributes") {
      if (m.attributeName === "data-alook-annotating" || m.attributeName === "data-alook-repaint") return true;
      if (hasRepaintAttr && m.attributeName === "style" && m.target === document.documentElement) return true;
    }
    if (m.target && m.target.nodeType === 1 && m.target.hasAttribute("data-alook-annotator")) return true;
    if (m.type === "childList") {
      const nodes = [...m.addedNodes, ...m.removedNodes];
      return nodes.length > 0 && nodes.every((n) => n.nodeType === 1 && n.hasAttribute("data-alook-annotator"));
    }
    return false;
  }
${HTML_PREVIEW_ANNOTATE_SCRIPT}
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || (PARENT_ORIGIN !== "*" && event.origin !== PARENT_ORIGIN) || !data || typeof data !== "object") return;
    if (data.type === "alook-html-annotate-mode") {
      setAnnotateMode(data.enabled === true);
      return;
    }
    if (data.type === "alook-html-annotate-pins") {
      setAnnotatePins(data.ids, data.activeId);
      return;
    }
    if (data.type === "alook-html-clear-selection") {
      clearSelectionState();
      return;
    }
    if (data.type === "alook-html-scroll-to") {
      if (typeof data.top === "number" && Number.isFinite(data.top)) {
        const root = document.documentElement;
        const max = Math.max(0, (root ? root.scrollHeight : 0) - (root ? root.clientHeight : window.innerHeight || 0));
        const target = Math.max(0, Math.min(max, data.top));
        if (typeof window.scrollTo === "function") window.scrollTo(window.scrollX || 0, target);
        else if (root) root.scrollTop = target;
        scheduleScroll();
        scheduleSelection();
      }
      return;
    }
    if (data.type !== "alook-html-theme" || !data.variables || typeof data.variables !== "object") return;
    let css = ":root{color-scheme:" + (data.dark ? "dark" : "light") + ";";
    for (const key in data.variables) {
      const value = data.variables[key];
      if (/^--[a-z-]+$/.test(key) && typeof value === "string" && value.length > 0 && value.length < 1024 && !/[;{}<>]/.test(value)) css += key + ":" + value + "!important;";
    }
    themeStyle.textContent = css + "}";
    if (fontStyle && typeof data.fontSheet === "string" && data.fontSheet.length <= 1500000) {
      fontStyle.textContent = data.fontSheet;
    }
    document.documentElement.classList.toggle("dark", data.dark === true);
    const colorScheme = usedColorScheme();
    lastColorScheme = colorScheme;
    send("alook-html-theme-applied", { colorScheme });
    schedule();
  });
  if (darkQuery && typeof darkQuery.addEventListener === "function") darkQuery.addEventListener("change", reportColorScheme);
  if (window.MutationObserver) {
    new MutationObserver((records) => {
      if (typeof document === "undefined" || !document.documentElement) return;
      const hasRepaint = records.some(
        (r) =>
          r.type === "attributes"
          && r.target === document.documentElement
          && r.attributeName === "data-alook-repaint",
      );
      if (records.some((r) => !isAnnotatorMutation(r, hasRepaint))) schedule();
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  }
  window.addEventListener("scroll", () => { scheduleScroll(); scheduleSelection(); }, { passive: true });
  window.addEventListener("resize", () => { schedule(); scheduleScroll(); scheduleSelection(); }, { passive: true });
  document.addEventListener("scroll", scheduleSelection, { capture: true, passive: true });
  document.addEventListener("selectionchange", scheduleSelection);
  document.addEventListener("mouseup", scheduleSelection, { passive: true });
  document.addEventListener("touchend", scheduleSelection, { passive: true });
  window.addEventListener("blur", handleWindowBlur);
  schedule();
  send("alook-html-theme-request");
  document.addEventListener("DOMContentLoaded", () => {
    reportColorScheme();
    send("alook-html-ready");
    schedule();
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(schedule);
      observer.observe(document.documentElement);
      observer.observe(document.body);
    }
  });
  window.addEventListener("load", schedule);
  document.addEventListener("load", schedule, true);
})();`

function normalizeParentOrigin(value: string | undefined): string {
  if (!value) return "*"
  try {
    const parsed = new URL(value.trim())
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:")
      || parsed.username
      || parsed.password
      || parsed.pathname !== "/"
      || parsed.search
      || parsed.hash
    ) {
      return "*"
    }
    return parsed.origin
  } catch {
    return "*"
  }
}

export interface HtmlPreviewServeOptions {
  allowCrossSite?: boolean
  frameAncestors?: readonly string[]
  parentOrigin?: string
  cacheMaxAgeSec?: number
}

function resolveHtmlPreviewCacheControl(cacheMaxAgeSec?: number): string {
  if (typeof cacheMaxAgeSec !== "number" || !Number.isFinite(cacheMaxAgeSec)) {
    return HTML_PREVIEW_CACHE_CONTROL
  }
  const maxAge = Math.min(HTML_PREVIEW_MAX_CACHE_AGE_SEC, Math.floor(cacheMaxAgeSec))
  return maxAge > 0 ? `private, max-age=${maxAge}` : HTML_PREVIEW_CACHE_CONTROL
}

function buildHtmlPreviewPrefix(parentOrigin: string): string {
  const bootstrap = `(() => {\n  const PARENT_ORIGIN = ${JSON.stringify(parentOrigin)};\n${BOOTSTRAP_BODY}`
  return `${HTML_PREVIEW_PREFIX_HEAD}<script>${bootstrap}${HTML_PREVIEW_SCRIPT_CLOSE}`
}

function spliceHtmlPreviewPrefix(html: string, prefix: string): string {
  const doctype = HTML_PREVIEW_DOCTYPE_RE.exec(html)
  return doctype
    ? html.slice(0, doctype[0].length) + prefix + html.slice(doctype[0].length)
    : `<!doctype html>${prefix}${html}`
}

export function prepareHtmlPreview(
  html: string,
  options?: { parentOrigin?: string },
): string {
  if (hasForbiddenHtmlPreviewViewportHeight(html)) {
    throw new HtmlPreviewValidationError(HTML_PREVIEW_VIEWPORT_HEIGHT_ERROR)
  }
  const parentOrigin = normalizeParentOrigin(options?.parentOrigin)
  return spliceHtmlPreviewPrefix(html, buildHtmlPreviewPrefix(parentOrigin))
}

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

export function buildHtmlPreviewSandboxShell(options: {
  allowedParentOrigins: readonly string[]
}): string {
  const allowedOrigins = [
    ...new Set(
      options.allowedParentOrigins
        .map((origin) => normalizeParentOrigin(origin))
        .filter((origin) => origin !== "*"),
    ),
  ]
  const readyTargetOrigin = allowedOrigins.length === 1 ? allowedOrigins[0]! : "*"
  const shellScript = `(() => {
  const ALLOWED_PARENT_ORIGINS = ${serializeForInlineScript(allowedOrigins)};
  const READY_TARGET_ORIGIN = ${serializeForInlineScript(readyTargetOrigin)};
  const MAX_BYTES = ${MAX_HTML_PREVIEW_BYTES};
  const PREFIX_HEAD = ${serializeForInlineScript(HTML_PREVIEW_PREFIX_HEAD)};
  const BOOTSTRAP_BODY = ${serializeForInlineScript(BOOTSTRAP_BODY)};
  const CSS_SOURCE = new RegExp(${serializeForInlineScript(HTML_PREVIEW_CSS_SOURCE_RE.source)}, "gi");
  const VIEWPORT_HEIGHT = new RegExp(${serializeForInlineScript(HTML_PREVIEW_VIEWPORT_HEIGHT_RE.source)}, "i");
  const VIEWPORT_HEIGHT_ERROR = ${serializeForInlineScript(HTML_PREVIEW_VIEWPORT_HEIGHT_ERROR)};
  const DOCTYPE_RE = new RegExp(${serializeForInlineScript(HTML_PREVIEW_DOCTYPE_RE.source)}, "i");
  const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  let loaded = false;
  function notifyReady() {
    if (!loaded && window.parent !== window) {
      window.parent.postMessage({ type: "alook-html-shell-ready" }, READY_TARGET_ORIGIN);
    }
  }
  function notifyError(origin, error) {
    if (window.parent !== window) {
      window.parent.postMessage({ type: "alook-html-render-error", error }, origin);
    }
  }
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !ALLOWED_PARENT_ORIGINS.includes(event.origin)) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "alook-html-shell-ping") {
      notifyReady();
      return;
    }
    if (loaded || data.type !== "alook-html-render") return;
    loaded = true;
    const html = data.html;
    if (typeof html !== "string" || !html.trim() || html.includes("\\0")) {
      notifyError(event.origin, "Invalid HTML document");
      return;
    }
    const byteLength = encoder ? encoder.encode(html).byteLength : html.length;
    if (byteLength > MAX_BYTES) {
      notifyError(event.origin, "HTML exceeds the preview limit");
      return;
    }
    for (const [, sheet, doubleQuoted, singleQuoted, unquoted] of html.matchAll(CSS_SOURCE)) {
      if (VIEWPORT_HEIGHT.test(sheet ?? doubleQuoted ?? singleQuoted ?? unquoted ?? "")) {
        notifyError(event.origin, VIEWPORT_HEIGHT_ERROR);
        return;
      }
    }
    const bootstrap = "(() => {\\n  const PARENT_ORIGIN = " + JSON.stringify(event.origin) + ";\\n" + BOOTSTRAP_BODY;
    const prefix = PREFIX_HEAD + "<script>" + bootstrap + "</" + "script>";
    const doctype = DOCTYPE_RE.exec(html);
    const prepared = doctype
      ? html.slice(0, doctype[0].length) + prefix + html.slice(doctype[0].length)
      : "<!doctype html>" + prefix + html;
    document.open();
    document.write(prepared);
    document.close();
  });
  notifyReady();
})();`
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    "<style>html,body{margin:0;background:transparent}</style>",
    `<script>${shellScript}</script></head><body></body></html>`,
  ].join("")
}

function fnv1aHex(seed: number, parts: readonly string[]): string {
  let hash = seed >>> 0
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    hash ^= 0xff
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

export function computeHtmlPreviewSandboxVersion(): string {
  const inputs = [HTML_PREVIEW_CSP, buildHtmlPreviewSandboxShell({ allowedParentOrigins: [] })]
  return fnv1aHex(0x811c9dc5, inputs) + fnv1aHex(0x9e3779b1, inputs)
}

const COMPUTED_HTML_PREVIEW_SANDBOX_VERSION = computeHtmlPreviewSandboxVersion()

export function serveHtmlPreviewSandboxShell(
  req: { headers?: Pick<Headers, "get">; method?: string },
  options: { frameAncestors: readonly string[]; requestedVersion?: string | null },
): Response {
  if (isBlockedHtmlPreviewFetchMetadata(req.headers, { allowCrossSite: true })) {
    const blocked = htmlPreviewIframeRequiredResponse({ allowCrossSite: true })
    return req.method === "HEAD"
      ? new Response(null, { status: blocked.status, headers: blocked.headers })
      : blocked
  }
  const cacheControl = options.requestedVersion === COMPUTED_HTML_PREVIEW_SANDBOX_VERSION
    ? HTML_PREVIEW_SANDBOX_IMMUTABLE_CACHE_CONTROL
    : HTML_PREVIEW_SANDBOX_REVALIDATE_CACHE_CONTROL
  const html = buildHtmlPreviewSandboxShell({ allowedParentOrigins: options.frameAncestors })
  return new Response(req.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": buildHtmlPreviewCsp(options.frameAncestors),
      "Cache-Control": cacheControl,
      "Vary": htmlPreviewVaryHeader(true),
      "X-Content-Type-Options": "nosniff",
      "X-DNS-Prefetch-Control": "off",
      "Referrer-Policy": "no-referrer",
    },
  })
}

const HTML_PREVIEW_VARY = "Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site"
const HTML_PREVIEW_CROSS_SITE_VARY = "Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin"

function htmlPreviewVaryHeader(allowCrossSite?: boolean): string {
  return allowCrossSite ? HTML_PREVIEW_CROSS_SITE_VARY : HTML_PREVIEW_VARY
}

export function isBlockedHtmlPreviewFetchMetadata(
  headers: Pick<Headers, "get"> | undefined,
  options?: { allowCrossSite?: boolean },
): boolean {
  if (!headers) return true
  const dest = headers.get("sec-fetch-dest")?.trim().toLowerCase() ?? ""
  const mode = headers.get("sec-fetch-mode")?.trim().toLowerCase() ?? ""
  const site = headers.get("sec-fetch-site")?.trim().toLowerCase() ?? ""
  if (options?.allowCrossSite) {
    if (!dest && !mode && !site) return false
    const allowedSite = site === "cross-site" || site === "same-site" || site === "same-origin"
    return dest !== "iframe" || mode !== "navigate" || !allowedSite
  }
  return dest !== "iframe" || mode !== "navigate" || site !== "same-origin"
}

export function htmlPreviewIframeRequiredResponse(
  options?: { allowCrossSite?: boolean },
): Response {
  return Response.json(
    { error: "HTML preview must be loaded inside an iframe" },
    {
      status: 403,
      headers: {
        "Cache-Control": "private, no-store",
        "Vary": htmlPreviewVaryHeader(options?.allowCrossSite),
        "X-Content-Type-Options": "nosniff",
      },
    },
  )
}

export async function serveSandboxedHtmlPreview(
  req: Pick<Request, "signal"> & { headers?: Pick<Headers, "get"> },
  env: { COMMUNITY_MEDIA: HtmlPreviewMediaBucket },
  row: HtmlPreviewAttachmentRow,
  options?: HtmlPreviewServeOptions,
): Promise<Response> {
  if (isBlockedHtmlPreviewFetchMetadata(req.headers, options)) {
    return htmlPreviewIframeRequiredResponse(options)
  }
  if (!isHtmlPreviewFile(row.filename, row.contentType)) {
    return Response.json(
      { error: "HTML preview unavailable" },
      { status: 415, headers: { "Cache-Control": HTML_PREVIEW_CACHE_CONTROL } },
    )
  }
  if (row.size !== null && row.size > MAX_HTML_PREVIEW_BYTES) {
    return Response.json(
      { error: "HTML exceeds the preview limit" },
      { status: 422, headers: { "Cache-Control": HTML_PREVIEW_CACHE_CONTROL } },
    )
  }
  try {
    const rawHtml = await withR2Retry(
      async () => {
        const object = await env.COMMUNITY_MEDIA.get(row.r2Key)
        if (!object) return null
        return await readHtmlPreview(object.body, req.signal)
      },
      { op: "get", retryNetworkLoss: true, signal: req.signal },
    )
    if (rawHtml === null) {
      return Response.json(
        { error: "attachment storage unavailable" },
        { status: 502, headers: { "Cache-Control": HTML_PREVIEW_CACHE_CONTROL } },
      )
    }
    const html = prepareHtmlPreview(rawHtml, { parentOrigin: options?.parentOrigin })
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": contentDisposition("inline", row.filename),
        "Content-Security-Policy": buildHtmlPreviewCsp(options?.frameAncestors),
        "Cache-Control": resolveHtmlPreviewCacheControl(options?.cacheMaxAgeSec),
        "Vary": htmlPreviewVaryHeader(options?.allowCrossSite),
        "X-Content-Type-Options": "nosniff",
        "X-DNS-Prefetch-Control": "off",
        "Referrer-Policy": "no-referrer",
      },
    })
  } catch (error) {
    if (error instanceof HtmlPreviewValidationError) {
      return Response.json(
        { error: error.message },
        { status: 422, headers: { "Cache-Control": HTML_PREVIEW_CACHE_CONTROL } },
      )
    }
    throw error
  }
}
