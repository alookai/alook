import { CacheFirst, ExpirationPlugin, NetworkFirst, type RuntimeCaching, type SerwistPlugin, type Strategy } from "serwist"
import { publicWorkerRuntimeCacheNames } from "./cache-identity"
import { isMainAppPublicAssetPath, isPublicAssetRequest, isPublicAssetResponse, publicRuntimeAssetKind } from "./public-cache"
import { createPublicWorkerScriptResponsePlugin } from "./worker-script-response"

const WARM_PUBLIC_ASSETS_MAX_CONCURRENCY = 4
const WARM_PUBLIC_ASSET_TIMEOUT_MS = 6_000
const EXPIRATION_WAIT_UNTIL_TIMEOUT_MS = 3_000

export type PublicRuntimeLimits = Record<keyof ReturnType<typeof publicWorkerRuntimeCacheNames>, { maxEntries: number; maxAgeSeconds: number }>

function cancelUnusedBody(response: Response | null | undefined): void {
  const body = response?.body
  if (!body || body.locked || typeof body.cancel !== "function") return
  try {
    void Promise.resolve(body.cancel()).catch(() => {})
  } catch {}
}

function boundExpirationWork<T>(work: Promise<T>): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(undefined)
    }, EXPIRATION_WAIT_UNTIL_TIMEOUT_MS)
    work.then(
      value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function waitForStaleExpiration(expiration: ExpirationPlugin): SerwistPlugin {
  let pendingUpdate: Promise<void> = Promise.resolve()
  return {
    cachedResponseWillBeUsed: async options => {
      const pending: Promise<unknown>[] = []
      const event = new Proxy(options.event, {
        get(target, property) {
          if (property === "waitUntil") return (promise: Promise<unknown>) => {
            const bounded = boundExpirationWork(promise)
            pending.push(bounded)
            target.waitUntil(bounded)
          }
          return Reflect.get(target, property, target)
        },
      })
      const response = expiration.cachedResponseWillBeUsed({ ...options, event })
      if (!response) await Promise.allSettled(pending)
      return response
    },
    cacheDidUpdate: options => {
      cancelUnusedBody(options.newResponse)
      const next = boundExpirationWork(
        pendingUpdate.catch(() => undefined).then(() => expiration.cacheDidUpdate(options)),
      )
      pendingUpdate = next.then(() => undefined, () => undefined)
      return next.then(() => undefined)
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
        {
          cacheWillUpdate: async ({ request, response }) => {
            if (isPublicAssetResponse(request, response)) return response
            cancelUnusedBody(response)
            return null
          },
        },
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
        const cancelWarmedResponse = responsePromise.then(
          warmed => { cancelUnusedBody(warmed) },
          () => undefined,
        )
        const settled = Promise.allSettled([cancelWarmedResponse, donePromise]).then(() => undefined)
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
