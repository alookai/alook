import { MESSAGE_ROW_VERTICAL_PADDING_PX, type FlatItem, type LeadingItemState } from "@/lib/community/messages/message-list-items"
import { getCurrentTextScaleFactor } from "@/lib/theme/text-scale"

function resolveLeadingItemState(item: Extract<FlatItem, { kind: "leading" }>): LeadingItemState {
  if (item.hidden || item.leadingState === "hidden") return "hidden"
  return item.leadingState === "loading" ? "loading" : "hero"
}

export function resolveItemCacheKey(item: FlatItem): string | null {
  if (item.kind === "leading") {
    const state = resolveLeadingItemState(item)
    if (state === "hidden") return null
    return state === "loading" ? `${item.key}:loading` : item.key
  }
  if (item.kind === "message" && item.m.thread) {
    return `${item.key}:thread`
  }
  return item.key
}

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
  fontScale: number
  heights: Map<string, number>
}

export type ObservedScrollRect = {
  width: number
  height: number
  innerWidth: number
  exact?: boolean
}

const MAX_OBSERVED_SCROLL_RECT_SCOPES = 32
const scopeCache = new Map<string, ScopeHeightEntry>()
const observedScrollRectByScope = new Map<string, ObservedScrollRect>()
let lastObservedScrollRect: ObservedScrollRect | null = null

function scopeBucketKey(scopeKey: string, widthBucket: number): string {
  return `${scopeKey}\0${widthBucket}`
}

function getCurrentWindowInnerWidth(): number {
  return typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 0
}

export function getInitialObservedScrollRect(scopeKey: string): ObservedScrollRect | null {
  const innerWidth = getCurrentWindowInnerWidth()
  const scoped = observedScrollRectByScope.get(scopeKey)
  if (scoped && scoped.innerWidth === innerWidth) {
    return { ...scoped, exact: true }
  }
  if (lastObservedScrollRect && lastObservedScrollRect.innerWidth === innerWidth) {
    return { ...lastObservedScrollRect, exact: false }
  }
  return null
}

export function recordObservedScrollRect(
  scopeKey: string,
  width: number,
  height: number,
  options?: { updateFallback?: boolean },
): void {
  const roundedWidth = Math.round(width)
  const roundedHeight = Math.round(height)
  if (roundedWidth <= 0 || roundedHeight <= 0) return
  const entry: ObservedScrollRect = {
    width: roundedWidth,
    height: roundedHeight,
    innerWidth: getCurrentWindowInnerWidth(),
  }
  if (options?.updateFallback !== false && !scopeKey.endsWith(":embedded") && !scopeKey.endsWith(":secondary")) {
    lastObservedScrollRect = entry
  }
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

function touchScope(cacheKey: string, entry: ScopeHeightEntry): ScopeHeightEntry {
  scopeCache.delete(cacheKey)
  scopeCache.set(cacheKey, entry)
  while (scopeCache.size > MAX_HEIGHT_CACHE_SCOPES) {
    const oldest = scopeCache.keys().next().value
    if (oldest === undefined) break
    scopeCache.delete(oldest)
  }
  return entry
}

function resolveFontScale(fontScale?: number): number {
  if (fontScale !== undefined && Number.isFinite(fontScale) && fontScale > 0) {
    return Math.round(fontScale * 1000) / 1000
  }
  return getCurrentTextScaleFactor()
}

function getOrCreateScope(scopeKey: string, widthBucket: number, fontScale: number): ScopeHeightEntry {
  const cacheKey = scopeBucketKey(scopeKey, widthBucket)
  const existing = scopeCache.get(cacheKey)
  if (existing) {
    if (existing.fontScale !== fontScale) {
      existing.heights.clear()
      existing.fontScale = fontScale
    }
    return touchScope(cacheKey, existing)
  }
  return touchScope(cacheKey, { widthBucket, fontScale, heights: new Map() })
}

export function getCachedItemSize(
  scopeKey: string,
  itemKey: string,
  viewportWidth?: number,
  fontScale?: number,
): number | undefined {
  const bucket = normalizeViewportWidthBucket(viewportWidth)
  const scale = resolveFontScale(fontScale)
  const cacheKey = scopeBucketKey(scopeKey, bucket)
  const existing = scopeCache.get(cacheKey)
  if (!existing) return undefined
  if (existing.fontScale !== scale) {
    existing.heights.clear()
    existing.fontScale = scale
    return undefined
  }
  const value = existing.heights.get(itemKey)
  if (value === undefined) return undefined
  existing.heights.delete(itemKey)
  existing.heights.set(itemKey, value)
  touchScope(cacheKey, existing)
  return value
}

export function recordMeasuredItemSize(
  scopeKey: string,
  itemKey: string,
  size: number,
  viewportWidth?: number,
  fontScale?: number,
): void {
  if (!Number.isFinite(size) || size <= 0) return
  const rounded = Math.ceil(size)
  const bucket = normalizeViewportWidthBucket(viewportWidth)
  const scale = resolveFontScale(fontScale)
  const entry = getOrCreateScope(scopeKey, bucket, scale)
  entry.heights.delete(itemKey)
  entry.heights.set(itemKey, rounded)
  while (entry.heights.size > MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE) {
    const oldest = entry.heights.keys().next().value
    if (oldest === undefined) break
    entry.heights.delete(oldest)
  }
}

function estimateTextHeight(content: string, textColumnWidth: number, fontScale: number): number {
  if (!content) return 0
  const scaledLineHeight = LINE_HEIGHT_PX * fontScale
  const scaledCodeLineHeight = CODE_LINE_HEIGHT_PX * fontScale
  const charsPerLine = Math.max(20, Math.floor(textColumnWidth / (7.5 * fontScale)))
  const codeCharsPerLine = Math.max(18, Math.floor(charsPerLine * 0.9))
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
      height += Math.max(1, Math.ceil(line.length / codeCharsPerLine)) * scaledCodeLineHeight
    } else if (line.length === 0) {
      height += Math.round(scaledLineHeight * 0.5)
    } else {
      height += Math.max(1, Math.ceil(line.length / charsPerLine)) * scaledLineHeight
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
  fontScale?: number,
): number {
  const scale = resolveFontScale(fontScale)
  if (item.kind === "leading") {
    const state = resolveLeadingItemState(item)
    if (state === "hidden") return 0
    return state === "loading" ? 64 : 120
  }
  if (item.kind === "trailing") return 56
  if (item.kind === "divider") return item.dateLabel ? 32 : 24
  if (item.kind === "private_event" || item.kind === "private_event_fold") {
    const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    return Math.round(20 * scale) + padTop + padBottom
  }
  if (item.kind === "bot_error_fold") {
    const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    return Math.round(24 * scale) + padTop + padBottom
  }

  const { m } = item
  const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  if (m.type !== "chat") return Math.round(20 * scale) + padTop + padBottom

  const effectiveWidth = viewportWidth && Number.isFinite(viewportWidth) && viewportWidth > 0
    ? viewportWidth
    : DEFAULT_VIEWPORT_WIDTH_PX
  const textColumnWidth = Math.max(200, effectiveWidth - 96)

  let bodyHeight = m.grouped ? 0 : Math.ceil(HEADER_HEIGHT_PX * scale)
  if (m.replyTo) bodyHeight += Math.ceil(REPLY_PREVIEW_HEIGHT_PX * scale)
  if (m.content) bodyHeight += estimateTextHeight(m.content, textColumnWidth, scale)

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
  fontScale?: number,
): number {
  const cacheKey = resolveItemCacheKey(item)
  if (cacheKey === null) return 0
  return getCachedItemSize(scopeKey, cacheKey, viewportWidth, fontScale)
    ?? estimateFlatItemSize(item, viewportWidth, fontScale)
}

export function clearMessageListHeightCache(): void {
  scopeCache.clear()
  observedScrollRectByScope.clear()
  lastObservedScrollRect = null
}
