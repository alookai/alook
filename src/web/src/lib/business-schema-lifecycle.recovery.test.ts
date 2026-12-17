import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { CURRENT_DOCUMENT_REQUEST, WORKER_VERSION_PROBE } from "./service-worker/business-upgrade"
import { extractMetaWebBuildId, isChunkLoadError } from "./service-worker/document-update-probe"
import { WEB_BUILD_ID } from "./web-build"
import {
  businessSchemaLifecycle,
  discoverDocumentUpdate,
  isDocumentCleanForAutoUpdate,
  maybeAutoUpdateHiddenDocument,
  noteAvailableDocumentBuild,
  notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  registerBusinessSchemaOwner,
  reloadForLatestDocument,
  requestDocumentBuildUpdate,
} from "./business-schema-lifecycle"

class FakeChannel {
  port1 = { onmessage: null as ((event: { data: unknown }) => void) | null, close: vi.fn() }
  port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }), close: vi.fn() }
}

type FakeWorker = EventTarget & {
  state: ServiceWorkerState
  postMessage: ReturnType<typeof vi.fn>
}

function makeWorker(
  identity: { schemaVersion: number; buildId?: string } | null,
  options?: {
    state?: ServiceWorkerState
    navigating?: boolean
    onSkipWaiting?: () => void
    onProbe?: (port: { postMessage(data: unknown): void }) => void
  },
): FakeWorker {
  const target = new EventTarget() as FakeWorker
  target.state = options?.state ?? "activated"
  target.postMessage = vi.fn((message: { type: string }, ports?: Array<{ postMessage(data: unknown): void }>) => {
    if (message.type === WORKER_VERSION_PROBE) {
      if (options?.onProbe) {
        options.onProbe(ports![0]!)
        return
      }
      if (identity !== null) ports?.[0]?.postMessage(identity)
      return
    }
    if (message.type === "SKIP_WAITING") {
      options?.onSkipWaiting?.()
      return
    }
    if (message.type === CURRENT_DOCUMENT_REQUEST) {
      ports?.[0]?.postMessage({ navigating: options?.navigating ?? true })
    }
  })
  return target
}

function setupEnv(options?: {
  href?: string
  visibilityState?: DocumentVisibilityState
  active?: FakeWorker | null
  waiting?: FakeWorker | null
  installing?: FakeWorker | null
  sessionStorageDenied?: boolean
}) {
  vi.useFakeTimers()
  vi.stubGlobal("MessageChannel", FakeChannel)
  const href = options?.href ?? "https://alook.test/c/channels/s1/c1?tab=files#msg-4"
  const replace = vi.fn()
  const reload = vi.fn()
  const windowEvents = new EventTarget()
  const docEvents = new EventTarget()
  let visibility: DocumentVisibilityState = options?.visibilityState ?? "visible"
  const doc = Object.assign(docEvents, {
    get visibilityState() { return visibility },
    set visibilityState(next: DocumentVisibilityState) { visibility = next },
  })
  vi.stubGlobal("window", Object.assign(windowEvents, {
    location: { href, origin: new URL(href).origin, replace, reload },
  }))
  vi.stubGlobal("location", { href, origin: new URL(href).origin, replace, reload })
  vi.stubGlobal("document", doc)
  const stored = new Map<string, string>()
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => {
      if (options?.sessionStorageDenied) throw new Error("denied")
      return stored.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (options?.sessionStorageDenied) throw new Error("denied")
      stored.set(key, value)
    },
  })
  const unregister = vi.fn(async () => true)
  const update = vi.fn(async () => undefined)
  const registration = Object.assign(new EventTarget(), {
    active: options?.active ?? null,
    waiting: options?.waiting ?? null,
    installing: options?.installing ?? null,
    update,
    unregister,
  })
  const serviceWorker = Object.assign(new EventTarget(), {
    controller: options?.active ?? null,
    getRegistration: vi.fn(async (): Promise<typeof registration | undefined> => registration),
    register: vi.fn(async () => registration),
  })
  vi.stubGlobal("navigator", { onLine: true, serviceWorker })
  return {
    registration,
    serviceWorker,
    replace,
    reload,
    unregister,
    update,
    windowEvents,
    doc,
    setVisibility: (next: DocumentVisibilityState) => {
      doc.visibilityState = next
      docEvents.dispatchEvent(new Event("visibilitychange"))
    },
  }
}

function htmlResponse(body: string, init?: { status?: number; contentType?: string; redirected?: boolean }): Response {
  const status = init?.status ?? 200
  const response = new Response(body, {
    status,
    headers: { "content-type": init?.contentType ?? "text/html; charset=utf-8" },
  })
  if (init?.redirected) {
    Object.defineProperty(response, "redirected", { value: true })
  }
  return response
}

let cleanups: Array<() => void> = []

beforeEach(() => {
  cleanups = []
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("document update probe helpers", () => {
  it("classifies chunk-load errors and ignores unrelated errors", () => {
    expect(isChunkLoadError(Object.assign(new Error("boom"), { name: "ChunkLoadError" }))).toBe(true)
    expect(isChunkLoadError(new Error("Failed to load chunk /_next/static/chunks/abc.js"))).toBe(true)
    expect(isChunkLoadError(new Error("Loading CSS chunk 9 failed."))).toBe(true)
    expect(isChunkLoadError(new Error("Unable to preload CSS for /_next/static/css/app.css"))).toBe(true)
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://alook.test/a.js"))).toBe(true)
    expect(isChunkLoadError(new Error("Importing a module script failed."))).toBe(true)
    expect(isChunkLoadError(new Error("error loading dynamically imported module"))).toBe(true)
    expect(isChunkLoadError(new Error("wrapper", { cause: new Error("Loading chunk 42 failed") }))).toBe(true)
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined"))).toBe(false)
    expect(isChunkLoadError(new Error("Network error"))).toBe(false)
    expect(isChunkLoadError("ChunkLoadError")).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
  })

  it("extracts valid alook-web-build meta tags safely across attribute orders and quotes", () => {
    expect(extractMetaWebBuildId('<head><meta name="alook-web-build" content="build-2026_1"></head>')).toBe("build-2026_1")
    expect(extractMetaWebBuildId("<head><meta content='rev_99' name='alook-web-build' /></head>")).toBe("rev_99")
    expect(extractMetaWebBuildId('<head><!-- <meta name="alook-web-build" content="fake"> --><script><meta name="alook-web-build" content="fake2"></script><meta name="alook-web-build" content="real-1"></head>')).toBe("real-1")
    expect(extractMetaWebBuildId('<head></head><body><meta name="alook-web-build" content="body-spoof"></body>')).toBeNull()
    expect(extractMetaWebBuildId('<head><meta name="alook-web-build" content="bad value with spaces"></head>')).toBeNull()
    expect(extractMetaWebBuildId('<head><meta name="other" content="abc"></head>')).toBeNull()
  })
})

describe("discoverDocumentUpdate", () => {
  it("shares a single in-flight promise, never auto-navigates, and records availableBuildId for same-schema worker", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" }, { state: "installed" })
    const env = setupEnv({ active, waiting })
    let releaseUpdate!: () => void
    env.update.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseUpdate = resolve }))

    const first = discoverDocumentUpdate()
    const second = discoverDocumentUpdate()
    expect(first).toBe(second)
    expect(env.serviceWorker.getRegistration).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(0)
    releaseUpdate()
    await first
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-next" })
    expect(waiting.postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    expect(env.replace).not.toHaveBeenCalled()
    expect(env.reload).not.toHaveBeenCalled()
  })

  it("still probes an already-installed waiting worker when update() throws", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-waiting" }, { state: "installed" })
    const env = setupEnv({ active, waiting })
    env.update.mockRejectedValueOnce(new Error("offline"))

    await discoverDocumentUpdate()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-waiting" })
  })

  it("escalates cross-schema workers discovered during chunk-error probe", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v2" }, { state: "installed" })
    setupEnv({ active, waiting })

    await discoverDocumentUpdate()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
  })

  it("watches an installing worker and records availableBuildId once it becomes waiting", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const installing = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-late" }, { state: "installing" })
    const env = setupEnv({ active, installing })

    await discoverDocumentUpdate()
    expect(businessSchemaLifecycle.get().availableBuildId).toBeUndefined()

    installing.state = "installed"
    env.registration.installing = null
    env.registration.waiting = installing
    installing.dispatchEvent(new Event("statechange"))
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-late" })
  })
})

describe("currentWorker tightening", () => {
  it("rejects an old mismatched controller A when expectedBuildId is C and activates verified successor", async () => {
    const oldController = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-A" })
    const env = setupEnv({ active: oldController })
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))

    requestDocumentBuildUpdate("build-C")
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).not.toHaveBeenCalled()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedBuildId: "build-C" })

    const successor = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-D" }, {
      state: "installed",
      onSkipWaiting: () => {
        env.registration.waiting = null
        successor.state = "activated"
        env.registration.active = successor
        env.serviceWorker.controller = successor
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    env.registration.waiting = successor
    env.registration.dispatchEvent(new Event("updatefound"))
    await vi.advanceTimersByTimeAsync(0)

    expect(retire).toHaveBeenCalledExactlyOnceWith(false)
    expect(successor.postMessage).toHaveBeenCalledWith(
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-D", explicitRetry: false },
      expect.any(Array),
    )
    env.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it("escalates higher schemaVersion to mandatory schema retirement before releasing owners", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v2" })
    const env = setupEnv({ active })
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))

    requestDocumentBuildUpdate("build-v2")
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).toHaveBeenCalledExactlyOnceWith(true)
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    env.windowEvents.dispatchEvent(new Event("pagehide"))
  })
})

describe("reloadForLatestDocument", () => {
  it("activates a waiting worker even when sessionStorage is denied and deduplicates concurrent clicks", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active, sessionStorageDenied: true })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" }, {
      state: "installed",
      onSkipWaiting: () => {
        env.registration.waiting = null
        waiting.state = "activated"
        env.registration.active = waiting
        env.serviceWorker.controller = waiting
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    env.registration.waiting = waiting

    const first = reloadForLatestDocument()
    const second = reloadForLatestDocument()
    expect(first).toBe(second)
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    expect(env.unregister).not.toHaveBeenCalled()
    env.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it("waits for an installing worker and activates it without unregistering", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active })
    const installing = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-inst" }, {
      state: "installing",
      onSkipWaiting: () => {
        env.registration.waiting = null
        env.serviceWorker.controller = installing
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    env.registration.installing = installing

    const promise = reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(env.unregister).not.toHaveBeenCalled()

    installing.state = "installed"
    env.registration.installing = null
    env.registration.waiting = installing
    installing.dispatchEvent(new Event("statechange"))
    await promise
    await vi.advanceTimersByTimeAsync(0)
    expect(installing.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    expect(env.unregister).not.toHaveBeenCalled()
    env.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it("unregisters and preserves route/query/hash on canonical /c HTTP 200 HTML with different valid build meta", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({
      active,
      href: "https://alook.test/c/channels/s1/c1?tab=files#msg-4",
      sessionStorageDenied: true,
    })
    const fetchMock = vi.fn(async () => htmlResponse('<head><meta name="alook-web-build" content="live-build-9"></head>'))
    vi.stubGlobal("fetch", fetchMock)

    await reloadForLatestDocument()
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://alook.test/c",
      expect.objectContaining({
        cache: "no-store",
        redirect: "error",
        mode: "same-origin",
        credentials: "omit",
      }),
    )
    expect(env.unregister).toHaveBeenCalledOnce()
    expect(env.replace).toHaveBeenCalledExactlyOnceWith(
      `https://alook.test/c/channels/s1/c1?tab=files&__alook_schema_update=${BUSINESS_SCHEMA_VERSION}%3Alive-build-9#msg-4`,
    )
  })

  it.each([
    ["network-error", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["timeout", () => new Promise<Response>(() => {})],
    ["non-200", async () => htmlResponse("err", { status: 503 })],
    ["redirected", async () => htmlResponse('<meta name="alook-web-build" content="live-2">', { redirected: true })],
    ["non-html", async () => htmlResponse('{"build":"live-2"}', { contentType: "application/json" })],
    ["invalid-meta", async () => htmlResponse('<meta name="alook-web-build" content="bad build!">')],
    ["missing-meta", async () => htmlResponse("<html><head></head></html>")],
  ] as const)("does not unregister or retire owners on probe failure: %s", async (label, handler) => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active })
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))
    vi.stubGlobal("fetch", vi.fn(handler))

    const pending = reloadForLatestDocument()
    if (label === "timeout") await vi.advanceTimersByTimeAsync(5_000)
    await pending

    expect(env.unregister).not.toHaveBeenCalled()
    expect(retire).not.toHaveBeenCalled()
    expect(env.replace).not.toHaveBeenCalled()
    expect(env.reload).not.toHaveBeenCalled()
  })

  it("falls back to location.reload without unregistering when canonical /c probe matches WEB_BUILD_ID", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active })
    vi.stubGlobal("fetch", vi.fn(async () => htmlResponse(`<meta name="alook-web-build" content="${WEB_BUILD_ID}">`)))

    await reloadForLatestDocument()
    expect(env.unregister).not.toHaveBeenCalled()
    expect(env.reload).toHaveBeenCalledOnce()
  })

  it("activates instead of unregistering when a concurrent tab installs liveBuild during probe", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "live-build-10" }, {
      state: "installed",
      onSkipWaiting: () => {
        env.registration.waiting = null
        env.serviceWorker.controller = waiting
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    vi.stubGlobal("fetch", vi.fn(async () => {
      env.registration.waiting = waiting
      return htmlResponse('<meta name="alook-web-build" content="live-build-10">')
    }))

    await reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(0)
    expect(env.unregister).not.toHaveBeenCalled()
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    env.windowEvents.dispatchEvent(new Event("pagehide"))
  })
})

describe("passive hidden clean-only auto-update", () => {
  it("fails closed when no cleanliness probe is registered or when a probe/blocker throws", () => {
    expect(isDocumentCleanForAutoUpdate()).toBe(false)

    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    expect(isDocumentCleanForAutoUpdate()).toBe(true)

    const removeThrowingBlocker = registerAutoReloadBlocker(() => { throw new Error("boom") })
    expect(isDocumentCleanForAutoUpdate()).toBe(false)
    removeThrowingBlocker()

    expect(isDocumentCleanForAutoUpdate()).toBe(true)
    const removeThrowingProbe = registerAutoReloadCleanlinessProbe(() => { throw new Error("storage denied") })
    expect(isDocumentCleanForAutoUpdate()).toBe(false)
    removeThrowingProbe()
    removeProbe()
  })

  it("completes passive hidden update when truly hidden and demonstrably clean", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active, visibilityState: "hidden" })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-clean" }, {
      state: "installed",
      onSkipWaiting: () => {
        env.registration.waiting = null
        env.serviceWorker.controller = waiting
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    env.registration.waiting = waiting
    cleanups.push(registerAutoReloadCleanlinessProbe(() => true))
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))

    noteAvailableDocumentBuild("build-clean")
    expect(maybeAutoUpdateHiddenDocument()).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    expect(retire).not.toHaveBeenCalled()
    expect(waiting.postMessage).toHaveBeenCalledWith(
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-clean", explicitRetry: false },
      expect.any(Array),
    )
    env.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(retire).toHaveBeenCalledExactlyOnceWith(false)
  })

  it("cancels back to current without failed phase or poller when returning to visible before worker readiness", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active, visibilityState: "hidden" })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-wait" }, {
      state: "installed",
    })
    env.registration.waiting = waiting
    cleanups.push(registerAutoReloadCleanlinessProbe(() => true))
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))

    noteAvailableDocumentBuild("build-wait")
    requestDocumentBuildUpdate("build-wait", { passiveHiddenOnly: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")

    env.setVisibility("visible")
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get()).toEqual({
      phase: "current",
      expectedVersion: BUSINESS_SCHEMA_VERSION,
      availableBuildId: "build-wait",
    })
    expect(retire).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("cancels back to current without retiring owners when an intervening edit occurs while awaiting worker readiness", async () => {
    let dirty = false
    let releaseProbe!: (port: { postMessage(data: unknown): void }) => void
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-2" }, {
      onProbe: (port) => {
        releaseProbe = () => port.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-2" })
      },
    })
    setupEnv({ active, visibilityState: "hidden" })
    cleanups.push(registerAutoReloadCleanlinessProbe(() => !dirty))
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))

    noteAvailableDocumentBuild("build-2")
    requestDocumentBuildUpdate("build-2", { passiveHiddenOnly: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")

    dirty = true
    notifyAutoReloadBlockerChanged()
    releaseProbe({ postMessage: () => {} })
    await vi.advanceTimersByTimeAsync(0)

    expect(businessSchemaLifecycle.get()).toEqual({
      phase: "current",
      expectedVersion: BUSINESS_SCHEMA_VERSION,
      availableBuildId: "build-2",
    })
    expect(retire).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("guarded manual Reload unregister and binding across awaits", () => {
  it.each(["offline", "replaced-worker"] as const)("preserves shell and stays retryable when explicit Reload CURRENT_DOCUMENT_REQUEST returns false (%s)", async mode => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active })
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" }, {
      state: "installed",
      navigating: false,
      onSkipWaiting: () => {
        env.registration.waiting = null
        waiting.state = "activated"
        env.registration.active = waiting
        env.serviceWorker.controller = waiting
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    env.registration.waiting = waiting
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (mode === "offline") throw new TypeError("offline")
      env.serviceWorker.controller = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-other" })
      return htmlResponse('<head><meta name="alook-web-build" content="live-build-99"></head>')
    }))

    await reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(0)

    expect(env.unregister).not.toHaveBeenCalled()
    expect(retire).not.toHaveBeenCalled()
    expect(env.replace).not.toHaveBeenCalled()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-next" })
  })

  it("unregisters on explicit Reload navigating=false only when live /c probe proves a different build with bound reg/controller/route", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active, href: "https://alook.test/c/channels/s1/c1?tab=files#msg-4" })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" }, {
      state: "installed",
      navigating: false,
      onSkipWaiting: () => {
        env.registration.waiting = null
        waiting.state = "activated"
        env.registration.active = waiting
        env.serviceWorker.controller = waiting
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    env.registration.waiting = waiting
    vi.stubGlobal("fetch", vi.fn(async () => htmlResponse('<head><meta name="alook-web-build" content="live-build-55"></head>')))

    await reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(0)

    expect(env.unregister).toHaveBeenCalledOnce()
    expect(env.replace).toHaveBeenCalledExactlyOnceWith(
      `https://alook.test/c/channels/s1/c1?tab=files&__alook_schema_update=${BUSINESS_SCHEMA_VERSION}%3Alive-build-55#msg-4`,
    )
    env.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it.each([
    "replaced-registration",
    "changed-controller",
    "changed-route",
    "installing-appeared",
    "stale-waiting-appeared",
  ] as const)("aborts canonical unregister when %s occurs during final async probe", async mutation => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active, href: "https://alook.test/c/channels/s1/c1?tab=files#msg-4" })
    const replacementUnregister = vi.fn(async () => true)
    const replacementReg = Object.assign(new EventTarget(), {
      active,
      waiting: null,
      installing: null,
      update: vi.fn(async () => undefined),
      unregister: replacementUnregister,
    })
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (mutation === "replaced-registration") {
        env.serviceWorker.getRegistration.mockResolvedValue(replacementReg)
      } else if (mutation === "changed-controller") {
        env.serviceWorker.controller = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
      } else if (mutation === "changed-route") {
        window.location.href = "https://alook.test/c/channels/s1/c2?tab=files#msg-4"
      } else if (mutation === "installing-appeared") {
        env.registration.installing = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "live-2" }, { state: "installing" })
      } else if (mutation === "stale-waiting-appeared") {
        env.registration.waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }, { state: "installed" })
      }
      return htmlResponse('<head><meta name="alook-web-build" content="live-build-88"></head>')
    }))

    await reloadForLatestDocument()
    expect(env.unregister).not.toHaveBeenCalled()
    expect(replacementUnregister).not.toHaveBeenCalled()
    expect(env.replace).not.toHaveBeenCalled()
  })

  it("aborts explicit Reload without SKIP_WAITING, navigation, or owner retirement when route changes during activation", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active, href: "https://alook.test/c/channels/s1/route-a" })
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))
    let probeCount = 0
    let releaseSecondProbe: (() => void) | undefined
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" }, {
      state: "installed",
      onProbe: (port) => {
        probeCount += 1
        if (probeCount === 1) {
          port.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" })
        } else {
          releaseSecondProbe = () => port.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" })
        }
      },
    })
    env.registration.waiting = waiting

    await reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(0)
    expect(releaseSecondProbe).toBeTypeOf("function")

    // User navigates from route A to route B before activation completes.
    window.location.href = "https://alook.test/c/channels/s1/route-b"
    releaseSecondProbe!()
    await vi.advanceTimersByTimeAsync(0)

    expect(waiting.postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    expect(waiting.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: CURRENT_DOCUMENT_REQUEST }), expect.anything())
    expect(env.replace).not.toHaveBeenCalled()
    expect(env.unregister).not.toHaveBeenCalled()
    expect(retire).not.toHaveBeenCalled()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-next" })
  })

  it("cancels stalled explicit Reload watchdog redirect when route changes to route B", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next" }, { navigating: true })
    const env = setupEnv({ active, href: "https://alook.test/c/channels/s1/route-a" })
    const retire = vi.fn(async () => undefined)
    cleanups.push(registerBusinessSchemaOwner(retire))

    await reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(0)
    expect(active.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: CURRENT_DOCUMENT_REQUEST }), expect.any(Array))

    window.location.href = "https://alook.test/c/channels/s1/route-b"
    await vi.advanceTimersByTimeAsync(5_000)

    expect(env.replace).not.toHaveBeenCalled()
    expect(retire).not.toHaveBeenCalled()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-next" })
  })

  it("calls registration.update() at most once during explicit reloadForLatestDocument when a waiting worker is activated", async () => {
    const active = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env = setupEnv({ active })
    const waiting = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-once" }, {
      state: "installed",
      onSkipWaiting: () => {
        env.registration.waiting = null
        waiting.state = "activated"
        env.registration.active = waiting
        env.serviceWorker.controller = waiting
        env.serviceWorker.dispatchEvent(new Event("controllerchange"))
      },
    })
    env.registration.waiting = waiting

    await reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(0)

    expect(env.update).toHaveBeenCalledTimes(1)
    expect(waiting.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: CURRENT_DOCUMENT_REQUEST }), expect.any(Array))
    env.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it("re-probes verified active target when registration.update() rejects with no waiting worker on explicit retry", async () => {
    const matchingActive = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-active" })
    const env = setupEnv({ active: matchingActive })
    env.update.mockRejectedValueOnce(new Error("offline"))

    requestDocumentBuildUpdate("build-active", { explicitRetry: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(matchingActive.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: CURRENT_DOCUMENT_REQUEST, buildId: "build-active" }),
      expect.any(Array),
    )
    env.windowEvents.dispatchEvent(new Event("pagehide"))

    // Reset and verify mismatching active target returns cleanly to phase current without unregistering.
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const staleActive = makeWorker({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const env2 = setupEnv({ active: staleActive })
    env2.update.mockRejectedValueOnce(new Error("offline"))
    requestDocumentBuildUpdate("build-missing", { explicitRetry: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(staleActive.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: CURRENT_DOCUMENT_REQUEST }), expect.anything())
    expect(env2.unregister).not.toHaveBeenCalled()
    expect(businessSchemaLifecycle.get().phase).toBe("current")
  })
})
