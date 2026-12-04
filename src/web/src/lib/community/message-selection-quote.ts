import { MESSAGE_ID_ATTR, MESSAGE_ID_SELECTOR } from "@/lib/community/conversation-dom-contract"

export const MAX_SELECTION_QUOTE_CHARS = 1_000
export const SELECTION_QUOTE_FLOATING_GAP_PX = 8
export const SELECTION_QUOTE_MOBILE_FLOATING_GAP_PX = 16
const SELECTION_QUOTE_VIEWPORT_MARGIN_PX = 12
const SELECTION_QUOTE_BODY_SELECTOR = "[data-community-message-body]"
export const SELECTION_QUOTE_ATTR = "data-message-selection-quote"

const BASE_EXCLUDED_ANCESTOR_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[data-message-controls]",
  `[${SELECTION_QUOTE_ATTR}]`,
  '[data-alook="composer"]',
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

export function formatQuotedBlockquote(
  quotedText: string,
  maxChars = MAX_SELECTION_QUOTE_CHARS,
): string {
  const normalized = normalizeQuotedSelectionText(quotedText, maxChars)
  if (!normalized) return ""
  return normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n")
}

export function composeQuotedMessageMarkdown(
  bodyMarkdown: string,
  quotedText?: string,
  maxChars = MAX_SELECTION_QUOTE_CHARS,
): string {
  const quote = quotedText ? formatQuotedBlockquote(quotedText, maxChars) : ""
  if (!quote) return bodyMarkdown
  if (!bodyMarkdown.trim()) return quote
  return `${quote}\n\n${bodyMarkdown}`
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
