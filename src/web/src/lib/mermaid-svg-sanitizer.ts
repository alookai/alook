const SVG_NS = "http://www.w3.org/2000/svg"
const MAX_CSS_UNESCAPE_PASSES = 8
const SAFE_SVG_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/
const SAFE_CSS_FRAGMENT_URL_RE = /url\s*\(\s*(?:"(#[A-Za-z0-9_.:-]+)"|'(#[A-Za-z0-9_.:-]+)'|(#[A-Za-z0-9_.:-]+))\s*\)/gi
const UNSAFE_CSS_FUNC_RE = /(?:expression|(?:-webkit-)?image-set|cross-fade)\s*\(/i
const DANGEROUS_ATTR_VALUE_RE = /(?:javascript|vbscript|data)\s*:|(?:https?:)?\/\//i
const CSS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const HAS_CSS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const CSS_AT_RULE_RE = /@(?:import|charset|namespace)\b[^;{}]*;?/gi
const CSS_FAIL_CLOSED_RE = /@(?:import|charset|namespace)\b|\b(?:url|expression|(?:-webkit-)?image-set|cross-fade)\s*\(|(?<![a-z0-9-])(?:javascript|vbscript|data)\s*:/i

const ALLOWED_SVG_ELEMENTS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "title",
  "desc",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textpath",
  "marker",
  "clippath",
  "mask",
  "pattern",
  "lineargradient",
  "radialgradient",
  "stop",
  "filter",
  "fegaussianblur",
  "feoffset",
  "femerge",
  "femergenode",
  "fedropshadow",
  "feflood",
  "fecomposite",
  "feblend",
  "fecolormatrix",
  "style",
  "a",
  "switch",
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
  ["xmlns", SVG_NS],
  ["xmlns:xlink", "http://www.w3.org/1999/xlink"],
])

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

function normalizeCssText(raw: string): string {
  let current = raw
  for (let pass = 0; pass < MAX_CSS_UNESCAPE_PASSES; pass += 1) {
    const next = unescapeCss(stripCssComments(current)).replace(CSS_CONTROL_CHAR_RE, "")
    if (next === current) break
    current = next
  }
  return stripCssComments(current.replaceAll("\\", "")).replace(CSS_CONTROL_CHAR_RE, "")
}

function sanitizeSvgCss(rawCss: string): string {
  const placeholders: string[] = []
  let css = normalizeCssText(rawCss).replaceAll("<", " ")
  for (let pass = 0; pass < MAX_CSS_UNESCAPE_PASSES; pass += 1) {
    const next = css
      .replace(CSS_AT_RULE_RE, " ")
      .replace(/(?:behavior|-moz-binding)\s*:[^;{}]*/gi, " ")
    if (next === css) break
    css = next
  }
  css = css
    .replace(SAFE_CSS_FRAGMENT_URL_RE, (_, q1?: string, q2?: string, bare?: string) => {
      const id = q1 ?? q2 ?? bare ?? ""
      const idx = placeholders.push(`url(${id})`) - 1
      return `\u0001${idx}\u0002`
    })
    .replace(/url\s*\([^;{}]*/gi, "none")
    .replace(/(?:expression|(?:-webkit-)?image-set|cross-fade)\s*\([^;{}]*/gi, "none")
    .replace(/(?:(?:javascript|vbscript|data)\s*:|(?:https?:)?\/\/)[^;{}'"\s)]*/gi, " ")

  if (CSS_FAIL_CLOSED_RE.test(css)) return ""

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
    if (name === "xmlns" || name.startsWith("xmlns:")) {
      const allowedXmlns = SAFE_SVG_XMLNS.get(name)
      if (allowedXmlns === undefined || attr.value.trim() !== allowedXmlns) {
        el.removeAttribute(attr.name)
      }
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
    const normalized = normalizeCssText(attr.value)
    if (UNSAFE_CSS_FUNC_RE.test(normalized)) {
      el.removeAttribute(attr.name)
      continue
    }
    if (/url\s*\(/i.test(normalized)) {
      const withoutSafeFragments = normalized.replace(SAFE_CSS_FRAGMENT_URL_RE, "")
      if (/url\s*\(/i.test(withoutSafeFragments) || DANGEROUS_ATTR_VALUE_RE.test(withoutSafeFragments)) {
        el.removeAttribute(attr.name)
        continue
      }
    } else if (DANGEROUS_ATTR_VALUE_RE.test(normalized)) {
      el.removeAttribute(attr.name)
      continue
    }
    if (attr.value.includes("\\") || HAS_CSS_CONTROL_CHAR_RE.test(attr.value)) {
      if (normalized) el.setAttribute(attr.name, normalized)
      else el.removeAttribute(attr.name)
    }
  }
}

function sanitizeSvgSubtree(parent: Element, requireSvgNamespace: boolean): void {
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === 8 || node.nodeType === 7) {
      node.parentNode?.removeChild(node)
      continue
    }
    if (node.nodeType !== 1) continue
    const el = node as Element
    const tag = el.localName.toLowerCase()
    const validNs = requireSvgNamespace
      ? el.namespaceURI === SVG_NS
      : el.namespaceURI === SVG_NS || el.namespaceURI === null
    if (!validNs || !ALLOWED_SVG_ELEMENTS.has(tag)) {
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
    sanitizeSvgSubtree(el, requireSvgNamespace)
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
      && (xmlRoot.namespaceURI === SVG_NS || xmlRoot.namespaceURI === null)
      && !xmlDoc.querySelector("parsererror")
    ) {
      sanitizeSvgAttributes(xmlRoot)
      sanitizeSvgSubtree(xmlRoot, false)
      candidate = new XMLSerializer().serializeToString(xmlRoot)
    }
  }
  const htmlDoc = parser.parseFromString(candidate, "text/html")
  const svg = htmlDoc.body.querySelector("svg")
  if (!svg || svg.namespaceURI !== SVG_NS) return ""
  sanitizeSvgAttributes(svg)
  sanitizeSvgSubtree(svg, true)
  return svg.outerHTML
}
