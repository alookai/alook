import type { QueryClient } from "@tanstack/react-query"
import { isHtmlPreviewHeightCacheKey } from "@/lib/persisted-account-store"
import { createAttachmentChannelPreviewCache } from "./attachment-channel-preview-cache"
import {
  capturePersistedPreviewOwner,
  previewRecordSizeBytes,
  type PersistedPreviewOwner,
} from "./preview-cache-utils"
export { isHtmlPreviewHeightCacheKey }

const MIN_HTML_PREVIEW_HEIGHT = 80
const MAX_HTML_PREVIEW_HEIGHT = 2000

export type HtmlPreviewHeightOwner = PersistedPreviewOwner
export const htmlPreviewHeightSizeBytes = previewRecordSizeBytes

function clampHtmlPreviewHeight(value: number): number {
  return Math.max(MIN_HTML_PREVIEW_HEIGHT, Math.min(MAX_HTML_PREVIEW_HEIGHT, Math.ceil(value)))
}

function isValidHtmlPreviewHeight(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isFinite(value)
    && value >= MIN_HTML_PREVIEW_HEIGHT
    && value <= MAX_HTML_PREVIEW_HEIGHT
  )
}

const cache = createAttachmentChannelPreviewCache({
  cachePrefix: "alook:html-preview-height:",
  versionPrefix: "alook:html-preview-height:v1:",
  valueField: "height",
  maxMemoryEntries: 256,
  maxIdbEntries: 128,
  isCacheKey: isHtmlPreviewHeightCacheKey,
  isValidValue: isValidHtmlPreviewHeight,
  normalizeValue: clampHtmlPreviewHeight,
})

export const invalidateHtmlPreviewHeightMemoryCache = cache.invalidateMemory
export const captureHtmlPreviewHeightOwner = capturePersistedPreviewOwner
export const readHtmlPreviewMemoryHeight = cache.readMemory
export const readHtmlPreviewHeight = cache.read
export const warmHtmlPreviewMemoryHeights = cache.warm
export const clearHtmlPreviewHeightChannels = cache.clearChannels

export function writeHtmlPreviewMemoryHeight(queryClient: QueryClient, attachmentId: string, height: number): number {
  const clamped = clampHtmlPreviewHeight(height)
  cache.writeMemory(queryClient, attachmentId, clamped)
  return clamped
}

export function saveHtmlPreviewHeight(
  owner: HtmlPreviewHeightOwner,
  attachmentId: string,
  url: string,
  height: number,
): Promise<boolean> {
  if (!Number.isFinite(height) || height <= 0) return Promise.resolve(false)
  return cache.save(owner, attachmentId, url, clampHtmlPreviewHeight(height))
}
