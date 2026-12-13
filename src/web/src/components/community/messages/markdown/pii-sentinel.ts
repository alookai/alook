import { validatePiiRedactionSpansForContent, type PiiRedactionSpan } from "@alook/shared"
import { isAllowedExternalLinkUrl } from "@/lib/external-link"

const PII_SENTINEL_OPEN = "\uE000"
const PII_SENTINEL_CLOSE = "\uE001"
const PII_SENTINEL_ESC = "\uE002"
const PII_SENTINEL_ESC_OPEN = "\uE003"

const PII_SENTINEL_RE_SOURCE = `${PII_SENTINEL_OPEN}(\\d+)${PII_SENTINEL_CLOSE}`
const PII_ENCODED_URL_TOKEN_RE = /%EE%80%80(\d+)%EE%80%81|%EE%80%82(%EE%80%82|%EE%80%83)/gi
const PII_ENCODED_URL_PROBE_RE = /%ee%80%(?:80|82)/i
const URL_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const URL_SCHEME_PREFIX_RE = /^[^/?#]*:/

export type PiiSentinelSegment =
  | { kind: "text"; value: string }
  | { kind: "span"; index: number }

function escapeLiteralPua(slice: string): string {
  if (!slice.includes(PII_SENTINEL_OPEN) && !slice.includes(PII_SENTINEL_ESC)) {
    return slice
  }
  return slice
    .replaceAll(PII_SENTINEL_ESC, `${PII_SENTINEL_ESC}${PII_SENTINEL_ESC}`)
    .replaceAll(PII_SENTINEL_OPEN, `${PII_SENTINEL_ESC}${PII_SENTINEL_ESC_OPEN}`)
}

export function unescapeLiteralPua(text: string): string {
  if (!text.includes(PII_SENTINEL_ESC)) return text
  return text.replace(/\uE002([\uE002\uE003])/g, (_, code: string) => (
    code === PII_SENTINEL_ESC_OPEN ? PII_SENTINEL_OPEN : PII_SENTINEL_ESC
  ))
}

export function encodePiiSpanSentinels(
  text: string,
  spans: readonly PiiRedactionSpan[] | undefined,
): { encoded: string; active: boolean } {
  if (!spans || spans.length === 0 || !validatePiiRedactionSpansForContent(spans, text.length)) {
    return { encoded: text, active: false }
  }
  const parts: string[] = []
  let cursor = 0
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index]!
    if (span.start > cursor) {
      parts.push(escapeLiteralPua(text.slice(cursor, span.start)))
    }
    parts.push(`${PII_SENTINEL_OPEN}${index}${PII_SENTINEL_CLOSE}`)
    cursor = span.end
  }
  if (cursor < text.length) {
    parts.push(escapeLiteralPua(text.slice(cursor)))
  }
  return { encoded: parts.join(""), active: true }
}

export function hasPiiSentinel(text: string): boolean {
  return text.includes(PII_SENTINEL_OPEN) && new RegExp(PII_SENTINEL_RE_SOURCE).test(text)
}

export function hasEscapedPuaLiteral(text: string): boolean {
  return text.includes(PII_SENTINEL_ESC)
}

export function splitPiiSentinels(text: string): PiiSentinelSegment[] {
  if (!text.includes(PII_SENTINEL_OPEN)) {
    const restored = unescapeLiteralPua(text)
    return restored.length > 0 ? [{ kind: "text", value: restored }] : []
  }
  const segments: PiiSentinelSegment[] = []
  const re = new RegExp(PII_SENTINEL_RE_SOURCE, "g")
  let cursor = 0
  for (const match of text.matchAll(re)) {
    const matchIndex = match.index
    if (matchIndex > cursor) {
      segments.push({ kind: "text", value: unescapeLiteralPua(text.slice(cursor, matchIndex)) })
    }
    segments.push({ kind: "span", index: Number(match[1]) })
    cursor = matchIndex + match[0].length
  }
  if (cursor < text.length) {
    segments.push({ kind: "text", value: unescapeLiteralPua(text.slice(cursor)) })
  }
  return segments
}

export function piiSpanOriginalSlice(
  spans: readonly PiiRedactionSpan[] | undefined,
  originalText: string | undefined,
  index: number,
): string | undefined {
  if (!spans || originalText === undefined) return undefined
  const span = spans[index]
  if (!span || span.start < 0 || span.end > originalText.length || span.start >= span.end) {
    return undefined
  }
  return originalText.slice(span.start, span.end)
}

export function restorePiiSentinelsToOriginal(
  text: string,
  spans: readonly PiiRedactionSpan[] | undefined,
  originalText: string | undefined,
): string {
  if (!text.includes(PII_SENTINEL_OPEN) && !text.includes(PII_SENTINEL_ESC)) {
    return text
  }
  return splitPiiSentinels(text)
    .map((segment) => (
      segment.kind === "span"
        ? (piiSpanOriginalSlice(spans, originalText, segment.index) ?? "")
        : segment.value
    ))
    .join("")
}

function encodeUrlFragmentPreservingEscapes(value: string): string {
  return encodeURI(value).replace(/%25([0-9A-Fa-f]{2})/g, "%$1")
}

function isSafeRelativeUrl(url: string): boolean {
  if (url.startsWith("//") || url.startsWith("/\\") || url.startsWith("\\\\")) return false
  if (
    url.startsWith("/")
    || url.startsWith("./")
    || url.startsWith("../")
    || url.startsWith("#")
    || url.startsWith("?")
  ) {
    return true
  }
  return !URL_SCHEME_PREFIX_RE.test(url)
}

function isAllowedRestoredHref(href: string): boolean {
  const trimmed = href.trim()
  if (!trimmed || URL_CONTROL_CHAR_RE.test(trimmed)) return false
  if (isSafeRelativeUrl(trimmed)) return true
  return isAllowedExternalLinkUrl(trimmed)
}

function isAllowedRestoredImageSrc(src: string): boolean {
  const trimmed = src.trim()
  if (!trimmed || URL_CONTROL_CHAR_RE.test(trimmed)) return false
  if (isSafeRelativeUrl(trimmed)) return true
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function restorePiiSentinelsInUrl(
  rawUrl: string,
  spans: readonly PiiRedactionSpan[] | undefined,
  originalText: string | undefined,
): string {
  const restoredRaw = restorePiiSentinelsToOriginal(rawUrl, spans, originalText)
  if (!PII_ENCODED_URL_PROBE_RE.test(restoredRaw)) {
    return restoredRaw
  }
  return restoredRaw.replace(PII_ENCODED_URL_TOKEN_RE, (full, idxText: string | undefined, escCode: string | undefined) => {
    if (idxText !== undefined) {
      const original = piiSpanOriginalSlice(spans, originalText, Number(idxText))
      return original !== undefined ? encodeUrlFragmentPreservingEscapes(original) : full
    }
    if (escCode !== undefined) {
      return escCode.toUpperCase() === "%EE%80%83" ? "%EE%80%80" : "%EE%80%82"
    }
    return full
  })
}

export function restorePiiSentinelsInHref(
  href: string | undefined,
  spans: readonly PiiRedactionSpan[] | undefined,
  originalText: string | undefined,
): string | undefined {
  if (!href) return href
  if (
    !href.includes(PII_SENTINEL_OPEN)
    && !href.includes(PII_SENTINEL_ESC)
    && !PII_ENCODED_URL_PROBE_RE.test(href)
  ) {
    return href
  }
  const restored = restorePiiSentinelsInUrl(href, spans, originalText)
  return isAllowedRestoredHref(restored) ? restored : undefined
}

export function restorePiiSentinelsInImageSrc(
  src: string | undefined,
  spans: readonly PiiRedactionSpan[] | undefined,
  originalText: string | undefined,
): string | undefined {
  if (!src) return src
  if (
    !src.includes(PII_SENTINEL_OPEN)
    && !src.includes(PII_SENTINEL_ESC)
    && !PII_ENCODED_URL_PROBE_RE.test(src)
  ) {
    return src
  }
  const restored = restorePiiSentinelsInUrl(src, spans, originalText)
  return isAllowedRestoredImageSrc(restored) ? restored : undefined
}
