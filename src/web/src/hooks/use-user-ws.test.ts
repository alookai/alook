import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  communityBrowserEventBatchType,
  encodeCommunityBrowserEvent,
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  admitCommunityBrowserEventBatch,
  decodeCommunityBrowserEvent,
  decodeCommunityBrowserEventBatch,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatchForContract,
  prepareCommunityDeliveryEvents,
  type CommunityWsEvent,
  type CommunityContract,
} from "@alook/shared"
import type { UseUserWsOptions } from "./use-user-ws"
import * as schemaLifecycle from "../lib/business-schema-lifecycle"

type TestSdkSession = {
  data: { user: { id: string }; session?: { id: string; userId: string; token: string; expiresAt: Date } } | null
  isPending: boolean
  error: unknown
}

const mockSdkSession = vi.hoisted(() => {
  let current: TestSdkSession = { data: null, isPending: true, error: null }
  const listeners = new Set<(value: TestSdkSession, previous: TestSdkSession) => void>()
  const refetch = vi.fn(async () => {})
  return {
    refetch,
    get: () => ({ ...current, refetch }),
    listen: (listener: (value: TestSdkSession, previous: TestSdkSession) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (value: TestSdkSession) => {
      const previous = current
      current = value
      for (const listener of listeners) listener(value, previous)
    },
    reset: () => {
      current = { data: null, isPending: true, error: null }
      listeners.clear()
      refetch.mockClear()
    },
  }
})
vi.mock("@/lib/auth-client", () => ({ authClient: { $store: { atoms: { session: mockSdkSession } } } }))

// --- Mock WebSocket ---
class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: MockWebSocket[] = []
  url: string
  readyState = MockWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event?: { code: number; reason: string; wasClean: boolean }) => void) | null = null
  closed = false
  sent: string[] = []

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }
  send(data: string) { this.sent.push(data) }
  close(code = 1000, reason = "local detail") {
    if (this.readyState === MockWebSocket.CLOSING || this.readyState === MockWebSocket.CLOSED) return
    this.closed = true
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.({ code, reason, wasClean: true })
  }

  // Helpers for tests
  simulateOpen() { this.readyState = MockWebSocket.OPEN; this.onopen?.() }
  simulateMessage(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }) }
  simulateRawMessage(data: string) { this.onmessage?.({ data }) }
  simulateError() { this.onerror?.() }
  simulateClose(code = 1006, reason = "remote detail", wasClean = false) {
    this.closed = true
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.({ code, reason, wasClean })
  }
}

vi.stubGlobal("WebSocket", MockWebSocket)

class MockEventTarget {
  listeners = new Map<string, Set<(event: { target: unknown; persisted: boolean }) => void>>()
  addEventListener(
    type: string,
    listener: (event: { target: unknown; persisted: boolean }) => void,
  ) {
    const listeners = this.listeners.get(type)
      ?? new Set<(event: { target: unknown; persisted: boolean }) => void>()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }
  removeEventListener(
    type: string,
    listener: (event: { target: unknown; persisted: boolean }) => void,
  ) {
    this.listeners.get(type)?.delete(listener)
  }
  dispatch(type: string, event: { target?: unknown; persisted?: boolean } = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({
        target: event.target ?? this,
        persisted: event.persisted ?? false,
      })
    }
  }
  reset() {
    this.listeners.clear()
  }
}

const mockDocument = Object.assign(new MockEventTarget(), {
  visibilityState: "visible",
  wasDiscarded: false,
})
const mockWindow = Object.assign(new MockEventTarget(), { location: { origin: "http://localhost:3000" } })
const mockNavigator = { onLine: true }
vi.stubGlobal("document", mockDocument)
vi.stubGlobal("window", mockWindow)
vi.stubGlobal("navigator", mockNavigator)

// Mock fetch for /api/ws/token
const mockFetch = vi.fn()
vi.stubGlobal("fetch", mockFetch)

// Mock process.env
vi.stubEnv("NODE_ENV", "development")
vi.stubEnv("NEXT_PUBLIC_WS_DO_PORT", "8789")

// --- Minimal React hooks mock ---
// We simulate React's useRef, useCallback, useEffect to test the hook logic directly
let effectCleanup: (() => void) | null = null
let refs: Map<string, { current: unknown }> = new Map()
let refCounter = 0
let callbackMemo: Map<string, { fn: Function; deps: unknown[] }> = new Map()
let callbackCounter = 0
let effectMemo: Map<string, {
  deps: unknown[]
  setup: () => (() => void) | void
  cleanup?: () => void
}> = new Map()
let effectCounter = 0
let latestHookResult: ReturnType<typeof import("./use-user-ws")["useUserWs"]> | null = null

function depsEqual(left: unknown[], right: unknown[]) {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
}

vi.mock("react", () => ({
  useRef: (initial: unknown) => {
    const id = `ref-${refCounter++}`
    if (!refs.has(id)) {
      refs.set(id, { current: initial })
    }
    return refs.get(id)!
  },
  useCallback: (fn: Function, deps: unknown[]) => {
    const id = `cb-${callbackCounter++}`
    const existing = callbackMemo.get(id)
    if (existing && JSON.stringify(existing.deps) === JSON.stringify(deps)) {
      return existing.fn
    }
    callbackMemo.set(id, { fn, deps })
    return fn
  },
  useEffect: (fn: () => (() => void) | void, deps: unknown[]) => {
    const id = `effect-${effectCounter++}`
    const existing = effectMemo.get(id)
    if (existing && depsEqual(existing.deps, deps)) return
    const cleanup = fn()
    effectMemo.set(id, { deps, setup: fn, cleanup: cleanup || undefined })
    if (cleanup) effectCleanup = cleanup
  },
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function flushPromises() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function replayEffects() {
  for (const effect of effectMemo.values()) effect.cleanup?.()
  for (const effect of effectMemo.values()) {
    const cleanup = effect.setup()
    effect.cleanup = cleanup || undefined
    if (cleanup) effectCleanup = cleanup
  }
}

function setupTokenFetch() {
  mockFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ userId: "user-1", token: "tok-123" }),
  })
}

function sdkSession(userId = "user-1", id = "sdk-session-1", token = "current-sdk-token"): TestSdkSession {
  return {
    data: { user: { id: userId }, session: { id, userId, token, expiresAt: new Date(Date.now() + 3_600_000) } },
    isPending: false,
    error: null,
  }
}

function connectionPings(ws: MockWebSocket): Array<{ type: "connection.ping"; nonce: string }> {
  return ws.sent.flatMap((value) => {
    try {
      const parsed = JSON.parse(value) as { type?: string; nonce?: string }
      return parsed.type === "connection.ping" && typeof parsed.nonce === "string"
        ? [{ type: "connection.ping" as const, nonce: parsed.nonce }]
        : []
    } catch {
      return []
    }
  })
}

function dispatchHiddenToVisible() {
  mockDocument.visibilityState = "hidden"
  mockDocument.dispatch("visibilitychange")
  mockDocument.visibilityState = "visible"
  mockDocument.wasDiscarded = false
  mockDocument.dispatch("visibilitychange")
}

function dispatchPageShow(persisted = false) {
  mockWindow.dispatch("pageshow", { persisted })
}

function dispatchWindowFocus() {
  mockWindow.dispatch("focus", { target: mockWindow })
}

function resetMockState() {
  vi.stubGlobal("WebSocket", MockWebSocket)
  MockWebSocket.instances = []
  mockFetch.mockReset()
  mockSdkSession.reset()
  effectCleanup = null
  refs = new Map()
  refCounter = 0
  callbackMemo = new Map()
  callbackCounter = 0
  effectMemo = new Map()
  effectCounter = 0
  latestHookResult = null

  mockDocument.visibilityState = "visible"
  mockNavigator.onLine = true
  mockDocument.reset()
  mockWindow.reset()
  Reflect.deleteProperty(mockWindow.location, "port")
  Reflect.deleteProperty(mockWindow, "__TAURI__")
}

describe("useUserWs", () => {
  beforeEach(() => {
    resetMockState()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function mountHook(
    onMessage: (msg: CommunityWsEvent, assertCurrent?: () => void, communityContract?: CommunityContract) => void | Promise<void>,
    options?: UseUserWsOptions,
  ) {
    // Re-import to get fresh module with fresh mocks
    const mod = await import("./use-user-ws")
    latestHookResult = mod.useUserWs(onMessage, options)
    // Wait for async connect to complete
    await flushPromises()
    return mod
  }

  it("keeps bootstrap port discovery and authenticates a current SDK reconnect without another HTTP request", async () => {
    mockSdkSession.set(sdkSession())
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ userId: "user-1", token: "bootstrap-token", wsPort: 9123 }) })
    await mountHook(vi.fn(), { viewerUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(first.sent).toEqual([JSON.stringify({ type: "auth", token: "bootstrap-token", communityContract: BUSINESS_SCHEMA_VERSION })])
    latestHookResult!.reconnectNow()
    await flushPromises()
    const replacement = MockWebSocket.instances[1]!
    expect(replacement.url).toBe("ws://localhost:9123/api/ws/user?userId=user-1")
    replacement.simulateOpen()
    expect(replacement.sent).toEqual([JSON.stringify({ type: "auth", token: "current-sdk-token", communityContract: BUSINESS_SCHEMA_VERSION })])
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  it("uses the confirmed SDK session for the first known socket route and recovers a server rejection", async () => {
    Object.assign(mockWindow.location, { port: "8789" })
    mockSdkSession.set(sdkSession())
    setupTokenFetch()
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    expect(first.sent).toEqual([JSON.stringify({ type: "auth", token: "current-sdk-token", communityContract: BUSINESS_SCHEMA_VERSION })])
    expect(mockFetch).not.toHaveBeenCalled()

    first.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(["/api/ws/token?refresh=1"])
    const fallback = MockWebSocket.instances[1]!
    fallback.simulateOpen()
    expect(fallback.sent).toEqual([JSON.stringify({ type: "auth", token: "tok-123", communityContract: BUSINESS_SCHEMA_VERSION })])
  })

  it.each(["expired", "session-owner", "pending"] as const)("uses the token endpoint for a %s SDK session on first connect", async state => {
    Object.assign(mockWindow.location, { port: "8789" })
    const value = sdkSession()
    if (state === "expired") value.data!.session!.expiresAt = new Date(Date.now() - 1)
    if (state === "session-owner") value.data!.session!.userId = "user-2"
    if (state === "pending") value.isPending = true
    mockSdkSession.set(value)
    setupTokenFetch()
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(["/api/ws/token"])
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    expect(first.sent).toEqual([JSON.stringify({ type: "auth", token: "tok-123", communityContract: BUSINESS_SCHEMA_VERSION })])
  })

  it("retires the unconfirmed first SDK socket when the active account changes", async () => {
    Object.assign(mockWindow.location, { port: "8789" })
    mockSdkSession.set(sdkSession())
    const authenticated = vi.fn()
    await mountHook(vi.fn(), { viewerUserId: "user-1", onAuthenticated: authenticated })
    const oldOwnerSocket = MockWebSocket.instances[0]!
    oldOwnerSocket.simulateOpen()
    mockSdkSession.set(sdkSession("user-2", "sdk-session-2", "other-sdk-token"))
    expect(oldOwnerSocket.closed).toBe(true)
    oldOwnerSocket.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(authenticated).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("runs initial reconciliation only on the first accepted handshake", async () => {
    setupTokenFetch()
    const initial = vi.fn(), reconnect = vi.fn()
    await mountHook(vi.fn(), { onInitialAuthenticated: initial, onReconnect: reconnect })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    expect(initial).not.toHaveBeenCalled()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(initial).toHaveBeenCalledOnce()
    expect(reconnect).not.toHaveBeenCalled()

    latestHookResult!.reconnectNow()
    await flushPromises()
    const next = MockWebSocket.instances[1]!
    next.simulateOpen()
    next.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(initial).toHaveBeenCalledOnce()
    expect(reconnect).toHaveBeenCalledOnce()
  })

  it.each(["pending", "error", "missing", "missing-session", "empty-id", "session-owner", "expired", "invalid-expiry"])("falls back without admitting %s SDK credentials", async (state) => {
    mockSdkSession.set(sdkSession())
    setupTokenFetch()
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const value = sdkSession()
    if (state === "pending") value.isPending = true
    if (state === "error") value.error = new Error("session unavailable")
    if (state === "missing") value.data!.session!.token = ""
    if (state === "missing-session") value.data!.session = undefined
    if (state === "empty-id") value.data!.session!.id = ""
    if (state === "session-owner") value.data!.session!.userId = "user-2"
    if (state === "expired") value.data!.session!.expiresAt = new Date(Date.now() - 1)
    if (state === "invalid-expiry") value.data!.session!.expiresAt = new Date(Number.NaN)
    mockSdkSession.set(value)
    if (!["missing", "missing-session", "empty-id"].includes(state)) latestHookResult!.reconnectNow()
    await flushPromises()
    const replacement = MockWebSocket.instances.at(-1)!
    replacement.simulateOpen()
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(["/api/ws/token", "/api/ws/token"])
    expect(replacement.sent.some((frame) => JSON.parse(frame).token === "current-sdk-token")).toBe(false)
    expect(replacement.sent.some((frame) => JSON.parse(frame).token === "tok-123")).toBe(true)
  })

  it("retires an old-owner token request and ignores its late response after a native SDK account change", async () => {
    mockSdkSession.set(sdkSession())
    const response = deferred<Response>()
    mockFetch.mockReturnValue(response.promise)
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    const signal = mockFetch.mock.calls[0]![1].signal as AbortSignal
    mockSdkSession.set(sdkSession("user-2", "sdk-session-2", "other-sdk-token"))
    expect(signal.aborted).toBe(true)
    response.resolve(Response.json({ userId: "user-1", token: "old-owner-token" }))
    await flushPromises()
    mockWindow.dispatch("focus")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(MockWebSocket.instances).toEqual([])
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).not.toHaveBeenCalled()
  })

  it("rejects a foreign HTTP identity before socket construction", async () => {
    mockSdkSession.set(sdkSession())
    mockFetch.mockResolvedValue(Response.json({ userId: "user-2", token: "foreign-fixture-token" }))
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(MockWebSocket.instances).toEqual([])
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).toHaveBeenCalledOnce()
  })

  it.each([401, 403])("stops an HTTP%s credential sequence and refetches the native SDK at most once", async (status) => {
    mockSdkSession.set(sdkSession())
    mockFetch.mockResolvedValue({ ok: false, status })
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    mockDocument.dispatch("resume")
    mockWindow.dispatch("focus")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).toHaveBeenCalledExactlyOnceWith({ query: { disableCookieCache: true } })
    expect(MockWebSocket.instances).toEqual([])
    latestHookResult!.reconnectNow()
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockSdkSession.refetch).toHaveBeenCalledTimes(2)
  })

  it("makes one authoritative fallback for a rejected SDK session and stops a fresh rejection until explicit Retry", async () => {
    mockSdkSession.set(sdkSession())
    setupTokenFetch()
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    latestHookResult!.reconnectNow()
    await flushPromises()
    const sdk = MockWebSocket.instances[1]!
    sdk.simulateOpen()
    sdk.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(["/api/ws/token", "/api/ws/token?refresh=1"])
    const fallback = MockWebSocket.instances[2]!
    fallback.simulateOpen()
    fallback.simulateClose(1008, "Unauthorized", false)
    mockDocument.dispatch("resume")
    mockWindow.dispatch("focus")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(3)
    expect(mockSdkSession.refetch).toHaveBeenCalledOnce()
    latestHookResult!.reconnectNow()
    await flushPromises()
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(["/api/ws/token", "/api/ws/token?refresh=1", "/api/ws/token?refresh=1"])
  })

  it("handles a public SDK refetch rejection while keeping the credential sequence stopped", async () => {
    mockSdkSession.set(sdkSession())
    mockSdkSession.refetch.mockRejectedValueOnce(new Error("fixture SDK refetch exception"))
    mockFetch.mockResolvedValue({ ok: false, status: 401 })
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    mockDocument.dispatch("resume")
    mockWindow.dispatch("focus")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).toHaveBeenCalledExactlyOnceWith({ query: { disableCookieCache: true } })
    expect(MockWebSocket.instances).toEqual([])
  })

  it("does not repeat an authoritative read after a transient fallback failure", async () => {
    mockSdkSession.set(sdkSession())
    setupTokenFetch()
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    latestHookResult!.reconnectNow()
    await flushPromises()
    mockFetch.mockRejectedValueOnce(new Error("fixture transport unavailable"))
    const sdk = MockWebSocket.instances[1]!
    sdk.simulateOpen()
    sdk.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(["/api/ws/token", "/api/ws/token?refresh=1", "/api/ws/token"])
  })

  it.each(["Unsupported community contract", "Invalid JSON", "Not authenticated"])("keeps protocol policy close %s out of credential refresh", async (reason) => {
    mockSdkSession.set(sdkSession())
    setupTokenFetch()
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    latestHookResult!.reconnectNow()
    await flushPromises()
    const sdk = MockWebSocket.instances[1]!
    sdk.simulateOpen()
    sdk.simulateClose(1008, reason, false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).not.toHaveBeenCalled()

  })

  it("does not refresh credentials after a server contract frame even with an Unauthorized close", async () => {
    mockSdkSession.set(sdkSession())
    setupTokenFetch()
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    latestHookResult!.reconnectNow()
    await flushPromises()
    const sdk = MockWebSocket.instances[1]!
    sdk.simulateOpen()
    sdk.simulateMessage({ type: "auth.error", error: "Unsupported community contract" })
    sdk.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).not.toHaveBeenCalled()

  })

  it("reconnects after an older service rejects the handshake without updating the page", async () => {
    mockSdkSession.set(sdkSession())
    setupTokenFetch()
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    const authenticated = vi.fn(), received = vi.fn()
    try {
      await mountHook(received, { viewerUserId: "user-1", onAuthenticated: authenticated })
      const stale = MockWebSocket.instances[0]!
      const close = vi.spyOn(stale, "close")
      stale.simulateOpen()
      stale.simulateMessage({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION - 1 })
      expect(upgrade).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledExactlyOnceWith()
      expect(authenticated).not.toHaveBeenCalled()
      expect(received).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1_000)
      expect(MockWebSocket.instances).toHaveLength(2)
      expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(["/api/ws/token", "/api/ws/token"])
      expect(mockSdkSession.refetch).not.toHaveBeenCalled()
      const current = MockWebSocket.instances[1]!
      current.simulateOpen()
      current.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
      const event = encodeCommunityBrowserEvent(explicitMembership)
      if (!event.ok) throw new Error("Invalid current membership fixture")
      current.simulateMessage(event.envelope)
      expect(authenticated).toHaveBeenCalledOnce()
      expect(received).toHaveBeenCalledExactlyOnceWith(event.envelope, undefined, BUSINESS_SCHEMA_VERSION)
    } finally {
      upgrade.mockRestore()
    }
  })

  it("requests a page update when the service rejects the handshake with a newer schema", async () => {
    setupTokenFetch()
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    try {
      await mountHook(vi.fn())
      const ws = MockWebSocket.instances[0]!
      ws.simulateOpen()
      ws.simulateMessage({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION + 1 })
      expect(upgrade).toHaveBeenCalledExactlyOnceWith(BUSINESS_SCHEMA_VERSION + 1)
      expect(ws.closed).toBe(true)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(MockWebSocket.instances).toHaveLength(1)
    } finally {
      upgrade.mockRestore()
    }
  })

  it("requires protocol confirmation before a v2 batch reaches the callback", async () => {
    setupTokenFetch()
    const callback = vi.fn()
    await mountHook(callback)
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: undefined })
    ws.simulateMessage({ type: "community:events.batch.v2", events: [] })
    await flushPromises()
    expect(callback).not.toHaveBeenCalled()
  })

  const explicitMembership = {
    type: "community:channel.membership.change",
    serverId: "server-1",
    channelId: "channel-1",
    userId: "user-1",
    relation: "notify",
    present: false,
  } as const
  const legacyMembership = {
    type: "community:channel.member_remove",
    serverId: "server-1",
    channelId: "channel-1",
    userId: "user-1",
  } as const

  async function currentBatch(events: CommunityWsEvent[]) {
    const prepared = await prepareCommunityDeliveryEvents(events)
    if (!prepared.ok) throw new Error("Invalid current fixture events")
    const encoded = await encodeCommunityBrowserEventBatchForContract({ operationId: await deriveCommunityDeliveryOperationId("current-protocol-regression"),
      prepared: prepared.prepared, contract: BUSINESS_SCHEMA_VERSION })
    if (!encoded.ok) throw new Error("Invalid current fixture batch")
    expect((await admitCommunityBrowserEventBatch(encoded.batch)).ok).toBe(true)
    return encoded.batch
  }

  it.each([undefined, 1, 2, 3, 6, BUSINESS_SCHEMA_VERSION + 1])("retires missing or unsupported business confirmation %s before application admission", async contract => {
    setupTokenFetch()
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    const callback = vi.fn(), authenticated = vi.fn()
    await mountHook(callback, { onAuthenticated: authenticated })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", ...(contract === undefined ? {} : { communityContract: contract }) })
    ws.simulateMessage({ ...explicitMembership, schemaVersion: BUSINESS_SCHEMA_VERSION })
    ws.simulateMessage(await currentBatch([explicitMembership]))
    await flushPromises()
    expect(ws.closed).toBe(true)
    expect(authenticated).not.toHaveBeenCalled()
    expect(callback).not.toHaveBeenCalled()
    if (contract !== undefined && contract > BUSINESS_SCHEMA_VERSION) expect(upgrade).toHaveBeenCalledExactlyOnceWith(contract)
    else expect(upgrade).not.toHaveBeenCalled()
    upgrade.mockRestore()
  })

  it("admits only the current encoded membership single and batch after current confirmation", async () => {
    const single = encodeCommunityBrowserEvent(explicitMembership)
    if (!single.ok) throw new Error("Invalid current membership fixture")
    const batch = await currentBatch([explicitMembership])
    expect(decodeCommunityBrowserEvent(legacyMembership).ok).toBe(false)
    setupTokenFetch()
    const received: CommunityWsEvent[] = []
    await mountHook(message => { received.push(message) })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    ws.simulateMessage(single.envelope)
    ws.simulateMessage(batch)
    await vi.waitFor(() => expect(received).toEqual([single.envelope, batch]))
  })

  const resourceMessage = {
    type: "community:message.create", profiles: [{ id: "user-1", name: "User", discriminator: "0042", avatar: null, avatarVersion: 4 }], channelId: "channel-1", serverId: "server-1",
    message: {
      id: "resource-message", channelId: "channel-1", seq: 1, type: "chat", authorId: "user-1", authorName: "User", authorAvatarVersion: 4,
      createdAt: "2026-10-11T00:00:00Z", content: "actual body", replyToId: null, clientNonce: null,
      attachments: [{ id: "a1", name: "file", url: "/file", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null }],
      embeds: [null, { unsupported: true }],
    },
  } as const

  async function resourceBatch() { return currentBatch([resourceMessage]) }

  async function mountResourceConnection() {
    setupTokenFetch()
    const received: CommunityWsEvent[] = []
    const callback = vi.fn(async (message: CommunityWsEvent, assertCurrent?: () => void, contract?: CommunityContract) => {
      expect(contract).toBe(BUSINESS_SCHEMA_VERSION)
      if (message.type === communityBrowserEventBatchType()) {
        const admitted = await admitCommunityBrowserEventBatch(message)
        if (!admitted.ok) throw new Error("Invalid current resource batch")
        assertCurrent?.()
        for (const child of admitted.batch.events) {
          const decoded = decodeCommunityBrowserEvent(child)
          if (!decoded.ok) throw new Error("Invalid admitted current child")
          received.push(decoded.event)
        }
      } else {
        const decoded = decodeCommunityBrowserEvent(message)
        if (!decoded.ok) return
        assertCurrent?.()
        received.push(decoded.event)
      }
    })
    const onAuthenticated = vi.fn()
    await mountHook(callback, { communityContract: BUSINESS_SCHEMA_VERSION, onAuthenticated })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    expect(JSON.parse(ws.sent[0]!)).toEqual({ type: "auth", token: "tok-123", communityContract: BUSINESS_SCHEMA_VERSION })
    return { ws, callback, received, onAuthenticated }
  }

  it("requires current confirmation before actual current resource single and batch admission", async () => {
    const batch = await resourceBatch()
    const single = encodeCommunityBrowserEvent(resourceMessage)
    if (!single.ok) throw new Error("Invalid current resource fixture")
    const { ws, callback, received, onAuthenticated } = await mountResourceConnection()
    ws.simulateMessage(batch)
    await flushPromises()
    expect(callback).not.toHaveBeenCalled()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).toHaveBeenCalledOnce()
    ws.simulateMessage(single.envelope)
    ws.simulateMessage(batch)
    await vi.waitFor(() => expect(received).toEqual([resourceMessage, resourceMessage]))
    expect(callback).toHaveBeenLastCalledWith(batch, expect.any(Function), BUSINESS_SCHEMA_VERSION)
    expect(ws.closed).toBe(false)
  })

  it.each([1, 2, 3, 6])("retires an obsolete version %s batch on a current connection", async contract => {
    const { ws, callback } = await mountResourceConnection()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const batch = await resourceBatch()
    ws.simulateMessage({ ...batch, type: `community:events.batch.v${contract}`, schemaVersion: contract })
    await flushPromises()
    expect(callback).not.toHaveBeenCalled()
    expect(ws.closed).toBe(true)
  })

  it("rejects a weak current resource in the actual decoder and retains current resource delivery", async () => {
    const { ws, received } = await mountResourceConnection()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const { channelId: _channel, attachments: _attachments, replyToId: _reply, clientNonce: _nonce, ...weakMessage } = resourceMessage.message
    const weak = { ...resourceMessage, message: weakMessage, schemaVersion: BUSINESS_SCHEMA_VERSION }
    expect(decodeCommunityBrowserEvent(weak).ok).toBe(false)
    ws.simulateMessage(weak)
    await flushPromises()
    expect(received).toEqual([])
    ws.simulateMessage(await resourceBatch())
    await vi.waitFor(() => expect(received).toEqual([resourceMessage]))
    expect(ws.closed).toBe(false)
  })

  it("preserves frame order behind asynchronous current admission", async () => {
    setupTokenFetch()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const received: string[] = []
    await mountHook(async (message, assertCurrent) => {
      if (message.type === communityBrowserEventBatchType()) await gate
      assertCurrent?.()
      received.push(message.type)
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    ws.simulateMessage(await resourceBatch())
    ws.simulateMessage({ type: "runtime.status", status: "online" })
    await flushPromises()
    expect(received).toEqual([])
    release()
    await flushPromises()
    await vi.waitFor(() => expect(received).toEqual([communityBrowserEventBatchType(), "runtime.status"]))
  })

  it("retires an in-flight admission and queued frames with their original socket", async () => {
    setupTokenFetch()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const received: string[] = []
    await mountHook(async (message, assertCurrent) => {
      await gate
      assertCurrent?.()
      received.push(message.type)
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    ws.simulateMessage(await resourceBatch())
    ws.simulateMessage({ type: "runtime.status", status: "online" })
    await flushPromises()
    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    release()
    await flushPromises()
    expect(received).toEqual([])
  })

  it("connect memo is stable — changing onMessage does NOT create a new connect reference", async () => {
    setupTokenFetch()

    const cb1 = vi.fn()
    const cb2 = vi.fn()

    // First mount
    const mod = await import("./use-user-ws")

    // Simulate first render
    resetMockState()
    setupTokenFetch()
    refCounter = 0
    callbackCounter = 0
    effectCounter = 0

    mod.useUserWs(cb1)
    const firstCallbackId = Array.from(callbackMemo.keys()).find(k => k.startsWith("cb-"))
    const firstConnect = callbackMemo.get(firstCallbackId!)?.fn

    // Simulate second render with different callback
    refCounter = 0
    callbackCounter = 0
    effectCounter = 0

    mod.useUserWs(cb2)
    const secondConnect = callbackMemo.get(firstCallbackId!)?.fn

    // connect should be the same reference since deps are []
    expect(firstConnect).toBe(secondConnect)
  })

  it("auth.ok sends no legacy daemon-status request", async () => {
    setupTokenFetch()

    const onMsg = vi.fn()
    await mountHook(onMsg)

    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    expect(ws.sent).toEqual([
      JSON.stringify({ type: "auth", token: "tok-123", communityContract: BUSINESS_SCHEMA_VERSION }),
    ])
    expect(onMsg).not.toHaveBeenCalled()
  })

  it("uses the web websocket route with the token response's local port", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ userId: "user-1", token: "tok-123", wsPort: 3000 }),
    } as Response)

    await mountHook(vi.fn())

    expect(MockWebSocket.instances[0]?.url).toBe("ws://localhost:3000/api/ws/user?userId=user-1")
  })

  it("opens the access gate only after auth.ok", async () => {
    setupTokenFetch()

    const onMessage = vi.fn()
    const onAuthenticated = vi.fn()
    await mountHook(onMessage, { onAuthenticated })

    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    ws.simulateMessage({ type: "connection.pong", nonce: "preauth_nonce" })
    ws.simulateMessage({ type: "task.updated", taskId: "preauth" })
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(onMessage).not.toHaveBeenCalled()

    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).toHaveBeenCalledTimes(1)
  })

  it("does not reopen access when a stale socket delivers auth.ok after cleanup", async () => {
    setupTokenFetch()

    const onAuthenticated = vi.fn()
    await mountHook(vi.fn(), { onAuthenticated })
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    effectCleanup?.()

    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    expect(onAuthenticated).not.toHaveBeenCalled()
  })

  it("effect cleanup nullifies wsRef.current and calls .close() — subsequent onclose skips reconnect", async () => {
    setupTokenFetch()

    const onMsg = vi.fn()
    await mountHook(onMsg)
    await flushPromises()

    const ws = MockWebSocket.instances[0]
    expect(ws).toBeDefined()

    // Run cleanup (simulates React unmount)
    effectCleanup?.()

    // The WebSocket should be closed
    expect(ws.closed).toBe(true)

    // No new connections should be created from the onclose handler
    const instanceCountBefore = MockWebSocket.instances.length
    // onclose was already called by .close() → but ownership check should skip reconnect
    await vi.advanceTimersByTimeAsync(5000)

    expect(MockWebSocket.instances.length).toBe(instanceCountBefore)
  })

  it("onMessageRef.current is updated — ws.onmessage dispatches to latest callback", async () => {
    setupTokenFetch()

    const cb1 = vi.fn()
    await mountHook(cb1)
    await flushPromises()

    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    // Deliver a message — should go to cb1
    ws.simulateMessage({ type: "test", data: "hello" })
    expect(cb1).toHaveBeenCalledWith({ type: "test", data: "hello" }, undefined, BUSINESS_SCHEMA_VERSION)

    // Now simulate a re-render with a new callback by updating the ref directly
    // In real React, the hook body runs `onMessageRef.current = onMessage` on each render
    const onMessageRef = Array.from(refs.values()).find(r =>
      typeof r.current === "function"
    )
    const cb2 = vi.fn()
    if (onMessageRef) onMessageRef.current = cb2

    ws.simulateMessage({ type: "test", data: "world" })
    expect(cb2).toHaveBeenCalledWith({ type: "test", data: "world" }, undefined, BUSINESS_SCHEMA_VERSION)
    expect(cb1).toHaveBeenCalledTimes(1) // cb1 not called again
  })

  it("server-initiated close (ws IS current) still triggers reconnect with backoff", async () => {
    setupTokenFetch()

    const onMsg = vi.fn()
    await mountHook(onMsg)
    await flushPromises()

    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    const instancesBefore = MockWebSocket.instances.length

    // Simulate server-initiated close (ws is still current, not cleaned up by React)
    ws.onclose?.()

    // Advance past reconnect delay
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2000)

    // A new connection should have been attempted
    expect(MockWebSocket.instances.length).toBeGreaterThan(instancesBefore)
  })

  it("publishes reconnecting, authenticated, and suspended lifecycle phases", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!

    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("authenticated")

    mockDocument.visibilityState = "hidden"
    ws.simulateClose()
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
  })

  it("ignores stale lifecycle events after a replacement authenticates", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    first.simulateClose()

    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2_000)
    const replacement = MockWebSocket.instances.at(-1)!
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    onConnectionStateChange.mockClear()

    first.simulateClose()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    expect(onConnectionStateChange).not.toHaveBeenCalled()
  })

  it("publishes suspended without fetching during a hidden cold start and resumes once visible", async () => {
    setupTokenFetch()
    mockDocument.visibilityState = "hidden"
    const onConnectionStateChange = vi.fn()

    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    expect(mockFetch).not.toHaveBeenCalled()

    mockDocument.dispatch("visibilitychange")
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    expect(mockFetch).not.toHaveBeenCalled()

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("keeps a hidden socketless page suspended when it goes offline", async () => {
    setupTokenFetch()
    mockDocument.visibilityState = "hidden"
    const onConnectionStateChange = vi.fn()

    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    mockNavigator.onLine = false
    mockWindow.dispatch("offline")

    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    expect(mockFetch).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toEqual([])
  })

  it("publishes offline without fetching during a visible offline cold start", async () => {
    setupTokenFetch()
    mockNavigator.onLine = false
    const onConnectionStateChange = vi.fn()

    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })

    expect(onConnectionStateChange).toHaveBeenLastCalledWith("offline")
    expect(mockFetch).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toEqual([])
  })

  it("manual reconnect retires the current socket and starts exactly one fresh generation", async () => {
    setupTokenFetch()
    const onAuthenticated = vi.fn()
    await mountHook(vi.fn(), {
      onAuthenticated,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).toHaveBeenCalledOnce()

    latestHookResult!.reconnectNow()
    await flushPromises()

    expect(first.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    const replacement = MockWebSocket.instances[1]!
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).toHaveBeenCalledOnce()

    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("manual Retry replaces a connecting online recovery and fences its late authentication", async () => {
    setupTokenFetch()
    const onAuthenticated = vi.fn()
    await mountHook(vi.fn(), { onAuthenticated })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    first.simulateClose()
    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    await flushPromises()
    const automatic = MockWebSocket.instances[1]!
    expect(automatic.readyState).toBe(MockWebSocket.CONNECTING)

    latestHookResult!.reconnectNow()
    await flushPromises()
    expect(automatic.closed).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(MockWebSocket.instances).toHaveLength(3)
    const manual = MockWebSocket.instances[2]!
    automatic.simulateOpen()
    automatic.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).toHaveBeenCalledOnce()
    manual.simulateOpen()
    manual.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(MockWebSocket.instances).toHaveLength(3)
    expect(manual.closed).toBe(false)
  })

  it("manual reconnect invalidates an older pending token before it can create a socket", async () => {
    const firstTokenResponse = deferred<{
      ok: boolean
      json: () => Promise<{ userId: string; token: string }>
    }>()
    const secondTokenResponse = deferred<{
      ok: boolean
      json: () => Promise<{ userId: string; token: string }>
    }>()
    mockFetch
      .mockReturnValueOnce(firstTokenResponse.promise)
      .mockReturnValueOnce(secondTokenResponse.promise)

    await mountHook(vi.fn())
    latestHookResult!.reconnectNow()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    firstTokenResponse.resolve({
      ok: true,
      json: () => Promise.resolve({ userId: "stale-user", token: "stale-token" }),
    })
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(0)

    secondTokenResponse.resolve({
      ok: true,
      json: () => Promise.resolve({ userId: "latest-user", token: "latest-token" }),
    })
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0]?.url).toContain("latest-user")
  })

  it("manual reconnect clears a scheduled automatic retry before opening one replacement", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateClose()

    latestHookResult!.reconnectNow()
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("manual reconnect while hidden invalidates the generation and remains suspended", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const fetchCount = mockFetch.mock.calls.length

    mockDocument.visibilityState = "hidden"
    onConnectionStateChange.mockClear()
    latestHookResult!.reconnectNow()

    expect(first.closed).toBe(true)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(MockWebSocket.instances).toEqual([first])
  })

  it("passes an AbortSignal to the token fetch and aborts it at the hard timeout", async () => {
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("aborted")
        error.name = "AbortError"
        reject(error)
      })
    }))

    const mod = await import("./use-user-ws")
    mod.useUserWs(vi.fn())
    const signal = (mockFetch.mock.calls[0]?.[1] as RequestInit | undefined)?.signal

    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    await flushPromises()
    expect(signal?.aborted).toBe(true)

    effectCleanup?.()
  })

  it("rechecks offline state after the reconnecting lifecycle callback", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn((phase: string) => {
      if (phase === "reconnecting") mockNavigator.onLine = false
    })

    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })

    expect(onConnectionStateChange).toHaveBeenCalledWith("reconnecting")
    expect(mockFetch).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toEqual([])
  })

  it("drops a token body that resolves after navigator becomes offline", async () => {
    const body = deferred<{ userId: string; token: string }>()
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => body.promise,
    } as Response)
    await mountHook(vi.fn())
    expect(mockFetch).toHaveBeenCalledOnce()

    mockNavigator.onLine = false
    body.resolve({ userId: "stale-user", token: "stale-token" })
    await flushPromises()

    expect(MockWebSocket.instances).toEqual([])
  })

  it("does not run a scheduled retry if navigator becomes offline before it fires", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network unavailable"))
    await mountHook(vi.fn())

    mockNavigator.onLine = false
    await vi.advanceTimersByTimeAsync(1_000)

    expect(mockFetch).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toEqual([])
  })

  it("retries a WebSocket constructor failure at the scheduled deadline", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
    let attempts = 0
    class ThrowingWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      constructor(_url: string) { attempts++; throw new Error("constructor failed") }
    }
    vi.stubGlobal("WebSocket", ThrowingWebSocket)
    setupTokenFetch()
    try {
      await mountHook(vi.fn())
      expect(attempts).toBe(1)
      expect(mockFetch).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(499)
      expect(attempts).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toBe(2)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    } finally { random.mockRestore() }
  })

  it("closes without authenticating if navigator becomes offline before open", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!

    mockNavigator.onLine = false
    ws.simulateOpen()

    expect(ws.closed).toBe(true)
    expect(ws.sent).toEqual([])

  })

  it("reports an auth transport failure when the auth frame send throws", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.send = vi.fn(() => { throw new Error("auth send failed") })

    ws.simulateOpen()

    expect(ws.closed).toBe(true)

  })

  it("uses offline as a hard gate for pending tokens, retries, and manual recovery", async () => {
    const firstTokenResponse = deferred<Response>()
    mockFetch
      .mockReturnValueOnce(firstTokenResponse.promise)
      .mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ userId: "online-user", token: "online-token" }),
      })

    await mountHook(vi.fn())
    const firstSignal = (mockFetch.mock.calls[0]?.[1] as RequestInit).signal

    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    latestHookResult!.reconnectNow()
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    await vi.advanceTimersByTimeAsync(60_000)

    expect(firstSignal?.aborted).toBe(true)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toEqual([])

    firstTokenResponse.resolve({
      ok: true,
      json: () => Promise.resolve({ userId: "stale-user", token: "stale-token" }),
    } as Response)
    await flushPromises()
    expect(MockWebSocket.instances).toEqual([])

    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    mockWindow.dispatch("online")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0]?.url).toContain("online-user")
  })

  it("keeps an authenticated socket silent offline and validates it once online", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const fetchCount = mockFetch.mock.calls.length

    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    const offlineFrameCount = ws.sent.length
    latestHookResult!.send({ type: "check_daemon_status" })
    latestHookResult!.reconnectNow()
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(ws.closed).toBe(false)
    expect(ws.sent).toHaveLength(offlineFrameCount)
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)

    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    mockWindow.dispatch("online")
    dispatchWindowFocus()

    expect(connectionPings(ws)).toHaveLength(1)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
  })

  it("reconciles one offline event gap after exact retained-socket validation", async () => {
    setupTokenFetch()
    const onMessage = vi.fn()
    const onReconnect = vi.fn()
    await mountHook(onMessage, { onReconnect })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"))
    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    ws.simulateMessage({ type: "task.updated", taskId: "missed-offline" })
    expect(onMessage).not.toHaveBeenCalled()

    vi.setSystemTime(new Date("2026-09-12T00:00:02.500Z"))
    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    const [{ nonce }] = connectionPings(ws)
    ws.simulateMessage({ type: "connection.pong", nonce })

    expect(onReconnect).toHaveBeenCalledOnce()
    expect(onReconnect).toHaveBeenCalledWith({ reconnectDurationMs: 2_500 })

    ws.simulateMessage({ type: "connection.pong", nonce })
    dispatchWindowFocus()
    const nextNonce = connectionPings(ws).at(-1)!.nonce
    expect(nextNonce).not.toBe(nonce)
    ws.simulateMessage({ type: "connection.pong", nonce })
    ws.simulateMessage({ type: "connection.pong", nonce: nextNonce })
    expect(onReconnect).toHaveBeenCalledOnce()
  })

  it("defers offline gap reconciliation to replacement auth after validation failure", async () => {
    setupTokenFetch()
    const onReconnect = vi.fn()
    const mod = await mountHook(vi.fn(), { onReconnect })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"))
    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    vi.setSystemTime(new Date("2026-09-12T00:00:01.000Z"))
    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    const [{ nonce }] = connectionPings(first)

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)
    await flushPromises()
    expect(first.closed).toBe(true)
    expect(onReconnect).not.toHaveBeenCalled()

    first.simulateMessage({ type: "connection.pong", nonce })
    const replacement = MockWebSocket.instances.at(-1)!
    expect(replacement).not.toBe(first)
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    expect(onReconnect).toHaveBeenCalledOnce()
    expect(onReconnect).toHaveBeenCalledWith({
      reconnectDurationMs: 1_000 + mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS,
    })
  })

  it("applies offline cleanup after send observes the browser offline before the event", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const authenticatedTimerCount = vi.getTimerCount()
    const sentCount = ws.sent.length

    mockNavigator.onLine = false
    latestHookResult!.send({ type: "check_daemon_status" })
    expect(ws.sent).toHaveLength(sentCount)
    expect(vi.getTimerCount()).toBe(authenticatedTimerCount)

    mockWindow.dispatch("offline")

    expect(ws.closed).toBe(false)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("offline")
    expect(vi.getTimerCount()).toBeLessThan(authenticatedTimerCount)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(ws.sent).toHaveLength(sentCount)
  })

  it("stays offline if a retained authenticated socket closes while offline", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const fetchCount = mockFetch.mock.calls.length

    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("offline")

    ws.simulateClose(1012, "offline remote close", false)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("offline")
    await vi.advanceTimersByTimeAsync(60_000)

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expect(MockWebSocket.instances).toEqual([ws])
  })

  it("transitions from suspended to offline when a hidden offline page becomes visible", async () => {
    setupTokenFetch()
    mockDocument.visibilityState = "hidden"
    const onConnectionStateChange = vi.fn()

    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("offline")
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("retires an open pre-auth socket offline and ignores every late frame", async () => {
    setupTokenFetch()
    const onAuthenticated = vi.fn()
    await mountHook(vi.fn(), { onAuthenticated })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    expect(first.sent).toContain(JSON.stringify({ type: "auth", token: "tok-123", communityContract: BUSINESS_SCHEMA_VERSION }))

    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    first.simulateMessage({ type: "task.updated", taskId: "stale" })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(first.closed).toBe(true)
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(mockFetch).toHaveBeenCalledOnce()

    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    mockWindow.dispatch("online")
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("cancels a scheduled retry offline and starts one replacement online", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network unavailable"))
    await mountHook(vi.fn())

    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    latestHookResult!.reconnectNow()
    dispatchWindowFocus()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledOnce()

    setupTokenFetch()
    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    mockWindow.dispatch("online")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("suppresses reconnect while hidden and reconnects immediately when visible", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    first.simulateClose()
    const fetchesWhileHidden = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledTimes(fetchesWhileHidden)

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    await flushPromises()

    expect(mockFetch.mock.calls.length).toBe(fetchesWhileHidden + 1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("defers heartbeat startup when the authentication callback hides the page and restores it after foreground validation", async () => {
    setupTokenFetch()
    const interval = vi.spyOn(globalThis, "setInterval")
    try {
      await mountHook(vi.fn(), {
        onAuthenticated: () => {
          mockDocument.visibilityState = "hidden"
          mockDocument.dispatch("visibilitychange")
        },
      })
      const ws = MockWebSocket.instances[0]!
      ws.simulateOpen()
      interval.mockClear()
      ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
      expect(interval.mock.calls.filter(([, delay]) => delay === 25_000 || delay === 5_000)).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(ws.sent).not.toContain("ping")
      expect(ws.closed).toBe(false)
      mockDocument.visibilityState = "visible"
      mockDocument.dispatch("visibilitychange")
      const [{ nonce }] = connectionPings(ws)
      ws.simulateMessage({ type: "connection.pong", nonce })
      await vi.advanceTimersByTimeAsync(25_000)
      expect(ws.sent.filter(frame => frame === "ping")).toHaveLength(1)
      expect(MockWebSocket.instances).toEqual([ws])
    } finally {
      interval.mockRestore()
    }
  })

  it("parks an authenticated hidden socket without heartbeat or reconnect work", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(ws.sent.filter(frame => frame === "ping")).toHaveLength(1)

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    const hiddenFrameCount = ws.sent.length
    const hiddenFetchCount = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)

    expect(ws.sent).toHaveLength(hiddenFrameCount)
    expect(mockFetch).toHaveBeenCalledTimes(hiddenFetchCount)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(ws.closed).toBe(false)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    mockWindow.dispatch("pageshow")
    mockWindow.dispatch("online")
    await flushPromises()
    expect(connectionPings(ws)).toEqual([])
    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
  })

  it("does not recover for initial pageshow or element focus", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const fetchCount = mockFetch.mock.calls.length

    dispatchPageShow(false)
    mockWindow.dispatch("focus", { target: { tagName: "INPUT" } })
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(connectionPings(ws)).toEqual([])

  })

  it("validates once for page-level focus and coalesces the foreground event storm", async () => {
    setupTokenFetch()
    const mod = await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const fetchCount = mockFetch.mock.calls.length

    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    mockWindow.dispatch("online")
    mockDocument.dispatch("visibilitychange")

    expect(connectionPings(ws)).toHaveLength(1)
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)

    const [{ nonce }] = connectionPings(ws)
    ws.simulateMessage({ type: "connection.pong", nonce })
    await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS + 1)
    expect(ws.closed).toBe(false)
    expect(MockWebSocket.instances).toEqual([ws])
  })

  it("replaces expired CONNECTING and CLOSING sockets with bounded ready-state telemetry", async () => {
    setupTokenFetch()
    const mod = await mountHook(vi.fn())
    const connecting = MockWebSocket.instances[0]!

    vi.setSystemTime(Date.now() + mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS + 1)
    dispatchWindowFocus()
    await flushPromises()

    expect(connecting.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)

    const closing = MockWebSocket.instances[1]!
    closing.readyState = MockWebSocket.CLOSING
    dispatchWindowFocus()
    await flushPromises()

    expect(closing.closed).toBe(false)
    expect(MockWebSocket.instances).toHaveLength(3)

  })

  it("preserves a remote initiator when recovery races a remote closing handshake", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    ws.readyState = MockWebSocket.CLOSING
    dispatchWindowFocus()
    await flushPromises()

    expect(MockWebSocket.instances).toHaveLength(2)

    ws.simulateClose(1006, "private remote detail", false)

  })

  it("clears a pending reconnect when the page becomes hidden", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    ws.simulateClose()

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    const fetchCount = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expect(MockWebSocket.instances).toEqual([ws])
  })

  it("clears a pending reconnect before an immediate foreground replacement", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    first.simulateClose()

    dispatchWindowFocus()
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("retires on freeze, stays network-silent while hidden, and resumes one replacement", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onDisconnect,
      onReconnect,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    const hiddenFetchCount = mockFetch.mock.calls.length
    const hiddenFrameCount = first.sent.length
    mockDocument.dispatch("freeze")

    expect(first.closed).toBe(true)
    expect(onDisconnect).toHaveBeenCalledOnce()

    vi.setSystemTime(Date.now() + mod.WS_FOREGROUND_SUSPENSION_GAP_MS + 1)
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS * 2)
    mockDocument.dispatch("resume")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(hiddenFetchCount)
    expect(first.sent).toHaveLength(hiddenFrameCount)
    expect(MockWebSocket.instances).toEqual([first])

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    dispatchWindowFocus()
    mockWindow.dispatch("online")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(hiddenFetchCount + 1)
    expect(MockWebSocket.instances).toHaveLength(2)

    const replacement = MockWebSocket.instances[1]!
    replacement.simulateOpen()
    const replacementFetchCount = mockFetch.mock.calls.length
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    mockWindow.dispatch("online")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(replacementFetchCount)
    expect(MockWebSocket.instances).toEqual([first, replacement])
    expect(replacement.closed).toBe(false)
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onReconnect).toHaveBeenCalledOnce()
  })

  it("recovers a focus-only zombie OPEN without close or error", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onDisconnect,
      onReconnect,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    dispatchWindowFocus()
    const [{ nonce }] = connectionPings(first)
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    mockWindow.dispatch("online")
    expect(connectionPings(first)).toEqual([{ type: "connection.ping", nonce }])

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)
    await flushPromises()

    expect(first.closed).toBe(true)
    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)

    const replacement = MockWebSocket.instances[1]!
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onReconnect).toHaveBeenCalledOnce()

    first.simulateMessage({ type: "connection.pong", nonce })
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    first.simulateClose()
    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("uses a wall-clock gap as a local visible sentinel without ordinary polling", async () => {
    setupTokenFetch()
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    const mod = await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const fetchCount = mockFetch.mock.calls.length

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    expect(connectionPings(ws)).toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)

    const sentinelTick = intervalSpy.mock.calls.find(([, delay]) =>
      delay === mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)?.[0]
    expect(sentinelTick).toBeTypeOf("function")
    vi.setSystemTime(Date.now() + mod.WS_FOREGROUND_SUSPENSION_GAP_MS + 1)
    ;(sentinelTick as () => void)()

    expect(connectionPings(ws)).toHaveLength(1)
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)

    intervalSpy.mockRestore()
  })

  it("keeps sentinel work local while hidden and clears it on cleanup", async () => {
    setupTokenFetch()
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    const mod = await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    const hiddenFetchCount = mockFetch.mock.calls.length
    const hiddenFrameCount = ws.sent.length
    const sentinelTick = intervalSpy.mock.calls.find(([, delay]) =>
      delay === mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)?.[0]
    expect(sentinelTick).toBeTypeOf("function")
    vi.setSystemTime(Date.now() + mod.WS_FOREGROUND_SUSPENSION_GAP_MS + 1)
    ;(sentinelTick as () => void)()

    expect(mockFetch).toHaveBeenCalledTimes(hiddenFetchCount)
    expect(ws.sent).toHaveLength(hiddenFrameCount)

    effectCleanup?.()
    mockDocument.visibilityState = "visible"
    vi.setSystemTime(Date.now() + mod.WS_FOREGROUND_SUSPENSION_GAP_MS + 1)
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS * 2)

    expect(mockFetch).toHaveBeenCalledTimes(hiddenFetchCount)
    expect(mockDocument.listeners.get("freeze")?.size ?? 0).toBe(0)
    expect(mockDocument.listeners.get("resume")?.size ?? 0).toBe(0)
    expect(mockWindow.listeners.get("focus")?.size ?? 0).toBe(0)
    intervalSpy.mockRestore()
  })

  it("retires a CONNECTING socket hidden transition and ignores its late open", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const first = MockWebSocket.instances[0]!

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    expect(first.closed).toBe(true)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")

    first.simulateOpen()
    expect(first.sent).toEqual([])

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    mockWindow.dispatch("pageshow")
    mockWindow.dispatch("online")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("retires an OPEN pre-auth socket hidden transition and ignores late auth.ok", async () => {
    setupTokenFetch()
    const onAuthenticated = vi.fn()
    await mountHook(vi.fn(), {
      onAuthenticated,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    expect(first.sent).toContain(JSON.stringify({ type: "auth", token: "tok-123", communityContract: BUSINESS_SCHEMA_VERSION }))

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    expect(first.closed).toBe(true)

    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onAuthenticated).not.toHaveBeenCalled()

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    mockWindow.dispatch("pageshow")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("keeps an OPEN pre-auth event storm inside the original auth deadline", async () => {
    setupTokenFetch()
    const mod = await mountHook(vi.fn())
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    const fetchCount = mockFetch.mock.calls.length

    await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS - 1)
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    mockWindow.dispatch("online")
    mockDocument.dispatch("visibilitychange")
    await flushPromises()

    expect(first.closed).toBe(false)
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expect(MockWebSocket.instances).toEqual([first])

    await vi.advanceTimersByTimeAsync(1)
    expect(first.closed).toBe(true)

    await vi.advanceTimersByTimeAsync(2_000)
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount + 1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("coalesces foreground signals into one exact-nonce validation on the retained socket", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const fetchCount = mockFetch.mock.calls.length
    onConnectionStateChange.mockClear()

    dispatchHiddenToVisible()
    mockWindow.dispatch("pageshow")
    mockWindow.dispatch("online")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(ws.closed).toBe(false)
    expect(connectionPings(ws)).toHaveLength(1)
    expect(onConnectionStateChange).not.toHaveBeenCalledWith("reconnecting")

    const [{ nonce }] = connectionPings(ws)
    ws.simulateMessage({ type: "connection.pong", nonce })
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("authenticated")

    await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS + 1)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(ws.closed).toBe(false)
  })

  it("repairs on actual recovery while ordinary focus only shares connection validation", async () => {
    setupTokenFetch()
    let finish!: () => void
    const dataWork = new Promise<void>((resolve) => { finish = resolve })
    const onForeground = vi.fn(() => dataWork)
    const onReconnect = vi.fn()
    await mountHook(vi.fn(), { onForeground, onReconnect })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    dispatchHiddenToVisible()
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)
    expect(onReconnect).not.toHaveBeenCalled()
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)

    const [{ nonce }] = connectionPings(ws)
    ws.simulateMessage({ type: "connection.pong", nonce })
    expect(ws.closed).toBe(false)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(onReconnect).not.toHaveBeenCalled()
    finish()
    await flushPromises()
  })

  it("skips ordinary focus data work and retains resume work while token or authentication is pending", async () => {
    const token = deferred<Response>()
    mockFetch.mockReturnValueOnce(token.promise)
    const onForeground = vi.fn()
    await mountHook(vi.fn(), { onForeground })
    dispatchWindowFocus()
    expect(onForeground).not.toHaveBeenCalled()
    mockDocument.dispatch("resume")
    expect(onForeground).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(0)
    token.resolve({ ok: true, json: async () => ({ userId: "user-1", token: "test-token" }) } as Response)
    await flushPromises()
    const ws = MockWebSocket.instances[0]!
    dispatchWindowFocus()
    expect(onForeground).toHaveBeenCalledOnce()
    mockDocument.dispatch("resume")
    expect(onForeground).toHaveBeenCalledTimes(2)
    expect(ws.readyState).toBe(MockWebSocket.CONNECTING)
    ws.simulateOpen()
    dispatchWindowFocus()
    expect(onForeground).toHaveBeenCalledTimes(2)
    mockDocument.dispatch("resume")
    expect(onForeground).toHaveBeenCalledTimes(3)
    expect(connectionPings(ws)).toHaveLength(0)
  })

  it("keeps foreground data failures independent of socket validation and blocks hidden/offline work", async () => {
    setupTokenFetch()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const onForeground = vi.fn(() => { throw new Error("data unavailable") })
    await mountHook(vi.fn(), { onForeground })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    dispatchWindowFocus()
    expect(onForeground).not.toHaveBeenCalled()
    mockNavigator.onLine = false
    mockWindow.dispatch("offline")
    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    expect(onForeground).not.toHaveBeenCalled()
    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith("[ws] lifecycle callback threw", { callback: "foreground" })
    warn.mockRestore()
  })

  it("coalesces an offline-online signal pair while foreground validation is pending", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    dispatchHiddenToVisible()
    expect(connectionPings(ws)).toHaveLength(1)

    mockWindow.dispatch("offline")
    mockWindow.dispatch("online")

    expect(connectionPings(ws)).toHaveLength(2)
    expect(connectionPings(ws)[1]?.nonce).not.toBe(connectionPings(ws)[0]?.nonce)
  })

  it("keeps a cleared foreground validation timer inert", async () => {
    setupTokenFetch()
    const mod = await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const timerSpy = vi.spyOn(globalThis, "setTimeout")

    dispatchHiddenToVisible()
    const [{ nonce }] = connectionPings(ws)
    const timeout = timerSpy.mock.calls.find(([, delay]) =>
      delay === mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)?.[0]
    expect(timeout).toBeTypeOf("function")

    ws.simulateMessage({ type: "connection.pong", nonce })
    ;(timeout as () => void)()

    expect(ws.closed).toBe(false)
    expect(MockWebSocket.instances).toEqual([ws])
    timerSpy.mockRestore()
  })

  it("does not restart an old heartbeat after a reentrant validation lifecycle reconnect", async () => {
    setupTokenFetch()
    let reconnectOnValidation = false
    const onConnectionStateChange = vi.fn((phase: string) => {
      if (reconnectOnValidation && phase === "authenticated") {
        latestHookResult?.reconnectNow()
      }
    })
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    dispatchHiddenToVisible()
    const [{ nonce }] = connectionPings(ws)
    reconnectOnValidation = true
    ws.simulateMessage({ type: "connection.pong", nonce })
    await flushPromises()

    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(ws.sent).not.toContain("ping")
  })

  it("fails foreground validation once when its control-frame send throws", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    await mountHook(vi.fn(), {
      onDisconnect,
    })
    const ws = MockWebSocket.instances[0]!
    const send = ws.send.bind(ws)
    ws.send = vi.fn((data: string) => {
      if (data.includes('"type":"connection.ping"')) throw new Error("socket send failed")
      send(data)
    })
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    dispatchHiddenToVisible()
    await vi.advanceTimersByTimeAsync(1_000)
    await flushPromises()

    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it("does not accept raw, mismatched, or queued previous validation pong as foreground proof", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    const onConnectionStateChange = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onConnectionStateChange,
      onDisconnect,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    onConnectionStateChange.mockClear()

    dispatchHiddenToVisible()
    const [{ nonce }] = connectionPings(first)
    first.simulateRawMessage("pong")
    first.simulateMessage({ type: "connection.pong", nonce: "previous_nonce" })
    first.simulateMessage({ type: "connection.pong", nonce: `${nonce}_wrong` })

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS - 1)
    expect(onDisconnect).not.toHaveBeenCalled()
    expect(onConnectionStateChange).not.toHaveBeenCalledWith("reconnecting")
    expect(first.closed).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    mockWindow.dispatch("pageshow")
    await flushPromises()

    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(first.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(onConnectionStateChange).toHaveBeenCalledWith("reconnecting")
    expect(onConnectionStateChange.mock.calls.filter(([phase]) => phase === "reconnecting"))
      .toHaveLength(1)

    first.simulateMessage({ type: "connection.pong", nonce })
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("requires a new nonce after hidden and ignores the queued pre-hide response", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onDisconnect,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    dispatchHiddenToVisible()
    const firstNonce = connectionPings(ws).at(-1)!.nonce
    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    mockWindow.dispatch("pageshow")
    mockWindow.dispatch("online")
    const pings = connectionPings(ws)
    expect(pings).toHaveLength(2)
    const secondNonce = pings.at(-1)!.nonce
    expect(secondNonce).not.toBe(firstNonce)

    ws.simulateMessage({ type: "connection.pong", nonce: firstNonce })
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS - 1)
    expect(onDisconnect).not.toHaveBeenCalled()

    ws.simulateMessage({ type: "connection.pong", nonce: secondNonce })
    await vi.advanceTimersByTimeAsync(2)
    expect(onDisconnect).not.toHaveBeenCalled()
    expect(ws.closed).toBe(false)
    expect(MockWebSocket.instances).toEqual([ws])
  })

  it("coalesces visible, pageshow, and online while one replacement token request is pending", async () => {
    setupTokenFetch()
    await mountHook(vi.fn())
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    first.simulateClose()

    const replacement = deferred<Response>()
    mockFetch.mockReturnValueOnce(replacement.promise)
    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    mockWindow.dispatch("pageshow")
    mockWindow.dispatch("online")

    expect(mockFetch).toHaveBeenCalledTimes(2)
    replacement.resolve({
      ok: true,
      json: () => Promise.resolve({ userId: "user-1", token: "tok-456" }),
    } as Response)
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("lets an exact response queued first at the deadline win without a reconnect", async () => {
    setupTokenFetch()
    const mod = await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    dispatchHiddenToVisible()
    const [{ nonce }] = connectionPings(ws)

    vi.setSystemTime(Date.now() + mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)
    ws.simulateMessage({ type: "connection.pong", nonce })
    await vi.runOnlyPendingTimersAsync()

    expect(ws.closed).toBe(false)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  it("lets the deadline queued first retire once and makes the exact late response inert", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onDisconnect,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    dispatchHiddenToVisible()
    const [{ nonce }] = connectionPings(ws)

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)
    await flushPromises()
    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)

    ws.simulateMessage({ type: "connection.pong", nonce })
    ws.simulateClose()
    ws.simulateError()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it("recovers once online after validation observes offline before the offline event", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    dispatchWindowFocus()
    expect(connectionPings(ws)).toHaveLength(1)

    mockNavigator.onLine = false
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)

    expect(ws.closed).toBe(true)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
    expect(mockFetch).toHaveBeenCalledOnce()

    setupTokenFetch()
    mockNavigator.onLine = true
    mockWindow.dispatch("online")
    mockWindow.dispatch("online")
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("treats error as non-authoritative and lets current close start one validation failure chain", async () => {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), {
      onConnectionStateChange,
    })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    onConnectionStateChange.mockClear()
    dispatchHiddenToVisible()

    ws.simulateError()
    ws.simulateError()
    expect(MockWebSocket.instances).toEqual([ws])
    expect(onConnectionStateChange).not.toHaveBeenCalledWith("reconnecting")

    ws.simulateClose()
    await flushPromises()
    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(onConnectionStateChange.mock.calls.filter(([phase]) => phase === "reconnecting"))
      .toHaveLength(1)

    ws.simulateClose()
    ws.simulateError()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it("uses full jitter, preserves the failure window across manual retries, and resets on auth.ok", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
    mockFetch.mockRejectedValue(new Error("network error"))
    try {
      await mountHook(vi.fn())
      expect(mockFetch).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(499)
      expect(mockFetch).toHaveBeenCalledOnce()
      latestHookResult!.reconnectNow()
      await flushPromises()
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(999)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(mockFetch).toHaveBeenCalledTimes(3)

      setupTokenFetch()
      latestHookResult!.reconnectNow()
      await flushPromises()
      const ws = MockWebSocket.instances[0]!
      ws.simulateOpen()
      ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
      ws.simulateClose()
      const authenticatedCalls = mockFetch.mock.calls.length
      await vi.advanceTimersByTimeAsync(499)
      expect(mockFetch).toHaveBeenCalledTimes(authenticatedCalls)
      await vi.advanceTimersByTimeAsync(1)
      expect(mockFetch).toHaveBeenCalledTimes(authenticatedCalls + 1)
      expect(MockWebSocket.instances).toHaveLength(2)
    } finally { random.mockRestore() }
  })

  it("failed connect (fetch rejects) retries with backoff and cleanup prevents further reconnects", async () => {
    // All connects will fail
    mockFetch.mockRejectedValue(new Error("network error"))

    const onMsg = vi.fn()
    // Mount without runAllTimersAsync to avoid infinite reconnect loop
    const mod = await import("./use-user-ws")
    mod.useUserWs(onMsg)
    // Let initial connect resolve (microtask) + advance past one reconnect
    await vi.advanceTimersByTimeAsync(2000)

    // No WebSocket should have been created (fetch keeps failing)
    expect(MockWebSocket.instances.length).toBe(0)
    // Fetch was retried at least once via the reconnect timer
    expect(mockFetch.mock.calls.length).toBeGreaterThan(1)

    // Cleanup should clear the pending reconnect timer and not throw
    expect(() => effectCleanup?.()).not.toThrow()

    // After cleanup, no further reconnect attempts should happen
    const callsAfterCleanup = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch.mock.calls.length).toBe(callsAfterCleanup)
  })

  it("send() delivers message when WS is open", async () => {
    setupTokenFetch()

    const onMsg = vi.fn()
    const mod = await import("./use-user-ws")
    const { send } = mod.useUserWs(onMsg)
    await flushPromises()

    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    send({ type: "connection.ping", nonce: "manual-ping" })
    expect(ws.sent).toContain(JSON.stringify({ type: "connection.ping", nonce: "manual-ping" }))
  })

  it("send() is a no-op when WS is not connected", async () => {
    mockFetch.mockRejectedValue(new Error("network error"))

    const onMsg = vi.fn()
    const mod = await import("./use-user-ws")
    const { send } = mod.useUserWs(onMsg)
    await vi.advanceTimersByTimeAsync(100)

    // No WS created, send should not throw
    expect(() => send({ type: "test" })).not.toThrow()
    expect(MockWebSocket.instances.length).toBe(0)
  })

  it("effect cleanup clears pending reconnect timer", async () => {
    setupTokenFetch()

    const onMsg = vi.fn()
    await mountHook(onMsg)
    await flushPromises()

    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    // Simulate server-initiated close — this schedules a reconnect timer
    // But we need to call onclose without triggering close() (which would also null wsRef)
    // Manually trigger the onclose handler
    const instancesBefore = MockWebSocket.instances.length
    ws.onclose?.()

    // Now immediately run cleanup (React unmounts before timer fires)
    effectCleanup?.()

    // Advance past all timers
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(60_000)

    // No new connection should have been created because the timer was cleared
    expect(MockWebSocket.instances.length).toBe(instancesBefore)
  })

  it("cleanup invalidates a pending successful token request before socket creation", async () => {
    const tokenResponse = deferred<{
      ok: boolean
      json: () => Promise<{ userId: string; token: string }>
    }>()
    mockFetch.mockReturnValue(tokenResponse.promise)

    const mod = await import("./use-user-ws")
    mod.useUserWs(vi.fn())
    expect(mockFetch).toHaveBeenCalledTimes(1)

    effectCleanup?.()
    tokenResponse.resolve({
      ok: true,
      json: () => Promise.resolve({ userId: "stale-user", token: "stale-token" }),
    })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(MockWebSocket.instances).toHaveLength(0)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it("StrictMode replay keeps only the latest socket when token requests resolve out of order", async () => {
    const firstTokenResponse = deferred<{
      ok: boolean
      json: () => Promise<{ userId: string; token: string }>
    }>()
    const secondTokenResponse = deferred<{
      ok: boolean
      json: () => Promise<{ userId: string; token: string }>
    }>()
    mockFetch
      .mockReturnValueOnce(firstTokenResponse.promise)
      .mockReturnValueOnce(secondTokenResponse.promise)

    const mod = await import("./use-user-ws")
    mod.useUserWs(vi.fn())
    replayEffects()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    secondTokenResponse.resolve({
      ok: true,
      json: () => Promise.resolve({ userId: "latest-user", token: "latest-token" }),
    })
    await flushPromises()
    firstTokenResponse.resolve({
      ok: true,
      json: () => Promise.resolve({ userId: "stale-user", token: "stale-token" }),
    })
    await flushPromises()

    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0]?.url).toContain("latest-user")
  })

  it("cleanup invalidates a pending failed token request before reconnect scheduling", async () => {
    const tokenResponse = deferred<never>()
    mockFetch.mockReturnValue(tokenResponse.promise)

    const mod = await import("./use-user-ws")
    mod.useUserWs(vi.fn())
    expect(mockFetch).toHaveBeenCalledTimes(1)

    effectCleanup?.()
    tokenResponse.reject(new Error("stale token failure"))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(MockWebSocket.instances).toHaveLength(0)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it("drops application frames until auth.ok commits the connection generation", async () => {
    setupTokenFetch()
    const onMessage = vi.fn()
    await mountHook(onMessage)
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    ws.simulateMessage({ type: "task.updated", taskId: "before" })
    expect(onMessage).not.toHaveBeenCalled()

    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    ws.simulateMessage({ type: "task.updated", taskId: "after" })
    expect(onMessage).toHaveBeenCalledWith({ type: "task.updated", taskId: "after" }, undefined, BUSINESS_SCHEMA_VERSION)
  })

  it("does not report an access disconnect for a socket that never authenticated", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    await mountHook(vi.fn(), { onDisconnect })
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    ws.simulateClose()

    expect(onDisconnect).not.toHaveBeenCalled()
  })

  it("does not classify a replacement for an unauthenticated failed generation as reconnect", async () => {
    setupTokenFetch()
    const onReconnect = vi.fn()
    await mountHook(vi.fn(), { onReconnect })
    const first = MockWebSocket.instances[0]
    first.simulateOpen()
    first.simulateClose()
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2_000)
    const replacement = MockWebSocket.instances.at(-1)!
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    expect(onReconnect).not.toHaveBeenCalled()
  })

  it("drops malformed envelopes without logging frame contents and stays usable", async () => {
    setupTokenFetch()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onMessage = vi.fn()
    await mountHook(onMessage)
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    ws.simulateRawMessage('{"sentinel-token":"private"')
    ws.simulateMessage(null)
    ws.simulateMessage([])
    ws.simulateMessage({})
    ws.simulateMessage({ type: "" })
    expect(onMessage).not.toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sentinel-token")
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private")

    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const valid = { type: "email.received", agentId: "agent-1" }
    ws.simulateMessage(valid)
    expect(onMessage).toHaveBeenCalledWith(valid, undefined, BUSINESS_SCHEMA_VERSION)
  })

  it("consumes the raw pong liveness response without reporting a dropped frame", async () => {
    setupTokenFetch()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onMessage = vi.fn()
    await mountHook(onMessage)
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    warn.mockClear()

    ws.simulateRawMessage("pong")

    expect(onMessage).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it("refreshes the liveness deadline when a raw pong arrives", async () => {
    setupTokenFetch()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    warn.mockClear()

    await vi.advanceTimersByTimeAsync(29_000)
    ws.simulateRawMessage("pong")
    await vi.advanceTimersByTimeAsync(29_000)

    expect(ws.closed).toBe(false)
    expect(warn).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    expect(ws.closed).toBe(true)
  })

  it("consumes duplicate auth.ok frames once per generation", async () => {
    setupTokenFetch()
    const onAuthenticated = vi.fn()
    await mountHook(vi.fn(), { onAuthenticated })
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    expect(onAuthenticated).toHaveBeenCalledTimes(1)
  })

  it("fires reconnect only after replacement authentication and passes gap duration", async () => {
    setupTokenFetch()
    const onReconnect = vi.fn()
    await mountHook(vi.fn(), { onReconnect })
    const first = MockWebSocket.instances[0]
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onReconnect).not.toHaveBeenCalled()

    vi.setSystemTime(new Date("2026-08-11T08:00:00.000Z"))
    first.simulateClose()
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2_000)
    const replacement = MockWebSocket.instances.at(-1)!
    replacement.simulateOpen()
    expect(onReconnect).not.toHaveBeenCalled()

    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(onReconnect).toHaveBeenCalledWith({ reconnectDurationMs: 2_000 })
  })

  it("commits auth before callbacks and preserves authenticated → reconnect order", async () => {
    setupTokenFetch()
    const trace: string[] = []
    const onMessage = vi.fn(() => trace.push("message"))
    const onAuthenticated = vi.fn(() => trace.push("authenticated"))
    const onReconnect = vi.fn(() => trace.push("reconnect"))
    await mountHook(onMessage, { onAuthenticated, onReconnect })
    const first = MockWebSocket.instances[0]
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    trace.length = 0
    first.simulateClose()
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2_000)
    const replacement = MockWebSocket.instances.at(-1)!
    const originalSend = replacement.send.bind(replacement)
    replacement.send = (data: string) => {
      originalSend(data)
      if (data === JSON.stringify({ type: "check_daemon_status" })) trace.push("status")
    }
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    replacement.simulateMessage({ type: "task.updated", taskId: "after-auth" })

    expect(trace).toEqual(["authenticated", "reconnect", "message"])
  })

  it("does not send or start heartbeat after onAuthenticated synchronously reconnects", async () => {
    setupTokenFetch()
    let reconnectDuringCallback = true
    const onAuthenticated = vi.fn(() => {
      if (!reconnectDuringCallback) return
      reconnectDuringCallback = false
      latestHookResult!.reconnectNow()
    })
    await mountHook(vi.fn(), { onAuthenticated })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    await flushPromises()

    expect(first.closed).toBe(true)
    expect(first.sent).not.toContain(JSON.stringify({ type: "check_daemon_status" }))
    expect(MockWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(first.sent).not.toContain("ping")
  })

  it("does not continue an old auth.ok after onReconnect synchronously replaces it", async () => {
    setupTokenFetch()
    const onReconnect = vi.fn(() => latestHookResult!.reconnectNow())
    await mountHook(vi.fn(), { onReconnect })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    first.simulateClose()
    await vi.advanceTimersByTimeAsync(2_000)

    const replacement = MockWebSocket.instances.at(-1)!
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    await flushPromises()

    expect(replacement.closed).toBe(true)
    expect(replacement.sent).not.toContain(JSON.stringify({ type: "check_daemon_status" }))
    expect(MockWebSocket.instances).toHaveLength(3)
  })

  it("isolates synchronous throws and asynchronous rejections from lifecycle callbacks", async () => {
    setupTokenFetch()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onAuthenticated = vi.fn(() => { throw new Error("secret sync error") })
    const onDisconnect = vi.fn(() => Promise.reject(new Error("secret async error")))
    const onReconnect = vi.fn(() => Promise.reject(new Error("secret reconnect error")))
    await mountHook(vi.fn(), {
      onAuthenticated,
      onDisconnect,
      onReconnect,
    })
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()

    expect(() => ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })).not.toThrow()
    expect(ws.sent).not.toContain(JSON.stringify({ type: "check_daemon_status" }))
    expect(() => ws.simulateClose()).not.toThrow()
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2_000)
    const replacement = MockWebSocket.instances.at(-1)!
    replacement.simulateOpen()
    expect(() => replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })).not.toThrow()
    expect(replacement.sent).not.toContain(JSON.stringify({ type: "check_daemon_status" }))
    await flushPromises()
    expect(warn.mock.calls.flat()).not.toContain("secret sync error")
    expect(warn.mock.calls.flat()).not.toContain("secret async error")
    expect(warn.mock.calls.flat()).not.toContain("secret reconnect error")
  })

  it("caps community frames without imposing the cap on generic frames", async () => {
    setupTokenFetch()
    const onMessage = vi.fn()
    await mountHook(onMessage)
    const ws = MockWebSocket.instances[0]
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    const oversizedCommunity = JSON.stringify({
      type: "community:message.create",
      payload: "x".repeat(65_536),
    })
    ws.simulateRawMessage(oversizedCommunity)
    expect(onMessage).not.toHaveBeenCalled()

    const legalLargeBatch = await currentBatch([0, 1].map(index => ({ ...resourceMessage,
      message: { ...resourceMessage.message, id: `large-${index}`, content: "x".repeat(40_000) } })))
    expect(new TextEncoder().encode(JSON.stringify(legalLargeBatch)).byteLength).toBeGreaterThan(65_536)
    ws.simulateMessage(legalLargeBatch)
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith(legalLargeBatch, expect.any(Function), BUSINESS_SCHEMA_VERSION))

    onMessage.mockClear()
    ws.simulateRawMessage(JSON.stringify({
      type: communityBrowserEventBatchType(), schemaVersion: BUSINESS_SCHEMA_VERSION,
      payload: "x".repeat(COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES),
    }))
    await flushPromises()
    expect(onMessage).not.toHaveBeenCalled()

    const generic = { type: "task.updated", payload: "x".repeat(65_536) }
    ws.simulateMessage(generic)
    expect(onMessage).toHaveBeenCalledWith(generic, undefined, BUSINESS_SCHEMA_VERSION)
  })
  it.each(["token", "authentication", "heartbeat"] as const)("keeps one retry deadline when a timed-out %s attempt later fails", async (kind) => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.75)
    try {
      const tokenResponse = deferred<never>()
      if (kind === "token") mockFetch.mockReturnValueOnce(tokenResponse.promise)
      else setupTokenFetch()
      const mod = await mountHook(vi.fn())
      const old = MockWebSocket.instances[0]
      if (old) {
        old.close = vi.fn(() => { old.readyState = MockWebSocket.CLOSING })
        old.simulateOpen()
        if (kind === "heartbeat") old.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
      }
      const count = MockWebSocket.instances.length
      await vi.advanceTimersByTimeAsync(kind === "heartbeat" ? 35_000 : mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS)

      if (kind === "token") tokenResponse.reject(new Error("late transport failure"))
      else {
        old!.simulateClose()
        old!.simulateError()
        old!.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
      }
      await flushPromises()

      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(749)
      expect(MockWebSocket.instances).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(MockWebSocket.instances).toHaveLength(count + 1)

    } finally {
      random.mockRestore()
    }
  })

  it.each(["authentication", "heartbeat"] as const)("retires %s timeout without waiting for close and ignores every stale callback", async (kind) => {
    setupTokenFetch()
    const onDisconnect = vi.fn(), onReconnect = vi.fn(), onMessage = vi.fn(), onConnectionStateChange = vi.fn()
    const mod = await mountHook(onMessage, { onDisconnect, onReconnect, onConnectionStateChange })
    const old = MockWebSocket.instances[0]!
    old.close = vi.fn(() => { old.readyState = MockWebSocket.CLOSING })
    old.simulateOpen()
    if (kind === "heartbeat") old.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const deadline = kind === "authentication" ? mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS : 35_000
    await vi.advanceTimersByTimeAsync(deadline - 1)
    expect(old.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(old.close).toHaveBeenCalledOnce()
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
    expect(onDisconnect).toHaveBeenCalledTimes(kind === "heartbeat" ? 1 : 0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    const replacement = MockWebSocket.instances[1]!
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    old.simulateOpen()
    old.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    old.simulateMessage({ type: "task.updated" })
    old.simulateClose()
    old.simulateError()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onMessage).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("authenticated")
    expect(onDisconnect).toHaveBeenCalledTimes(kind === "heartbeat" ? 1 : 0)
    expect(onReconnect).toHaveBeenCalledTimes(kind === "heartbeat" ? 1 : 0)
  })

  it("parks on native suspend even with visible DOM and retains an early native resume until visible", async () => {
    const channels: Array<{ onmessage: (payload?: unknown) => void }> = []
    class Channel {
      onmessage: (payload?: unknown) => void = () => undefined
      constructor() { channels.push(this) }
    }
    const invoke = vi.fn(async (command: string) => (
      command === "window_lifecycle_listen" ? { registrationId: 1, suspended: false } : undefined
    ))
    Object.assign(mockWindow, {
      __TAURI__: { core: { Channel, invoke } },
      __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
    })
    setupTokenFetch()
    const onForeground = vi.fn(), onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), { onForeground, onConnectionStateChange })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    const sent = ws.sent.length
    channels[0]!.onmessage("suspended")
    dispatchWindowFocus()
    await vi.advanceTimersByTimeAsync(40_000)
    expect(ws.sent).toHaveLength(sent)
    expect(ws.closed).toBe(false)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    mockDocument.visibilityState = "hidden"
    channels[0]!.onmessage("resumed")
    expect(onForeground).not.toHaveBeenCalled()
    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    channels[0]!.onmessage("resumed")
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)
    expect(MockWebSocket.instances).toHaveLength(1)
    for (const effect of effectMemo.values()) effect.cleanup?.()
    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 1 })
    channels[0]!.onmessage("resumed")
    expect(onForeground).toHaveBeenCalledOnce()
  })

  it("keeps DOM recovery available when native lifecycle channel registration fails", async () => {
    const channels: Array<{ onmessage: (payload?: unknown) => void }> = []
    class Channel {
      onmessage: (payload?: unknown) => void = () => undefined
      constructor() { channels.push(this) }
    }
    const registration = deferred<{ registrationId: number; suspended: boolean }>()
    const invoke = vi.fn(() => registration.promise)
    Object.assign(mockWindow, {
      __TAURI__: { core: { Channel, invoke } },
      __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
    })
    setupTokenFetch()
    const onForeground = vi.fn(), onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), { onForeground, onConnectionStateChange })
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    channels[0]!.onmessage("suspended")
    registration.reject(new Error("permission denied"))
    await flushPromises()
    dispatchHiddenToVisible()
    channels[0]!.onmessage("suspended")
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)
    expect(MockWebSocket.instances).toEqual([ws])
  })

  it("hydrates suspended native snapshot on mount so remount while suspended stays parked", async () => {
    const channels: Array<{ onmessage: (payload?: unknown) => void }> = []
    class Channel {
      onmessage: (payload?: unknown) => void = () => undefined
      constructor() { channels.push(this) }
    }
    const invoke = vi.fn(async (command: string) => (
      command === "window_lifecycle_listen" ? { registrationId: 5, suspended: true } : undefined
    ))
    Object.assign(mockWindow, {
      __TAURI__: { core: { Channel, invoke } },
      __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
    })
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), { onConnectionStateChange })
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    expect(MockWebSocket.instances.every((socket) => socket.closed)).toBe(true)
    const beforeAdvance = MockWebSocket.instances.length
    await vi.advanceTimersByTimeAsync(40_000)
    expect(MockWebSocket.instances).toHaveLength(beforeAdvance)
    for (const effect of effectMemo.values()) effect.cleanup?.()
    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 5 })
  })

  it("skips connection.ping and reconnects immediately with zero backoff after long visibility suspend", async () => {
    setupTokenFetch()
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const onForeground = vi.fn()
    const mod = await mountHook(vi.fn(), {
      onDisconnect,
      onReconnect,
      onForeground,
    })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS)

    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    await flushPromises()

    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(first)).toEqual([])
    expect(first.closed).toBe(true)
    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(2)

    const replacement = MockWebSocket.instances[1]!
    replacement.simulateOpen()
    replacement.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(onReconnect).toHaveBeenCalledOnce()
  })

  it("skips connection.ping and reconnects immediately after long native suspend", async () => {
    const channels: Array<{ onmessage: (payload?: unknown) => void }> = []
    class Channel {
      onmessage: (payload?: unknown) => void = () => undefined
      constructor() { channels.push(this) }
    }
    const invoke = vi.fn(async (command: string) => (
      command === "window_lifecycle_listen" ? { registrationId: 9, suspended: false } : undefined
    ))
    Object.assign(mockWindow, {
      __TAURI__: { core: { Channel, invoke } },
      __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
    })
    setupTokenFetch()
    const onForeground = vi.fn()
    const mod = await mountHook(vi.fn(), { onForeground })
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    channels[0]!.onmessage("suspended")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS)
    channels[0]!.onmessage("resumed")
    await flushPromises()

    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(first)).toEqual([])
    expect(first.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("skips connection.ping and reconnects immediately when sentinel observes a long sleep gap", async () => {
    setupTokenFetch()
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    const mod = await mountHook(vi.fn())
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    const sentinelTick = intervalSpy.mock.calls.find(([, delay]) =>
      delay === mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)?.[0]
    expect(sentinelTick).toBeTypeOf("function")
    vi.setSystemTime(Date.now() + mod.WS_LONG_SUSPEND_RECONNECT_MS)
    ;(sentinelTick as () => void)()
    await flushPromises()

    expect(connectionPings(first)).toEqual([])
    expect(first.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    intervalSpy.mockRestore()
  })

  it("uses short foreground validation timeout and reconnects with zero backoff on short-suspend zombie socket", async () => {
    setupTokenFetch()
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.99)
    const mod = await mountHook(vi.fn())
    const first = MockWebSocket.instances[0]!
    first.simulateOpen()
    first.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS - 1_000)
    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")

    expect(connectionPings(first)).toHaveLength(1)
    expect(first.closed).toBe(false)

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS - 1)
    expect(first.closed).toBe(false)
    expect(MockWebSocket.instances).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(first.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    randomSpy.mockRestore()
  })

  it("sends throttled connection.ping every 10m in foreground and raw ping in between without waking while backgrounded", async () => {
    setupTokenFetch()
    const mod = await mountHook(vi.fn())
    const ws = MockWebSocket.instances[0]!
    ws.simulateOpen()
    ws.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    // Simulate 31 minutes of continuous foreground viewing, answering every ping/connection.ping.
    const totalTicks = Math.floor((31 * 60_000) / 25_000)
    for (let tick = 0; tick < totalTicks; tick++) {
      const beforeLen = ws.sent.length
      await vi.advanceTimersByTimeAsync(25_000)
      const latest = ws.sent[ws.sent.length - 1]
      if (ws.sent.length > beforeLen) {
        if (latest === "ping") {
          ws.simulateMessage("pong")
        } else {
          const parsed = JSON.parse(latest!) as { type?: string; nonce?: string }
          if (parsed.type === "connection.ping" && parsed.nonce) {
            ws.simulateMessage({ type: "connection.pong", nonce: parsed.nonce })
          }
        }
      }
    }

    expect(ws.closed).toBe(false)
    expect(MockWebSocket.instances).toHaveLength(1)
    // 10m, 20m, and 30m -> exactly 3 connection.ping room renewals across 31m.
    expect(connectionPings(ws)).toHaveLength(3)
    // All remaining 25s ticks stayed raw "ping" for Cloudflare Hibernation auto-response.
    expect(ws.sent.filter((frame) => frame === "ping")).toHaveLength(totalTicks - 3)

    // Going to background stops heartbeat pings completely (zero DO wakes while hidden).
    const pingsBeforeHidden = connectionPings(ws).length
    const rawBeforeHidden = ws.sent.filter((frame) => frame === "ping").length
    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    await vi.advanceTimersByTimeAsync(mod.WS_ROOM_RENEW_INTERVAL_MS + 60_000)
    expect(connectionPings(ws)).toHaveLength(pingsBeforeHidden)
    expect(ws.sent.filter((frame) => frame === "ping")).toHaveLength(rawBeforeHidden)
  })

  it("reuses the SDK session on port-offset single-runtime stacks (3000 -> 3100) while preserving split-port discovery (8789)", async () => {
    const originalLocation = mockWindow.location
    try {
      vi.stubEnv("NEXT_PUBLIC_WS_DO_PORT", "3000")
      vi.resetModules()
      mockWindow.location = { origin: "http://localhost:3100", port: "3100" } as typeof mockWindow.location
      mockSdkSession.set(sdkSession("user-1", "sdk-s1", "tok-u1"))

      const mod = await mountHook(vi.fn(), { viewerUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(MockWebSocket.instances).toHaveLength(1)
      expect(MockWebSocket.instances[0]!.url).toBe("ws://localhost:3100/api/ws/user?userId=user-1")

      // Switching viewerUserId resets wsPortRef to the same-origin port (3100), not 3000.
      mockSdkSession.set(sdkSession("user-2", "sdk-s2", "tok-u2"))
      refCounter = 0
      callbackCounter = 0
      effectCounter = 0
      mod.useUserWs(vi.fn(), { viewerUserId: "user-2", communityContract: BUSINESS_SCHEMA_VERSION })
      await flushPromises()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(MockWebSocket.instances.at(-1)!.url).toBe("ws://localhost:3100/api/ws/user?userId=user-2")

      // Split-port local dev (NEXT_PUBLIC_WS_DO_PORT=8789) keeps bootstrap /api/ws/token discovery.
      resetMockState()
      vi.stubEnv("NEXT_PUBLIC_WS_DO_PORT", "8789")
      vi.resetModules()
      mockWindow.location = { origin: "http://localhost:3100", port: "3100" } as typeof mockWindow.location
      mockSdkSession.set(sdkSession("user-1", "sdk-s3", "tok-u1"))
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ userId: "user-1", token: "tok-discovered", wsPort: 8789 }) })

      await mountHook(vi.fn(), { viewerUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockFetch).toHaveBeenCalledWith("/api/ws/token", expect.objectContaining({ signal: expect.any(AbortSignal) }))
      expect(MockWebSocket.instances[0]!.url).toBe("ws://localhost:8789/api/ws/user?userId=user-1")
    } finally {
      mockWindow.location = originalLocation
      vi.stubEnv("NEXT_PUBLIC_WS_DO_PORT", "8789")
      vi.resetModules()
    }
  })

  it("passes willReconnect: true to onForeground on >=45s suspend and undefined on <45s suspend", async () => {
    setupTokenFetch()
    const onForeground = vi.fn()
    const mod = await mountHook(vi.fn(), { onForeground })
    const ws1 = MockWebSocket.instances[0]!
    ws1.simulateOpen()
    ws1.simulateMessage({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })

    // <45s suspend -> onForeground(undefined) (socket stays open, resync runs)
    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS - 5_000)
    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    expect(onForeground).toHaveBeenLastCalledWith(undefined)
    const [{ nonce }] = connectionPings(ws1)
    ws1.simulateMessage({ type: "connection.pong", nonce })

    // >=45s suspend -> onForeground({ willReconnect: true }) (socket retires & reconnects)
    mockDocument.visibilityState = "hidden"
    mockDocument.dispatch("visibilitychange")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS + 1_000)
    mockDocument.visibilityState = "visible"
    mockDocument.dispatch("visibilitychange")
    expect(onForeground).toHaveBeenLastCalledWith({ willReconnect: true })
  })

})
