import type { QueryClient } from "@tanstack/react-query"
import { promisifyRequest } from "idb-keyval"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import {
  channelFenceKey,
  isPersistedChannelFences,
  readPersistedAccountClaim,
} from "@/lib/persisted-account-identity"
import { isHtmlPreviewHeightCacheKey } from "@/lib/persisted-account-store"
import { cacheTransaction } from "@/lib/query-cache-store"
import {
  attachmentChannelIdFromUrl,
  capturePersistedPreviewOwner,
  createEpochScopedLruCache,
  deleteIdbPrefixCacheChannels,
  parseAccountAttachmentKey,
  previewRecordSizeBytes,
  pruneIdbPrefixCache,
  readCurrentPreviewOwner,
  samePersistedPreviewOwner,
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

const memoryCache = createEpochScopedLruCache<number>(MAX_MEMORY_ENTRIES)

function clampHtmlPreviewHeight(value: number): number {
  return Math.max(MIN_HTML_PREVIEW_HEIGHT, Math.min(MAX_HTML_PREVIEW_HEIGHT, Math.ceil(value)))
}

function keyFor(accountId: string, channelId: string, attachmentId: string): string {
  return `${PREFIX}${encodeURIComponent(accountId)}:${encodeURIComponent(channelId)}:${encodeURIComponent(attachmentId)}`
}

function channelFromKey(key: string): string | undefined {
  const match = /^alook:html-preview-height:v\d+:[^:]+:([^:]+):.+$/.exec(key)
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

registerAccountStorageResetListener(invalidateHtmlPreviewHeightMemoryCache)

export function readHtmlPreviewMemoryHeight(queryClient: QueryClient, attachmentId: string): number | undefined {
  return memoryCache.read(queryClient, attachmentId)
}

export function writeHtmlPreviewMemoryHeight(queryClient: QueryClient, attachmentId: string, height: number): number {
  const clamped = clampHtmlPreviewHeight(height)
  memoryCache.write(queryClient, attachmentId, clamped)
  return clamped
}

function parseStoredRecord(
  value: unknown,
  owner: HtmlPreviewHeightOwner,
  expectedChannelId: string,
): StoredHtmlPreviewHeight | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Partial<StoredHtmlPreviewHeight>
  if (
    record.version !== 1
    || record.channelId !== expectedChannelId
    || !record.owner
    || !samePersistedPreviewOwner(record.owner, owner)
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

export const captureHtmlPreviewHeightOwner = capturePersistedPreviewOwner

export async function readHtmlPreviewHeight(
  owner: HtmlPreviewHeightOwner,
  attachmentId: string,
  url: string,
): Promise<number | null> {
  const expectedChannelId = attachmentChannelIdFromUrl(url)
  if (!expectedChannelId || expectedChannelId !== owner.channelId) return null
  try {
    return await cacheTransaction("readonly", async (store) => {
      const current = await readCurrentPreviewOwner(store, owner.id, expectedChannelId)
      if (!current || !samePersistedPreviewOwner(current, owner)) return null
      const raw = await promisifyRequest<unknown>(store.get(keyFor(owner.id, expectedChannelId, attachmentId)))
      const record = parseStoredRecord(raw, current, expectedChannelId)
      return record ? clampHtmlPreviewHeight(record.height) : null
    })
  } catch {
    return null
  }
}

export async function saveHtmlPreviewHeight(
  owner: HtmlPreviewHeightOwner,
  attachmentId: string,
  url: string,
  height: number,
): Promise<boolean> {
  if (!Number.isFinite(height) || height <= 0) return false
  const channelId = attachmentChannelIdFromUrl(url)
  if (!channelId || channelId !== owner.channelId) return false
  const clamped = clampHtmlPreviewHeight(height)
  try {
    return await cacheTransaction("readwrite", async (store) => {
      const current = await readCurrentPreviewOwner(store, owner.id, channelId)
      if (!current || !samePersistedPreviewOwner(current, owner)) return false
      const key = keyFor(owner.id, channelId, attachmentId)
      const row: StoredHtmlPreviewHeight = {
        version: 1,
        owner: current,
        height: clamped,
        channelId,
        savedAt: Date.now(),
      }
      store.put(row, key)
      await pruneIdbPrefixCache(store, CACHE_PREFIX, isHtmlPreviewHeightCacheKey, MAX_IDB_ENTRIES, key)
      return true
    })
  } catch {
    return false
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
    const claim = await readPersistedAccountClaim(store)
    if (!claim || claim.id !== accountId || !isCurrent()) return 0
    const fences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
    if (!isPersistedChannelFences(fences) || !isCurrent()) return 0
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
        const parsed = parseAccountAttachmentKey(cursor.key, accountPrefix)
        if (parsed?.channelId) {
          const fence = fences.get(parsed.channelId)
          if (!fence?.deleted) {
            const expectedOwner: HtmlPreviewHeightOwner = {
              id: claim.id,
              version: claim.version,
              device: claim.device,
              account: claim.account,
              scope: claim.scope,
              channelId: parsed.channelId,
              channelEpoch: fence?.epoch,
            }
            const record = parseStoredRecord(cursor.value, expectedOwner, parsed.channelId)
            if (record) {
              result.push({
                attachmentId: parsed.attachmentId,
                height: clampHtmlPreviewHeight(record.height),
                savedAt: record.savedAt,
              })
            }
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

export const htmlPreviewHeightSizeBytes = previewRecordSizeBytes
