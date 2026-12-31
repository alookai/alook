import { afterEach, describe, expect, it, vi } from "vitest"
import { CacheFirst, NavigationRoute, NetworkFirst, Serwist, Strategy } from "serwist"
import { publicWorkerRuntimeCacheNames } from "../lib/service-worker/cache-identity"

const shellUrl = `/community-shell/${"a".repeat(64)}`
type WorkerListener = (event: MessageEvent & { waitUntil: (promise: Promise<unknown>) => void }) => unknown

class MockWorkerEvent extends Event {
  pending: Promise<unknown>[] = []
  waitUntil(promise: Promise<unknown>) { this.pending.push(promise) }
}
class MockWorkerFetchEvent extends MockWorkerEvent {
  request: Request
  constructor(type: string, init?: { request: Request }) {
    super(type)
    this.request = init?.request as Request
  }
}

function stubWorkerEventGlobals() {
  vi.stubGlobal("ExtendableEvent", MockWorkerEvent)
  vi.stubGlobal("FetchEvent", MockWorkerFetchEvent)
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules() })

async function workerWithLegacyWindow(navigate: (url: string) => Promise<unknown>) {
  const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
  const location = new URL("https://example.test/sw.js")
  const listeners = new Map<string, WorkerListener[]>()
  const client = { id: "legacy-document", url: "https://example.test/c/me", navigate: vi.fn(navigate),
    postMessage: vi.fn((_message: unknown, ports: MessagePort[]) => ports[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION })) }
  const storage = { keys: vi.fn(async () => [] as string[]), delete: vi.fn(async () => true),
    open: vi.fn(async () => ({ keys: async () => [] as Request[] })) }
  const worker = { location, skipWaiting: vi.fn(async () => undefined), registration: { scope: `${location.origin}/` },
    caches: storage, clients: { claim: vi.fn(async () => undefined), matchAll: vi.fn(async () => [client]) },
    __SW_MANIFEST: [{ url: shellUrl, revision: null }],
    addEventListener: (type: string, listener: WorkerListener) => {
      listeners.set(type, [...listeners.get(type) ?? [], listener])
    } }
  vi.spyOn(Serwist.prototype, "matchPrecache").mockResolvedValue(new Response("cached current shell"))
  vi.stubGlobal("self", worker)
  vi.stubGlobal("location", location)
  vi.stubGlobal("caches", storage)
  await import("./sw")
  return { worker, client, listeners }
}

describe("public worker activation", () => {
  it("skips waiting automatically and claims clients on activation without probing or force-navigating open windows", async () => {
    const { worker, client, listeners } = await workerWithLegacyWindow(async () => ({ id: "unexpected" }))
    expect(worker.skipWaiting).toHaveBeenCalledOnce()
    const pending: Promise<unknown>[] = []
    for (const listener of listeners.get("activate") ?? []) {
      listener({
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise)
        },
      } as never)
    }
    await Promise.all(pending)
    expect(worker.clients.claim).toHaveBeenCalledOnce()
    expect(client.postMessage).not.toHaveBeenCalled()
    expect(client.navigate).not.toHaveBeenCalled()
  })
  it("registers actual Blog strategies while keeping precache and sensitive request boundaries", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const listeners = vi.spyOn(Serwist.prototype, "addEventListeners")
    const location = new URL("https://example.test/sw.js")
    vi.stubGlobal("location", location)
    vi.stubGlobal("self", { skipWaiting: vi.fn(async () => undefined), location, __SW_MANIFEST: [{ url: shellUrl, revision: "fixture-shell" }, { url: "/icon-192.png", revision: "fixture" }, { url: "/favicon.ico", revision: "fixture-favicon" }, { url: "/_next/static/chunks/example.js", revision: "fixture-code" }], registration: { scope: `${location.origin}/` }, addEventListener: vi.fn() })
    await import("./sw")
    const serwist = listeners.mock.contexts[0]
    if (!(serwist instanceof Serwist)) throw new Error("Missing actual Serwist instance")
    const matched = (path: string, init?: RequestInit) => {
      const url = new URL(path, location)
      const request = new Request(url, init)
      return serwist.findMatchingRoute({ url, request, sameOrigin: url.origin === location.origin, event: new Event("fetch") as FetchEvent })
    }
    const match = (path: string, init?: RequestInit) => matched(path, init).route?.handler
    const names = publicWorkerRuntimeCacheNames()
    for (const [path, kind, StrategyClass] of [
      ["/blog-static/_next/static/chunks/article.js", "code", CacheFirst],
      ["/blog-static/_next/static/chunks/article.css", "code", CacheFirst],
      ["/blog-static/_next/static/6IhY41v62o9J7c32DmjH3/_buildManifest.js", "code", CacheFirst],
      ["/blog-static/_next/static/6IhY41v62o9J7c32DmjH3/_clientMiddlewareManifest.js", "code", CacheFirst],
      ["/blog-static/_next/static/6IhY41v62o9J7c32DmjH3/_ssgManifest.js", "code", CacheFirst],
      ["/blog-static/_next/static/media/font.woff2", "fonts", CacheFirst],
      ["/blog/_generated/0123456789abcdef-480.webp", "images", NetworkFirst],
      ["/blog/example-article/hero.webp", "images", NetworkFirst],
      ["/_next/static/chunks/lazy-feature.js", "assets", CacheFirst],
      ["/_next/static/media/pdf.worker.min.35m0adryw15hm.mjs", "assets", CacheFirst],
      ["/alook.svg", "assets", CacheFirst],
    ] as const) {
      const handler = match(path)
      expect(handler, path).toBeInstanceOf(StrategyClass)
      expect((handler as Strategy).cacheName, path).toBe(names[kind])
      expect(match(path, { headers: { Authorization: "fixture" } }), path).toBeUndefined()
      expect(match(`${path}?_rsc=fixture`), path).toBeUndefined()
    }
    expect(match("/icon-192.png")).toBe(serwist.precacheStrategy)
    expect(match("/_next/static/chunks/example.js")).toBe(serwist.precacheStrategy)
    for (const path of ["/favicon.ico?favicon.227o87hfvs4zs.ico", "/favicon.ico?favicon.abc123.ico"]) {
      const result = matched(path)
      expect(result.route?.handler, path).toBe(serwist.precacheStrategy)
      expect(result.params, path).toEqual(expect.objectContaining({ cacheKey: serwist.getPrecacheKeyForUrl("/favicon.ico") }))
      expect(match(path, { headers: { RSC: "1" } })).toBeUndefined()
    }
    for (const path of ["/favicon.ico?favicon.abc123.ico=", "/favicon.ico?favicon.abc123.ico&x=1", "/favicon.ico?%66avicon.abc123.ico", "/favicon.ico?__WB_REVISION__=fixture", "/_next/static/chunks/example.js?favicon.abc123.ico"]) expect(match(path), path).toBeUndefined()
    for (const path of ["/c", "/c/me/bots", "/c/channels/server/channel?seq=4"]) {
      const url = new URL(path, location)
      const request = new Request(url, { headers: { Cookie: "fixture" } })
      Object.defineProperty(request, "mode", { value: "navigate" })
      expect(serwist.findMatchingRoute({ url, request, sameOrigin: true, event: new Event("fetch") as FetchEvent }).route).toBeInstanceOf(NavigationRoute)
    }
    expect(match(shellUrl)).toBeDefined()
    expect(match(shellUrl, { headers: { Cookie: "fixture" } })).toBeUndefined()
    expect(match("/icon-192.png", { headers: { Cookie: "fixture" } })).toBeUndefined()
    for (const path of ["/api/auth/get-session", "/blog", "/blog/example-article", "/c/me", "https://other.test/blog/example-article/hero.webp"]) expect(match(path), path).toBeUndefined()
    const { isPublicAssetPath } = await import("../lib/service-worker/public-cache")
    expect(isPublicAssetPath("/version.json")).toBe(false)
    expect(match("/version.json", { mode: "same-origin", cache: "no-store", credentials: "omit", redirect: "error" })).toBeUndefined()
  })
  it.each(["public", "changed-shell", "private-asset"] as const)("installs only validated public shell and asset bytes: %s", async (scenario) => {
    vi.stubEnv("NODE_ENV", "production")
    const html = '<main data-community-shell="public">Application</main>'
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html))
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
    const path = `/community-shell/${hash}`
    const location = new URL("https://example.test/sw.js")
    const stored = new Map<string, Response>()
    const urlOf = (key: RequestInfo | URL) => typeof key === "string" ? new URL(key, location).href : key instanceof URL ? key.href : key.url
    const storage = {
      match: async (key: RequestInfo | URL) => stored.get(urlOf(key))?.clone(),
      open: async () => ({
        match: async (key: RequestInfo | URL) => stored.get(urlOf(key))?.clone(),
        put: async (key: RequestInfo | URL, response: Response) => { stored.set(urlOf(key), response.clone()) },
      }),
    }
    stubWorkerEventGlobals()
    vi.stubGlobal("location", location)
    vi.stubGlobal("caches", storage)
    vi.stubGlobal("self", { skipWaiting: vi.fn(async () => undefined), location, caches: storage, registration: { scope: `${location.origin}/` }, addEventListener: vi.fn(),
      __SW_MANIFEST: [{ url: path, revision: null }, { url: "/icon-192.png", revision: "fixture" }] })
    const network = vi.fn<typeof fetch>(async input => {
      const shell = new URL(urlOf(input)).pathname === path
      return new Response(shell ? scenario === "changed-shell" ? `${html}<script>globalThis.syntheticAnalytics=true</script>` : html : "Public icon", {
        headers: { "Content-Type": shell ? "text/html" : "image/png",
          "Cache-Control": !shell && scenario === "private-asset" ? "private, no-store" : "public, max-age=31536000, immutable" },
      })
    })
    vi.stubGlobal("fetch", network)
    const listeners = vi.spyOn(Serwist.prototype, "addEventListeners")
    await import("./sw")
    const serwist = listeners.mock.contexts[0]
    if (!(serwist instanceof Serwist)) throw new Error("Missing actual Serwist instance")
    const event = new MockWorkerEvent("install")
    const install = serwist.handleInstall(event as Parameters<Serwist["handleInstall"]>[0])
    const results = await Promise.allSettled([install, ...event.pending])
    if (scenario === "public") {
      expect(results.every(result => result.status === "fulfilled")).toBe(true)
      expect(stored.size).toBe(2)
      expect(await stored.get(new URL(path, location).href)?.clone().text()).toBe(html)
      const iconKey = serwist.getPrecacheKeyForUrl(new URL("/icon-192.png", location).href)!
      expect(await stored.get(iconKey)?.clone().text()).toBe("Public icon")
    } else {
      expect(results.some(result => result.status === "rejected")).toBe(true)
      const rejectedPath = scenario === "changed-shell" ? path : "/icon-192.png"
      const rejectedUrl = new URL(rejectedPath, location).href
      const key = serwist.getPrecacheKeyForUrl(rejectedUrl)!
      expect(stored.has(key)).toBe(false)
      for (const result of results) if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ name: "bad-precaching-response", details: { url: rejectedUrl, status: 200 } })
      }
    }
    expect(network).toHaveBeenCalledTimes(2)
    for (const [input] of network.mock.calls) {
      expect(input).toBeInstanceOf(Request)
      expect(input).toMatchObject({ credentials: "omit", redirect: "error" })
    }
  })
  it.each([true, false])("runs actual Serwist activation and claims only with the current cached shell: %s", async available => {
    const html = '<main data-community-shell="public">Application</main>'
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html))
    const path = `/community-shell/${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`
    const stored = new Map<string, Response>()
    const names = new Set(["alook-public-precache-v0", "alook-public-precache-v1", "alook-public-v99-runtime", "unrelated-cache"])
    const storage = { keys: vi.fn(async () => [...names]), delete: vi.fn(async (name: string) => names.delete(name)),
      open: vi.fn(async (name: string) => { names.add(name); return { keys: async () => [] as Request[], match: async (key: string) => stored.get(key)?.clone() } }) }
    const added = vi.spyOn(Serwist.prototype, "addEventListeners")
    const listeners = new Map<string, Array<(event: { waitUntil: (promise: Promise<unknown>) => void }) => unknown>>()
    const location = new URL("https://example.test/sw.js")
    const worker = { skipWaiting: vi.fn(async () => undefined), __SW_MANIFEST: [{ url: path, revision: null }], location, caches: storage, registration: { scope: "https://example.test/" }, clients: { claim: vi.fn(async () => undefined), matchAll: vi.fn(async () => []) },
      addEventListener: (type: string, listener: (event: { waitUntil: (promise: Promise<unknown>) => void }) => unknown) => listeners.set(type, [...listeners.get(type) ?? [], listener]) }
    vi.stubGlobal("self", worker)
    vi.stubGlobal("location", location)
    vi.stubGlobal("caches", storage)
    await import("./sw")
    const serwist = added.mock.contexts[0]
    if (!(serwist instanceof Serwist)) throw new Error("Missing actual Serwist instance")
    if (available) stored.set(serwist.getPrecacheKeyForUrl(path)!, new Response(html, { headers: { "Content-Type": "text/html" } }))
    const pending: Promise<unknown>[] = []
    for (const listener of listeners.get("activate") ?? []) listener({ waitUntil: promise => { pending.push(promise) } })
    if (available) await Promise.all(pending)
    else await expect(Promise.all(pending)).rejects.toThrow("Current community shell unavailable")
    expect(worker.clients.claim).toHaveBeenCalledTimes(available ? 1 : 0)
    expect(names).toEqual(new Set(["alook-public-precache-v1", "unrelated-cache"]))
    expect(storage.delete.mock.calls.map(([name]) => name)).toEqual(["alook-public-precache-v0", "alook-public-v99-runtime"])
    expect(storage.open).toHaveBeenCalledWith("alook-public-precache-v1")
    expect(listeners.has("fetch")).toBe(true)
  })
})

it.each(["probe", "probe-no-port", "unrelated"] as const)("handles worker version probe and ignores unrelated messages: %s", async scenario => {
  const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
  const { WORKER_VERSION_PROBE } = await import("../lib/service-worker/business-upgrade")
  const { WEB_BUILD_ID } = await import("../lib/web-build")
  const location = new URL("https://example.test/sw.js")
  const match = vi.spyOn(Serwist.prototype, "matchPrecache").mockResolvedValue(new Response("cached current shell"))
  const handlers: Array<(event: MessageEvent & { waitUntil: (value: Promise<unknown>) => void }) => void> = []
  const clients = { matchAll: vi.fn(async () => []), claim: vi.fn() }
  vi.stubGlobal("location", location)
  vi.stubGlobal("self", { location, skipWaiting: vi.fn(async () => undefined), registration: { scope: "https://example.test/" }, clients, __SW_MANIFEST: [{ url: shellUrl, revision: null }], addEventListener: (type: string, handler: typeof handlers[number]) => { if (type === "message") handlers.push(handler) } })
  await import("./sw")
  const reply = vi.fn()
  const pending: Promise<unknown>[] = []
  const data = { type: scenario.startsWith("probe") ? WORKER_VERSION_PROBE : "unrelated" }
  handlers.at(-1)!({
    data,
    source: { id: "document" },
    ports: scenario === "probe-no-port" ? [] : [{ postMessage: reply }],
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise)
    },
  } as never)
  await Promise.all(pending)
  expect(pending).toHaveLength(0)
  expect(match).not.toHaveBeenCalled()
  if (scenario === "probe") expect(reply).toHaveBeenCalledWith({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
  else expect(reply).not.toHaveBeenCalled()
})

it.each(["completed", "refused"] as const)("holds legacy alook:current-document reply until navigation is %s", async outcome => {
  const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
  const { CURRENT_DOCUMENT_REQUEST } = await import("../lib/service-worker/business-upgrade")
  const { WEB_BUILD_ID } = await import("../lib/web-build")
  let started!: () => void
  const navigationStarted = new Promise<void>(resolve => { started = resolve })
  let finish!: (value: unknown) => void
  const navigation = new Promise<unknown>(resolve => { finish = resolve })
  const { client, listeners } = await workerWithLegacyWindow(() => {
    started()
    return navigation
  })
  const reply = vi.fn()
  const pending: Promise<unknown>[] = []
  for (const listener of listeners.get("message") ?? []) {
    listener({
      data: {
        type: CURRENT_DOCUMENT_REQUEST,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        buildId: WEB_BUILD_ID,
      },
      source: { id: client.id },
      ports: [{ postMessage: reply }],
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise) },
    } as never)
  }
  const processing = Promise.all(pending)
  try {
    await navigationStarted
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(client.navigate).toHaveBeenCalledOnce()
    expect(reply).not.toHaveBeenCalled()
  } finally {
    finish(outcome === "refused" ? null : { id: "new-document" })
    await processing
  }
  expect(reply).toHaveBeenCalledExactlyOnceWith({ navigating: outcome === "completed" })
})

it.each([
  "navigate-community",
  "navigate-invite",
  "legacy-without-build-id",
  "retry-marker",
  "current-marker",
  "missing-source",
  "source-without-id",
  "wrong-version",
  "wrong-build",
  "missing-shell",
  "missing-client",
  "cross-origin",
  "non-business-pricing",
  "navigation-refused",
  "navigation-rejected",
  "navigation-sync-throw",
  "matchall-rejected",
] as const)("handles legacy alook:current-document requests fail-closed: %s", async scenario => {
  const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
  const { CURRENT_DOCUMENT_REQUEST, businessUpdateUrl } = await import("../lib/service-worker/business-upgrade")
  const { WEB_BUILD_ID } = await import("../lib/web-build")
  const location = new URL("https://example.test/sw.js")
  vi.spyOn(Serwist.prototype, "matchPrecache").mockResolvedValue(
    scenario === "missing-shell" ? undefined : new Response("cached current shell"),
  )
  const handlers: WorkerListener[] = []
  const markerSearch = scenario === "current-marker" || scenario === "retry-marker"
    ? new URL(businessUpdateUrl("https://example.test/c/me", BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)!).search
    : ""
  const clientUrl = scenario === "navigate-invite"
    ? "https://example.test/c/invite/abc123"
    : scenario === "cross-origin"
      ? "https://other.test/c/me"
      : scenario === "non-business-pricing"
        ? "https://example.test/pricing"
        : `https://example.test/c/me${markerSearch}`
  const client = {
    id: "document",
    url: clientUrl,
    navigate: vi.fn((_url: string) => {
      if (scenario === "navigation-sync-throw") throw new TypeError("Sync navigation error")
      if (scenario === "navigation-rejected") return Promise.reject(new TypeError("WebView navigation rejected"))
      return Promise.resolve(scenario === "navigation-refused" ? null : { id: "new-document" })
    }),
    postMessage: vi.fn(),
  }
  const clients = {
    matchAll: vi.fn(async () => {
      if (scenario === "matchall-rejected") throw new Error("matchAll failed")
      return scenario === "missing-client" ? [] : [client]
    }),
    claim: vi.fn(),
  }
  vi.stubGlobal("location", location)
  vi.stubGlobal("self", {
    location,
    skipWaiting: vi.fn(async () => undefined),
    registration: { scope: "https://example.test/" },
    clients,
    __SW_MANIFEST: [{ url: shellUrl, revision: null }],
    addEventListener: (type: string, handler: WorkerListener) => {
      if (type === "message") handlers.push(handler)
    },
  })
  await import("./sw")

  const reply = vi.fn()
  const pending: Promise<unknown>[] = []
  const data = {
    type: CURRENT_DOCUMENT_REQUEST,
    schemaVersion: scenario === "wrong-version" ? BUSINESS_SCHEMA_VERSION - 1 : BUSINESS_SCHEMA_VERSION,
    ...(scenario === "legacy-without-build-id"
      ? {}
      : { buildId: scenario === "wrong-build" ? "another-build" : WEB_BUILD_ID }),
    explicitRetry: scenario === "retry-marker",
  }
  const source = scenario === "missing-source"
    ? null
    : scenario === "source-without-id"
      ? {}
      : { id: "document" }
  handlers.at(-1)!({
    data,
    source,
    ports: [{ postMessage: reply }],
    waitUntil: (promise: Promise<unknown>) => { pending.push(promise) },
  } as never)
  await Promise.all(pending)

  expect(pending).toHaveLength(1)
  const navigates = scenario === "navigate-community"
    || scenario === "navigate-invite"
    || scenario === "legacy-without-build-id"
    || scenario === "retry-marker"
  expect(reply).toHaveBeenCalledExactlyOnceWith({ navigating: navigates })

  const skippedLookup = scenario === "missing-source"
    || scenario === "source-without-id"
    || scenario === "wrong-version"
    || scenario === "wrong-build"
    || scenario === "missing-shell"
  if (skippedLookup) {
    expect(clients.matchAll).not.toHaveBeenCalled()
  } else {
    expect(clients.matchAll).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true })
  }

  const attemptedNavigate = navigates
    || scenario === "navigation-refused"
    || scenario === "navigation-rejected"
    || scenario === "navigation-sync-throw"
  expect(client.navigate).toHaveBeenCalledTimes(attemptedNavigate ? 1 : 0)
  if (navigates) {
    const baseHref = scenario === "navigate-invite"
      ? "https://example.test/c/invite/abc123"
      : "https://example.test/c/me"
    expect(client.navigate).toHaveBeenCalledWith(
      businessUpdateUrl(baseHref, BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID),
    )
  }
})

it("handles WARM_COMMUNITY_ENTRY_ASSETS only on matching buildId, skipping cached hits and warming misses outside install/activate", async () => {
  vi.stubEnv("NODE_ENV", "production")
  const fakeIndexedDB = await import("fake-indexeddb")
  for (const [name, value] of Object.entries(fakeIndexedDB)) if (name.startsWith("IDB")) vi.stubGlobal(name, value)
  vi.stubGlobal("indexedDB", new fakeIndexedDB.IDBFactory())
  stubWorkerEventGlobals()
  const { WARM_COMMUNITY_ENTRY_ASSETS } = await import("../lib/service-worker/business-upgrade")
  const { WEB_BUILD_ID } = await import("../lib/web-build")
  const location = new URL("https://example.test/sw.js")
  const appAssetsCache = publicWorkerRuntimeCacheNames().assets
  const stored = new Map<string, Map<string, Response>>()
  const urlOf = (key: RequestInfo | URL) => typeof key === "string" ? new URL(key, location).href : key instanceof URL ? key.href : key.url
  const existingUrl = `${location.origin}/_next/static/chunks/w2-hit.js`
  const missUrl = `${location.origin}/_next/static/chunks/w2-miss.js`
  const badUrl = `${location.origin}/_next/static/chunks/w2-bad.js`
  stored.set(appAssetsCache, new Map([
    [existingUrl, new Response("cached-hit", { headers: { "Content-Type": "application/javascript", "Cache-Control": "public, max-age=31536000, immutable" } })],
  ]))

  const storage = {
    keys: vi.fn(async () => [...stored.keys()]),
    delete: vi.fn(async (name: string) => stored.delete(name)),
    match: async (key: RequestInfo | URL, opts?: MultiCacheQueryOptions) => {
      if (opts?.cacheName) return stored.get(opts.cacheName)?.get(urlOf(key))?.clone()
      for (const map of stored.values()) {
        const found = map.get(urlOf(key))
        if (found) return found.clone()
      }
      return undefined
    },
    open: async (name: string) => {
      if (!stored.has(name)) stored.set(name, new Map())
      const map = stored.get(name)!
      return {
        match: async (key: RequestInfo | URL) => map.get(urlOf(key))?.clone(),
        put: async (key: RequestInfo | URL, value: Response) => { map.set(urlOf(key), value.clone()) },
        delete: async (key: RequestInfo | URL) => map.delete(urlOf(key)),
        keys: async () => [...map.keys()].map(url => new Request(url)),
      }
    },
  }
  const network = vi.fn<typeof fetch>(async input => {
    const pathname = new URL(urlOf(input)).pathname
    if (pathname.endsWith("w2-bad.js")) {
      return new Response("<html>error</html>", { status: 200, headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=60" } })
    }
    return new Response("fresh-w2", { status: 200, headers: { "Content-Type": "application/javascript", "Cache-Control": "public, max-age=31536000, immutable" } })
  })
  const listeners = new Map<string, WorkerListener[]>()
  vi.stubGlobal("fetch", network)
  vi.stubGlobal("caches", storage)
  vi.stubGlobal("location", location)
  vi.stubGlobal("self", {
    location,
    caches: storage,
    fetch: network,
    skipWaiting: vi.fn(async () => undefined),
    registration: { scope: `${location.origin}/` },
    clients: { claim: vi.fn(async () => undefined), matchAll: vi.fn(async () => []) },
    __SW_MANIFEST: [{ url: shellUrl, revision: null }],
    __ALOOK_COMMUNITY_ENTRY_ASSETS: [
      "/_next/static/chunks/w2-hit.js",
      "/_next/static/chunks/w2-miss.js",
      "/_next/static/chunks/w2-bad.js",
    ],
    addEventListener: (type: string, listener: WorkerListener) => {
      listeners.set(type, [...listeners.get(type) ?? [], listener])
    },
  })
  await import("./sw")

  const mismatchEvent = Object.assign(new MockWorkerEvent("message"), {
    data: { type: WARM_COMMUNITY_ENTRY_ASSETS, buildId: "different-build" },
    ports: [],
  })
  for (const listener of listeners.get("message") ?? []) {
    listener(mismatchEvent as never)
  }
  expect(mismatchEvent.pending).toHaveLength(0)
  expect(network).not.toHaveBeenCalled()

  const matchEvent = Object.assign(new MockWorkerEvent("message"), {
    data: { type: WARM_COMMUNITY_ENTRY_ASSETS, buildId: WEB_BUILD_ID },
    ports: [],
  })
  for (const listener of listeners.get("message") ?? []) {
    listener(matchEvent as never)
  }
  expect(matchEvent.pending).toHaveLength(1)
  while (matchEvent.pending.length > 0) {
    const batch = matchEvent.pending.splice(0)
    await Promise.all(batch)
  }

  expect(network).toHaveBeenCalledTimes(2)
  const fetchedUrls = network.mock.calls.map(([input]) => urlOf(input))
  expect(fetchedUrls).not.toContain(existingUrl)
  expect(fetchedUrls).toContain(missUrl)
  expect(fetchedUrls).toContain(badUrl)
  for (const [, init] of network.mock.calls) {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" })
  }
  expect(await stored.get(appAssetsCache)?.get(missUrl)?.clone().text()).toBe("fresh-w2")
  expect(stored.get(appAssetsCache)?.has(badUrl)).toBe(false)
})

it("warms the active non-en locale dict asset via __ALOOK_LOCALE_DICT_URLS and ignores unknown locales", async () => {
  vi.stubEnv("NODE_ENV", "production")
  const fakeIndexedDB = await import("fake-indexeddb")
  for (const [name, value] of Object.entries(fakeIndexedDB)) {
    if (name.startsWith("IDB")) vi.stubGlobal(name, value)
  }
  vi.stubGlobal("indexedDB", new fakeIndexedDB.IDBFactory())
  stubWorkerEventGlobals()
  const { WARM_COMMUNITY_ENTRY_ASSETS } = await import("../lib/service-worker/business-upgrade")
  const { WEB_BUILD_ID } = await import("../lib/web-build")
  const location = new URL("https://example.test/sw.js")
  const appAssetsCache = publicWorkerRuntimeCacheNames().assets
  const stored = new Map<string, Map<string, Response>>()
  const urlOf = (key: RequestInfo | URL) =>
    typeof key === "string" ? new URL(key, location).href : key instanceof URL ? key.href : key.url
  const dictPath = "/_next/static/i18n/zh-CN.0123456789ab.js"
  const dictUrl = `${location.origin}${dictPath}`
  const entryPath = "/_next/static/chunks/w2-locale.js"
  const entryUrl = `${location.origin}${entryPath}`

  const storage = {
    keys: vi.fn(async () => [...stored.keys()]),
    delete: vi.fn(async (name: string) => stored.delete(name)),
    match: async (key: RequestInfo | URL, opts?: MultiCacheQueryOptions) => {
      if (opts?.cacheName) return stored.get(opts.cacheName)?.get(urlOf(key))?.clone()
      for (const map of stored.values()) {
        const found = map.get(urlOf(key))
        if (found) return found.clone()
      }
      return undefined
    },
    open: async (name: string) => {
      if (!stored.has(name)) stored.set(name, new Map())
      const map = stored.get(name)!
      return {
        match: async (key: RequestInfo | URL) => map.get(urlOf(key))?.clone(),
        put: async (key: RequestInfo | URL, value: Response) => { map.set(urlOf(key), value.clone()) },
        delete: async (key: RequestInfo | URL) => map.delete(urlOf(key)),
        keys: async () => [...map.keys()].map(url => new Request(url)),
      }
    },
  }
  const network = vi.fn<typeof fetch>(async () => new Response("warm-asset", {
    status: 200,
    headers: {
      "Content-Type": "application/javascript",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  }))
  const listeners = new Map<string, WorkerListener[]>()
  vi.stubGlobal("fetch", network)
  vi.stubGlobal("caches", storage)
  vi.stubGlobal("location", location)
  vi.stubGlobal("self", {
    location,
    caches: storage,
    fetch: network,
    skipWaiting: vi.fn(async () => undefined),
    registration: { scope: `${location.origin}/` },
    clients: { claim: vi.fn(async () => undefined), matchAll: vi.fn(async () => []) },
    __SW_MANIFEST: [{ url: shellUrl, revision: null }],
    __ALOOK_COMMUNITY_ENTRY_ASSETS: [entryPath],
    __ALOOK_LOCALE_DICT_URLS: { "zh-CN": dictPath },
    addEventListener: (type: string, listener: WorkerListener) => {
      listeners.set(type, [...listeners.get(type) ?? [], listener])
    },
  })
  await import("./sw")

  const unknownEvent = Object.assign(new MockWorkerEvent("message"), {
    data: { type: WARM_COMMUNITY_ENTRY_ASSETS, buildId: WEB_BUILD_ID, locale: "toString" },
    ports: [],
  })
  for (const listener of listeners.get("message") ?? []) listener(unknownEvent as never)
  while (unknownEvent.pending.length > 0) await Promise.all(unknownEvent.pending.splice(0))
  expect(stored.get(appAssetsCache)?.has(entryUrl)).toBe(true)
  expect(stored.get(appAssetsCache)?.has(dictUrl)).toBe(false)

  const zhEvent = Object.assign(new MockWorkerEvent("message"), {
    data: { type: WARM_COMMUNITY_ENTRY_ASSETS, buildId: WEB_BUILD_ID, locale: "zh-CN" },
    ports: [],
  })
  for (const listener of listeners.get("message") ?? []) listener(zhEvent as never)
  while (zhEvent.pending.length > 0) await Promise.all(zhEvent.pending.splice(0))
  expect(stored.get(appAssetsCache)?.has(dictUrl)).toBe(true)
})

describe("community shell navigation strategy", () => {
  async function setupNavigationWorker(networkImpl: typeof fetch) {
    vi.stubEnv("NODE_ENV", "production")
    stubWorkerEventGlobals()
    const location = new URL("https://example.test/sw.js"), shellHref = new URL(shellUrl, location).href
    const urlOf = (key: RequestInfo | URL) => typeof key === "string" ? new URL(key, location).href : key instanceof URL ? key.href : key.url
    const shell = () => new Response("<main>precached-shell</main>", { status: 200, headers: { "Content-Type": "text/html" } })
    const cachePut = vi.fn(async () => undefined)
    const matchKey = async (key: RequestInfo | URL) => urlOf(key) === shellHref ? shell() : undefined
    const storage = { keys: vi.fn(async () => [] as string[]), delete: vi.fn(async () => true), match: vi.fn(matchKey), open: vi.fn(async () => ({ keys: async () => [] as Request[], match: matchKey, put: cachePut })) }
    const listeners = vi.spyOn(Serwist.prototype, "addEventListeners")
    const network = vi.fn<typeof fetch>(networkImpl)
    vi.stubGlobal("fetch", network); vi.stubGlobal("location", location); vi.stubGlobal("caches", storage)
    vi.stubGlobal("self", { location, caches: storage, fetch: network, skipWaiting: vi.fn(async () => undefined), registration: { scope: `${location.origin}/` }, clients: { claim: vi.fn(async () => undefined), matchAll: vi.fn(async () => []) }, __SW_MANIFEST: [{ url: shellUrl, revision: null }], addEventListener: vi.fn() })
    await import("./sw")
    const serwist = listeners.mock.contexts[0]
    if (!(serwist instanceof Serwist)) throw new Error("Missing actual Serwist instance")
    const navigate = (path: string, cache: RequestCache = "default") => {
      const url = new URL(path, location), request = new Request(url, { cache, headers: { Cookie: "session=private" } })
      Object.defineProperty(request, "mode", { value: "navigate" })
      const event = new MockWorkerFetchEvent("fetch", { request }) as unknown as FetchEvent
      return { url, request, event, matched: serwist.findMatchingRoute({ url, request, sameOrigin: true, event }) }
    }
    return { network, cachePut, navigate }
  }

  it("serves normal, satisfied, older-schema, and malformed ?__alook_schema_update navigations 0ms Cache-First", async () => {
    const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
    const { WEB_BUILD_ID } = await import("../lib/web-build")
    const { network, navigate } = await setupNavigationWorker(async () => new Response("unexpected-network"))
    for (const path of [
      "/c/me",
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`,
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}~2`,
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}`,
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION - 1}:older-build`,
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION - 1}`,
      "/c/me?__alook_schema_update=garbage",
      "/c/me?__alook_schema_update=0:next",
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}:bad/id`,
    ]) {
      const nav = navigate(path, "default")
      expect(nav.matched.route, path).toBeInstanceOf(NavigationRoute)
      const response = await nav.matched.route!.handler.handle({ url: nav.url, request: nav.request, event: nav.event, params: nav.matched.params })
      expect(await response.text(), path).toBe("<main>precached-shell</main>")
    }
    expect(network).not.toHaveBeenCalled()
  })

  it("bypasses stale precache with cache:no-store fetch on valid upgrade markers, tolerates slow 5G, and falls back on offline/5xx/8s timeout", async () => {
    const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
    let mode: "online" | "slow-3s" | "offline" | "502" | "timeout" = "online"
    const { network, cachePut, navigate } = await setupNavigationWorker(async (input, init) => {
      expect(input).toBeInstanceOf(Request)
      expect((input as Request).mode).not.toBe("navigate")
      expect((input as Request).cache).toBe("no-store")
      expect((input as Request).credentials).toBe("same-origin")
      expect((input as Request).redirect).toBe("manual")
      if (mode === "offline") throw new TypeError("Failed to fetch")
      if (mode === "502") return new Response("Bad Gateway", { status: 502 })
      if (mode === "slow-3s") {
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response("<main>fresh-5g-html</main>", { status: 200, headers: { "Content-Type": "text/html" } })), 3_000)
          init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")) }, { once: true })
        })
      }
      if (mode === "timeout") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
        })
      }
      return new Response("<main>fresh-network-html</main>", { status: 200, headers: { "Content-Type": "text/html" } })
    })
    const runUpgrade = async (path: string) => {
      const nav = navigate(path, "default")
      expect(nav.matched.route, path).toBeInstanceOf(NavigationRoute)
      return nav.matched.route!.handler.handle({ url: nav.url, request: nav.request, event: nav.event, params: nav.matched.params })
    }

    const upgradePaths = [
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}:next-build`,
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}:next-build~2`,
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}:other-build`,
      `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}`,
    ]
    for (const path of upgradePaths) {
      expect(await (await runUpgrade(path)).text(), path).toBe("<main>fresh-network-html</main>")
    }
    expect(network).toHaveBeenCalledTimes(upgradePaths.length)

    for (const failure of ["offline", "502"] as const) {
      mode = failure
      expect(await (await runUpgrade(upgradePaths[0]!)).text(), failure).toBe("<main>precached-shell</main>")
    }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      mode = "slow-3s"
      const slow = runUpgrade(upgradePaths[0]!)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(await (await slow).text()).toBe("<main>fresh-5g-html</main>")

      mode = "timeout"
      let upgradeSettled = false
      const timedOut = runUpgrade(upgradePaths[0]!).finally(() => { upgradeSettled = true })
      await vi.advanceTimersByTimeAsync(7_999)
      expect(upgradeSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(upgradeSettled).toBe(true)
      expect(await (await timedOut).text()).toBe("<main>precached-shell</main>")
    } finally { vi.useRealTimers() }
    expect(cachePut).not.toHaveBeenCalled()
  })

  it("buffers 2xx upgradeNavigation HTML responses preserving status/headers and falls back when a streaming body stalls past 8s", async () => {
    const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
    let scenario: "ok" | "stalled-body" = "ok"
    let rawResponse: Response | undefined
    const arrayBufferSpy = vi.fn()
    const { navigate } = await setupNavigationWorker(async (_input, init) => {
      if (scenario === "stalled-body") {
        const stalledStream = new ReadableStream<Uint8Array>({
          start() {
            // Never enqueues or closes until aborted.
          },
        })
        const res = new Response(stalledStream, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })
        init?.signal?.addEventListener("abort", () => {
          void stalledStream.cancel().catch(() => {})
        }, { once: true })
        return res
      }
      rawResponse = new Response("<main>buffered-upgrade-shell</main>", {
        status: 200,
        statusText: "OK",
        headers: { "Content-Type": "text/html; charset=utf-8", "X-Alook-Shell": "v-next" },
      })
      const originalArrayBuffer = rawResponse.arrayBuffer.bind(rawResponse)
      vi.spyOn(rawResponse, "arrayBuffer").mockImplementation(() => {
        arrayBufferSpy()
        return originalArrayBuffer()
      })
      return rawResponse
    })

    const upgradePath = `/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}:next-buffered`
    const navOk = navigate(upgradePath, "default")
    const buffered = await navOk.matched.route!.handler.handle({
      url: navOk.url,
      request: navOk.request,
      event: navOk.event,
      params: navOk.matched.params,
    })
    expect(arrayBufferSpy).toHaveBeenCalledTimes(1)
    expect(buffered).not.toBe(rawResponse)
    expect(buffered.status).toBe(200)
    expect(buffered.statusText).toBe("OK")
    expect(buffered.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(buffered.headers.get("x-alook-shell")).toBe("v-next")
    expect(await buffered.text()).toBe("<main>buffered-upgrade-shell</main>")

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on("unhandledRejection", onUnhandled)
    try {
      scenario = "stalled-body"
      const navStalled = navigate(upgradePath, "default")
      let settled = false
      const pending = navStalled.matched.route!.handler.handle({
        url: navStalled.url,
        request: navStalled.request,
        event: navStalled.event,
        params: navStalled.matched.params,
      }).finally(() => { settled = true })

      await vi.advanceTimersByTimeAsync(7_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      expect(await (await pending).text()).toBe("<main>precached-shell</main>")
      expect(unhandled).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      process.off("unhandledRejection", onUnhandled)
      vi.useRealTimers()
    }
  })

  it("uses WebKit-safe non-navigate cache:no-store redirect:manual fetch on reload and no-cache, passes opaqueredirect through, and falls back on 4xx/5xx/offline/4s timeout", async () => {
    let mode: "online" | "slow-2.5s" | "offline" | "timeout" | "404" | "502" | "opaqueredirect" = "online"
    const opaqueRedirect = new Response(null, { status: 200 })
    Object.defineProperty(opaqueRedirect, "type", { value: "opaqueredirect" })
    const { network, cachePut, navigate } = await setupNavigationWorker(async (input, init) => {
      expect(input).toBeInstanceOf(Request)
      expect((input as Request).mode).not.toBe("navigate")
      expect((input as Request).cache).toBe("no-store")
      expect((input as Request).redirect).toBe("manual")
      if (mode === "offline") throw new TypeError("Failed to fetch")
      if (mode === "404") return new Response("Not Found", { status: 404 })
      if (mode === "502") return new Response("Bad Gateway", { status: 502 })
      if (mode === "opaqueredirect") return opaqueRedirect
      if (mode === "slow-2.5s") {
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response("<main>fresh-5g-reload</main>", { status: 200, headers: { "Content-Type": "text/html" } })), 2_500)
          init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")) }, { once: true })
        })
      }
      if (mode === "timeout") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
        })
      }
      return new Response("<main>fresh-network-html</main>", { status: 200, headers: { "Content-Type": "text/html" } })
    })
    const runReload = async (cache: RequestCache = "reload") => {
      const nav = navigate("/c/me", cache)
      expect(nav.matched.route).toBeInstanceOf(NavigationRoute)
      return nav.matched.route!.handler.handle({ url: nav.url, request: nav.request, event: nav.event, params: nav.matched.params })
    }

    expect(await (await runReload("reload")).text()).toBe("<main>fresh-network-html</main>")
    expect(await (await runReload("no-cache")).text()).toBe("<main>fresh-network-html</main>")
    expect(network).toHaveBeenCalledTimes(2)

    mode = "opaqueredirect"
    expect(await runReload("reload")).toBe(opaqueRedirect)

    for (const failure of ["offline", "404", "502"] as const) {
      mode = failure
      expect(await (await runReload("reload")).text(), failure).toBe("<main>precached-shell</main>")
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      mode = "slow-2.5s"
      const slow = runReload("reload")
      await vi.advanceTimersByTimeAsync(2_500)
      expect(await (await slow).text()).toBe("<main>fresh-5g-reload</main>")

      mode = "timeout"
      let reloadSettled = false
      const pending = runReload("no-cache").finally(() => { reloadSettled = true })
      await vi.advanceTimersByTimeAsync(3_999)
      expect(reloadSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(reloadSettled).toBe(true)
      expect(await (await pending).text()).toBe("<main>precached-shell</main>")
    } finally { vi.useRealTimers() }
    expect(cachePut).not.toHaveBeenCalled()
  })

  it("handles explicit SKIP_WAITING message via event.waitUntil(self.skipWaiting())", async () => {
    vi.stubEnv("NODE_ENV", "production")
    stubWorkerEventGlobals()
    const location = new URL("https://example.test/sw.js")
    const skipWaiting = vi.fn(async () => undefined)
    const handlers: WorkerListener[] = []
    vi.stubGlobal("location", location)
    vi.stubGlobal("self", {
      location,
      skipWaiting,
      registration: { scope: "https://example.test/" },
      clients: { matchAll: vi.fn(async () => []), claim: vi.fn() },
      __SW_MANIFEST: [{ url: shellUrl, revision: null }],
      addEventListener: (type: string, handler: WorkerListener) => {
        if (type === "message") handlers.push(handler)
      },
    })
    await import("./sw")
    skipWaiting.mockClear()

    const pending: Promise<unknown>[] = []
    handlers.at(-1)!({
      data: { type: "SKIP_WAITING" },
      ports: [],
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise) },
    } as never)
    expect(skipWaiting).toHaveBeenCalledTimes(1)
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
  })

  it("handles web notification show, dismiss, clear, and click events in the worker", async () => {
    vi.stubEnv("NODE_ENV", "production")
    stubWorkerEventGlobals()
    const {
      WEB_NOTIFICATION_CLEAR_VIEWER,
      WEB_NOTIFICATION_DISMISS_CONVERSATION,
      WEB_NOTIFICATION_SHOW,
    } = await import("../lib/service-worker/web-notifications")
    const location = new URL("https://example.test/sw.js")
    const listeners = new Map<string, WorkerListener[]>()
    const showNotification = vi.fn(async () => undefined)
    const closeExisting = vi.fn()
    const getNotifications = vi.fn(async () => [
      { tag: "alook:conv:viewer_1:dm_1", data: { viewerUserId: "viewer_1" }, close: closeExisting },
    ])
    const openWindow = vi.fn(async () => null)
    vi.stubGlobal("location", location)
    vi.stubGlobal("self", {
      location,
      skipWaiting: vi.fn(async () => undefined),
      registration: { scope: "https://example.test/", showNotification, getNotifications },
      clients: { matchAll: vi.fn(async () => []), openWindow, claim: vi.fn() },
      __SW_MANIFEST: [{ url: shellUrl, revision: null }],
      addEventListener: (type: string, handler: WorkerListener) => {
        listeners.set(type, [...listeners.get(type) ?? [], handler])
      },
    })
    await import("./sw")

    const dispatchMessage = async (data: unknown) => {
      const pending: Promise<unknown>[] = []
      listeners.get("message")!.at(-1)!({
        data,
        ports: [],
        waitUntil: (promise: Promise<unknown>) => { pending.push(promise) },
      } as never)
      await Promise.all(pending)
    }

    const notificationData = {
      version: 1,
      notificationId: "v1:viewer_1:msg_1",
      viewerUserId: "viewer_1",
      targetId: "dm_1",
      messageId: "msg_1",
      href: "/c/me/dm_1",
      pathname: "/c/me/dm_1",
    }
    await dispatchMessage({
      type: WEB_NOTIFICATION_SHOW,
      payload: { title: "Alice", body: "Hello", data: notificationData },
    })
    expect(showNotification).toHaveBeenCalledOnce()

    await dispatchMessage({
      type: WEB_NOTIFICATION_DISMISS_CONVERSATION,
      viewerUserId: "viewer_1",
      targetId: "dm_1",
    })
    await dispatchMessage({
      type: WEB_NOTIFICATION_CLEAR_VIEWER,
      viewerUserId: "viewer_1",
    })
    expect(closeExisting).toHaveBeenCalledTimes(2)

    const clickClose = vi.fn()
    const clickPending: Promise<unknown>[] = []
    listeners.get("notificationclick")!.at(-1)!({
      notification: { data: notificationData, close: clickClose },
      waitUntil: (promise: Promise<unknown>) => { clickPending.push(promise) },
    } as never)
    await Promise.all(clickPending)
    expect(clickClose).toHaveBeenCalledOnce()
    expect(openWindow).toHaveBeenCalledWith("https://example.test/c/me/dm_1")
  })
})
