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
  rememberBusinessUpdateAttempt,
  requestBusinessSchemaUpdate,
  resetBusinessSchemaLifecycleForTests,
  resolveLatestDaemonVersion,
  retryBusinessSchemaUpdate,
} from "./business-schema-lifecycle"

type VersionReply =
  | { schemaVersion: number; buildId: string; latestDaemonVersion?: unknown }
  | "404"
  | "html"
  | "503"
  | "offline"
type Harness = ReturnType<typeof setupHarness>

const ATTEMPT_KEY = "alook:business-schema-update-attempt"
const TIMING_KEY = "alook:web-update-timing"
const SW_REG_ARGS = ["/sw.js", { scope: "/", updateViaCache: "none" }] as const
const testCleanups: Array<() => void> = []

const onTestCleanup = (fn: () => void) => {
  testCleanups.push(fn)
  return fn
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function jsonVersionResponse(schemaVersion: number, buildId: string, latestDaemonVersion?: unknown): Response {
  const extra = latestDaemonVersion === undefined ? {} : { latestDaemonVersion }
  return new Response(JSON.stringify({ schemaVersion, buildId, ...extra }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  })
}

const textResponse = (body: string, status: number, type: string) =>
  Promise.resolve(new Response(body, { status, headers: { "Content-Type": type } }))

function makeVersionResponse(reply: VersionReply): Promise<Response> {
  if (reply === "offline") return Promise.reject(new TypeError("offline"))
  if (reply === "404") return textResponse("Not Found", 404, "text/plain")
  if (reply === "html") return textResponse("<html><body>shell</body></html>", 200, "text/html")
  if (reply === "503") return textResponse("error", 503, "application/json")
  return Promise.resolve(jsonVersionResponse(reply.schemaVersion, reply.buildId, reply.latestDaemonVersion))
}

function makeStorageMock(map: Map<string, string>) {
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value),
    removeItem: (key: string) => map.delete(key),
  }
}

function installFakeBroadcastChannel() {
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
  return FakeBroadcastChannel
}

function addOwner(impl: (invalidatePersisted: boolean) => Promise<void> = async () => undefined) {
  const retire = vi.fn(impl)
  const unsub = onTestCleanup(registerBusinessSchemaOwner(retire))
  return { retire, unsub }
}

function addHeldOwner() {
  const d = deferred<void>()
  const retire = vi.fn(() => d.promise)
  const unsub = registerBusinessSchemaOwner(retire)
  const dispose = onTestCleanup(() => {
    d.resolve()
    unsub()
  })
  return { retire, release: () => d.resolve(), dispose }
}

const addCleanProbe = (probe: () => boolean = () => true) => onTestCleanup(registerAutoReloadCleanlinessProbe(probe))
const addBlocker = (blocker: () => boolean) => onTestCleanup(registerAutoReloadBlocker(blocker))
const attachTrackedSignals = (onFocusCheck = vi.fn()) => {
  const signals = attachDocumentUpdateSignals(onFocusCheck)
  onTestCleanup(() => signals.dispose())
  return signals
}
const resetToCurrent = () =>
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
const flushTick = () => vi.advanceTimersByTimeAsync(0)
const lifecycleState = () => businessSchemaLifecycle.get()
const requestSchemaAndFlush = (version: number) => {
  requestBusinessSchemaUpdate(version)
  return flushTick()
}
const discoverAndFlush = async (options?: Parameters<typeof discoverDocumentUpdate>[0]) => {
  await discoverDocumentUpdate(options)
  await flushTick()
}
const retryAndFlush = () => {
  retryBusinessSchemaUpdate()
  return flushTick()
}
const reloadSchemaAndFlush = () => {
  reloadBusinessSchemaUpdate()
  return flushTick()
}

async function triggerHiddenAutoUpdate(h: Harness, buildId?: string) {
  h.setVisibility("hidden")
  if (buildId) noteAvailableDocumentBuild(buildId)
  expect(maybeAutoUpdateHiddenDocument()).toBe(true)
  await flushTick()
}

function expectFailedWithoutReplace(h: Harness, expected?: Record<string, unknown>) {
  if (expected) expect(lifecycleState()).toMatchObject({ phase: "failed", ...expected })
  else expect(lifecycleState().phase).toBe("failed")
  expect(h.replace).not.toHaveBeenCalled()
}

async function expectAbortedUnregisterRestoresSw(h: Harness, release: () => void, label?: string) {
  release()
  await flushTick()
  expect(h.replace, label).not.toHaveBeenCalled()
  expect(h.register, label).toHaveBeenCalledWith(...SW_REG_ARGS)
}

function expectFailClosedReload(h: Harness, retired: ReturnType<typeof vi.fn>) {
  expect(h.unregister).not.toHaveBeenCalled()
  expect(h.replace).not.toHaveBeenCalled()
  expect(retired).not.toHaveBeenCalled()
  expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()
}

function setupHarness(options?: {
  href?: string
  visibilityState?: DocumentVisibilityState
  focused?: boolean
  onLine?: boolean
  serviceWorkerMode?: "ok" | "missing" | "security-error"
  initialVersion?: VersionReply
  buildId?: string
  schemaVersion?: number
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
  let currentReply: VersionReply = options?.initialVersion ?? {
    schemaVersion: options?.schemaVersion ?? BUSINESS_SCHEMA_VERSION,
    buildId: options?.buildId ?? WEB_BUILD_ID,
  }

  const doc = Object.assign(
    Object.defineProperty(docEvents, "visibilityState", { configurable: true, get: () => visibility }),
    { hasFocus: () => focused },
  ) as EventTarget & { visibilityState: DocumentVisibilityState; hasFocus: () => boolean }
  vi.stubGlobal(
    "window",
    Object.assign(windowEvents, {
      location: { href, origin: new URL(href).origin, replace, reload },
      history: { state: { keep: 1 }, replaceState },
    }),
  )
  vi.stubGlobal("document", doc)

  const storage = new Map<string, string>()
  vi.stubGlobal("sessionStorage", makeStorageMock(storage))

  const unregister = vi.fn(async () => true)
  const register = vi.fn(async () => ({ unregister }))
  const baseNav = () => ({ get onLine() { return onLine } })
  const stubSw = (serviceWorker: Record<string, unknown>) =>
    vi.stubGlobal("navigator", { get onLine() { return onLine }, serviceWorker })
  const stubControlledSw = (unregisterFn: () => Promise<boolean>) =>
    stubSw({
      controller: { state: "activated" },
      getRegistration: vi.fn(async () => ({ unregister: unregisterFn })),
      register,
    })
  const swMode = options?.serviceWorkerMode ?? "ok"
  if (swMode === "missing") {
    vi.stubGlobal("navigator", baseNav())
  } else if (swMode === "security-error") {
    const nav = baseNav()
    Object.defineProperty(nav, "serviceWorker", { get() { throw new DOMException("SecurityError", "SecurityError") } })
    vi.stubGlobal("navigator", nav)
  } else {
    stubSw({ getRegistration: vi.fn(async () => ({ unregister })), register })
  }

  const fetchMock = vi.fn((_input: string, _init?: RequestInit) => makeVersionResponse(currentReply))
  vi.stubGlobal("fetch", fetchMock)

  const seedAttempt = (
    version: number,
    buildId: string,
    opts?: { attempts?: number; ageMs?: number; totalAttempts?: number; windowAgeMs?: number },
  ) => {
    const now = Date.now()
    const payload: Record<string, unknown> = {
      marker: businessUpdateMarker(version, buildId),
      attempts: opts?.attempts ?? 1,
      at: now - (opts?.ageMs ?? 0),
    }
    if (opts?.totalAttempts !== undefined) payload.totalAttempts = opts.totalAttempts
    if (opts?.windowAgeMs !== undefined) payload.windowStartedAt = now - opts.windowAgeMs
    const raw = JSON.stringify(payload)
    storage.set(ATTEMPT_KEY, raw)
    return raw
  }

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
    stubSw,
    stubControlledSw,
    seedAttempt,
    seedPriorAttempt: (version: number, buildId: string) =>
      seedAttempt(version, buildId, { attempts: 1, ageMs: 60_000, totalAttempts: 1, windowAgeMs: 60_000 }),
    getAttempt: () => storage.get(ATTEMPT_KEY),
    setVersion: (reply: VersionReply) => { currentReply = reply },
    setBuild: (buildId: string, schemaVersion: number = BUSINESS_SCHEMA_VERSION) => {
      currentReply = { schemaVersion, buildId }
    },
    setVisibility: (next: DocumentVisibilityState) => {
      visibility = next
      docEvents.dispatchEvent(new Event("visibilitychange"))
    },
    setFocused: (next: boolean) => {
      focused = next
      windowEvents.dispatchEvent(new Event(next ? "focus" : "blur"))
    },
    setOnLine: (next: boolean) => { onLine = next },
    dispatchWindow: (type: string) => windowEvents.dispatchEvent(new Event(type)),
    pagehide: (persisted = false) => {
      const event = new Event("pagehide")
      if (persisted) Object.defineProperty(event, "persisted", { value: true })
      windowEvents.dispatchEvent(event)
    },
    clearPhase: (opts?: { storage?: boolean; register?: boolean; unregister?: boolean; reload?: boolean }) => {
      replace.mockClear()
      if (opts?.storage ?? true) storage.clear()
      if (opts?.register) register.mockClear()
      if (opts?.unregister) unregister.mockClear()
      if (opts?.reload) reload.mockClear()
    },
    expectReplacedWith: (version: number, buildId: string) => {
      expect(replace).toHaveBeenCalledOnce()
      const marker = new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update")
      expect(marker).toBe(`${version}:${buildId}`)
    },
    holdUnregister: () => {
      const d = deferred<boolean>()
      unregister.mockImplementationOnce(() => d.promise)
      return onTestCleanup(() => d.resolve(true))
    },
    trackNavigations: () => {
      const seenUrls: string[] = []
      replace.mockImplementation((next: string) => {
        expect(next).not.toBe(window.location.href)
        seenUrls.push(next)
        window.location.href = next
      })
      return seenUrls
    },
  }
}

beforeEach(() => {
  resetBusinessSchemaLifecycleForTests()
})

afterEach(() => {
  while (testCleanups.length > 0) testCleanups.pop()!()
  resetBusinessSchemaLifecycleForTests()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("business-schema-lifecycle (/version.json SSOT)", () => {
  it("bounds stale /version.json rollout skew at 5m into failed and auto-recovers once edge flips", async () => {
    const h = setupHarness()
    const { retire: retired } = addOwner()

    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })

    // Past 30s rollout hint: still updating with no SW touch or owner retirement
    await vi.advanceTimersByTimeAsync(35_000)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()
    expect(h.unregister).not.toHaveBeenCalled()
    expect(retired).not.toHaveBeenCalled()

    // At 5m deadline: bounded transition to failed while preserving owners
    await vi.advanceTimersByTimeAsync(265_000)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    expect(h.replace).not.toHaveBeenCalled()
    expect(retired).not.toHaveBeenCalled()

    // Edge flips to V+1 -> fast-bounded SW unregister, retires owners with invalidatePersisted=true, then replaces URL
    const callOrder: string[] = []
    h.unregister.mockImplementationOnce(async () => {
      callOrder.push("unregister")
      return true
    })
    retired.mockImplementationOnce(async () => {
      callOrder.push("retire")
    })
    h.setBuild("build-v2", BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(callOrder).toEqual(["unregister", "retire"])
    expect(retired).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    h.expectReplacedWith(BUSINESS_SCHEMA_VERSION + 1, "build-v2")
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true, ready: true })

    h.pagehide()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("clears edgeReady, re-registers SW, and rejects V+1 on mid-flight V+1 -> V+2 escalation during owner retirement", async () => {
    const h = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v1" })
    const held = addHeldOwner()

    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(businessSchemaLifecycle.get()).toMatchObject({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
      edgeReady: true,
    })

    // Escalate to V+2 while owner retirement is still pending
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 2 })
    expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()

    await expectAbortedUnregisterRestoresSw(h, held.release)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    expect(businessSchemaLifecycle.get().edgeReady).toBeUndefined()

    // Once edge serves V+2, upgrades cleanly
    h.setBuild("build-v2", BUSINESS_SCHEMA_VERSION + 2)
    await vi.advanceTimersByTimeAsync(5_000)
    h.expectReplacedWith(BUSINESS_SCHEMA_VERSION + 2, "build-v2")
  })

  it("clears edgeReady on mixed-PoP revert and keeps Reload now / Try again safe when /version.json is < expected", async () => {
    const h = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-v1" })
    const held = addHeldOwner()
    const priorAttempt = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "prior-build")
    h.storage.set(ATTEMPT_KEY, priorAttempt)

    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(businessSchemaLifecycle.get().edgeReady).toBe(true)

    const expectSafeUpdatingNoop = () => {
      expect(businessSchemaLifecycle.get()).toEqual({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(h.unregister).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
      expect(h.getAttempt()).toBe(priorAttempt)
    }

    // Mixed-PoP serves stale V while user clicks Reload now -> clears edgeReady, stays updating
    h.unregister.mockClear()
    h.setBuild(WEB_BUILD_ID)
    await reloadSchemaAndFlush()
    expectSafeUpdatingNoop()

    // Release owner and simulate Try again from failed while edge is still < expected
    held.release()
    await flushTick()
    businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 }))
    await retryAndFlush()
    expectSafeUpdatingNoop()
  })

  it("bounds offline/5xx failures at 5m, pauses while hidden, and auto-recovers on 15s poll or online event", async () => {
    const h = setupHarness({ initialVersion: "503" })
    const { retire: retired } = addOwner()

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
    h.setBuild("build-recovered", BUSINESS_SCHEMA_VERSION + 1)
    h.dispatchWindow("online")
    await flushTick()
    expect(retired).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.replace).toHaveBeenCalledOnce()

    // Also verify 15s background recovery polling in failed phase
    resetToCurrent()
    h.replace.mockClear()
    h.setVersion("offline")
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    h.setBuild("build-v2-poll", BUSINESS_SCHEMA_VERSION + 2)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.replace).toHaveBeenCalledOnce()
  })

  it.each(["missing", "security-error"] as const)(
    "degrades cleanly when navigator.serviceWorker is %s",
    async (serviceWorkerMode) => {
      const h = setupHarness({ serviceWorkerMode, schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-no-sw" })
      await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
      h.expectReplacedWith(BUSINESS_SCHEMA_VERSION + 1, "build-no-sw")
    },
  )

  it("fails closed on reloadBusinessSchemaUpdate when /version.json returns null (both offline and online) and deduplicates double-clicks", async () => {
    const h = setupHarness({ initialVersion: "offline", onLine: false })
    const { retire: retired } = addOwner()
    const setEdgeReady = () =>
      businessSchemaLifecycle.setState(() => ({
        phase: "updating",
        expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
        edgeReady: true,
      }))

    // Offline: never unregisters SW, never skips retireOwners, never navigates
    setEdgeReady()
    await reloadSchemaAndFlush()
    expectFailClosedReload(h, retired)

    // Online with 503/offline null: STILL fail-closed (never unregisters SW or bypasses retireOwners)
    h.setOnLine(true)
    h.setVersion("503")
    setEdgeReady()
    await reloadSchemaAndFlush()
    expectFailClosedReload(h, retired)

    // Concurrent double-clicks share one in-flight check and still retire owners before replacing
    const pendingFetch = deferred<Response>()
    h.fetchMock.mockImplementationOnce(() => pendingFetch.promise)
    const callsBefore = h.fetchMock.mock.calls.length
    reloadBusinessSchemaUpdate()
    reloadBusinessSchemaUpdate()
    expect(h.fetchMock.mock.calls.length).toBe(callsBefore + 1)
    pendingFetch.resolve(jsonVersionResponse(BUSINESS_SCHEMA_VERSION + 1, "b-click"))
    await flushTick()
    expect(retired).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    expect(h.replace).toHaveBeenCalledOnce()

    // Navigation stall past 15s without beforeunload/pagehide transitions to failed
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
  })

  it("aborts in-flight /version.json fetch and immediately repolls on Try again, V+1->V+2 escalation, and online via pollToken", async () => {
    const h = setupHarness({ initialVersion: "503" })
    const resolvers: Array<{ resolve: (r: Response) => void; signal?: AbortSignal }> = []
    h.fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      const d = deferred<Response>()
      resolvers.push({ resolve: d.resolve, signal: init?.signal ?? undefined })
      return d.promise
    })

    // 1. Escalation V+1 -> V+2 while V+1 poll is in flight aborts old poll and immediately issues a fresh poll
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    expect(resolvers).toHaveLength(1)
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
    expect(resolvers[0]!.signal?.aborted).toBe(true)
    expect(resolvers).toHaveLength(2)

    // Resolving aborted stale poll does NOT overwrite state or navigate
    resolvers[0]!.resolve(jsonVersionResponse(BUSINESS_SCHEMA_VERSION + 2, "stale-ignored"))
    await flushTick()
    expect(h.replace).not.toHaveBeenCalled()

    // 2. Online event while fetch #2 is in flight immediately aborts #2 and triggers #3
    h.dispatchWindow("online")
    expect(resolvers[1]!.signal?.aborted).toBe(true)
    expect(resolvers).toHaveLength(3)

    // 3. Try again from failed while background 15s poll is in flight immediately aborts old poll and starts fresh poll
    businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 2 }))
    retryBusinessSchemaUpdate()
    expect(resolvers[2]!.signal?.aborted).toBe(true)
    expect(resolvers).toHaveLength(4)
    resolvers[3]!.resolve(jsonVersionResponse(BUSINESS_SCHEMA_VERSION + 2, "fresh-v2"))
    await flushTick()
    h.expectReplacedWith(BUSINESS_SCHEMA_VERSION + 2, "fresh-v2")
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
    h.pagehide()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(h.fetchMock.mock.calls.length).toBe(callsBeforePageHide)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")

    // Rejecting owner -> failed; lastAutoRecoveredMarker stops 15s flicker; newer buildId retries ONLY failed owner
    let failOwnerOnce = true
    const { retire: goodOwner, unsub: unsubGood } = addOwner()
    const { retire: flakyOwner, unsub: unsubFlaky } = addOwner(
      vi.fn(async () => {
        if (failOwnerOnce) {
          failOwnerOnce = false
          throw new Error("IDB busy")
        }
      }),
    )
    h.setBuild("build-flaky", BUSINESS_SCHEMA_VERSION + 1)
    h.dispatchWindow("pageshow")
    await flushTick()
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(goodOwner).toHaveBeenCalledTimes(1)
    expect(flakyOwner).toHaveBeenCalledTimes(1)
    expect(h.replace).not.toHaveBeenCalled()

    // Wait 15s in failed with SAME buildId -> anti-flicker skips re-attempting build-flaky
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(flakyOwner).toHaveBeenCalledTimes(1)

    // Newer buildId auto-recovers, retrying ONLY failed owner without re-running already-retired goodOwner
    h.setBuild("build-fixed", BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(goodOwner).toHaveBeenCalledTimes(1)
    expect(flakyOwner).toHaveBeenCalledTimes(2)
    expect(h.replace).toHaveBeenCalledOnce()
    unsubGood()
    unsubFlaky()

    // Hung owner caps cleanly at OWNER_RETIRE_TIMEOUT_MS (30s) into failed without freezing Updating…
    resetToCurrent()
    addOwner(() => new Promise<void>(() => {}))
    h.setBuild("build-hung", BUSINESS_SCHEMA_VERSION + 2)
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 2)
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
  })

  it("handles mixed-PoP < schema in reloadForLatestDocument and re-registers SW when cancelled hidden update had unregistered", async () => {
    const h = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION - 1, buildId: "older-pop-build" })
    // Mixed-PoP < schema must NOT unregister SW or navigate with a lower-schema marker
    await reloadForLatestDocument()
    expect(h.unregister).not.toHaveBeenCalled()
    expect(h.replace).not.toHaveBeenCalled()
    expect(h.reload).toHaveBeenCalledOnce()

    // Hidden Attempt 2 fallback unregisters SW and re-registers SW if tab becomes visible mid-unregister
    const releaseUnregister = h.holdUnregister()
    addCleanProbe()
    h.seedPriorAttempt(BUSINESS_SCHEMA_VERSION, "hidden-next-build")
    await triggerHiddenAutoUpdate(h, "hidden-next-build")
    // Blink visible -> hidden while Attempt 2 unregister is awaiting -> must abort AND re-register SW!
    h.setVisibility("visible")
    h.setVisibility("hidden")
    await expectAbortedUnregisterRestoresSw(h, releaseUnregister)
  })

  it("handles same-schema discovery, hidden clean auto-update, dirty deferral, and ViewRecovery reloadForLatestDocument", async () => {
    const h = setupHarness({ buildId: "same-schema-next" })
    let dirty = true
    addCleanProbe()
    addBlocker(() => dirty)
    const { retire: retired } = addOwner()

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

    // Clean and hidden -> Attempt 1 skips SW unregister, calls location.replace, retires owners on pagehide
    dirty = false
    expect(maybeAutoUpdateHiddenDocument()).toBe(true)
    await flushTick()
    expect(h.unregister).not.toHaveBeenCalled()
    expect(h.replace).toHaveBeenCalledOnce()
    expect(retired).not.toHaveBeenCalled()
    h.pagehide()
    expect(retired).toHaveBeenCalledExactlyOnceWith(false)

    // ViewRecovery reloadForLatestDocument: newer build replaces, same build reloads, higher schema escalates
    h.clearPhase({ storage: false, reload: true })
    await reloadForLatestDocument()
    expect(h.replace).toHaveBeenCalledOnce()
    expect(h.reload).not.toHaveBeenCalled()

    h.setBuild(WEB_BUILD_ID)
    await reloadForLatestDocument()
    expect(h.reload).toHaveBeenCalledOnce()

    h.setBuild("schema-bump", BUSINESS_SCHEMA_VERSION + 1)
    await reloadForLatestDocument()
    expect(businessSchemaLifecycle.get().expectedVersion).toBe(BUSINESS_SCHEMA_VERSION + 1)
  })

  it("scrubs satisfied __alook_schema_update markers, blocks infinite reload loops, and ignores public routes", async () => {
    const satisfiedMarker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    const h = setupHarness({
      href: `https://alook.test/c/me?keep=1&__alook_schema_update=${encodeURIComponent(satisfiedMarker)}#hash`,
      schemaVersion: BUSINESS_SCHEMA_VERSION + 1,
      buildId: "loop-build",
    })
    rememberBusinessUpdateAttempt()
    expect(h.getAttempt()).toBeUndefined()
    expect(h.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me?keep=1#hash")

    // Automatic loop guard prevents repeating exact same attempted marker within backoff window
    h.seedAttempt(BUSINESS_SCHEMA_VERSION + 1, "loop-build")
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expectFailedWithoutReplace(h)

    // Explicit Try again bypasses loop guard
    await retryAndFlush()
    expect(h.replace).toHaveBeenCalledOnce()

    // Public route ignores schema update & build note
    resetToCurrent()
    const pub = setupHarness({ href: "https://alook.test/pricing" })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    noteAvailableDocumentBuild("ignored-build")
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
    expect(pub.fetchMock).not.toHaveBeenCalled()
  })

  it("enforces URL-marker loop guard when sessionStorage throws, retires late owners, fails closed on throwing cleanliness probes, and aborts when leaving business routes", async () => {
    // 1. sessionStorage denied -> falls back to URL query-param marker for loop guard; explicit retry succeeds
    const marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "b-denied")
    const h = setupHarness({
      href: `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}`,
      schemaVersion: BUSINESS_SCHEMA_VERSION + 1,
      buildId: "b-denied",
    })
    const throwDenied = () => { throw new DOMException("denied", "SecurityError") }
    vi.stubGlobal("sessionStorage", { getItem: throwDenied, setItem: throwDenied, removeItem: throwDenied })
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expectFailedWithoutReplace(h)

    // Late owner registering mid-retirement is also retired before location.replace
    const heldFirst = addHeldOwner()
    await retryAndFlush()
    const { retire: lateRetired, unsub: unsubLate } = addOwner()
    heldFirst.release()
    await flushTick()
    expect(lateRetired).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.replace).toHaveBeenCalledOnce()
    heldFirst.dispose()
    unsubLate()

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
    resetToCurrent()
    let href = "https://alook.test/c/channels/s1/c1"
    const replaceRoute = vi.fn()
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        location: { get href() { return href }, origin: "https://alook.test", replace: replaceRoute, reload: vi.fn() },
      }),
    )
    let routeFetch = deferred<Response>()
    vi.stubGlobal("fetch", vi.fn(() => {
      routeFetch = deferred<Response>()
      return routeFetch.promise
    }))
    const pendingReload = reloadForLatestDocument()
    href = "https://alook.test/c/channels/s1/c2"
    routeFetch.resolve(jsonVersionResponse(BUSINESS_SCHEMA_VERSION, "other-build"))
    await pendingReload
    expect(replaceRoute).not.toHaveBeenCalled()

    // Leaving to public /blog during schema poll returns to current cleanly
    href = "https://alook.test/c/me"
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    href = "https://alook.test/blog"
    routeFetch.resolve(jsonVersionResponse(BUSINESS_SCHEMA_VERSION + 1, "future"))
    await flushTick()
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
    expect(replaceRoute).not.toHaveBeenCalled()
  })

  it("auto-reloads a clean visible document on stale-chunk discoverDocumentUpdate({ reloadIfClean: true }), respects dirty/loop/offline/cross-schema guards, and supports unfocused Desktop auto-update", async () => {
    const h = setupHarness({ buildId: "same-schema-v2" })
    let dirty = true
    addCleanProbe()
    addBlocker(() => dirty)
    const { retire: retired } = addOwner()

    // 1. Dirty visible window: notes availableBuildId, does NOT reload
    await discoverDocumentUpdate({ reloadIfClean: true })
    expect(businessSchemaLifecycle.get().availableBuildId).toBe("same-schema-v2")
    expect(h.replace).not.toHaveBeenCalled()

    // 2. Clean visible window with tripped loop guard (within backoff): does NOT reload
    dirty = false
    h.seedAttempt(BUSINESS_SCHEMA_VERSION, "same-schema-v2")
    await discoverDocumentUpdate({ reloadIfClean: true })
    expect(h.replace).not.toHaveBeenCalled()

    // 3. Clean visible window without loop marker: reloads immediately & retires owners on pagehide
    h.storage.clear()
    await discoverAndFlush({ reloadIfClean: true })
    expect(h.unregister).not.toHaveBeenCalled()
    h.expectReplacedWith(BUSINESS_SCHEMA_VERSION, "same-schema-v2")
    expect(retired).not.toHaveBeenCalled()
    h.pagehide()
    expect(retired).toHaveBeenCalledExactlyOnceWith(false)

    // 4. Same buildId rollback clears availableBuildId and never reloads; offline never reloads
    h.clearPhase({ storage: false, unregister: true })
    h.setBuild(WEB_BUILD_ID)
    await discoverDocumentUpdate({ reloadIfClean: true })
    expect(businessSchemaLifecycle.get().availableBuildId).toBeUndefined()
    expect(h.replace).not.toHaveBeenCalled()

    h.setVersion("offline")
    await discoverDocumentUpdate({ reloadIfClean: true })
    expect(h.replace).not.toHaveBeenCalled()

    // 5. Race A: concurrent passive + active discoverDocumentUpdate shares 1 fetch and still reloads
    h.clearPhase()
    const sharedFetch = deferred<Response>()
    const callsBeforeShared = h.fetchMock.mock.calls.length
    h.fetchMock.mockImplementationOnce(() => sharedFetch.promise)
    const passive = discoverDocumentUpdate()
    const active = discoverDocumentUpdate({ reloadIfClean: true })
    expect(h.fetchMock.mock.calls.length).toBe(callsBeforeShared + 1)
    sharedFetch.resolve(jsonVersionResponse(BUSINESS_SCHEMA_VERSION, "same-schema-shared"))
    await Promise.all([passive, active])
    await flushTick()
    h.expectReplacedWith(BUSINESS_SCHEMA_VERSION, "same-schema-shared")
    h.pagehide()

    // 6. Unfocused Desktop window stays uninterrupted (no 60s force-refresh on blur)
    h.clearPhase()
    h.setFocused(false)
    const signals = attachTrackedSignals()
    noteAvailableDocumentBuild("desktop-unfocused-v3")
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.replace).not.toHaveBeenCalled()
    signals.dispose()

    // 7. Cross-schema bump escalates to schema update (retireOwners(true)), NOT same-schema reload
    h.clearPhase()
    retired.mockClear()
    h.setBuild("schema-vNext", BUSINESS_SCHEMA_VERSION + 1)
    await discoverAndFlush({ reloadIfClean: true })
    expect(businessSchemaLifecycle.get()).toMatchObject({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
    })
    expect(retired).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.replace).toHaveBeenCalledOnce()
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
    const h = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-escape" })
    const { unsub: unsubHung } = addOwner(() => new Promise<void>(() => {}))
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true })
    expect(h.replace).not.toHaveBeenCalled()

    reloadBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.replace).toHaveBeenCalledOnce()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })

    // 2. Persisted BFCache pagehide clears ready so pageshow recovers instead of freezing on Refreshing…
    h.register.mockClear()
    h.pagehide(true)
    expect(businessSchemaLifecycle.get().ready).toBeUndefined()

    h.clearPhase()
    h.setBuild("build-after-bfcache", BUSINESS_SCHEMA_VERSION + 1)
    h.dispatchWindow("pageshow")
    await flushTick()
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    unsubHung()

    // 3. Schema upgrade proceeds through SW unregister returning false/timing out (4s)
    resetToCurrent()
    const h2 = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-sw-fail" })
    const failUnregister = vi.fn(async () => false)
    h2.stubControlledSw(failUnregister)
    addCleanProbe()
    const { retire: retiredOnSwFalse } = addOwner()

    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(retiredOnSwFalse).toHaveBeenCalledExactlyOnceWith(true)
    h2.expectReplacedWith(BUSINESS_SCHEMA_VERSION + 1, "build-sw-fail")
    expect(lifecycleState()).toMatchObject({ phase: "updating", ready: true })
    h2.pagehide()

    // Loop protection still holds if stale page reloads and immediately hits 426 within backoff
    resetBusinessSchemaLifecycleForTests()
    h2.replace.mockClear()
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expectFailedWithoutReplace(h2)

    // Newly mounted owner during phase === "failed" must NOT be prematurely disk-wiped
    const { retire: lateFailedOwner, unsub: unsubLateFailed } = addOwner()
    await flushTick()
    expect(lateFailedOwner).not.toHaveBeenCalled()
    unsubLateFailed()

    // Hung registration.unregister() (> 4s) on Attempt 2 fallback proceeds cleanly to retireOwners + location.replace
    resetBusinessSchemaLifecycleForTests()
    h2.clearPhase()
    h2.seedPriorAttempt(BUSINESS_SCHEMA_VERSION + 1, "build-sw-fail")
    const { retire: retiredOnSwTimeout, unsub: unsubTimeout } = addOwner()
    h2.stubControlledSw(vi.fn(() => new Promise<boolean>(() => {})))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(h2.replace).not.toHaveBeenCalled()
    expect(lifecycleState().phase).toBe("updating")
    await vi.advanceTimersByTimeAsync(1)
    expect(retiredOnSwTimeout).toHaveBeenCalledExactlyOnceWith(true)
    expect(h2.replace).toHaveBeenCalledOnce()
    expect(lifecycleState()).toMatchObject({ phase: "updating", ready: true })
    h2.pagehide()
    unsubTimeout()

    // Same-schema foreground auto-update on Attempt 2 aborts cleanly on failed SW unregister
    resetBusinessSchemaLifecycleForTests()
    h2.clearPhase()
    const priorSame = h2.seedPriorAttempt(BUSINESS_SCHEMA_VERSION, "build-same-sw-fail")
    h2.stubControlledSw(failUnregister)
    h2.setBuild("build-same-sw-fail")
    await discoverAndFlush({ reloadIfClean: true })
    expect(h2.replace).not.toHaveBeenCalled()
    expect(h2.getAttempt()).toBe(priorSame)
  })

  it("deduplicates reloadForLatestDocument double-clicks, isolates watchdogs from autoUpdateInFlight, falls back to location.reload offline, and cancels hidden update on intervening edit", async () => {
    const h = setupHarness({ buildId: "build-dedup" })
    const removeProbe = addCleanProbe()

    // 1. Concurrent reloadForLatestDocument clicks deduplicate to 1 fetch & 1 replace; stall restores marker & SW
    const callsBefore = h.fetchMock.mock.calls.length
    const first = reloadForLatestDocument()
    const second = reloadForLatestDocument()
    expect(first).toBe(second)
    await first
    expect(h.fetchMock.mock.calls.length).toBe(callsBefore + 1)
    expect(h.replace).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.getAttempt()).toBeUndefined()

    // 2. Overlapping foreground auto-update + manual reloadForLatestDocument does NOT leak autoUpdateInFlight
    h.replace.mockClear()
    h.setBuild("build-overlap-1")
    await discoverAndFlush({ reloadIfClean: true })
    expect(h.replace).toHaveBeenCalledTimes(1)
    await reloadForLatestDocument()
    expect(h.replace).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(15_000)

    // Next build still auto-reloads (autoUpdateInFlight was NOT leaked!)
    h.replace.mockClear()
    h.setBuild("build-overlap-2")
    await discoverAndFlush({ reloadIfClean: true })
    expect(h.replace).toHaveBeenCalledOnce()
    h.pagehide()

    // 3. Offline / probe failure modes fall back to window.location.reload() without unregistering SW
    h.clearPhase({ storage: false, reload: true, unregister: true })
    for (const failure of ["offline", "503", "404", "html"] as const) {
      h.setVersion(failure)
      await reloadForLatestDocument()
    }
    expect(h.unregister).not.toHaveBeenCalled()
    expect(h.replace).not.toHaveBeenCalled()
    expect(h.reload).toHaveBeenCalledTimes(4)
    removeProbe()

    // 4. Intervening edit mid-unregister (Attempt 2 SW fallback) cancels hidden auto-update cleanly & re-registers SW
    const h3 = setupHarness({ visibilityState: "hidden", buildId: "build-edit-cancel" })
    h3.seedPriorAttempt(BUSINESS_SCHEMA_VERSION, "build-edit-cancel")
    let dirty = false
    addCleanProbe()
    addBlocker(() => dirty)
    const releaseUnregister = h3.holdUnregister()
    noteAvailableDocumentBuild("build-edit-cancel")
    expect(maybeAutoUpdateHiddenDocument()).toBe(true)
    await flushTick()
    dirty = true
    notifyAutoReloadBlockerChanged()
    await expectAbortedUnregisterRestoresSw(h3, releaseUnregister)
  })

  it("handles capture-phase <script>/<link> chunk errors, deferred blocker-clear re-triggers, cross-tab BroadcastChannel sync, and native suspended mode", async () => {
    const h = setupHarness({ buildId: "build-resource-1" })
    const FakeBroadcastChannel = installFakeBroadcastChannel()
    let dirty = false
    addCleanProbe()
    addBlocker(() => dirty)
    attachTrackedSignals()

    const dispatchResourceError = (tagName: string, src: string) => {
      const event = new Event("error")
      Object.defineProperty(event, "target", { value: { tagName, src } })
      h.windowEvents.dispatchEvent(event)
      return flushTick()
    }

    // 1. Capture-phase <script> /_next/static/chunks/ error triggers foreground auto-reload; non-chunk <img> is ignored
    await dispatchResourceError("IMG", "https://alook.test/avatar.png")
    expect(h.replace).not.toHaveBeenCalled()
    await dispatchResourceError("SCRIPT", "https://alook.test/_next/static/chunks/stale.js")
    expect(h.replace).toHaveBeenCalledOnce()
    h.pagehide()

    // 2. Hidden tab with transient dirty outbox auto-updates the instant blocker clears
    h.clearPhase()
    dirty = true
    h.setVisibility("hidden")
    noteAvailableDocumentBuild("build-blocker-clear")
    expect(maybeAutoUpdateHiddenDocument()).toBe(false)
    dirty = false
    notifyAutoReloadBlockerChanged()
    await flushTick()
    expect(h.replace).toHaveBeenCalledOnce()
    h.pagehide()

    // 3. Cross-tab BroadcastChannel delivers new build to hidden clean sibling tab
    h.clearPhase()
    const sibling = new FakeBroadcastChannel()
    sibling.postMessage({ type: "build", buildId: "build-from-sibling" })
    await flushTick()
    expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-from-sibling")
    expect(h.replace).toHaveBeenCalledOnce()
    h.pagehide()
    sibling.close()

    // 4. Native suspended mode MUST NOT navigate while OS is freezing the WebView
    h.clearPhase()
    h.setVisibility("visible")
    noteAvailableDocumentBuild("build-native-suspended")
    noteNativeLifecycleState("suspended")
    await flushTick()
    expect(h.replace).not.toHaveBeenCalled()
    noteNativeLifecycleState("resumed")
  })

  it("handles W3C SW controller-after-unregister without deadlock, prevents superseded Attempt 1 SW reregister, preserves offline deadline, and escalates in-flight build retirement", async () => {
    // 1. Real W3C SW spec: unregister() sets registration to undefined while sw.controller stays non-null until unload
    const h = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-w3c-1" })
    let registered = true
    const w3cUnregister = vi.fn(async () => {
      registered = false
      return true
    })
    const w3cRegister = vi.fn(async () => {
      registered = true
      return { unregister: w3cUnregister }
    })
    const w3cGetRegistration = vi.fn(async () => (registered ? { unregister: w3cUnregister } : undefined))
    h.stubSw({ controller: { state: "activated" }, getRegistration: w3cGetRegistration, register: w3cRegister })

    const heldAttempt1 = addHeldOwner()
    h.seedPriorAttempt(BUSINESS_SCHEMA_VERSION + 1, "build-w3c-1")
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(w3cUnregister).toHaveBeenCalledTimes(1)
    expect(registered).toBe(false)
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", edgeReady: true })

    // User clicks Reload now (Attempt 2): getRegistration() -> undefined with controller !== null must NOT deadlock
    await reloadSchemaAndFlush()
    heldAttempt1.release()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(w3cRegister).not.toHaveBeenCalled()
    expect(h.replace).toHaveBeenCalledOnce()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })

    // If Attempt 2 itself stalls (15s watchdog), SW IS restored once since Attempt 1 had unregistered it
    await vi.advanceTimersByTimeAsync(15_000)
    expect(w3cRegister).toHaveBeenCalledWith(...SW_REG_ARGS)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    heldAttempt1.dispose()

    // 2. Tab 2 (sw.controller !== null, getRegistration() === undefined) still navigates on manual & hidden auto-update
    resetToCurrent()
    registered = false
    h.clearPhase()
    h.setBuild("build-w3c-tab2")
    const removeProbe = addCleanProbe()
    await reloadForLatestDocument()
    expect(h.replace).toHaveBeenCalledTimes(1)
    h.pagehide()

    h.clearPhase()
    await triggerHiddenAutoUpdate(h, "build-w3c-tab2-hidden")
    expect(h.replace).toHaveBeenCalledTimes(1)
    h.pagehide()

    // 3. getRegistration() rejection/timeout with active controller on Attempt 2 STILL fails closed
    h.clearPhase()
    const priorReject = h.seedPriorAttempt(BUSINESS_SCHEMA_VERSION, "build-w3c-reject")
    w3cGetRegistration.mockRejectedValueOnce(new Error("SW storage error"))
    h.setVisibility("visible")
    h.setBuild("build-w3c-reject")
    await discoverAndFlush({ reloadIfClean: true })
    expect(h.replace).not.toHaveBeenCalled()
    expect(h.getAttempt()).toBe(priorReject)
    removeProbe()

    // 4. Offline reloadBusinessSchemaUpdate() preserves the remaining 5m deadline instead of resetting it
    resetToCurrent()
    const h2 = setupHarness({ initialVersion: "offline" })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(lifecycleState().phase).toBe("updating")
    reloadBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(60_000)
    expectFailedWithoutReplace(h2)

    // 5. Schema bump arriving mid-build-retirement escalates retiringSchema without being clobbered
    resetToCurrent()
    const h3 = setupHarness({ buildId: "build-escalate-retire" })
    const buildRetire = deferred<void>()
    onTestCleanup(() => buildRetire.resolve())
    addOwner((inv) => (inv ? Promise.resolve() : buildRetire.promise))
    addCleanProbe()
    await discoverAndFlush({ reloadIfClean: true })
    h3.pagehide()
    h3.setVersion("offline")
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    const { retire: lateSchemaOwner } = addOwner()
    await flushTick()
    expect(lateSchemaOwner).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("proceeds on manual reload when SW unregister fails, calls window.stop on 15s stall even after beforeunload, and still reloads when offline", async () => {
    const expectBeforeunloadStallStops = async (harness: Harness) => {
      const stop = vi.fn()
      Object.assign(window, { stop })
      expect(harness.replace).toHaveBeenCalledOnce()
      harness.dispatchWindow("beforeunload")
      await vi.advanceTimersByTimeAsync(15_000)
      expect(stop).toHaveBeenCalledOnce()
    }

    const h = setupHarness({ buildId: "build-sw-fail-manual" })
    h.stubControlledSw(vi.fn(async () => false))
    expect(await reloadForLatestDocument()).toBe(true)
    await expectBeforeunloadStallStops(h)
    expect(h.getAttempt()).toBeUndefined()

    // Offline /version.json failure still calls window.location.reload() (SW precache serves the shell)
    h.setVersion("offline")
    h.setOnLine(false)
    expect(await reloadForLatestDocument()).toBe(true)
    expect(h.reload).toHaveBeenCalledOnce()

    // Schema-bump beforeunload WITHOUT pagehide still fires onStall() at 15s (stops nav, transitions to failed)
    resetBusinessSchemaLifecycleForTests()
    const hStall = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-beforeunload-stall" })
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    await expectBeforeunloadStallStops(hStall)
    expect(lifecycleState().phase).toBe("failed")
  })

  it("blocks legacy plain-string ATTEMPT_KEY as exhausted and supports 3-attempt JSON backoff [30s, 120s]", async () => {
    const h = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-backoff" })
    const marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "build-backoff")
    h.storage.set(ATTEMPT_KEY, marker)
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expectFailedWithoutReplace(h)

    resetBusinessSchemaLifecycleForTests()
    h.seedAttempt(BUSINESS_SCHEMA_VERSION + 1, "build-backoff")
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expectFailedWithoutReplace(h)
    // After 30s backoff elapses, pollOnce automatically retries (attempt 2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.replace).toHaveBeenCalledTimes(1)
    expect(JSON.parse(h.getAttempt()!)).toMatchObject({ marker, attempts: 2 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    // Still within 120s backoff for attempt 2
    await vi.advanceTimersByTimeAsync(90_000)
    expect(h.replace).toHaveBeenCalledTimes(1)
    // Once 120s elapses, pollOnce automatically retries (attempt 3)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(h.replace).toHaveBeenCalledTimes(2)
    expect(JSON.parse(h.getAttempt()!)).toMatchObject({ marker, attempts: 3 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    await vi.advanceTimersByTimeAsync(700_000)
    expect(h.replace).toHaveBeenCalledTimes(2)
    h.pagehide()
  })

  it("auto-updates immediately on cold-open/resume when clean, cancels on any user interaction or late native resume race, and aborts suspended update on resume", async () => {
    const h = setupHarness({ buildId: "build-cold-open" })
    addCleanProbe()
    attachTrackedSignals()

    await discoverAndFlush({ force: true })
    h.expectReplacedWith(BUSINESS_SCHEMA_VERSION, "build-cold-open")
    h.pagehide()

    const interactionEvents = [
      "pointerdown", "wheel", "compositionstart", "input", "beforeinput", "paste", "dragenter", "drop", "touchstart",
    ] as const
    for (const interactionEvent of interactionEvents) {
      h.clearPhase({ register: true })
      const nextBuild = `build-resume-cancel-${interactionEvent}`
      h.seedPriorAttempt(BUSINESS_SCHEMA_VERSION, nextBuild)
      const releaseResumeUnregister = h.holdUnregister()
      h.setVisibility("hidden")
      h.setVisibility("visible")
      h.setBuild(nextBuild)
      await discoverDocumentUpdate({ force: true })
      await Promise.resolve()
      h.dispatchWindow(interactionEvent)
      await expectAbortedUnregisterRestoresSw(h, releaseResumeUnregister, interactionEvent)
    }

    // visibilitychange(visible) -> pointerdown -> delayed native "resumed" IPC does NOT wipe interactedSinceResume
    h.clearPhase()
    h.setVisibility("hidden")
    h.setVisibility("visible")
    h.dispatchWindow("pointerdown")
    noteNativeLifecycleState("resumed")
    h.setBuild("build-late-native-resume")
    await discoverAndFlush({ force: true })
    expect(h.replace).not.toHaveBeenCalled()

    // Native suspended/freeze invalidates any in-flight Attempt 2 update via lifecycleEpoch
    h.clearPhase({ register: true })
    h.seedPriorAttempt(BUSINESS_SCHEMA_VERSION, "build-freeze-abort")
    const releaseFreezeUnregister = h.holdUnregister()
    await triggerHiddenAutoUpdate(h, "build-freeze-abort")
    notePageLifecycleFreeze()
    await expectAbortedUnregisterRestoresSw(h, releaseFreezeUnregister)
    notePageLifecycleResume()
  })

  it("syncs latestDaemonVersion monotonically across sibling tabs via BroadcastChannel", () => {
    setupHarness()
    const FakeBroadcastChannel = installFakeBroadcastChannel()
    attachTrackedSignals()
    const peer = new FakeBroadcastChannel()
    onTestCleanup(() => peer.close())
    peer.postMessage({ type: "daemon", version: "0.2.5" })
    expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.2.5")
    peer.postMessage({ type: "daemon", version: "0.2.1" })
    expect(businessSchemaLifecycle.get().latestDaemonVersion).toBe("0.2.5")
  })

  it("prevents re-entrant auto-update on draft flush, skips cleanliness probes when visible/focused, and throttles non-forced discoverDocumentUpdate for 15s", async () => {
    // 1. Cheap visibility predicate runs BEFORE cleanliness probe when tab is visible
    const h = setupHarness({ visibilityState: "visible", buildId: "build-no-reentry" })
    const probeSpy = vi.fn(() => !hasUnflushedComposerDrafts())
    const removeDraftProbe = addCleanProbe(probeSpy)
    const signals = attachTrackedSignals()
    onTestCleanup(() => clearPendingComposerDrafts())

    h.dispatchWindow("pointerdown")
    noteAvailableDocumentBuild("build-no-reentry")
    expect(maybeAutoUpdateHiddenDocument()).toBe(false)
    expect(probeSpy).not.toHaveBeenCalled()

    // 2. Pending debounced draft flushed silently during hidden check executes exactly 1 update attempt
    vi.stubGlobal("localStorage", makeStorageMock(new Map<string, string>()))
    resetBusinessSchemaLifecycleForTests()
    h.setVisibility("hidden")
    scheduleComposerDraftWrite("acct-1:s1/c1", buildPlainTextComposerDoc("draft flushed during hidden check"))
    noteAvailableDocumentBuild("build-no-reentry-2")
    expect(maybeAutoUpdateHiddenDocument()).toBe(true)
    await flushTick()
    expect(h.unregister).not.toHaveBeenCalled()
    expect(h.replace).toHaveBeenCalledTimes(1)
    h.pagehide()
    clearPendingComposerDrafts()
    signals.dispose()
    removeDraftProbe()

    // 3. discoverDocumentUpdate throttles non-forced calls within 15s while force: true checks immediately
    resetBusinessSchemaLifecycleForTests()
    const h2 = setupHarness()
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
    const h = setupHarness({ href: startHref, visibilityState: "hidden", buildId: "build-stale-retry" })
    const seenUrls = h.trackNavigations()
    const removeProbe = addCleanProbe()

    noteAvailableDocumentBuild("build-stale-retry")
    const runHiddenAttempt = async (expectedCount: number) => {
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await flushTick()
      expect(seenUrls).toHaveLength(expectedCount)
      expect(new URL(seenUrls[expectedCount - 1]!).hash).toBe("#msg-4")
      h.pagehide()
    }

    await runHiddenAttempt(1)
    rememberBusinessUpdateAttempt()
    expect(maybeAutoUpdateHiddenDocument()).toBe(false)

    await vi.advanceTimersByTimeAsync(30_000)
    await runHiddenAttempt(2)
    expect(seenUrls[1]).not.toBe(seenUrls[0])
    rememberBusinessUpdateAttempt()
    expect(maybeAutoUpdateHiddenDocument()).toBe(false)

    await vi.advanceTimersByTimeAsync(120_000)
    await runHiddenAttempt(3)
    expect(new Set(seenUrls).size).toBe(3)

    // Attempt 4 is blocked after exhausting MAX_AUTO_ATTEMPTS
    rememberBusinessUpdateAttempt()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(maybeAutoUpdateHiddenDocument()).toBe(false)

    // Once the updated build loads with a ~3 suffix, rememberBusinessUpdateAttempt scrubs the query param cleanly
    const encodedSatisfied = encodeURIComponent(`${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}~3`)
    window.location.href = startHref.replace("#msg-4", `&__alook_schema_update=${encodedSatisfied}#msg-4`)
    h.seedAttempt(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID, { attempts: 3 })
    rememberBusinessUpdateAttempt()
    expect(h.getAttempt()).toBeUndefined()
    expect(h.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/channels/s1/c1?tab=files#msg-4")
    removeProbe()

    // 2. Schema-bump retries across stale Attempt 1 -> Attempt 2 (+30s) -> Attempt 3 (+120s) with #hash
    resetBusinessSchemaLifecycleForTests()
    const hSchema = setupHarness({
      href: startHref,
      schemaVersion: BUSINESS_SCHEMA_VERSION + 1,
      buildId: "build-schema-retry",
    })
    const schemaUrls = hSchema.trackNavigations()
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(schemaUrls).toHaveLength(1)
    hSchema.pagehide()

    const runSchemaStaleRetry = async (delayMs: number, expectedCount: number) => {
      resetBusinessSchemaLifecycleForTests()
      rememberBusinessUpdateAttempt()
      await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
      expect(businessSchemaLifecycle.get().phase).toBe("failed")
      expect(schemaUrls).toHaveLength(expectedCount - 1)
      await vi.advanceTimersByTimeAsync(delayMs)
      expect(schemaUrls).toHaveLength(expectedCount)
      hSchema.pagehide()
    }
    await runSchemaStaleRetry(30_000, 2)
    expect(schemaUrls[1]).not.toBe(schemaUrls[0])
    await runSchemaStaleRetry(120_000, 3)
    expect(new Set(schemaUrls).size).toBe(3)
  })

  it("reloads on schema bump via reloadForLatestDocument even when ATTEMPT_KEY is exhausted or phase is failed", async () => {
    const marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "build-global-error")
    const startHref = `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}#section`
    const h = setupHarness({
      href: startHref,
      schemaVersion: BUSINESS_SCHEMA_VERSION + 1,
      buildId: "build-global-error",
    })
    const expectManualReloadNavigates = async () => {
      expect(await reloadForLatestDocument()).toBe(true)
      await flushTick()
      expect(h.replace).toHaveBeenCalledTimes(1)
      expect(h.replace.mock.calls[0]![0]).not.toBe(startHref)
      h.pagehide()
    }

    // Case A: phase === "current" with exhausted ATTEMPT_KEY (e.g. cold global-error.tsx mount)
    h.seedAttempt(BUSINESS_SCHEMA_VERSION + 1, "build-global-error", { attempts: 3 })
    await expectManualReloadNavigates()

    // Case B: phase === "failed" after prior schema update failure
    h.replace.mockClear()
    resetBusinessSchemaLifecycleForTests()
    h.seedAttempt(BUSINESS_SCHEMA_VERSION + 1, "build-global-error", { attempts: 3 })
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.replace).not.toHaveBeenCalled()
    await expectManualReloadNavigates()

    // Case C: Double-clicking reloadForLatestDocument() during a pending schema-bump coalesces cleanly
    h.clearPhase({ unregister: true })
    resetBusinessSchemaLifecycleForTests()
    const held = addHeldOwner()
    const click1 = reloadForLatestDocument()
    await flushTick()
    const click2 = reloadForLatestDocument()
    expect(click2).toBe(click1)
    expect(held.retire).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    held.release()
    expect(await Promise.all([click1, click2])).toEqual([true, true])
    expect(h.replace).toHaveBeenCalledTimes(1)
    expect(JSON.parse(h.getAttempt()!)).toMatchObject({ marker, attempts: 2 })
    h.pagehide()
  })

  it("aborts a hanging pre-online discoverDocumentUpdate fetch when discoverDocumentUpdate({ force: true }) arrives on online", async () => {
    const h = setupHarness({ buildId: "build-online-fresh" })
    let firstSignal: AbortSignal | undefined
    const firstFetch = deferred<Response>()
    let fetchCount = 0
    h.fetchMock.mockImplementation((_input: string, init?: RequestInit) => {
      fetchCount += 1
      if (fetchCount === 1) {
        firstSignal = init?.signal ?? undefined
        return firstFetch.promise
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
    firstFetch.resolve(jsonVersionResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID))
    await hanging
    expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-online-fresh")
  })

  it("avoids duplicate /version.json fetch when discoverDocumentUpdate escalates a schema bump and uses fast 1.5s SW unregister on Attempt 1", async () => {
    const h = setupHarness({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-single-probe" })
    await discoverAndFlush({ force: true })
    expect(h.fetchMock).toHaveBeenCalledTimes(1)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    expect(h.replace).toHaveBeenCalledOnce()
    h.pagehide()

    // Hung SW unregister on Attempt 1 of applyLiveUpdate proceeds after fast 1.5s bound (without waiting 4s)
    resetBusinessSchemaLifecycleForTests()
    h.clearPhase({ unregister: true })
    h.unregister.mockImplementationOnce(() => new Promise<boolean>(() => {}))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(1_400)
    expect(h.unregister).toHaveBeenCalledTimes(1)
    expect(h.replace).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(h.replace).toHaveBeenCalledOnce()
    h.pagehide()
  })

  it("preserves live owners on BFCache persisted pagehide for both maybeAutoUpdateHiddenDocument and reloadForLatestDocument", async () => {
    const h = setupHarness({ buildId: "build-bfcache-safe" })
    const { retire: retired } = addOwner()
    addCleanProbe()
    const expectBfcachePreserved = () => {
      expect(h.replace).toHaveBeenCalledOnce()
      h.pagehide(true)
      expect(retired).not.toHaveBeenCalled()
      expect(h.getAttempt()).toBeUndefined()
    }

    await triggerHiddenAutoUpdate(h, "build-bfcache-safe")
    expectBfcachePreserved()

    h.replace.mockClear()
    h.setVisibility("visible")
    expect(await reloadForLatestDocument()).toBe(true)
    expectBfcachePreserved()
  })

  it("enforces cross-build 5/10m budget_exhausted without looping, keeps healthy same-schema pages interactive, and strips both update URL params on arrival", async () => {
    const marker = `${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`
    const h = setupHarness({
      href: `https://alook.test/c/me?tab=bots&__alook_schema_update=${marker}&__alook_update_budget=2#sec-1`,
      buildId: "build-osc-next",
    })
    expect(rememberBusinessUpdateAttempt()).toBe(true)
    expect(h.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me?tab=bots#sec-1")

    addCleanProbe()
    h.seedAttempt(BUSINESS_SCHEMA_VERSION, "build-osc-prev", {
      attempts: 1,
      ageMs: 60_000,
      totalAttempts: 5,
      windowAgeMs: 120_000,
    })
    h.setVisibility("hidden")
    noteAvailableDocumentBuild("build-osc-next")
    expect(maybeAutoUpdateHiddenDocument()).toBe(false)
    expect(h.replace).not.toHaveBeenCalled()
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", budgetExhausted: true })

    // Schema bump with exhausted cross-build budget transitions cleanly to failed; manual retry resets budget
    h.setVisibility("visible")
    h.setBuild("build-schema-exhausted", BUSINESS_SCHEMA_VERSION + 1)
    await requestSchemaAndFlush(BUSINESS_SCHEMA_VERSION + 1)
    expectFailedWithoutReplace(h, { budgetExhausted: true })

    await retryAndFlush()
    expect(h.replace).toHaveBeenCalledOnce()
    h.pagehide()
  })

  it("enters unified Updating… surface during foreground chunk-recovery navigation and restores current phase on bfcache or stall", async () => {
    const h = setupHarness({ buildId: "build-fg-unified" })
    addCleanProbe()

    await discoverAndFlush({ reloadIfClean: true, force: true })
    expect(h.replace).toHaveBeenCalledOnce()
    expect(businessSchemaLifecycle.get()).toMatchObject({
      phase: "updating",
      ready: true,
      availableBuildId: "build-fg-unified",
    })

    // bfcache persisted pagehide restores phase cleanly
    h.pagehide(true)
    expect(businessSchemaLifecycle.get().phase).toBe("current")

    // Navigation stall also restores phase cleanly
    h.replace.mockClear()
    await discoverAndFlush({ reloadIfClean: true, force: true })
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("current")
  })

  it("validates timing handoff against WEB_BUILD_ID, attempt, and freshness on arrival, drops stale attribution without blocking recovery, and clears stale timing on abandoned navigation", async () => {
    const breadcrumbSpy = vi.spyOn(clientErrorCollector, "recordClientErrorBreadcrumb")
    const now = Date.now()
    const encodedMarker = encodeURIComponent(`${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}~2`)
    const satisfiedHref = `https://alook.test/c/me?__alook_schema_update=${encodedMarker}`
    const baseHandoff = {
      startedAt: now - 900,
      navAt: now - 200,
      trigger: "auto_resume",
      layer: "runtime_orchestrator" as const,
      toBuild: WEB_BUILD_ID,
      attempt: 2,
    }

    // 1. Valid matching toBuild + attempt + fresh handoff consumes cleanly and records sw:reload_ok breadcrumb
    const hValid = setupHarness({ href: satisfiedHref })
    writeUpdateTimingHandoff({ ...baseHandoff, readyAt: now - 500, fromBuild: "build-prev" })
    expect(rememberBusinessUpdateAttempt()).toBe(true)
    expect(breadcrumbSpy).toHaveBeenCalledWith("sw:reload_ok:runtime_orchestrator:auto_resume")
    expect(hValid.storage.has(TIMING_KEY)).toBe(false)
    expect(hValid.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me")

    // 2. Mismatched toBuild, mismatched attempt, or expired handoff drops attribution ONLY
    const staleHandoffs = [
      { ...baseHandoff, toBuild: "different-build" },
      { ...baseHandoff, attempt: 1 },
      { ...baseHandoff, startedAt: now - 300_000, navAt: now - 180_000 },
    ]
    for (const staleHandoff of staleHandoffs) {
      breadcrumbSpy.mockClear()
      resetBusinessSchemaLifecycleForTests()
      const hStale = setupHarness({ href: satisfiedHref })
      hStale.seedAttempt(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID, { attempts: 2, ageMs: 500 })
      writeUpdateTimingHandoff(staleHandoff)
      expect(rememberBusinessUpdateAttempt()).toBe(true)
      expect(breadcrumbSpy).not.toHaveBeenCalledWith(expect.stringContaining("sw:reload_ok:"))
      expect(hStale.storage.has(TIMING_KEY)).toBe(false)
      expect(hStale.storage.has(ATTEMPT_KEY)).toBe(false)
      expect(hStale.replaceState).toHaveBeenCalledWith({ keep: 1 }, "", "/c/me")
    }

    // 3. Abandoned navigation (replace throws or navigation stall watchdog fires) clears stale timing handoff
    resetBusinessSchemaLifecycleForTests()
    const hThrow = setupHarness({ buildId: "build-next-throw" })
    addCleanProbe()
    hThrow.replace.mockImplementationOnce(() => { throw new Error("replace blocked") })
    await discoverAndFlush({ reloadIfClean: true, force: true })
    expect(hThrow.storage.has(TIMING_KEY)).toBe(false)

    // Navigation stall clears stale timing handoff
    hThrow.replace.mockImplementationOnce(() => undefined)
    await discoverAndFlush({ reloadIfClean: true, force: true })
    expect(hThrow.storage.has(TIMING_KEY)).toBe(true)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(hThrow.storage.has(TIMING_KEY)).toBe(false)
  })

  it("drops stale upgrade.recovery dynamic analytics imports across reset", async () => {
    const h1 = setupHarness({ initialVersion: "503" })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    // Reset immediately before any queued dynamic import microtask flushes into analytics-foundation.
    resetBusinessSchemaLifecycleForTests()
    const h2 = setupHarness({ initialVersion: "503" })
    await Promise.resolve()
    await Promise.resolve()
    h2.setVisibility("hidden")
    h2.dispatchWindow("pagehide")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h1.fetchMock.mock.calls.some(([url]) => String(url).includes("/api/analytics/events"))).toBe(false)
    expect(h2.fetchMock.mock.calls.some(([url]) => String(url).includes("/api/analytics/events"))).toBe(false)
  })

  it("preserves real production upgrade.recovery telemetry across concurrent discoverDocumentUpdate()", async () => {
    const { flushAnalyticsEvents, resetAnalyticsFoundationForTests } = await import("@/lib/analytics-foundation")
    resetAnalyticsFoundationForTests()
    const encodedMarker = encodeURIComponent(`${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}~1`)
    const h = setupHarness({ href: `https://alook.test/c/me?__alook_schema_update=${encodedMarker}` })
    expect(rememberBusinessUpdateAttempt()).toBe(true)
    // Concurrent discoverDocumentUpdate() increments discoverGeneration — MUST NOT drop upgrade.recovery.
    await discoverDocumentUpdate({ force: true })
    await Promise.resolve()
    await Promise.resolve()
    flushAnalyticsEvents()
    const analyticsCalls = h.fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/analytics/events"))
    expect(analyticsCalls.length).toBeGreaterThanOrEqual(1)
    const body = JSON.parse(String((analyticsCalls[0]?.[1] as { body?: string })?.body ?? "{}")) as {
      events?: Array<{ name?: string; target?: string; outcome?: string }>
    }
    expect(body.events).toContainEqual(expect.objectContaining({
      name: "upgrade.recovery",
      target: "reload",
      outcome: "ok",
    }))
    resetAnalyticsFoundationForTests()
  })
})
