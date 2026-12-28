import { promisifyRequest } from "idb-keyval"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import {
  channelFenceKey,
  isPersistedChannelFences,
  readPersistedAccountClaim,
} from "@/lib/persisted-account-identity"
import { cacheTransaction } from "@/lib/query-cache-store"
import {
  attachmentChannelIdFromUrl,
  capturePersistedPreviewOwner,
  createEpochScopedLruCache,
  deleteIdbPrefixCacheChannels,
  isValidStoredPreviewBase,
  parseAccountAttachmentKey,
  pruneIdbPrefixCache,
  readCurrentPreviewOwner,
  samePersistedPreviewOwner,
  type PersistedPreviewOwner,
} from "./preview-cache-utils"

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

async function readEligiblePreviewOwner(
  store: IDBObjectStore,
  owner: PersistedPreviewOwner,
  url: string,
): Promise<PersistedPreviewOwner | null> {
  const channelId = attachmentChannelIdFromUrl(url)
  if (!channelId || channelId !== owner.channelId) return null
  const current = await readCurrentPreviewOwner(store, owner.id, channelId)
  return current && samePersistedPreviewOwner(current, owner) ? current : null
}

export function createAttachmentChannelPreviewCache<TValue, TKey extends string>(config: {
  cachePrefix: string
  versionPrefix: string
  valueField: TKey
  maxMemoryEntries: number
  maxIdbEntries: number
  maxTotalBytes?: { limit: number; sizeOf: (value: unknown) => number }
  isCacheKey: (key: IDBValidKey, accountId?: string | null) => boolean
  isValidValue: (value: unknown) => value is TValue
  normalizeValue?: (value: TValue) => TValue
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
  const normalize = (value: TValue): TValue => (config.normalizeValue ? config.normalizeValue(value) : value)
  const parseRecord = (
    value: unknown,
    owner: PersistedPreviewOwner,
    expectedChannelId: string,
  ): { value: TValue; savedAt: number } | undefined => {
    if (!isValidStoredPreviewBase(value, owner, expectedChannelId)) return undefined
    const raw = (value as Record<string, unknown>)[config.valueField]
    if (!config.isValidValue(raw)) return undefined
    return { value: normalize(raw), savedAt: value.savedAt }
  }
  const buildRecord = (owner: PersistedPreviewOwner, channelId: string, value: TValue, savedAt: number) => ({
    version: 1 as const,
    owner,
    [config.valueField]: value,
    channelId,
    savedAt,
  })
  const invalidateMemory = () => { memoryCache.invalidate() }
  registerAccountStorageResetListener(invalidateMemory)

  const readMemory = (scope: object, attachmentId: string): TValue | undefined =>
    memoryCache.read(scope, attachmentId)

  const writeMemory = (scope: object, attachmentId: string, value: TValue): void => {
    if (!config.isValidValue(value)) return
    memoryCache.write(scope, attachmentId, normalize(value))
  }

  const read = async (owner: PersistedPreviewOwner, attachmentId: string, url: string): Promise<TValue | null> => {
    const precheckChannel = attachmentChannelIdFromUrl(url)
    if (!precheckChannel || precheckChannel !== owner.channelId) return null
    try {
      return await cacheTransaction("readonly", async (store) => {
        const current = await readEligiblePreviewOwner(store, owner, url)
        if (!current) return null
        const raw = await promisifyRequest<unknown>(store.get(keyFor(owner.id, current.channelId, attachmentId)))
        return parseRecord(raw, current, current.channelId)?.value ?? null
      })
    } catch {
      return null
    }
  }

  const save = async (owner: PersistedPreviewOwner, attachmentId: string, url: string, value: TValue): Promise<boolean> => {
    if (!config.isValidValue(value)) return false
    const precheckChannel = attachmentChannelIdFromUrl(url)
    if (!precheckChannel || precheckChannel !== owner.channelId) return false
    const normalized = normalize(value)
    try {
      return await cacheTransaction("readwrite", async (store) => {
        const current = await readEligiblePreviewOwner(store, owner, url)
        if (!current) return false
        const key = keyFor(owner.id, current.channelId, attachmentId)
        store.put(buildRecord(current, current.channelId, normalized, Date.now()), key)
        await pruneIdbPrefixCache(
          store,
          config.cachePrefix,
          config.isCacheKey,
          config.maxIdbEntries,
          key,
          config.maxTotalBytes,
        )
        return true
      })
    } catch {
      return false
    }
  }

  const load = async (
    scope: object,
    accountId: string | null | undefined,
    attachmentId: string,
    url: string,
    fetcher: () => Promise<TValue>,
    assertCurrent: () => void,
  ): Promise<TValue> => {
    assertCurrent()
    const persistedOwner = await capturePersistedPreviewOwner(accountId, url)
    assertCurrent()
    if (persistedOwner) {
      const persisted = await read(persistedOwner, attachmentId, url)
      assertCurrent()
      if (persisted !== null) {
        writeMemory(scope, attachmentId, persisted)
        return persisted
      }
    }
    const fetched = await fetcher()
    assertCurrent()
    writeMemory(scope, attachmentId, fetched)
    if (persistedOwner) {
      void save(persistedOwner, attachmentId, url, fetched)
    }
    return fetched
  }

  const warm = (
    scope: object,
    accountId: string | null | undefined,
    options?: { store?: IDBObjectStore; isCurrent?: () => boolean },
  ): Promise<number> => warmScopedPreviewCache({
    accountId,
    versionPrefix: config.versionPrefix,
    maxEntries: config.maxIdbEntries,
    options,
    parseCursorEntry(key, value, accountPrefix, ownerForChannel) {
      const parsed = parseAccountAttachmentKey(key, accountPrefix)
      if (!parsed?.channelId) return undefined
      const expectedOwner = ownerForChannel(parsed.channelId)
      if (!expectedOwner) return undefined
      const record = parseRecord(value, expectedOwner, parsed.channelId)
      return record ? { attachmentId: parsed.attachmentId, value: record.value, savedAt: record.savedAt } : undefined
    },
    applyEntry(entry) {
      memoryCache.write(scope, entry.attachmentId, entry.value)
    },
  })

  const clearChannels = async (store: IDBObjectStore, accountId: string | null, channelIds: readonly string[]): Promise<void> => {
    invalidateMemory()
    await deleteIdbPrefixCacheChannels(
      store,
      config.cachePrefix,
      (key) => config.isCacheKey(key, accountId),
      channelFromKey,
      channelIds,
    )
  }

  return { memoryCache, invalidateMemory, readMemory, writeMemory, read, save, load, warm, clearChannels }
}
