import { MAX_HTML_PREVIEW_BYTES } from "./html-preview-policy"
import { MAX_SELECTION_QUOTE_CHARS } from "../messages/message-selection-quote"

export { HTML_PREVIEW_CSP } from "./html-preview-csp"

export class HtmlPreviewValidationError extends Error {}

export async function readHtmlPreview(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  function decode(value?: Uint8Array, stream = false) {
    try { return decoder.decode(value, { stream }) }
    catch { throw new HtmlPreviewValidationError("HTML must use UTF-8") }
  }
  let size = 0, html = "", finished = false
  const abort = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) { finished = true; break }
      size += value.byteLength
      if (size > MAX_HTML_PREVIEW_BYTES) throw new HtmlPreviewValidationError("HTML exceeds the preview limit")
      html += decode(value, true)
    }
    html += decode()
    if (!html.trim() || html.includes("\0")) throw new HtmlPreviewValidationError("Invalid HTML document")
    return html
  } finally {
    signal?.removeEventListener("abort", abort)
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

const CSS_SOURCE = /<!--[\s\S]*?(?:-->|$)|<style\b[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi
const VIEWPORT_HEIGHT = /(?<![\w.+/])(?:\d+(?:\.\d+)?|\.\d+)[sld]?vh(?![\w-])/i

const BASE_CSS = "html{background:transparent;color:var(--foreground);font-family:var(--font-sans,system-ui);font-size:15px;line-height:1.6;color-scheme:light dark;overscroll-behavior:auto;scrollbar-width:none;-ms-overflow-style:none}body{margin:0;background:transparent;scrollbar-width:none;-ms-overflow-style:none}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none;width:0;height:0}code,pre,kbd,samp{font-family:var(--font-mono,monospace)}:focus-visible{outline:2px solid var(--ring);outline-offset:-2px}"
const BOOTSTRAP = String.raw`(() => {
  const framed = window.parent !== window;
  const themeStyle = document.getElementById("alook-preview-theme");
  const fontStyle = document.getElementById("alook-preview-fonts");
  const darkQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const MAX_SELECTION_CHARS = ${MAX_SELECTION_QUOTE_CHARS};
  let lastHeight = 0;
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
    if (framed) parent.postMessage({ type, ...fields }, "*");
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
  function scheduleSelection() {
    if (selectionPending) return;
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
  function measure() {
    pending = false;
    if (!document.body) return;
    reportColorScheme();
    const root = document.documentElement;
    const rootRect = root.getBoundingClientRect().height;
    const measured = Math.ceil(root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, rootRect) : Math.max(rootRect, document.body.scrollHeight));
    const height = Math.max(80, Math.min(2000, measured));
    if (height !== lastHeight) {
      lastHeight = height;
      send("alook-html-height", { height });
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
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || !data || typeof data !== "object") return;
    if (data.type === "alook-html-clear-selection") {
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
      return;
    }
    if (data.type === "alook-html-scroll-to") {
      if (typeof data.top === "number" && Number.isFinite(data.top)) {
        const root = document.documentElement;
        const max = Math.max(0, (root ? root.scrollHeight : 0) - (root ? root.clientHeight : window.innerHeight || 0));
        const target = Math.max(0, Math.min(max, data.top));
        if (typeof window.scrollTo === "function") window.scrollTo(0, target);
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
  if (window.MutationObserver) new MutationObserver(schedule).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  window.addEventListener("scroll", () => { scheduleScroll(); scheduleSelection(); }, { passive: true });
  window.addEventListener("resize", () => { scheduleScroll(); scheduleSelection(); }, { passive: true });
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


export function prepareHtmlPreview(html: string): string {
  for (const [, sheet, doubleQuoted, singleQuoted, unquoted] of html.matchAll(CSS_SOURCE)) {
    if (VIEWPORT_HEIGHT.test(sheet ?? doubleQuoted ?? singleQuoted ?? unquoted ?? "")) {
      throw new HtmlPreviewValidationError("Use content height instead of viewport height units")
    }
  }
  const prefix = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${BASE_CSS}</style><style id="alook-preview-theme"></style><style id="alook-preview-fonts"></style><script>${BOOTSTRAP}</script>`
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)
  return doctype
    ? html.slice(0, doctype[0].length) + prefix + html.slice(doctype[0].length)
    : `<!doctype html>${prefix}${html}`
}
