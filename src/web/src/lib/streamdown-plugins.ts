import type { DiagramPlugin, MermaidConfig, MermaidInstance, MermaidPluginOptions } from "@streamdown/mermaid";

const LIGHT_MERMAID_VARS = {
  primaryColor: "#eceae6",
  primaryTextColor: "#2d2a26",
  primaryBorderColor: "#e0ddd9",
  lineColor: "#7d7972",
  secondaryColor: "#f5f4f2",
  tertiaryColor: "#faf9f8",
  noteBkgColor: "#f5f4f2",
  noteTextColor: "#2d2a26",
  noteBorderColor: "#e0ddd9",
  textColor: "#2d2a26",
  mainBkg: "#eceae6",
  nodeBorder: "#e0ddd9",
  clusterBkg: "#f5f4f2",
  clusterBorder: "#e0ddd9",
  edgeLabelBackground: "#fdfcfb",
  fontSize: "14px",
} as const

const DARK_MERMAID_VARS = {
  primaryColor: "#141414",
  primaryTextColor: "#ededed",
  primaryBorderColor: "#2a2a2a",
  lineColor: "#8c8c8c",
  secondaryColor: "#0d0d0d",
  tertiaryColor: "#1a1a1a",
  noteBkgColor: "#141414",
  noteTextColor: "#ededed",
  noteBorderColor: "#2a2a2a",
  textColor: "#ededed",
  mainBkg: "#141414",
  nodeBorder: "#2a2a2a",
  clusterBkg: "#0d0d0d",
  clusterBorder: "#2a2a2a",
  edgeLabelBackground: "#0d0d0d",
  fontSize: "14px",
} as const

const MERMAID_SAFE_COLOR_RE = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([^)]+\))$/i
let colorCanvasCtx: CanvasRenderingContext2D | null | undefined

function toMermaidColor(raw: string, fallback: string): string {
  const value = raw.trim()
  if (!value) return fallback
  if (MERMAID_SAFE_COLOR_RE.test(value)) return value
  if (typeof document === "undefined") return fallback
  if (colorCanvasCtx === undefined) {
    try {
      const canvas = document.createElement("canvas")
      canvas.width = 1
      canvas.height = 1
      colorCanvasCtx = canvas.getContext("2d", { willReadFrequently: true })
    } catch {
      colorCanvasCtx = null
    }
  }
  if (!colorCanvasCtx) return fallback
  try {
    colorCanvasCtx.clearRect(0, 0, 1, 1)
    colorCanvasCtx.fillStyle = fallback
    colorCanvasCtx.fillStyle = value
    colorCanvasCtx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = colorCanvasCtx.getImageData(0, 0, 1, 1).data
    if (a === undefined || a === 0) return fallback
    if (a < 255) return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`
    return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
  } catch {
    return fallback
  }
}

const FLOWCHART_SECURITY_OVERRIDE: NonNullable<MermaidConfig["flowchart"]> = {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Mermaid 11 runtime still reads flowchart.htmlLabels
  htmlLabels: false,
}

const MERMAID_SECURITY_CONFIG = {
  securityLevel: "strict",
  htmlLabels: false,
  flowchart: FLOWCHART_SECURITY_OVERRIDE,
} as const satisfies MermaidConfig

function withPinnedMermaidSecurity(config: MermaidConfig): MermaidConfig {
  return {
    ...config,
    securityLevel: "strict",
    htmlLabels: false,
    flowchart: {
      ...config.flowchart,
      ...FLOWCHART_SECURITY_OVERRIDE,
    },
  }
}

const SAFE_SVG_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/
const SAFE_CSS_FRAGMENT_URL_RE = /url\s*\(\s*(?:"(#[A-Za-z0-9_.:-]+)"|'(#[A-Za-z0-9_.:-]+)'|(#[A-Za-z0-9_.:-]+))\s*\)/gi
const BLOCKED_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "img",
  "object",
  "embed",
  "link",
  "meta",
  "base",
  "applet",
  "audio",
  "video",
  "source",
  "form",
  "input",
  "textarea",
  "select",
  "button",
  "template",
  "noscript",
  "portal",
  "frame",
  "frameset",
  "handler",
  "listener",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "mpath",
])
const URL_ATTR_NAMES = new Set([
  "href",
  "xlink:href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "srcdoc",
  "cite",
  "background",
  "ping",
  "dynsrc",
  "lowsrc",
])
const SAFE_SVG_XMLNS = new Map([
  ["xmlns", "http://www.w3.org/2000/svg"],
  ["xmlns:xlink", "http://www.w3.org/1999/xlink"],
])
const DANGEROUS_ATTR_VALUE_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml)|(?:https?:)?\/\//i
const CSS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

function stripCssComments(css: string): string {
  let out = ""
  for (let i = 0; i < css.length; ) {
    const start = css.indexOf("/*", i)
    if (start < 0) {
      out += css.slice(i)
      break
    }
    out += css.slice(i, start)
    const end = css.indexOf("*/", start + 2)
    if (end < 0) break
    i = end + 2
  }
  return out
}

function unescapeCss(value: string): string {
  return value
    .replace(/\\\r?\n/g, "")
    .replace(/\\([0-9a-fA-F]{1,6}[ \t\r\n\f]?|[\s\S])/g, (_, esc: string) => {
      if (!/^[0-9a-fA-F]/.test(esc)) return esc
      const code = Number.parseInt(esc.trim(), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
    })
}

function sanitizeSvgCss(rawCss: string): string {
  const placeholders: string[] = []
  let css = unescapeCss(stripCssComments(rawCss).replace(CSS_CONTROL_CHAR_RE, ""))
    .replaceAll("<", "")
    .replace(/@(?:import|charset|namespace)\b[^;{}]*(?:;|$)/gi, "")
    .replace(SAFE_CSS_FRAGMENT_URL_RE, (_, q1?: string, q2?: string, bare?: string) => {
      const id = q1 ?? q2 ?? bare ?? ""
      const idx = placeholders.push(`url(${id})`) - 1
      return `\u0001${idx}\u0002`
    })
    .replace(/url\s*\([^;{}]*/gi, "none")
    .replace(/(?:expression|(?:-webkit-)?image-set|cross-fade)\s*\([^;{}]*/gi, "none")
    .replace(/(?:behavior|-moz-binding)\s*:[^;{}]*/gi, "")
    .replace(/(?:(?:javascript|vbscript)\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml)|(?:https?:)?\/\/)[^;{}'"\s)]*/gi, "")

  for (let i = 0; i < placeholders.length; i += 1) {
    css = css.replaceAll(`\u0001${i}\u0002`, placeholders[i]!)
  }
  return css.trim()
}

function sanitizeSvgAttributes(el: Element): void {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase()
    const local = attr.localName.toLowerCase()
    if (name.startsWith("on") || local.startsWith("on")) {
      el.removeAttribute(attr.name)
      continue
    }
    const allowedXmlns = SAFE_SVG_XMLNS.get(name)
    if (allowedXmlns !== undefined) {
      if (attr.value.trim() !== allowedXmlns) el.removeAttribute(attr.name)
      continue
    }
    if (name === "style") {
      const cleanedStyle = sanitizeSvgCss(attr.value)
      if (cleanedStyle) el.setAttribute("style", cleanedStyle)
      else el.removeAttribute(attr.name)
      continue
    }
    if (URL_ATTR_NAMES.has(name) || local === "href") {
      const trimmed = attr.value.trim()
      if ((name === "href" || name === "xlink:href" || local === "href") && SAFE_SVG_FRAGMENT_RE.test(trimmed)) {
        el.setAttribute(attr.name, trimmed)
      } else {
        el.removeAttribute(attr.name)
      }
      continue
    }
    const normalized = attr.value.replace(CSS_CONTROL_CHAR_RE, "")
    if (/url\s*\(/i.test(normalized)) {
      const withoutSafeFragments = normalized.replace(SAFE_CSS_FRAGMENT_URL_RE, "")
      if (/url\s*\(/i.test(withoutSafeFragments) || DANGEROUS_ATTR_VALUE_RE.test(withoutSafeFragments)) {
        el.removeAttribute(attr.name)
        continue
      }
    } else if (DANGEROUS_ATTR_VALUE_RE.test(normalized)) {
      el.removeAttribute(attr.name)
    }
  }
}

function sanitizeSvgSubtree(parent: Element): void {
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === 8 || node.nodeType === 7) {
      node.parentNode?.removeChild(node)
      continue
    }
    if (node.nodeType !== 1) continue
    const el = node as Element
    const tag = el.localName.toLowerCase()
    if (BLOCKED_SVG_ELEMENTS.has(tag)) {
      el.remove()
      continue
    }
    if (tag === "style") {
      const cleanedCss = sanitizeSvgCss(el.textContent ?? "")
      if (cleanedCss) {
        sanitizeSvgAttributes(el)
        el.textContent = cleanedCss
      } else {
        el.remove()
      }
      continue
    }
    if (tag === "title" || tag === "desc") {
      sanitizeSvgAttributes(el)
      let plainText = ""
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 3) plainText += child.textContent ?? ""
      }
      el.textContent = plainText.replace(/[<>]/g, "")
      continue
    }
    sanitizeSvgAttributes(el)
    sanitizeSvgSubtree(el)
  }
}

export function sanitizeMermaidSvg(rawSvg: string): string {
  if (!rawSvg || typeof DOMParser === "undefined") return ""
  const parser = new DOMParser()
  let candidate = rawSvg
  if (typeof XMLSerializer !== "undefined") {
    const xmlDoc = parser.parseFromString(rawSvg, "image/svg+xml")
    const xmlRoot = xmlDoc.documentElement
    if (
      xmlRoot
      && xmlRoot.localName.toLowerCase() === "svg"
      && !xmlDoc.querySelector("parsererror")
    ) {
      sanitizeSvgAttributes(xmlRoot)
      sanitizeSvgSubtree(xmlRoot)
      candidate = new XMLSerializer().serializeToString(xmlRoot)
    }
  }
  const htmlDoc = parser.parseFromString(candidate, "text/html")
  const svg = htmlDoc.body.querySelector("svg")
  if (!svg) return ""
  sanitizeSvgAttributes(svg)
  sanitizeSvgSubtree(svg)
  return svg.outerHTML
}

function readLiveMermaidConfig(override?: MermaidConfig): MermaidConfig {
  const isBrowser = typeof document !== "undefined" && typeof getComputedStyle === "function"
  const dark = isBrowser && (
    document.documentElement.classList.contains("dark") ||
    document.documentElement.getAttribute("data-color-mode") === "dark"
  )
  const fallback = dark ? DARK_MERMAID_VARS : LIGHT_MERMAID_VARS
  if (!isBrowser) {
    return withPinnedMermaidSecurity({
      theme: "base",
      themeVariables: { ...fallback },
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      ...override,
    })
  }
  const style = getComputedStyle(document.body ?? document.documentElement)
  const pick = (name: string, fb: string) => style.getPropertyValue(name).trim() || fb
  const pickColor = (name: string, fb: string) => toMermaidColor(style.getPropertyValue(name), fb)
  const surface = pickColor("--diagram-surface", fallback.mainBkg)
  const bg = pickColor("--diagram-bg", fallback.secondaryColor)
  const border = pickColor("--diagram-border", fallback.nodeBorder)
  const text = pickColor("--diagram-text", fallback.textColor)
  const line = pickColor("--diagram-line", fallback.lineColor)
  return withPinnedMermaidSecurity({
    theme: "base",
    themeVariables: {
      primaryColor: surface,
      primaryTextColor: text,
      primaryBorderColor: border,
      lineColor: line,
      secondaryColor: bg,
      tertiaryColor: surface,
      noteBkgColor: bg,
      noteTextColor: text,
      noteBorderColor: border,
      textColor: text,
      mainBkg: surface,
      nodeBorder: border,
      clusterBkg: bg,
      clusterBorder: border,
      edgeLabelBackground: bg,
      fontSize: "14px",
    },
    fontFamily: pick("--font-sans", "ui-sans-serif, system-ui, sans-serif"),
    ...override,
  })
}

const options: MermaidPluginOptions = {
  config: {
    theme: "base",
    themeVariables: { ...LIGHT_MERMAID_VARS },
    fontFamily: "ui-sans-serif, system-ui, sans-serif",
    ...MERMAID_SECURITY_CONFIG,
  },
};

let engine: Promise<DiagramPlugin> | undefined;
let configuration: MermaidConfig | undefined;
let revision = 0;
let appliedRevision = -1;
let appliedLiveSignature = "";

const activeMermaidScratchCounts = new Map<string, number>();
let mermaidScratchStyle: HTMLStyleElement | null = null;

function formatScratchSelector(elementId: string): string {
  const escaped = elementId
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n\f]/g, (ch) => `\\${ch.codePointAt(0)!.toString(16)} `);
  return `body > [id="${escaped}"]`;
}

function syncMermaidScratchStyle(): void {
  if (typeof document === "undefined" || !document.head) return;
  if (activeMermaidScratchCounts.size === 0) {
    mermaidScratchStyle?.remove();
    mermaidScratchStyle = null;
    return;
  }
  if (!mermaidScratchStyle || !mermaidScratchStyle.isConnected) {
    mermaidScratchStyle = document.createElement("style");
    mermaidScratchStyle.setAttribute("data-alook-mermaid-scratch", "");
    document.head.appendChild(mermaidScratchStyle);
  }
  const selectors = Array.from(activeMermaidScratchCounts.keys(), formatScratchSelector).join(", ");
  mermaidScratchStyle.textContent = `${selectors} { position: fixed !important; left: 0 !important; top: 0 !important; width: 100vw !important; visibility: hidden !important; pointer-events: none !important; z-index: -1 !important; }`;
}

// @streamdown/mermaid forwards only (id, source) to mermaid.render, which appends
// an in-flow <div id="d<id>"><svg width="100%"> (150px default SVG height) directly
// to document.body. Pinning that scratch host fixed+hidden keeps renders out of
// document flow in production and Storybook, and removes any leftover node on error.
async function withOffFlowMermaidRender<T>(id: string, run: () => Promise<T>): Promise<T> {
  if (typeof document === "undefined") {
    return run();
  }
  const scratchIds = [`d${id}`, `i${id}`];
  for (const scratchId of scratchIds) {
    activeMermaidScratchCounts.set(scratchId, (activeMermaidScratchCounts.get(scratchId) ?? 0) + 1);
  }
  syncMermaidScratchStyle();
  try {
    return await run();
  } finally {
    for (const scratchId of scratchIds) {
      const remaining = (activeMermaidScratchCounts.get(scratchId) ?? 1) - 1;
      if (remaining <= 0) {
        activeMermaidScratchCounts.delete(scratchId);
        const scratchEl = document.getElementById(scratchId);
        if (scratchEl?.parentElement === document.body) {
          scratchEl.remove();
        }
      } else {
        activeMermaidScratchCounts.set(scratchId, remaining);
      }
    }
    syncMermaidScratchStyle();
  }
}

const instance: MermaidInstance = {
  initialize(next) {
    configuration = next;
    revision += 1;
  },
  async render(id, source) {
    const renderConfiguration = configuration;
    const renderRevision = revision;
    engine ??= import("@streamdown/mermaid")
      .then(({ createMermaidPlugin }) => createMermaidPlugin(options))
      .catch((error: unknown) => {
        engine = undefined;
        throw error;
      });
    const plugin = await engine;
    const renderer = plugin.getMermaid();
    if (renderConfiguration) {
      if (appliedRevision !== renderRevision) {
        renderer.initialize(withPinnedMermaidSecurity(renderConfiguration));
        appliedRevision = renderRevision;
        appliedLiveSignature = "";
      }
    } else if (typeof document !== "undefined") {
      const liveConfig = readLiveMermaidConfig();
      const signature = JSON.stringify(liveConfig);
      if (appliedLiveSignature !== signature) {
        renderer.initialize(liveConfig);
        appliedLiveSignature = signature;
      }
    }
    const rendered = await withOffFlowMermaidRender(id, () => renderer.render(id, source));
    return typeof DOMParser === "undefined"
      ? rendered
      : { ...rendered, svg: sanitizeMermaidSvg(rendered.svg) };
  },
};

export async function renderMermaidForShare(id: string, source: string) {
  engine ??= import("@streamdown/mermaid")
    .then(({ createMermaidPlugin }) => createMermaidPlugin(options))
    .catch((error: unknown) => {
      engine = undefined
      throw error
    })
  const plugin = await engine
  const renderer = plugin.getMermaid()
  renderer.initialize(readLiveMermaidConfig())
  appliedRevision = -1
  appliedLiveSignature = ""
  const rendered = await withOffFlowMermaidRender(id, () => renderer.render(id, source))
  return typeof DOMParser === "undefined"
    ? rendered
    : { ...rendered, svg: sanitizeMermaidSvg(rendered.svg) }
}

export const mermaid: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid(config) {
    if (config) instance.initialize(config);
    return instance;
  },
};
