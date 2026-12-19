import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { WEB_BUILD_ID } from "./web-build"
import { businessUpdateMarker } from "./service-worker/business-upgrade"
import {
  buildPlainTextComposerDoc,
  clearPendingComposerDrafts,
  hasUnflushedComposerDrafts,
  scheduleComposerDraftWrite,
} from "./community/messages/composer-draft"
import {
  attachDocumentUpdateSignals,
  businessSchemaLifecycle,
  discoverDocumentUpdate,
  isDocumentCleanForAutoUpdate,
  maybeAutoUpdateHiddenDocument,
  maybeAutoUpdateSuspendedDocument,
  noteAvailableDocumentBuild,
  noteNativeLifecycleState,
  notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  registerBusinessSchemaOwner,
  reloadBusinessSchemaUpdate,
  reloadForLatestDocument,
  rememberBusinessUpdateAttempt,
  requestBusinessSchemaUpdate,
  resolveLatestDaemonVersion,
  retryBusinessSchemaUpdate,
} from "./business-schema-lifecycle"

type VersionReply = { schemaVersion: number; buildId: string; latestDaemonVersion?: unknown } | "404" | "html" | "503" | "offline"

function makeVersionResponse(reply: VersionReply): Promise<Response> {
  if (reply === "offline") return Promise.reject(new TypeError("offline"))
  if (reply === "404") return Promise.resolve(new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } }))
  if (reply === "html") return Promise.resolve(new Response("<html><body>shell</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }))
  if (reply === "503") return Promise.resolve(new Response("error", { status: 503, headers: { "Content-Type": "application/json" } }))
  return Promise.resolve(new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }))
}

function setupHarness(options?: {
  href?: string
  visibilityState?: DocumentVisibilityState
  focused?: boolean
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
  let focused = options?.focused ?? true
  let onLine = options?.onLine ?? true
  let currentReply: VersionReply = options?.initialVersion ?? { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }

  const doc = Object.assign(
    Object.defineProperty(docEvents, "visibilityState", {
      configurable: true,
      get: () => visibility,
    }),
    { hasFocus: () => focused },
  ) as EventTarget & { visibilityState: DocumentVisibilityState; hasFocus: () => boolean }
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
  const register = vi.fn(async () => ({ unregister }))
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
      serviceWorker: { getRegistration: vi.fn(async () => ({ unregister })), register },
    })
  }

  const fetchMock = vi.fn((_input: string, _init?: RequestInit) => makeVersionResponse(currentReply))
  vi.stubGlobal("fetch", fetchMock)

  return {
    replace,
    reload,
    replaceState,
    unregister,
    register,
    fetchMock,
    storage,
    windowEvents,
    doc,
    setVersion: (reply: VersionReply) => { currentReply = reply },
    setVisibility: (next: DocumentVisibilityState) => { visibility = next; docEvents.dispatchEvent(new Event("visibilitychange")) },
    setFocused: (next: boolean) => { focused = next; windowEvents.dispatchEvent(new Event(next ? "focus" : "blur")) },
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
  it("bounds stale /version.json rollout skew at 5m into failed and auto-recovers once edge flips", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID } })
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })

      // Past 30s rollout hint: still updating with no SW touch or owner retirement
      await vi.advanceTimersByTimeAsync(35_000)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")
      expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()
      expect(h.unregister).not.toHaveBeenCalled()
      expect(retired).not.toHaveBeenCalled()

      // At 5m deadline: bounded transition to failed (never trapped forever on Updating…) while preserving owners
      await vi.advanceTimersByTimeAsync(265_000)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(h.replace).not.toHaveBeenCalled()
      expect(retired).not.toHaveBeenCalled()

      // Edge flips to V+1 -> 15s recovery poll unregisters old SW BEFORE retiring owners with invalidatePersisted=true, then replaces URL
      const callOrder: string[] = []
      h.unregister.mockImplementationOnce(async () => { callOrder.push("unregister"); return true })
      retired.mockImplementationOnce(async () => { callOrder.push("retire") })
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v2" })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(callOrder).toEqual(["unregister", "retire"])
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

  it("clears edgeReady, re-registers SW, and rejects V+1 on mid-flight V+1 -> V+2 escalation during owner retirement", async () => {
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
      // Must NOT reload into V+1, and restores SW that was unregistered before retirement
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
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

      // Mixed-PoP serves stale V while user clicks Reload now -> clears edgeReady, stays updating, no additional SW unregister/replace/failed
      h.unregister.mockClear()
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
      reloadBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBe(priorAttempt)

      // Release owner and simulate Try again from failed while edge is still < expected
      releaseOwner()
      await vi.advanceTimersByTimeAsync(0)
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

  it("fails closed on reloadBusinessSchemaUpdate when /version.json returns null (both offline and online) and deduplicates double-clicks", async () => {
    const h = setupHarness({ initialVersion: "offline", onLine: false })
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      // Offline: never unregisters SW, never skips retireOwners, never navigates
      businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1, edgeReady: true }))
      reloadBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
      expect(retired).not.toHaveBeenCalled()
      expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()

      // Online with 503/offline null: STILL fail-closed (never unregisters SW or bypasses retireOwners)
      h.setOnLine(true)
      h.setVersion("503")
      businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1, edgeReady: true }))
      reloadBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
      expect(retired).not.toHaveBeenCalled()
      expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()

      // Concurrent double-clicks share one in-flight check and still retire owners before replacing
      let resolveFetch!: (res: Response) => void
      h.fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveFetch = resolve }))
      const callsBefore = h.fetchMock.mock.calls.length
      reloadBusinessSchemaUpdate()
      reloadBusinessSchemaUpdate()
      expect(h.fetchMock.mock.calls.length).toBe(callsBefore + 1)
      resolveFetch(new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "b-click" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }))
      await vi.advanceTimersByTimeAsync(0)
      expect(retired).toHaveBeenCalledExactlyOnceWith(true)
      expect(h.unregister).toHaveBeenCalledOnce()
      expect(h.replace).toHaveBeenCalledOnce()

      // Navigation stall past 15s without beforeunload/pagehide re-registers SW and transitions to failed
      await vi.advanceTimersByTimeAsync(15_000)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
      expect(h.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
    } finally {
      unregisterOwner()
    }
  })

  it("aborts in-flight /version.json fetch and immediately repolls on Try again, V+1->V+2 escalation, and online via pollToken", async () => {
    const h = setupHarness({ initialVersion: "503" })
    const resolvers: Array<{ resolve: (r: Response) => void; signal?: AbortSignal }> = []
    h.fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise<Response>(resolve => {
      resolvers.push({ resolve, signal: init?.signal ?? undefined })
    }))

    // 1. Escalation V+1 -> V+2 while V+1 poll is in flight aborts old poll and immediately issues a fresh poll
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    expect(resolvers).toHaveLength(1)
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
    expect(resolvers[0]!.signal?.aborted).toBe(true)
    expect(resolvers).toHaveLength(2)

    // Resolving aborted stale poll does NOT overwrite state or navigate
    resolvers[0]!.resolve(new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION + 2, buildId: "stale-ignored" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(h.replace).not.toHaveBeenCalled()

    // 2. Online event while fetch #2 is in flight immediately aborts #2 and triggers #3
    h.windowEvents.dispatchEvent(new Event("online"))
    expect(resolvers[1]!.signal?.aborted).toBe(true)
    expect(resolvers).toHaveLength(3)

    // 3. Try again from failed while background 15s poll is in flight immediately aborts old poll and starts fresh poll
    businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 2 }))
    retryBusinessSchemaUpdate()
    expect(resolvers[2]!.signal?.aborted).toBe(true)
    expect(resolvers).toHaveLength(4)
    resolvers[3]!.resolve(new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION + 2, buildId: "fresh-v2" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(h.replace).toHaveBeenCalledOnce()
    expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
      .toBe(`${BUSINESS_SCHEMA_VERSION + 2}:fresh-v2`)
  })

  it("handles 404/HTML rollout responses, 30s owner retirement timeout, owner failure retry, anti-flicker, and BFCache pagehide/pageshow", async () => {
    // 404 and HTML fail closed without premature Reload now, and bound cleanly at 5m
    const h = setupHarness({ initialVersion: "404" })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(35_000)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    h.setVersion("html")
    await vi.advanceTimersByTimeAsync(65_000)
    expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()

    // BFCache pagehide pauses polling and deadline; pageshow resumes and recovers
    const callsBeforePageHide = h.fetchMock.mock.calls.length
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    await vi.advanceTimersByTimeAsync(600_000)
    expect(h.fetchMock.mock.calls.length).toBe(callsBeforePageHide)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")

    // Rejecting owner -> failed; lastAutoRecoveredMarker stops 15s flicker; newer buildId auto-recovers retrying ONLY failed owner
    let failOwnerOnce = true
    const goodOwner = vi.fn(async () => undefined)
    const flakyOwner = vi.fn(async () => {
      if (failOwnerOnce) {
        failOwnerOnce = false
        throw new Error("IDB busy")
      }
    })
    const unsubGood = registerBusinessSchemaOwner(goodOwner)
    const unsubFlaky = registerBusinessSchemaOwner(flakyOwner)
    try {
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-flaky" })
      h.windowEvents.dispatchEvent(new Event("pageshow"))
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
      expect(goodOwner).toHaveBeenCalledTimes(1)
      expect(flakyOwner).toHaveBeenCalledTimes(1)
      expect(h.replace).not.toHaveBeenCalled()

      // Wait 15s in failed with SAME buildId -> anti-flicker skips re-attempting build-flaky
      await vi.advanceTimersByTimeAsync(15_000)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
      expect(flakyOwner).toHaveBeenCalledTimes(1)

      // Newer buildId auto-recovers, retrying ONLY failed owner without re-running already-retired goodOwner
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-fixed" })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(goodOwner).toHaveBeenCalledTimes(1)
      expect(flakyOwner).toHaveBeenCalledTimes(2)
      expect(h.replace).toHaveBeenCalledOnce()
    } finally {
      unsubGood()
      unsubFlaky()
    }

    // Hung owner caps cleanly at OWNER_RETIRE_TIMEOUT_MS (30s) into failed without freezing Updating…
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const unsubHung = registerBusinessSchemaOwner(() => new Promise<void>(() => {}))
    try {
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 2, buildId: "build-hung" })
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
    } finally {
      unsubHung()
    }
  })

  it("handles mixed-PoP < schema in reloadForLatestDocument and re-registers SW when cancelled hidden update had unregistered", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION - 1, buildId: "older-pop-build" } })
    // Mixed-PoP < schema must NOT unregister SW or navigate with a lower-schema marker
    await reloadForLatestDocument()
    expect(h.unregister).not.toHaveBeenCalled()
    expect(h.replace).not.toHaveBeenCalled()
    expect(h.reload).toHaveBeenCalledOnce()

    // Hidden update validates preconditions before unregistering, and re-registers SW if tab becomes visible mid-unregister
    let releaseUnregister!: () => void
    h.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseUnregister = () => resolve(true) }))
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      noteAvailableDocumentBuild("hidden-next-build")
      h.setVisibility("hidden")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      // Blink visible -> hidden while unregister is awaiting -> must abort AND re-register SW!
      h.setVisibility("visible")
      h.setVisibility("hidden")
      releaseUnregister()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
    } finally {
      releaseUnregister?.()
      removeProbe()
    }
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
    expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()
    expect(h.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me?keep=1#hash")

    // Automatic loop guard prevents repeating exact same attempted marker within backoff window
    h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
      marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "loop-build"),
      attempts: 1,
      at: Date.now(),
    }))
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

  it("enforces URL-marker loop guard when sessionStorage throws, retires late owners, fails closed on throwing cleanliness probes, and aborts when leaving business routes", async () => {
    // 1. sessionStorage denied -> falls back to URL query-param marker for loop guard; explicit retry strips marker and succeeds
    const marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "b-denied")
    const h = setupHarness({
      href: `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}`,
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "b-denied" },
    })
    vi.stubGlobal("sessionStorage", {
      getItem: () => { throw new DOMException("denied", "SecurityError") },
      setItem: () => { throw new DOMException("denied", "SecurityError") },
      removeItem: () => { throw new DOMException("denied", "SecurityError") },
    })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.replace).not.toHaveBeenCalled()

    // Late owner registering mid-retirement is also retired before location.replace
    let releaseFirst!: () => void
    const lateRetired = vi.fn(async () => undefined)
    let unsubLate = () => {}
    const unsubFirst = registerBusinessSchemaOwner(() => new Promise<void>(resolve => { releaseFirst = resolve }))
    try {
      retryBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      unsubLate = registerBusinessSchemaOwner(lateRetired)
      releaseFirst()
      await vi.advanceTimersByTimeAsync(0)
      expect(lateRetired).toHaveBeenCalledExactlyOnceWith(true)
      expect(h.replace).toHaveBeenCalledOnce()
    } finally {
      releaseFirst?.()
      unsubFirst()
      unsubLate()
    }

    // 2. Cleanliness guard fails closed with 0 probes or throwing probe/blocker
    expect(isDocumentCleanForAutoUpdate()).toBe(false)
    const unsubThrowingProbe = registerAutoReloadCleanlinessProbe(() => { throw new Error("boom") })
    expect(isDocumentCleanForAutoUpdate()).toBe(false)
    unsubThrowingProbe()
    const unsubOkProbe = registerAutoReloadCleanlinessProbe(() => true)
    const unsubThrowingBlocker = registerAutoReloadBlocker(() => { throw new Error("boom") })
    expect(isDocumentCleanForAutoUpdate()).toBe(false)
    unsubThrowingBlocker()
    unsubOkProbe()

    // 3. Leaving business route mid-flight aborts reloadForLatestDocument and schema poll cleanly
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    let href = "https://alook.test/c/channels/s1/c1"
    const replaceRoute = vi.fn()
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      location: { get href() { return href }, origin: "https://alook.test", replace: replaceRoute, reload: vi.fn() },
    }))
    let resolveRouteFetch!: (res: Response) => void
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { resolveRouteFetch = resolve })))
    const pendingReload = reloadForLatestDocument()
    href = "https://alook.test/c/channels/s1/c2"
    resolveRouteFetch(new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "other-build" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))
    await pendingReload
    expect(replaceRoute).not.toHaveBeenCalled()

    // Leaving to public /blog during schema poll returns to current cleanly
    href = "https://alook.test/c/me"
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    href = "https://alook.test/blog"
    resolveRouteFetch(new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "future" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
    expect(replaceRoute).not.toHaveBeenCalled()
  })

  it("auto-reloads a clean visible document on stale-chunk discoverDocumentUpdate({ reloadIfClean: true }), respects dirty/loop/offline/cross-schema guards, and supports unfocused Desktop auto-update", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "same-schema-v2" } })
    let dirty = true
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => dirty)
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      // 1. Dirty visible window: notes availableBuildId, does NOT reload
      await discoverDocumentUpdate({ reloadIfClean: true })
      expect(businessSchemaLifecycle.get().availableBuildId).toBe("same-schema-v2")
      expect(h.replace).not.toHaveBeenCalled()

      // 2. Clean visible window with tripped loop guard (within backoff): does NOT reload
      dirty = false
      h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "same-schema-v2"),
        attempts: 1,
        at: Date.now(),
      }))
      await discoverDocumentUpdate({ reloadIfClean: true })
      expect(h.replace).not.toHaveBeenCalled()

      // 3. Clean visible window without loop marker: reloads immediately & retires owners with invalidatePersisted=false on pagehide
      h.storage.clear()
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).toHaveBeenCalledOnce()
      expect(h.replace).toHaveBeenCalledOnce()
      expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:same-schema-v2`)
      expect(retired).not.toHaveBeenCalled()
      h.windowEvents.dispatchEvent(new Event("pagehide"))
      expect(retired).toHaveBeenCalledExactlyOnceWith(false)

      // 4. Same buildId rollback clears availableBuildId and never reloads; offline never reloads
      h.replace.mockClear()
      h.unregister.mockClear()
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
      await discoverDocumentUpdate({ reloadIfClean: true })
      expect(businessSchemaLifecycle.get().availableBuildId).toBeUndefined()
      expect(h.replace).not.toHaveBeenCalled()

      h.setVersion("offline")
      await discoverDocumentUpdate({ reloadIfClean: true })
      expect(h.replace).not.toHaveBeenCalled()

      // 5. Race A: concurrent passive discoverDocumentUpdate() + discoverDocumentUpdate({ reloadIfClean: true }) shares 1 fetch and still reloads
      h.storage.clear()
      h.replace.mockClear()
      let resolveShared!: (res: Response) => void
      const callsBeforeShared = h.fetchMock.mock.calls.length
      h.fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveShared = resolve }))
      const passive = discoverDocumentUpdate()
      const active = discoverDocumentUpdate({ reloadIfClean: true })
      expect(h.fetchMock.mock.calls.length).toBe(callsBeforeShared + 1)
      resolveShared(new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "same-schema-shared" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }))
      await Promise.all([passive, active])
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:same-schema-shared`)
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      // 6. Unfocused Desktop window via attachDocumentUpdateSignals: mount-already-unfocused, hidden->visible wake, and mid-unregister focus cancel
      h.storage.clear()
      h.replace.mockClear()
      h.setFocused(false)
      const signals = attachDocumentUpdateSignals(vi.fn())
      try {
        // Mounted already unfocused: after 60s, scheduleUnfocusedUpdate triggers immediately (2nd overnight deploy path)
        await vi.advanceTimersByTimeAsync(60_000)
        noteAvailableDocumentBuild("desktop-unfocused-v3")
        let releaseUnregister!: () => void
        h.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseUnregister = () => resolve(true) }))
        signals.scheduleUnfocusedUpdate()
        await vi.advanceTimersByTimeAsync(0)
        h.setFocused(true)
        releaseUnregister()
        await vi.advanceTimersByTimeAsync(0)
        expect(h.replace).not.toHaveBeenCalled()
        expect(h.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })

        // hidden -> visible while unfocused: clearUnfocusedTimer resets blurredAt, scheduleUnfocusedUpdate re-arms 60s timer
        h.setFocused(false)
        signals.clearUnfocusedTimer()
        signals.scheduleUnfocusedUpdate()
        await vi.advanceTimersByTimeAsync(59_999)
        expect(h.replace).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(h.replace).toHaveBeenCalledOnce()
        h.windowEvents.dispatchEvent(new Event("pagehide"))
      } finally {
        signals.dispose()
      }

      // 7. Cross-schema bump escalates to schema update (retireOwners(true)), NOT same-schema reload
      h.replace.mockClear()
      h.storage.clear()
      retired.mockClear()
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "schema-vNext" })
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(retired).toHaveBeenCalledExactlyOnceWith(true)
      expect(h.replace).toHaveBeenCalledOnce()
    } finally {
      removeProbe()
      removeBlocker()
      unregisterOwner()
    }
  })

  it("tracks latestDaemonVersion monotonically on every /version.json read without downgrading on mixed-PoP or malformed responses", async () => {
    const h = setupHarness({
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID, latestDaemonVersion: "0.1.104" },
    })

    await discoverDocumentUpdate({ force: true })
    expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.1.104")
    expect(resolveLatestDaemonVersion(businessSchemaLifecycle.get().latestDaemonVersion, "0.1.103")).toBe("0.1.104")

    // Visible dirty/open window sees a new build + newer daemon version without reloading
    h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "newer-build", latestDaemonVersion: "0.1.105" })
    await discoverDocumentUpdate({ force: true })
    expect(businessSchemaLifecycle.get()).toMatchObject({
      availableBuildId: "newer-build",
      latestDaemonVersion: "0.1.105",
    })
    expect(h.replace).not.toHaveBeenCalled()

    // Mixed-PoP stale responses (omitted, older semver, malformed) never downgrade state or bundled fallback
    for (const reply of [
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "newer-build" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-build", latestDaemonVersion: "0.1.102" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "newer-build", latestDaemonVersion: "not-semver" },
    ]) {
      h.setVersion(reply)
      await discoverDocumentUpdate({ force: true })
      expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.1.105")
    }
    expect(resolveLatestDaemonVersion("0.1.102", "0.1.105")).toBe("0.1.105")
    expect(resolveLatestDaemonVersion(undefined, "0.1.105")).toBe("0.1.105")
  })

  it("escapes hung retireOwners on explicit Reload now, aborts on failed SW unregister without poisoning ATTEMPT_KEY, resets retiring on failed, and survives BFCache persisted pagehide", async () => {
    // 1. Hung owner retirement + explicit Reload now escapes within 2s instead of re-hanging 30s
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-escape" } })
    const unsubHung = registerBusinessSchemaOwner(() => new Promise<void>(() => {}))
    try {
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true })
      expect(h.replace).not.toHaveBeenCalled()

      reloadBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(h.replace).toHaveBeenCalledOnce()
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })

      // 2. Persisted BFCache pagehide clears ready and re-registers SW so pageshow recovers instead of freezing on Refreshing…
      h.register.mockClear()
      const persistedHide = Object.assign(new Event("pagehide"), { persisted: true })
      h.windowEvents.dispatchEvent(persistedHide)
      expect(businessSchemaLifecycle.get().ready).toBeUndefined()
      expect(h.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })

      h.replace.mockClear()
      h.storage.clear()
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-after-bfcache" })
      h.windowEvents.dispatchEvent(new Event("pageshow"))
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")
    } finally {
      unsubHung()
    }

    // 3. Failed SW unregister with active controller aborts without writing ATTEMPT_KEY or navigating (schema + foreground)
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const h2 = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-sw-fail" } })
    const activeSw = { controller: {}, getRegistration: vi.fn(async () => ({ unregister: vi.fn(async () => false) })), register: h2.register }
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: activeSw })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
      expect(h2.replace).not.toHaveBeenCalled()
      expect(h2.storage.get("alook:business-schema-update-attempt")).toBeUndefined()

      // Newly mounted owner during phase === "failed" must NOT be prematurely disk-wiped (retiring reset on failed)
      const lateFailedOwner = vi.fn(async () => undefined)
      const unsubLateFailed = registerBusinessSchemaOwner(lateFailedOwner)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(lateFailedOwner).not.toHaveBeenCalled()
      } finally {
        unsubLateFailed()
      }

      // Same-schema foreground auto-update also aborts cleanly on failed SW unregister without poisoning ATTEMPT_KEY
      businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
      h2.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-same-sw-fail" })
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h2.replace).not.toHaveBeenCalled()
      expect(h2.storage.get("alook:business-schema-update-attempt")).toBeUndefined()
    } finally {
      removeProbe()
    }
  })

  it("deduplicates reloadForLatestDocument double-clicks, isolates watchdogs from autoUpdateInFlight, falls back to location.reload offline, and cancels hidden update on intervening edit", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-dedup" } })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      // 1. Concurrent reloadForLatestDocument clicks deduplicate to 1 fetch & 1 replace; stall restores marker & SW
      const callsBefore = h.fetchMock.mock.calls.length
      const first = reloadForLatestDocument()
      const second = reloadForLatestDocument()
      expect(first).toBe(second)
      await first
      expect(h.fetchMock.mock.calls.length).toBe(callsBefore + 1)
      expect(h.replace).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()
      expect(h.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })

      // 2. Overlapping foreground auto-update + manual reloadForLatestDocument does NOT leak autoUpdateInFlight
      h.replace.mockClear()
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-overlap-1" })
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledTimes(1)
      await reloadForLatestDocument()
      expect(h.replace).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(15_000)

      // Next build still auto-reloads (autoUpdateInFlight was NOT leaked!)
      h.replace.mockClear()
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-overlap-2" })
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      // 3. Offline / probe failure modes fall back to window.location.reload() without unregistering SW
      h.replace.mockClear()
      h.reload.mockClear()
      h.unregister.mockClear()
      for (const failure of ["offline", "503", "404", "html"] as const) {
        h.setVersion(failure)
        await reloadForLatestDocument()
      }
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.reload).toHaveBeenCalledTimes(4)
    } finally {
      removeProbe()
    }

    // 4. Intervening edit mid-unregister cancels hidden auto-update cleanly & re-registers SW
    const h3 = setupHarness({ visibilityState: "hidden", initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-edit-cancel" } })
    let dirty = false
    const unsubProbe = registerAutoReloadCleanlinessProbe(() => true)
    const unsubBlocker = registerAutoReloadBlocker(() => dirty)
    let releaseUnregister!: () => void
    h3.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseUnregister = () => resolve(true) }))
    try {
      noteAvailableDocumentBuild("build-edit-cancel")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      dirty = true
      notifyAutoReloadBlockerChanged()
      releaseUnregister()
      await vi.advanceTimersByTimeAsync(0)
      expect(h3.replace).not.toHaveBeenCalled()
      expect(h3.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
    } finally {
      releaseUnregister?.()
      unsubBlocker()
      unsubProbe()
    }
  })

  it("handles capture-phase <script>/<link> chunk errors, deferred blocker-clear re-triggers, cross-tab BroadcastChannel sync, and native suspended mode", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-resource-1" } })
    const channels = new Set<{ onmessage: ((event: MessageEvent) => void) | null }>()
    class FakeBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null
      constructor() { channels.add(this) }
      postMessage(data: unknown) {
        for (const peer of channels) {
          if (peer !== this) peer.onmessage?.({ data } as MessageEvent)
        }
      }
      close() { channels.delete(this) }
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)

    let dirty = false
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => dirty)
    const signals = attachDocumentUpdateSignals(vi.fn())
    try {
      // 1. Capture-phase <script> /_next/static/chunks/ error triggers foreground auto-reload; non-chunk <img> is ignored
      const imgErr = new Event("error")
      Object.defineProperty(imgErr, "target", { value: { tagName: "IMG", src: "https://alook.test/avatar.png" } })
      h.windowEvents.dispatchEvent(imgErr)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).not.toHaveBeenCalled()

      const scriptErr = new Event("error")
      Object.defineProperty(scriptErr, "target", { value: { tagName: "SCRIPT", src: "https://alook.test/_next/static/chunks/stale.js" } })
      h.windowEvents.dispatchEvent(scriptErr)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      // 2. Hidden tab with transient dirty outbox auto-updates the instant blocker clears
      h.replace.mockClear()
      h.storage.clear()
      dirty = true
      h.setVisibility("hidden")
      noteAvailableDocumentBuild("build-blocker-clear")
      expect(maybeAutoUpdateHiddenDocument()).toBe(false)
      dirty = false
      notifyAutoReloadBlockerChanged()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      // 3. Cross-tab BroadcastChannel delivers new build to hidden clean sibling tab
      h.replace.mockClear()
      h.storage.clear()
      const sibling = new FakeBroadcastChannel()
      sibling.postMessage({ type: "build", buildId: "build-from-sibling" })
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-from-sibling")
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(new Event("pagehide"))
      sibling.close()

      // 4. Native suspended mode auto-updates a clean document even if visibilityState is still "visible"
      h.replace.mockClear()
      h.storage.clear()
      h.setVisibility("visible")
      noteAvailableDocumentBuild("build-native-suspended")
      expect(maybeAutoUpdateSuspendedDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(new Event("pagehide"))
    } finally {
      signals.dispose()
      removeBlocker()
      removeProbe()
    }
  })

  it("handles W3C SW controller-after-unregister without deadlock, prevents superseded Attempt 1 SW reregister, preserves offline deadline, and escalates in-flight build retirement", async () => {
    // 1. Real W3C SW spec: unregister() sets registration to undefined while sw.controller stays non-null until unload
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-w3c-1" } })
    let registered = true
    const w3cUnregister = vi.fn(async () => { registered = false; return true })
    const w3cRegister = vi.fn(async () => { registered = true; return { unregister: w3cUnregister } })
    const w3cGetRegistration = vi.fn(async () => (registered ? { unregister: w3cUnregister } : undefined))
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: { controller: { state: "activated" }, getRegistration: w3cGetRegistration, register: w3cRegister },
    })

    let resolveAttempt1Owner!: () => void
    const unsubOwner = registerBusinessSchemaOwner(() => new Promise<void>(resolve => { resolveAttempt1Owner = resolve }))
    try {
      // Attempt 1 unregisters SW (controller stays non-null, getRegistration() now returns undefined) and hangs in retireOwners
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(w3cUnregister).toHaveBeenCalledTimes(1)
      expect(registered).toBe(false)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true })

      // User clicks Reload now (Attempt 2): getRegistration() -> undefined with controller !== null must NOT fail or deadlock,
      // and Attempt 1 settling while Attempt 2 is active must NOT re-register the old SW!
      reloadBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      resolveAttempt1Owner()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(w3cRegister).not.toHaveBeenCalled()
      expect(h.replace).toHaveBeenCalledOnce()
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })

      // If Attempt 2 itself stalls (15s watchdog), SW IS restored once since Attempt 1 had unregistered it
      await vi.advanceTimersByTimeAsync(15_000)
      expect(w3cRegister).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
    } finally {
      unsubOwner()
    }

    // 2. Tab 2 (sw.controller !== null, getRegistration() === undefined because Tab 1 unregistered) still navigates on manual & hidden auto-update
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    registered = false
    h.replace.mockClear()
    h.storage.clear()
    h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-w3c-tab2" })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      await reloadForLatestDocument()
      expect(h.replace).toHaveBeenCalledTimes(1)
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      h.replace.mockClear()
      h.storage.clear()
      h.setVisibility("hidden")
      noteAvailableDocumentBuild("build-w3c-tab2-hidden")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledTimes(1)
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      // 3. getRegistration() rejection/timeout with active controller STILL fails closed without poisoning ATTEMPT_KEY
      h.replace.mockClear()
      h.storage.clear()
      w3cGetRegistration.mockRejectedValueOnce(new Error("SW storage error"))
      h.setVisibility("visible")
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-w3c-reject" })
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()
    } finally {
      removeProbe()
    }

    // 4. Offline reloadBusinessSchemaUpdate() preserves the remaining 5m deadline instead of resetting it
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const h2 = setupHarness({ initialVersion: "offline" })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    reloadBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h2.replace).not.toHaveBeenCalled()

    // 5. Schema bump arriving mid-build-retirement escalates retiringSchema without being clobbered by startSchemaUpdate
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const h3 = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-escalate-retire" } })
    let releaseBuildOwner!: () => void
    const unsubBuild = registerBusinessSchemaOwner(
      inv => (inv ? Promise.resolve() : new Promise<void>(resolve => { releaseBuildOwner = resolve })),
    )
    const lateSchemaOwner = vi.fn(async () => undefined)
    let unsubLate = () => {}
    const removeProbe3 = registerAutoReloadCleanlinessProbe(() => true)
    try {
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      h3.windowEvents.dispatchEvent(new Event("pagehide"))
      // Build retirement is now in flight (retiring === true, phase === "current")
      h3.setVersion("offline")
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      unsubLate = registerBusinessSchemaOwner(lateSchemaOwner)
      await vi.advanceTimersByTimeAsync(0)
      expect(lateSchemaOwner).toHaveBeenCalledExactlyOnceWith(true)
    } finally {
      releaseBuildOwner?.()
      unsubLate()
      unsubBuild()
      removeProbe3()
    }
  })

  it("supports bounded ATTEMPT_KEY backoff retries (3 attempts), legacy plain-string recovery, 15s stall watchdog even after beforeunload, reloadForLatestDocument on SW fail, resume-apply + interaction/suspended cancel, and daemon BroadcastChannel sync", async () => {
    // 1. reloadForLatestDocument still proceeds with location.replace even when SW unregister fails,
    //    and beforeunload WITHOUT pagehide still fires the 15s stall watchdog cleanly
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-sw-fail-manual" } })
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: {
        controller: { state: "activated" },
        getRegistration: vi.fn(async () => ({ unregister: vi.fn(async () => false) })),
        register: h.register,
      },
    })
    await reloadForLatestDocument()
    expect(h.replace).toHaveBeenCalledOnce()
    h.windowEvents.dispatchEvent(new Event("beforeunload"))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()

    // Schema-bump beforeunload WITHOUT pagehide also still fires onStall() at 15s (restores SW + transitions to failed)
    const hStall = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-beforeunload-stall" } })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(hStall.replace).toHaveBeenCalledOnce()
    hStall.windowEvents.dispatchEvent(new Event("beforeunload"))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(hStall.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))

    // 2. Legacy plain-string ATTEMPT_KEY blocks auto-reload as exhausted; structured JSON supports 3-attempt backoff [30s, 120s, 600s]
    const h2 = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-backoff" } })
    const marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "build-backoff")
    h2.storage.set("alook:business-schema-update-attempt", marker)
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h2.replace).not.toHaveBeenCalled()

    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    h2.storage.set("alook:business-schema-update-attempt", JSON.stringify({ marker, attempts: 1, at: Date.now() }))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h2.replace).not.toHaveBeenCalled()
    // After 30s backoff elapses, pollOnce automatically retries (attempt 2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h2.replace).toHaveBeenCalledTimes(1)
    expect(JSON.parse(h2.storage.get("alook:business-schema-update-attempt")!)).toMatchObject({ marker, attempts: 2 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    // Still within 120s backoff for attempt 2
    await vi.advanceTimersByTimeAsync(90_000)
    expect(h2.replace).toHaveBeenCalledTimes(1)
    // Once 120s elapses, pollOnce automatically retries (attempt 3)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(h2.replace).toHaveBeenCalledTimes(2)
    expect(JSON.parse(h2.storage.get("alook:business-schema-update-attempt")!)).toMatchObject({ marker, attempts: 3 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    await vi.advanceTimersByTimeAsync(700_000)
    expect(h2.replace).toHaveBeenCalledTimes(2)
    h2.windowEvents.dispatchEvent(new Event("pagehide"))

    // 3. Cold-open & resume auto-update: immediate switch within 5s when clean & uninteracted; cancelled on all interaction events
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const h3 = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-cold-open" } })
    const removeProbe3 = registerAutoReloadCleanlinessProbe(() => true)
    const signals = attachDocumentUpdateSignals(vi.fn())
    try {
      await discoverDocumentUpdate({ force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h3.replace).toHaveBeenCalledOnce()
      expect(new URL(h3.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-cold-open`)
      h3.windowEvents.dispatchEvent(new Event("pagehide"))

      for (const interactionEvent of ["pointerdown", "wheel", "compositionstart", "input", "beforeinput", "paste", "dragenter", "drop", "touchstart"] as const) {
        h3.replace.mockClear()
        h3.register.mockClear()
        h3.storage.clear()
        let releaseResumeUnregister!: () => void
        h3.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseResumeUnregister = () => resolve(true) }))
        h3.setVisibility("hidden")
        h3.setVisibility("visible")
        h3.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: `build-resume-cancel-${interactionEvent}` })
        await discoverDocumentUpdate({ force: true })
        await Promise.resolve()
        h3.windowEvents.dispatchEvent(new Event(interactionEvent))
        releaseResumeUnregister()
        await vi.advanceTimersByTimeAsync(0)
        expect(h3.replace, interactionEvent).not.toHaveBeenCalled()
        expect(h3.register, interactionEvent).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      }

      // 3b. visibilitychange(visible) -> pointerdown -> delayed native "resumed" IPC does NOT wipe interactedSinceResume or reload
      h3.replace.mockClear()
      h3.storage.clear()
      h3.setVisibility("hidden")
      h3.setVisibility("visible")
      h3.windowEvents.dispatchEvent(new Event("pointerdown"))
      noteNativeLifecycleState("resumed")
      h3.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-late-native-resume" })
      await discoverDocumentUpdate({ force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h3.replace).not.toHaveBeenCalled()

      // 4. Native suspended update aborts if noteNativeLifecycleState("resumed") fires mid-unregister
      h3.replace.mockClear()
      h3.register.mockClear()
      h3.storage.clear()
      let releaseSuspUnregister!: () => void
      h3.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseSuspUnregister = () => resolve(true) }))
      noteAvailableDocumentBuild("build-suspended-cancel")
      noteNativeLifecycleState("suspended")
      expect(maybeAutoUpdateSuspendedDocument()).toBe(true)
      await Promise.resolve()
      await Promise.resolve()
      noteNativeLifecycleState("resumed")
      releaseSuspUnregister()
      await vi.advanceTimersByTimeAsync(0)
      expect(h3.replace).not.toHaveBeenCalled()
      expect(h3.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
    } finally {
      signals.dispose()
      removeProbe3()
    }

    // 5. BroadcastChannel syncs latestDaemonVersion across sibling tabs monotonically
    const channels = new Set<{ onmessage: ((event: MessageEvent) => void) | null }>()
    class FakeBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null
      constructor() { channels.add(this) }
      postMessage(data: unknown) {
        for (const peer of channels) if (peer !== this) peer.onmessage?.({ data } as MessageEvent)
      }
      close() { channels.delete(this) }
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const signals2 = attachDocumentUpdateSignals(vi.fn())
    const peer = new FakeBroadcastChannel()
    try {
      peer.postMessage({ type: "daemon", version: "0.2.5" })
      expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.2.5")
      peer.postMessage({ type: "daemon", version: "0.2.1" })
      expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.2.5")
    } finally {
      peer.close()
      signals2.dispose()
    }
  })

  it("prevents re-entrant maybeAutoUpdateDocument on pending composer draft flush, throttles non-forced discoverDocumentUpdate for 15s, and returns false offline in reloadForLatestDocument", async () => {
    // 1. Pending debounced draft flushed silently during maybeAutoUpdateHiddenDocument executes exactly 1 update attempt
    const h = setupHarness({ visibilityState: "hidden", initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-no-reentry" } })
    const localMap = new Map<string, string>()
    const localStorageMock = {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => { localMap.set(k, v) },
      removeItem: (k: string) => { localMap.delete(k) },
    }
    vi.stubGlobal("localStorage", localStorageMock)
    const removeDraftProbe = registerAutoReloadCleanlinessProbe(() => !hasUnflushedComposerDrafts())
    const signals = attachDocumentUpdateSignals(vi.fn())
    try {
      scheduleComposerDraftWrite("acct-1:s1/c1", buildPlainTextComposerDoc("draft flushed during hidden check"))
      noteAvailableDocumentBuild("build-no-reentry")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).toHaveBeenCalledTimes(1)
      expect(h.replace).toHaveBeenCalledTimes(1)
      h.windowEvents.dispatchEvent(new Event("pagehide"))
    } finally {
      clearPendingComposerDrafts()
      signals.dispose()
      removeDraftProbe()
    }

    // 2. discoverDocumentUpdate throttles non-forced calls within 15s while force: true checks immediately
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const h2 = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID } })
    await discoverDocumentUpdate()
    await discoverDocumentUpdate()
    expect(h2.fetchMock).toHaveBeenCalledTimes(1)
    await discoverDocumentUpdate({ force: true })
    expect(h2.fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(15_000)
    await discoverDocumentUpdate()
    expect(h2.fetchMock).toHaveBeenCalledTimes(3)

    // 3. reloadForLatestDocument returns false without calling location.reload() when offline and probe returns null
    h2.setVersion("offline")
    vi.stubGlobal("navigator", { onLine: false })
    expect(await reloadForLatestDocument()).toBe(false)
    expect(h2.reload).not.toHaveBeenCalled()
    expect(h2.replace).not.toHaveBeenCalled()
  })
})
