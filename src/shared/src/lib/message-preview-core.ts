import type { Root } from "mdast"
import { ATTACHMENT_DISPLAY_MODE_STICKER, truncateMessagePreview } from "../constants/community"
import { chatMarkdownProcessor } from "./chat-markdown"
import {
  findMatchingBacktickClose,
  getCodeFenceOpener,
  matchInlineQuote,
  matchSimpleImage,
  matchSimpleLink,
  replaceInlineQuotesForPreview,
  skipLeadingIndent,
} from "./chat-markdown-scan"
import { replaceGenUiMarkers } from "./genui-preview"
import {
  replaceHtmlPreviewMarkers,
  type HtmlPreviewAttachment,
} from "./html-preview"
import { formatMathPreviewText } from "./katex-preview"
import { projectMarkdownPreviewFast } from "./message-preview-fast"
import {
  stripHtmlMarkup,
  stripMentionDiscriminators,
  stripOrphanPreviewMarkers,
  truncateNotificationText,
} from "./notification-preview"
import { REDACTED } from "./redaction"

export type MessagePreviewAttachment = HtmlPreviewAttachment & {
  displayMode?: string | null
}

export type MessagePreviewPage = {
  title?: string | null
}

export type MessagePreviewEmailSendApproval = {
  subject?: string | null
  summary?: {
    subject?: string | null
  }
}

export type MessagePreviewMode = "single-line" | "multiline" | "notification"

export type MessagePreviewOptions = {
  forNotification?: boolean
  multiline?: boolean
  mode?: MessagePreviewMode
  maxLines?: number
  maxLineLength?: number
}

export type MessagePreviewCoreInput = {
  content?: string | null
  type?: string | null
  systemKind?: string | null
  embeds?: readonly unknown[]
  attachments?: readonly MessagePreviewAttachment[]
  pages?: readonly MessagePreviewPage[]
  approval?: { friendshipId?: string }
  botCreation?: { requestId?: string }
  serverSetup?: { requestId?: string; name?: string | null }
  botTrigger?: { requestId?: string; targetName?: string | null; action?: string }
  emailSendApproval?: MessagePreviewEmailSendApproval
}

type TextNode = {
  type: string
  value?: string
  alt?: string | null
  lang?: string | null
  discriminator?: string
  children?: TextNode[]
}

const INLINE_BLOCK_PREFIX_RE = /^(?:(?:#{1,6}|>)\s+|[-*+]\s+)/u
const FENCE_LINE_RE = /^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm
const SELECTION_PREVIEW_SYNTAX_RE = /\[\[> |\|\||<!--|\[alook-(?:html-preview|ui)\]|\$\$|@[^\s@#]+#\d{4,}/

function isPreviewMarkerLink(node: TextNode): boolean {
  if (node.type !== "link" || node.children?.length !== 1) return false
  const child = node.children[0]
  return child?.type === "text"
    && (child.value === "alook-html-preview" || child.value === "alook-ui")
}

function readableNode(node: TextNode, multiline = false): string {
  const children = () => (node.children ?? []).map((child) => readableNode(child, multiline))
  switch (node.type) {
    case "spoiler": return "[Spoiler]"
    case "inlineQuote": return node.value ? `“${node.value}”` : ""
    case "html": return ""
    case "htmlPreview": return "Web preview"
    case "genuiPreview": return "Interactive card"
    case "link": return isPreviewMarkerLink(node) ? "" : children().join("")
    case "image":
    case "imageReference": return node.alt ? `Photo: ${node.alt}` : "Photo"
    case "mention": return node.value ?? ""
    case "code": return node.lang?.toLowerCase() === "mermaid" ? "Diagram" : `Code: ${node.value ?? ""}`
    case "math":
    case "inlineMath": return formatMathPreviewText(node.value ?? "")
    case "break":
    case "thematicBreak": return multiline ? "\n" : " "
    case "definition":
    case "footnoteDefinition": return ""
    case "root":
    case "blockquote":
    case "list":
    case "table": return children().join(multiline ? "\n" : " ")
    case "listItem":
    case "tableRow": return children().join(" ")
    default: return node.children ? children().join("") : node.value ?? ""
  }
}

export function formatPreviewAttachmentText(attachment: MessagePreviewAttachment): string {
  if (attachment.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER) return "Sticker"
  const type = attachment.contentType?.toLowerCase() ?? ""
  const label = type.startsWith("image/")
    ? "Photo"
    : type.startsWith("video/")
      ? "Video"
      : type.startsWith("audio/")
        ? "Audio"
        : "Attachment"
  return attachment.name ? `${label}: ${attachment.name}` : label
}

function normalizeMultilineInlineQuotes(content: string): string {
  if (!content.includes("[[> ") || (!content.includes("\n") && !content.includes("\r"))) return content
  const lastClosePos = content.lastIndexOf('"]]')
  if (lastClosePos === -1) return content
  const n = content.length
  let out = ""
  let plainStart = 0
  let i = 0
  let atLineStart = true
  while (i < n) {
    const c = content.charCodeAt(i)
    if (atLineStart) {
      const nextNl = content.indexOf("\n", i)
      const lineEnd = nextNl === -1 ? n : nextNl
      const indent = skipLeadingIndent(content, i, lineEnd)
      const fence = getCodeFenceOpener(content.slice(i, lineEnd), indent - i)
      if (fence && indent - i <= 3) {
        let pos = nextNl === -1 ? n : nextNl + 1
        while (pos < n) {
          const nl = content.indexOf("\n", pos)
          const end = nl === -1 ? n : nl
          const p = skipLeadingIndent(content, pos, end)
          let run = 0
          while (p + run < end && content.charCodeAt(p + run) === fence.charCode) run += 1
          if (run >= fence.len && skipLeadingIndent(content, p + run, end) === end) {
            pos = nl === -1 ? n : nl + 1
            break
          }
          pos = nl === -1 ? n : nl + 1
        }
        i = pos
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
    if (c === 92 && i + 1 < n) {
      i += 2
      continue
    }
    if (c === 96) {
      let run = 0
      while (i + run < n && content.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(content, i + run, run)
      i = closeEnd !== -1 ? closeEnd : i + run
      continue
    }
    if (c === 91 && content.startsWith("[[> ", i)) {
      const quote = matchInlineQuote(content, i, true, lastClosePos)
      if (quote && (content.slice(i, quote.end).includes("\n") || content.slice(i, quote.end).includes("\r"))) {
        if (i > plainStart) out += content.slice(plainStart, i)
        out += `“${quote.value}”`
        i = quote.end
        plainStart = i
        continue
      }
    }
    i += 1
  }
  if (plainStart === 0) return content
  if (plainStart < n) out += content.slice(plainStart)
  return out
}

export function resolvePreviewMode(options?: MessagePreviewOptions): MessagePreviewMode {
  if (options?.mode) return options.mode
  if (options?.forNotification) return "notification"
  if (options?.multiline) return "multiline"
  return "single-line"
}

export function renderMarkdownPreviewContent(
  rawContent: string,
  attachments: readonly MessagePreviewAttachment[] | undefined,
  mode: MessagePreviewMode,
): { text: string; selected: Map<string, MessagePreviewAttachment> } {
  const multiline = mode === "multiline"
  const strippedHtml = stripHtmlMarkup(rawContent, { stripTags: mode === "notification" })
  const content = normalizeMultilineInlineQuotes(strippedHtml)
  const fastText = projectMarkdownPreviewFast(content, multiline)
  let text: string
  let selected: Map<string, MessagePreviewAttachment>
  if (fastText !== null) {
    text = fastText
    selected = new Map()
  } else {
    const tree = chatMarkdownProcessor.runSync(chatMarkdownProcessor.parse(content)) as Root
    selected = replaceHtmlPreviewMarkers(tree, { text: content, attachments })
    for (const [id, attachment] of replaceGenUiMarkers(tree, { text: content, attachments })) {
      selected.set(id, attachment)
    }
    text = readableNode(tree as TextNode, multiline)
  }
  return { text: stripOrphanPreviewMarkers(text), selected }
}

export function finalizePreviewText(text: string, options?: MessagePreviewOptions): string {
  const mode = resolvePreviewMode(options)
  if (mode === "multiline") {
    const rawLines = text.replace(/\r\n?/g, "\n").split("\n")
    const cleaned: string[] = []
    for (const rawLine of rawLines) {
      const normalized = rawLine.replace(REDACTED, "[redacted]").replace(/[ \t]+/gu, " ").trim()
      if (!normalized) continue
      cleaned.push(
        options?.maxLineLength && options.maxLineLength > 0
          ? truncateNotificationText(normalized, options.maxLineLength, options.maxLineLength)
          : normalized,
      )
      if (options?.maxLines && options.maxLines > 0 && cleaned.length >= options.maxLines) break
    }
    return cleaned.join("\n")
  }
  const compact = text.replace(REDACTED, "[redacted]").replace(/\s+/gu, " ").trim()
  if (options?.maxLineLength && options.maxLineLength > 0) {
    return truncateNotificationText(compact, options.maxLineLength, options.maxLineLength)
  }
  return compact
}

export function formatCoreStructuredSummary(message: MessagePreviewCoreInput): string | null {
  if (message.approval) return "Friend request"
  if (message.botCreation) return "Bot creation request"
  if (message.serverSetup) {
    return message.serverSetup.name ? `Server setup request: ${message.serverSetup.name}` : "Server setup request"
  }
  if (message.botTrigger) {
    return message.botTrigger.targetName ? `Trigger request: ${message.botTrigger.targetName}` : "Trigger request"
  }
  if (message.emailSendApproval) {
    const subject = message.emailSendApproval.summary?.subject?.trim() || message.emailSendApproval.subject?.trim()
    return subject ? `Email approval: ${subject}` : "Email send request"
  }
  return null
}

/** Zero-`zod` canonical text/attachment/page preview formatter supporting single-line, multiline, and notification modes. */
export function messagePreviewCoreText(
  message: MessagePreviewCoreInput,
  options?: MessagePreviewOptions,
): string {
  const structured = formatCoreStructuredSummary(message)
  if (structured !== null) return finalizePreviewText(structured, options)
  const mode = resolvePreviewMode(options)
  const { text, selected } = renderMarkdownPreviewContent(message.content ?? "", message.attachments, mode)
  const attachments = (message.attachments ?? [])
    .filter((attachment) => !attachment.id || !selected.has(attachment.id))
    .map(formatPreviewAttachmentText)
  const pages = !text.trim() && attachments.length === 0
    ? (message.pages ?? []).map((page) => page.title?.trim() ?? "").filter(Boolean)
    : []
  const embeds = !text.trim() && attachments.length === 0 && pages.length === 0
    ? (message.embeds ?? []).flatMap((embed) => {
        if (!embed || typeof embed !== "object" || !("title" in embed) || typeof embed.title !== "string") return []
        return [embed.title]
      })
    : []
  const joined = [text, ...attachments, ...pages, ...embeds].filter(Boolean).join(mode === "multiline" ? "\n" : " ")
  const result = finalizePreviewText(joined, options)
  return result || (message.systemKind === "thread" ? "Thread created" : "")
}

export function messagePreviewCore(
  message: MessagePreviewCoreInput,
  options?: MessagePreviewOptions,
): string {
  return truncateMessagePreview(messagePreviewCoreText(message, options))
}

/**
 * Zero-`zod` O(n) inline markup sanitizer for `<InlineMarkdown>` surfaces.
 * Strips all 6 non-Markdown syntaxes, links, images, and code fences while preserving inline bold/italic/code.
 */
export function sanitizeInlinePreviewMarkup(raw: string | null | undefined): string {
  if (!raw) return ""
  const withoutComments = stripHtmlMarkup(raw, { stripTags: false })
  const withoutFences = withoutComments.replace(/\r\n?/g, "\n").replace(FENCE_LINE_RE, "")
  const withQuotes = replaceInlineQuotesForPreview(withoutFences)
  const text = stripOrphanPreviewMarkers(withQuotes)
  const n = text.length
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
      const closeEnd = findMatchingBacktickClose(text, i + run, run)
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

/** Sanitizes quoted-selection chip previews when raw Alook syntax tokens appear, keeping plain selections intact. */
export function formatSelectionQuotePreview(quotedText: string): string {
  if (SELECTION_PREVIEW_SYNTAX_RE.test(quotedText)) {
    return messagePreviewCoreText({ content: quotedText })
  }
  return quotedText.replace(/\s+/g, " ").trim()
}
