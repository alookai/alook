import type { QueryClient } from "@tanstack/react-query"
import { MAX_HTML_PREVIEW_BYTES } from "@alook/shared/html-preview-rules"
import { isHtmlPreviewSourceCacheKey } from "@/lib/persisted-account-store"
import { createAttachmentChannelPreviewCache } from "./attachment-channel-preview-cache"
import {
  capturePersistedPreviewOwner,
  isValidStoredPreviewBase,
  previewRecordSizeBytes,
  type PersistedPreviewOwner,
} from "./preview-cache-utils"
export { isHtmlPreviewSourceCacheKey }

const CACHE_PREFIX = "alook:html-preview-source:"
const VERSION_PREFIX = `${CACHE_PREFIX}v1:`
const MAX_MEMORY_ENTRIES = 32
const MAX_IDB_ENTRIES = 24
const MAX_IDB_TOTAL_BYTES = 8 * 1024 * 1024
const textEncoder = new TextEncoder()

export type HtmlPreviewSourceOwner = PersistedPreviewOwner

type StoredHtmlPreviewSource = {
  version: 1
  owner: HtmlPreviewSourceOwner
  source: string
  channelId: string
  savedAt: number
}

function isValidHtmlPreviewSource(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.trim().length > 0
    && !value.includes("\0")
    && textEncoder.encode(value).byteLength <= MAX_HTML_PREVIEW_BYTES
  )
}

function parseStoredHtmlPreviewSource(
  value: unknown,
  owner: HtmlPreviewSourceOwner,
  expectedChannelId: string,
): { value: string; savedAt: number } | undefined {
  if (!isValidStoredPreviewBase(value, owner, expectedChannelId)) return undefined
  const row = value as Partial<StoredHtmlPreviewSource>
  return isValidHtmlPreviewSource(row.source) ? { value: row.source, savedAt: row.savedAt! } : undefined
}

export const htmlPreviewSourceSizeBytes = previewRecordSizeBytes

const cache = createAttachmentChannelPreviewCache<string>({
  cachePrefix: CACHE_PREFIX,
  versionPrefix: VERSION_PREFIX,
  maxMemoryEntries: MAX_MEMORY_ENTRIES,
  maxIdbEntries: MAX_IDB_ENTRIES,
  maxTotalBytes: { limit: MAX_IDB_TOTAL_BYTES, sizeOf: htmlPreviewSourceSizeBytes },
  isCacheKey: isHtmlPreviewSourceCacheKey,
  parseRecord: parseStoredHtmlPreviewSource,
  buildRecord: (owner, channelId, source, savedAt): StoredHtmlPreviewSource => ({
    version: 1,
    owner,
    source,
    channelId,
    savedAt,
  }),
})

export const invalidateHtmlPreviewSourceMemoryCache = cache.invalidateMemory
export const captureHtmlPreviewSourceOwner = capturePersistedPreviewOwner
export const readHtmlPreviewSource = cache.read
export const clearHtmlPreviewSourceChannels = cache.clearChannels

export function readHtmlPreviewMemorySource(queryClient: QueryClient, attachmentId: string): string | undefined {
  return cache.memoryCache.read(queryClient, attachmentId)
}

export function writeHtmlPreviewMemorySource(queryClient: QueryClient, attachmentId: string, source: string): void {
  if (!isValidHtmlPreviewSource(source)) return
  cache.memoryCache.write(queryClient, attachmentId, source)
}

export function saveHtmlPreviewSource(
  owner: HtmlPreviewSourceOwner,
  attachmentId: string,
  url: string,
  source: string,
): Promise<boolean> {
  if (!isValidHtmlPreviewSource(source)) return Promise.resolve(false)
  return cache.save(owner, attachmentId, url, source)
}

export function warmHtmlPreviewMemorySources(
  queryClient: QueryClient,
  accountId: string | null | undefined,
  options?: { store?: IDBObjectStore; isCurrent?: () => boolean },
): Promise<number> {
  return cache.warm(queryClient, accountId, options)
}
