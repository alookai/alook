import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { WEB_BUILD_ID } from "./web-build"
import { businessUpdateMarker } from "./service-worker/business-upgrade"
import {
  businessSchemaLifecycle,
  discoverDocumentUpdate,
  isDocumentCleanForAutoUpdate,
  maybeAutoUpdateHiddenDocument,
  noteAvailableDocumentBuild,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  registerBusinessSchemaOwner,
  reloadBusinessSchemaUpdate,
  reloadForLatestDocument,
  rememberBusinessUpdateAttempt,
  requestBusinessSchemaUpdate,
  retryBusinessSchemaUpdate,
} from "./business-schema-lifecycle"

type VersionReply = { schemaVersion: number; buildId: string } | "503" | "offline"

function makeVersionResponse(reply: VersionReply): Promise<Response> {
  if (reply === "offline") return Promise.reject(new TypeError("offline"))
  if (reply === "503") return Promise.resolve(new Response("error", { status: 503, headers: { "Content-Type": "application/json" } }))
  return Promise.resolve(new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }))
}

function setupHarness(options?: {
  href?: string
  visibilityState?: DocumentVisibilityState
  onLine?: boolean
  serviceWorkerMode?: "ok" | "missing" | "security-error"
  initialVersion?: VersionReply
}) {
  vi.useFakeTimers()
  const href = options?.href ?? "https://alook.test/c/channels/s1/c1?tab=files#msg-4"
  const replace = vi.fn()
  const reload = vi.fn()
  const replaceState = vi.fn()
  const windowEvents = new EventTarget()
  const docEvents = new EventTarget()
  let visibility: DocumentVisibilityState = options?.visibilityState ?? "visible"
  let onLine = options?.onLine ?? true
  let currentReply: VersionReply = options?.initialVersion ?? { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }

  const doc = Object.defineProperty(docEvents, "visibilityState", {
    configurable: true,
    get: () => visibility,
  }) as EventTarget & { visibilityState: DocumentVisibilityState }
  vi.stubGlobal("window", Object.assign(windowEvents, {
    location: { href, origin: new URL(href).origin, replace, reload },
    history: { state: { keep: 1 }, replaceState },
  }))
  vi.stubGlobal("document", doc)

  const storage = new Map<string, string>()
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
  })

  const unregister = vi.fn(async () => true)
  const swMode = options?.serviceWorkerMode ?? "ok"
  if (swMode === "missing") {
    vi.stubGlobal("navigator", { get onLine() { return onLine } })
  } else if (swMode === "security-error") {
    const nav = { get onLine() { return onLine } }
    Object.defineProperty(nav, "serviceWorker", { get() { throw new DOMException("SecurityError", "SecurityError") } })
    vi.stubGlobal("navigator", nav)
  } else {
    vi.stubGlobal("navigator", {
      get onLine() { return onLine },
      serviceWorker: { getRegistration: vi.fn(async () => ({ unregister })) },
    })
  }

  const fetchMock = vi.fn((_input: string, _init?: RequestInit) => makeVersionResponse(currentReply))
  vi.stubGlobal("fetch", fetchMock)

  return {
    replace,
    reload,
    replaceState,
    unregister,
    fetchMock,
    storage,
    windowEvents,
    doc,
    setVersion: (reply: VersionReply) => { currentReply = reply },
    setVisibility: (next: DocumentVisibilityState) => { visibility = next; docEvents.dispatchEvent(new Event("visibilitychange")) },
    setOnLine: (next: boolean) => { onLine = next },
  }
}

beforeEach(() => {
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
})

afterEach(() => {
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("business-schema-lifecycle (/version.json SSOT)", () => {
  it("stays calmly in updating past 30s and 5m while /version.json is stale, then auto-upgrades once edge flips", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID } })
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })

      // Past 30s rollout hint: still no edgeReady and no SW touch
      await vi.advanceTimersByTimeAsync(35_000)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")
      expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()
      expect(h.unregister).not.toHaveBeenCalled()
      expect(retired).not.toHaveBeenCalled()

      // Past 5m (10 minutes total): CF is reachable & rolling out -> NEVER false-fails
      await vi.advanceTimersByTimeAsync(600_000)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")
      expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()
      expect(h.replace).not.toHaveBeenCalled()

      // Edge flips to V+1 -> retires owners with invalidatePersisted=true, unregisters old SW, replaces URL
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v2" })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(retired).toHaveBeenCalledExactlyOnceWith(true)
      expect(h.unregister).toHaveBeenCalledOnce()
      expect(h.replace).toHaveBeenCalledOnce()
      expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION + 1}:build-v2`)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true, ready: true })

      h.windowEvents.dispatchEvent(new Event("pagehide"))
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      unregisterOwner()
    }
  })

  it("clears edgeReady and rejects V+1 on mid-flight V+1 -> V+2 escalation during owner retirement", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v1" } })
    let releaseOwner!: () => void
    const ownerHold = new Promise<void>(resolve => { releaseOwner = resolve })
    const unregisterOwner = registerBusinessSchemaOwner(() => ownerHold)
    try {
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1, edgeReady: true })

      // Escalate to V+2 while owner retirement is still pending
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 2 })
      expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()

      releaseOwner()
      await vi.advanceTimersByTimeAsync(0)
      // Must NOT reload into V+1
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.unregister).not.toHaveBeenCalled()
      expect(businessSchemaLifecycle.get().phase).toBe("updating")
      expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()

      // Once edge serves V+2, upgrades cleanly
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 2, buildId: "build-v2" })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(h.replace).toHaveBeenCalledOnce()
      expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION + 2}:build-v2`)
    } finally {
      releaseOwner()
      unregisterOwner()
    }
  })

  it("clears edgeReady on mixed-PoP revert and keeps Reload now / Try again safe when /version.json is < expected", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v1" } })
    let releaseOwner!: () => void
    const ownerHold = new Promise<void>(resolve => { releaseOwner = resolve })
    const unregisterOwner = registerBusinessSchemaOwner(() => ownerHold)
    try {
      const priorAttempt = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "prior-build")
      h.storage.set("alook:business-schema-update-attempt", priorAttempt)

      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().edgeReady).toBe(true)

      // Mixed-PoP serves stale V while user clicks Reload now -> clears edgeReady, stays updating, no SW unregister/replace/failed
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
      reloadBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBe(priorAttempt)

      // Release owner and simulate Try again from failed while edge is still < expected
      releaseOwner()
      businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 }))
      retryBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBe(priorAttempt)
    } finally {
      releaseOwner()
      unregisterOwner()
    }
  })

  it("bounds offline/5xx failures at 5m, pauses while hidden, and auto-recovers on 15s poll or online event", async () => {
    const h = setupHarness({ initialVersion: "503" })
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(100_000)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")

      // Hide tab for 10 minutes: deadline and polling pause
      const callsBeforeHide = h.fetchMock.mock.calls.length
      h.setVisibility("hidden")
      await vi.advanceTimersByTimeAsync(600_000)
      expect(h.fetchMock.mock.calls.length).toBe(callsBeforeHide)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")

      // Resume visible: remaining 200s expires -> phase transitions to failed, owners preserved
      h.setVisibility("visible")
      await vi.advanceTimersByTimeAsync(200_000)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(retired).not.toHaveBeenCalled()

      // Online event with edge ready auto-recovers immediately
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-recovered" })
      h.windowEvents.dispatchEvent(new Event("online"))
      await vi.advanceTimersByTimeAsync(0)
      expect(retired).toHaveBeenCalledExactlyOnceWith(true)
      expect(h.replace).toHaveBeenCalledOnce()

      // Also verify 15s background recovery polling in failed phase
      businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
      h.replace.mockClear()
      h.setVersion("offline")
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 2, buildId: "build-v2-poll" })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.replace).toHaveBeenCalledOnce()
    } finally {
      unregisterOwner()
    }
  })

  it.each(["missing", "security-error"] as const)("degrades cleanly when navigator.serviceWorker is %s", async serviceWorkerMode => {
    const h = setupHarness({
      serviceWorkerMode,
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-no-sw" },
    })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.replace).toHaveBeenCalledOnce()
    expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
      .toBe(`${BUSINESS_SCHEMA_VERSION + 1}:build-no-sw`)
  })

  it("does not unregister SW when reloadBusinessSchemaUpdate runs offline and trips failed when navigation stalls", async () => {
    const h = setupHarness({ initialVersion: "offline", onLine: false })
    businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1, edgeReady: true }))
    reloadBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.unregister).not.toHaveBeenCalled()
    expect(h.replace).not.toHaveBeenCalled()

    // Online escape hatch replaces and fails if navigation stalls past 4.5s without pagehide
    h.setOnLine(true)
    reloadBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.unregister).toHaveBeenCalledOnce()
    expect(h.replace).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(4_500)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
  })

  it("handles same-schema discovery, hidden clean auto-update, dirty deferral, and ViewRecovery reloadForLatestDocument", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "same-schema-next" } })
    let dirty = true
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => dirty)
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      await discoverDocumentUpdate()
      expect(businessSchemaLifecycle.get()).toEqual({
        phase: "current",
        expectedVersion: BUSINESS_SCHEMA_VERSION,
        availableBuildId: "same-schema-next",
      })
      expect(h.replace).not.toHaveBeenCalled()

      // Hidden while dirty -> deferred
      h.setVisibility("hidden")
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      expect(maybeAutoUpdateHiddenDocument()).toBe(false)

      // Clean and hidden -> unregisters old SW, calls location.replace, retires owners with invalidatePersisted=false on pagehide
      dirty = false
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).toHaveBeenCalledOnce()
      expect(h.replace).toHaveBeenCalledOnce()
      expect(retired).not.toHaveBeenCalled()
      h.windowEvents.dispatchEvent(new Event("pagehide"))
      expect(retired).toHaveBeenCalledExactlyOnceWith(false)

      // ViewRecovery reloadForLatestDocument: newer build replaces, same build reloads, higher schema escalates
      h.replace.mockClear()
      h.reload.mockClear()
      await reloadForLatestDocument()
      expect(h.replace).toHaveBeenCalledOnce()
      expect(h.reload).not.toHaveBeenCalled()

      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
      await reloadForLatestDocument()
      expect(h.reload).toHaveBeenCalledOnce()

      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "schema-bump" })
      await reloadForLatestDocument()
      expect(businessSchemaLifecycle.get().expectedVersion).toBe(BUSINESS_SCHEMA_VERSION + 1)
    } finally {
      removeProbe()
      removeBlocker()
      unregisterOwner()
    }
  })

  it("scrubs satisfied __alook_schema_update markers, blocks infinite reload loops, and ignores public routes", async () => {
    const satisfiedMarker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    const h = setupHarness({
      href: `https://alook.test/c/me?keep=1&__alook_schema_update=${encodeURIComponent(satisfiedMarker)}#hash`,
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "loop-build" },
    })
    rememberBusinessUpdateAttempt()
    expect(h.storage.get("alook:business-schema-update-attempt")).toBe(satisfiedMarker)
    expect(h.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me?keep=1#hash")

    // Automatic loop guard prevents repeating exact same attempted marker
    h.storage.set("alook:business-schema-update-attempt", businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "loop-build"))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.replace).not.toHaveBeenCalled()

    // Explicit Try again bypasses loop guard
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.replace).toHaveBeenCalledOnce()

    // Public route ignores schema update & build note
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const pub = setupHarness({ href: "https://alook.test/pricing" })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    noteAvailableDocumentBuild("ignored-build")
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
    expect(pub.fetchMock).not.toHaveBeenCalled()
  })
})
