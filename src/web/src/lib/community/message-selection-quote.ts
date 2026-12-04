import { formatCanonicalRef, formatRef, parseNameAndTag } from "@alook/shared"
import { parseChannelRefDestination } from "@/lib/community/channel-ref"
import { MESSAGE_ID_ATTR, MESSAGE_ID_SELECTOR } from "@/lib/community/conversation-dom-contract"

export const MAX_SELECTION_QUOTE_CHARS = 1_000
const MAX_BLOCK_QUOTE_LINES = 12
export const SELECTION_QUOTE_FLOATING_GAP_PX = 8
export const SELECTION_QUOTE_MOBILE_FLOATING_GAP_PX = 16
const SELECTION_QUOTE_VIEWPORT_MARGIN_PX = 12
const SELECTION_QUOTE_BODY_SELECTOR = "[data-community-message-body]"
export const SELECTION_QUOTE_ATTR = "data-message-selection-quote"

export type QuoteChipKind = "text" | "code" | "table" | "mermaid" | "html"

export type BlockQuotePayload = {
  kind: QuoteChipKind
  preview: string
  quotedText: string
}

export type ComposerQuoteInput = BlockQuotePayload & {
  messageId: string | null
  sourceRef?: string | null
  sourceSeq?: number | null
  sourceChannelId?: string | null
}

export type QuoteChipJumpTarget = {
  messageId: string | null
  sourceRef: string | null
  sourceSeq: number | null
  sourceChannelId: string | null
}

export type QuoteSourceScope =
  | {
      kind: "channel"
      serverHandle?: string | null
      channelName?: string | null
      seq?: number | null
    }
  | {
      kind: "thread"
      serverHandle?: string | null
      parentChannelName?: string | null
      rootSeq?: number | null
      seq?: number | null
    }
  | {
      kind: "dm"
      seq?: number | null
    }

const BASE_EXCLUDED_ANCESTOR_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[data-message-controls]",
  `[${SELECTION_QUOTE_ATTR}]`,
  '[data-alook="composer"]',
  '[data-slot="message-blockquote-header"]',
  '[data-slot="message-blockquote-toggle"]',
  '[data-streamdown="code-block-actions"]',
  '[data-streamdown="mermaid-block-actions"]',
  '[data-streamdown="image-wrapper"] button',
].join(", ")

const TABLE_ACTIONS_SELECTOR =
  '[data-streamdown="table-wrapper"] > div:first-child:not(:has([data-streamdown="table"]))'

export type SelectionQuoteRect = {
  top: number
  left: number
  right: number
  bottom: number
  width: number
  height: number
}

export type QuotableMessageSnapshot = {
  id: string
  authorId?: string
  authorName: string
  text: string
  failed?: boolean
}

export type ResolvedMessageSelectionQuote = {
  messageId: string
  authorId?: string
  authorName: string
  messagePreviewText: string
  quotedText: string
  rect: SelectionQuoteRect
  boundaryRect?: SelectionQuoteRect | null
}

export type FloatingQuotePlacement = "above" | "below"

export type FloatingQuotePosition = {
  left: number
  top: number
  placement: FloatingQuotePlacement
}

function sliceCodeUnitsSafely(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value
  let end = maxUnits
  if (end > 0) {
    const code = value.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1
    }
  }
  return value.slice(0, end)
}

export function normalizeQuotedSelectionText(
  raw: string,
  maxChars = MAX_SELECTION_QUOTE_CHARS,
): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim()
  if (!normalized || maxChars <= 0) return ""
  if (normalized.length <= maxChars) return normalized
  if (maxChars === 1) return sliceCodeUnitsSafely(normalized, 1)
  const head = sliceCodeUnitsSafely(normalized, maxChars - 1).trimEnd()
  return `${head}…`
}

export function formatQuotedSelectionPreview(quotedText: string): string {
  return quotedText.replace(/\s+/g, " ").trim()
}

const DM_SOURCE_SEQ_REF_RE = /^#[1-9]\d*$/

function isValidPositiveSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

export function normalizeQuoteSourceRef(sourceRef?: string | null): string | null {
  if (typeof sourceRef !== "string") return null
  const trimmed = sourceRef.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return null
  if (DM_SOURCE_SEQ_REF_RE.test(trimmed)) return trimmed
  if (parseChannelRefDestination(trimmed)?.messageSeq !== undefined) return trimmed
  return null
}

export function formatQuoteSourceRef(scope: QuoteSourceScope): string | null {
  if (!isValidPositiveSeq(scope.seq)) return null
  if (scope.kind === "dm") {
    return `#${scope.seq}`
  }
  const serverHandle = scope.serverHandle?.trim()
  if (!serverHandle || !parseNameAndTag(serverHandle)) return null
  if (scope.kind === "thread") {
    const parentName = scope.parentChannelName?.trim()
    if (!parentName || !isValidPositiveSeq(scope.rootSeq)) return null
    return normalizeQuoteSourceRef(formatRef({
      server: serverHandle,
      channel: parentName,
      threadRootSeq: scope.rootSeq,
      seq: scope.seq,
    }))
  }
  const channelName = scope.channelName?.trim()
  if (!channelName) return null
  const base = formatCanonicalRef({
    type: "text",
    serverHandle,
    name: channelName,
  })
  return base ? normalizeQuoteSourceRef(`${base}#${scope.seq}`) : null
}

export function formatQuotedBlockquote(
  quotedText: string,
  maxChars = MAX_SELECTION_QUOTE_CHARS,
  sourceRef?: string | null,
): string {
  const normalized = normalizeQuotedSelectionText(quotedText, maxChars)
  if (!normalized) return ""
  const bodyLines = normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
  const normalizedRef = normalizeQuoteSourceRef(sourceRef)
  if (normalizedRef) {
    return [`> ${normalizedRef}`, ...bodyLines].join("\n")
  }
  return bodyLines.join("\n")
}

function resolveSafeBacktickFence(source: string): string {
  let longest = 2
  for (const match of source.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length
  }
  return "`".repeat(longest + 1)
}

function capBlockLinesAndChars(
  raw: string,
  maxLines: number,
  maxChars: number,
): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trimEnd()
  if (!normalized || maxLines <= 0 || maxChars <= 0) return ""
  const lines = normalized.split("\n")
  let truncated = false
  let body = normalized
  if (lines.length > maxLines) {
    body = lines.slice(0, maxLines).join("\n").trimEnd()
    truncated = true
  }
  if (body.length > maxChars) {
    body = sliceCodeUnitsSafely(body, Math.max(1, maxChars - 2)).trimEnd()
    truncated = true
  }
  if (!truncated) return body
  const withEllipsis = `${body}\n…`
  if (withEllipsis.length <= maxChars) return withEllipsis
  const tight = sliceCodeUnitsSafely(body, Math.max(1, maxChars - 1)).trimEnd()
  return `${tight}…`
}

function buildFencedBlockQuote(
  rawSource: string,
  language: string,
  maxLines = MAX_BLOCK_QUOTE_LINES,
  maxChars = MAX_SELECTION_QUOTE_CHARS,
): string {
  const cleanLang = language.replace(/[\r\n\s`]+/g, "")
  const fence = resolveSafeBacktickFence(rawSource)
  const wrapperOverhead = fence.length + cleanLang.length + 1 + 1 + fence.length
  const bodyBudget = Math.max(16, maxChars - wrapperOverhead)
  const capped = capBlockLinesAndChars(rawSource, maxLines, bodyBudget)
  if (!capped) return ""
  return `${fence}${cleanLang}\n${capped}\n${fence}`
}

export function buildTextSelectionQuote(
  messageId: string | null,
  rawText: string,
  maxChars = MAX_SELECTION_QUOTE_CHARS,
  source?: {
    sourceRef?: string | null
    sourceSeq?: number | null
    sourceChannelId?: string | null
  },
): ComposerQuoteInput | null {
  const normalized = normalizeQuotedSelectionText(rawText, maxChars)
  if (!normalized) return null
  const sourceRef = normalizeQuoteSourceRef(source?.sourceRef)
  const sourceSeq = isValidPositiveSeq(source?.sourceSeq) ? source.sourceSeq : null
  const sourceChannelId = typeof source?.sourceChannelId === "string" && source.sourceChannelId.length > 0
    ? source.sourceChannelId
    : null
  return {
    messageId,
    kind: "text",
    preview: formatQuotedSelectionPreview(normalized),
    quotedText: normalized,
    ...(sourceRef ? { sourceRef } : {}),
    ...(sourceSeq !== null ? { sourceSeq } : {}),
    ...(sourceChannelId ? { sourceChannelId } : {}),
  }
}

export function buildCodeBlockQuote(
  code: string,
  language = "",
): BlockQuotePayload | null {
  const quotedText = buildFencedBlockQuote(code, language)
  if (!quotedText) return null
  const cleanLang = language.trim()
  const firstNonEmpty = code
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  const preview = cleanLang && firstNonEmpty
    ? `${cleanLang} · ${firstNonEmpty}`
    : firstNonEmpty ?? (cleanLang || "Code block")
  return {
    kind: "code",
    preview,
    quotedText,
  }
}

export function buildMermaidBlockQuote(source: string): BlockQuotePayload | null {
  const quotedText = buildFencedBlockQuote(source, "mermaid")
  if (!quotedText) return null
  return {
    kind: "mermaid",
    preview: "Mermaid diagram",
    quotedText,
  }
}

function escapeTableCell(cell: string): string {
  return cell.replace(/\r\n?|\n/g, " ").replace(/\|/g, "\\|").trim()
}

export function buildTableBlockQuote(data: {
  headers: readonly string[]
  rows: readonly (readonly string[])[]
}): BlockQuotePayload | null {
  const headers = data.headers.map(escapeTableCell)
  const colCount = Math.max(
    headers.length,
    ...data.rows.map((row) => row.length),
    0,
  )
  if (colCount === 0) return null
  const normalizedHeaders = Array.from({ length: colCount }, (_, index) => headers[index] ?? "")
  const headerLine = `| ${normalizedHeaders.join(" | ")} |`
  const separatorLine = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`
  const ellipsisLine = `| ${Array.from({ length: colCount }, (_, index) => (index === 0 ? "…" : "")).join(" | ")} |`

  const maxDataRows = Math.max(0, MAX_BLOCK_QUOTE_LINES - 2)
  const lines = [headerLine, separatorLine]
  let truncated = false

  for (let index = 0; index < data.rows.length; index += 1) {
    if (index >= maxDataRows) {
      truncated = true
      break
    }
    const row = data.rows[index] ?? []
    const rowLine = `| ${Array.from({ length: colCount }, (_, col) => escapeTableCell(row[col] ?? "")).join(" | ")} |`
    const candidate = [...lines, rowLine].join("\n")
    const remainingMore = index < data.rows.length - 1
    const budget = remainingMore ? MAX_SELECTION_QUOTE_CHARS - ellipsisLine.length - 1 : MAX_SELECTION_QUOTE_CHARS
    if (candidate.length > budget) {
      truncated = true
      break
    }
    lines.push(rowLine)
  }

  if (truncated) {
    const withEllipsis = [...lines, ellipsisLine].join("\n")
    if (withEllipsis.length <= MAX_SELECTION_QUOTE_CHARS) {
      lines.push(ellipsisLine)
    }
  }

  const quotedText = normalizeQuotedSelectionText(lines.join("\n"), MAX_SELECTION_QUOTE_CHARS)
  if (!quotedText) return null
  const firstHeader = normalizedHeaders.find((cell) => cell.length > 0)
  return {
    kind: "table",
    preview: firstHeader ? `Table · ${firstHeader}` : "Table",
    quotedText,
  }
}

export function buildHtmlPreviewBlockQuote(filename: string): BlockQuotePayload {
  const cleanName = filename.replace(/[\r\n]+/g, " ").trim() || "HTML preview"
  return {
    kind: "html",
    preview: cleanName,
    quotedText: `[HTML preview: ${cleanName}]`,
  }
}

function elementFromNode(node: Node | null): Element | null {
  if (!node) return null
  if (node.nodeType === 1) return node as Element
  return node.parentElement
}

function isInsideExcludedSelectionRegion(element: Element): boolean {
  if (element.closest(BASE_EXCLUDED_ANCESTOR_SELECTOR)) return true
  try {
    if (element.closest(TABLE_ACTIONS_SELECTOR)) return true
  } catch {
    // Older engines without :has() still exclude action buttons via streamdown wrappers.
  }
  return false
}

function isRectNonEmpty(rect: SelectionQuoteRect | DOMRect | null | undefined): rect is SelectionQuoteRect {
  return Boolean(rect && (rect.width > 0 || rect.height > 0))
}

function extractRangeRect(range: Range): SelectionQuoteRect | null {
  const bounding = typeof range.getBoundingClientRect === "function"
    ? range.getBoundingClientRect()
    : null
  if (isRectNonEmpty(bounding)) {
    return {
      top: bounding.top,
      left: bounding.left,
      right: bounding.right,
      bottom: bounding.bottom,
      width: bounding.width,
      height: bounding.height,
    }
  }
  if (typeof range.getClientRects !== "function") return null
  const rects = Array.from(range.getClientRects()).filter(isRectNonEmpty)
  if (rects.length === 0) return null
  let top = Infinity
  let left = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const rect of rects) {
    if (rect.top < top) top = rect.top
    if (rect.left < left) left = rect.left
    if (rect.right > right) right = rect.right
    if (rect.bottom > bottom) bottom = rect.bottom
  }
  return {
    top,
    left,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
}

export function resolveMessageSelectionQuote({
  selection,
  container,
  resolveMessage,
}: {
  selection: Selection | null
  container: HTMLElement | null
  resolveMessage: (messageId: string) => QuotableMessageSnapshot | null
}): ResolvedMessageSelectionQuote | null {
  if (!selection || !container || selection.isCollapsed || selection.rangeCount === 0) {
    return null
  }

  const quotedText = normalizeQuotedSelectionText(selection.toString())
  if (!quotedText) return null

  let sharedBody: HTMLElement | null = null
  let firstRange: Range | null = null

  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index)
    if (!firstRange) firstRange = range

    const endpoints = [
      elementFromNode(range.startContainer),
      elementFromNode(range.endContainer),
      elementFromNode(range.commonAncestorContainer),
    ]
    for (const element of endpoints) {
      if (!element || !container.contains(element)) return null
      if (isInsideExcludedSelectionRegion(element)) return null
      const body = element.closest<HTMLElement>(SELECTION_QUOTE_BODY_SELECTOR)
      if (!body || !container.contains(body)) return null
      if (sharedBody === null) {
        sharedBody = body
      } else if (sharedBody !== body) {
        return null
      }
    }
  }

  if (!sharedBody || !firstRange) return null
  if (sharedBody.closest('[data-msg-read-only="true"], [data-msg-failed="true"]')) {
    return null
  }

  const msgEl = sharedBody.closest<HTMLElement>(MESSAGE_ID_SELECTOR)
  if (!msgEl || !container.contains(msgEl)) return null
  const messageId = msgEl.getAttribute(MESSAGE_ID_ATTR)
  if (!messageId) return null

  const message = resolveMessage(messageId)
  if (!message || message.failed) return null

  const rect = extractRangeRect(firstRange) ?? {
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
  }
  const rawBoundary = typeof container.getBoundingClientRect === "function"
    ? container.getBoundingClientRect()
    : null
  const boundaryRect = isRectNonEmpty(rawBoundary)
    ? {
        top: rawBoundary.top,
        left: rawBoundary.left,
        right: rawBoundary.right,
        bottom: rawBoundary.bottom,
        width: rawBoundary.width,
        height: rawBoundary.height,
      }
    : null

  return {
    messageId: message.id,
    ...(message.authorId ? { authorId: message.authorId } : {}),
    authorName: message.authorName,
    messagePreviewText: message.text,
    quotedText,
    rect,
    boundaryRect,
  }
}

export function computeFloatingQuotePosition({
  selectionRect,
  pillWidth,
  pillHeight,
  viewportWidth,
  viewportHeight,
  boundaryRect,
  preferredPlacement = "above",
  gap = SELECTION_QUOTE_FLOATING_GAP_PX,
  margin = SELECTION_QUOTE_VIEWPORT_MARGIN_PX,
}: {
  selectionRect: SelectionQuoteRect
  pillWidth: number
  pillHeight: number
  viewportWidth: number
  viewportHeight: number
  boundaryRect?: SelectionQuoteRect | null
  preferredPlacement?: FloatingQuotePlacement
  gap?: number
  margin?: number
}): FloatingQuotePosition {
  const minLeft = Math.max(margin, boundaryRect ? boundaryRect.left + margin : margin)
  const maxRight = Math.min(
    viewportWidth - margin,
    boundaryRect ? boundaryRect.right - margin : viewportWidth - margin,
  )
  const maxLeft = Math.max(minLeft, maxRight - pillWidth)
  const centeredLeft = selectionRect.left + selectionRect.width / 2 - pillWidth / 2
  const left = Math.min(maxLeft, Math.max(minLeft, centeredLeft))

  const minTop = Math.max(margin, boundaryRect ? boundaryRect.top + margin : margin)
  const maxBottom = Math.min(
    viewportHeight - margin,
    boundaryRect ? boundaryRect.bottom - margin : viewportHeight - margin,
  )
  const maxTop = Math.max(minTop, maxBottom - pillHeight)

  const aboveTop = selectionRect.top - pillHeight - gap
  const belowTop = selectionRect.bottom + gap

  if (preferredPlacement === "below") {
    if (belowTop + pillHeight <= maxBottom) {
      return {
        left,
        top: Math.max(minTop, belowTop),
        placement: "below",
      }
    }
    return {
      left,
      top: Math.min(maxTop, Math.max(minTop, aboveTop)),
      placement: "above",
    }
  }

  if (aboveTop >= minTop) {
    return {
      left,
      top: Math.min(maxTop, aboveTop),
      placement: "above",
    }
  }

  return {
    left,
    top: Math.min(maxTop, Math.max(minTop, belowTop)),
    placement: "below",
  }
}
