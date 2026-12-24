import type { QueryClient } from "@tanstack/react-query"
import { isHtmlPreviewHeightCacheKey } from "@/lib/persisted-account-store"
import { createAttachmentChannelPreviewCache } from "./attachment-channel-preview-cache"
import {
  capturePersistedPreviewOwner,
  isValidStoredPreviewBase,
  previewRecordSizeBytes,
  type PersistedPreviewOwner,
} from "./preview-cache-utils"
export { isHtmlPreviewHeightCacheKey }

const CACHE_PREFIX = "alook:html-preview-height:"
const PREFIX = `${CACHE_PREFIX}v1:`
const MAX_IDB_ENTRIES = 128
const MAX_MEMORY_ENTRIES = 256
const MIN_HTML_PREVIEW_HEIGHT = 80
const MAX_HTML_PREVIEW_HEIGHT = 2000

export type HtmlPreviewHeightOwner = PersistedPreviewOwner

type StoredHtmlPreviewHeight = {
  version: 1
  owner: HtmlPreviewHeightOwner
  height: number
  channelId: string
  savedAt: number
}

function clampHtmlPreviewHeight(value: number): number {
  return Math.max(MIN_HTML_PREVIEW_HEIGHT, Math.min(MAX_HTML_PREVIEW_HEIGHT, Math.ceil(value)))
}

function parseStoredRecord(
  value: unknown,
  owner: HtmlPreviewHeightOwner,
  expectedChannelId: string,
): { value: number; savedAt: number } | undefined {
  if (!isValidStoredPreviewBase(value, owner, expectedChannelId)) return undefined
  const record = value as Partial<StoredHtmlPreviewHeight>
  if (
    typeof record.height !== "number"
    || !Number.isFinite(record.height)
    || record.height < MIN_HTML_PREVIEW_HEIGHT
    || record.height > MAX_HTML_PREVIEW_HEIGHT
  ) {
    return undefined
  }
  return { value: clampHtmlPreviewHeight(record.height), savedAt: record.savedAt! }
}

const cache = createAttachmentChannelPreviewCache<number>({
  cachePrefix: CACHE_PREFIX,
  versionPrefix: PREFIX,
  maxMemoryEntries: MAX_MEMORY_ENTRIES,
  maxIdbEntries: MAX_IDB_ENTRIES,
  isCacheKey: isHtmlPreviewHeightCacheKey,
  parseRecord: parseStoredRecord,
  buildRecord: (owner, channelId, height, savedAt): StoredHtmlPreviewHeight => ({
    version: 1,
    owner,
    height,
    channelId,
    savedAt,
  }),
})

export const invalidateHtmlPreviewHeightMemoryCache = cache.invalidateMemory
export const captureHtmlPreviewHeightOwner = capturePersistedPreviewOwner
export const readHtmlPreviewHeight = cache.read
export const clearHtmlPreviewHeightChannels = cache.clearChannels
export const htmlPreviewHeightSizeBytes = previewRecordSizeBytes

export function readHtmlPreviewMemoryHeight(queryClient: QueryClient, attachmentId: string): number | undefined {
  return cache.memoryCache.read(queryClient, attachmentId)
}

export function writeHtmlPreviewMemoryHeight(queryClient: QueryClient, attachmentId: string, height: number): number {
  const clamped = clampHtmlPreviewHeight(height)
  cache.memoryCache.write(queryClient, attachmentId, clamped)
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

export function warmHtmlPreviewMemoryHeights(
  queryClient: QueryClient,
  accountId: string | null | undefined,
  options?: { store?: IDBObjectStore; isCurrent?: () => boolean },
): Promise<number> {
  return cache.warm(queryClient, accountId, options)
}
