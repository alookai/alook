import type { QueryClient } from "@tanstack/react-query"
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
import { promisifyRequest } from "idb-keyval"
import {
  channelFenceKey,
  isPersistedChannelFences,
  readPersistedAccountClaim,
  type AccountIdentityRecord,
} from "@/lib/persisted-account-identity"
import { isGenUiSourceCacheKey } from "@/lib/persisted-account-store"
import { cacheTransaction } from "@/lib/query-cache-store"
import {
  attachmentChannelIdFromUrl,
  createEpochScopedLruCache,
  deleteIdbPrefixCacheChannels,
  parseAccountAttachmentKey,
  previewRecordSizeBytes,
  pruneIdbPrefixCache,
} from "./preview-cache-utils"
export { isGenUiSourceCacheKey }

const CACHE_PREFIX = "alook:genui-source:"
const VERSION_PREFIX = `${CACHE_PREFIX}v1:`
const MAX_MEMORY_ENTRIES = 128
const MAX_IDB_ENTRIES = 64
const CHANNEL_PATTERN = /^alook:genui-source:v\d+:[^:]+:([^:]+):.+$/
const textEncoder = new TextEncoder()

export type GenUiSourceOwner = Pick<AccountIdentityRecord, "id" | "version" | "device" | "account" | "scope"> & {
  channelId: string
  channelEpoch: string | undefined
}

type StoredGenUiSource = {
  version: 1
  owner: GenUiSourceOwner
  source: string
  channelId: string
  savedAt: number
}

const memoryCache = createEpochScopedLruCache<string>(MAX_MEMORY_ENTRIES)

function isValidGenUiSource(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && textEncoder.encode(value).byteLength <= MAX_GENUI_BYTES
}

function sameOwner(a: GenUiSourceOwner, b: GenUiSourceOwner): boolean {
  return a.id === b.id
    && a.version === b.version
    && a.device === b.device
    && a.account === b.account
    && a.scope === b.scope
    && a.channelId === b.channelId
    && a.channelEpoch === b.channelEpoch
}

function keyFor(accountId: string, channelId: string, attachmentId: string): string {
  return `${VERSION_PREFIX}${encodeURIComponent(accountId)}:${encodeURIComponent(channelId)}:${encodeURIComponent(attachmentId)}`
}

function channelFromKey(key: string): string | undefined {
  const match = CHANNEL_PATTERN.exec(key)
  if (!match || !match[1]) return undefined
  try {
    return decodeURIComponent(match[1])
  } catch {
    return undefined
  }
}

function parseStoredGenUiSource(
  value: unknown,
  owner: GenUiSourceOwner,
  expectedChannelId: string,
): StoredGenUiSource | undefined {
  if (!value || typeof value !== "object") return undefined
  const row = value as Partial<StoredGenUiSource>
  if (
    row.version !== 1
    || row.channelId !== expectedChannelId
    || !row.owner
    || !sameOwner(row.owner, owner)
    || !isValidGenUiSource(row.source)
    || typeof row.savedAt !== "number"
    || !Number.isFinite(row.savedAt)
    || row.savedAt < 0
  ) {
    return undefined
  }
  return row as StoredGenUiSource
}

async function currentOwner(
  store: IDBObjectStore,
  accountId: string,
  channelId: string,
): Promise<GenUiSourceOwner | null> {
  const claim = await readPersistedAccountClaim(store)
  if (!claim || claim.id !== accountId) return null
  const fences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
  if (!isPersistedChannelFences(fences) || fences.get(channelId)?.deleted) return null
  return {
    id: claim.id,
    version: claim.version,
    device: claim.device,
    account: claim.account,
    scope: claim.scope,
    channelId,
    channelEpoch: fences.get(channelId)?.epoch,
  }
}

export function invalidateGenUiSourceMemoryCache(): void {
  memoryCache.invalidate()
}

export function readGenUiMemorySource(queryClient: QueryClient, attachmentId: string): string | undefined {
  return memoryCache.read(queryClient, attachmentId)
}

export function writeGenUiMemorySource(queryClient: QueryClient, attachmentId: string, source: string): void {
  if (!isValidGenUiSource(source)) return
  memoryCache.write(queryClient, attachmentId, source)
}

export async function captureGenUiSourceOwner(
  accountId: string | null | undefined,
  url: string,
): Promise<GenUiSourceOwner | null> {
  if (!accountId) return null
  const channelId = attachmentChannelIdFromUrl(url)
  if (!channelId) return null
  try {
    return await cacheTransaction("readonly", (store) => currentOwner(store, accountId, channelId))
  } catch {
    return null
  }
}

export async function readGenUiSource(
  owner: GenUiSourceOwner,
  attachmentId: string,
  url: string,
): Promise<string | null> {
  const channelId = attachmentChannelIdFromUrl(url)
  if (!channelId || channelId !== owner.channelId) return null
  try {
    return await cacheTransaction("readonly", async (store) => {
      const current = await currentOwner(store, owner.id, channelId)
      if (!current || !sameOwner(current, owner)) return null
      const raw = await promisifyRequest<unknown>(store.get(keyFor(owner.id, channelId, attachmentId)))
      const row = parseStoredGenUiSource(raw, current, channelId)
      return row ? row.source : null
    })
  } catch {
    return null
  }
}

export async function saveGenUiSource(
  owner: GenUiSourceOwner,
  attachmentId: string,
  url: string,
  source: string,
): Promise<boolean> {
  if (!isValidGenUiSource(source)) return false
  const channelId = attachmentChannelIdFromUrl(url)
  if (!channelId || channelId !== owner.channelId) return false
  try {
    return await cacheTransaction("readwrite", async (store) => {
      const current = await currentOwner(store, owner.id, channelId)
      if (!current || !sameOwner(current, owner)) return false
      const key = keyFor(owner.id, channelId, attachmentId)
      const row: StoredGenUiSource = {
        version: 1,
        owner: current,
        source,
        channelId,
        savedAt: Date.now(),
      }
      store.put(row, key)
      await pruneIdbPrefixCache(store, CACHE_PREFIX, isGenUiSourceCacheKey, MAX_IDB_ENTRIES, key)
      return true
    })
  } catch {
    return false
  }
}

export async function warmGenUiMemorySources(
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
    const accountPrefix = `${VERSION_PREFIX}${encodeURIComponent(accountId)}:`
    const entries = await new Promise<Array<{ attachmentId: string; source: string; savedAt: number }>>((resolve, reject) => {
      const result: Array<{ attachmentId: string; source: string; savedAt: number }> = []
      let scanned = 0
      const request = store.openCursor(IDBKeyRange.bound(accountPrefix, `${accountPrefix}\uffff`))
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) { resolve(result); return }
        scanned += 1
        const parsedKey = parseAccountAttachmentKey(cursor.key, accountPrefix)
        if (parsedKey?.channelId) {
          const fence = fences.get(parsedKey.channelId)
          if (!fence?.deleted) {
            const expectedOwner: GenUiSourceOwner = {
              id: claim.id,
              version: claim.version,
              device: claim.device,
              account: claim.account,
              scope: claim.scope,
              channelId: parsedKey.channelId,
              channelEpoch: fence?.epoch,
            }
            const row = parseStoredGenUiSource(cursor.value, expectedOwner, parsedKey.channelId)
            if (row) {
              result.push({ attachmentId: parsedKey.attachmentId, source: row.source, savedAt: row.savedAt })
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
      memoryCache.write(queryClient, entry.attachmentId, entry.source)
    }
    return entries.length
  }
  try {
    return options?.store ? await run(options.store) : await cacheTransaction("readonly", run)
  } catch {
    return 0
  }
}

export async function clearGenUiSourceChannels(
  store: IDBObjectStore,
  accountId: string | null,
  channelIds: readonly string[],
): Promise<void> {
  memoryCache.invalidate()
  await deleteIdbPrefixCacheChannels(
    store,
    CACHE_PREFIX,
    (key) => isGenUiSourceCacheKey(key, accountId),
    channelFromKey,
    channelIds,
  )
}

export const genUiSourceSizeBytes = previewRecordSizeBytes
