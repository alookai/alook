import type { QueryClient } from "@tanstack/react-query"
import { promisifyRequest } from "idb-keyval"
import { channelFenceKey, isPersistedChannelFences } from "@/lib/persisted-account-identity"
import { cacheTransaction } from "@/lib/query-cache-store"
import { isHtmlPreviewHeightCacheKey } from "@/lib/persisted-account-store"
import {
  attachmentChannelIdFromUrl,
  createEpochScopedLruCache,
  deleteIdbPrefixCacheChannels,
  pruneIdbPrefixCache,
} from "./preview-cache-utils"
export { isHtmlPreviewHeightCacheKey }

const CACHE_PREFIX = "alook:html-preview-height:"
const PREFIX = `${CACHE_PREFIX}v1:`
const MAX_IDB_ENTRIES = 128
const MAX_MEMORY_ENTRIES = 256
const MIN_HTML_PREVIEW_HEIGHT = 80
const MAX_HTML_PREVIEW_HEIGHT = 2000

type StoredHtmlPreviewHeight = {
  version: 1
  height: number
  channelId?: string
  savedAt: number
}

const memoryCache = createEpochScopedLruCache<number>(MAX_MEMORY_ENTRIES)

function clampHtmlPreviewHeight(value: number): number {
  return Math.max(MIN_HTML_PREVIEW_HEIGHT, Math.min(MAX_HTML_PREVIEW_HEIGHT, Math.ceil(value)))
}

function keyFor(accountId: string, url: string, attachmentId: string) {
  const channel = attachmentChannelIdFromUrl(url) ?? ""
  return `${PREFIX}${encodeURIComponent(accountId)}:${encodeURIComponent(channel)}:${encodeURIComponent(attachmentId)}`
}

function channelFromKey(key: string): string | undefined {
  const match = /^alook:html-preview-height:v\d+:[^:]+:([^:]*):.+$/.exec(key)
  if (!match || !match[1]) return undefined
  try {
    return decodeURIComponent(match[1])
  } catch {
    return undefined
  }
}

export function invalidateHtmlPreviewHeightMemoryCache(): void {
  memoryCache.invalidate()
}

export function readHtmlPreviewMemoryHeight(queryClient: QueryClient, attachmentId: string): number | undefined {
  return memoryCache.read(queryClient, attachmentId)
}

export function writeHtmlPreviewMemoryHeight(queryClient: QueryClient, attachmentId: string, height: number): number {
  const clamped = clampHtmlPreviewHeight(height)
  memoryCache.write(queryClient, attachmentId, clamped)
  return clamped
}

function validStoredRecord(value: unknown): StoredHtmlPreviewHeight | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Partial<StoredHtmlPreviewHeight>
  if (
    record.version !== 1
    || typeof record.height !== "number"
    || !Number.isFinite(record.height)
    || record.height < MIN_HTML_PREVIEW_HEIGHT
    || record.height > MAX_HTML_PREVIEW_HEIGHT
    || typeof record.savedAt !== "number"
    || !Number.isFinite(record.savedAt)
    || record.savedAt < 0
  ) {
    return undefined
  }
  return record as StoredHtmlPreviewHeight
}

export async function readHtmlPreviewHeight(
  accountId: string | null | undefined,
  attachmentId: string,
  url: string,
): Promise<number | null> {
  if (!accountId) return null
  const expectedChannelId = attachmentChannelIdFromUrl(url)
  try {
    return await cacheTransaction("readonly", async (store) => {
      const rawFences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
      if (rawFences !== undefined && !isPersistedChannelFences(rawFences)) return null
      if (expectedChannelId && rawFences?.has(expectedChannelId)) return null
      const raw = await promisifyRequest<unknown>(store.get(keyFor(accountId, url, attachmentId)))
      const record = validStoredRecord(raw)
      if (!record || record.channelId !== expectedChannelId) return null
      return clampHtmlPreviewHeight(record.height)
    })
  } catch {
    return null
  }
}

export async function saveHtmlPreviewHeight(
  accountId: string | null | undefined,
  attachmentId: string,
  url: string,
  height: number,
): Promise<boolean> {
  if (!accountId || !Number.isFinite(height) || height <= 0) return false
  const clamped = clampHtmlPreviewHeight(height)
  const key = keyFor(accountId, url, attachmentId)
  const row: StoredHtmlPreviewHeight = {
    version: 1,
    height: clamped,
    channelId: attachmentChannelIdFromUrl(url),
    savedAt: Date.now(),
  }
  try {
    return await cacheTransaction("readwrite", async (store) => {
      store.put(row, key)
      await pruneIdbPrefixCache(store, CACHE_PREFIX, isHtmlPreviewHeightCacheKey, MAX_IDB_ENTRIES, key)
      return true
    })
  } catch {
    return false
  }
}

function parseAccountEntryKey(key: IDBValidKey, accountPrefix: string): { channelId: string | undefined; attachmentId: string } | undefined {
  if (typeof key !== "string" || !key.startsWith(accountPrefix)) return undefined
  const rest = key.slice(accountPrefix.length)
  const sep = rest.indexOf(":")
  if (sep === -1 || rest.indexOf(":", sep + 1) !== -1) return undefined
  const encodedChannel = rest.slice(0, sep)
  const encodedAttachmentId = rest.slice(sep + 1)
  if (!encodedAttachmentId) return undefined
  try {
    const channelId = encodedChannel ? decodeURIComponent(encodedChannel) : undefined
    const attachmentId = decodeURIComponent(encodedAttachmentId)
    return attachmentId ? { channelId, attachmentId } : undefined
  } catch {
    return undefined
  }
}

export async function warmHtmlPreviewMemoryHeights(
  queryClient: QueryClient,
  accountId: string | null | undefined,
  options?: { store?: IDBObjectStore; isCurrent?: () => boolean },
): Promise<number> {
  if (!accountId) return 0
  const isCurrent = options?.isCurrent ?? (() => true)
  if (!isCurrent()) return 0
  const run = async (store: IDBObjectStore): Promise<number> => {
    const rawFences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
    if (rawFences !== undefined && !isPersistedChannelFences(rawFences)) return 0
    if (!isCurrent()) return 0
    const fences = rawFences
    const accountPrefix = `${PREFIX}${encodeURIComponent(accountId)}:`
    const entries = await new Promise<Array<{ attachmentId: string; height: number; savedAt: number }>>((resolve, reject) => {
      const result: Array<{ attachmentId: string; height: number; savedAt: number }> = []
      let scanned = 0
      const request = store.openCursor(IDBKeyRange.bound(accountPrefix, `${accountPrefix}\uffff`))
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) { resolve(result); return }
        scanned += 1
        const parsed = parseAccountEntryKey(cursor.key, accountPrefix)
        const record = parsed ? validStoredRecord(cursor.value) : undefined
        if (parsed && record) {
          const recordChannelValid = record.channelId === undefined || typeof record.channelId === "string"
          const channelsConsistent = parsed.channelId === record.channelId
          const effectiveChannel = parsed.channelId
          const fenced = Boolean(effectiveChannel && fences?.has(effectiveChannel))
          if (recordChannelValid && channelsConsistent && !fenced) {
            result.push({
              attachmentId: parsed.attachmentId,
              height: clampHtmlPreviewHeight(record.height),
              savedAt: record.savedAt,
            })
          }
        }
        if (scanned >= MAX_IDB_ENTRIES) { resolve(result); return }
        cursor.continue()
      }
    })
    if (!isCurrent()) return 0
    entries.sort((a, b) => a.savedAt - b.savedAt)
    for (const entry of entries) {
      writeHtmlPreviewMemoryHeight(queryClient, entry.attachmentId, entry.height)
    }
    return entries.length
  }
  try {
    return options?.store ? await run(options.store) : await cacheTransaction("readonly", run)
  } catch {
    return 0
  }
}

export async function clearHtmlPreviewHeightChannels(
  store: IDBObjectStore,
  accountId: string | null,
  channelIds: readonly string[],
): Promise<void> {
  invalidateHtmlPreviewHeightMemoryCache()
  await deleteIdbPrefixCacheChannels(
    store,
    CACHE_PREFIX,
    (key) => isHtmlPreviewHeightCacheKey(key, accountId),
    channelFromKey,
    channelIds,
  )
}

export function htmlPreviewHeightSizeBytes(value: unknown): number {
  if (!value || typeof value !== "object") return 0
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength
  } catch {
    return 0
  }
}
