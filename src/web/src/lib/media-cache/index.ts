import { parseMediaEdgePath } from "@alook/shared/constants/community"
import { getClientPlatform } from "@alook/shared/mode"
import { retainBlobUrl, scheduleBlobUrlRevoke } from "@/lib/community/media/blob-url-lease"

export type MediaCacheCategory = "media" | "theme-assets"
export const THEME_ASSETS_ACCOUNT_ID = "__theme-assets__"

const DB_NAME = "alook-media-cache-v1"
const STORE_NAME = "entries"
const LAST_ACCESSED_INDEX = "by_lastAccessedAt"
const ACCOUNT_INDEX = "by_accountId"
const TOUCH_THROTTLE_MS = 60_000
const MB = 1024 * 1024

export interface MediaCacheLimits {
  maxTotalBytes: number
  maxEntries: number
  maxEntryBytes: number
  maxPoolUrls: number
  maxPoolBytes: number
}

interface MediaCacheEntry {
  key: string
  accountId: string
  category?: MediaCacheCategory
  url: string
  data?: ArrayBuffer
  blob?: Blob
  contentType: string
  size: number
  lastAccessedAt: number
}

const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"])
const ATTACHMENT_PATH_RE = /^\/api\/community\/channels\/[^/]+\/attachments\/[^/]+(?:\/thumbnail)?$/
const VERSIONED_MEDIA_PATH_RE =
  /^\/api\/community\/(?:(?:users|bots)\/[^/]+\/avatar|servers\/[^/]+\/icon|memes\/builtin\/[^/]+)$/
const PAGE_ASSET_PATH_RE = /^\/api\/community\/pages\/[^/]+\/assets\/[^/]+$/
const THEME_ASSET_PATH_RE =
  /^\/api\/public\/theme-packs\/assets\/[a-z0-9][a-z0-9_-]{0,63}\/[a-f0-9]{16}\.(?:webp|png|avif)$/
const NON_CACHEABLE_DIRECTIVE_RE = /(?:^|,)\s*(?:no-store|no-cache)\b/i

function resolveEntryCategory(entry: Pick<MediaCacheEntry, "category" | "url">): MediaCacheCategory {
  if (entry.category === "theme-assets" || entry.category === "media") return entry.category
  return THEME_ASSET_PATH_RE.test(entry.url) ? "theme-assets" : "media"
}

let dbPromise: Promise<IDBDatabase | null> | null = null
const pendingTouches = new Set<string>()

function currentOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin ? window.location.origin : "https://alook.ai"
}

function getLimits(): MediaCacheLimits {
  return getClientPlatform() === "mobile"
    ? { maxTotalBytes: 50 * MB, maxEntries: 800, maxEntryBytes: 4 * MB, maxPoolUrls: 80, maxPoolBytes: 12 * MB }
    : { maxTotalBytes: 150 * MB, maxEntries: 2_000, maxEntryBytes: 8 * MB, maxPoolUrls: 200, maxPoolBytes: 32 * MB }
}

function canonicalizeUrl(rawUrl: string, origin = currentOrigin()): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed, origin)
  } catch {
    return null
  }
  if (parsed.origin !== origin) return null
  const edge = parseMediaEdgePath(parsed.pathname)
  if (edge) {
    const base = `/api/community/channels/${edge.channelId}/attachments/${edge.attachmentId}`
    return edge.kind === "thumb" ? `${base}/thumbnail` : base
  }
  if (ATTACHMENT_PATH_RE.test(parsed.pathname)) {
    const purpose = parsed.searchParams.get("purpose")
    const preview = parsed.searchParams.get("preview")
    return purpose === "external_send" || preview === "html" ? null : parsed.pathname
  }
  if (VERSIONED_MEDIA_PATH_RE.test(parsed.pathname)) {
    const version = parsed.searchParams.get("v")?.trim()
    return version ? `${parsed.pathname}?v=${encodeURIComponent(version)}` : null
  }
  if (PAGE_ASSET_PATH_RE.test(parsed.pathname)) return parsed.pathname
  return THEME_ASSET_PATH_RE.test(parsed.pathname) ? parsed.pathname : null
}

function entryKey(accountId: string, canonicalUrl: string): string {
  return `${encodeURIComponent(accountId)}:${canonicalUrl}`
}

function validateImageResponse(response: Response, maxEntryBytes: number): string | null {
  if (response.status !== 200) return null
  if (NON_CACHEABLE_DIRECTIVE_RE.test(response.headers.get("Cache-Control") ?? "")) return null
  const contentType = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (!SAFE_IMAGE_MIMES.has(contentType)) return null
  const rawLength = response.headers.get("Content-Length")
  if (rawLength !== null) {
    const parsedLength = Number(rawLength)
    if (Number.isFinite(parsedLength) && (parsedLength <= 0 || parsedLength > maxEntryBytes)) return null
  }
  return contentType
}

function isQuotaError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "name" in error && error.name === "QuotaExceededError")
}

function entryToBlob(raw: MediaCacheEntry | undefined): Blob | null {
  if (!raw) return null
  if (raw.data instanceof ArrayBuffer && raw.data.byteLength > 0) {
    return new Blob([raw.data], { type: raw.contentType })
  }
  if (raw.blob instanceof Blob && raw.blob.size > 0) return raw.blob
  return null
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = (event) => {
      event.preventDefault?.()
      reject(request.error ?? new DOMException("IndexedDB error", "UnknownError"))
    }
  })
}

function walkCursor<C extends IDBCursor>(request: IDBRequest<C | null>, visit: (cursor: C) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    request.onerror = (event) => {
      event.preventDefault?.()
      reject(request.error ?? new DOMException("IndexedDB cursor error", "UnknownError"))
    }
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return resolve()
      try {
        visit(cursor)
        cursor.continue()
      } catch (error) {
        reject(error)
      }
    }
  })
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null)
  if (dbPromise) return dbPromise
  let opened: Promise<IDBDatabase | null>
  try {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name)
      const store = db.createObjectStore(STORE_NAME, { keyPath: "key" })
      store.createIndex(LAST_ACCESSED_INDEX, "lastAccessedAt", { unique: false })
      store.createIndex(ACCOUNT_INDEX, "accountId", { unique: false })
    }
    opened = idbRequest(request).then(
      (db) => {
        const reset = () => {
          if (dbPromise === opened) dbPromise = null
        }
        db.onerror = (event) => {
          event.preventDefault?.()
        }
        db.onclose = reset
        db.onversionchange = () => {
          reset()
          try { db.close() } catch {}
        }
        return db
      },
      () => {
        if (dbPromise === opened) dbPromise = null
        return null
      },
    )
  } catch {
    return Promise.resolve(null)
  }
  dbPromise = opened
  return opened
}

async function runTx<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => Promise<T>,
  propagateQuotaError = false,
): Promise<T | null> {
  try {
    const db = await openDb()
    if (!db) return null
    const tx = db.transaction(STORE_NAME, mode)
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = (event) => {
        event.preventDefault?.()
        reject(tx.error ?? new DOMException("IndexedDB aborted", "AbortError"))
      }
      tx.onerror = (event) => {
        event.preventDefault?.()
        reject(tx.error ?? new DOMException("IndexedDB error", "UnknownError"))
      }
    })
    done.catch(() => {})
    const result = await operation(tx.objectStore(STORE_NAME))
    await done
    return result
  } catch (error) {
    if (propagateQuotaError && isQuotaError(error)) throw error
    return null
  }
}

async function evictOldest(
  store: IDBObjectStore,
  maxTotalBytes: number,
  maxEntries: number,
  protectedKeys: ReadonlySet<string>,
): Promise<void> {
  const entries: Array<{ key: string; size: number }> = []
  let totalBytes = 0
  await walkCursor(store.index(LAST_ACCESSED_INDEX).openCursor(), (cursor) => {
    const value = cursor.value as MediaCacheEntry
    const size = typeof value.size === "number" && value.size > 0 ? value.size : 0
    totalBytes += size
    entries.push({ key: value.key, size })
  })
  if (totalBytes <= maxTotalBytes && entries.length <= maxEntries) return
  const targetBytes = Math.floor(maxTotalBytes * 0.85)
  let remaining = entries.length
  for (const item of entries) {
    if (totalBytes <= targetBytes && remaining <= maxEntries) break
    if (protectedKeys.has(item.key)) continue
    store.delete(item.key)
    totalBytes = Math.max(0, totalBytes - item.size)
    remaining -= 1
  }
}

async function readEntry(key: string, now: number): Promise<{ entry: MediaCacheEntry; blob: Blob } | null> {
  const found = await runTx("readonly", async (store) => {
    const raw = (await idbRequest(store.get(key))) as MediaCacheEntry | undefined
    const blob = entryToBlob(raw)
    return raw && blob ? { entry: raw, blob } : null
  })
  if (found && now - found.entry.lastAccessedAt >= TOUCH_THROTTLE_MS && !pendingTouches.has(key)) {
    pendingTouches.add(key)
    void runTx("readwrite", async (store) => {
      await idbRequest(store.put({ ...found.entry, lastAccessedAt: now }))
    }).finally(() => {
      pendingTouches.delete(key)
    })
  }
  return found
}

async function writeEntry(
  entry: MediaCacheEntry,
  limits: MediaCacheLimits,
  protectedKeys: ReadonlySet<string>,
): Promise<boolean> {
  if (entry.size <= 0 || entry.size > limits.maxEntryBytes) return false
  const keep = new Set(protectedKeys)
  keep.add(entry.key)
  const writeWithCap = async (cap: number): Promise<boolean> =>
    (await runTx("readwrite", async (store) => {
      await idbRequest(store.put(entry))
      await evictOldest(store, cap, limits.maxEntries, keep)
      return true
    }, true)) === true
  try {
    return await writeWithCap(limits.maxTotalBytes)
  } catch {
    const reduced = Math.max(8 * MB, Math.floor(limits.maxTotalBytes / 2))
    try {
      await runTx("readwrite", (store) => evictOldest(store, reduced, limits.maxEntries, keep))
      return await writeWithCap(reduced)
    } catch {
      return false
    }
  }
}

function createMediaCache() {
  const pool = new Map<string, { blobUrl: string; accountId: string; bytes: number }>()
  const inFlight = new Map<string, Promise<string | null>>()
  const inFlightReads = new Map<string, Promise<string | null>>()
  let poolBytes = 0
  let generation = 0

  function removePoolEntry(key: string): void {
    const entry = pool.get(key)
    if (!entry) return
    pool.delete(key)
    poolBytes = Math.max(0, poolBytes - entry.bytes)
    scheduleBlobUrlRevoke(entry.blobUrl)
  }

  function cachePoolBlob(key: string, accountId: string, blob: Blob, limits: MediaCacheLimits): string {
    const blobUrl = URL.createObjectURL(blob)
    removePoolEntry(key)
    pool.set(key, { blobUrl, accountId, bytes: blob.size })
    poolBytes += blob.size
    for (const candidateKey of pool.keys()) {
      if (pool.size <= limits.maxPoolUrls && poolBytes <= limits.maxPoolBytes) break
      if (candidateKey !== key) removePoolEntry(candidateKey)
    }
    return blobUrl
  }

  function evictMemoryUrls(accountId?: string): void {
    generation += 1
    const prefix = accountId === undefined ? null : `${encodeURIComponent(accountId)}:`
    for (const key of [...inFlight.keys()]) {
      if (prefix === null || key.startsWith(prefix)) inFlight.delete(key)
    }
    for (const key of [...inFlightReads.keys()]) {
      if (prefix === null || key.startsWith(prefix)) inFlightReads.delete(key)
    }
    for (const [key, entry] of [...pool.entries()]) {
      if (accountId === undefined || entry.accountId === accountId) removePoolEntry(key)
    }
  }

  function evictCategoryMemoryUrls(category: MediaCacheCategory): void {
    if (category === "theme-assets") {
      evictMemoryUrls(THEME_ASSETS_ACCOUNT_ID)
      return
    }
    generation += 1
    const themePrefix = `${encodeURIComponent(THEME_ASSETS_ACCOUNT_ID)}:`
    for (const key of [...inFlight.keys()]) {
      if (!key.startsWith(themePrefix)) inFlight.delete(key)
    }
    for (const key of [...inFlightReads.keys()]) {
      if (!key.startsWith(themePrefix)) inFlightReads.delete(key)
    }
    for (const [key, entry] of [...pool.entries()]) {
      if (entry.accountId !== THEME_ASSETS_ACCOUNT_ID) removePoolEntry(key)
    }
  }

  function resolveKey(accountId: string | null | undefined, rawUrl: string, origin: string) {
    if (!accountId) return null
    const canonical = canonicalizeUrl(rawUrl, origin)
    return canonical ? { canonical, key: entryKey(accountId, canonical) } : null
  }

  function peekObjectUrl(accountId: string | null | undefined, rawUrl: string, origin = currentOrigin()) {
    const resolved = resolveKey(accountId, rawUrl, origin)
    if (!resolved) return null
    const entry = pool.get(resolved.key)
    if (!entry) return null
    pool.delete(resolved.key)
    pool.set(resolved.key, entry)
    return entry.blobUrl
  }

  function readCachedObjectUrl(
    accountId: string | null | undefined,
    rawUrl: string,
    options?: { origin?: string; now?: () => number; limits?: MediaCacheLimits },
  ): Promise<string | null> {
    const origin = options?.origin ?? currentOrigin()
    const resolved = resolveKey(accountId, rawUrl, origin)
    if (!resolved || !accountId) return Promise.resolve(null)
    const warm = peekObjectUrl(accountId, rawUrl, origin)
    if (warm) return Promise.resolve(warm)
    const pending = inFlightReads.get(resolved.key)
    if (pending) return pending

    const startGen = generation
    const limits = options?.limits ?? getLimits()
    const now = options?.now ?? Date.now
    const load = async (): Promise<string | null> => {
      try {
        const stored = await readEntry(resolved.key, now())
        if (generation !== startGen || !stored) return null
        return cachePoolBlob(resolved.key, accountId, stored.blob, limits)
      } catch {
        return null
      }
    }
    const work = load().finally(() => {
      if (inFlightReads.get(resolved.key) === work) inFlightReads.delete(resolved.key)
    })
    inFlightReads.set(resolved.key, work)
    return work
  }

  function fetchAndStore(
    accountId: string,
    rawUrl: string,
    resolved: { canonical: string; key: string },
    options: {
      now: () => number
      fetcher: typeof fetch | undefined
      limits: MediaCacheLimits
      cacheMode?: RequestCache
      credentials?: RequestCredentials
      category?: MediaCacheCategory
      checkDiskFirst: boolean
    },
  ): Promise<string | null> {
    const pending = inFlight.get(resolved.key)
    if (pending) return pending

    const startGen = generation
    const load = async (): Promise<string | null> => {
      try {
        if (options.checkDiskFirst) {
          const stored = await readEntry(resolved.key, options.now())
          if (generation !== startGen) return null
          if (stored) return cachePoolBlob(resolved.key, accountId, stored.blob, options.limits)
        }
        if (typeof options.fetcher !== "function") return null
        const credentials = options.credentials ?? "same-origin"
        const init: RequestInit = options.cacheMode
          ? { credentials, cache: options.cacheMode }
          : { credentials }
        const response = await options.fetcher(rawUrl, init)
        if (generation !== startGen) return null
        const contentType = validateImageResponse(response, options.limits.maxEntryBytes)
        if (!contentType) return null
        const data = await response.arrayBuffer()
        if (generation !== startGen || data.byteLength <= 0 || data.byteLength > options.limits.maxEntryBytes) {
          return null
        }
        const entry: MediaCacheEntry = {
          key: resolved.key,
          accountId,
          category: options.category ?? (THEME_ASSET_PATH_RE.test(resolved.canonical) ? "theme-assets" : "media"),
          url: resolved.canonical,
          data,
          contentType,
          size: data.byteLength,
          lastAccessedAt: options.now(),
        }
        await writeEntry(entry, options.limits, new Set(pool.keys()))
        if (generation !== startGen) return null
        return cachePoolBlob(resolved.key, accountId, new Blob([data], { type: contentType }), options.limits)
      } catch {
        return null
      }
    }
    const work = load().finally(() => {
      if (inFlight.get(resolved.key) === work) inFlight.delete(resolved.key)
    })
    inFlight.set(resolved.key, work)
    return work
  }

  function warmCache(
    accountId: string | null | undefined,
    rawUrl: string,
    options?: { origin?: string; now?: () => number; fetcher?: typeof fetch; limits?: MediaCacheLimits },
  ): Promise<string | null> {
    const origin = options?.origin ?? currentOrigin()
    const resolved = resolveKey(accountId, rawUrl, origin)
    if (!resolved || !accountId) return Promise.resolve(null)
    const warm = peekObjectUrl(accountId, rawUrl, origin)
    if (warm) return Promise.resolve(warm)
    return fetchAndStore(accountId, rawUrl, resolved, {
      now: options?.now ?? Date.now,
      fetcher: options?.fetcher ?? globalThis.fetch,
      limits: options?.limits ?? getLimits(),
      cacheMode: "force-cache",
      checkDiskFirst: false,
    })
  }

  function resolveObjectUrl(
    accountId: string | null | undefined,
    rawUrl: string,
    options?: { origin?: string; now?: () => number; fetcher?: typeof fetch; limits?: MediaCacheLimits },
  ): Promise<string | null> {
    const origin = options?.origin ?? currentOrigin()
    const resolved = resolveKey(accountId, rawUrl, origin)
    if (!resolved || !accountId) return Promise.resolve(null)
    const warm = peekObjectUrl(accountId, rawUrl, origin)
    if (warm) return Promise.resolve(warm)
    return fetchAndStore(accountId, rawUrl, resolved, {
      now: options?.now ?? Date.now,
      fetcher: options?.fetcher ?? globalThis.fetch,
      limits: options?.limits ?? getLimits(),
      checkDiskFirst: true,
    })
  }

  function peekThemeAssetUrl(rawUrl: string, origin = currentOrigin()): string | null {
    return peekObjectUrl(THEME_ASSETS_ACCOUNT_ID, rawUrl, origin)
  }

  function resolveThemeAssetUrl(
    rawUrl: string,
    options?: { origin?: string; now?: () => number; fetcher?: typeof fetch; limits?: MediaCacheLimits },
  ): Promise<string | null> {
    const origin = options?.origin ?? currentOrigin()
    const resolved = resolveKey(THEME_ASSETS_ACCOUNT_ID, rawUrl, origin)
    if (!resolved || !THEME_ASSET_PATH_RE.test(resolved.canonical)) return Promise.resolve(null)
    const warm = peekObjectUrl(THEME_ASSETS_ACCOUNT_ID, rawUrl, origin)
    if (warm) return Promise.resolve(warm)
    return fetchAndStore(THEME_ASSETS_ACCOUNT_ID, rawUrl, resolved, {
      now: options?.now ?? Date.now,
      fetcher: options?.fetcher ?? globalThis.fetch,
      limits: options?.limits ?? getLimits(),
      credentials: "omit",
      category: "theme-assets",
      checkDiskFirst: true,
    })
  }

  return {
    dbName: DB_NAME,
    storeName: STORE_NAME,
    touchThrottleMs: TOUCH_THROTTLE_MS,
    getLimits,
    canonicalizeUrl,
    validateImageResponse,
    peekObjectUrl,
    peekThemeAssetUrl,
    readCachedObjectUrl,
    warmCache,
    resolveObjectUrl,
    resolveThemeAssetUrl,
    retainUrl: retainBlobUrl,
    evictMemoryUrls,
    async getUsageBytes(
      signal?: AbortSignal,
      options?: { readonly category?: MediaCacheCategory },
    ): Promise<number> {
      if (signal?.aborted) throw new DOMException("Cancelled media cache read", "AbortError")
      const filterCategory = options?.category
      const total = await runTx("readonly", async (store) => {
        let bytes = 0
        await walkCursor(store.openCursor(), (cursor) => {
          if (signal?.aborted) throw new DOMException("Cancelled media cache read", "AbortError")
          const row = cursor.value as MediaCacheEntry
          if (filterCategory && resolveEntryCategory(row) !== filterCategory) return
          if (typeof row.size === "number" && row.size > 0) bytes += row.size
        })
        return bytes
      })
      if (signal?.aborted) throw new DOMException("Cancelled media cache read", "AbortError")
      return total ?? 0
    },
    async clearCategory(category: MediaCacheCategory): Promise<void> {
      evictCategoryMemoryUrls(category)
      await runTx("readwrite", (store) =>
        walkCursor(store.openCursor(), (cursor) => {
          const row = cursor.value as MediaCacheEntry
          if (resolveEntryCategory(row) === category) store.delete(cursor.primaryKey)
        }),
      )
    },
    async clearAccount(accountId: string | null | undefined): Promise<void> {
      if (!accountId || accountId === THEME_ASSETS_ACCOUNT_ID) return
      evictMemoryUrls(accountId)
      await runTx("readwrite", (store) =>
        walkCursor(store.index(ACCOUNT_INDEX).openKeyCursor(IDBKeyRange.only(accountId)), (cursor) => {
          store.delete(cursor.primaryKey)
        }),
      )
    },
    async clearAll(): Promise<void> {
      evictMemoryUrls()
      await runTx("readwrite", async (store) => {
        store.clear()
      })
    },
  }
}

export const mediaCache = createMediaCache()
