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
  extractForwardedMessageFromEmbeds,
  formatForwardedMessagePreview,
  type ForwardedMessageEmbed,
} from "../community/forward"
import { truncateMessagePreview } from "../constants/community"
import { chatMarkdownProcessor } from "./chat-markdown"
import { replaceHtmlPreviewMarkers, type HtmlPreviewAttachment } from "./html-preview"
import { REDACTED } from "./redaction"

export type MessagePreviewInput = Partial<Pick<CommunityMessageResource,
  "content" | "type" | "systemKind" | "embeds"
>> & {
  attachments?: readonly HtmlPreviewAttachment[]
  approval?: Pick<NonNullable<CommunityMessageResource["approval"]>, "friendshipId">
  botCreation?: Pick<NonNullable<CommunityMessageResource["botCreation"]>, "requestId">
  serverSetup?: Pick<NonNullable<CommunityMessageResource["serverSetup"]>, "requestId" | "name">
  botTrigger?: Pick<NonNullable<CommunityMessageResource["botTrigger"]>, "requestId" | "targetName" | "action">
  decisionCard?: DecisionCardEmbed
  botError?: BotErrorEmbed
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

function skipHorizontalSpaces(input: string, pos: number, end: number): number {
  while (pos < end && (input[pos] === " " || input[pos] === "\t")) pos += 1
  return pos
}

function skipOptionalBracketArg(input: string, pos: number, end: number): number | null {
  const start = skipHorizontalSpaces(input, pos, end)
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
  let i = skipHorizontalSpaces(input, pos, end)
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
        i = skipHorizontalSpaces(input, afterColor, end)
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
        cursor = skipHorizontalSpaces(input, cursor, end)
        if (cursor >= end || input[cursor] !== "{") return null
        state.hasStylingMacro = true
        const afterBody = unwrapKatexSegment(input, cursor + 1, end, true, depth + 1, inTextMode, state)
        if (afterBody === null) return null
        i = afterBody
        continue
      }
      if (KATEX_TEXT_MACROS.has(macro) || KATEX_MATH_STYLE_MACROS.has(macro)) {
        const cursor = skipHorizontalSpaces(input, i, end)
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
        i = skipHorizontalSpaces(input, i, end)
        continue
      }
      const symbol = KATEX_SYMBOL_MACROS[macro]
      if (symbol !== undefined) {
        state.out.push(symbol)
        i = skipHorizontalSpaces(input, i, end)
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

function readableNode(node: TextNode): string {
  const children = () => (node.children ?? []).map(readableNode)
  switch (node.type) {
    case "spoiler": return "[Spoiler]"
    case "inlineQuote": return node.value ? `“${node.value}”` : ""
    case "htmlPreview": return "HTML preview"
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

function attachmentText(attachment: HtmlPreviewAttachment): string {
  const type = attachment.contentType?.toLowerCase() ?? ""
  const label = type.startsWith("image/") ? "Photo" : type.startsWith("video/") ? "Video" : type.startsWith("audio/") ? "Audio" : "Attachment"
  return attachment.name ? `${label}: ${attachment.name}` : label
}

export function messagePreviewText(message: MessagePreviewInput): string {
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
  const forwarded = message.forwarded ?? extractForwardedMessageFromEmbeds(message.embeds).card
  const content = message.content ?? ""
  const tree = chatMarkdownProcessor.runSync(chatMarkdownProcessor.parse(content)) as Root
  const selected = replaceHtmlPreviewMarkers(tree, { text: content, attachments: message.attachments })
  const text = readableNode(tree as TextNode)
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
