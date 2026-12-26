import { canonicalMediaAttachmentUrl } from "@alook/shared/constants/community"
import { promisifyRequest } from "idb-keyval"
import {
  channelFenceKey,
  isPersistedChannelFences,
  readPersistedAccountClaim,
  type AccountIdentityRecord,
} from "@/lib/persisted-account-identity"
import { cacheTransaction } from "@/lib/query-cache-store"

const cacheTextEncoder = new TextEncoder()

export type PersistedPreviewOwner = Pick<AccountIdentityRecord, "id" | "version" | "device" | "account" | "scope"> & {
  channelId: string
  channelEpoch: string | undefined
}

export function samePersistedPreviewOwner(a: PersistedPreviewOwner, b: PersistedPreviewOwner): boolean {
  return a.id === b.id
    && a.version === b.version
    && a.device === b.device
    && a.account === b.account
    && a.scope === b.scope
    && a.channelId === b.channelId
    && a.channelEpoch === b.channelEpoch
}

export async function readCurrentPreviewOwner(
  store: IDBObjectStore,
  accountId: string,
  channelId: string,
): Promise<PersistedPreviewOwner | null> {
  if (!channelId) return null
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

export async function capturePersistedPreviewOwner(
  accountId: string | null | undefined,
  url: string,
): Promise<PersistedPreviewOwner | null> {
  if (!accountId) return null
  const channelId = attachmentChannelIdFromUrl(url)
  if (!channelId) return null
  try {
    return await cacheTransaction("readonly", (store) => readCurrentPreviewOwner(store, accountId, channelId))
  } catch {
    return null
  }
}

export function attachmentChannelIdFromUrl(url: string): string | undefined {
  if (url.length > 4096) return undefined
  const canonical = canonicalMediaAttachmentUrl(url)
  try {
    const parsed = new URL(canonical, "https://alook.invalid")
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined
    const match = /^\/api\/community\/channels\/([^/]+)\/attachments\/[^/]+$/.exec(parsed.pathname)
    return match ? decodeURIComponent(match[1]!) : undefined
  } catch {
    return undefined
  }
}

export function createEpochScopedLruCache<T>(maxEntries: number) {
  const caches = new WeakMap<object, { epoch: number; entries: Map<string, T> }>()
  let epoch = 0
  const mapFor = (scope: object) => {
    const existing = caches.get(scope)
    if (existing && existing.epoch === epoch) return existing.entries
    const entries = new Map<string, T>()
    caches.set(scope, { epoch, entries })
    return entries
  }
  return {
    invalidate() {
      epoch += 1
    },
    read(scope: object, key: string): T | undefined {
      const map = mapFor(scope)
      const value = map.get(key)
      if (value === undefined) return undefined
      map.delete(key)
      map.set(key, value)
      return value
    },
    write(scope: object, key: string, value: T): void {
      const map = mapFor(scope)
      map.delete(key)
      map.set(key, value)
      if (map.size > maxEntries) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
    },
    delete(scope: object, key: string): void {
      const existing = caches.get(scope)
      if (existing && existing.epoch === epoch) existing.entries.delete(key)
    },
  }
}

export async function pruneIdbPrefixCache(
  store: IDBObjectStore,
  cachePrefix: string,
  isCacheKey: (key: IDBValidKey) => boolean,
  maxEntries: number,
  keepKey: string,
  maxTotalBytes?: { limit: number; sizeOf: (value: unknown) => number },
): Promise<void> {
  const range = IDBKeyRange.bound(cachePrefix, `${cachePrefix}\uffff`)
  if (!maxTotalBytes) {
    const count = await promisifyRequest<number>(store.count(range))
    if (count <= maxEntries) return
  }
  const entries = await new Promise<Array<{ key: IDBValidKey; time: number; bytes: number }>>((resolve, reject) => {
    const result: Array<{ key: IDBValidKey; time: number; bytes: number }> = []
    const request = store.openCursor(range)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve(result); return }
      if (isCacheKey(cursor.key)) {
        const value = cursor.value as { savedAt?: unknown } | null
        const bytes = maxTotalBytes ? maxTotalBytes.sizeOf(cursor.value) : 0
        result.push({ key: cursor.key, time: typeof value?.savedAt === "number" ? value.savedAt : 0, bytes })
      }
      cursor.continue()
    }
  })
  let totalBytes = maxTotalBytes ? entries.reduce((sum, entry) => sum + entry.bytes, 0) : 0
  if (entries.length <= maxEntries && (!maxTotalBytes || totalBytes <= maxTotalBytes.limit)) return
  entries.sort((a, b) => a.time - b.time || (a.key === keepKey ? 1 : b.key === keepKey ? -1 : 0))
  let remaining = entries.length
  for (const entry of entries) {
    if (remaining <= maxEntries && (!maxTotalBytes || totalBytes <= maxTotalBytes.limit)) break
    if (entry.key === keepKey && remaining > 1) continue
    store.delete(entry.key)
    remaining -= 1
    totalBytes -= entry.bytes
  }
}

export async function deleteIdbPrefixCacheChannels(
  store: IDBObjectStore,
  cachePrefix: string,
  isCacheKey: (key: IDBValidKey) => boolean,
  channelFromKey: (key: string) => string | undefined,
  channelIds: readonly string[],
): Promise<void> {
  const channels = new Set(channelIds)
  await new Promise<void>((resolve, reject) => {
    const request = store.openKeyCursor(IDBKeyRange.bound(cachePrefix, `${cachePrefix}\uffff`))
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve(); return }
      if (typeof cursor.key === "string" && isCacheKey(cursor.key)) {
        const channel = channelFromKey(cursor.key)
        if (channel && channels.has(channel)) store.delete(cursor.primaryKey)
      }
      cursor.continue()
    }
  })
}

export function previewRecordSizeBytes(value: unknown): number {
  if (!value || typeof value !== "object") return 0
  try {
    return cacheTextEncoder.encode(JSON.stringify(value)).byteLength
  } catch {
    return 0
  }
}

export function isValidStoredPreviewBase(
  value: unknown,
  owner: PersistedPreviewOwner,
  expectedChannelId: string,
): value is { version: 1; owner: PersistedPreviewOwner; channelId: string; savedAt: number } {
  if (!value || typeof value !== "object") return false
  const row = value as Partial<{ version: unknown; owner: PersistedPreviewOwner; channelId: unknown; savedAt: unknown }>
  return (
    row.version === 1
    && row.channelId === expectedChannelId
    && Boolean(row.owner)
    && samePersistedPreviewOwner(row.owner!, owner)
    && typeof row.savedAt === "number"
    && Number.isFinite(row.savedAt)
    && row.savedAt >= 0
  )
}

export function parseAccountAttachmentKey(
  key: IDBValidKey,
  accountPrefix: string,
): { channelId: string | undefined; attachmentId: string } | undefined {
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
