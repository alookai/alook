import { MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES } from "@alook/shared/constants/community"
import { canonicalMediaAttachmentUrl } from "@alook/shared/media-edge-url"
import { promisifyRequest } from "idb-keyval"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { cacheTransaction } from "@/lib/query-cache-store"
import { isVideoPreviewCacheKey } from "@/lib/persisted-account-store"
import { warmScopedPreviewCache } from "./attachment-channel-preview-cache"
import {
  attachmentChannelIdFromUrl,
  capturePersistedPreviewOwner,
  createEpochScopedLruCache,
  deleteIdbPrefixCacheChannels,
  pruneIdbPrefixCache,
  readCurrentPreviewOwner,
  samePersistedPreviewOwner,
  type PersistedPreviewOwner,
} from "./preview-cache-utils"
export { isVideoPreviewCacheKey }

const CACHE_PREFIX = "alook:video-preview:"
const PREFIX = `${CACHE_PREFIX}v1:`
const MAX_ENTRIES = 256
const MAX_TOTAL_BYTES = 12 * 1024 * 1024
const MAX_MEMORY_DIMENSION_ENTRIES = 256

export type VideoDimensions = { width: number; height: number }
const videoMemoryCache = createEpochScopedLruCache<VideoDimensions>(MAX_MEMORY_DIMENSION_ENTRIES)

export function invalidateVideoMemoryDimensionsCache(): void {
  videoMemoryCache.invalidate()
}

registerAccountStorageResetListener(invalidateVideoMemoryDimensionsCache)

export function readVideoMemoryDimensions(scope: object | null | undefined, url: string): VideoDimensions | null {
  return scope ? (videoMemoryCache.read(scope, canonicalMediaAttachmentUrl(url)) ?? null) : null
}

export function writeVideoMemoryDimensions(scope: object | null | undefined, url: string, dims: VideoDimensions): void {
  if (!scope || !dimensions(dims)) return
  videoMemoryCache.write(scope, canonicalMediaAttachmentUrl(url), { width: dims.width, height: dims.height })
}

export type VideoPreviewOwner = PersistedPreviewOwner
export type VideoPreview = { width: number; height: number; poster?: Blob }
type StoredPreview = VideoPreview & { version: 1; owner: VideoPreviewOwner; url: string; savedAt: number }

function keyFor(id: string, url: string) { return `${PREFIX}${encodeURIComponent(id)}:${encodeURIComponent(url)}` }
function dimensions(value: VideoPreview) {
  return Number.isSafeInteger(value.width) && value.width > 0 && value.width <= 65535
    && Number.isSafeInteger(value.height) && value.height > 0 && value.height <= 65535
}
function posterValid(value: unknown): value is Blob | undefined {
  return value === undefined || value instanceof Blob && value.type === "image/jpeg"
    && value.size > 0 && value.size <= MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES
}
function storedPreview(value: unknown, owner: VideoPreviewOwner, url: string): StoredPreview | undefined {
  if (!value || typeof value !== "object") return undefined
  const row = value as StoredPreview
  return row.version === 1 && row.url === url && row.owner && samePersistedPreviewOwner(row.owner, owner)
    && dimensions(row) && posterValid(row.poster) && Number.isFinite(row.savedAt) && row.savedAt >= 0 ? row : undefined
}
async function eligible(store: IDBObjectStore, owner: VideoPreviewOwner, url: string) {
  const channelId = attachmentChannelIdFromUrl(url)
  if (!channelId || channelId !== owner.channelId) return false
  const current = await readCurrentPreviewOwner(store, owner.id, channelId)
  return current !== null && samePersistedPreviewOwner(current, owner)
}

export const captureVideoPreviewOwner = capturePersistedPreviewOwner
export async function readVideoPreview(owner: VideoPreviewOwner, url: string): Promise<VideoPreview | null> {
  const canonicalUrl = canonicalMediaAttachmentUrl(url)
  try {
    let deleteStaleKey: string | null = null
    const found = await cacheTransaction("readonly", async store => {
      if (!await eligible(store, owner, canonicalUrl)) return null
      const key = keyFor(owner.id, canonicalUrl)
      const raw = await promisifyRequest<unknown>(store.get(key))
      const row = storedPreview(raw, owner, canonicalUrl)
      if (!row) {
        if (raw !== undefined) deleteStaleKey = key
        return null
      }
      return { width: row.width, height: row.height, poster: row.poster }
    })
    if (deleteStaleKey) {
      await cacheTransaction("readwrite", async store => { store.delete(deleteStaleKey!) }).catch(() => undefined)
    }
    return found
  } catch { return null }
}
export async function saveVideoPreview(owner: VideoPreviewOwner, url: string, preview: VideoPreview): Promise<boolean> {
  if (!dimensions(preview) || !posterValid(preview.poster)) return false
  const canonicalUrl = canonicalMediaAttachmentUrl(url)
  try {
    return await cacheTransaction("readwrite", async store => {
      if (!await eligible(store, owner, canonicalUrl)) return false
      const key = keyFor(owner.id, canonicalUrl)
      const previous = storedPreview(await promisifyRequest<unknown>(store.get(key)), owner, canonicalUrl)
      if (!preview.poster && previous?.width === preview.width && previous.height === preview.height) return true
      const row: StoredPreview = {
        ...preview, poster: preview.poster ?? previous?.poster, version: 1, owner, url: canonicalUrl, savedAt: Date.now(),
      }
      store.put(row, key)
      await pruneIdbPrefixCache(store, CACHE_PREFIX, isVideoPreviewCacheKey, MAX_ENTRIES, key, {
        limit: MAX_TOTAL_BYTES, sizeOf: videoPreviewSizeBytes,
      })
      return true
    })
  } catch { return false }
}

export async function warmVideoMemoryDimensions(
  scope: object | null | undefined,
  accountId: string | null | undefined,
  options?: { store?: IDBObjectStore; isCurrent?: () => boolean },
): Promise<number> {
  if (!scope) return 0
  return warmScopedPreviewCache({
    accountId,
    versionPrefix: PREFIX,
    maxEntries: MAX_ENTRIES,
    options,
    parseCursorEntry(key, value, accountPrefix, ownerForChannel) {
      if (typeof key !== "string" || !key.startsWith(accountPrefix)) return undefined
      try {
        const url = decodeURIComponent(key.slice(accountPrefix.length))
        const channelId = attachmentChannelIdFromUrl(url)
        if (!channelId) return undefined
        const expectedOwner = ownerForChannel(channelId)
        if (!expectedOwner) return undefined
        const row = storedPreview(value, expectedOwner, url)
        return row ? { url: row.url, width: row.width, height: row.height, savedAt: row.savedAt } : undefined
      } catch {
        return undefined
      }
    },
    applyEntry(entry) {
      writeVideoMemoryDimensions(scope, entry.url, { width: entry.width, height: entry.height })
    },
  })
}

export async function clearVideoPreviewChannels(store: IDBObjectStore, accountId: string | null, channelIds: readonly string[]) {
  invalidateVideoMemoryDimensionsCache()
  await deleteIdbPrefixCacheChannels(
    store,
    CACHE_PREFIX,
    (key) => isVideoPreviewCacheKey(key, accountId),
    (key) => {
      try {
        return attachmentChannelIdFromUrl(decodeURIComponent(key.slice(key.lastIndexOf(":") + 1)))
      } catch {
        return undefined
      }
    },
    channelIds,
  )
}
export function videoPreviewSizeBytes(value: unknown): number {
  if (!value || typeof value !== "object") return 0
  const record = value as Partial<StoredPreview>
  const posterBytes = record.poster instanceof Blob ? record.poster.size : 0
  try { return posterBytes + new TextEncoder().encode(JSON.stringify({ ...record, poster: undefined })).byteLength }
  catch { return posterBytes }
}
