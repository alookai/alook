import { MESSAGE_ROW_VERTICAL_PADDING_PX, type FlatItem } from "@/lib/community/messages/message-list-items"
import {
  hasStructuredMessageCard,
  parseItemCacheKey,
  resolveItemCacheKey,
  resolveItemHeightFingerprint,
  resolveLeadingItemState,
  summarizeMessageAttachments,
} from "@/lib/community/messages/message-list-height-key"
import { getCurrentTextScaleFactor } from "@/lib/theme/text-scale"
import { partitionTurnBlocks } from "@/lib/community/work/work-turn-presentation"

export { resolveItemCacheKey, resolveItemHeightFingerprint }

export const MAX_HEIGHT_CACHE_SCOPES = 32
export const MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE = 1200
export const HEIGHT_CACHE_WIDTH_BUCKET_PX = 16

const DEFAULT_VIEWPORT_WIDTH_PX = 640
const LINE_HEIGHT_PX = 24
const BLOCKQUOTE_LINE_HEIGHT_PX = 19
const BLOCKQUOTE_OVERHEAD_PX = 16
const BLOCK_GAP_PX = 8
const LIST_OVERHEAD_PX = 24
const LIST_ITEM_GAP_PX = 8
const CODE_LINE_HEIGHT_PX = 20
const CODE_BLOCK_OVERHEAD_PX = 64
const HEADER_HEIGHT_PX = 28
const REPLY_PREVIEW_HEIGHT_PX = 24
const IMAGE_STACK_HEIGHT_PX = 260
const DEFAULT_SINGLE_IMAGE_HEIGHT_PX = 220
const MIN_SINGLE_IMAGE_HEIGHT_PX = 120
const MAX_SINGLE_IMAGE_HEIGHT_PX = 320
const MAX_SINGLE_IMAGE_WIDTH_PX = 360
const FILE_ATTACHMENT_HEIGHT_PX = 56
const HTML_PREVIEW_HEIGHT_PX = 320
const EMBED_BASE_HEIGHT_PX = 120
const EMBED_IMAGE_HEIGHT_PX = 140
const PAGE_EMBED_HEIGHT_PX = 110
const DECISION_CARD_HEIGHT_PX = 160
const DECISION_CARD_DISMISSED_HEIGHT_PX = 64
const BOT_ERROR_HEIGHT_PX = 96
const STRUCTURED_CARD_HEIGHT_PX = 140
const STRUCTURED_CARD_EXTRA_ROW_HEIGHT_PX = 48
const FORWARDED_CARD_BASE_HEIGHT_PX = 28
const FORWARDED_CARD_ITEM_HEIGHT_PX = 26
const FORWARDED_CARD_MAX_LINES = 5
const REACTIONS_HEIGHT_PX = 32
const THREAD_PILL_HEIGHT_PX = 32
const DELETED_THREAD_GAP_PX = 6
const FAILED_BAR_HEIGHT_PX = 36

type CachedHeightEntry = {
  fingerprint: string | null
  padding: number | null
  size: number
}

type ScopeHeightEntry = {
  widthBucket: number
  fontScale: number
  heights: Map<string, CachedHeightEntry>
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
  const { slotKey, padding, fingerprint } = parseItemCacheKey(itemKey)
  const stored = existing.heights.get(slotKey)
  if (stored === undefined) return undefined
  if (fingerprint !== null && stored.fingerprint !== fingerprint) {
    return undefined
  }
  const adjustedSize = padding !== null && stored.padding !== null
    ? stored.size + (padding - stored.padding)
    : stored.size
  if (adjustedSize <= 0) return undefined
  existing.heights.delete(slotKey)
  existing.heights.set(slotKey, stored)
  touchScope(cacheKey, existing)
  return adjustedSize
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
  const { slotKey, padding, fingerprint } = parseItemCacheKey(itemKey)
  entry.heights.delete(slotKey)
  entry.heights.set(slotKey, { fingerprint, padding, size: rounded })
  while (entry.heights.size > MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE) {
    const oldest = entry.heights.keys().next().value
    if (oldest === undefined) break
    entry.heights.delete(oldest)
  }
}

function estimateTextHeight(content: string, textColumnWidth: number, fontScale: number): number {
  if (!content) return 0
  const scaledLine = LINE_HEIGHT_PX * fontScale
  const scaledCode = CODE_LINE_HEIGHT_PX * fontScale
  const scaledQuote = BLOCKQUOTE_LINE_HEIGHT_PX * fontScale
  const chars = Math.max(20, Math.floor(textColumnWidth / (7.5 * fontScale)))
  const listChars = Math.max(18, Math.floor(Math.max(160, textColumnWidth - 24) / (7.5 * fontScale)))
  const quoteChars = Math.max(20, Math.floor(Math.max(160, textColumnWidth - 24) / (6.8 * fontScale)))
  let height = 0
  let mode: "text" | "code" | "list" | "quote" = "text"
  let hasPriorBlock = false
  for (const line of content.split("\n")) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith("```")) {
      if (mode !== "code") {
        height += CODE_BLOCK_OVERHEAD_PX
        hasPriorBlock = true
        mode = "code"
      } else {
        mode = "text"
      }
      continue
    }
    if (mode === "code") { height += scaledCode; continue }
    if (line.length === 0) { mode = "text"; height += BLOCK_GAP_PX; continue }
    const listMatch = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(trimmed)
    if (listMatch) {
      height += mode === "list" ? LIST_ITEM_GAP_PX : (hasPriorBlock ? BLOCK_GAP_PX : 0) + LIST_OVERHEAD_PX
      mode = "list"
      height += Math.max(1, Math.ceil((listMatch[1]?.length ?? 0) / listChars)) * scaledLine
      hasPriorBlock = true
      continue
    }
    if (trimmed.startsWith(">")) {
      if (mode !== "quote") height += (hasPriorBlock ? BLOCK_GAP_PX : 0) + BLOCKQUOTE_OVERHEAD_PX
      mode = "quote"
      height += Math.max(1, Math.ceil(trimmed.slice(1).trimStart().length / quoteChars)) * scaledQuote
      hasPriorBlock = true
      continue
    }
    mode = "text"
    height += Math.max(1, Math.ceil(line.length / chars)) * scaledLine
    hasPriorBlock = true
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
    return state === "loading" ? 64 : 174
  }
  if (item.kind === "trailing") return 56
  if (item.kind === "divider") return item.dateLabel ? 34 : 24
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
  if (item.kind === "message_chain_fold") {
    const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    const effectiveWidth = viewportWidth > 0 && Number.isFinite(viewportWidth) ? viewportWidth : DEFAULT_VIEWPORT_WIDTH_PX
    const baseHeight = item.replyTo ? (effectiveWidth < 640 ? 56 : 54) : 28
    return Math.round(baseHeight * scale) + padTop + padBottom
  }

  const { m } = item
  const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
  if (m.deletedAt) {
    const noticeHeight = Math.ceil(20 * scale)
    const threadHeight = m.thread ? DELETED_THREAD_GAP_PX + THREAD_PILL_HEIGHT_PX : 0
    return Math.ceil(padTop + padBottom + noticeHeight + threadHeight)
  }
  if (m.type === "system" || m.botMemoryUpdate) return Math.round(20 * scale) + padTop + padBottom

  const effectiveWidth = viewportWidth && Number.isFinite(viewportWidth) && viewportWidth > 0
    ? viewportWidth
    : DEFAULT_VIEWPORT_WIDTH_PX
  const textColumnWidth = Math.max(200, effectiveWidth - 96)

  let bodyHeight = m.grouped ? 0 : Math.ceil(HEADER_HEIGHT_PX * scale)
  if (m.replyTo) bodyHeight += Math.ceil(REPLY_PREVIEW_HEIGHT_PX * scale)

  if (hasStructuredMessageCard(m)) {
    if (m.botCreation) {
      const extraRows = Math.max(0, (m.botCreation.bots?.length ?? 1) - 1)
      bodyHeight += STRUCTURED_CARD_HEIGHT_PX + extraRows * STRUCTURED_CARD_EXTRA_ROW_HEIGHT_PX
    } else if (m.serverSetup) {
      bodyHeight += STRUCTURED_CARD_HEIGHT_PX
    } else if (m.botTrigger) {
      bodyHeight += STRUCTURED_CARD_HEIGHT_PX
    } else if (m.emailSendApproval) {
      bodyHeight += STRUCTURED_CARD_HEIGHT_PX
    } else if (m.approval) {
      bodyHeight += STRUCTURED_CARD_HEIGHT_PX
    } else if (m.decisionCard) {
      bodyHeight += m.decisionCard.viewerDismissed ? DECISION_CARD_DISMISSED_HEIGHT_PX : DECISION_CARD_HEIGHT_PX
    } else if (m.botError) {
      bodyHeight += BOT_ERROR_HEIGHT_PX
    } else if (m.workTurn) {
      const workTextColumnWidth = Math.min(textColumnWidth, Math.round(72 * 8.2 * scale))
      const isMobileViewport = effectiveWidth < 640
      const compactRowHeight = Math.ceil((isMobileViewport ? 28 : 20) * scale)
      const blocks = m.workTurn.blocks
      let visibleItemCount = 0
      bodyHeight += 10
      if (blocks.length === 0) {
        if (m.workTurn.status !== "failed" && m.content) {
          visibleItemCount += 1
          bodyHeight += estimateTextHeight(m.content, workTextColumnWidth, scale)
        }
      } else {
        const segments = partitionTurnBlocks(blocks)
        for (const segment of segments) {
          if (segment.kind === "work") {
            visibleItemCount += 1
            bodyHeight += compactRowHeight
          } else {
            for (const block of segment.blocks) {
              visibleItemCount += 1
              bodyHeight += estimateTextHeight(block.text, workTextColumnWidth, scale)
            }
          }
        }
      }
      if (m.workTurn.status === "failed") {
        visibleItemCount += 1
        bodyHeight += 44
      } else if (m.workTurn.status === "interrupted") {
        visibleItemCount += 1
        bodyHeight += compactRowHeight
      }
      if (visibleItemCount > 1) bodyHeight += (visibleItemCount - 1) * 6
    }
  } else {
    if (m.content) bodyHeight += estimateTextHeight(m.content, textColumnWidth, scale)
    if (m.forwarded) {
      const totalItems = Array.isArray(m.forwarded.items) ? m.forwarded.items.length : 1
      const visibleLines = Math.max(1, Math.min(FORWARDED_CARD_MAX_LINES, totalItems))
      bodyHeight += FORWARDED_CARD_BASE_HEIGHT_PX + visibleLines * FORWARDED_CARD_ITEM_HEIGHT_PX
    }
  }

  const attachments = summarizeMessageAttachments(m)
  if (attachments.htmlPreviewCount > 0) {
    bodyHeight += attachments.htmlPreviewCount * HTML_PREVIEW_HEIGHT_PX
  }
  if (attachments.imageCount === 1) {
    bodyHeight += 8 + estimateSingleImageHeight(attachments.firstImageWidth, attachments.firstImageHeight, textColumnWidth)
  } else if (attachments.imageCount > 1) {
    bodyHeight += 8 + IMAGE_STACK_HEIGHT_PX
  }
  if (attachments.fileCount > 0) {
    bodyHeight += attachments.fileCount * FILE_ATTACHMENT_HEIGHT_PX
  }

  if (m.embeds?.length) {
    for (const embed of m.embeds) {
      bodyHeight += EMBED_BASE_HEIGHT_PX + (embed.image ? EMBED_IMAGE_HEIGHT_PX : 0)
    }
  }
  if (m.pages?.length) bodyHeight += m.pages.length * PAGE_EMBED_HEIGHT_PX
  if (m.reactions?.length) bodyHeight += REACTIONS_HEIGHT_PX
  if (item.hasBotTask) bodyHeight += THREAD_PILL_HEIGHT_PX
  if (m.thread) bodyHeight += THREAD_PILL_HEIGHT_PX
  if (m.failed) bodyHeight += FAILED_BAR_HEIGHT_PX

  const minBodyHeight = m.grouped ? 44 : 49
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

export function isFlatItemLayoutEquivalent(prev: FlatItem, next: FlatItem): boolean {
  if (prev === next) return true
  if (prev.kind !== next.kind || prev.key !== next.key) return false
  switch (prev.kind) {
    case "message":
      return next.kind === "message"
        && prev.m === next.m
        && prev.chainRole === next.chainRole
        && Boolean(prev.hasBotTask) === Boolean(next.hasBotTask)
        && prev.paddingTop === next.paddingTop
        && prev.paddingBottom === next.paddingBottom
    case "leading":
      return next.kind === "leading"
        && Boolean(prev.hidden) === Boolean(next.hidden)
        && (prev.leadingState ?? (prev.hidden ? "hidden" : "hero")) === (next.leadingState ?? (next.hidden ? "hidden" : "hero"))
    case "trailing":
      return next.kind === "trailing"
    case "divider":
      return next.kind === "divider" && prev.dateLabel === next.dateLabel && prev.newDivider === next.newDivider
    case "private_event":
      return next.kind === "private_event" && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "private_event_fold":
      return next.kind === "private_event_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "bot_error_fold":
      return next.kind === "bot_error_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.collapseAll === next.collapseAll && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "message_chain_fold":
      return next.kind === "message_chain_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.participants.length === next.participants.length
        && prev.replyTo?.id === next.replyTo?.id && prev.replyTo?.text === next.replyTo?.text
        && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
  }
}

export function computeWarmTailRowLimit(
  items: readonly FlatItem[],
  targetHeight: number,
  resolveSize: (item: FlatItem) => number,
): number {
  if (!Number.isFinite(targetHeight) || targetHeight <= 0 || items.length <= 5) return 5
  let hasTailFold = false
  for (let i = items.length - 1; i >= Math.max(0, items.length - 5); i -= 1) {
    if (items[i]!.kind === "message_chain_fold") { hasTailFold = true; break }
  }
  if (!hasTailFold) return 5
  let total = 0
  let count = 0
  for (let i = items.length - 1; i >= 0 && count < 14; i -= 1) {
    total += resolveSize(items[i]!)
    count += 1
    if (count >= 5 && total >= targetHeight) break
  }
  return Math.max(5, Math.min(14, count))
}

export function clearMessageListHeightCache(): void {
  scopeCache.clear()
  observedScrollRectByScope.clear()
  lastObservedScrollRect = null
}
