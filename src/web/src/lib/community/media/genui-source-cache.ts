import type { QueryClient } from "@tanstack/react-query"
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
import { isGenUiSourceCacheKey } from "@/lib/persisted-account-store"
import { createAttachmentChannelPreviewCache } from "./attachment-channel-preview-cache"
import {
  capturePersistedPreviewOwner,
  isValidStoredPreviewBase,
  previewRecordSizeBytes,
  type PersistedPreviewOwner,
} from "./preview-cache-utils"
export { isGenUiSourceCacheKey }

const CACHE_PREFIX = "alook:genui-source:"
const VERSION_PREFIX = `${CACHE_PREFIX}v1:`
const MAX_MEMORY_ENTRIES = 128
const MAX_IDB_ENTRIES = 64
const textEncoder = new TextEncoder()

export type GenUiSourceOwner = PersistedPreviewOwner

type StoredGenUiSource = {
  version: 1
  owner: GenUiSourceOwner
  source: string
  channelId: string
  savedAt: number
}

function isValidGenUiSource(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && textEncoder.encode(value).byteLength <= MAX_GENUI_BYTES
}

function parseStoredGenUiSource(
  value: unknown,
  owner: GenUiSourceOwner,
  expectedChannelId: string,
): { value: string; savedAt: number } | undefined {
  if (!isValidStoredPreviewBase(value, owner, expectedChannelId)) return undefined
  const row = value as Partial<StoredGenUiSource>
  return isValidGenUiSource(row.source) ? { value: row.source, savedAt: row.savedAt! } : undefined
}

const cache = createAttachmentChannelPreviewCache<string>({
  cachePrefix: CACHE_PREFIX,
  versionPrefix: VERSION_PREFIX,
  maxMemoryEntries: MAX_MEMORY_ENTRIES,
  maxIdbEntries: MAX_IDB_ENTRIES,
  isCacheKey: isGenUiSourceCacheKey,
  parseRecord: parseStoredGenUiSource,
  buildRecord: (owner, channelId, source, savedAt): StoredGenUiSource => ({
    version: 1,
    owner,
    source,
    channelId,
    savedAt,
  }),
})

export const invalidateGenUiSourceMemoryCache = cache.invalidateMemory
export const captureGenUiSourceOwner = capturePersistedPreviewOwner
export const readGenUiSource = cache.read
export const clearGenUiSourceChannels = cache.clearChannels
export const genUiSourceSizeBytes = previewRecordSizeBytes

export function readGenUiMemorySource(queryClient: QueryClient, attachmentId: string): string | undefined {
  return cache.memoryCache.read(queryClient, attachmentId)
}

export function writeGenUiMemorySource(queryClient: QueryClient, attachmentId: string, source: string): void {
  if (!isValidGenUiSource(source)) return
  cache.memoryCache.write(queryClient, attachmentId, source)
}

export function saveGenUiSource(
  owner: GenUiSourceOwner,
  attachmentId: string,
  url: string,
  source: string,
): Promise<boolean> {
  if (!isValidGenUiSource(source)) return Promise.resolve(false)
  return cache.save(owner, attachmentId, url, source)
}

export function warmGenUiMemorySources(
  queryClient: QueryClient,
  accountId: string | null | undefined,
  options?: { store?: IDBObjectStore; isCurrent?: () => boolean },
): Promise<number> {
  return cache.warm(queryClient, accountId, options)
}
