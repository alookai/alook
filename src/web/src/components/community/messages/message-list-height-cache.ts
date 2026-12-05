import { MESSAGE_ROW_VERTICAL_PADDING_PX, type FlatItem } from "@/lib/community/message-list-items"

export const MAX_HEIGHT_CACHE_SCOPES = 32
export const MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE = 1200
export const HEIGHT_CACHE_WIDTH_BUCKET_PX = 16

const DEFAULT_VIEWPORT_WIDTH_PX = 640
const LINE_HEIGHT_PX = 22
const CODE_LINE_HEIGHT_PX = 20
const CODE_BLOCK_OVERHEAD_PX = 36
const HEADER_HEIGHT_PX = 22
const REPLY_PREVIEW_HEIGHT_PX = 24
const IMAGE_STACK_HEIGHT_PX = 260
const DEFAULT_SINGLE_IMAGE_HEIGHT_PX = 220
const MIN_SINGLE_IMAGE_HEIGHT_PX = 120
const MAX_SINGLE_IMAGE_HEIGHT_PX = 320
const MAX_SINGLE_IMAGE_WIDTH_PX = 360
const FILE_ATTACHMENT_HEIGHT_PX = 56
const EMBED_BASE_HEIGHT_PX = 120
const EMBED_IMAGE_HEIGHT_PX = 140
const PAGE_EMBED_HEIGHT_PX = 110
const DECISION_CARD_HEIGHT_PX = 160
const BOT_ERROR_HEIGHT_PX = 96
const STRUCTURED_CARD_HEIGHT_PX = 140
const REACTIONS_HEIGHT_PX = 32
const THREAD_PILL_HEIGHT_PX = 32

type ScopeHeightEntry = {
  widthBucket: number
  heights: Map<string, number>
}

export type ObservedScrollRect = {
  width: number
  height: number
  innerWidth: number
}

const MAX_OBSERVED_SCROLL_RECT_SCOPES = 32
const scopeCache = new Map<string, ScopeHeightEntry>()
const observedScrollRectByScope = new Map<string, ObservedScrollRect>()
let lastObservedScrollRect: ObservedScrollRect | null = null

function getCurrentWindowInnerWidth(): number {
  return typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 0
}

export function getInitialObservedScrollRect(scopeKey: string): ObservedScrollRect | null {
  const innerWidth = getCurrentWindowInnerWidth()
  const scoped = observedScrollRectByScope.get(scopeKey)
  if (scoped && scoped.innerWidth === innerWidth) {
    return scoped
  }
  if (lastObservedScrollRect && lastObservedScrollRect.innerWidth === innerWidth) {
    return lastObservedScrollRect
  }
  return null
}

export function recordObservedScrollRect(scopeKey: string, width: number, height: number): void {
  const roundedWidth = Math.round(width)
  const roundedHeight = Math.round(height)
  if (roundedWidth <= 0 || roundedHeight <= 0) return
  const entry: ObservedScrollRect = {
    width: roundedWidth,
    height: roundedHeight,
    innerWidth: getCurrentWindowInnerWidth(),
  }
  lastObservedScrollRect = entry
  observedScrollRectByScope.delete(scopeKey)
  observedScrollRectByScope.set(scopeKey, entry)
  while (observedScrollRectByScope.size > MAX_OBSERVED_SCROLL_RECT_SCOPES) {
    const oldest = observedScrollRectByScope.keys().next().value
    if (oldest === undefined) break
    observedScrollRectByScope.delete(oldest)
  }
}

export function normalizeViewportWidthBucket(viewportWidth?: number): number {
  const effective = viewportWidth && Number.isFinite(viewportWidth) && viewportWidth > 0
    ? viewportWidth
    : DEFAULT_VIEWPORT_WIDTH_PX
  return Math.floor(effective / HEIGHT_CACHE_WIDTH_BUCKET_PX) * HEIGHT_CACHE_WIDTH_BUCKET_PX
}

function touchScope(scopeKey: string, entry: ScopeHeightEntry): ScopeHeightEntry {
  scopeCache.delete(scopeKey)
  scopeCache.set(scopeKey, entry)
  while (scopeCache.size > MAX_HEIGHT_CACHE_SCOPES) {
    const oldest = scopeCache.keys().next().value
    if (oldest === undefined) break
    scopeCache.delete(oldest)
  }
  return entry
}

function getOrCreateScope(scopeKey: string, widthBucket: number): ScopeHeightEntry {
  const existing = scopeCache.get(scopeKey)
  if (existing) {
    if (existing.widthBucket !== widthBucket) {
      existing.heights.clear()
      existing.widthBucket = widthBucket
    }
    return touchScope(scopeKey, existing)
  }
  return touchScope(scopeKey, { widthBucket, heights: new Map() })
}

export function getCachedItemSize(
  scopeKey: string,
  itemKey: string,
  viewportWidth?: number,
): number | undefined {
  const existing = scopeCache.get(scopeKey)
  if (!existing) return undefined
  const bucket = normalizeViewportWidthBucket(viewportWidth)
  if (existing.widthBucket !== bucket) {
    existing.heights.clear()
    existing.widthBucket = bucket
    return undefined
  }
  const value = existing.heights.get(itemKey)
  if (value === undefined) return undefined
  existing.heights.delete(itemKey)
  existing.heights.set(itemKey, value)
  touchScope(scopeKey, existing)
  return value
}

export function recordMeasuredItemSize(
  scopeKey: string,
  itemKey: string,
  size: number,
  viewportWidth?: number,
): void {
  if (!Number.isFinite(size) || size <= 0) return
  const rounded = Math.ceil(size)
  const bucket = normalizeViewportWidthBucket(viewportWidth)
  const entry = getOrCreateScope(scopeKey, bucket)
  entry.heights.delete(itemKey)
  entry.heights.set(itemKey, rounded)
  while (entry.heights.size > MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE) {
    const oldest = entry.heights.keys().next().value
    if (oldest === undefined) break
    entry.heights.delete(oldest)
  }
}

function estimateTextHeight(content: string, textColumnWidth: number): number {
  if (!content) return 0
  const charsPerLine = Math.max(24, Math.floor(textColumnWidth / 7.5))
  const codeCharsPerLine = Math.max(20, Math.floor(charsPerLine * 0.9))
  const lines = content.split("\n")
  let height = 0
  let inCodeBlock = false
  for (const line of lines) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith("```")) {
      if (!inCodeBlock) height += CODE_BLOCK_OVERHEAD_PX
      inCodeBlock = !inCodeBlock
      continue
    }
    if (inCodeBlock) {
      height += Math.max(1, Math.ceil(line.length / codeCharsPerLine)) * CODE_LINE_HEIGHT_PX
    } else if (line.length === 0) {
      height += Math.round(LINE_HEIGHT_PX * 0.5)
    } else {
      height += Math.max(1, Math.ceil(line.length / charsPerLine)) * LINE_HEIGHT_PX
    }
  }
  return height
}

function estimateSingleImageHeight(
  width: number | undefined,
  height: number | undefined,
  textColumnWidth: number,
): number {
  if (!width || !height || width <= 0 || height <= 0) return DEFAULT_SINGLE_IMAGE_HEIGHT_PX
  const renderWidth = Math.min(MAX_SINGLE_IMAGE_WIDTH_PX, textColumnWidth, width)
  const scaled = Math.round((height / width) * renderWidth)
  return Math.max(MIN_SINGLE_IMAGE_HEIGHT_PX, Math.min(MAX_SINGLE_IMAGE_HEIGHT_PX, scaled))
}

export function estimateFlatItemSize(
  item: FlatItem,
  viewportWidth = DEFAULT_VIEWPORT_WIDTH_PX,
): number {
  if (item.kind === "leading") return item.hidden ? 0 : 120
  if (item.kind === "trailing") return 56
  if (item.kind === "divider") return item.dateLabel ? 32 : 24
  if (item.kind === "private_event" || item.kind === "private_event_fold" || item.kind === "bot_error_fold") {
    const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    return 28 + padTop + padBottom
  }

  const { m } = item
  const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  if (m.type !== "chat") return 28 + padTop + padBottom

  const effectiveWidth = viewportWidth && Number.isFinite(viewportWidth) && viewportWidth > 0
    ? viewportWidth
    : DEFAULT_VIEWPORT_WIDTH_PX
  const textColumnWidth = Math.max(200, effectiveWidth - 96)

  let bodyHeight = m.grouped ? 0 : HEADER_HEIGHT_PX
  if (m.replyTo) bodyHeight += REPLY_PREVIEW_HEIGHT_PX
  if (m.content) bodyHeight += estimateTextHeight(m.content, textColumnWidth)

  if (m.attachments?.length) {
    let imageCount = 0
    let firstImageWidth: number | undefined
    let firstImageHeight: number | undefined
    let fileCount = 0
    for (const attachment of m.attachments) {
      if (attachment.kind === "image") {
        imageCount += 1
        if (imageCount === 1) {
          firstImageWidth = attachment.width
          firstImageHeight = attachment.height
        }
      } else {
        fileCount += 1
      }
    }
    if (imageCount === 1) {
      bodyHeight += 8 + estimateSingleImageHeight(firstImageWidth, firstImageHeight, textColumnWidth)
    } else if (imageCount > 1) {
      bodyHeight += 8 + IMAGE_STACK_HEIGHT_PX
    }
    if (fileCount > 0) {
      bodyHeight += fileCount * FILE_ATTACHMENT_HEIGHT_PX
    }
  }

  if (m.embeds?.length) {
    for (const embed of m.embeds) {
      bodyHeight += EMBED_BASE_HEIGHT_PX + (embed.image ? EMBED_IMAGE_HEIGHT_PX : 0)
    }
  }
  if (m.pages?.length) bodyHeight += m.pages.length * PAGE_EMBED_HEIGHT_PX
  if (m.decisionCard) bodyHeight += DECISION_CARD_HEIGHT_PX
  if (m.botError) bodyHeight += BOT_ERROR_HEIGHT_PX
  if (m.approval) bodyHeight += STRUCTURED_CARD_HEIGHT_PX
  if (m.botCreation) bodyHeight += STRUCTURED_CARD_HEIGHT_PX
  if (m.reactions?.length) bodyHeight += REACTIONS_HEIGHT_PX
  if (m.thread) bodyHeight += THREAD_PILL_HEIGHT_PX

  const minBodyHeight = m.grouped ? 44 : 56
  return Math.ceil(padTop + padBottom + Math.max(minBodyHeight, bodyHeight))
}

export function resolveItemSize(
  scopeKey: string,
  item: FlatItem,
  viewportWidth?: number,
): number {
  return getCachedItemSize(scopeKey, item.key, viewportWidth) ?? estimateFlatItemSize(item, viewportWidth)
}

export function clearMessageListHeightCache(): void {
  scopeCache.clear()
  observedScrollRectByScope.clear()
  lastObservedScrollRect = null
}
