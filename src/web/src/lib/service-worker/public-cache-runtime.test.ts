// @vitest-environment jsdom
import * as fakeIndexedDB from "fake-indexeddb"
import { CacheExpiration, CacheFirst, ExpirationPlugin, NetworkFirst, Strategy, type RuntimeCaching } from "serwist"
import { afterEach, describe, expect, it, vi } from "vitest"
import { publicWorkerRuntimeCacheNames } from "./cache-identity"
import { createPublicRuntimeCaching, warmPublicAssets, type PublicRuntimeLimits } from "./public-cache-runtime"

const origin = "https://alook.test"
const code = "/blog-static/_next/static/chunks/article-a.js"
const font = "/blog-static/_next/static/media/font-a.woff2"
const image = "/blog/example-article/hero.webp"
const appAsset = "/_next/static/chunks/main-lazy.js"
const artificialLimits: PublicRuntimeLimits = {
  code: { maxEntries: 2, maxAgeSeconds: 60 },
  fonts: { maxEntries: 2, maxAgeSeconds: 60 },
  images: { maxEntries: 2, maxAgeSeconds: 60 },
  assets: { maxEntries: 2, maxAgeSeconds: 60 },
}

class WorkerFetchEvent extends Event {
  readonly pending: Promise<unknown>[] = []
  #request: Request
  constructor(request: Request) { super("fetch"); this.#request = request }
  get request() { return this.#request }
  waitUntil(promise: Promise<unknown>) { this.pending.push(promise) }
}

const urlOf = (request: RequestInfo | URL) => typeof request === "string" ? new URL(request, origin).href : request instanceof URL ? request.href : request.url
const request = (path: string, init?: RequestInit) => new Request(new URL(path, origin), init)
const response = (body: string, type = "application/javascript", headers?: Record<string, string>, status = 200) => new Response(body, {
  status, headers: { "Content-Type": type, "Cache-Control": "public, max-age=300", Date: new Date(Date.now()).toUTCString(), ...headers },
})

function fixture() {
  for (const [name, value] of Object.entries(fakeIndexedDB)) if (name.startsWith("IDB")) vi.stubGlobal(name, value)
  vi.stubGlobal("indexedDB", new fakeIndexedDB.IDBFactory())
  vi.stubGlobal("ExtendableEvent", WorkerFetchEvent)
  vi.stubGlobal("FetchEvent", WorkerFetchEvent)
  vi.stubGlobal("__WB_DISABLE_DEV_LOGS", true)
  const entries = new Map<string, Map<string, Response>>()
  const operations: Array<{ operation: string; cache: string; url: string; date: string | null }> = []
  vi.stubGlobal("caches", {
    match: async (key: RequestInfo, options: MultiCacheQueryOptions) => entries.get(options.cacheName!)?.get(urlOf(key))?.clone(),
    open: async (name: string) => {
      if (!entries.has(name)) entries.set(name, new Map())
      const stored = entries.get(name)!
      return {
        match: async (key: RequestInfo) => stored.get(urlOf(key))?.clone(),
        put: async (key: RequestInfo, value: Response) => {
          operations.push({ operation: "put", cache: name, url: urlOf(key), date: value.headers.get("Date") })
          stored.set(urlOf(key), value.clone())
        },
        delete: async (key: RequestInfo) => {
          operations.push({ operation: "delete", cache: name, url: urlOf(key), date: stored.get(urlOf(key))?.headers.get("Date") ?? null })
          return stored.delete(urlOf(key))
        },
        keys: async () => [...stored.keys()].map(url => new Request(url)),
      }
    },
  })
  const network = vi.fn<typeof fetch>(async () => response("first"))
  vi.stubGlobal("fetch", network)
  const routes = createPublicRuntimeCaching(origin, artificialLimits)
  const strategy = (kind: keyof PublicRuntimeLimits) => {
    const handler = routes.find(route => route.handler instanceof Strategy && route.handler.cacheName === publicWorkerRuntimeCacheNames()[kind])?.handler
    if (!(handler instanceof Strategy)) throw new Error(`Missing runtime strategy: ${kind}`)
    return handler
  }
  return { entries, network, routes, strategy, operations }
}

function matches(routes: RuntimeCaching[], req: Request) {
  const event = new WorkerFetchEvent(req) as unknown as FetchEvent
  return routes.filter(route => typeof route.matcher === "function" && route.matcher({ request: req, url: new URL(req.url), sameOrigin: new URL(req.url).origin === origin, event }))
}

async function read(strategy: Strategy, path: string) {
  const req = request(path)
  const event = new WorkerFetchEvent(req)
  const results = await Promise.allSettled(strategy.handleAll({ request: req, event: event as unknown as FetchEvent }))
  const lifetime = await Promise.allSettled(event.pending)
  for (const result of [...results, ...lifetime]) if (result.status === "rejected") throw result.reason
  return (results[0] as PromiseFulfilledResult<Response>).value
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe("official public runtime strategies with artificial limits", () => {
  it.each([
    ["code", "maxEntries", 0], ["fonts", "maxEntries", -1], ["images", "maxEntries", 1.5], ["assets", "maxEntries", 0],
    ["code", "maxEntries", Number.POSITIVE_INFINITY], ["fonts", "maxEntries", Number.NaN], ["images", "maxEntries", Number.MAX_SAFE_INTEGER + 1],
    ["code", "maxAgeSeconds", 0], ["fonts", "maxAgeSeconds", -1], ["images", "maxAgeSeconds", Number.POSITIVE_INFINITY], ["assets", "maxAgeSeconds", -1], ["code", "maxAgeSeconds", Number.NaN],
  ] as const)("requires a bounded positive runtime policy: %s %s %s", (kind, field, value) => {
    fixture()
    const limits = { ...artificialLimits, [kind]: { ...artificialLimits[kind], [field]: value } }
    expect(() => createPublicRuntimeCaching(origin, limits)).toThrow(RangeError)
  })
  it("routes each public Blog and Main asset type once while excluding documents and private requests", () => {
    const { routes, strategy } = fixture()
    expect(strategy("code")).toBeInstanceOf(CacheFirst)
    expect(strategy("fonts")).toBeInstanceOf(CacheFirst)
    expect(strategy("images")).toBeInstanceOf(NetworkFirst)
    expect(strategy("assets")).toBeInstanceOf(CacheFirst)
    for (const path of [code, font, image, appAsset, "/_next/static/media/pdf.worker.min.35m0adryw15hm.mjs", "/alook.svg", "/favicon.ico"]) {
      expect(matches(routes, request(path)), path).toHaveLength(1)
    }
    for (const path of ["/c", "/blog", "/blog/example-article", "/blog/example-article/source/hero.png", "/api/auth/get-session", `${code}?_rsc=one`, `${appAsset}?_rsc=one`]) {
      expect(matches(routes, request(path)), path).toHaveLength(0)
    }
    expect(matches(routes, request(`https://other.test${code}`))).toHaveLength(0)
    expect(matches(routes, request(code, { method: "POST" }))).toHaveLength(0)
    const sensitiveHeaders: HeadersInit[] = [{ Authorization: "fixture" }, { Cookie: "fixture" }, { RSC: "1" }, { "Next-Router-State-Tree": "[]" }, { Accept: "text/x-component" }]
    for (const headers of sensitiveHeaders) {
      expect(matches(routes, request(code, { headers }))).toHaveLength(0)
      expect(matches(routes, request(appAsset, { headers }))).toHaveLength(0)
    }
    const navigation = request(code)
    Object.defineProperty(navigation, "mode", { value: "navigate" })
    expect(matches(routes, navigation)).toHaveLength(0)
  })

  it.each([["code", code, "application/javascript"], ["fonts", font, "font/woff2"], ["assets", appAsset, "application/javascript"]] as const)("serves a warmed fingerprinted %s URL without another network request", async (kind, path, type) => {
    const { strategy, network } = fixture()
    network.mockImplementation(async () => response("first", type))
    expect(await (await read(strategy(kind), path)).text()).toBe("first")
    network.mockImplementation(async () => response("changed", type))
    expect(await (await read(strategy(kind), path)).text()).toBe("first")
    expect(network).toHaveBeenCalledTimes(1)
    const [, options] = network.mock.calls[0]
    expect(options).toMatchObject({ credentials: "omit", redirect: "error" })
  })

  it("revalidates a non-fingerprinted image at the same URL and falls back to its last public bytes offline", async () => {
    const { strategy, network, entries } = fixture()
    network.mockImplementationOnce(async () => response("first image", "image/webp"))
    expect(await (await read(strategy("images"), image)).text()).toBe("first image")
    network.mockImplementationOnce(async () => response("new image", "image/webp"))
    expect(await (await read(strategy("images"), image)).text()).toBe("new image")
    expect(await entries.get(publicWorkerRuntimeCacheNames().images)?.get(new URL(image, origin).href)?.clone().text()).toBe("new image")
    network.mockRejectedValueOnce(new TypeError("offline"))
    expect(await (await read(strategy("images"), image)).text()).toBe("new image")
    expect(network).toHaveBeenCalledTimes(3)
    for (const [, options] of network.mock.calls) expect(options).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-cache" })
  })

  it.each(["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"])("persists the actual public Blog helper %s in its CacheFirst code cache", async name => {
    const { routes, strategy, network, entries } = fixture()
    const path = `/blog-static/_next/static/6IhY41v62o9J7c32DmjH3/${name}`
    expect(matches(routes, request(path))).toHaveLength(1)
    const handler = strategy("code")
    expect(handler).toBeInstanceOf(CacheFirst)
    expect(handler.cacheName).toBe(publicWorkerRuntimeCacheNames().code)
    network.mockImplementationOnce(async () => response(`public ${name}`))
    expect(await (await read(handler, path)).text()).toBe(`public ${name}`)
    expect(await entries.get(handler.cacheName)?.get(new URL(path, origin).href)?.clone().text()).toBe(`public ${name}`)
    network.mockRejectedValueOnce(new TypeError("offline"))
    expect(await (await read(handler, path)).text()).toBe(`public ${name}`)
    expect(network).toHaveBeenCalledTimes(1)
  })

  it.each(["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"])("does not retain an HTML response at the public Blog helper %s URL", async name => {
    const { strategy, network, entries } = fixture()
    const path = `/blog-static/_next/static/6IhY41v62o9J7c32DmjH3/${name}`
    network.mockImplementationOnce(async () => response("HTML", "text/html"))
    expect(await (await read(strategy("code"), path)).text()).toBe("HTML")
    expect(entries.get(publicWorkerRuntimeCacheNames().code)?.has(new URL(path, origin).href) ?? false).toBe(false)
    network.mockRejectedValueOnce(new TypeError("offline"))
    await expect(read(strategy("code"), path)).rejects.toThrow()
  })

  it.each([
    ["private", () => response("private", "image/webp", { "Cache-Control": "private" })],
    ["no-store", () => response("private", "image/webp", { "Cache-Control": "public, no-store" })],
    ["html", () => response("HTML", "text/html")],
    ["RSC", () => response("RSC", "text/x-component")],
    ["404", () => response("missing", "image/webp", undefined, 404)],
    ["opaque", () => {
      const opaque = response("opaque", "image/webp")
      Object.defineProperties(opaque, { status: { value: 0 }, type: { value: "opaque" } })
      opaque.clone = () => opaque
      return opaque
    }],
  ] as const)("does not persist a %s network response through NetworkFirst's default permissive path", async (_name, makeResponse) => {
    const { strategy, network, entries } = fixture()
    network.mockImplementationOnce(async () => makeResponse())
    await read(strategy("images"), image)
    expect(entries.get(publicWorkerRuntimeCacheNames().images)?.size ?? 0).toBe(0)
    network.mockRejectedValueOnce(new TypeError("offline"))
    await expect(read(strategy("images"), image)).rejects.toThrow()
  })

  it("evicts the oldest entry at an artificial entry limit without evicting another runtime class", async () => {
    const { strategy, network, entries } = fixture()
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    network.mockImplementation(async input => response("public", urlOf(input).endsWith("woff2") ? "font/woff2" : "application/javascript"))
    await read(strategy("fonts"), font)
    for (const suffix of ["a", "b", "c"]) {
      now += 1000
      await read(strategy("code"), `/blog-static/_next/static/chunks/${suffix}.js`)
    }
    expect([...entries.get(publicWorkerRuntimeCacheNames().code)!.keys()]).toEqual(["b", "c"].map(suffix => `${origin}/blog-static/_next/static/chunks/${suffix}.js`))
    expect(entries.get(publicWorkerRuntimeCacheNames().fonts)?.has(new URL(font, origin).href)).toBe(true)
  })

  it("rejects an aged cached response and fetches new bytes under an artificial age limit", async () => {
    const { strategy, network, entries, operations } = fixture()
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    network.mockImplementationOnce(async () => response("old font", "font/woff2"))
    expect(await (await read(strategy("fonts"), font)).text()).toBe("old font")
    now += 61_000
    network.mockImplementationOnce(async () => response("new font", "font/woff2"))
    expect(await (await read(strategy("fonts"), font)).text()).toBe("new font")
    expect(network).toHaveBeenCalledTimes(2)
    expect(await entries.get(publicWorkerRuntimeCacheNames().fonts)?.get(new URL(font, origin).href)?.clone().text(), JSON.stringify(operations)).toBe("new font")
  })

  it("does not return an aged cached font when its network request also fails", async () => {
    const { strategy, network, entries } = fixture()
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    network.mockImplementationOnce(async () => response("old font", "font/woff2"))
    await read(strategy("fonts"), font)
    now += 61_000
    network.mockRejectedValueOnce(new TypeError("offline"))
    await expect(read(strategy("fonts"), font)).rejects.toThrow()
    expect(entries.get(publicWorkerRuntimeCacheNames().fonts)?.has(new URL(font, origin).href)).toBe(false)
  })

  it("finishes the scheduled stale scan before fetching and storing replacement bytes", async () => {
    const { strategy, network, entries, operations } = fixture()
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    network.mockImplementationOnce(async () => response("old font", "font/woff2"))
    await read(strategy("fonts"), font)
    now += 61_000
    const staleCleanupStarted = Promise.withResolvers<void>()
    const releaseStaleCleanup = Promise.withResolvers<void>()
    const originalExpire = CacheExpiration.prototype.expireEntries
    let staleCleanupScheduled = false
    let staleCleanupFinished = false
    vi.spyOn(CacheExpiration.prototype, "expireEntries").mockImplementation(async function (this: CacheExpiration) {
      if (!staleCleanupScheduled) {
        staleCleanupScheduled = true
        staleCleanupStarted.resolve()
        await releaseStaleCleanup.promise
        await originalExpire.call(this)
        staleCleanupFinished = true
      } else await originalExpire.call(this)
    })
    let networkStartedAfterCleanup = false
    network.mockImplementationOnce(async () => {
      networkStartedAfterCleanup = staleCleanupFinished
      return response("new font", "font/woff2")
    })
    const refreshed = read(strategy("fonts"), font)
    await staleCleanupStarted.promise
    releaseStaleCleanup.resolve()
    expect(await (await refreshed).text()).toBe("new font")
    expect(networkStartedAfterCleanup).toBe(true)
    expect(network).toHaveBeenCalledTimes(2)
    expect(await entries.get(publicWorkerRuntimeCacheNames().fonts)?.get(new URL(font, origin).href)?.clone().text(), JSON.stringify(operations)).toBe("new font")
  })

  it("still fetches fresh bytes when stale cleanup rejects and preserves the event failure", async () => {
    const { strategy, network, entries } = fixture()
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    network.mockImplementationOnce(async () => response("old font", "font/woff2"))
    await read(strategy("fonts"), font)
    now += 61_000
    const cleanupFailure = new Error("expiry storage unavailable")
    vi.spyOn(CacheExpiration.prototype, "expireEntries").mockRejectedValueOnce(cleanupFailure)
    network.mockImplementationOnce(async () => response("new font", "font/woff2"))
    const req = request(font)
    const event = new WorkerFetchEvent(req)
    const results = await Promise.allSettled(strategy("fonts").handleAll({ request: req, event: event as unknown as FetchEvent }))
    const lifetime = await Promise.allSettled(event.pending)
    expect(results[0].status).toBe("fulfilled")
    if (results[0].status !== "fulfilled") throw results[0].reason
    expect(await results[0].value.text()).toBe("new font")
    expect(network).toHaveBeenCalledTimes(2)
    expect(await entries.get(publicWorkerRuntimeCacheNames().fonts)?.get(req.url)?.clone().text()).toBe("new font")
    expect(lifetime).toContainEqual({ status: "rejected", reason: cleanupFailure })
  })

  it("preserves the native request getter when the SDK handles a rejected waitUntil registration", async () => {
    vi.stubEnv("NODE_ENV", "development")
    const { strategy, network, entries } = fixture()
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    network.mockImplementationOnce(async () => response("old font", "font/woff2"))
    await read(strategy("fonts"), font)
    now += 61_000
    network.mockImplementationOnce(async () => response("new font", "font/woff2"))
    const req = request(font)
    const event = new WorkerFetchEvent(req)
    const requestGetter = vi.spyOn(event, "request", "get")
    const originalCachedResponseWillBeUsed = ExpirationPlugin.prototype.cachedResponseWillBeUsed
    let callbackRequestReads = 0
    vi.spyOn(ExpirationPlugin.prototype, "cachedResponseWillBeUsed").mockImplementation(function (this: ExpirationPlugin, options) {
      const before = requestGetter.mock.calls.length
      const result = originalCachedResponseWillBeUsed.call(this, options)
      callbackRequestReads += requestGetter.mock.calls.length - before
      return result
    })
    const originalWaitUntil = event.waitUntil.bind(event)
    let registrations = 0
    vi.spyOn(event, "waitUntil").mockImplementation(promise => {
      if (++registrations === 2) {
        throw new DOMException("event lifetime already closed", "InvalidStateError")
      }
      originalWaitUntil(promise)
    })
    const results = await Promise.allSettled(strategy("fonts").handleAll({ request: req, event: event as unknown as FetchEvent }))
    const lifetime = await Promise.allSettled(event.pending)
    for (const result of [...results, ...lifetime]) if (result.status === "rejected") throw result.reason
    expect(callbackRequestReads).toBe(1)
    expect(registrations).toBe(2)
    expect(await (results[0] as PromiseFulfilledResult<Response>).value.text()).toBe("new font")
    expect(network).toHaveBeenCalledTimes(2)
    expect(await entries.get(publicWorkerRuntimeCacheNames().fonts)?.get(req.url)?.clone().text()).toBe("new font")
  })

  it("bounds hung ExpirationPlugin waitUntil promises in cachedResponseWillBeUsed and cacheDidUpdate at 3s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on("unhandledRejection", onUnhandled)
    try {
      const { strategy, network } = fixture()
      network.mockImplementation(async () => response("chunk-bytes"))
      const handler = strategy("assets")

      // 1. Hung cacheDidUpdate (expireEntries never resolves) settles at 3,000ms
      vi.spyOn(CacheExpiration.prototype, "expireEntries").mockImplementation(() => new Promise<void>(() => {}))
      const missReq = request("/_next/static/chunks/hung-idb-miss.js")
      const missEvent = new WorkerFetchEvent(missReq)
      const [missResPromise, missDonePromise] = handler.handleAll({ request: missReq, event: missEvent as unknown as FetchEvent })
      const missRes = await missResPromise
      expect(await missRes.text()).toBe("chunk-bytes")
      let missDoneSettled = false
      void Promise.allSettled([missDonePromise, ...missEvent.pending]).then(() => { missDoneSettled = true })
      await vi.advanceTimersByTimeAsync(2_999)
      expect(missDoneSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(missDoneSettled).toBe(true)

      // 2. Hung cachedResponseWillBeUsed waitUntil on a cache hit settles at 3,000ms
      const hitReq = request("/_next/static/chunks/hung-idb-miss.js")
      const hitEvent = new WorkerFetchEvent(hitReq)
      const [hitResPromise, hitDonePromise] = handler.handleAll({ request: hitReq, event: hitEvent as unknown as FetchEvent })
      const hitRes = await hitResPromise
      expect(await hitRes.text()).toBe("chunk-bytes")
      let hitDoneSettled = false
      void Promise.allSettled([hitDonePromise, ...hitEvent.pending]).then(() => { hitDoneSettled = true })
      await vi.advanceTimersByTimeAsync(2_999)
      expect(hitDoneSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(hitDoneSettled).toBe(true)
      expect(unhandled).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      process.off("unhandledRejection", onUnhandled)
      vi.useRealTimers()
    }
  })

  it("cancels unconsumed tee'd response bodies on 404 cacheWillUpdate rejection, cacheDidUpdate, and warmPublicAssets", async () => {
    const { strategy, network, entries } = fixture()
    const handler = strategy("assets")
    const cancelSpy = vi.spyOn(ReadableStream.prototype, "cancel")

    // 1. HTTP 404 chunk (cacheWillUpdate returns null) cancels uncached clone body while caller still reads response
    network.mockImplementationOnce(async () => response("not-found-chunk", "application/javascript", undefined, 404))
    cancelSpy.mockClear()
    const notFoundRes = await read(handler, "/_next/static/chunks/missing-404.js")
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(await notFoundRes.text()).toBe("not-found-chunk")
    expect(entries.get(publicWorkerRuntimeCacheNames().assets)?.has(`${origin}/_next/static/chunks/missing-404.js`) ?? false).toBe(false)

    // 2. Valid CacheFirst miss cancels unconsumed cacheDidUpdate newResponse clone while keeping cached & caller bytes intact
    network.mockImplementationOnce(async () => response("valid-chunk-bytes"))
    cancelSpy.mockClear()
    const validRes = await read(handler, "/_next/static/chunks/valid-cancel.js")
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(await validRes.text()).toBe("valid-chunk-bytes")
    expect(await entries.get(publicWorkerRuntimeCacheNames().assets)?.get(`${origin}/_next/static/chunks/valid-cancel.js`)?.clone().text()).toBe("valid-chunk-bytes")

    // 3. warmPublicAssets cancels both the unconsumed responsePromise body and cacheDidUpdate newResponse clone
    network.mockImplementationOnce(async () => response("warmed-chunk-bytes"))
    cancelSpy.mockClear()
    const warmEvent = new WorkerFetchEvent(request("/_next/static/chunks/warm-cancel.js")) as unknown as ExtendableEvent
    await warmPublicAssets(origin, ["/_next/static/chunks/warm-cancel.js"], handler, warmEvent, 1)
    await Promise.allSettled((warmEvent as unknown as WorkerFetchEvent).pending)
    expect(cancelSpy).toHaveBeenCalledTimes(2)
    expect(await entries.get(publicWorkerRuntimeCacheNames().assets)?.get(`${origin}/_next/static/chunks/warm-cancel.js`)?.clone().text()).toBe("warmed-chunk-bytes")
  })
})

describe("warmPublicAssets", () => {
  it("skips cache.match hits with zero fetches and caches valid public misses via shared expiration", async () => {
    const { strategy, network, entries } = fixture()
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    network.mockImplementation(async (input) => {
      now += 1000
      return response(`body:${urlOf(input)}`)
    })
    const assetsHandler = strategy("assets")
    const cacheName = publicWorkerRuntimeCacheNames().assets

    await read(assetsHandler, "/_next/static/chunks/already-cached.js")
    expect(network).toHaveBeenCalledTimes(1)

    const event = new WorkerFetchEvent(request("/_next/static/chunks/already-cached.js")) as unknown as ExtendableEvent
    await warmPublicAssets(
      origin,
      [
        "/_next/static/chunks/already-cached.js",
        "/_next/static/chunks/miss-1.js",
        "/_next/static/chunks/miss-2.js",
        "/_next/static/chunks/miss-2.js",
        "/api/private",
        "https://other.test/_next/static/chunks/cross-origin.js",
      ],
      assetsHandler,
      event,
      1,
    )
    await Promise.allSettled((event as unknown as WorkerFetchEvent).pending)

    expect(network).toHaveBeenCalledTimes(3)
    for (const [, init] of network.mock.calls.slice(1)) {
      expect(init).toMatchObject({ credentials: "omit", redirect: "error" })
    }
    // Artificial maxEntries=2 evicts oldest entry (already-cached.js) via the shared ExpirationPlugin.
    const cachedUrls = [...(entries.get(cacheName)?.keys() ?? [])]
    expect(cachedUrls).toEqual([
      `${origin}/_next/static/chunks/miss-1.js`,
      `${origin}/_next/static/chunks/miss-2.js`,
    ])
  })

  it("rejects non-200, private, HTML, redirected, and network-failed responses without throwing or caching", async () => {
    const { strategy, network, entries } = fixture()
    const assetsHandler = strategy("assets")
    const cacheName = publicWorkerRuntimeCacheNames().assets

    network.mockImplementation(async (input) => {
      const pathname = new URL(urlOf(input)).pathname
      if (pathname.endsWith("not-found.js")) return response("missing", "application/javascript", undefined, 404)
      if (pathname.endsWith("private.js")) return response("secret", "application/javascript", { "Cache-Control": "private" })
      if (pathname.endsWith("html.js")) return response("<html></html>", "text/html")
      if (pathname.endsWith("redirect.js")) {
        const res = response("redirected")
        Object.defineProperty(res, "redirected", { value: true })
        res.clone = () => res
        return res
      }
      throw new TypeError("offline")
    })

    const event = new WorkerFetchEvent(request("/_next/static/chunks/not-found.js")) as unknown as ExtendableEvent
    await expect(warmPublicAssets(
      origin,
      [
        "/_next/static/chunks/not-found.js",
        "/_next/static/chunks/private.js",
        "/_next/static/chunks/html.js",
        "/_next/static/chunks/redirect.js",
        "/_next/static/chunks/offline.js",
      ],
      assetsHandler,
      event,
      2,
    )).resolves.toBeUndefined()
    await Promise.allSettled((event as unknown as WorkerFetchEvent).pending)
    expect(entries.get(cacheName)?.size ?? 0).toBe(0)
  })

  it("bounds concurrent warming fetches to at most the configured concurrency limit", async () => {
    const { network } = fixture()
    const routes = createPublicRuntimeCaching(origin, {
      ...artificialLimits,
      assets: { maxEntries: 20, maxAgeSeconds: 60 },
    })
    const assetsHandler = routes.find(route => route.handler instanceof Strategy && route.handler.cacheName === publicWorkerRuntimeCacheNames().assets)?.handler
    if (!(assetsHandler instanceof Strategy)) throw new Error("Missing assets strategy")
    let inFlight = 0
    let peakInFlight = 0
    network.mockImplementation(async (input) => {
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 15))
      inFlight -= 1
      return response(`ok:${urlOf(input)}`)
    })

    const urls = Array.from({ length: 10 }, (_, idx) => `/_next/static/chunks/c-${idx}.js`)
    const event = new WorkerFetchEvent(request(urls[0]!)) as unknown as ExtendableEvent
    await warmPublicAssets(origin, urls, assetsHandler, event, 4)
    await Promise.allSettled((event as unknown as WorkerFetchEvent).pending)
    expect(network).toHaveBeenCalledTimes(10)
    expect(peakInFlight).toBeLessThanOrEqual(4)
    expect(peakInFlight).toBeGreaterThanOrEqual(2)
  })

  it("resolves cleanly without fetching when caches.open rejects with a storage or quota error", async () => {
    const { strategy, network } = fixture()
    const assetsHandler = strategy("assets")
    vi.stubGlobal("caches", {
      match: vi.fn(async () => undefined),
      open: vi.fn(async () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError")
      }),
    })

    const event = new WorkerFetchEvent(request("/_next/static/chunks/quota-miss.js")) as unknown as ExtendableEvent
    await expect(
      warmPublicAssets(origin, ["/_next/static/chunks/quota-miss.js"], assetsHandler, event),
    ).resolves.toBeUndefined()
    expect(network).not.toHaveBeenCalled()
  })

  it("aborts hung entry-warm fetches after a bounded 5-8s timeout without throwing unhandled rejections or pinning subsequent assets", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on("unhandledRejection", onUnhandled)
    try {
      const { strategy, network, entries } = fixture()
      const assetsHandler = strategy("assets")
      const cacheName = publicWorkerRuntimeCacheNames().assets
      const signals: Array<AbortSignal | undefined> = []

      network.mockImplementation((input) => {
        const req = input as Request
        const pathname = new URL(urlOf(input)).pathname
        signals.push(req.signal)
        if (pathname.endsWith("hung-abortable.js")) {
          return new Promise<Response>((_resolve, reject) => {
            req.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"))
            }, { once: true })
          })
        }
        if (pathname.endsWith("hung-unresponsive.js")) {
          return new Promise<Response>(() => {})
        }
        return Promise.resolve(response(`fresh:${pathname}`))
      })

      const event = new WorkerFetchEvent(request("/_next/static/chunks/hung-abortable.js")) as unknown as ExtendableEvent
      let settled = false
      const pending = warmPublicAssets(
        origin,
        [
          "/_next/static/chunks/hung-abortable.js",
          "/_next/static/chunks/after-hung.js",
        ],
        assetsHandler,
        event,
        1,
      ).finally(() => { settled = true })

      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).toBe(false)
      expect(signals[0]?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(3_001)
      await expect(pending).resolves.toBeUndefined()
      await Promise.allSettled((event as unknown as WorkerFetchEvent).pending)

      expect(signals[0]?.aborted).toBe(true)
      expect(entries.get(cacheName)?.has(`${origin}/_next/static/chunks/hung-abortable.js`) ?? false).toBe(false)
      expect(await entries.get(cacheName)?.get(`${origin}/_next/static/chunks/after-hung.js`)?.clone().text()).toBe("fresh:/_next/static/chunks/after-hung.js")

      // Even a fetch that ignores AbortSignal cannot pin warmPublicAssets indefinitely
      let unresponsiveSettled = false
      const unresponsiveEvent = new WorkerFetchEvent(request("/_next/static/chunks/hung-unresponsive.js")) as unknown as ExtendableEvent
      const unresponsivePending = warmPublicAssets(
        origin,
        ["/_next/static/chunks/hung-unresponsive.js"],
        assetsHandler,
        unresponsiveEvent,
        1,
      ).finally(() => { unresponsiveSettled = true })
      await vi.advanceTimersByTimeAsync(8_000)
      await expect(unresponsivePending).resolves.toBeUndefined()
      expect(unresponsiveSettled).toBe(true)
      expect(unhandled).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      process.off("unhandledRejection", onUnhandled)
      vi.useRealTimers()
    }
  })
})
