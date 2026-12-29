import { isMentionEndBoundary, isMentionStartBoundary } from "./community-mentions"
import {
  findMatchingBacktickClose,
  getCodeFenceOpener,
  isHorizontalSpace,
  skipLeadingIndent,
} from "./chat-markdown-scan"

export const NOTIFICATION_TITLE_MAX_GRAPHEMES = 80

const MAX_HTML_TAG_LENGTH = 1024
const MAX_MENTION_NAME_LENGTH = 100
const MAX_PREVIEW_MARKER_LENGTH = 512

const CONTROL_AND_BIDI_RE =
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g
const COLLAPSE_SPACE_RE = /[\r\n\t\u00a0\u2028\u2029\s]+/gu
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._+-]/
const MENTION_DISALLOWED_CHAR_RE = /[@#\n\r\t[\]`|\\!?,;:()<>/]/

const BLOCK_HTML_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
])

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" })

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45
}

function isHtmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function isAttrNameStart(code: number): boolean {
  return isAsciiLetter(code) || code === 95 || code === 58
}

function isAttrNameChar(code: number): boolean {
  return isAttrNameStart(code) || (code >= 48 && code <= 57) || code === 46 || code === 45
}

function isUnquotedAttrValueChar(code: number): boolean {
  return (
    !isHtmlSpace(code)
    && code !== 34
    && code !== 39
    && code !== 61
    && code !== 60
    && code !== 62
    && code !== 96
  )
}

/** End offset after a closed HTML comment starting at `start` (`<!--...-->`, `<!-->`, `<!--->`), or -1. */
export function findHtmlCommentEnd(text: string, start: number, lastClose: number): number {
  if (text.startsWith("<!-->", start)) return start + 5
  if (text.startsWith("<!--->", start)) return start + 6
  if (start + 4 > lastClose) return -1
  const close = text.indexOf("-->", start + 4)
  return close === -1 ? -1 : close + 3
}

function matchHtmlTagEnd(
  text: string,
  start: number,
  lastGt: number,
): { end: number; isBlock: boolean } | null {
  if (start >= lastGt) return null
  const limit = Math.min(text.length, start + MAX_HTML_TAG_LENGTH)
  let i = start + 1
  if (i >= limit) return null
  const isClosing = text.charCodeAt(i) === 47
  if (isClosing) i += 1
  if (i >= limit || !isAsciiLetter(text.charCodeAt(i))) return null
  const nameStart = i
  i += 1
  while (i < limit && isAsciiTagNameChar(text.charCodeAt(i))) i += 1
  const tagName = text.slice(nameStart, i)
  if (i >= limit) return null
  const afterName = text.charCodeAt(i)
  if (afterName === 58 || afterName === 64) return null

  if (isClosing) {
    while (i < limit && isHtmlSpace(text.charCodeAt(i))) i += 1
    if (i < limit && text.charCodeAt(i) === 62) {
      return { end: i + 1, isBlock: BLOCK_HTML_TAGS.has(tagName.toLowerCase()) }
    }
    return null
  }

  while (i < limit) {
    const spaceStart = i
    while (i < limit && isHtmlSpace(text.charCodeAt(i))) i += 1
    if (i >= limit) return null
    const c = text.charCodeAt(i)
    if (c === 62) {
      return { end: i + 1, isBlock: BLOCK_HTML_TAGS.has(tagName.toLowerCase()) }
    }
    if (c === 47 && i + 1 < limit && text.charCodeAt(i + 1) === 62) {
      return { end: i + 2, isBlock: BLOCK_HTML_TAGS.has(tagName.toLowerCase()) }
    }
    if (i === spaceStart || !isAttrNameStart(c)) return null
    i += 1
    while (i < limit && isAttrNameChar(text.charCodeAt(i))) i += 1
    let eqPos = i
    while (eqPos < limit && isHtmlSpace(text.charCodeAt(eqPos))) eqPos += 1
    if (eqPos < limit && text.charCodeAt(eqPos) === 61) {
      i = eqPos + 1
      while (i < limit && isHtmlSpace(text.charCodeAt(i))) i += 1
      if (i >= limit) return null
      const quote = text.charCodeAt(i)
      if (quote === 34 || quote === 39) {
        const closeQuote = text.indexOf(quote === 34 ? "\"" : "'", i + 1)
        if (closeQuote === -1 || closeQuote >= limit) return null
        i = closeQuote + 1
      } else {
        const valStart = i
        while (i < limit && isUnquotedAttrValueChar(text.charCodeAt(i))) i += 1
        if (i === valStart) return null
      }
    }
  }
  return null
}

function findCodeFenceEnd(text: string, lineStart: number, fenceChar: number, fenceLen: number): number {
  const n = text.length
  let pos = text.indexOf("\n", lineStart)
  if (pos === -1) return n
  pos += 1
  while (pos < n) {
    const nextNl = text.indexOf("\n", pos)
    const lineEnd = nextNl === -1 ? n : nextNl
    const indent = skipLeadingIndent(text, pos, lineEnd)
    if (indent - pos <= 3 && indent < lineEnd && text.charCodeAt(indent) === fenceChar) {
      let run = 0
      while (indent + run < lineEnd && text.charCodeAt(indent + run) === fenceChar) run += 1
      if (run >= fenceLen) {
        let rest = indent + run
        while (rest < lineEnd && isHorizontalSpace(text.charCodeAt(rest))) rest += 1
        if (rest === lineEnd || text.charCodeAt(rest) === 13) {
          return nextNl === -1 ? n : nextNl + 1
        }
      }
    }
    if (nextNl === -1) return n
    pos = nextNl + 1
  }
  return n
}

/**
 * Strips HTML comments and (when `stripTags` is true) raw HTML tags in O(n)
 * while keeping fenced code, inline code, math, and autolinks intact.
 */
export function stripHtmlMarkup(
  content: string,
  options?: { stripTags?: boolean },
): string {
  if (!content) return content
  const stripTags = options?.stripTags ?? true
  const cleaned = stripTags ? content.replace(CONTROL_AND_BIDI_RE, "") : content
  if (stripTags ? !cleaned.includes("<") : !cleaned.includes("<!--")) return cleaned
  const n = cleaned.length
  const lastCommentClose = cleaned.includes("<!--") ? cleaned.lastIndexOf("-->") : -1
  const lastGt = stripTags ? cleaned.lastIndexOf(">") : -1
  let out = ""
  let plainStart = 0
  let i = 0
  let atLineStart = true
  const flush = (end: number) => {
    if (end > plainStart) out += cleaned.slice(plainStart, end)
  }

  while (i < n) {
    const c = cleaned.charCodeAt(i)
    if (atLineStart) {
      const nextNl = cleaned.indexOf("\n", i)
      const lineEnd = nextNl === -1 ? n : nextNl
      const indent = skipLeadingIndent(cleaned, i, lineEnd)
      const fence = getCodeFenceOpener(cleaned.slice(i, lineEnd), indent - i)
      if (fence && indent - i <= 3) {
        const fenceEnd = findCodeFenceEnd(cleaned, i, fence.charCode, fence.len)
        i = fenceEnd
        atLineStart = true
        continue
      }
      atLineStart = false
    }
    if (c === 10) {
      atLineStart = true
      i += 1
      continue
    }
    if (c === 96) {
      let run = 0
      while (i + run < n && cleaned.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(cleaned, i + run, run)
      if (closeEnd !== -1) {
        i = closeEnd
        continue
      }
      i += run
      continue
    }
    if (c === 36 && i + 1 < n && cleaned.charCodeAt(i + 1) === 36) {
      const closeMath = cleaned.indexOf("$$", i + 2)
      if (closeMath !== -1) {
        i = closeMath + 2
        continue
      }
      i += 2
      continue
    }
    if (c === 60) {
      if (cleaned.startsWith("<!--", i)) {
        const end = findHtmlCommentEnd(cleaned, i, lastCommentClose)
        if (end !== -1) {
          flush(i)
          out += " "
          i = end
          plainStart = i
          continue
        }
      }
      if (stripTags) {
        const tag = matchHtmlTagEnd(cleaned, i, lastGt)
        if (tag) {
          flush(i)
          if (tag.isBlock) out += " "
          i = tag.end
          plainStart = i
          continue
        }
      }
    }
    i += 1
  }
  flush(n)
  return out
}

/** Strips HTML comments, slide directives, and raw HTML tags in O(n) while keeping code, math, and autolinks intact. */
export function stripHtmlMarkupForNotification(content: string): string {
  return stripHtmlMarkup(content, { stripTags: true })
}

const PREVIEW_MARKER_PREFIXES = ["[alook-html-preview](", "[alook-ui]("] as const

/** Strips orphan or non-standalone `[alook-html-preview](...)` and `[alook-ui](...)` markers in O(n) time. */
export function stripOrphanPreviewMarkers(content: string): string {
  if (!content.includes("[alook-html-preview]") && !content.includes("[alook-ui]")) return content
  const n = content.length
  let out = ""
  let plainStart = 0
  let i = 0
  let atLineStart = true
  const flush = (end: number) => {
    if (end > plainStart) out += content.slice(plainStart, end)
  }

  while (i < n) {
    const c = content.charCodeAt(i)
    if (atLineStart) {
      const nextNl = content.indexOf("\n", i)
      const lineEnd = nextNl === -1 ? n : nextNl
      const indent = skipLeadingIndent(content, i, lineEnd)
      const fence = getCodeFenceOpener(content.slice(i, lineEnd), indent - i)
      if (fence && indent - i <= 3) {
        i = findCodeFenceEnd(content, i, fence.charCode, fence.len)
        atLineStart = true
        continue
      }
      atLineStart = false
    }
    if (c === 10) {
      atLineStart = true
      i += 1
      continue
    }
    if (c === 96) {
      let run = 0
      while (i + run < n && content.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(content, i + run, run)
      i = closeEnd !== -1 ? closeEnd : i + run
      continue
    }
    if (c === 91) {
      let matchedPrefix: string | null = null
      for (const prefix of PREVIEW_MARKER_PREFIXES) {
        if (content.startsWith(prefix, i)) {
          matchedPrefix = prefix
          break
        }
      }
      if (matchedPrefix) {
        const limit = Math.min(n, i + MAX_PREVIEW_MARKER_LENGTH)
        let j = i + matchedPrefix.length
        while (j < limit) {
          const ch = content.charCodeAt(j)
          if (ch === 41) {
            flush(i)
            out += " "
            i = j + 1
            plainStart = i
            matchedPrefix = null
            break
          }
          if (ch === 10 || ch === 13) break
          j += 1
        }
        if (matchedPrefix === null) continue
      }
    }
    i += 1
  }
  flush(n)
  return out
}

/** Strips `#\d{4,}` mention discriminators (`@Alice#1234` -> `@Alice`) in O(n), protecting code spans and fences. */
export function stripMentionDiscriminators(text: string): string {
  if (!text.includes("@") || !text.includes("#")) return text
  const n = text.length
  let out = ""
  let plainStart = 0
  let i = 0
  let atLineStart = true
  const flush = (end: number) => {
    if (end > plainStart) out += text.slice(plainStart, end)
  }

  while (i < n) {
    const c = text.charCodeAt(i)
    if (atLineStart) {
      const nextNl = text.indexOf("\n", i)
      const lineEnd = nextNl === -1 ? n : nextNl
      const indent = skipLeadingIndent(text, i, lineEnd)
      const fence = getCodeFenceOpener(text.slice(i, lineEnd), indent - i)
      if (fence && indent - i <= 3) {
        i = findCodeFenceEnd(text, i, fence.charCode, fence.len)
        atLineStart = true
        continue
      }
      atLineStart = false
    }
    if (c === 10) {
      atLineStart = true
      i += 1
      continue
    }
    if (c === 96) {
      let run = 0
      while (i + run < n && text.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(text, i + run, run)
      i = closeEnd !== -1 ? closeEnd : i + run
      continue
    }
    if (c === 64) {
      const prev = i > 0 ? text[i - 1]! : ""
      const prevIsEmailLocal = prev.length > 0 && EMAIL_LOCAL_CHAR_RE.test(prev)
      if (!prevIsEmailLocal && prev !== "/" && isMentionStartBoundary(text.slice(Math.max(0, i - 2), i))) {
        const scanLimit = Math.min(n, i + 1 + MAX_MENTION_NAME_LENGTH)
        let hash = -1
        for (let k = i + 1; k < scanLimit; k += 1) {
          const ch = text[k]!
          if (ch === "#") {
            hash = k
            break
          }
          if (MENTION_DISALLOWED_CHAR_RE.test(ch)) break
        }
        if (hash > i + 1 && !isHorizontalSpace(text.charCodeAt(hash - 1))) {
          let d = hash + 1
          while (d < n && text.charCodeAt(d) >= 48 && text.charCodeAt(d) <= 57) d += 1
          if (d - (hash + 1) >= 4 && isMentionEndBoundary(text.slice(d, d + 2))) {
            flush(hash)
            i = d
            plainStart = i
            continue
          }
        }
      }
    }
    i += 1
  }
  flush(n)
  return out
}

/** Strips `#\d{4,}` mention discriminators (`@Alice#1234` -> `@Alice`) in O(n) for OS notification previews. */
export function stripNotificationMentionDiscriminators(text: string): string {
  return stripMentionDiscriminators(text)
}

/** Removes control characters and Unicode bidi overrides, collapsing whitespace to single ASCII spaces. */
export function sanitizeNotificationText(text: string): string {
  if (!text) return ""
  return text
    .replace(CONTROL_AND_BIDI_RE, "")
    .replace(COLLAPSE_SPACE_RE, " ")
    .trim()
}

/** Truncates text on grapheme-cluster boundaries without splitting ZWJ emoji, flags, or combining marks. */
export function truncateNotificationText(
  text: string,
  maxGraphemes: number,
  maxCodeUnits?: number,
): string {
  if (!text || maxGraphemes <= 0) return ""
  const codeUnitCap = maxCodeUnits ?? Number.POSITIVE_INFINITY
  if (text.length <= maxGraphemes && text.length <= codeUnitCap) return text

  let graphemeCount = 0
  let prefixEnd = 0
  let exceeded = false
  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
    graphemeCount += 1
    const endOffset = index + segment.length
    if (graphemeCount > maxGraphemes || endOffset > codeUnitCap) {
      exceeded = true
      break
    }
    if (graphemeCount <= maxGraphemes - 1 && endOffset <= codeUnitCap - 1) {
      prefixEnd = endOffset
    }
  }
  if (!exceeded) return text
  return `${text.slice(0, prefixEnd)}…`
}
