export const MAX_SPOTLIGHT_SCENE_BYTES = 64 * 1024
export const MAX_SPOTLIGHT_PACK_SCENE_BYTES = 256 * 1024
export const MAX_SPOTLIGHT_SCENE_ELEMENTS = 1_000
export const MAX_SPOTLIGHT_SCENE_DEPTH = 32

export const SPOTLIGHT_SCENE_SRCDOC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; "
  + "script-src 'none'; object-src 'none'; media-src 'none'; connect-src 'none'; "
  + "frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"

export const SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE = "text/plain; charset=utf-8"
export const SPOTLIGHT_SCENE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable, no-transform"

export type SpotlightSceneValidationResult =
  | { readonly ok: true; readonly html: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: string }

const SAFE_SCENE_TAGS: ReadonlySet<string> = new Set([
  "div", "span", "p", "section", "header", "main", "footer", "svg", "g", "defs", "symbol",
  "use", "clippath", "mask", "lineargradient", "radialgradient", "stop", "path", "rect",
  "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan",
])

const SAFE_SCENE_ATTRS: ReadonlySet<string> = new Set([
  "class", "id", "style", "aria-hidden", "data-scene-id", "href", "viewbox", "width", "height",
  "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "d", "points", "fill",
  "fill-opacity", "fill-rule", "clip-rule", "stroke", "stroke-width", "stroke-opacity",
  "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "opacity", "offset", "stop-color",
  "stop-opacity", "gradientunits", "clip-path", "mask", "text-anchor", "font-family",
  "font-size", "font-weight", "transform", "preserveaspectratio",
])

const URL_PAINT_ATTRS: ReadonlySet<string> = new Set(["fill", "stroke", "clip-path", "mask"])
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const SAFE_FRAGMENT_HREF_RE = /^#[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const SAFE_LOCALE_ATTR_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/
const FORBIDDEN_URI_SCHEME_RE = /(?:javascript|vbscript|data|https?|file|blob|ftp)\s*:/i
const FORBIDDEN_CSS_CONSTRUCT_RE = new RegExp(
  "@(?:import|font-face|charset|namespace)\\b|expression\\s*\\(|-moz-binding"
    + "|behavior\\s*:|(?:-webkit-)?image-set\\s*\\(|\\bimage\\s*\\(|\\bsrc\\s*\\(",
  "i",
)
const ENTITY_SCHEME_BYPASS_RE = /&#|&(?:colon|tab|newline);/i
const CSS_HTML_ENTITY_RE = /&#|&[a-z][a-z0-9]+;/i
const URL_CALL_RE = /\burl\s*\(([^)]*)\)/gi
const STYLE_CLOSE_RE = /<\/style\s*>/i
const ATTR_PAIR_RE = /\s*([A-Za-z][A-Za-z0-9_:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/y

const textEncoder = new TextEncoder()
const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

function stripCssComments(rawCss: string): string | null {
  let stripped = ""
  let idx = 0
  while (idx < rawCss.length) {
    const start = rawCss.indexOf("/*", idx)
    if (start === -1) {
      if (rawCss.indexOf("*/", idx) !== -1) return null
      return stripped + rawCss.slice(idx)
    }
    if (rawCss.slice(idx, start).includes("*/")) return null
    const end = rawCss.indexOf("*/", start + 2)
    if (end === -1) return null
    stripped += `${rawCss.slice(idx, start)} `
    idx = end + 2
  }
  return stripped
}

function validateSceneCss(rawCss: string): string | null {
  if (rawCss.includes("\\") || rawCss.includes("</") || rawCss.includes("<!--") || rawCss.includes("-->")) {
    return "forbidden CSS escape or markup sequence"
  }
  const stripped = stripCssComments(rawCss)
  if (stripped === null) return "malformed CSS comment"
  if (
    FORBIDDEN_CSS_CONSTRUCT_RE.test(stripped)
    || FORBIDDEN_URI_SCHEME_RE.test(stripped)
    || CSS_HTML_ENTITY_RE.test(stripped)
  ) {
    return "forbidden CSS construct, entity, or URI scheme"
  }
  URL_CALL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  let matchedRanges = 0
  while ((match = URL_CALL_RE.exec(stripped)) !== null) {
    matchedRanges += 1
    const inner = match[1]!.trim().replace(/^['"]|['"]$/g, "")
    if (!SAFE_FRAGMENT_HREF_RE.test(inner)) return "only fragment-only url(#id) is permitted"
  }
  if ((stripped.match(/\burl\s*\(/gi) ?? []).length !== matchedRanges) return "malformed CSS url() call"
  return null
}

function validateTagAttributes(tagName: string, rawAttrs: string): string | null {
  let cursor = 0
  while (cursor < rawAttrs.length) {
    if (/\s/.test(rawAttrs[cursor]!)) {
      cursor += 1
      continue
    }
    ATTR_PAIR_RE.lastIndex = cursor
    const match = ATTR_PAIR_RE.exec(rawAttrs)
    if (!match) return `malformed attribute on <${tagName}>`
    cursor = ATTR_PAIR_RE.lastIndex
    const attrName = match[1]!.toLowerCase()
    const attrValue = match[2] ?? match[3] ?? ""
    if (attrName.startsWith("on") || !SAFE_SCENE_ATTRS.has(attrName)) {
      return `disallowed attribute "${attrName}" on <${tagName}>`
    }
    if (ENTITY_SCHEME_BYPASS_RE.test(attrValue) || FORBIDDEN_URI_SCHEME_RE.test(attrValue)) {
      return `disallowed scheme or entity in "${attrName}"`
    }
    if (attrName === "href" && (tagName !== "use" || !SAFE_FRAGMENT_HREF_RE.test(attrValue))) {
      return "href is only allowed as local #id on <use>"
    }
    if (attrName === "id" && !SAFE_ID_RE.test(attrValue)) return `invalid id "${attrValue}"`
    if (attrName === "style" || (URL_PAINT_ATTRS.has(attrName) && /\burl\s*\(/i.test(attrValue))) {
      const cssErr = validateSceneCss(attrValue)
      if (cssErr) return cssErr
    }
  }
  return null
}

export function validateSpotlightSceneBundle(raw: string | Uint8Array): SpotlightSceneValidationResult {
  let html: string
  let bytes: number
  if (typeof raw === "string") {
    html = raw
    bytes = textEncoder.encode(html).length
  } else {
    bytes = raw.byteLength
    try {
      html = utf8Decoder.decode(raw)
    } catch {
      return { ok: false, reason: "scene bundle must be valid UTF-8" }
    }
  }
  if (bytes < 1 || bytes > MAX_SPOTLIGHT_SCENE_BYTES) {
    return { ok: false, reason: `scene bundle must be 1..${MAX_SPOTLIGHT_SCENE_BYTES} UTF-8 bytes` }
  }
  if (CONTROL_CHAR_RE.test(html)) return { ok: false, reason: "scene bundle contains control characters" }

  const stack: string[] = []
  let svgDepth = 0
  let elements = 0
  let visualElements = 0
  let pos = 0
  while (pos < html.length) {
    const lt = html.indexOf("<", pos)
    if (lt === -1) break
    if (html[lt + 1] === "!" || html[lt + 1] === "?") return { ok: false, reason: "disallowed declaration or comment" }
    const gt = html.indexOf(">", lt + 1)
    if (gt === -1) return { ok: false, reason: "unclosed markup tag" }
    const token = html.slice(lt + 1, gt)
    if (token.includes("<")) return { ok: false, reason: "nested < inside markup tag" }
    if (token.startsWith("/")) {
      const closeName = token.slice(1).trim().toLowerCase()
      if (!SAFE_SCENE_TAGS.has(closeName) || stack.pop() !== closeName) {
        return { ok: false, reason: `mismatched closing tag </${closeName}>` }
      }
      if (closeName === "svg") svgDepth -= 1
      pos = gt + 1
      continue
    }
    const selfClosing = token.endsWith("/")
    const body = selfClosing ? token.slice(0, -1) : token
    const nameMatch = /^([A-Za-z][A-Za-z0-9-]*)(?=\s|$)/.exec(body)
    if (!nameMatch) return { ok: false, reason: "malformed opening tag" }
    const tagName = nameMatch[1]!.toLowerCase()
    const rawAttrs = body.slice(nameMatch[0].length)
    if (tagName === "style") {
      if (svgDepth > 0) return { ok: false, reason: "<style> is not allowed inside <svg>" }
      if (selfClosing || rawAttrs.trim().length > 0) return { ok: false, reason: "<style> must have no attributes" }
      const rest = html.slice(gt + 1)
      const closeMatch = STYLE_CLOSE_RE.exec(rest)
      if (!closeMatch) return { ok: false, reason: "unclosed <style> block" }
      const cssBody = rest.slice(0, closeMatch.index)
      if (cssBody.includes("<")) return { ok: false, reason: "forbidden < inside <style>" }
      const cssErr = validateSceneCss(cssBody)
      if (cssErr) return { ok: false, reason: cssErr }
      elements += 1
      if (elements > MAX_SPOTLIGHT_SCENE_ELEMENTS) return { ok: false, reason: "scene exceeds max element count" }
      pos = gt + 1 + closeMatch.index + closeMatch[0].length
      continue
    }
    if (!SAFE_SCENE_TAGS.has(tagName)) return { ok: false, reason: `disallowed tag <${tagName}>` }
    const attrErr = validateTagAttributes(tagName, rawAttrs)
    if (attrErr) return { ok: false, reason: attrErr }
    elements += 1
    visualElements += 1
    if (elements > MAX_SPOTLIGHT_SCENE_ELEMENTS) return { ok: false, reason: "scene exceeds max element count" }
    if (!selfClosing) {
      stack.push(tagName)
      if (tagName === "svg") svgDepth += 1
      if (stack.length > MAX_SPOTLIGHT_SCENE_DEPTH) return { ok: false, reason: "scene exceeds max nesting depth" }
    }
    pos = gt + 1
  }
  if (stack.length > 0 || visualElements === 0) return { ok: false, reason: "scene must be well-formed markup" }
  return { ok: true, html, bytes }
}

export function buildSpotlightSceneSrcDoc(
  fragment: string,
  options: { readonly theme: "light" | "dark"; readonly reducedMotion: boolean; readonly locale?: string },
): string | null {
  const checked = validateSpotlightSceneBundle(fragment)
  if (!checked.ok) return null
  const theme = options.theme === "dark" ? "dark" : "light"
  const reducedMotion = options.reducedMotion ? "true" : "false"
  const safeLocale = options.locale && SAFE_LOCALE_ATTR_RE.test(options.locale) ? options.locale : "en"
  const htmlAttrs = `lang="${safeLocale}" data-theme="${theme}" data-reduced-motion="${reducedMotion}"`
  return [
    "<!doctype html>",
    `<html ${htmlAttrs} style="color-scheme:${theme}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${SPOTLIGHT_SCENE_SRCDOC_CSP}">`,
    "<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}</style>",
    `</head><body>${checked.html}</body></html>`,
  ].join("")
}
