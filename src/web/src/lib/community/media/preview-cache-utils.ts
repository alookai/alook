const cacheTextEncoder = new TextEncoder()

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
