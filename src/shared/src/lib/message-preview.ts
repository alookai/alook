import type { Root } from "mdast"
import type { CommunityMessageResource } from "../community/resources"
import {
  extractDecisionCardFromEmbeds,
  formatDecisionCardSummary,
  type DecisionCardEmbed,
} from "../community/decision-card"
import {
  extractBotErrorFromEmbeds,
  formatBotErrorFallbackContent,
  type BotErrorEmbed,
} from "../community/bot-error-card"
import {
  extractBotMemoryUpdateFromEmbeds,
  formatBotMemoryUpdateFallbackContent,
  type BotMemoryUpdateEmbed,
} from "../community/bot-memory-update"
import {
  extractForwardedMessageFromEmbeds,
  formatForwardedMessagePreview,
  type ForwardedMessageEmbed,
} from "../community/forward"
import { ATTACHMENT_DISPLAY_MODE_STICKER, truncateMessagePreview } from "../constants/community"
import { chatMarkdownProcessor } from "./chat-markdown"
import {
  AUTOLINK_START_RE,
  GFM_TABLE_DELIMITER_LINE_RE,
  collectTopLevelFencedCodeBlock,
  findMatchingBacktickClose,
  getCodeFenceOpener,
  isHorizontalSpace,
  matchInlineQuote,
  matchSimpleImage,
  matchSimpleLink,
  skipLeadingIndent,
  skipLiteralBracket,
  splitLfLinesFailClosed,
} from "./chat-markdown-scan"
import {
  isHtmlPreviewFile,
  MAX_HTML_PREVIEW_BYTES,
  replaceHtmlPreviewMarkers,
  type HtmlPreviewAttachment,
} from "./html-preview"
import {
  GENUI_PREVIEW_MARKER,
  isGenUiFile,
  MAX_GENUI_BYTES,
  replaceGenUiMarkers,
} from "./genui-preview"
import {
  stripHtmlMarkupForNotification,
  stripOrphanPreviewMarkers,
} from "./notification-preview"
import { REDACTED } from "./redaction"

export type MessagePreviewAttachment = HtmlPreviewAttachment & {
  displayMode?: string | null
}

export type MessagePreviewOptions = {
  forNotification?: boolean
}

export type MessagePreviewInput = Partial<Pick<CommunityMessageResource,
  "content" | "type" | "systemKind" | "embeds"
>> & {
  attachments?: readonly MessagePreviewAttachment[]
  approval?: Pick<NonNullable<CommunityMessageResource["approval"]>, "friendshipId">
  botCreation?: Pick<NonNullable<CommunityMessageResource["botCreation"]>, "requestId">
  serverSetup?: Pick<NonNullable<CommunityMessageResource["serverSetup"]>, "requestId" | "name">
  botTrigger?: Pick<NonNullable<CommunityMessageResource["botTrigger"]>, "requestId" | "targetName" | "action">
  decisionCard?: DecisionCardEmbed
  botError?: BotErrorEmbed
  botMemoryUpdate?: BotMemoryUpdateEmbed
  forwarded?: ForwardedMessageEmbed
}

type TextNode = {
  type: string
  value?: string
  alt?: string | null
  lang?: string | null
  discriminator?: string
  children?: TextNode[]
}

const MAX_KATEX_UNWRAP_LENGTH = 2048
const MAX_KATEX_UNWRAP_DEPTH = 32

const KATEX_SKIP_ONLY_COLOR_MACROS = new Set(["color"])
const KATEX_ONE_COLOR_BODY_MACROS = new Set(["textcolor", "colorbox"])
const KATEX_TWO_COLOR_BODY_MACROS = new Set(["fcolorbox"])

const KATEX_TEXT_MACROS = new Set([
  "text",
  "textbf",
  "textit",
  "textrm",
  "textsf",
  "texttt",
  "textup",
  "textnormal",
  "textmd",
  "textsc",
  "textsl",
  "textcircled",
  "emph",
])

const KATEX_MATH_STYLE_MACROS = new Set([
  "mathrm",
  "mathbf",
  "mathit",
  "mathsf",
  "mathtt",
  "mathnormal",
  "mathcal",
  "mathbb",
  "mathfrak",
  "mathscr",
  "mathord",
  "mathllap",
  "mathrlap",
  "mathclap",
])

const KATEX_SIZE_MACROS = new Set([
  "tiny",
  "scriptsize",
  "footnotesize",
  "small",
  "normalsize",
  "large",
  "Large",
  "LARGE",
  "huge",
  "Huge",
])

const KATEX_SYMBOL_MACROS: Record<string, string> = {
  lt: "<",
  gt: ">",
  textless: "<",
  textgreater: ">",
  textbar: "|",
  textbackslash: "\\",
  textunderscore: "_",
  textbraceleft: "{",
  textbraceright: "}",
  quad: " ",
  qquad: " ",
}

const KATEX_ESCAPED_CHARS: Record<string, string> = {
  "&": "&",
  "%": "%",
  "_": "_",
  "#": "#",
  "{": "{",
  "}": "}",
  "$": "$",
  " ": " ",
  ",": " ",
  ";": " ",
  ":": " ",
  "!": "",
}

const MATH_MODE_DISALLOWED_CHARS = new Set(["+", "-", "=", "*", "/", "<", ">", "|", "&"])
const ALWAYS_DISALLOWED_CHARS = new Set(["^", "_", "$"])

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiAlphaNum(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57)
}

function skipOptionalBracketArg(input: string, pos: number, end: number): number | null {
  const start = skipLeadingIndent(input, pos, end)
  if (start >= end || input[start] !== "[") return pos
  let i = start + 1
  while (i < end) {
    const ch = input[i]
    if (ch === "\\") {
      if (i + 1 >= end) return null
      i += 2
      continue
    }
    if (ch === "{" || ch === "}" || ch === "[") return null
    if (ch === "]") return i + 1
    i += 1
  }
  return null
}

function skipBalancedGroup(input: string, pos: number, end: number, depth: number): number | null {
  let i = skipLeadingIndent(input, pos, end)
  if (i >= end || input[i] !== "{") return null
  let level = 0
  while (i < end) {
    const ch = input[i]
    if (ch === "\\") {
      if (i + 1 >= end) return null
      i += 2
      continue
    }
    if (ch === "{") {
      level += 1
      if (depth + level > MAX_KATEX_UNWRAP_DEPTH) return null
    } else if (ch === "}") {
      level -= 1
      if (level === 0) return i + 1
    }
    i += 1
  }
  return null
}

type KatexUnwrapState = {
  out: string[]
  hasStylingMacro: boolean
}

function unwrapKatexSegment(
  input: string,
  start: number,
  end: number,
  stopAtCloseBrace: boolean,
  depth: number,
  inTextMode: boolean,
  state: KatexUnwrapState,
): number | null {
  if (depth > MAX_KATEX_UNWRAP_DEPTH) return null
  let i = start
  while (i < end) {
    const ch = input[i]!
    if (ch === "{") {
      const next = unwrapKatexSegment(input, i + 1, end, true, depth + 1, inTextMode, state)
      if (next === null) return null
      i = next
      continue
    }
    if (ch === "}") {
      return stopAtCloseBrace ? i + 1 : null
    }
    if (ch === "\\") {
      if (i + 1 >= end) return null
      const nextChar = input[i + 1]!
      if (!isAsciiLetter(nextChar.charCodeAt(0))) {
        const mapped = KATEX_ESCAPED_CHARS[nextChar]
        if (mapped === undefined) return null
        if (mapped) state.out.push(mapped)
        i += 2
        continue
      }
      let nameEnd = i + 2
      while (nameEnd < end && isAsciiLetter(input.charCodeAt(nameEnd))) nameEnd += 1
      const macro = input.slice(i + 1, nameEnd)
      i = nameEnd

      if (KATEX_SKIP_ONLY_COLOR_MACROS.has(macro)) {
        const afterOpt = skipOptionalBracketArg(input, i, end)
        if (afterOpt === null) return null
        const afterColor = skipBalancedGroup(input, afterOpt, end, depth)
        if (afterColor === null) return null
        state.hasStylingMacro = true
        i = skipLeadingIndent(input, afterColor, end)
        continue
      }
      if (KATEX_ONE_COLOR_BODY_MACROS.has(macro) || KATEX_TWO_COLOR_BODY_MACROS.has(macro)) {
        let cursor = skipOptionalBracketArg(input, i, end)
        if (cursor === null) return null
        const colorArgs = KATEX_TWO_COLOR_BODY_MACROS.has(macro) ? 2 : 1
        for (let arg = 0; arg < colorArgs; arg += 1) {
          cursor = skipBalancedGroup(input, cursor, end, depth)
          if (cursor === null) return null
        }
        cursor = skipLeadingIndent(input, cursor, end)
        if (cursor >= end || input[cursor] !== "{") return null
        state.hasStylingMacro = true
        const afterBody = unwrapKatexSegment(input, cursor + 1, end, true, depth + 1, inTextMode, state)
        if (afterBody === null) return null
        i = afterBody
        continue
      }
      if (KATEX_TEXT_MACROS.has(macro) || KATEX_MATH_STYLE_MACROS.has(macro)) {
        const cursor = skipLeadingIndent(input, i, end)
        if (cursor >= end || input[cursor] !== "{") return null
        state.hasStylingMacro = true
        const nextTextMode = inTextMode || KATEX_TEXT_MACROS.has(macro)
        const afterBody = unwrapKatexSegment(input, cursor + 1, end, true, depth + 1, nextTextMode, state)
        if (afterBody === null) return null
        i = afterBody
        continue
      }
      if (KATEX_SIZE_MACROS.has(macro)) {
        state.hasStylingMacro = true
        i = skipLeadingIndent(input, i, end)
        continue
      }
      const symbol = KATEX_SYMBOL_MACROS[macro]
      if (symbol !== undefined) {
        state.out.push(symbol)
        i = skipLeadingIndent(input, i, end)
        continue
      }
      return null
    }
    if (ch === "~") {
      state.out.push(" ")
      i += 1
      continue
    }
    if (ALWAYS_DISALLOWED_CHARS.has(ch)) return null
    if (!inTextMode && MATH_MODE_DISALLOWED_CHARS.has(ch)) return null
    state.out.push(ch)
    i += 1
  }
  return stopAtCloseBrace ? null : i
}

function unwrapKatexStyledText(raw: string): string | null {
  if (!raw || raw.length > MAX_KATEX_UNWRAP_LENGTH) return null
  if (!raw.includes("\\")) return null
  const state: KatexUnwrapState = { out: [], hasStylingMacro: false }
  const end = unwrapKatexSegment(raw, 0, raw.length, false, 0, false, state)
  if (end === null || !state.hasStylingMacro) return null
  const text = state.out.join("").replace(/\s+/gu, " ").trim()
  return text || null
}

function isPreviewMarkerLink(node: TextNode): boolean {
  if (node.type !== "link" || node.children?.length !== 1) return false
  const child = node.children[0]
  return child?.type === "text"
    && (child.value === "alook-html-preview" || child.value === "alook-ui")
}

function readableNode(node: TextNode, forNotification = false): string {
  const children = () => (node.children ?? []).map((child) => readableNode(child, forNotification))
  switch (node.type) {
    case "spoiler": return "[Spoiler]"
    case "inlineQuote": return node.value ? `“${node.value}”` : ""
    case "html": return ""
    case "htmlPreview": return "Web preview"
    case "genuiPreview": return "Interactive card"
    case "link": return forNotification && isPreviewMarkerLink(node) ? "" : children().join("")
    case "image":
    case "imageReference": return node.alt ? `Photo: ${node.alt}` : "Photo"
    case "mention": return `${node.value ?? ""}${node.discriminator ? `#${node.discriminator}` : ""}`
    case "code": return node.lang?.toLowerCase() === "mermaid" ? "Diagram" : `Code: ${node.value ?? ""}`
    case "math":
    case "inlineMath": {
      const value = node.value ?? ""
      return unwrapKatexStyledText(value) ?? `Math: ${value}`
    }
    case "break": return " "
    case "thematicBreak": return " "
    case "definition":
    case "footnoteDefinition": return ""
    case "root":
    case "blockquote":
    case "list":
    case "listItem":
    case "table":
    case "tableRow": return children().join(" ")
    default: return node.children ? children().join("") : node.value ?? ""
  }
}

function attachmentText(attachment: MessagePreviewAttachment): string {
  if (attachment.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER) return "Sticker"
  const type = attachment.contentType?.toLowerCase() ?? ""
  const label = type.startsWith("image/") ? "Photo" : type.startsWith("video/") ? "Video" : type.startsWith("audio/") ? "Audio" : "Attachment"
  return attachment.name ? `${label}: ${attachment.name}` : label
}

const PREVIEW_PLAIN_TRIGGER_RE = /[*_`[\\&\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFEFF]|~~|\|\||\$\$|<[^><\s]+[:@]/
const PREVIEW_INLINE_BAIL_RE = /\$\$|<[^><\s]+[:@]|&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/
const PREVIEW_TASK_LIST_PREFIX_RE = /^\[[ xX]\][ \t]+(?=\S)/
const PREVIEW_NESTED_BLOCK_RE = /^(?:```|~~~|\$\$|>|#{1,6}(?:[ \t]|$)|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/
const PREVIEW_COLON_TABLE_SEP_RE = /^:?-+:?$/
const UNICODE_LETTER_OR_DIGIT_RE = /^[\p{L}\p{N}]$/u
const DELIM_INNER_DISALLOWED_RE = /[*~_\\[<@|]|\$\$|https?:\/\/|www\./i
const SIMPLE_CLOSE_PUNCT_RE = /^[.,;:!?)}\]]$/

function isThematicBreak(line: string, indent: number): boolean {
  if (indent >= line.length) return false
  const marker = line.charCodeAt(indent)
  if (marker !== 45 && marker !== 42 && marker !== 95) return false
  let count = 0
  for (let i = indent; i < line.length; i += 1) {
    const c = line.charCodeAt(i)
    if (c === marker) count += 1
    else if (!isHorizontalSpace(c)) return false
  }
  return count >= 3
}

function isColonTableSep(line: string, indent: number): boolean {
  if (!line.includes(":")) return false
  let end = line.length
  while (end > indent && isHorizontalSpace(line.charCodeAt(end - 1))) end -= 1
  return PREVIEW_COLON_TABLE_SEP_RE.test(line.slice(indent, end))
}

function matchAtxHeading(line: string, indent: number): string | null {
  let h = 0
  while (indent + h < line.length && h < 7 && line.charCodeAt(indent + h) === 35) h += 1
  if (h < 1 || h > 6) return null
  const after = indent + h
  if (after < line.length && !isHorizontalSpace(line.charCodeAt(after))) return null
  return line.slice(skipLeadingIndent(line, after))
}

function matchOrderedList(line: string, indent: number): { num: string; delim: string; body: string } | null {
  let d = indent
  while (d < line.length && d - indent < 9 && line.charCodeAt(d) >= 48 && line.charCodeAt(d) <= 57) d += 1
  if (d === indent || d >= line.length) return null
  const delimCode = line.charCodeAt(d)
  if (delimCode !== 46 && delimCode !== 41) return null
  const after = d + 1
  if (after < line.length && !isHorizontalSpace(line.charCodeAt(after))) return null
  return {
    num: line.slice(indent, d),
    delim: delimCode === 46 ? "." : ")",
    body: line.slice(skipLeadingIndent(line, after)),
  }
}

function hasLineBlockTrigger(content: string): boolean {
  let i = 0
  const n = content.length
  while (i < n) {
    const p = skipLeadingIndent(content, i, n)
    if (p < n) {
      const c = content.charCodeAt(p)
      if (c === 35 || c === 62 || c === 45 || c === 43 || c === 124 || c === 58) return true
      if (c >= 48 && c <= 57) {
        let d = p
        while (d < n && d - p < 9 && content.charCodeAt(d) >= 48 && content.charCodeAt(d) <= 57) d += 1
        if (d < n && (content.charCodeAt(d) === 46 || content.charCodeAt(d) === 41)) {
          const after = d + 1
          if (after === n || isHorizontalSpace(content.charCodeAt(after)) || content.charCodeAt(after) === 10 || content.charCodeAt(after) === 13) {
            return true
          }
        }
      }
    }
    while (i < n && content.charCodeAt(i) !== 10 && content.charCodeAt(i) !== 13) i += 1
    if (i < n && content.charCodeAt(i) === 13) i += 1
    if (i < n && content.charCodeAt(i) === 10) i += 1
  }
  return false
}

function stripTrailingAtxHashes(text: string): string {
  let end = text.length
  while (end > 0 && isHorizontalSpace(text.charCodeAt(end - 1))) end -= 1
  let h = end
  while (h > 0 && text.charCodeAt(h - 1) === 35) h -= 1
  return h < end && (h === 0 || isHorizontalSpace(text.charCodeAt(h - 1))) ? text.slice(0, h).trim() : text.slice(0, end).trim()
}

function isLetterOrDigitAt(text: string, index: number, backward: boolean): boolean {
  const code = text.charCodeAt(index)
  if (code < 128) return isAsciiAlphaNum(code)
  let ch = text[index]!
  if (backward && code >= 0xdc00 && code <= 0xdfff && index > 0 && text.charCodeAt(index - 1) >= 0xd800 && text.charCodeAt(index - 1) <= 0xdbff) {
    ch = text.slice(index - 1, index + 1)
  } else if (!backward && code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
    ch = text.slice(index, index + 2)
  }
  return UNICODE_LETTER_OR_DIGIT_RE.test(ch)
}

function isWhitespaceAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return true
  const code = text.charCodeAt(index)
  return code <= 32 || /\s/.test(text[index]!)
}

function isSimpleCloseAfter(text: string, index: number): boolean {
  return isWhitespaceAt(text, index) || SIMPLE_CLOSE_PUNCT_RE.test(text[index]!)
}

function findSimpleDelimitedClose(text: string, openPos: number, delim: string, isUnderscore = false): number {
  const len = delim.length
  const ch = text.charCodeAt(openPos)
  const contentStart = openPos + len
  if (contentStart >= text.length || isWhitespaceAt(text, contentStart) || text.charCodeAt(contentStart) === ch) return -1
  if (isUnderscore) {
    if (!isWhitespaceAt(text, openPos - 1)) return -1
  } else if (!isLetterOrDigitAt(text, contentStart, false) && !isWhitespaceAt(text, openPos - 1)) {
    return -1
  }

  let i = contentStart
  const n = text.length
  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 96) {
      let run = 0
      while (i + run < n && text.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(text, i + run, run)
      if (closeEnd === -1) return -1
      i = closeEnd
      continue
    }
    if (c === ch && (len === 1 || (i + 1 < n && text.charCodeAt(i + 1) === ch))) {
      if (i === contentStart || isWhitespaceAt(text, i - 1)) return -1
      if (i + len < n && text.charCodeAt(i + len) === ch) return -1
      const prevIsWord = isLetterOrDigitAt(text, i - 1, true)
      if (isUnderscore) {
        const afterOk = prevIsWord ? isSimpleCloseAfter(text, i + len) : isWhitespaceAt(text, i + len)
        if (!afterOk) return -1
      } else if (!prevIsWord && !isWhitespaceAt(text, i + len)) {
        return -1
      }
      return i
    }
    if (c === 33 && i + 1 < n && text.charCodeAt(i + 1) === 91) return -1
    if (DELIM_INNER_DISALLOWED_RE.test(text[i]!)) return -1
    if ((c === 36 && i + 1 < n && text.charCodeAt(i + 1) === 36)
      || ((c === 104 || c === 72 || c === 119 || c === 87) && AUTOLINK_START_RE.test(text.slice(i, i + 8)))) {
      return -1
    }
    i += 1
  }
  return -1
}

function findSimpleSpoilerClose(text: string, openPos: number): number {
  const n = text.length
  if (openPos + 2 >= n || text.charCodeAt(openPos + 2) === 124 || isWhitespaceAt(text, openPos + 2)) return -1
  if (!isLetterOrDigitAt(text, openPos + 2, false) && !isWhitespaceAt(text, openPos - 1)) return -1
  for (let i = openPos + 2; i + 1 < n; i += 1) {
    const c = text.charCodeAt(i)
    if (c === 92 || c === 96 || c === 91 || c === 60 || c === 36 || c === 64 || c === 42 || c === 95 || c === 126) {
      return -1
    }
    if ((c === 104 || c === 72 || c === 119 || c === 87) && AUTOLINK_START_RE.test(text.slice(i, i + 8))) return -1
    if (c === 124) {
      if (text.charCodeAt(i + 1) !== 124) return -1
      if (i === openPos + 2 || isWhitespaceAt(text, i - 1)) return -1
      if (i + 2 < n && text.charCodeAt(i + 2) === 124) return -1
      if (!isLetterOrDigitAt(text, i - 1, true) && !isWhitespaceAt(text, i + 2)) return -1
      return i
    }
  }
  return -1
}

function projectInlineFast(text: string): string | null {
  if (text.length === 0) return ""
  if (PREVIEW_INLINE_BAIL_RE.test(text)) return null
  if (!/[*_`[~\\|!]/.test(text)) return text

  const n = text.length
  let nextHash = -2
  let out = ""
  let plainStart = 0
  let i = 0
  const flush = (end: number) => { if (end > plainStart) out += text.slice(plainStart, end) }

  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 92) return null
    if (c === 96) {
      let run = 0
      while (i + run < n && text.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(text, i + run, run)
      if (closeEnd === -1) return null
      flush(i)
      let inner = text.slice(i + run, closeEnd - run)
      if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim().length > 0) inner = inner.slice(1, -1)
      out += inner
      i = closeEnd
      plainStart = i
      continue
    }
    if (c === 33 && i + 1 < n && text.charCodeAt(i + 1) === 91) {
      const img = matchSimpleImage(text, i)
      if (!img) return null
      flush(i)
      out += img.alt ? `Photo: ${img.alt}` : "Photo"
      i = img.end
      plainStart = i
      continue
    }
    if (c === 91) {
      if (text.startsWith("[[> ", i)) {
        const quote = matchInlineQuote(text, i)
        if (!quote) return null
        flush(i)
        out += quote.value ? `“${quote.value}”` : ""
        i = quote.end
        plainStart = i
        continue
      }
      const link = matchSimpleLink(text, i)
      if (link) {
        flush(i)
        out += link.label
        i = link.end
        plainStart = i
        continue
      }
      const litEnd = skipLiteralBracket(text, i)
      if (litEnd === -1) return null
      i = litEnd
      continue
    }
    if (c === 124 && i + 1 < n && text.charCodeAt(i + 1) === 124) {
      const closeIdx = findSimpleSpoilerClose(text, i)
      if (closeIdx === -1) return null
      flush(i)
      out += "[Spoiler]"
      i = closeIdx + 2
      plainStart = i
      continue
    }
    if ((c === 104 || c === 72 || c === 119 || c === 87) && AUTOLINK_START_RE.test(text.slice(i, i + 8))) {
      let end = i + 4
      while (end < n && text.charCodeAt(end) > 32) {
        const ch = text.charCodeAt(end)
        if (ch === 42 || ch === 95 || ch === 126 || ch === 96 || ch === 91 || ch === 93 || ch === 92 || ch === 124) return null
        end += 1
      }
      i = end
      continue
    }
    if (
      c === 95
      && isAsciiAlphaNum(i > 0 ? text.charCodeAt(i - 1) : -1)
      && isAsciiAlphaNum(i + 1 < n ? text.charCodeAt(i + 1) : -1)
    ) {
      i += 1
      continue
    }
    if (c === 42 || c === 95 || (c === 126 && i + 1 < n && text.charCodeAt(i + 1) === 126)) {
      let run = 0
      while (i + run < n && text.charCodeAt(i + run) === c) run += 1
      if (run > 2) return null
      const delim = c === 42 ? (run === 2 ? "**" : "*") : c === 95 ? (run === 2 ? "__" : "_") : "~~"
      const closeIdx = findSimpleDelimitedClose(text, i, delim, c === 95)
      if (closeIdx === -1) return null
      const rendered = projectInlineFast(text.slice(i + run, closeIdx))
      if (rendered === null) return null
      flush(i)
      out += rendered
      i = closeIdx + run
      plainStart = i
      continue
    }
    if (c === 64) {
      if (nextHash !== -1 && nextHash <= i) nextHash = text.indexOf("#", i + 1)
      if (nextHash !== -1) {
        for (let k = i + 1; k < nextHash; k += 1) {
          const ch = text.charCodeAt(k)
          if (ch === 64) break
          if (ch === 42 || ch === 95 || ch === 126 || ch === 96 || ch === 91 || ch === 93 || ch === 92 || ch === 124) return null
        }
      }
    }
    i += 1
  }
  flush(n)
  return out
}

function projectMarkdownPreviewFast(
  content: string,
  attachments?: readonly MessagePreviewAttachment[],
  forNotification = false,
): string | null {
  if (content.length === 0) return ""
  if (content.includes("\0")) return null
  if (
    forNotification
    && (content.includes("[alook-html-preview]") || content.includes(GENUI_PREVIEW_MARKER))
  ) {
    return null
  }
  if (
    (content.includes("[alook-html-preview]")
      && attachments?.some((a) => Boolean(a.id) && isHtmlPreviewFile(a.name, a.contentType) && (a.sizeBytes == null || a.sizeBytes <= MAX_HTML_PREVIEW_BYTES)))
    || (content.includes(GENUI_PREVIEW_MARKER)
      && attachments?.some((a) => Boolean(a.id) && isGenUiFile(a.name, a.contentType) && (a.sizeBytes == null || a.sizeBytes <= MAX_GENUI_BYTES)))
  ) {
    return null
  }
  if (!PREVIEW_PLAIN_TRIGGER_RE.test(content) && !hasLineBlockTrigger(content)) return content
  if (content.includes("|") && GFM_TABLE_DELIMITER_LINE_RE.test(content)) return null

  const lines = splitLfLinesFailClosed(content)
  if (!lines) return null

  const out: string[] = []
  let idx = 0
  let prevWasParagraph = false
  let prevWasBlockquote = false
  let prevWasList = false
  let activeOrdered: { indent: number; delim: string } | null = null
  const resetBlocks = () => { prevWasParagraph = false; prevWasList = false; activeOrdered = null }

  while (idx < lines.length) {
    const line = lines[idx]!
    if (line.trim().length === 0) {
      resetBlocks()
      prevWasBlockquote = false
      idx += 1
      continue
    }

    const indent = skipLeadingIndent(line, 0, line.length)
    const firstCode = indent < line.length ? line.charCodeAt(indent) : -1
    if (prevWasBlockquote && firstCode !== 62 && (indent > 0 || PREVIEW_NESTED_BLOCK_RE.test(line))) return null

    const fence = getCodeFenceOpener(line, indent)
    if (fence) {
      if (indent > 0) return null
      const info = line.slice(indent + fence.len)
      if (info.includes("\\") || info.includes("&")) return null
      const bodyLines: string[] = []
      idx = collectTopLevelFencedCodeBlock(lines, idx + 1, fence.charCode, fence.len, bodyLines)
      const lang = info.replace(/^[ \t]+/, "").split(/[ \t]+/, 1)[0]?.toLowerCase() ?? ""
      out.push(lang === "mermaid" ? "Diagram" : `Code: ${bodyLines.join("\n")}`)
      resetBlocks()
      continue
    }

    if (isColonTableSep(line, indent)) return null
    if (isThematicBreak(line, indent)) { resetBlocks(); idx += 1; continue }

    if (firstCode === 35) {
      const headingBody = matchAtxHeading(line, indent)
      if (headingBody !== null) {
        const rendered = projectInlineFast(stripTrailingAtxHashes(headingBody))
        if (rendered === null) return null
        if (rendered) out.push(rendered)
        resetBlocks()
        idx += 1
        continue
      }
    }

    if (firstCode === 62) {
      let inner = line.slice(indent + 1)
      if (inner.startsWith(" ")) inner = inner.slice(1)
      const innerIndent = skipLeadingIndent(inner, 0, inner.length)
      if (
        PREVIEW_NESTED_BLOCK_RE.test(inner.slice(innerIndent))
        || isThematicBreak(inner, innerIndent)
        || isColonTableSep(inner, innerIndent)
      ) {
        return null
      }
      const rendered = projectInlineFast(inner)
      if (rendered === null) return null
      if (rendered) out.push(rendered)
      resetBlocks()
      prevWasBlockquote = true
      idx += 1
      continue
    }

    const isUnordered =
      (firstCode === 45 || firstCode === 42 || firstCode === 43)
      && (indent + 1 === line.length || isHorizontalSpace(line.charCodeAt(indent + 1)))
    const ordered = isUnordered ? null : matchOrderedList(line, indent)
    if (isUnordered || ordered) {
      if (indent >= 4 || line.slice(0, indent).includes("\t")) return null
      if (ordered) {
        if (prevWasParagraph && (ordered.num !== "1" || ordered.body.trim().length === 0)) {
          const rendered = projectInlineFast(line)
          if (rendered === null) return null
          if (rendered) out.push(rendered)
          prevWasParagraph = true
          idx += 1
          continue
        }
        if (prevWasList) {
          const matchesActive = activeOrdered !== null
            && indent === activeOrdered.indent
            && ordered.delim === activeOrdered.delim
          if (ordered.num === "1") {
            if (activeOrdered !== null && !matchesActive) return null
          } else if (!matchesActive) {
            return null
          }
        }
      }
      const rawInner = isUnordered ? line.slice(skipLeadingIndent(line, indent + 1)) : ordered!.body
      if (
        rawInner.trim().length === 0
        || rawInner.startsWith("[\t")
        || /^\[[ xX]\][ \t]*$/.test(rawInner)
        || PREVIEW_NESTED_BLOCK_RE.test(rawInner)
        || isThematicBreak(rawInner, 0)
      ) {
        return null
      }
      const rendered = projectInlineFast(rawInner.replace(PREVIEW_TASK_LIST_PREFIX_RE, ""))
      if (rendered === null) return null
      if (rendered) out.push(rendered)
      if (ordered) {
        activeOrdered = { indent, delim: ordered.delim }
      } else if (activeOrdered !== null && indent <= activeOrdered.indent) {
        activeOrdered = null
      }
      prevWasParagraph = false
      prevWasList = true
      idx += 1
      continue
    }

    if (prevWasList && (indent > 0 || PREVIEW_NESTED_BLOCK_RE.test(line))) return null
    const rendered = projectInlineFast(line)
    if (rendered === null) return null
    if (rendered) out.push(rendered)
    prevWasParagraph = !prevWasList && !prevWasBlockquote
    idx += 1
  }

  return out.join(" ")
}

export function messagePreviewText(
  message: MessagePreviewInput,
  options?: MessagePreviewOptions,
): string {
  const forNotification = options?.forNotification === true
  if (message.approval) return "Friend request"
  if (message.botCreation) return "Bot creation request"
  if (message.serverSetup) return message.serverSetup.name ? `Server setup request: ${message.serverSetup.name}` : "Server setup request"
  if (message.botTrigger) return message.botTrigger.targetName ? `Trigger request: ${message.botTrigger.targetName}` : "Trigger request"
  const decisionCard = message.decisionCard ?? extractDecisionCardFromEmbeds(message.embeds).card
  if (decisionCard) {
    return formatDecisionCardSummary(decisionCard).replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
  }
  const botError = message.botError ?? extractBotErrorFromEmbeds(message.embeds).card
  if (botError) {
    return formatBotErrorFallbackContent(botError).replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
  }
  const botMemoryUpdate = message.botMemoryUpdate ?? extractBotMemoryUpdateFromEmbeds(message.embeds).card
  if (botMemoryUpdate) {
    return formatBotMemoryUpdateFallbackContent(botMemoryUpdate).replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
  }
  const forwarded = message.forwarded ?? extractForwardedMessageFromEmbeds(message.embeds).card
  const rawContent = message.content ?? ""
  const content = forNotification ? stripHtmlMarkupForNotification(rawContent) : rawContent
  const fastText = projectMarkdownPreviewFast(content, message.attachments, forNotification)
  let text: string
  let selected: Map<string, MessagePreviewAttachment>
  if (fastText !== null) {
    text = fastText
    selected = new Map()
  } else {
    const tree = chatMarkdownProcessor.runSync(chatMarkdownProcessor.parse(content)) as Root
    selected = replaceHtmlPreviewMarkers(tree, { text: content, attachments: message.attachments })
    for (const [id, attachment] of replaceGenUiMarkers(tree, { text: content, attachments: message.attachments })) {
      selected.set(id, attachment)
    }
    text = readableNode(tree as TextNode, forNotification)
  }
  if (forNotification) {
    text = stripOrphanPreviewMarkers(text)
  }
  if (forwarded) {
    const cleanComment = text.replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
    const forwardSummary = formatForwardedMessagePreview(forwarded).replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
    return cleanComment ? `${cleanComment} · ${forwardSummary}` : forwardSummary
  }
  const attachments = (message.attachments ?? []).filter((attachment) => !attachment.id || !selected.has(attachment.id)).map(attachmentText)
  const embeds = !text.trim() ? (message.embeds ?? []).flatMap((embed) => {
    if (!embed || typeof embed !== "object" || !("title" in embed) || typeof embed.title !== "string") return []
    return [embed.title]
  }) : []
  const result = [text, ...attachments, ...embeds].join(" ").replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
  return result || (message.systemKind === "thread" ? "Thread created" : "")
}

export function messagePreview(message: MessagePreviewInput): string {
  return truncateMessagePreview(messagePreviewText(message))
}
