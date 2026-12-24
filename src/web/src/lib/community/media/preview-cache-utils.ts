import { promisifyRequest } from "idb-keyval"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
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
  try {
    const parsed = new URL(url, "https://alook.invalid")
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
): Promise<void> {
  const entries = await new Promise<Array<{ key: IDBValidKey; time: number }>>((resolve, reject) => {
    const result: Array<{ key: IDBValidKey; time: number }> = []
    const request = store.openCursor(IDBKeyRange.bound(cachePrefix, `${cachePrefix}\uffff`))
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve(result); return }
      if (isCacheKey(cursor.key)) {
        const value = cursor.value as { savedAt?: unknown } | null
        result.push({ key: cursor.key, time: typeof value?.savedAt === "number" ? value.savedAt : 0 })
      }
      cursor.continue()
    }
  })
  if (entries.length > maxEntries) {
    entries.sort((a, b) => a.time - b.time || (a.key === keepKey ? 1 : b.key === keepKey ? -1 : 0))
    for (const entry of entries.slice(0, entries.length - maxEntries)) store.delete(entry.key)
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

function parseAccountAttachmentKey(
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

export async function warmScopedPreviewCache<TEntry extends { savedAt: number }>(config: {
  accountId: string | null | undefined
  versionPrefix: string
  maxEntries: number
  options?: { store?: IDBObjectStore; isCurrent?: () => boolean }
  parseCursorEntry: (
    key: IDBValidKey,
    value: unknown,
    accountPrefix: string,
    ownerForChannel: (channelId: string) => PersistedPreviewOwner | null,
  ) => TEntry | undefined
  applyEntry: (entry: TEntry) => void
}): Promise<number> {
  if (!config.accountId) return 0
  const isCurrent = config.options?.isCurrent ?? (() => true)
  if (!isCurrent()) return 0
  const accountId = config.accountId
  const run = async (store: IDBObjectStore): Promise<number> => {
    const claim = await readPersistedAccountClaim(store)
    if (!claim || claim.id !== accountId || !isCurrent()) return 0
    const fences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
    if (!isPersistedChannelFences(fences) || !isCurrent()) return 0
    const accountPrefix = `${config.versionPrefix}${encodeURIComponent(accountId)}:`
    const ownerForChannel = (channelId: string): PersistedPreviewOwner | null => {
      const fence = fences.get(channelId)
      if (fence?.deleted) return null
      return {
        id: claim.id,
        version: claim.version,
        device: claim.device,
        account: claim.account,
        scope: claim.scope,
        channelId,
        channelEpoch: fence?.epoch,
      }
    }
    const entries = await new Promise<TEntry[]>((resolve, reject) => {
      const result: TEntry[] = []
      let scanned = 0
      const request = store.openCursor(IDBKeyRange.bound(accountPrefix, `${accountPrefix}\uffff`))
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) { resolve(result); return }
        scanned += 1
        const entry = config.parseCursorEntry(cursor.key, cursor.value, accountPrefix, ownerForChannel)
        if (entry) result.push(entry)
        if (scanned >= config.maxEntries) { resolve(result); return }
        cursor.continue()
      }
    })
    if (!isCurrent()) return 0
    entries.sort((a, b) => a.savedAt - b.savedAt)
    for (const entry of entries) config.applyEntry(entry)
    return entries.length
  }
  try {
    return config.options?.store ? await run(config.options.store) : await cacheTransaction("readonly", run)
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

export function createAttachmentChannelPreviewCache<TValue>(config: {
  cachePrefix: string
  versionPrefix: string
  maxMemoryEntries: number
  maxIdbEntries: number
  isCacheKey: (key: IDBValidKey, accountId?: string | null) => boolean
  parseRecord: (
    value: unknown,
    owner: PersistedPreviewOwner,
    expectedChannelId: string,
  ) => { value: TValue; savedAt: number } | undefined
  buildRecord: (owner: PersistedPreviewOwner, channelId: string, value: TValue, savedAt: number) => unknown
}) {
  const memoryCache = createEpochScopedLruCache<TValue>(config.maxMemoryEntries)
  const channelPattern = new RegExp(`^${config.cachePrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}v\\d+:[^:]+:([^:]+):.+$`)
  const keyFor = (accountId: string, channelId: string, attachmentId: string) =>
    `${config.versionPrefix}${encodeURIComponent(accountId)}:${encodeURIComponent(channelId)}:${encodeURIComponent(attachmentId)}`
  const channelFromKey = (key: string): string | undefined => {
    const match = channelPattern.exec(key)
    if (!match?.[1]) return undefined
    try { return decodeURIComponent(match[1]) } catch { return undefined }
  }
  const invalidateMemory = () => { memoryCache.invalidate() }
  registerAccountStorageResetListener(invalidateMemory)

  return {
    memoryCache,
    invalidateMemory,
    async read(owner: PersistedPreviewOwner, attachmentId: string, url: string): Promise<TValue | null> {
      const channelId = attachmentChannelIdFromUrl(url)
      if (!channelId || channelId !== owner.channelId) return null
      try {
        return await cacheTransaction("readonly", async (store) => {
          const current = await readCurrentPreviewOwner(store, owner.id, channelId)
          if (!current || !samePersistedPreviewOwner(current, owner)) return null
          const raw = await promisifyRequest<unknown>(store.get(keyFor(owner.id, channelId, attachmentId)))
          return config.parseRecord(raw, current, channelId)?.value ?? null
        })
      } catch {
        return null
      }
    },
    async save(owner: PersistedPreviewOwner, attachmentId: string, url: string, value: TValue): Promise<boolean> {
      const channelId = attachmentChannelIdFromUrl(url)
      if (!channelId || channelId !== owner.channelId) return false
      try {
        return await cacheTransaction("readwrite", async (store) => {
          const current = await readCurrentPreviewOwner(store, owner.id, channelId)
          if (!current || !samePersistedPreviewOwner(current, owner)) return false
          const key = keyFor(owner.id, channelId, attachmentId)
          store.put(config.buildRecord(current, channelId, value, Date.now()), key)
          await pruneIdbPrefixCache(store, config.cachePrefix, config.isCacheKey, config.maxIdbEntries, key)
          return true
        })
      } catch {
        return false
      }
    },
    warm(
      scope: object,
      accountId: string | null | undefined,
      options?: { store?: IDBObjectStore; isCurrent?: () => boolean },
    ): Promise<number> {
      return warmScopedPreviewCache({
        accountId,
        versionPrefix: config.versionPrefix,
        maxEntries: config.maxIdbEntries,
        options,
        parseCursorEntry(key, value, accountPrefix, ownerForChannel) {
          const parsed = parseAccountAttachmentKey(key, accountPrefix)
          if (!parsed?.channelId) return undefined
          const expectedOwner = ownerForChannel(parsed.channelId)
          if (!expectedOwner) return undefined
          const record = config.parseRecord(value, expectedOwner, parsed.channelId)
          return record ? { attachmentId: parsed.attachmentId, value: record.value, savedAt: record.savedAt } : undefined
        },
        applyEntry(entry) {
          memoryCache.write(scope, entry.attachmentId, entry.value)
        },
      })
    },
    async clearChannels(store: IDBObjectStore, accountId: string | null, channelIds: readonly string[]): Promise<void> {
      invalidateMemory()
      await deleteIdbPrefixCacheChannels(
        store,
        config.cachePrefix,
        (key) => config.isCacheKey(key, accountId),
        channelFromKey,
        channelIds,
      )
    },
  }
}
