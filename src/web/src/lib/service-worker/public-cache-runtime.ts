import { CacheFirst, ExpirationPlugin, NetworkFirst, type RuntimeCaching, type SerwistPlugin, type Strategy } from "serwist"
import { publicWorkerRuntimeCacheNames } from "./cache-identity"
import { isMainAppPublicAssetPath, isPublicAssetRequest, isPublicAssetResponse, publicRuntimeAssetKind } from "./public-cache"
import { createPublicWorkerScriptResponsePlugin } from "./worker-script-response"

const WARM_PUBLIC_ASSETS_MAX_CONCURRENCY = 4
const WARM_PUBLIC_ASSET_TIMEOUT_MS = 6_000

export type PublicRuntimeLimits = Record<keyof ReturnType<typeof publicWorkerRuntimeCacheNames>, { maxEntries: number; maxAgeSeconds: number }>

function waitForStaleExpiration(expiration: ExpirationPlugin): SerwistPlugin {
  let pendingUpdate: Promise<void> = Promise.resolve()
  return {
    cachedResponseWillBeUsed: async options => {
      const pending: Promise<unknown>[] = []
      const event = new Proxy(options.event, {
        get(target, property) {
          if (property === "waitUntil") return (promise: Promise<unknown>) => {
            pending.push(promise)
            target.waitUntil(promise)
          }
          return Reflect.get(target, property, target)
        },
      })
      const response = expiration.cachedResponseWillBeUsed({ ...options, event })
      if (!response) await Promise.allSettled(pending)
      return response
    },
    cacheDidUpdate: options => {
      const next = pendingUpdate.catch(() => undefined).then(() => expiration.cacheDidUpdate(options))
      pendingUpdate = next
      return next
    },
  }
}

export function createPublicRuntimeCaching(origin: string, limits: PublicRuntimeLimits): RuntimeCaching[] {
  const names = publicWorkerRuntimeCacheNames()
  for (const kind of ["code", "fonts", "images", "assets"] as const) {
    const { maxEntries, maxAgeSeconds } = limits[kind]
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0 || !Number.isFinite(maxAgeSeconds) || maxAgeSeconds <= 0) throw new RangeError(`Invalid public runtime limits: ${kind}`)
  }
  return (["code", "fonts", "images", "assets"] as const).map<RuntimeCaching>(kind => ({
    method: "GET",
    matcher: ({ request, url }) => isPublicAssetRequest(request, origin) && publicRuntimeAssetKind(url.pathname) === kind,
    handler: new (kind === "images" ? NetworkFirst : CacheFirst)({
      cacheName: names[kind],
      fetchOptions: { credentials: "omit", redirect: "error", ...(kind === "images" ? { cache: "no-cache" as const } : {}) },
      plugins: [
        createPublicWorkerScriptResponsePlugin(origin),
        { cacheWillUpdate: async ({ request, response }) => isPublicAssetResponse(request, response) ? response : null },
        waitForStaleExpiration(new ExpirationPlugin({ ...limits[kind] })),
      ],
    }),
  }))
}

export async function warmPublicAssets(
  origin: string,
  assetPaths: readonly string[],
  assetsHandler: Strategy,
  event: ExtendableEvent,
  concurrency = WARM_PUBLIC_ASSETS_MAX_CONCURRENCY,
): Promise<void> {
  if (typeof caches === "undefined" || assetPaths.length === 0) return
  const seen = new Set<string>()
  const requests: Request[] = []
  for (const path of assetPaths) {
    if (typeof path !== "string") continue
    let url: URL
    try {
      url = new URL(path, origin)
    } catch {
      continue
    }
    if (url.origin !== origin || url.search || !isMainAppPublicAssetPath(url.pathname)) continue
    if (seen.has(url.href)) continue
    seen.add(url.href)
    requests.push(new Request(url.href, { method: "GET" }))
  }
  if (requests.length === 0) return

  let cache: Cache
  try {
    cache = await caches.open(assetsHandler.cacheName)
  } catch {
    return
  }
  const misses: Request[] = []
  for (const request of requests) {
    try {
      if (await cache.match(request)) continue
    } catch {
      continue
    }
    misses.push(request)
  }
  if (misses.length === 0) return

  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, misses.length))
  let index = 0
  const worker = async () => {
    while (index < misses.length) {
      const request = misses[index++]!
      const controller = typeof AbortController === "function" ? new AbortController() : null
      const warmRequest = controller ? new Request(request.url, { method: "GET", signal: controller.signal }) : request
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<void>(resolve => {
        timer = setTimeout(() => {
          timer = undefined
          controller?.abort()
          resolve()
        }, WARM_PUBLIC_ASSET_TIMEOUT_MS)
      })
      try {
        const [responsePromise, donePromise] = assetsHandler.handleAll({ request: warmRequest, event })
        const settled = Promise.allSettled([responsePromise, donePromise]).then(() => undefined)
        await Promise.race([settled, timeoutPromise])
      } catch {
        // Best-effort warming must never reject or disrupt worker lifecycle.
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()))
}
