import { parseSlideAssetPath, stripTrailingSlashes } from "./slide-markdown"

export const SLIDE_THEME_CSS_MAX_BYTES = 64 * 1024

export const SLIDE_THEME_CSS_VARS = [
  "--slide-stage-bg", "--slide-bg", "--slide-card-bg", "--slide-ink",
  "--slide-muted", "--slide-accent", "--slide-border", "--slide-display-font", "--slide-body-font",
] as const

export const SLIDE_THEME_CSS_CLASSES = [
  ".alook-slide-stage", ".alook-slide-card", ".alook-slide-canvas", ".alook-slide-title",
  ".alook-slide-kicker", ".alook-slide-bullet", ".alook-slide-media", ".alook-slide-col", ".alook-slide-quote",
] as const

const BLOCKED_AT_RULE_RE = /^@(?:import|charset|namespace)\b/i
const CONDITIONAL_AT_RULE_RE = /^@(?:media|supports|container|layer)\b/i
const KEYFRAMES_AT_RULE_RE = /^@(?:-webkit-)?keyframes\b/i
const DANGEROUS_DECL_RE = /(?:expression\s*\(|behavior\s*:|-moz-binding\s*:|javascript\s*:|vbscript\s*:|@import)/i

function stripCommentsAndTagBreaks(css: string): string {
  // 1. Strip /* ... */ comments in linear O(n) time (no polynomial regex)
  let noComments = ""
  let i = 0
  while (i < css.length) {
    const start = css.indexOf("/*", i)
    if (start < 0) {
      noComments += css.slice(i)
      break
    }
    noComments += css.slice(i, start)
    const end = css.indexOf("*/", start + 2)
    if (end < 0) break
    i = end + 2
  }

  // 2. Linearly strip HTML tags / <script>...</script> blocks and guarantee zero '<' remain
  const lower = noComments.toLowerCase()
  let out = ""
  let pos = 0
  while (pos < noComments.length) {
    const ch = noComments[pos]!
    const code = ch.charCodeAt(0)
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      pos++
      continue
    }
    if (ch === "<") {
      if (lower.startsWith("<script", pos) && (pos + 7 >= lower.length || /[\s>/]/.test(lower[pos + 7]!))) {
        const closeTag = lower.indexOf("</script", pos + 7)
        if (closeTag < 0) break
        const closeGt = noComments.indexOf(">", closeTag + 8)
        pos = closeGt < 0 ? noComments.length : closeGt + 1
      } else {
        const gt = noComments.indexOf(">", pos + 1)
        pos = gt < 0 ? pos + 1 : gt + 1
      }
      out += ";"
      continue
    }
    out += ch
    pos++
  }
  return out
}

function unescapeCssForCheck(value: string): string {
  return value.replace(/\\([0-9a-fA-F]{1,6}\s?|.)/g, (_, esc: string) => {
    if (/^[0-9a-fA-F]/.test(esc)) {
      const code = Number.parseInt(esc.trim(), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
    }
    return esc
  })
}

function rewriteAssetUrl(rawInner: string, assetBaseUrl: string): string | null {
  const trimmed = rawInner.trim().replace(/^["']|["']$/g, "").trim()
  const name = parseSlideAssetPath(trimmed)
  if (!name) return null
  const base = stripTrailingSlashes(assetBaseUrl)
  const q = base.indexOf("?")
  const seg = `/${encodeURIComponent(name)}`
  const resolved = q >= 0 ? `${base.slice(0, q)}${seg}${base.slice(q)}` : `${base}${seg}`
  return `url("${resolved}")`
}

function sanitizeDeclarations(body: string, assetBaseUrl: string): string {
  const parts: string[] = []
  let cur = ""
  let quote: string | null = null
  let parenDepth = 0

  const flush = () => {
    const raw = cur.trim()
    cur = ""
    if (!raw) return
    const colon = raw.indexOf(":")
    if (colon <= 0) return
    const prop = raw.slice(0, colon).trim()
    const val = raw.slice(colon + 1).trim()
    if (!prop || !val || !/^(?:--[A-Za-z0-9_-]+|-?[a-zA-Z][a-zA-Z0-9-]*)$/.test(prop)) return
    const normalized = unescapeCssForCheck(`${prop}:${val}`)
    if (DANGEROUS_DECL_RE.test(normalized)) return

    let blocked = false
    const rewrittenVal = val.replace(/url\(\s*([^)]*?)\s*\)/gi, (_, inner: string) => {
      const safe = rewriteAssetUrl(inner, assetBaseUrl)
      if (!safe) { blocked = true; return "none" }
      return safe
    })
    if (blocked || /[<>]/.test(rewrittenVal)) return
    parts.push(`${prop}:${rewrittenVal}`)
  }

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (quote) {
      cur += ch
      if (ch === "\\" && i + 1 < body.length) { cur += body[++i]!; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === "(") { parenDepth++; cur += ch; continue }
    if (ch === ")") { parenDepth = Math.max(0, parenDepth - 1); cur += ch; continue }
    if (ch === ";" && parenDepth === 0) { flush(); continue }
    cur += ch
  }
  flush()
  return parts.join(";")
}

function splitSelectors(raw: string): string[] {
  const list: string[] = []
  let cur = ""
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      cur += ch
      if (ch === "\\" && i + 1 < raw.length) { cur += raw[++i] ?? ""; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === "(" || ch === "[") { depth++; cur += ch; continue }
    if (ch === ")" || ch === "]") { depth = Math.max(0, depth - 1); cur += ch; continue }
    if (ch === "," && depth === 0) {
      if (cur.trim()) list.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim()) list.push(cur.trim())
  return list
}

function scopeSelectorList(rawSelectors: string, scopeSelector: string): string {
  const out: string[] = []
  for (const sel of splitSelectors(rawSelectors)) {
    if (!sel || /[<>@]/.test(sel)) continue
    if (/^(?::root|html|body|:host)$/i.test(sel)) {
      out.push(scopeSelector)
    } else if (/^(?::root|html|body|:host)([\s>+~.:[#])/i.test(sel)) {
      out.push(sel.replace(/^(?::root|html|body|:host)/i, scopeSelector))
    } else if (/^\.alook-slide-stage(?:$|[\s>+~.:[#])/.test(sel)) {
      out.push(`${scopeSelector}${sel}`, `${scopeSelector} ${sel}`)
    } else {
      out.push(`${scopeSelector} ${sel}`)
    }
  }
  return out.join(",")
}

function processCssBlocks(css: string, scopeSelector: string, assetBaseUrl: string, insideKeyframes = false): string {
  const out: string[] = []
  let i = 0
  const len = css.length

  while (i < len) {
    while (i < len && /\s/.test(css[i]!)) i++
    if (i >= len) break

    const start = i
    let quote: string | null = null
    while (i < len) {
      const ch = css[i]!
      if (quote) {
        if (ch === "\\" && i + 1 < len) { i += 2; continue }
        if (ch === quote) quote = null
        i++
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; i++; continue }
      if (ch === ";" || ch === "{") break
      i++
    }
    if (i >= len) break

    const prelude = css.slice(start, i).trim()
    if (css[i] === ";") { i++; continue }

    i++
    const bodyStart = i
    let depth = 1
    quote = null
    while (i < len && depth > 0) {
      const ch = css[i]!
      if (quote) {
        if (ch === "\\" && i + 1 < len) { i += 2; continue }
        if (ch === quote) quote = null
        i++
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; i++; continue }
      if (ch === "{") depth++
      else if (ch === "}") depth--
      i++
    }
    const blockBody = css.slice(bodyStart, Math.max(bodyStart, i - 1))
    if (!prelude || BLOCKED_AT_RULE_RE.test(prelude)) continue

    if (prelude.startsWith("@")) {
      if (KEYFRAMES_AT_RULE_RE.test(prelude)) {
        const inner = processCssBlocks(blockBody, scopeSelector, assetBaseUrl, true)
        if (inner) out.push(`${prelude}{${inner}}`)
      } else if (CONDITIONAL_AT_RULE_RE.test(prelude)) {
        const inner = processCssBlocks(blockBody, scopeSelector, assetBaseUrl, false)
        if (inner) out.push(`${prelude}{${inner}}`)
      }
      continue
    }

    const decls = sanitizeDeclarations(blockBody, assetBaseUrl)
    if (!decls) continue
    if (insideKeyframes) {
      if (/^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/i.test(prelude)) {
        out.push(`${prelude}{${decls}}`)
      }
    } else {
      const scoped = scopeSelectorList(prelude, scopeSelector)
      if (scoped) out.push(`${scoped}{${decls}}`)
    }
  }

  return out.join("\n")
}

export function scopeSlideThemeCss(rawCss: string, scopeSelector: string, assetBaseUrl: string): string {
  if (!rawCss || !scopeSelector.trim()) return ""
  if (new TextEncoder().encode(rawCss).byteLength > SLIDE_THEME_CSS_MAX_BYTES) return ""
  const cleaned = stripCommentsAndTagBreaks(rawCss)
  return processCssBlocks(cleaned, scopeSelector.trim(), assetBaseUrl, false)
}
