import { createStore } from "@tanstack/store"
import { scheduleBlobUrlRevoke } from "@/lib/community/media/blob-url-lease"
import { MEME_CACHE_MAX_ENTRIES, MEME_CACHE_NAME } from "./types"

const objectUrlPool = new Map<string, string>()
const inflightRequests = new Map<string, Promise<string>>()
const lruOrder = new Set<string>()

export const sessionCollectedMemeIdsStore = createStore<ReadonlySet<string>>(new Set<string>())

export function recordSessionCollectedMemeId(attachmentId: string): void {
  if (!attachmentId) return
  sessionCollectedMemeIdsStore.setState((prev) => {
    if (prev.has(attachmentId)) return prev
    const next = new Set(prev)
    next.add(attachmentId)
    return next
  })
}

function isCacheableUrl(url: string | null | undefined): url is string {
  return Boolean(url && !url.startsWith("blob:") && !url.startsWith("data:"))
}

function normalizeCacheUrl(url: string): string {
  if (typeof window === "undefined") return url
  try {
    return new URL(url, window.location.origin).toString()
  } catch {
    return url
  }
}

function touchLru(key: string): void {
  lruOrder.delete(key)
  lruOrder.add(key)
}

function cacheObjectUrl(normalized: string, objectUrl: string): string {
  objectUrlPool.delete(normalized)
  objectUrlPool.set(normalized, objectUrl)
  touchLru(normalized)
  while (objectUrlPool.size > MEME_CACHE_MAX_ENTRIES) {
    const oldest = objectUrlPool.keys().next().value
    if (oldest === undefined) break
    const evictedUrl = objectUrlPool.get(oldest)
    objectUrlPool.delete(oldest)
    if (evictedUrl) scheduleBlobUrlRevoke(evictedUrl)
  }
  return objectUrl
}

async function openMemeCache(): Promise<Cache | null> {
  try {
    if (typeof window === "undefined" || !("caches" in window) || typeof window.caches?.open !== "function") {
      return null
    }
    return await window.caches.open(MEME_CACHE_NAME)
  } catch {
    return null
  }
}

async function putCacheResponse(cache: Cache, normalized: string, response: Response): Promise<void> {
  try {
    await cache.put(normalized, response)
    touchLru(normalized)
    const keys = await cache.keys()
    if (keys.length <= MEME_CACHE_MAX_ENTRIES) return
    const keySet = new Set(keys.map((req) => req.url))
    const rank = new Map<string, number>()
    let order = 0
    for (const url of lruOrder) {
      if (keySet.has(url)) rank.set(url, order++)
      else lruOrder.delete(url)
    }
    const victims = [...keys]
      .sort((a, b) => (rank.get(a.url) ?? -1) - (rank.get(b.url) ?? -1))
      .slice(0, keys.length - MEME_CACHE_MAX_ENTRIES)
    await Promise.all(victims.map((req) => cache.delete(req).catch(() => false)))
    for (const req of victims) lruOrder.delete(req.url)
  } catch {
    // Ignore storage quota / private-mode restrictions gracefully.
  }
}

export function peekMemeObjectUrl(url: string | null | undefined): string | null {
  if (!url) return null
  if (!isCacheableUrl(url)) return url
  const normalized = normalizeCacheUrl(url)
  const hit = objectUrlPool.get(normalized)
  return hit ? cacheObjectUrl(normalized, hit) : null
}

export async function getCachedMemeBlob(url: string): Promise<Blob | null> {
  if (!isCacheableUrl(url)) return null
  const normalized = normalizeCacheUrl(url)
  const cache = await openMemeCache()
  if (!cache) return null
  try {
    const match = await cache.match(normalized)
    if (!match) return null
    touchLru(normalized)
    return await match.blob()
  } catch {
    return null
  }
}

export async function putCachedMemeBlob(url: string, blob: Blob): Promise<void> {
  if (!isCacheableUrl(url)) return
  const cache = await openMemeCache()
  if (!cache) return
  try {
    const body = typeof blob.arrayBuffer === "function" ? await blob.arrayBuffer() : blob
    await putCacheResponse(
      cache,
      normalizeCacheUrl(url),
      new Response(body, {
        status: 200,
        headers: {
          "Content-Type": blob.type || "application/octet-stream",
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      }),
    )
  } catch {
    // Ignore opaque/quota failures gracefully.
  }
}

export async function resolveMemeObjectUrl(url: string, signal?: AbortSignal): Promise<string> {
  if (!isCacheableUrl(url)) return url
  const normalized = normalizeCacheUrl(url)
  const memoryHit = peekMemeObjectUrl(normalized)
  if (memoryHit) return memoryHit

  const pending = inflightRequests.get(normalized)
  if (pending) return pending

  const work = (async (): Promise<string> => {
    const cachedBlob = await getCachedMemeBlob(normalized)
    if (cachedBlob && cachedBlob.size > 0) {
      return cacheObjectUrl(normalized, URL.createObjectURL(cachedBlob))
    }
    if (typeof fetch !== "function") return url
    try {
      const response = await fetch(normalized, { credentials: "same-origin", signal })
      if (!response.ok) return url
      const cache = await openMemeCache()
      const cloned = cache ? response.clone() : null
      const blob = await response.blob()
      if (blob.size === 0) return url
      if (cache && cloned) await putCacheResponse(cache, normalized, cloned)
      return cacheObjectUrl(normalized, URL.createObjectURL(blob))
    } catch {
      return url
    }
  })()

  inflightRequests.set(normalized, work)
  try {
    return await work
  } finally {
    if (inflightRequests.get(normalized) === work) inflightRequests.delete(normalized)
  }
}

export async function createOptimisticMemePreviewUrl(url: string): Promise<string> {
  if (!isCacheableUrl(url)) return url
  const blob = await getCachedMemeBlob(url)
  return blob && blob.size > 0 ? URL.createObjectURL(blob) : url
}

export async function clearMemeCache(): Promise<void> {
  for (const objectUrl of objectUrlPool.values()) scheduleBlobUrlRevoke(objectUrl)
  objectUrlPool.clear()
  inflightRequests.clear()
  lruOrder.clear()
  sessionCollectedMemeIdsStore.setState(() => new Set())
  try {
    if (typeof window !== "undefined" && "caches" in window && typeof window.caches?.delete === "function") {
      await window.caches.delete(MEME_CACHE_NAME)
    }
  } catch {
    // Ignore cleanup errors when CacheStorage is unavailable.
  }
}

export function getMemeObjectUrlPoolSizeForTest(): number {
  return objectUrlPool.size
}
