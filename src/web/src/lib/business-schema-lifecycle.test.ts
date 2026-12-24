import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { WEB_BUILD_ID } from "./web-build"
import { businessUpdateMarker, writeUpdateTimingHandoff } from "./service-worker/business-upgrade"
import * as clientErrorCollector from "@alook/shared/client-errors/collector"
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
  noteAvailableDocumentBuild,
  noteNativeLifecycleState,
  notePageLifecycleFreeze,
  notePageLifecycleResume,
  notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  registerBusinessSchemaOwner,
  reloadBusinessSchemaUpdate,
  reloadForLatestDocument,
  reloadIfNewerDocumentAvailable,
  rememberBusinessUpdateAttempt,
  requestBusinessSchemaUpdate,
  resetBusinessSchemaLifecycleForTests,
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
  resetBusinessSchemaLifecycleForTests()
})

afterEach(() => {
  resetBusinessSchemaLifecycleForTests()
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

      // Edge flips to V+1 -> Attempt 1 of applyLiveUpdate runs fast-bounded SW unregister, retires owners with invalidatePersisted=true, then replaces URL
      const callOrder: string[] = []
      h.unregister.mockImplementationOnce(async () => { callOrder.push("unregister"); return true })
      retired.mockImplementationOnce(async () => { callOrder.push("retire") })
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v2" })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(callOrder).toEqual(["unregister", "retire"])
      expect(retired).toHaveBeenCalledExactlyOnceWith(true)
      expect(h.unregister).toHaveBeenCalledTimes(1)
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
      // Must NOT reload into V+1; restores SW unregistered during V+1 attempt
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.unregister).toHaveBeenCalledTimes(1)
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
      expect(h.unregister).toHaveBeenCalledTimes(1)
      expect(h.replace).toHaveBeenCalledOnce()

      // Navigation stall past 15s without beforeunload/pagehide transitions to failed
      await vi.advanceTimersByTimeAsync(15_000)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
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

    // Hidden Attempt 2 fallback unregisters SW and re-registers SW if tab becomes visible mid-unregister
    let releaseUnregister!: () => void
    h.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseUnregister = () => resolve(true) }))
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "hidden-next-build"),
        attempts: 1,
        at: Date.now() - 60_000,
        totalAttempts: 1,
        windowStartedAt: Date.now() - 60_000,
      }))
      noteAvailableDocumentBuild("hidden-next-build")
      h.setVisibility("hidden")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      // Blink visible -> hidden while Attempt 2 unregister is awaiting -> must abort AND re-register SW!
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

      // Clean and hidden -> Attempt 1 skips SW unregister, calls location.replace, retires owners with invalidatePersisted=false on pagehide
      dirty = false
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).not.toHaveBeenCalled()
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

      // 3. Clean visible window without loop marker: reloads immediately (Attempt 1 skips SW unregister) & retires owners with invalidatePersisted=false on pagehide
      h.storage.clear()
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).not.toHaveBeenCalled()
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

      // 6. Unfocused Desktop window stays uninterrupted (no 60s force-refresh on blur)
      h.storage.clear()
      h.replace.mockClear()
      h.setFocused(false)
      const signals = attachDocumentUpdateSignals(vi.fn())
      try {
        noteAvailableDocumentBuild("desktop-unfocused-v3")
        await vi.advanceTimersByTimeAsync(120_000)
        expect(h.replace).not.toHaveBeenCalled()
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

      // 2. Persisted BFCache pagehide clears ready so pageshow recovers instead of freezing on Refreshing…
      h.register.mockClear()
      const persistedHide = Object.assign(new Event("pagehide"), { persisted: true })
      h.windowEvents.dispatchEvent(persistedHide)
      expect(businessSchemaLifecycle.get().ready).toBeUndefined()

      h.replace.mockClear()
      h.storage.clear()
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-after-bfcache" })
      h.windowEvents.dispatchEvent(new Event("pageshow"))
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")
    } finally {
      unsubHung()
    }

    // 3. Schema upgrade proceeds through SW unregister returning false/timing out (4s), while preserving loop protection, retiring reset on failed, and foreground same-schema SW-fail abort
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const h2 = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-sw-fail" } })
    const activeSw = { controller: {}, getRegistration: vi.fn(async () => ({ unregister: vi.fn(async () => false) })), register: h2.register }
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: activeSw })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const retiredOnSwFalse = vi.fn(async () => undefined)
    const unsubRetiredOnSwFalse = registerBusinessSchemaOwner(retiredOnSwFalse)
    try {
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(retiredOnSwFalse).toHaveBeenCalledExactlyOnceWith(true)
      expect(h2.replace).toHaveBeenCalledOnce()
      expect(new URL(h2.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION + 1}:build-sw-fail`)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })
      h2.windowEvents.dispatchEvent(new Event("pagehide"))

      // Loop protection still holds if stale page reloads and immediately hits 426 within backoff
      resetBusinessSchemaLifecycleForTests()
      h2.replace.mockClear()
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
      expect(h2.replace).not.toHaveBeenCalled()

      // Newly mounted owner during phase === "failed" must NOT be prematurely disk-wiped (retiring reset on failed)
      const lateFailedOwner = vi.fn(async () => undefined)
      const unsubLateFailed = registerBusinessSchemaOwner(lateFailedOwner)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(lateFailedOwner).not.toHaveBeenCalled()
      } finally {
        unsubLateFailed()
      }

      // Hung registration.unregister() (> 4s) on Attempt 2 fallback proceeds cleanly to retireOwners + location.replace instead of failing into Couldn't finish updating
      resetBusinessSchemaLifecycleForTests()
      h2.storage.clear()
      h2.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "build-sw-fail"),
        attempts: 1,
        at: Date.now() - 60_000,
        totalAttempts: 1,
        windowStartedAt: Date.now() - 60_000,
      }))
      h2.replace.mockClear()
      const retiredOnSwTimeout = vi.fn(async () => undefined)
      const unsubRetiredOnSwTimeout = registerBusinessSchemaOwner(retiredOnSwTimeout)
      try {
        const hungSw = { controller: {}, getRegistration: vi.fn(async () => ({ unregister: vi.fn(() => new Promise<boolean>(() => {})) })), register: h2.register }
        vi.stubGlobal("navigator", { onLine: true, serviceWorker: hungSw })
        requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
        await vi.advanceTimersByTimeAsync(3_999)
        expect(h2.replace).not.toHaveBeenCalled()
        expect(businessSchemaLifecycle.get().phase).toBe("updating")
        await vi.advanceTimersByTimeAsync(1)
        expect(retiredOnSwTimeout).toHaveBeenCalledExactlyOnceWith(true)
        expect(h2.replace).toHaveBeenCalledOnce()
        expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })
        h2.windowEvents.dispatchEvent(new Event("pagehide"))
      } finally {
        unsubRetiredOnSwTimeout()
      }

      // Same-schema foreground auto-update on Attempt 2 aborts cleanly on failed SW unregister without poisoning ATTEMPT_KEY
      resetBusinessSchemaLifecycleForTests()
      h2.storage.clear()
      const priorSame = JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "build-same-sw-fail"),
        attempts: 1,
        at: Date.now() - 60_000,
        totalAttempts: 1,
        windowStartedAt: Date.now() - 60_000,
      })
      h2.storage.set("alook:business-schema-update-attempt", priorSame)
      h2.replace.mockClear()
      vi.stubGlobal("navigator", { onLine: true, serviceWorker: activeSw })
      h2.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-same-sw-fail" })
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h2.replace).not.toHaveBeenCalled()
      expect(h2.storage.get("alook:business-schema-update-attempt")).toBe(priorSame)
    } finally {
      unsubRetiredOnSwFalse()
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

    // 4. Intervening edit mid-unregister (Attempt 2 SW fallback) cancels hidden auto-update cleanly & re-registers SW
    const h3 = setupHarness({ visibilityState: "hidden", initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-edit-cancel" } })
    h3.storage.set("alook:business-schema-update-attempt", JSON.stringify({
      marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "build-edit-cancel"),
      attempts: 1,
      at: Date.now() - 60_000,
      totalAttempts: 1,
      windowStartedAt: Date.now() - 60_000,
    }))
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

      // 4. Native suspended mode MUST NOT navigate while OS is freezing the WebView
      h.replace.mockClear()
      h.storage.clear()
      h.setVisibility("visible")
      noteAvailableDocumentBuild("build-native-suspended")
      noteNativeLifecycleState("suspended")
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).not.toHaveBeenCalled()
      noteNativeLifecycleState("resumed")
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
      // Seed Attempt 1 so Attempt 2 triggers bounded 1x SW unregister fallback (W3C controller stays non-null until unload)
      h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "build-w3c-1"),
        attempts: 1,
        at: Date.now() - 60_000,
        totalAttempts: 1,
        windowStartedAt: Date.now() - 60_000,
      }))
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

      // 3. getRegistration() rejection/timeout with active controller on Attempt 2 STILL fails closed without poisoning ATTEMPT_KEY
      h.replace.mockClear()
      h.storage.clear()
      const priorReject = JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "build-w3c-reject"),
        attempts: 1,
        at: Date.now() - 60_000,
        totalAttempts: 1,
        windowStartedAt: Date.now() - 60_000,
      })
      h.storage.set("alook:business-schema-update-attempt", priorReject)
      w3cGetRegistration.mockRejectedValueOnce(new Error("SW storage error"))
      h.setVisibility("visible")
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-w3c-reject" })
      await discoverDocumentUpdate({ reloadIfClean: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBe(priorReject)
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

  it("proceeds on manual reload when SW unregister fails, calls window.stop on 15s stall even after beforeunload, and still reloads when offline", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-sw-fail-manual" } })
    const stop = vi.fn()
    Object.assign(window, { stop })
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: {
        controller: { state: "activated" },
        getRegistration: vi.fn(async () => ({ unregister: vi.fn(async () => false) })),
        register: h.register,
      },
    })
    expect(await reloadForLatestDocument()).toBe(true)
    expect(h.replace).toHaveBeenCalledOnce()
    h.windowEvents.dispatchEvent(new Event("beforeunload"))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(stop).toHaveBeenCalledOnce()
    expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()

    // Offline /version.json failure still calls window.location.reload() (SW precache serves the shell)
    h.setVersion("offline")
    h.setOnLine(false)
    expect(await reloadForLatestDocument()).toBe(true)
    expect(h.reload).toHaveBeenCalledOnce()

    // Schema-bump beforeunload WITHOUT pagehide still fires onStall() at 15s (stops nav, transitions to failed)
    resetBusinessSchemaLifecycleForTests()
    const hStall = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-beforeunload-stall" } })
    const stallStop = vi.fn()
    Object.assign(window, { stop: stallStop })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(hStall.replace).toHaveBeenCalledOnce()
    hStall.windowEvents.dispatchEvent(new Event("beforeunload"))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(stallStop).toHaveBeenCalledOnce()
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
  })

  it("blocks legacy plain-string ATTEMPT_KEY as exhausted and supports 3-attempt JSON backoff [30s, 120s]", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-backoff" } })
    const marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "build-backoff")
    h.storage.set("alook:business-schema-update-attempt", marker)
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.replace).not.toHaveBeenCalled()

    resetBusinessSchemaLifecycleForTests()
    h.storage.set("alook:business-schema-update-attempt", JSON.stringify({ marker, attempts: 1, at: Date.now() }))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.replace).not.toHaveBeenCalled()
    // After 30s backoff elapses, pollOnce automatically retries (attempt 2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.replace).toHaveBeenCalledTimes(1)
    expect(JSON.parse(h.storage.get("alook:business-schema-update-attempt")!)).toMatchObject({ marker, attempts: 2 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    // Still within 120s backoff for attempt 2
    await vi.advanceTimersByTimeAsync(90_000)
    expect(h.replace).toHaveBeenCalledTimes(1)
    // Once 120s elapses, pollOnce automatically retries (attempt 3)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(h.replace).toHaveBeenCalledTimes(2)
    expect(JSON.parse(h.storage.get("alook:business-schema-update-attempt")!)).toMatchObject({ marker, attempts: 3 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    await vi.advanceTimersByTimeAsync(700_000)
    expect(h.replace).toHaveBeenCalledTimes(2)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it("auto-updates immediately on cold-open/resume when clean, cancels on any user interaction or late native resume race, and aborts suspended update on resume", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-cold-open" } })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const signals = attachDocumentUpdateSignals(vi.fn())
    try {
      await discoverDocumentUpdate({ force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-cold-open`)
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      for (const interactionEvent of ["pointerdown", "wheel", "compositionstart", "input", "beforeinput", "paste", "dragenter", "drop", "touchstart"] as const) {
        h.replace.mockClear()
        h.register.mockClear()
        h.storage.clear()
        const nextBuild = `build-resume-cancel-${interactionEvent}`
        h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
          marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, nextBuild),
          attempts: 1,
          at: Date.now() - 60_000,
          totalAttempts: 1,
          windowStartedAt: Date.now() - 60_000,
        }))
        let releaseResumeUnregister!: () => void
        h.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseResumeUnregister = () => resolve(true) }))
        h.setVisibility("hidden")
        h.setVisibility("visible")
        h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: nextBuild })
        await discoverDocumentUpdate({ force: true })
        await Promise.resolve()
        h.windowEvents.dispatchEvent(new Event(interactionEvent))
        releaseResumeUnregister()
        await vi.advanceTimersByTimeAsync(0)
        expect(h.replace, interactionEvent).not.toHaveBeenCalled()
        expect(h.register, interactionEvent).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      }

      // visibilitychange(visible) -> pointerdown -> delayed native "resumed" IPC does NOT wipe interactedSinceResume or reload
      h.replace.mockClear()
      h.storage.clear()
      h.setVisibility("hidden")
      h.setVisibility("visible")
      h.windowEvents.dispatchEvent(new Event("pointerdown"))
      noteNativeLifecycleState("resumed")
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-late-native-resume" })
      await discoverDocumentUpdate({ force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).not.toHaveBeenCalled()

      // Native suspended/freeze invalidates any in-flight Attempt 2 update via lifecycleEpoch and never navigates while frozen
      h.replace.mockClear()
      h.register.mockClear()
      h.storage.clear()
      h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "build-freeze-abort"),
        attempts: 1,
        at: Date.now() - 60_000,
        totalAttempts: 1,
        windowStartedAt: Date.now() - 60_000,
      }))
      let releaseFreezeUnregister!: () => void
      h.unregister.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseFreezeUnregister = () => resolve(true) }))
      h.setVisibility("hidden")
      noteAvailableDocumentBuild("build-freeze-abort")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      notePageLifecycleFreeze()
      releaseFreezeUnregister()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      notePageLifecycleResume()
    } finally {
      signals.dispose()
      removeProbe()
    }
  })

  it("syncs latestDaemonVersion monotonically across sibling tabs via BroadcastChannel", () => {
    setupHarness()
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
    const signals = attachDocumentUpdateSignals(vi.fn())
    const peer = new FakeBroadcastChannel()
    try {
      peer.postMessage({ type: "daemon", version: "0.2.5" })
      expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.2.5")
      peer.postMessage({ type: "daemon", version: "0.2.1" })
      expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.2.5")
    } finally {
      peer.close()
      signals.dispose()
    }
  })

  it("prevents re-entrant auto-update on draft flush, skips cleanliness probes when visible/focused, and throttles non-forced discoverDocumentUpdate for 15s", async () => {
    // 1. Cheap visibility predicate runs BEFORE cleanliness probe when tab is visible
    const h = setupHarness({ visibilityState: "visible", initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-no-reentry" } })
    const probeSpy = vi.fn(() => !hasUnflushedComposerDrafts())
    const removeDraftProbe = registerAutoReloadCleanlinessProbe(probeSpy)
    const signals = attachDocumentUpdateSignals(vi.fn())
    try {
      h.windowEvents.dispatchEvent(new Event("pointerdown"))
      noteAvailableDocumentBuild("build-no-reentry")
      expect(maybeAutoUpdateHiddenDocument()).toBe(false)
      expect(probeSpy).not.toHaveBeenCalled()

      // 2. Pending debounced draft flushed silently during hidden check executes exactly 1 update attempt
      const localMap = new Map<string, string>()
      vi.stubGlobal("localStorage", {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => { localMap.set(k, v) },
        removeItem: (k: string) => { localMap.delete(k) },
      })
      resetBusinessSchemaLifecycleForTests()
      h.setVisibility("hidden")
      scheduleComposerDraftWrite("acct-1:s1/c1", buildPlainTextComposerDoc("draft flushed during hidden check"))
      noteAvailableDocumentBuild("build-no-reentry-2")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).toHaveBeenCalledTimes(1)
      h.windowEvents.dispatchEvent(new Event("pagehide"))
    } finally {
      clearPendingComposerDrafts()
      signals.dispose()
      removeDraftProbe()
    }

    // 3. discoverDocumentUpdate throttles non-forced calls within 15s while force: true checks immediately
    resetBusinessSchemaLifecycleForTests()
    const h2 = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID } })
    await discoverDocumentUpdate()
    await discoverDocumentUpdate()
    expect(h2.fetchMock).toHaveBeenCalledTimes(1)
    await discoverDocumentUpdate({ force: true })
    expect(h2.fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(15_000)
    await discoverDocumentUpdate()
    expect(h2.fetchMock).toHaveBeenCalledTimes(3)
  })

  it("executes distinct reloads on attempts 1, 2 (+30s), and 3 (+120s) even when stale responses keep ?__alook_schema_update and #hash in location.href", async () => {
    const startHref = "https://alook.test/c/channels/s1/c1?tab=files#msg-4"
    // 1. Same-schema auto-update retries across stale Attempt 1 -> Attempt 2 (+30s) -> Attempt 3 (+120s)
    const h = setupHarness({
      href: startHref,
      visibilityState: "hidden",
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-stale-retry" },
    })
    const seenUrls: string[] = []
    h.replace.mockImplementation((next: string) => {
      expect(next).not.toBe(window.location.href)
      seenUrls.push(next)
      window.location.href = next
    })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      noteAvailableDocumentBuild("build-stale-retry")
      // Attempt 1
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(seenUrls).toHaveLength(1)
      expect(new URL(seenUrls[0]!).hash).toBe("#msg-4")
      h.windowEvents.dispatchEvent(new Event("pagehide"))
      // Stale reload lands back on old build with marker still in URL
      rememberBusinessUpdateAttempt()
      expect(maybeAutoUpdateHiddenDocument()).toBe(false)

      // Attempt 2 at +30s
      await vi.advanceTimersByTimeAsync(30_000)
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(seenUrls).toHaveLength(2)
      expect(seenUrls[1]).not.toBe(seenUrls[0])
      expect(new URL(seenUrls[1]!).hash).toBe("#msg-4")
      h.windowEvents.dispatchEvent(new Event("pagehide"))
      rememberBusinessUpdateAttempt()
      expect(maybeAutoUpdateHiddenDocument()).toBe(false)

      // Attempt 3 at +120s
      await vi.advanceTimersByTimeAsync(120_000)
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(seenUrls).toHaveLength(3)
      expect(new Set(seenUrls).size).toBe(3)
      expect(new URL(seenUrls[2]!).hash).toBe("#msg-4")
      h.windowEvents.dispatchEvent(new Event("pagehide"))

      // Attempt 4 is blocked after exhausting MAX_AUTO_ATTEMPTS
      rememberBusinessUpdateAttempt()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(maybeAutoUpdateHiddenDocument()).toBe(false)

      // Once the updated build loads with a ~3 suffix, rememberBusinessUpdateAttempt scrubs the query param cleanly
      const satisfiedHref = `https://alook.test/c/channels/s1/c1?tab=files&__alook_schema_update=${encodeURIComponent(`${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}~3`)}#msg-4`
      window.location.href = satisfiedHref
      h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID),
        attempts: 3,
        at: Date.now(),
      }))
      rememberBusinessUpdateAttempt()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()
      expect(h.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/channels/s1/c1?tab=files#msg-4")
    } finally {
      removeProbe()
    }

    // 2. Schema-bump retries across stale Attempt 1 -> Attempt 2 (+30s) -> Attempt 3 (+120s) with #hash
    resetBusinessSchemaLifecycleForTests()
    const hSchema = setupHarness({
      href: startHref,
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-schema-retry" },
    })
    const schemaUrls: string[] = []
    hSchema.replace.mockImplementation((next: string) => {
      expect(next).not.toBe(window.location.href)
      schemaUrls.push(next)
      window.location.href = next
    })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(schemaUrls).toHaveLength(1)
    hSchema.windowEvents.dispatchEvent(new Event("pagehide"))

    // Simulate stale reload landing back on old schema with Attempt 1 URL still active
    resetBusinessSchemaLifecycleForTests()
    rememberBusinessUpdateAttempt()
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(schemaUrls).toHaveLength(1)

    // +30s backoff elapses -> Attempt 2 executes genuine reload with distinct URL
    await vi.advanceTimersByTimeAsync(30_000)
    expect(schemaUrls).toHaveLength(2)
    expect(schemaUrls[1]).not.toBe(schemaUrls[0])
    hSchema.windowEvents.dispatchEvent(new Event("pagehide"))

    // Simulate stale reload again -> +120s -> Attempt 3 executes genuine reload with distinct URL
    resetBusinessSchemaLifecycleForTests()
    rememberBusinessUpdateAttempt()
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    await vi.advanceTimersByTimeAsync(120_000)
    expect(schemaUrls).toHaveLength(3)
    expect(new Set(schemaUrls).size).toBe(3)
    hSchema.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it("reloads on schema bump via reloadForLatestDocument even when ATTEMPT_KEY is exhausted or phase is failed", async () => {
    const marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "build-global-error")
    const startHref = `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}#section`
    const h = setupHarness({
      href: startHref,
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-global-error" },
    })
    h.storage.set("alook:business-schema-update-attempt", JSON.stringify({ marker, attempts: 3, at: Date.now() }))

    // Case A: phase === "current" with exhausted ATTEMPT_KEY (e.g. cold global-error.tsx mount)
    expect(await reloadForLatestDocument()).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.replace).toHaveBeenCalledTimes(1)
    expect(h.replace.mock.calls[0]![0]).not.toBe(startHref)
    h.windowEvents.dispatchEvent(new Event("pagehide"))

    // Case B: phase === "failed" after prior schema update failure
    h.replace.mockClear()
    resetBusinessSchemaLifecycleForTests()
    h.storage.set("alook:business-schema-update-attempt", JSON.stringify({ marker, attempts: 3, at: Date.now() }))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.replace).not.toHaveBeenCalled()

    expect(await reloadForLatestDocument()).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.replace).toHaveBeenCalledTimes(1)
    expect(h.replace.mock.calls[0]![0]).not.toBe(startHref)
    h.windowEvents.dispatchEvent(new Event("pagehide"))

    // Case C: Double-clicking reloadForLatestDocument() during a pending schema-bump update coalesces into 1 retireOwners(true) + 1 ATTEMPT_KEY write
    h.replace.mockClear()
    h.unregister.mockClear()
    resetBusinessSchemaLifecycleForTests()
    h.storage.clear()
    let releaseOwner!: () => void
    const ownerRetire = vi.fn(() => new Promise<void>(resolve => { releaseOwner = resolve }))
    const unsubOwner = registerBusinessSchemaOwner(ownerRetire)
    try {
      const click1 = reloadForLatestDocument()
      await vi.advanceTimersByTimeAsync(0)
      const click2 = reloadForLatestDocument()
      expect(click2).toBe(click1)
      expect(ownerRetire).toHaveBeenCalledExactlyOnceWith(true)
      expect(h.unregister).toHaveBeenCalledTimes(1)
      releaseOwner()
      expect(await Promise.all([click1, click2])).toEqual([true, true])
      expect(h.replace).toHaveBeenCalledTimes(1)
      expect(JSON.parse(h.storage.get("alook:business-schema-update-attempt")!)).toMatchObject({ marker, attempts: 2 })
      h.windowEvents.dispatchEvent(new Event("pagehide"))
    } finally {
      releaseOwner?.()
      unsubOwner()
    }
  })

  it("aborts a hanging pre-online discoverDocumentUpdate fetch when discoverDocumentUpdate({ force: true }) arrives on online", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-online-fresh" } })
    let firstSignal: AbortSignal | undefined
    let resolveFirstFetch!: (res: Response) => void
    let fetchCount = 0
    h.fetchMock.mockImplementation((_input: string, init?: RequestInit) => {
      fetchCount += 1
      if (fetchCount === 1) {
        firstSignal = init?.signal ?? undefined
        return new Promise<Response>(resolve => { resolveFirstFetch = resolve })
      }
      return makeVersionResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-online-fresh" })
    })

    const hanging = discoverDocumentUpdate()
    expect(fetchCount).toBe(1)
    expect(firstSignal?.aborted).toBe(false)

    // Online event fires 1.5s later while pre-online fetch is still hanging
    await vi.advanceTimersByTimeAsync(1_500)
    await discoverDocumentUpdate({ force: true })
    expect(firstSignal?.aborted).toBe(true)
    expect(fetchCount).toBe(2)
    expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-online-fresh")

    // Even if the stale first fetch resolves late with old build, it cannot clobber availableBuildId
    resolveFirstFetch(await makeVersionResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }))
    await hanging
    expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-online-fresh")
  })

  it("avoids duplicate /version.json fetch when discoverDocumentUpdate escalates a schema bump and uses fast 1.5s SW unregister on Attempt 1", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-single-probe" } })
    await discoverDocumentUpdate({ force: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.fetchMock).toHaveBeenCalledTimes(1)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    expect(h.replace).toHaveBeenCalledOnce()
    h.windowEvents.dispatchEvent(new Event("pagehide"))

    // Hung SW unregister on Attempt 1 of applyLiveUpdate proceeds after fast 1.5s bound (without waiting 4s)
    resetBusinessSchemaLifecycleForTests()
    h.storage.clear()
    h.replace.mockClear()
    h.unregister.mockClear()
    h.unregister.mockImplementationOnce(() => new Promise<boolean>(() => {}))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(1_400)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    expect(h.replace).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(h.replace).toHaveBeenCalledOnce()
    h.windowEvents.dispatchEvent(new Event("pagehide"))
  })

  it("preserves live owners on BFCache persisted pagehide for both maybeAutoUpdateHiddenDocument and reloadForLatestDocument", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-bfcache-safe" } })
    const retired = vi.fn(async () => undefined)
    const unsubOwner = registerBusinessSchemaOwner(retired)
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      noteAvailableDocumentBuild("build-bfcache-safe")
      h.setVisibility("hidden")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
      expect(retired).not.toHaveBeenCalled()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()

      h.replace.mockClear()
      h.setVisibility("visible")
      expect(await reloadForLatestDocument()).toBe(true)
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
      expect(retired).not.toHaveBeenCalled()
      expect(h.storage.get("alook:business-schema-update-attempt")).toBeUndefined()
    } finally {
      removeProbe()
      unsubOwner()
    }
  })

  it("enforces cross-build 5/10m budget_exhausted without looping, keeps healthy same-schema pages interactive, and strips both update URL params on arrival", async () => {
    const h = setupHarness({
      href: `https://alook.test/c/me?tab=bots&__alook_schema_update=${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}&__alook_update_budget=2#sec-1`,
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-osc-next" },
    })
    expect(rememberBusinessUpdateAttempt()).toBe(true)
    expect(h.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me?tab=bots#sec-1")

    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      const now = Date.now()
      h.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "build-osc-prev"),
        attempts: 1,
        at: now - 60_000,
        totalAttempts: 5,
        windowStartedAt: now - 120_000,
      }))
      h.setVisibility("hidden")
      noteAvailableDocumentBuild("build-osc-next")
      expect(maybeAutoUpdateHiddenDocument()).toBe(false)
      expect(h.replace).not.toHaveBeenCalled()
      // Same-schema healthy page remains in phase === "current" (never locked) with budgetExhausted flag
      expect(businessSchemaLifecycle.get()).toMatchObject({
        phase: "current",
        budgetExhausted: true,
      })

      // Schema bump with exhausted cross-build budget transitions cleanly to failed without looping; manual retry resets budget
      h.setVisibility("visible")
      h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-schema-exhausted" })
      requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "failed", budgetExhausted: true })
      expect(h.replace).not.toHaveBeenCalled()

      retryBusinessSchemaUpdate()
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      h.windowEvents.dispatchEvent(new Event("pagehide"))
    } finally {
      removeProbe()
    }
  })

  it("enters unified Updating… surface during foreground chunk-recovery navigation and restores current phase on bfcache or stall", async () => {
    const h = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-fg-unified" } })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      await discoverDocumentUpdate({ reloadIfClean: true, force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.replace).toHaveBeenCalledOnce()
      expect(businessSchemaLifecycle.get()).toMatchObject({
        phase: "updating",
        ready: true,
        availableBuildId: "build-fg-unified",
      })

      // bfcache persisted pagehide restores phase cleanly
      const persistedPagehide = new Event("pagehide")
      Object.defineProperty(persistedPagehide, "persisted", { value: true })
      h.windowEvents.dispatchEvent(persistedPagehide)
      expect(businessSchemaLifecycle.get().phase).toBe("current")

      // Navigation stall also restores phase cleanly
      h.replace.mockClear()
      await discoverDocumentUpdate({ reloadIfClean: true, force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get().phase).toBe("updating")
      await vi.advanceTimersByTimeAsync(15_000)
      expect(businessSchemaLifecycle.get().phase).toBe("current")
    } finally {
      removeProbe()
    }
  })

  it("validates timing handoff against WEB_BUILD_ID, attempt, and freshness on arrival, drops stale attribution without blocking recovery, and clears stale timing on abandoned navigation", async () => {
    const breadcrumbSpy = vi.spyOn(clientErrorCollector, "recordClientErrorBreadcrumb")
    const now = Date.now()
    const satisfiedHref = `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(`${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}~2`)}`

    // 1. Valid matching toBuild + attempt + fresh handoff consumes cleanly and records sw:reload_ok breadcrumb
    const hValid = setupHarness({ href: satisfiedHref })
    writeUpdateTimingHandoff({
      startedAt: now - 900,
      readyAt: now - 500,
      navAt: now - 200,
      trigger: "auto_resume",
      layer: "runtime_orchestrator",
      fromBuild: "build-prev",
      toBuild: WEB_BUILD_ID,
      attempt: 2,
    })
    expect(rememberBusinessUpdateAttempt()).toBe(true)
    expect(breadcrumbSpy).toHaveBeenCalledWith("sw:reload_ok:runtime_orchestrator:auto_resume")
    expect(hValid.storage.has("alook:web-update-timing")).toBe(false)
    expect(hValid.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me")

    // 2. Mismatched toBuild, mismatched attempt, or expired handoff drops attribution ONLY without blocking reload recovery
    for (const staleHandoff of [
      { startedAt: now - 900, navAt: now - 200, trigger: "auto_resume", layer: "runtime_orchestrator" as const, toBuild: "different-build", attempt: 2 },
      { startedAt: now - 900, navAt: now - 200, trigger: "auto_resume", layer: "runtime_orchestrator" as const, toBuild: WEB_BUILD_ID, attempt: 1 },
      { startedAt: now - 300_000, navAt: now - 180_000, trigger: "auto_resume", layer: "runtime_orchestrator" as const, toBuild: WEB_BUILD_ID, attempt: 2 },
    ]) {
      breadcrumbSpy.mockClear()
      resetBusinessSchemaLifecycleForTests()
      const hStale = setupHarness({ href: satisfiedHref })
      hStale.storage.set("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID),
        attempts: 2,
        at: now - 500,
      }))
      writeUpdateTimingHandoff(staleHandoff)
      expect(rememberBusinessUpdateAttempt()).toBe(true)
      expect(breadcrumbSpy).not.toHaveBeenCalledWith(expect.stringContaining("sw:reload_ok:"))
      expect(hStale.storage.has("alook:web-update-timing")).toBe(false)
      expect(hStale.storage.has("alook:business-schema-update-attempt")).toBe(false)
      expect(hStale.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me")
    }

    // 3. Abandoned navigation (replace throws or navigation stall watchdog fires) clears stale timing handoff
    resetBusinessSchemaLifecycleForTests()
    const hThrow = setupHarness({ initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next-throw" } })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      hThrow.replace.mockImplementationOnce(() => { throw new Error("replace blocked") })
      await discoverDocumentUpdate({ reloadIfClean: true, force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(hThrow.storage.has("alook:web-update-timing")).toBe(false)

      // Navigation stall clears stale timing handoff
      hThrow.replace.mockImplementationOnce(() => undefined)
      await discoverDocumentUpdate({ reloadIfClean: true, force: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(hThrow.storage.has("alook:web-update-timing")).toBe(true)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(hThrow.storage.has("alook:web-update-timing")).toBe(false)
    } finally {
      removeProbe()
    }
  })

  it("reloadIfNewerDocumentAvailable returns false when offline, frozen, suspended, or on the same build without a waiting SW", async () => {
    const h = setupHarness({
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID },
    })
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
    expect(h.replace).not.toHaveBeenCalled()
    expect(h.reload).not.toHaveBeenCalled()

    // Offline guard short-circuits without fetching
    h.fetchMock.mockClear()
    h.setOnLine(false)
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
    expect(h.fetchMock).not.toHaveBeenCalled()
    h.setOnLine(true)

    // Frozen and nativeSuspended guards short-circuit without fetching
    notePageLifecycleFreeze()
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
    expect(h.fetchMock).not.toHaveBeenCalled()
    notePageLifecycleResume()

    noteNativeLifecycleState("suspended")
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
    expect(h.fetchMock).not.toHaveBeenCalled()
    noteNativeLifecycleState("resumed")
  })

  it("reloadIfNewerDocumentAvailable reloads once on newer buildId, respects 2s timeout, pokes waiting SW, and prevents reload loops", async () => {
    const h = setupHarness({
      initialVersion: { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-self-heal-next" },
    })

    // 1) Newer buildId triggers reloadForLatestDocument once; second call for same target is blocked
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(true)
    expect(h.replace).toHaveBeenCalledTimes(1)
    expect(h.storage.get("alook:boot-retry-web-reload")).toBe(`${BUSINESS_SCHEMA_VERSION}:build-self-heal-next`)
    h.windowEvents.dispatchEvent(new Event("pagehide"))

    h.replace.mockClear()
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
    expect(h.replace).not.toHaveBeenCalled()

    // 2) Waiting SW on same buildId sends SKIP_WAITING and reloads once, then blocks loop
    resetBusinessSchemaLifecycleForTests()
    h.storage.clear()
    h.reload.mockClear()
    h.setVersion({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const postMessage = vi.fn()
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ waiting: { postMessage }, unregister: h.unregister })),
        register: h.register,
      },
    })
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(true)
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    expect(h.reload).toHaveBeenCalledTimes(1)
    expect(h.storage.get("alook:boot-retry-web-reload")).toBe(`waiting_sw:${WEB_BUILD_ID}`)

    h.reload.mockClear()
    postMessage.mockClear()
    expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
    expect(postMessage).not.toHaveBeenCalled()
    expect(h.reload).not.toHaveBeenCalled()

    // 3) Hanging /version.json respects bounded timeout and returns false cleanly
    resetBusinessSchemaLifecycleForTests()
    h.storage.clear()
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ unregister: h.unregister })),
        register: h.register,
      },
    })
    h.fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}))
    const pending = reloadIfNewerDocumentAvailable(5_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await pending).toBe(false)
  })
})
