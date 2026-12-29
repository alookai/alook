import { formatHandle } from "@alook/shared"
import {
  buildCodeBlockQuote,
  buildTextSelectionQuote,
  formatQuoteSourceRef,
  MAX_SELECTION_QUOTE_CHARS,
  normalizeQuotedSelectionText,
  normalizeQuoteSourceRef,
  SELECTION_QUOTE_ATTR,
  serializeSelectionRange,
  translateAndClipIframeSelectionRect,
  type BlockQuotePayload,
  type ComposerQuoteInput,
  type ParsedHtmlPreviewSelection,
  type ResolvedMessageSelectionQuote,
  type SelectionQuoteRect,
} from "@/lib/community/messages/message-selection-quote"

const SELECTION_QUOTE_IGNORE_ATTR = "data-selection-quote-ignore"
const SIDEPANE_QUOTE_BODY_ATTR = "data-sidepane-quote-body"
const SIDEPANE_CODE_LANGUAGE_ATTR = "data-code-language"
const SIDEPANE_CODE_LINE_ATTR = "data-code-preview-line"

const SIDEPANE_QUOTE_BODY_SELECTOR = `[${SIDEPANE_QUOTE_BODY_ATTR}]`
const SELECTION_QUOTE_IGNORE_SELECTOR = `[${SELECTION_QUOTE_IGNORE_ATTR}]`
const SIDEPANE_CODE_LINE_SELECTOR = `[${SIDEPANE_CODE_LINE_ATTR}]`

const SKIP_CODE_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"])

const SIDEPANE_EXCLUDED_SELECTOR = [
  "input",
  "textarea",
  "select",
  "button",
  SELECTION_QUOTE_IGNORE_SELECTOR,
  `[${SELECTION_QUOTE_ATTR}]`,
  '[data-message-controls]',
  '[data-alook="composer"]',
  '[data-slot="message-block-action-bar"]',
  '[data-slot="message-block-action-bar-header"]',
  '[data-streamdown="code-block-actions"]',
  '[data-streamdown="mermaid-block-actions"]',
  '[data-slot="html-sidepanel-toolbar"]',
  '[data-slot="html-annotate-popover"]',
  '[data-slot="sheet-header"]',
  '[data-slot="sheet-footer"]',
].join(", ")

export type DesktopPaneQuoteSource = {
  messageId?: string | null
  messageSeq?: number | null
  channelId?: string | null
  serverId?: string | null
  sourceRef?: string | null
  authorId?: string | null
  authorName?: string | null
}

export function buildBlockPaneQuoteSource(
  actions: {
    messageId?: string
    messageSeq?: number
    channelId?: string
    authorId?: string
    authorName?: string
  },
  hostElement: HTMLElement | null | undefined,
  fallbackMessageId?: string,
): DesktopPaneQuoteSource | undefined {
  const messageId = actions.messageId ?? fallbackMessageId ?? null
  if (!messageId) return undefined
  const domChannelId = hostElement?.closest<HTMLElement>("[data-channel-id]")?.getAttribute("data-channel-id") ?? null
  return {
    messageId,
    messageSeq: actions.messageSeq ?? null,
    channelId: actions.channelId ?? domChannelId,
    authorId: actions.authorId ?? null,
    authorName: actions.authorName ?? null,
  }
}

export type SidepaneQuoteBodyKind = "markdown" | "code" | "table" | "html"

export type SidepaneQuoteRegistryLike = {
  collections: {
    servers: {
      get: (id: string) => { name?: string | null; discriminator?: string | null } | undefined
    }
    channels: {
      get: (id: string) => {
        id?: string
        serverId?: string | null
        name?: string | null
        type?: string | null
        parentChannelId?: string | null
        parentMessageId?: string | null
        openerSeq?: number | null
      } | undefined
    }
    messages: {
      get: (id: string) => {
        id?: string
        channelId?: string | null
        seq?: number | null
        authorId?: string | null
        failed?: boolean
      } | undefined
    }
  }
}

export type ResolvedSidepaneQuoteTarget = {
  messageId: string
  channelId: string
  seq: number | null
  sourceRef: string | null
  authorId?: string
  authorName: string
}

export type ResolvedSidepaneSelectionQuote = ResolvedMessageSelectionQuote & {
  bodyKind: SidepaneQuoteBodyKind
  codeLanguage?: string
  composerQuote: ComposerQuoteInput
}

const quoteOverlayDismissers = new Set<(source: symbol) => void>()

export function subscribeSelectionQuoteExclusivity(
  source: symbol,
  onOtherClaim: () => void,
): () => void {
  const listener = (claimer: symbol) => {
    if (claimer !== source) onOtherClaim()
  }
  quoteOverlayDismissers.add(listener)
  return () => {
    quoteOverlayDismissers.delete(listener)
  }
}

export function claimActiveSelectionQuoteOverlay(source: symbol): void {
  for (const listener of [...quoteOverlayDismissers]) {
    listener(source)
  }
}

function isPositiveSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

export function resolvePaneQuoteSourceRef(
  registry: SidepaneQuoteRegistryLike | null | undefined,
  options: {
    channelId: string | null | undefined
    seq: number | null | undefined
    sameChannel: boolean
  },
): string | null {
  const { channelId, seq, sameChannel } = options
  if (!registry || !channelId || !isPositiveSeq(seq)) return null
  const channel = registry.collections.channels.get(channelId)
  if (!channel) return null
  if (!channel.serverId) {
    return sameChannel ? formatQuoteSourceRef({ kind: "dm", seq }) : null
  }
  const server = registry.collections.servers.get(channel.serverId)
  const serverHandle = server?.name && server?.discriminator
    ? formatHandle(server.name, server.discriminator)
    : null
  if (!serverHandle) return null
  if (channel.type === "thread" || channel.parentChannelId) {
    const parent = channel.parentChannelId
      ? registry.collections.channels.get(channel.parentChannelId)
      : undefined
    const rootSeq = (isPositiveSeq(channel.openerSeq) ? channel.openerSeq : undefined)
      ?? (channel.parentMessageId
        ? registry.collections.messages.get(channel.parentMessageId)?.seq
        : undefined)
    return formatQuoteSourceRef({
      kind: "thread",
      serverHandle,
      parentChannelName: parent?.name ?? null,
      rootSeq: rootSeq ?? null,
      seq,
    })
  }
  return formatQuoteSourceRef({
    kind: "channel",
    serverHandle,
    channelName: channel.name ?? null,
    seq,
  })
}

export function resolveSidepaneQuoteTarget({
  registry,
  quoteSource,
  activeChannelId,
}: {
  registry: SidepaneQuoteRegistryLike | null | undefined
  quoteSource: DesktopPaneQuoteSource | null | undefined
  activeChannelId: string | null | undefined
}): ResolvedSidepaneQuoteTarget | null {
  const messageId = quoteSource?.messageId?.trim() || null
  if (!messageId || !activeChannelId) return null

  const messageRow = registry?.collections.messages.get(messageId)
  if (messageRow?.failed) return null

  const channelId = quoteSource?.channelId?.trim() || messageRow?.channelId?.trim() || null
  if (!channelId || channelId !== activeChannelId) return null

  const rawSeq = quoteSource?.messageSeq ?? messageRow?.seq ?? null
  const seq = isPositiveSeq(rawSeq) ? rawSeq : null
  const explicitRef = normalizeQuoteSourceRef(quoteSource?.sourceRef)

  if (registry) {
    const channel = registry.collections.channels.get(channelId)
    if (!channel) return null
  } else if (!explicitRef) {
    return null
  }

  const sourceRef = explicitRef ?? resolvePaneQuoteSourceRef(registry, {
    channelId,
    seq,
    sameChannel: true,
  })
  const authorId = quoteSource?.authorId?.trim() || messageRow?.authorId?.trim() || undefined
  const authorName = quoteSource?.authorName?.trim() ?? ""

  return {
    messageId,
    channelId,
    seq,
    sourceRef,
    ...(authorId ? { authorId } : {}),
    authorName,
  }
}

function attachQuoteSource(
  target: ResolvedSidepaneQuoteTarget,
  payload: BlockQuotePayload,
): ComposerQuoteInput {
  return {
    messageId: target.messageId,
    kind: payload.kind,
    preview: payload.preview,
    quotedText: payload.quotedText,
    ...(target.sourceRef ? { sourceRef: target.sourceRef } : {}),
    ...(target.seq !== null ? { sourceSeq: target.seq } : {}),
    sourceChannelId: target.channelId,
  }
}

function stripZeroWidthAndTrimBlankEdges(raw: string): string {
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(/\u200b/g, "")
  const lines = cleaned.split("\n")
  let start = 0
  let end = lines.length
  while (start < end && lines[start]!.trim().length === 0) start += 1
  while (end > start && lines[end - 1]!.trim().length === 0) end -= 1
  return lines.slice(start, end).join("\n")
}

export function buildSidepaneSelectionQuote(
  target: ResolvedSidepaneQuoteTarget,
  rawText: string,
  options?: {
    bodyKind?: SidepaneQuoteBodyKind
    codeLanguage?: string | null
  },
): ComposerQuoteInput | null {
  const bodyKind = options?.bodyKind ?? "markdown"
  if (bodyKind === "code") {
    const cleaned = stripZeroWidthAndTrimBlankEdges(rawText)
    if (!cleaned) return null
    if (cleaned.includes("\n")) {
      const payload = buildCodeBlockQuote(cleaned, options?.codeLanguage?.trim() ?? "")
      return payload ? attachQuoteSource(target, payload) : null
    }
    return buildTextSelectionQuote(target.messageId, cleaned, MAX_SELECTION_QUOTE_CHARS, {
      sourceRef: target.sourceRef,
      sourceSeq: target.seq,
      sourceChannelId: target.channelId,
    })
  }
  return buildTextSelectionQuote(target.messageId, rawText, MAX_SELECTION_QUOTE_CHARS, {
    sourceRef: target.sourceRef,
    sourceSeq: target.seq,
    sourceChannelId: target.channelId,
  })
}

export function buildSidepaneBlockQuote(
  target: ResolvedSidepaneQuoteTarget,
  block: BlockQuotePayload,
): ComposerQuoteInput {
  return attachQuoteSource(target, block)
}

function collectCodeText(root: Node): string {
  let out = ""
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? ""
      if (value) out += value.replace(/\r\n?/g, "\n").replace(/\u200b/g, "")
      return
    }
    if (node.nodeType === 1) {
      const el = node as Element
      if (
        SKIP_CODE_TAGS.has(el.tagName)
        || el.getAttribute("aria-hidden") === "true"
        || el.hasAttribute(SELECTION_QUOTE_IGNORE_ATTR)
        || el.matches(SIDEPANE_EXCLUDED_SELECTOR)
      ) {
        return
      }
      if (el.tagName === "BR") {
        out += "\n"
        return
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      walk(child)
    }
  }
  walk(root)
  return out
}

function serializeSidepaneSelectionRange(
  range: Range,
  bodyKind: SidepaneQuoteBodyKind,
): string {
  if (range.collapsed) return ""
  if (bodyKind !== "code") {
    return serializeSelectionRange(range)
  }
  if (typeof range.cloneContents !== "function") {
    return range.toString().replace(/\u200b/g, "")
  }
  const fragment = range.cloneContents()
  const lineEls = Array.from(fragment.querySelectorAll(SIDEPANE_CODE_LINE_SELECTOR))
  if (lineEls.length > 0) {
    return lineEls.map((lineEl) => collectCodeText(lineEl)).join("\n")
  }
  return collectCodeText(fragment)
}

function elementFromNode(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === 1 ? (node as Element) : node.parentElement
}

function isRectNonEmpty(rect: SelectionQuoteRect | DOMRect | null | undefined): rect is SelectionQuoteRect {
  return Boolean(rect && (rect.width > 0 || rect.height > 0))
}

function toRect(rect: SelectionQuoteRect | DOMRect): SelectionQuoteRect {
  return {
    top: rect.top,
    left: rect.left,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }
}

function getElementRect(el: { getBoundingClientRect?: () => DOMRect } | null | undefined): SelectionQuoteRect | null {
  if (!el || typeof el.getBoundingClientRect !== "function") return null
  const raw = el.getBoundingClientRect()
  return isRectNonEmpty(raw) ? toRect(raw) : null
}

function extractRangeRect(range: Range): SelectionQuoteRect | null {
  const bounding = getElementRect(range)
  if (bounding) return bounding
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

function parseBodyKind(raw: string | null): SidepaneQuoteBodyKind | null {
  if (raw === "markdown" || raw === "code" || raw === "table" || raw === "html") return raw
  return null
}

export function resolveSidepaneSelectionQuote({
  selection,
  container,
  boundaryElement,
  target,
}: {
  selection: Selection | null
  container: HTMLElement | null
  boundaryElement?: HTMLElement | null
  target: ResolvedSidepaneQuoteTarget | null
}): ResolvedSidepaneSelectionQuote | null {
  if (!selection || !container || !target || selection.isCollapsed || selection.rangeCount === 0) {
    return null
  }

  let sharedBody: HTMLElement | null = null
  let firstRange: Range | null = null
  let bodyKind: SidepaneQuoteBodyKind | null = null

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
      if (element.closest(SIDEPANE_EXCLUDED_SELECTOR)) return null
      const body = element.closest<HTMLElement>(SIDEPANE_QUOTE_BODY_SELECTOR)
      if (!body || !container.contains(body)) return null
      const kind = parseBodyKind(body.getAttribute(SIDEPANE_QUOTE_BODY_ATTR))
      if (!kind) return null
      if (sharedBody === null) {
        sharedBody = body
        bodyKind = kind
      } else if (sharedBody !== body) {
        return null
      }
    }
  }

  if (!sharedBody || !firstRange || !bodyKind) return null
  const parts: string[] = []
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const serialized = serializeSidepaneSelectionRange(selection.getRangeAt(index), bodyKind)
    if (serialized) parts.push(serialized)
  }
  const rawText = parts.join("\n")
  const codeLanguage = sharedBody.getAttribute(SIDEPANE_CODE_LANGUAGE_ATTR) ?? ""
  const composerQuote = buildSidepaneSelectionQuote(target, rawText, {
    bodyKind,
    codeLanguage,
  })
  if (!composerQuote) return null

  const rect = extractRangeRect(firstRange) ?? {
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
  }
  const boundaryRect = getElementRect(boundaryElement ?? container)

  return {
    messageId: target.messageId,
    ...(target.authorId ? { authorId: target.authorId } : {}),
    authorName: target.authorName,
    messagePreviewText: composerQuote.preview,
    quotedText: composerQuote.quotedText,
    rect,
    boundaryRect,
    bodyKind,
    ...(codeLanguage ? { codeLanguage } : {}),
    composerQuote,
  }
}

export function resolveSidepaneIframeSelectionQuote({
  frameElement,
  container,
  boundaryElement,
  selection,
  target,
  viewportWidth,
  viewportHeight,
}: {
  frameElement: HTMLIFrameElement | null
  container: HTMLElement | null
  boundaryElement?: HTMLElement | null
  selection: Extract<ParsedHtmlPreviewSelection, { kind: "active" }>
  target: ResolvedSidepaneQuoteTarget | null
  viewportWidth?: number
  viewportHeight?: number
}): ResolvedSidepaneSelectionQuote | null {
  if (!frameElement || !container || !target || !container.contains(frameElement)) {
    return null
  }
  const body = frameElement.closest<HTMLElement>(SIDEPANE_QUOTE_BODY_SELECTOR)
  if (!body || !container.contains(body)) return null

  const quotedText = normalizeQuotedSelectionText(selection.text, MAX_SELECTION_QUOTE_CHARS)
  if (!quotedText) return null
  const composerQuote = buildSidepaneSelectionQuote(target, quotedText, { bodyKind: "html" })
  if (!composerQuote) return null

  const iframeRect = getElementRect(frameElement)
  if (!iframeRect) return null
  const boundaryRect = getElementRect(boundaryElement ?? container)
  const rect = translateAndClipIframeSelectionRect({
    iframeRect,
    selectionRect: selection.rect,
    clipRect: boundaryRect,
    viewportWidth,
    viewportHeight,
  })
  if (!rect) return null

  return {
    messageId: target.messageId,
    ...(target.authorId ? { authorId: target.authorId } : {}),
    authorName: target.authorName,
    messagePreviewText: composerQuote.preview,
    quotedText: composerQuote.quotedText,
    rect,
    boundaryRect,
    bodyKind: "html",
    composerQuote,
  }
}
