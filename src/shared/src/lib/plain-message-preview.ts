import {
  createBacktickScanState,
  findMatchingBacktickClose,
  matchSimpleImage,
  matchSimpleLink,
  replaceInlineQuotesForPreview,
} from "./chat-markdown-scan"
import { formatMathPreviewText } from "./katex-preview"
import { projectMarkdownPreviewFast } from "./message-preview-fast"
import {
  stripHtmlMarkup,
  stripMentionDiscriminators,
  stripOrphanPreviewMarkers,
} from "./notification-preview"
import { REDACTED } from "./redaction"

const INLINE_BLOCK_PREFIX_RE = /^(?:(?:#{1,6}|>)\s+|[-*+]\s+)/u
const LINE_BLOCK_PREFIX_RE = /^[ \t]*(?:(?:#{1,6}|>)\s+|[-*+]\s+|\d{1,9}[.)]\s+)/u
const FENCE_LINE_RE = /^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm
const EMPHASIS_UNDERLINE_RE = /(^|[^\p{L}\p{N}_])_{1,2}([^_]+?)_{1,2}(?=$|[^\p{L}\p{N}_])/gu
const EMPHASIS_STAR_RE = /(^|[^\p{L}\p{N}*])\*{1,2}([^*]+?)\*{1,2}(?=$|[^\p{L}\p{N}*])/gu
const STRIKETHROUGH_RE = /~~([^~]+?)~~/gu

function stripInlineDelimitersOutsideCode(text: string): string {
  const n = text.length
  const backticks = createBacktickScanState()
  let out = ""
  let plainStart = 0
  let i = 0
  const flushPlain = (end: number) => {
    if (end <= plainStart) return
    out += text
      .slice(plainStart, end)
      .replace(STRIKETHROUGH_RE, "$1")
      .replace(EMPHASIS_STAR_RE, "$1$2")
      .replace(EMPHASIS_UNDERLINE_RE, "$1$2")
  }

  while (i < n) {
    if (text.charCodeAt(i) === 96) {
      let run = 0
      while (i + run < n && text.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(text, i + run, run, backticks)
      if (closeEnd !== -1) {
        flushPlain(i)
        out += text.slice(i + run, closeEnd - run).trim()
        i = closeEnd
        plainStart = i
        continue
      }
      i += run
      continue
    }
    i += 1
  }
  flushPlain(n)
  return out
}

/**
 * Zero-`zod`, zero-`remark` O(n) inline markup sanitizer for `<InlineMarkdown>` surfaces.
 * Strips all 6 non-Markdown syntaxes, links, images, and code fences while preserving inline bold/italic/code.
 */
export function sanitizeInlinePreviewMarkup(raw: string | null | undefined): string {
  if (!raw) return ""
  const withoutComments = stripHtmlMarkup(raw, { stripTags: false })
  const withoutFences = withoutComments.replace(/\r\n?/g, "\n").replace(FENCE_LINE_RE, "")
  const withQuotes = replaceInlineQuotesForPreview(withoutFences)
  const text = stripOrphanPreviewMarkers(withQuotes)
  const n = text.length
  const backticks = createBacktickScanState()
  const lastSpoilerClose = text.lastIndexOf("||")
  const lastMathClose = text.lastIndexOf("$$")
  let out = ""
  let plainStart = 0
  let i = 0
  const flush = (end: number) => {
    if (end > plainStart) out += stripMentionDiscriminators(text.slice(plainStart, end))
  }

  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 96) {
      let run = 0
      while (i + run < n && text.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(text, i + run, run, backticks)
      if (closeEnd !== -1) {
        flush(i)
        out += text.slice(i, closeEnd)
        i = closeEnd
        plainStart = i
        continue
      }
      i += run
      continue
    }
    if (c === 124 && i + 1 < n && text.charCodeAt(i + 1) === 124 && i + 2 < lastSpoilerClose) {
      const closeIdx = text.indexOf("||", i + 2)
      if (closeIdx > i + 2) {
        flush(i)
        out += "[Spoiler]"
        i = closeIdx + 2
        plainStart = i
        continue
      }
    }
    if (c === 36 && i + 1 < n && text.charCodeAt(i + 1) === 36 && i + 2 < lastMathClose) {
      const closeIdx = text.indexOf("$$", i + 2)
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx).replace(/\s+/gu, " ").trim()
        flush(i)
        out += inner ? formatMathPreviewText(inner) : ""
        i = closeIdx + 2
        plainStart = i
        continue
      }
    }
    if (c === 33 && i + 1 < n && text.charCodeAt(i + 1) === 91) {
      const img = matchSimpleImage(text, i)
      if (img) {
        flush(i)
        out += img.alt ? `Photo: ${img.alt}` : "Photo"
        i = img.end
        plainStart = i
        continue
      }
    }
    if (c === 91) {
      const link = matchSimpleLink(text, i)
      if (link) {
        flush(i)
        out += link.label
        i = link.end
        plainStart = i
        continue
      }
    }
    i += 1
  }
  flush(n)
  return out
    .replace(REDACTED, "[redacted]")
    .replace(/\r?\n+/g, " ")
    .replace(INLINE_BLOCK_PREFIX_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim()
}

/**
 * Zero-`zod`, zero-`remark` O(n) single-line plain preview formatter safe for SDK & Service Worker bundles.
 */
export function formatPlainMessagePreview(raw: string | null | undefined): string {
  if (!raw) return ""
  const withoutComments = stripHtmlMarkup(raw, { stripTags: false })
  const withQuotes = replaceInlineQuotesForPreview(withoutComments)
  const withoutMarkers = stripOrphanPreviewMarkers(withQuotes)
  const fastText = projectMarkdownPreviewFast(withoutMarkers, false)
  if (fastText !== null) {
    return fastText.replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
  }
  const perLineCleaned = withoutMarkers
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(LINE_BLOCK_PREFIX_RE, ""))
    .join("\n")
  return stripInlineDelimitersOutsideCode(sanitizeInlinePreviewMarkup(perLineCleaned))
    .replace(REDACTED, "[redacted]")
    .replace(/\s+/gu, " ")
    .trim()
}
