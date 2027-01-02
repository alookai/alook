import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  communityBrowserEventBatchType,
  encodeCommunityBrowserEvent,
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  admitCommunityBrowserEventBatch,
  decodeCommunityBrowserEvent,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatchForContract,
  prepareCommunityDeliveryEvents,
  type CommunityWsEvent,
  type CommunityContract,
} from "@alook/shared"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED } from "@/lib/community/ws/ws-connection-types"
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
  closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = []
  sent: string[] = []

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }
  send(data: string) { this.sent.push(data) }
  close(code?: number, reason?: string) {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(`Invalid close code: ${code}`, "InvalidAccessError")
    }
    if (this.readyState === MockWebSocket.CLOSING || this.readyState === MockWebSocket.CLOSED) return
    this.closeCalls.push({ code, reason })
    this.closed = true
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "local detail", wasClean: true })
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
  authOk(...args: [communityContract?: number | undefined]) {
    const communityContract = args.length === 0 ? BUSINESS_SCHEMA_VERSION : args[0]
    this.simulateMessage({ type: "auth.ok", ...(communityContract === undefined ? {} : { communityContract }) })
  }
  authenticate(communityContract = BUSINESS_SCHEMA_VERSION) {
    this.simulateOpen()
    this.authOk(communityContract)
  }
  pong(nonce: string) {
    this.simulateMessage({ type: "connection.pong", nonce })
  }
}

vi.stubGlobal("WebSocket", MockWebSocket)

type MockEventListener = (event: { target: unknown; persisted: boolean }) => void

class MockEventTarget {
  listeners = new Map<string, Set<MockEventListener>>()
  addEventListener(type: string, listener: MockEventListener) {
    const set = this.listeners.get(type) ?? new Set<MockEventListener>()
    set.add(listener)
    this.listeners.set(type, set)
  }
  removeEventListener(type: string, listener: MockEventListener) {
    this.listeners.get(type)?.delete(listener)
  }
  dispatch(type: string, event: { target?: unknown; persisted?: boolean } = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ target: event.target ?? this, persisted: event.persisted ?? false })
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
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushPromises() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function replayEffects() {
  cleanupAllEffects()
  for (const effect of effectMemo.values()) {
    const cleanup = effect.setup()
    effect.cleanup = cleanup || undefined
    if (cleanup) effectCleanup = cleanup
  }
}

const tokenResponse = (userId = "user-1", token = "tok-123", extra?: Record<string, unknown>) =>
  ({ ok: true, json: () => Promise.resolve({ userId, token, ...extra }) }) as Response
const setupTokenFetch = () => { mockFetch.mockResolvedValue(tokenResponse()) }
const authFrame = (token = "tok-123", communityContract = BUSINESS_SCHEMA_VERSION, clientKind = "web") =>
  JSON.stringify({ type: "auth", token, communityContract, clientKind })
const CHECK_DAEMON_STATUS = JSON.stringify({ type: "check_daemon_status" })
const fetchedUrls = () => mockFetch.mock.calls.map(([url]) => url)
const rawPings = (ws: MockWebSocket) => ws.sent.filter((frame) => frame === "ping")
const dispatchPageShow = (persisted = false) => mockWindow.dispatch("pageshow", { persisted })
const dispatchWindowFocus = () => mockWindow.dispatch("focus", { target: mockWindow })
const cleanupAllEffects = () => {
  for (const effect of effectMemo.values()) effect.cleanup?.()
}

const testCleanups: Array<() => void> = []
const onTestCleanup = (fn: () => void) => {
  testCleanups.push(fn)
  return fn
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

function setVisibility(state: "hidden" | "visible") {
  mockDocument.visibilityState = state
  if (state === "visible") mockDocument.wasDiscarded = false
  mockDocument.dispatch("visibilitychange")
}

function dispatchHiddenToVisible() {
  setVisibility("hidden")
  setVisibility("visible")
}

function goOffline() {
  mockNavigator.onLine = false
  mockWindow.dispatch("offline")
}

function goOnline(times = 1) {
  mockNavigator.onLine = true
  for (let i = 0; i < times; i++) mockWindow.dispatch("online")
}

function dispatchForegroundStorm(includeVisibility = false) {
  dispatchWindowFocus()
  mockDocument.dispatch("resume")
  dispatchPageShow(true)
  mockWindow.dispatch("online")
  if (includeVisibility) mockDocument.dispatch("visibilitychange")
}

function findSentinelTick(intervalSpy: ReturnType<typeof vi.spyOn>, delayMs: number): () => void {
  const tick = intervalSpy.mock.calls.find((call: unknown[]) => call[1] === delayMs)?.[0]
  expect(tick).toBeTypeOf("function")
  return tick as () => void
}

function answerLatestPing(ws: MockWebSocket, expectedCount?: number): string {
  const pings = connectionPings(ws)
  if (expectedCount !== undefined) expect(pings).toHaveLength(expectedCount)
  const nonce = pings.at(-1)!.nonce
  ws.pong(nonce)
  return nonce
}

function expectSocketRetained(ws: MockWebSocket) {
  expect(ws.closed).toBe(false)
  expect(MockWebSocket.instances).toEqual([ws])
}

function expectImmediateReconnect(first: MockWebSocket) {
  expect(connectionPings(first)).toEqual([])
  expect(first.closed).toBe(true)
  expect(MockWebSocket.instances).toHaveLength(2)
}

function expectReplacedOnce(first: MockWebSocket, expectedFetches = 2) {
  expect(first.closed).toBe(true)
  expect(MockWebSocket.instances).toHaveLength(2)
  expect(mockFetch).toHaveBeenCalledTimes(expectedFetches)
}

async function dispatchVisibleResume(withOnline = true) {
  setVisibility("visible")
  mockWindow.dispatch("pageshow")
  if (withOnline) mockWindow.dispatch("online")
  await flushPromises()
}

function setupDeferredTokens() {
  const first = deferred<Response>()
  const second = deferred<Response>()
  mockFetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  return { first, second }
}

function installNativeLifecycleMock(
  config: { registrationId?: number; suspended?: boolean } | ((command: string) => Promise<unknown>) = {},
) {
  const listenImpl =
    typeof config === "function"
      ? config
      : async (command: string) =>
          command === "window_lifecycle_listen"
            ? { registrationId: config.registrationId ?? 1, suspended: config.suspended ?? false }
            : undefined
  const channels: Array<{ onmessage: (payload?: unknown) => void }> = []
  class Channel {
    onmessage: (payload?: unknown) => void = () => undefined
    constructor() { channels.push(this) }
  }
  const invoke = vi.fn(listenImpl)
  Object.assign(mockWindow, {
    __TAURI__: { core: { Channel, invoke } },
    __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
  })
  return { channels, invoke }
}

function resetHookCounters() {
  refCounter = 0
  callbackCounter = 0
  effectCounter = 0
}

function resetMockState() {
  vi.stubGlobal("WebSocket", MockWebSocket)
  MockWebSocket.instances = []
  mockFetch.mockReset()
  mockSdkSession.reset()
  effectCleanup = null
  refs = new Map()
  callbackMemo = new Map()
  effectMemo = new Map()
  resetHookCounters()
  latestHookResult = null

  mockDocument.visibilityState = "visible"
  mockNavigator.onLine = true
  mockDocument.reset()
  mockWindow.reset()
  Reflect.deleteProperty(mockWindow.location, "port")
  Reflect.deleteProperty(mockWindow, "__TAURI__")
  Reflect.deleteProperty(mockWindow, "__ALOOK_NATIVE_RUNTIME__")
}

describe("useUserWs", () => {
  beforeEach(() => {
    resetMockState()
    vi.useFakeTimers()
  })

  afterEach(() => {
    while (testCleanups.length > 0) testCleanups.pop()!()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  type WsMessageHandler = (
    msg: CommunityWsEvent,
    assertCurrent?: () => void,
    communityContract?: CommunityContract,
  ) => void | Promise<void>

  async function startHook(onMessage: WsMessageHandler = vi.fn(), options?: UseUserWsOptions) {
    const mod = await import("./use-user-ws")
    latestHookResult = mod.useUserWs(onMessage, options)
    return mod
  }

  async function mountHook(
    onMessage: Parameters<typeof startHook>[0] = vi.fn(),
    options?: UseUserWsOptions,
  ) {
    const mod = await startHook(onMessage, options)
    await flushPromises()
    return mod
  }

  async function mountConnected(
    options?: UseUserWsOptions,
    onMessage: Parameters<typeof startHook>[0] = vi.fn(),
  ) {
    setupTokenFetch()
    const mod = await mountHook(onMessage, options)
    return { mod, ws: MockWebSocket.instances[0]! }
  }

  async function mountOpen(
    options?: UseUserWsOptions,
    onMessage: Parameters<typeof startHook>[0] = vi.fn(),
  ) {
    const { mod, ws } = await mountConnected(options, onMessage)
    ws.simulateOpen()
    return { mod, ws }
  }

  async function mountAuthenticated(
    options?: UseUserWsOptions,
    onMessage: Parameters<typeof startHook>[0] = vi.fn(),
  ) {
    const { mod, ws } = await mountOpen(options, onMessage)
    ws.authOk()
    return { mod, ws }
  }

  async function mountWithSentinel() {
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    const { mod, ws } = await mountAuthenticated()
    const tick = findSentinelTick(intervalSpy, mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    return {
      mod,
      ws,
      fireGap: (ms = mod.WS_FOREGROUND_SUSPENSION_GAP_MS + 1) => {
        vi.setSystemTime(Date.now() + ms)
        tick()
      },
    }
  }

  async function triggerManualReconnect() {
    latestHookResult!.reconnectNow()
    await flushPromises()
    return MockWebSocket.instances.at(-1)
  }

  async function closeAndAdvanceReconnect(ws: MockWebSocket, delayMs = 2_000, code?: number, reason?: string) {
    ws.simulateClose(code, reason)
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(delayMs)
    await flushPromises()
    return MockWebSocket.instances.at(-1)!
  }

  async function advanceValidationTimeout(mod: Awaited<ReturnType<typeof startHook>>) {
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)
    await flushPromises()
  }

  async function mountSdkReconnectOpen() {
    mockSdkSession.set(sdkSession())
    const { ws: first } = await mountAuthenticated({ viewerUserId: "user-1" })
    const sdk = (await triggerManualReconnect())!
    sdk.simulateOpen()
    return { first, sdk }
  }

  async function expectCredentialSequenceStopped(
    expectedFetches: number,
    expectedSockets: number,
    expectedRefetchArgs?: unknown[],
  ) {
    mockDocument.dispatch("resume")
    mockWindow.dispatch("focus")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledTimes(expectedFetches)
    expect(MockWebSocket.instances).toHaveLength(expectedSockets)
    if (expectedRefetchArgs) {
      expect(mockSdkSession.refetch).toHaveBeenCalledExactlyOnceWith(...expectedRefetchArgs)
    }
  }

  it("keeps bootstrap port discovery and authenticates a current SDK reconnect without another HTTP request", async () => {
    mockSdkSession.set(sdkSession())
    mockFetch.mockResolvedValue(tokenResponse("user-1", "bootstrap-token", { wsPort: 9123 }))
    await mountHook(vi.fn(), { viewerUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION })
    const first = MockWebSocket.instances[0]!
    first.authenticate()
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(first.sent).toEqual([authFrame("bootstrap-token")])
    const replacement = (await triggerManualReconnect())!
    expect(replacement.url).toBe("ws://localhost:9123/api/ws/user?userId=user-1")
    replacement.simulateOpen()
    expect(replacement.sent).toEqual([authFrame("current-sdk-token")])
    replacement.authOk()
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  it("uses the confirmed SDK session for the first known socket route and recovers a server rejection", async () => {
    Object.assign(mockWindow.location, { port: "8789" })
    mockSdkSession.set(sdkSession())
    const { ws: first } = await mountOpen({ viewerUserId: "user-1" })
    expect(first.sent).toEqual([authFrame("current-sdk-token")])
    expect(mockFetch).not.toHaveBeenCalled()

    first.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchedUrls()).toEqual(["/api/ws/token?refresh=1"])
    const fallback = MockWebSocket.instances[1]!
    fallback.simulateOpen()
    expect(fallback.sent).toEqual([authFrame()])
  })

  it.each(["expired", "session-owner", "pending"] as const)("uses the token endpoint for a %s SDK session on first connect", async state => {
    Object.assign(mockWindow.location, { port: "8789" })
    const value = sdkSession()
    if (state === "expired") value.data!.session!.expiresAt = new Date(Date.now() - 1)
    if (state === "session-owner") value.data!.session!.userId = "user-2"
    if (state === "pending") value.isPending = true
    mockSdkSession.set(value)
    const { ws: first } = await mountOpen({ viewerUserId: "user-1" })
    expect(fetchedUrls()).toEqual(["/api/ws/token"])
    expect(first.sent).toEqual([authFrame()])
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
    oldOwnerSocket.authOk()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(authenticated).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("runs initial reconciliation only on the first accepted handshake", async () => {
    const initial = vi.fn()
    const reconnect = vi.fn()
    const { ws: first } = await mountOpen({ onInitialAuthenticated: initial, onReconnect: reconnect })
    expect(initial).not.toHaveBeenCalled()
    first.authOk()
    first.authOk()
    expect(initial).toHaveBeenCalledOnce()
    expect(reconnect).not.toHaveBeenCalled()

    ;(await triggerManualReconnect())!.authenticate()
    expect(initial).toHaveBeenCalledOnce()
    expect(reconnect).toHaveBeenCalledOnce()
  })

  it.each(["pending", "error", "missing", "missing-session", "empty-id", "session-owner", "expired", "invalid-expiry"])("falls back without admitting %s SDK credentials", async (state) => {
    mockSdkSession.set(sdkSession())
    await mountAuthenticated({ viewerUserId: "user-1" })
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
    expect(fetchedUrls()).toEqual(["/api/ws/token", "/api/ws/token"])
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
    await expectCredentialSequenceStopped(1, 0, [{ query: { disableCookieCache: true } }])
    await triggerManualReconnect()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockSdkSession.refetch).toHaveBeenCalledTimes(2)
  })

  it("makes one authoritative fallback for a rejected SDK session and stops a fresh rejection until explicit Retry", async () => {
    const { sdk } = await mountSdkReconnectOpen()
    sdk.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchedUrls()).toEqual(["/api/ws/token", "/api/ws/token?refresh=1"])
    const fallback = MockWebSocket.instances[2]!
    fallback.simulateOpen()
    fallback.simulateClose(1008, "Unauthorized", false)
    await expectCredentialSequenceStopped(2, 3)
    expect(mockSdkSession.refetch).toHaveBeenCalledOnce()
    await triggerManualReconnect()
    expect(fetchedUrls()).toEqual(["/api/ws/token", "/api/ws/token?refresh=1", "/api/ws/token?refresh=1"])
  })

  it("handles a public SDK refetch rejection while keeping the credential sequence stopped", async () => {
    mockSdkSession.set(sdkSession())
    mockSdkSession.refetch.mockRejectedValueOnce(new Error("fixture SDK refetch exception"))
    mockFetch.mockResolvedValue({ ok: false, status: 401 })
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    await expectCredentialSequenceStopped(1, 0, [{ query: { disableCookieCache: true } }])
  })

  it("does not repeat an authoritative read after a transient fallback failure", async () => {
    const { sdk } = await mountSdkReconnectOpen()
    mockFetch.mockRejectedValueOnce(new Error("fixture transport unavailable"))
    sdk.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(fetchedUrls()).toEqual(["/api/ws/token", "/api/ws/token?refresh=1", "/api/ws/token"])
  })

  it.each(["Unsupported community contract", "Invalid JSON", "Not authenticated"])("keeps protocol policy close %s out of credential refresh", async (reason) => {
    const { sdk } = await mountSdkReconnectOpen()
    sdk.simulateClose(1008, reason, false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).not.toHaveBeenCalled()
  })

  it("does not refresh credentials after a server contract frame even with an Unauthorized close", async () => {
    const { sdk } = await mountSdkReconnectOpen()
    sdk.simulateMessage({ type: "auth.error", error: "Unsupported community contract" })
    sdk.simulateClose(1008, "Unauthorized", false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockSdkSession.refetch).not.toHaveBeenCalled()
  })

  it("reconnects after an older service rejects the handshake without updating the page", async () => {
    mockSdkSession.set(sdkSession())
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    const authenticated = vi.fn()
    const received = vi.fn()
    const { ws: stale } = await mountOpen({ viewerUserId: "user-1", onAuthenticated: authenticated }, received)
    const close = vi.spyOn(stale, "close")
    stale.simulateMessage({
      type: "auth.error",
      error: "Unsupported community contract",
      communityContract: BUSINESS_SCHEMA_VERSION - 1,
    })
    expect(upgrade).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledExactlyOnceWith()
    expect(authenticated).not.toHaveBeenCalled()
    expect(received).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(fetchedUrls()).toEqual(["/api/ws/token", "/api/ws/token"])
    expect(mockSdkSession.refetch).not.toHaveBeenCalled()
    const current = MockWebSocket.instances[1]!
    current.authenticate()
    const event = encodeCommunityBrowserEvent(explicitMembership)
    if (!event.ok) throw new Error("Invalid current membership fixture")
    current.simulateMessage(event.envelope)
    expect(authenticated).toHaveBeenCalledOnce()
    expect(received).toHaveBeenCalledExactlyOnceWith(event.envelope, undefined, BUSINESS_SCHEMA_VERSION)
  })

  it("requests a page update when the service rejects the handshake with a newer schema", async () => {
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    const { ws } = await mountOpen()
    ws.simulateMessage({
      type: "auth.error",
      error: "Unsupported community contract",
      communityContract: BUSINESS_SCHEMA_VERSION + 1,
    })
    expect(upgrade).toHaveBeenCalledExactlyOnceWith(BUSINESS_SCHEMA_VERSION + 1)
    expect(ws.closed).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("requires protocol confirmation before a v2 batch reaches the callback", async () => {
    const callback = vi.fn()
    const { ws } = await mountOpen(undefined, callback)
    ws.authOk(undefined)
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
    const encoded = await encodeCommunityBrowserEventBatchForContract({
      operationId: await deriveCommunityDeliveryOperationId("current-protocol-regression"),
      prepared: prepared.prepared,
      contract: BUSINESS_SCHEMA_VERSION,
    })
    if (!encoded.ok) throw new Error("Invalid current fixture batch")
    expect((await admitCommunityBrowserEventBatch(encoded.batch)).ok).toBe(true)
    return encoded.batch
  }

  it.each([undefined, 1, 2, 3, 6, BUSINESS_SCHEMA_VERSION + 1])("retires missing or unsupported business confirmation %s before application admission", async contract => {
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    const callback = vi.fn()
    const authenticated = vi.fn()
    const { ws } = await mountOpen({ onAuthenticated: authenticated }, callback)
    ws.authOk(contract)
    ws.simulateMessage({ ...explicitMembership, schemaVersion: BUSINESS_SCHEMA_VERSION })
    ws.simulateMessage(await currentBatch([explicitMembership]))
    await flushPromises()
    expect(ws.closed).toBe(true)
    expect(authenticated).not.toHaveBeenCalled()
    expect(callback).not.toHaveBeenCalled()
    if (contract !== undefined && contract > BUSINESS_SCHEMA_VERSION) expect(upgrade).toHaveBeenCalledExactlyOnceWith(contract)
    else expect(upgrade).not.toHaveBeenCalled()
  })

  it("admits only the current encoded membership single and batch after current confirmation", async () => {
    const single = encodeCommunityBrowserEvent(explicitMembership)
    if (!single.ok) throw new Error("Invalid current membership fixture")
    const batch = await currentBatch([explicitMembership])
    expect(decodeCommunityBrowserEvent(legacyMembership).ok).toBe(false)
    const received: CommunityWsEvent[] = []
    const { ws } = await mountAuthenticated(undefined, message => { received.push(message) })
    ws.simulateMessage(single.envelope)
    ws.simulateMessage(batch)
    await vi.waitFor(() => expect(received).toEqual([single.envelope, batch]))
  })

  const resourceMessage: Extract<CommunityWsEvent, { type: "community:message.create" }> = {
    type: "community:message.create",
    profiles: [{ id: "user-1", name: "User", discriminator: "0042", avatar: null, avatarVersion: 4 }],
    channelId: "channel-1",
    serverId: "server-1",
    message: {
      id: "resource-message",
      channelId: "channel-1",
      seq: 1,
      type: "chat",
      authorId: "user-1",
      authorName: "User",
      authorAvatarVersion: 4,
      createdAt: "2026-10-11T00:00:00Z",
      content: "actual body",
      replyToId: null,
      clientNonce: null,
      attachments: [
        {
          id: "a1",
          name: "file",
          url: "/file",
          thumbnailUrl: null,
          contentType: null,
          sizeBytes: null,
          width: null,
          height: null,
        },
      ],
      embeds: [null, { unsupported: true }],
    },
  }

  async function resourceBatch() { return currentBatch([resourceMessage]) }

  async function mountResourceConnection() {
    setupTokenFetch()
    const received: CommunityWsEvent[] = []
    const callback = vi.fn(async (message: CommunityWsEvent, assertCurrent?: () => void, contract?: CommunityContract) => {
      expect(contract).toBe(BUSINESS_SCHEMA_VERSION)
      if (String(message.type) === communityBrowserEventBatchType()) {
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
    const { ws } = await mountOpen({ communityContract: BUSINESS_SCHEMA_VERSION, onAuthenticated }, callback)
    expect(ws.sent[0]).toBe(authFrame())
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
    ws.authOk()
    expect(onAuthenticated).toHaveBeenCalledOnce()
    ws.simulateMessage(single.envelope)
    ws.simulateMessage(batch)
    await vi.waitFor(() => expect(received).toEqual([resourceMessage, resourceMessage]))
    expect(callback).toHaveBeenLastCalledWith(batch, expect.any(Function), BUSINESS_SCHEMA_VERSION)
    expect(ws.closed).toBe(false)
  })

  it.each([1, 2, 3, 6])("retires an obsolete version %s batch on a current connection", async contract => {
    const { ws, callback } = await mountResourceConnection()
    ws.authOk()
    const batch = await resourceBatch()
    ws.simulateMessage({ ...batch, type: `community:events.batch.v${contract}`, schemaVersion: contract })
    await flushPromises()
    expect(callback).not.toHaveBeenCalled()
    expect(ws.closed).toBe(true)
  })

  it("rejects a weak current resource in the actual decoder and retains current resource delivery", async () => {
    const { ws, received } = await mountResourceConnection()
    ws.authOk()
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

  async function mountGatedAdmission(gateOnAll: boolean) {
    const gate = deferred<void>()
    const received: string[] = []
    const { ws } = await mountAuthenticated(undefined, async (message, assertCurrent) => {
      if (gateOnAll || String(message.type) === communityBrowserEventBatchType()) await gate.promise
      assertCurrent?.()
      received.push(message.type)
    })
    ws.simulateMessage(await resourceBatch())
    ws.simulateMessage({ type: "runtime.status", status: "online" })
    await flushPromises()
    return { gate, received, ws }
  }

  it("preserves frame order behind asynchronous current admission", async () => {
    const { gate, received } = await mountGatedAdmission(false)
    expect(received).toEqual([])
    gate.resolve()
    await flushPromises()
    await vi.waitFor(() => expect(received).toEqual([communityBrowserEventBatchType(), "runtime.status"]))
  })

  it("retires an in-flight admission and queued frames with their original socket", async () => {
    const { gate, received } = await mountGatedAdmission(true)
    goOffline()
    gate.resolve()
    await flushPromises()
    expect(received).toEqual([])
  })

  it("closes with a valid RFC 6455 client 4xxx code and schedules reconnect when community admission overloads", async () => {
    const gate = deferred<void>()
    const phases: string[] = []
    const onDisconnect = vi.fn()
    const { ws } = await mountAuthenticated(
      {
        onDisconnect,
        onConnectionStateChange: (phase) => { phases.push(phase) },
      },
      async () => { await gate.promise },
    )
    const batch = await resourceBatch()
    ws.simulateMessage(batch)
    for (let i = 0; i < 31; i += 1) {
      ws.simulateMessage({ type: "runtime.status", status: "online" })
    }
    expect(ws.closed).toBe(false)
    expect(ws.closeCalls).toEqual([])

    // 33rd queued frame hits pendingAdmissions >= 32 and must close with a browser-legal code.
    expect(() => ws.simulateMessage({ type: "runtime.status", status: "online" })).not.toThrow()
    expect(ws.closed).toBe(true)
    expect(ws.closeCalls).toEqual([{
      code: WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED,
      reason: "Community admission overloaded",
    }])
    const closeCode = ws.closeCalls[0]!.code!
    expect(closeCode === 1000 || (closeCode >= 3000 && closeCode <= 4999)).toBe(true)
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(phases.at(-1)).toBe("reconnecting")

    // Reconnect backoff must proceed normally (not treated as permanent/auth rejection).
    await vi.advanceTimersByTimeAsync(1_500)
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(2)
    MockWebSocket.instances[1]!.authenticate()
    expect(phases.at(-1)).toBe("authenticated")
    gate.resolve()
    await flushPromises()
  })

  it("connect memo is stable — changing onMessage does NOT create a new connect reference", async () => {
    setupTokenFetch()
    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const mod = await import("./use-user-ws")

    resetMockState()
    setupTokenFetch()
    resetHookCounters()
    mod.useUserWs(cb1)
    const firstCallbackId = Array.from(callbackMemo.keys()).find(k => k.startsWith("cb-"))
    const firstConnect = callbackMemo.get(firstCallbackId!)?.fn

    resetHookCounters()
    mod.useUserWs(cb2)
    const secondConnect = callbackMemo.get(firstCallbackId!)?.fn
    expect(firstConnect).toBe(secondConnect)
  })

  it("auth.ok sends no legacy daemon-status request", async () => {
    const onMsg = vi.fn()
    const { ws } = await mountAuthenticated(undefined, onMsg)
    expect(ws.sent).toEqual([authFrame()])
    expect(onMsg).not.toHaveBeenCalled()
  })

  it("uses the web websocket route with the token response's local port", async () => {
    mockFetch.mockResolvedValue(tokenResponse("user-1", "tok-123", { wsPort: 3000 }))
    await mountHook()
    expect(MockWebSocket.instances[0]?.url).toBe("ws://localhost:3000/api/ws/user?userId=user-1")
  })

  it("opens the access gate only after auth.ok", async () => {
    const onMessage = vi.fn()
    const onAuthenticated = vi.fn()
    const { ws } = await mountOpen({ onAuthenticated }, onMessage)
    ws.pong("preauth_nonce")
    ws.simulateMessage({ type: "task.updated", taskId: "preauth" })
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(onMessage).not.toHaveBeenCalled()

    ws.authOk()
    expect(onAuthenticated).toHaveBeenCalledTimes(1)
  })

  it("does not reopen access when a stale socket delivers auth.ok after cleanup", async () => {
    const onAuthenticated = vi.fn()
    const { ws } = await mountOpen({ onAuthenticated })
    effectCleanup?.()
    ws.authOk()
    expect(onAuthenticated).not.toHaveBeenCalled()
  })

  it("effect cleanup nullifies wsRef.current and calls .close() — subsequent onclose skips reconnect", async () => {
    const { ws } = await mountConnected()
    expect(ws).toBeDefined()
    effectCleanup?.()
    expect(ws.closed).toBe(true)

    const instanceCountBefore = MockWebSocket.instances.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(MockWebSocket.instances.length).toBe(instanceCountBefore)
  })

  it("onMessageRef.current is updated — ws.onmessage dispatches to latest callback", async () => {
    const cb1 = vi.fn()
    const { ws } = await mountAuthenticated(undefined, cb1)

    ws.simulateMessage({ type: "test", data: "hello" })
    expect(cb1).toHaveBeenCalledWith({ type: "test", data: "hello" }, undefined, BUSINESS_SCHEMA_VERSION)

    const onMessageRef = Array.from(refs.values()).find(r => typeof r.current === "function")
    const cb2 = vi.fn()
    if (onMessageRef) onMessageRef.current = cb2

    ws.simulateMessage({ type: "test", data: "world" })
    expect(cb2).toHaveBeenCalledWith({ type: "test", data: "world" }, undefined, BUSINESS_SCHEMA_VERSION)
    expect(cb1).toHaveBeenCalledTimes(1)
  })

  it("server-initiated close (ws IS current) still triggers reconnect with backoff", async () => {
    const { ws } = await mountOpen()
    const instancesBefore = MockWebSocket.instances.length

    ws.onclose?.()
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2000)
    expect(MockWebSocket.instances.length).toBeGreaterThan(instancesBefore)
  })

  it("publishes reconnecting, authenticated, and suspended lifecycle phases", async () => {
    const onConnectionStateChange = vi.fn()
    const { ws } = await mountConnected({ onConnectionStateChange })

    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
    ws.authenticate()
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("authenticated")

    mockDocument.visibilityState = "hidden"
    ws.simulateClose()
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
  })

  it("ignores stale lifecycle events after a replacement authenticates", async () => {
    const onConnectionStateChange = vi.fn()
    const { ws: first } = await mountAuthenticated({ onConnectionStateChange })
    ;(await closeAndAdvanceReconnect(first)).authenticate()
    onConnectionStateChange.mockClear()

    first.simulateClose()
    first.authOk()
    expect(onConnectionStateChange).not.toHaveBeenCalled()
  })

  async function mountColdStartSilent(expectedPhase: string, afterMount?: () => void) {
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), { onConnectionStateChange })
    afterMount?.()
    expect(onConnectionStateChange).toHaveBeenLastCalledWith(expectedPhase)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toEqual([])
    return onConnectionStateChange
  }

  it("publishes suspended without fetching during a hidden cold start and resumes once visible", async () => {
    mockDocument.visibilityState = "hidden"
    const onConnectionStateChange = await mountColdStartSilent("suspended")

    mockDocument.dispatch("visibilitychange")
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    expect(mockFetch).not.toHaveBeenCalled()

    setVisibility("visible")
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("keeps a hidden socketless page suspended when it goes offline", async () => {
    mockDocument.visibilityState = "hidden"
    await mountColdStartSilent("suspended", goOffline)
  })

  it("publishes offline without fetching during a visible offline cold start", async () => {
    mockNavigator.onLine = false
    await mountColdStartSilent("offline")
  })

  it("manual reconnect retires the current socket and starts exactly one fresh generation", async () => {
    const onAuthenticated = vi.fn()
    const { ws: first } = await mountAuthenticated({ onAuthenticated })
    expect(onAuthenticated).toHaveBeenCalledOnce()

    const replacement = (await triggerManualReconnect())!
    expect(first.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    first.authOk()
    expect(onAuthenticated).toHaveBeenCalledOnce()

    replacement.authenticate()
    expect(onAuthenticated).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("manual Retry replaces a connecting online recovery and fences its late authentication", async () => {
    const onAuthenticated = vi.fn()
    const { ws: first } = await mountAuthenticated({ onAuthenticated })

    goOffline()
    first.simulateClose()
    goOnline()
    await flushPromises()
    const automatic = MockWebSocket.instances[1]!
    expect(automatic.readyState).toBe(MockWebSocket.CONNECTING)

    const manual = (await triggerManualReconnect())!
    expect(automatic.closed).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(MockWebSocket.instances).toHaveLength(3)
    automatic.authenticate()
    expect(onAuthenticated).toHaveBeenCalledOnce()
    manual.authenticate()
    expect(onAuthenticated).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(MockWebSocket.instances).toHaveLength(3)
    expect(manual.closed).toBe(false)
  })

  it("manual reconnect invalidates an older pending token before it can create a socket", async () => {
    const { first, second } = setupDeferredTokens()

    await mountHook()
    latestHookResult!.reconnectNow()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    first.resolve(tokenResponse("stale-user", "stale-token"))
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(0)

    second.resolve(tokenResponse("latest-user", "latest-token"))
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0]?.url).toContain("latest-user")
  })

  it("manual reconnect clears a scheduled automatic retry before opening one replacement", async () => {
    const { ws: first } = await mountOpen()
    first.simulateClose()

    await triggerManualReconnect()
    expect(MockWebSocket.instances).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("manual reconnect while hidden invalidates the generation and remains suspended", async () => {
    const onConnectionStateChange = vi.fn()
    const { ws: first } = await mountAuthenticated({ onConnectionStateChange })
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

    await startHook()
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

    await mountHook(vi.fn(), { onConnectionStateChange })

    expect(onConnectionStateChange).toHaveBeenCalledWith("reconnecting")
    expect(mockFetch).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toEqual([])
  })

  it("drops a token body that resolves after navigator becomes offline", async () => {
    const body = deferred<{ userId: string; token: string }>()
    mockFetch.mockResolvedValue({ ok: true, json: () => body.promise } as Response)
    await mountHook()
    expect(mockFetch).toHaveBeenCalledOnce()

    mockNavigator.onLine = false
    body.resolve({ userId: "stale-user", token: "stale-token" })
    await flushPromises()

    expect(MockWebSocket.instances).toEqual([])
  })

  it("does not run a scheduled retry if navigator becomes offline before it fires", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network unavailable"))
    await mountHook()

    mockNavigator.onLine = false
    await vi.advanceTimersByTimeAsync(1_000)

    expect(mockFetch).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toEqual([])
  })

  it("retries a WebSocket constructor failure at the scheduled deadline", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    let attempts = 0
    class ThrowingWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      constructor(_url: string) {
        attempts += 1
        throw new Error("constructor failed")
      }
    }
    vi.stubGlobal("WebSocket", ThrowingWebSocket)
    setupTokenFetch()
    await mountHook()
    expect(attempts).toBe(1)
    expect(mockFetch).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(499)
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempts).toBe(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it("closes without authenticating if navigator becomes offline before open", async () => {
    const { ws } = await mountConnected()
    mockNavigator.onLine = false
    ws.simulateOpen()

    expect(ws.closed).toBe(true)
    expect(ws.sent).toEqual([])
  })

  it("reports an auth transport failure when the auth frame send throws", async () => {
    const { ws } = await mountConnected()
    ws.send = vi.fn(() => { throw new Error("auth send failed") })

    ws.simulateOpen()

    expect(ws.closed).toBe(true)
  })

  it("uses offline as a hard gate for pending tokens, retries, and manual recovery", async () => {
    const firstTokenResponse = deferred<Response>()
    mockFetch
      .mockReturnValueOnce(firstTokenResponse.promise)
      .mockResolvedValue(tokenResponse("online-user", "online-token"))

    await mountHook()
    const firstSignal = (mockFetch.mock.calls[0]?.[1] as RequestInit).signal

    goOffline()
    latestHookResult!.reconnectNow()
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    await vi.advanceTimersByTimeAsync(60_000)

    expect(firstSignal?.aborted).toBe(true)
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toEqual([])

    firstTokenResponse.resolve(tokenResponse("stale-user", "stale-token"))
    await flushPromises()
    expect(MockWebSocket.instances).toEqual([])

    goOnline(2)
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0]?.url).toContain("online-user")
  })

  it("keeps an authenticated socket silent offline and validates it once online", async () => {
    const { ws } = await mountAuthenticated()
    const fetchCount = mockFetch.mock.calls.length

    goOffline()
    const offlineFrameCount = ws.sent.length
    latestHookResult!.send({ type: "community:typing.start", channelId: "ch_1" })
    latestHookResult!.reconnectNow()
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(ws.closed).toBe(false)
    expect(ws.sent).toHaveLength(offlineFrameCount)
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)

    goOnline(2)
    dispatchWindowFocus()

    expect(connectionPings(ws)).toHaveLength(1)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
  })

  it("reconciles one offline event gap after exact retained-socket validation", async () => {
    const onMessage = vi.fn()
    const onReconnect = vi.fn()
    const { ws } = await mountAuthenticated({ onReconnect }, onMessage)

    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"))
    goOffline()
    ws.simulateMessage({ type: "task.updated", taskId: "missed-offline" })
    expect(onMessage).not.toHaveBeenCalled()

    vi.setSystemTime(new Date("2026-09-12T00:00:02.500Z"))
    goOnline()
    const nonce = answerLatestPing(ws, 1)

    expect(onReconnect).toHaveBeenCalledOnce()
    expect(onReconnect).toHaveBeenCalledWith({ reconnectDurationMs: 2_500 })

    ws.pong(nonce)
    dispatchWindowFocus()
    const nextNonce = connectionPings(ws).at(-1)!.nonce
    expect(nextNonce).not.toBe(nonce)
    ws.pong(nonce)
    ws.pong(nextNonce)
    expect(onReconnect).toHaveBeenCalledOnce()
  })

  it("defers offline gap reconciliation to replacement auth after validation failure", async () => {
    const onReconnect = vi.fn()
    const { mod, ws: first } = await mountAuthenticated({ onReconnect })

    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"))
    goOffline()
    vi.setSystemTime(new Date("2026-09-12T00:00:01.000Z"))
    goOnline()
    const [{ nonce }] = connectionPings(first)

    await advanceValidationTimeout(mod)
    expect(first.closed).toBe(true)
    expect(onReconnect).not.toHaveBeenCalled()

    first.pong(nonce)
    const replacement = MockWebSocket.instances.at(-1)!
    expect(replacement).not.toBe(first)
    replacement.authenticate()
    replacement.authOk()

    expect(onReconnect).toHaveBeenCalledOnce()
    expect(onReconnect).toHaveBeenCalledWith({
      reconnectDurationMs: 1_000 + mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS,
    })
  })

  it("applies offline cleanup after send observes the browser offline before the event", async () => {
    const onConnectionStateChange = vi.fn()
    const { ws } = await mountAuthenticated({ onConnectionStateChange })
    const authenticatedTimerCount = vi.getTimerCount()
    const sentCount = ws.sent.length

    mockNavigator.onLine = false
    latestHookResult!.send({ type: "community:typing.start", channelId: "ch_1" })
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
    const onConnectionStateChange = vi.fn()
    const { ws } = await mountAuthenticated({ onConnectionStateChange })
    const fetchCount = mockFetch.mock.calls.length

    goOffline()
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

    await mountHook(vi.fn(), { onConnectionStateChange })
    goOffline()
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")

    setVisibility("visible")
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("offline")
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("retires an open pre-auth socket offline and ignores every late frame", async () => {
    const onAuthenticated = vi.fn()
    const { ws: first } = await mountOpen({ onAuthenticated })
    expect(first.sent).toContain(authFrame())

    goOffline()
    first.authOk()
    first.simulateMessage({ type: "task.updated", taskId: "stale" })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(first.closed).toBe(true)
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(mockFetch).toHaveBeenCalledOnce()

    goOnline(2)
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("cancels a scheduled retry offline and starts one replacement online", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network unavailable"))
    await mountHook()

    goOffline()
    latestHookResult!.reconnectNow()
    dispatchWindowFocus()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledOnce()

    setupTokenFetch()
    goOnline(2)
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("suppresses reconnect while hidden and reconnects immediately when visible", async () => {
    const { ws: first } = await mountAuthenticated()

    setVisibility("hidden")
    first.simulateClose()
    const fetchesWhileHidden = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch).toHaveBeenCalledTimes(fetchesWhileHidden)

    setVisibility("visible")
    await flushPromises()

    expect(mockFetch.mock.calls.length).toBe(fetchesWhileHidden + 1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("defers heartbeat startup when the authentication callback hides the page and restores it after foreground validation", async () => {
    const interval = vi.spyOn(globalThis, "setInterval")
    const { ws } = await mountOpen({ onAuthenticated: () => setVisibility("hidden") })
    interval.mockClear()
    ws.authOk()
    expect(interval.mock.calls.filter(([, delay]) => delay === 15_000 || delay === 5_000)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(ws.sent).not.toContain("ping")
    expect(ws.closed).toBe(false)
    setVisibility("visible")
    answerLatestPing(ws, 1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(rawPings(ws)).toHaveLength(1)
    expect(MockWebSocket.instances).toEqual([ws])
  })

  it("parks an authenticated hidden socket without heartbeat or reconnect work", async () => {
    const onConnectionStateChange = vi.fn()
    const { ws } = await mountAuthenticated({ onConnectionStateChange })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(rawPings(ws)).toHaveLength(1)

    setVisibility("hidden")
    const hiddenFrameCount = ws.sent.length
    const hiddenFetchCount = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)

    expect(ws.sent).toHaveLength(hiddenFrameCount)
    expect(mockFetch).toHaveBeenCalledTimes(hiddenFetchCount)
    expectSocketRetained(ws)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")

    await dispatchVisibleResume()
    expectImmediateReconnect(ws)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
  })

  it("does not recover for initial pageshow or element focus", async () => {
    const { ws } = await mountAuthenticated()
    const fetchCount = mockFetch.mock.calls.length

    dispatchPageShow(false)
    mockWindow.dispatch("focus", { target: { tagName: "INPUT" } })
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expect(MockWebSocket.instances).toEqual([ws])
    expect(connectionPings(ws)).toEqual([])
  })

  it("validates once for page-level focus and coalesces the foreground event storm", async () => {
    const { mod, ws } = await mountAuthenticated()
    const fetchCount = mockFetch.mock.calls.length

    dispatchForegroundStorm(true)

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    answerLatestPing(ws, 1)
    await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS + 1)
    expectSocketRetained(ws)
  })

  it("replaces expired CONNECTING and CLOSING sockets with bounded ready-state telemetry", async () => {
    const { mod, ws: connecting } = await mountConnected()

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
    const { ws } = await mountAuthenticated()

    ws.readyState = MockWebSocket.CLOSING
    dispatchWindowFocus()
    await flushPromises()

    expect(MockWebSocket.instances).toHaveLength(2)
    ws.simulateClose(1006, "private remote detail", false)
  })

  it("clears a pending reconnect when the page becomes hidden", async () => {
    const { ws } = await mountAuthenticated()
    ws.simulateClose()

    setVisibility("hidden")
    const fetchCount = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expect(MockWebSocket.instances).toEqual([ws])
  })

  it("clears a pending reconnect before an immediate foreground replacement", async () => {
    const { ws: first } = await mountAuthenticated()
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
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const { mod, ws: first } = await mountAuthenticated({ onDisconnect, onReconnect })

    setVisibility("hidden")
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
    dispatchForegroundStorm()
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(replacementFetchCount)
    expect(MockWebSocket.instances).toEqual([first, replacement])
    expect(replacement.closed).toBe(false)
    replacement.authOk()
    expect(onReconnect).toHaveBeenCalledOnce()
  })

  it("recovers a focus-only zombie OPEN without close or error", async () => {
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const { mod, ws: first } = await mountAuthenticated({ onDisconnect, onReconnect })

    dispatchWindowFocus()
    const [{ nonce }] = connectionPings(first)
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    mockWindow.dispatch("online")
    expect(connectionPings(first)).toEqual([{ type: "connection.ping", nonce }])

    await advanceValidationTimeout(mod)

    expectReplacedOnce(first)
    expect(onDisconnect).toHaveBeenCalledOnce()

    MockWebSocket.instances[1]!.authenticate()
    expect(onReconnect).toHaveBeenCalledOnce()

    first.pong(nonce)
    first.authOk()
    first.simulateClose()
    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("uses a wall-clock gap as a local visible sentinel without ordinary polling", async () => {
    const { mod, ws, fireGap } = await mountWithSentinel()
    const fetchCount = mockFetch.mock.calls.length

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    expect(connectionPings(ws)).toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)

    fireGap()

    expect(connectionPings(ws)).toHaveLength(1)
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
  })

  it("keeps sentinel work local while hidden and clears it on cleanup", async () => {
    const { mod, ws, fireGap } = await mountWithSentinel()

    setVisibility("hidden")
    const hiddenFetchCount = mockFetch.mock.calls.length
    const hiddenFrameCount = ws.sent.length
    fireGap()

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
  })

  it("retires a CONNECTING socket hidden transition and ignores its late open", async () => {
    const onConnectionStateChange = vi.fn()
    const { ws: first } = await mountConnected({ onConnectionStateChange })

    setVisibility("hidden")
    expect(first.closed).toBe(true)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")

    first.simulateOpen()
    expect(first.sent).toEqual([])

    await dispatchVisibleResume()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("retires an OPEN pre-auth socket hidden transition and ignores late auth.ok", async () => {
    const onAuthenticated = vi.fn()
    const { ws: first } = await mountOpen({ onAuthenticated })
    expect(first.sent).toContain(authFrame())

    setVisibility("hidden")
    expect(first.closed).toBe(true)

    first.authOk()
    expect(onAuthenticated).not.toHaveBeenCalled()

    await dispatchVisibleResume(false)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("keeps an OPEN pre-auth event storm inside the original auth deadline", async () => {
    const { mod, ws: first } = await mountOpen()
    const fetchCount = mockFetch.mock.calls.length

    await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS - 1)
    dispatchForegroundStorm(true)
    await flushPromises()

    expectSocketRetained(first)
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)

    await vi.advanceTimersByTimeAsync(1)
    expect(first.closed).toBe(true)

    await vi.advanceTimersByTimeAsync(2_000)
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledTimes(fetchCount + 1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("coalesces foreground signals into one exact-nonce validation on the retained socket", async () => {
    const onConnectionStateChange = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onConnectionStateChange })
    const fetchCount = mockFetch.mock.calls.length
    onConnectionStateChange.mockClear()

    setVisibility("hidden")
    await dispatchVisibleResume()

    expect(mockFetch).toHaveBeenCalledTimes(fetchCount)
    expectSocketRetained(ws)
    expect(onConnectionStateChange).not.toHaveBeenCalledWith("reconnecting")

    answerLatestPing(ws, 1)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("authenticated")

    await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS + 1)
    expectSocketRetained(ws)
  })

  it("repairs on actual recovery while ordinary focus only shares connection validation", async () => {
    const dataWork = deferred<void>()
    const onForeground = vi.fn(() => dataWork.promise)
    const onReconnect = vi.fn()
    const { ws } = await mountAuthenticated({ onForeground, onReconnect })

    dispatchHiddenToVisible()
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)
    expect(onReconnect).not.toHaveBeenCalled()
    dispatchWindowFocus()
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    expect(onForeground).toHaveBeenCalledOnce()

    answerLatestPing(ws, 1)
    expectSocketRetained(ws)
    expect(onReconnect).not.toHaveBeenCalled()
    dataWork.resolve()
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
    token.resolve(tokenResponse("user-1", "test-token"))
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
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const onForeground = vi.fn(() => { throw new Error("data unavailable") })
    const { ws } = await mountAuthenticated({ onForeground })
    setVisibility("hidden")
    dispatchWindowFocus()
    expect(onForeground).not.toHaveBeenCalled()
    goOffline()
    setVisibility("visible")
    expect(onForeground).not.toHaveBeenCalled()
    goOnline()
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith("[ws] lifecycle callback threw", { callback: "foreground" })
  })

  it("coalesces an offline-online signal pair while foreground validation is pending", async () => {
    const { ws } = await mountAuthenticated()

    dispatchHiddenToVisible()
    expect(connectionPings(ws)).toHaveLength(1)

    mockWindow.dispatch("offline")
    mockWindow.dispatch("online")

    expect(connectionPings(ws)).toHaveLength(2)
    expect(connectionPings(ws)[1]?.nonce).not.toBe(connectionPings(ws)[0]?.nonce)
  })

  it("keeps a cleared foreground validation timer inert", async () => {
    const { mod, ws } = await mountAuthenticated()
    const timerSpy = vi.spyOn(globalThis, "setTimeout")

    dispatchHiddenToVisible()
    const timeout = timerSpy.mock.calls.find(([, delay]) => delay === mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)?.[0]
    expect(timeout).toBeTypeOf("function")

    answerLatestPing(ws, 1)
    ;(timeout as () => void)()

    expectSocketRetained(ws)
  })

  it("does not restart an old heartbeat after a reentrant validation lifecycle reconnect", async () => {
    let reconnectOnValidation = false
    const onConnectionStateChange = vi.fn((phase: string) => {
      if (reconnectOnValidation && phase === "authenticated") latestHookResult?.reconnectNow()
    })
    const { ws } = await mountAuthenticated({ onConnectionStateChange })

    dispatchHiddenToVisible()
    reconnectOnValidation = true
    answerLatestPing(ws, 1)
    await flushPromises()

    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(ws.sent).not.toContain("ping")
  })

  it("fails foreground validation once when its control-frame send throws", async () => {
    const onDisconnect = vi.fn()
    const { ws } = await mountConnected({ onDisconnect })
    const send = ws.send.bind(ws)
    ws.send = vi.fn((data: string) => {
      if (data.includes('"type":"connection.ping"')) throw new Error("socket send failed")
      send(data)
    })
    ws.authenticate()

    dispatchHiddenToVisible()
    await vi.advanceTimersByTimeAsync(1_000)
    await flushPromises()

    expect(onDisconnect).toHaveBeenCalledOnce()
    expectReplacedOnce(ws)
  })

  it("does not accept raw, mismatched, or queued previous validation pong as foreground proof", async () => {
    const onDisconnect = vi.fn()
    const onConnectionStateChange = vi.fn()
    const { mod, ws: first } = await mountAuthenticated({ onConnectionStateChange, onDisconnect })
    onConnectionStateChange.mockClear()

    dispatchHiddenToVisible()
    const [{ nonce }] = connectionPings(first)
    first.simulateRawMessage("pong")
    first.pong("previous_nonce")
    first.pong(`${nonce}_wrong`)

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS - 1)
    expect(onDisconnect).not.toHaveBeenCalled()
    expect(onConnectionStateChange).not.toHaveBeenCalledWith("reconnecting")
    expect(first.closed).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    mockWindow.dispatch("pageshow")
    await flushPromises()

    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expectReplacedOnce(first)
    expect(onConnectionStateChange).toHaveBeenCalledWith("reconnecting")
    expect(onConnectionStateChange.mock.calls.filter(([phase]) => phase === "reconnecting")).toHaveLength(1)

    first.pong(nonce)
    first.authOk()
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("requires a new nonce after hidden and ignores the queued pre-hide response", async () => {
    const onDisconnect = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onDisconnect })

    dispatchHiddenToVisible()
    const firstNonce = connectionPings(ws).at(-1)!.nonce
    dispatchHiddenToVisible()
    mockWindow.dispatch("pageshow")
    mockWindow.dispatch("online")
    const pings = connectionPings(ws)
    expect(pings).toHaveLength(2)
    const secondNonce = pings.at(-1)!.nonce
    expect(secondNonce).not.toBe(firstNonce)

    ws.pong(firstNonce)
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS - 1)
    expect(onDisconnect).not.toHaveBeenCalled()

    ws.pong(secondNonce)
    await vi.advanceTimersByTimeAsync(2)
    expect(onDisconnect).not.toHaveBeenCalled()
    expectSocketRetained(ws)
  })

  it("coalesces visible, pageshow, and online while one replacement token request is pending", async () => {
    const { ws: first } = await mountAuthenticated()

    setVisibility("hidden")
    first.simulateClose()

    const replacement = deferred<Response>()
    mockFetch.mockReturnValueOnce(replacement.promise)
    setVisibility("visible")
    mockWindow.dispatch("pageshow")
    mockWindow.dispatch("online")

    expect(mockFetch).toHaveBeenCalledTimes(2)
    replacement.resolve(tokenResponse("user-1", "tok-456"))
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("lets an exact response queued first at the deadline win without a reconnect", async () => {
    const { mod, ws } = await mountAuthenticated()
    dispatchHiddenToVisible()

    vi.setSystemTime(Date.now() + mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)
    answerLatestPing(ws, 1)
    await vi.runOnlyPendingTimersAsync()

    expectSocketRetained(ws)
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  it("lets the deadline queued first retire once and makes the exact late response inert", async () => {
    const onDisconnect = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onDisconnect })
    dispatchHiddenToVisible()
    const [{ nonce }] = connectionPings(ws)

    await advanceValidationTimeout(mod)
    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)

    ws.pong(nonce)
    ws.simulateClose()
    ws.simulateError()
    await vi.advanceTimersByTimeAsync(mod.WS_RECONNECT_CONNECT_TIMEOUT_MS - 1)

    expect(onDisconnect).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it("recovers once online after validation observes offline before the offline event", async () => {
    const onConnectionStateChange = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onConnectionStateChange })
    dispatchWindowFocus()
    expect(connectionPings(ws)).toHaveLength(1)

    mockNavigator.onLine = false
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS)

    expect(ws.closed).toBe(true)
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
    expect(mockFetch).toHaveBeenCalledOnce()

    setupTokenFetch()
    goOnline(2)
    await flushPromises()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("treats error as non-authoritative and lets current close start one validation failure chain", async () => {
    const onConnectionStateChange = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onConnectionStateChange })
    onConnectionStateChange.mockClear()
    dispatchHiddenToVisible()

    ws.simulateError()
    ws.simulateError()
    expect(MockWebSocket.instances).toEqual([ws])
    expect(onConnectionStateChange).not.toHaveBeenCalledWith("reconnecting")

    ws.simulateClose()
    await flushPromises()
    expectReplacedOnce(ws)
    expect(onConnectionStateChange.mock.calls.filter(([phase]) => phase === "reconnecting")).toHaveLength(1)

    ws.simulateClose()
    ws.simulateError()
    await vi.advanceTimersByTimeAsync(mod.WS_RECONNECT_CONNECT_TIMEOUT_MS - 1)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it("uses full jitter, preserves the failure window across manual retries, and resets on auth.ok", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    mockFetch.mockRejectedValue(new Error("network error"))
    await mountHook()
    expect(mockFetch).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(499)
    expect(mockFetch).toHaveBeenCalledOnce()
    await triggerManualReconnect()
    expect(mockFetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(999)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(3)

    setupTokenFetch()
    const ws = (await triggerManualReconnect())!
    ws.authenticate()
    ws.simulateClose()
    const authenticatedCalls = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(499)
    expect(mockFetch).toHaveBeenCalledTimes(authenticatedCalls)
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(authenticatedCalls + 1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it("failed connect (fetch rejects) retries with backoff and cleanup prevents further reconnects", async () => {
    mockFetch.mockRejectedValue(new Error("network error"))
    await startHook()
    await vi.advanceTimersByTimeAsync(2000)

    expect(MockWebSocket.instances.length).toBe(0)
    expect(mockFetch.mock.calls.length).toBeGreaterThan(1)
    expect(() => effectCleanup?.()).not.toThrow()

    const callsAfterCleanup = mockFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockFetch.mock.calls.length).toBe(callsAfterCleanup)
  })

  it("send() delivers message when WS is open", async () => {
    const { ws } = await mountOpen()
    latestHookResult!.send({ type: "connection.ping", nonce: "manual-ping" })
    expect(ws.sent).toContain(JSON.stringify({ type: "connection.ping", nonce: "manual-ping" }))
  })

  it("send() is a no-op when WS is not connected", async () => {
    mockFetch.mockRejectedValue(new Error("network error"))
    await startHook()
    await vi.advanceTimersByTimeAsync(100)

    expect(() => latestHookResult!.send({ type: "community:typing.start", channelId: "ch_1" })).not.toThrow()
    expect(() => latestHookResult!.send({ type: "unclassified:evil" })).toThrow("Unclassified outbound User WS frame")
    expect(MockWebSocket.instances.length).toBe(0)
  })

  it("effect cleanup clears pending reconnect timer", async () => {
    const { ws } = await mountOpen()
    const instancesBefore = MockWebSocket.instances.length
    ws.onclose?.()
    effectCleanup?.()

    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(MockWebSocket.instances.length).toBe(instancesBefore)
  })

  async function expectCleanupInvalidatesPendingToken(settle: (token: ReturnType<typeof deferred<Response>>) => void) {
    const token = deferred<Response>()
    mockFetch.mockReturnValue(token.promise)
    await startHook()
    expect(mockFetch).toHaveBeenCalledTimes(1)

    effectCleanup?.()
    settle(token)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(MockWebSocket.instances).toHaveLength(0)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  }

  it("cleanup invalidates a pending successful token request before socket creation", async () => {
    await expectCleanupInvalidatesPendingToken((token) => token.resolve(tokenResponse("stale-user", "stale-token")))
  })

  it("StrictMode replay keeps only the latest socket when token requests resolve out of order", async () => {
    const { first, second } = setupDeferredTokens()

    await startHook()
    replayEffects()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    second.resolve(tokenResponse("latest-user", "latest-token"))
    await flushPromises()
    first.resolve(tokenResponse("stale-user", "stale-token"))
    await flushPromises()

    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0]?.url).toContain("latest-user")
  })

  it("cleanup invalidates a pending failed token request before reconnect scheduling", async () => {
    await expectCleanupInvalidatesPendingToken((token) => token.reject(new Error("stale token failure")))
  })

  it("drops application frames until auth.ok commits the connection generation", async () => {
    const onMessage = vi.fn()
    const { ws } = await mountOpen(undefined, onMessage)

    ws.simulateMessage({ type: "task.updated", taskId: "before" })
    expect(onMessage).not.toHaveBeenCalled()

    ws.authOk()
    const afterMsg = { type: "task.updated", taskId: "after" }
    ws.simulateMessage(afterMsg)
    expect(onMessage).toHaveBeenCalledWith(afterMsg, undefined, BUSINESS_SCHEMA_VERSION)
  })

  it("does not report an access disconnect for a socket that never authenticated", async () => {
    const onDisconnect = vi.fn()
    const { ws } = await mountOpen({ onDisconnect })
    ws.simulateClose()
    expect(onDisconnect).not.toHaveBeenCalled()
  })

  it("does not classify a replacement for an unauthenticated failed generation as reconnect", async () => {
    const onReconnect = vi.fn()
    const { ws: first } = await mountOpen({ onReconnect })
    ;(await closeAndAdvanceReconnect(first)).authenticate()
    expect(onReconnect).not.toHaveBeenCalled()
  })

  it("drops malformed envelopes without logging frame contents and stays usable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onMessage = vi.fn()
    const { ws } = await mountOpen(undefined, onMessage)

    ws.simulateRawMessage('{"sentinel-token":"private"')
    for (const bad of [null, [], {}, { type: "" }]) ws.simulateMessage(bad)
    expect(onMessage).not.toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sentinel-token")
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private")

    ws.authOk()
    const valid = { type: "email.received", agentId: "agent-1" }
    ws.simulateMessage(valid)
    expect(onMessage).toHaveBeenCalledWith(valid, undefined, BUSINESS_SCHEMA_VERSION)
  })

  it("consumes the raw pong liveness response without reporting a dropped frame", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onMessage = vi.fn()
    const { ws } = await mountOpen(undefined, onMessage)
    warn.mockClear()

    ws.simulateRawMessage("pong")

    expect(onMessage).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it("refreshes the liveness deadline when a raw pong arrives", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { ws } = await mountAuthenticated()
    warn.mockClear()

    await vi.advanceTimersByTimeAsync(19_000)
    ws.simulateRawMessage("pong")
    await vi.advanceTimersByTimeAsync(15_000)

    expect(ws.closed).toBe(false)
    expect(warn).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2_000)
    expect(ws.closed).toBe(true)
  })

  it("consumes duplicate auth.ok frames once per generation", async () => {
    const onAuthenticated = vi.fn()
    const { ws } = await mountAuthenticated({ onAuthenticated })
    ws.authOk()
    expect(onAuthenticated).toHaveBeenCalledTimes(1)
  })

  it("fires reconnect only after replacement authentication and passes gap duration", async () => {
    const onReconnect = vi.fn()
    const { ws: first } = await mountAuthenticated({ onReconnect })
    expect(onReconnect).not.toHaveBeenCalled()

    vi.setSystemTime(new Date("2026-08-11T08:00:00.000Z"))
    const replacement = await closeAndAdvanceReconnect(first)
    replacement.simulateOpen()
    expect(onReconnect).not.toHaveBeenCalled()

    replacement.authOk()
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(onReconnect).toHaveBeenCalledWith({ reconnectDurationMs: 2_000 })
  })

  it("commits auth before callbacks and preserves authenticated → reconnect order", async () => {
    const trace: string[] = []
    const onMessage = vi.fn(() => { trace.push("message") })
    const onAuthenticated = vi.fn(() => { trace.push("authenticated") })
    const onReconnect = vi.fn(() => { trace.push("reconnect") })
    const { ws: first } = await mountAuthenticated({ onAuthenticated, onReconnect }, onMessage)
    trace.length = 0
    const replacement = await closeAndAdvanceReconnect(first)
    const originalSend = replacement.send.bind(replacement)
    replacement.send = (data: string) => {
      originalSend(data)
      if (data === CHECK_DAEMON_STATUS) trace.push("status")
    }
    replacement.authenticate()
    replacement.simulateMessage({ type: "task.updated", taskId: "after-auth" })

    expect(trace).toEqual(["authenticated", "reconnect", "message"])
  })

  it("does not send or start heartbeat after onAuthenticated synchronously reconnects", async () => {
    let reconnectDuringCallback = true
    const onAuthenticated = vi.fn(() => {
      if (!reconnectDuringCallback) return
      reconnectDuringCallback = false
      latestHookResult!.reconnectNow()
    })
    const { ws: first } = await mountAuthenticated({ onAuthenticated })
    await flushPromises()

    expect(first.closed).toBe(true)
    expect(first.sent).not.toContain(CHECK_DAEMON_STATUS)
    expect(MockWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(first.sent).not.toContain("ping")
  })

  it("does not continue an old auth.ok after onReconnect synchronously replaces it", async () => {
    const onReconnect = vi.fn(() => latestHookResult!.reconnectNow())
    const { ws: first } = await mountAuthenticated({ onReconnect })
    const replacement = await closeAndAdvanceReconnect(first)
    replacement.authenticate()
    await flushPromises()

    expect(replacement.closed).toBe(true)
    expect(replacement.sent).not.toContain(CHECK_DAEMON_STATUS)
    expect(MockWebSocket.instances).toHaveLength(3)
  })

  it("isolates synchronous throws and asynchronous rejections from lifecycle callbacks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onAuthenticated = vi.fn(() => { throw new Error("secret sync error") })
    const onDisconnect = vi.fn(() => Promise.reject(new Error("secret async error")))
    const onReconnect = vi.fn(() => Promise.reject(new Error("secret reconnect error")))
    const { ws } = await mountOpen({ onAuthenticated, onDisconnect, onReconnect })

    expect(() => ws.authOk()).not.toThrow()
    expect(ws.sent).not.toContain(CHECK_DAEMON_STATUS)
    expect(() => ws.simulateClose()).not.toThrow()
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(2_000)
    const replacement = MockWebSocket.instances.at(-1)!
    replacement.simulateOpen()
    expect(() => replacement.authOk()).not.toThrow()
    expect(replacement.sent).not.toContain(CHECK_DAEMON_STATUS)
    await flushPromises()
    for (const secret of ["secret sync error", "secret async error", "secret reconnect error"]) {
      expect(warn.mock.calls.flat()).not.toContain(secret)
    }
  })

  it("caps community frames without imposing the cap on generic frames", async () => {
    const onMessage = vi.fn()
    const { ws } = await mountAuthenticated(undefined, onMessage)

    ws.simulateRawMessage(JSON.stringify({ type: "community:message.create", payload: "x".repeat(65_536) }))
    expect(onMessage).not.toHaveBeenCalled()

    const legalLargeBatch = await currentBatch([0, 1].map(index => ({
      ...resourceMessage,
      message: { ...resourceMessage.message, id: `large-${index}`, content: "x".repeat(40_000) },
    })))
    expect(new TextEncoder().encode(JSON.stringify(legalLargeBatch)).byteLength).toBeGreaterThan(65_536)
    ws.simulateMessage(legalLargeBatch)
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith(legalLargeBatch, expect.any(Function), BUSINESS_SCHEMA_VERSION))

    onMessage.mockClear()
    ws.simulateRawMessage(JSON.stringify({
      type: communityBrowserEventBatchType(),
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      payload: "x".repeat(COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES),
    }))
    await flushPromises()
    expect(onMessage).not.toHaveBeenCalled()

    const generic = { type: "task.updated", payload: "x".repeat(65_536) }
    ws.simulateMessage(generic)
    expect(onMessage).toHaveBeenCalledWith(generic, undefined, BUSINESS_SCHEMA_VERSION)
  })

  it.each(["token", "authentication", "heartbeat"] as const)("keeps one retry deadline when a timed-out %s attempt later fails", async (kind) => {
    vi.spyOn(Math, "random").mockReturnValue(0.75)
    const tokenResponseDeferred = deferred<never>()
    if (kind === "token") mockFetch.mockReturnValueOnce(tokenResponseDeferred.promise)
    else setupTokenFetch()
    const mod = await mountHook()
    const old = MockWebSocket.instances[0]
    if (old) {
      old.close = vi.fn(() => { old.readyState = MockWebSocket.CLOSING })
      old.simulateOpen()
      if (kind === "heartbeat") old.authOk()
    }
    const count = MockWebSocket.instances.length
    await vi.advanceTimersByTimeAsync(kind === "heartbeat" ? 20_000 : mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS)

    if (kind === "token") tokenResponseDeferred.reject(new Error("late transport failure"))
    else {
      old!.simulateClose()
      old!.simulateError()
      old!.authOk()
    }
    await flushPromises()

    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(749)
    expect(MockWebSocket.instances).toHaveLength(count)
    await vi.advanceTimersByTimeAsync(1)
    expect(MockWebSocket.instances).toHaveLength(count + 1)
  })

  it.each(["authentication", "heartbeat"] as const)("retires %s timeout without waiting for close and ignores every stale callback", async (kind) => {
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const onMessage = vi.fn()
    const onConnectionStateChange = vi.fn()
    const { mod, ws: old } = await mountOpen({ onDisconnect, onReconnect, onConnectionStateChange }, onMessage)
    old.close = vi.fn(() => { old.readyState = MockWebSocket.CLOSING })
    if (kind === "heartbeat") old.authOk()
    const deadline = kind === "authentication" ? mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS : 20_000
    await vi.advanceTimersByTimeAsync(deadline - 1)
    expect(old.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(old.close).toHaveBeenCalledOnce()
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("reconnecting")
    expect(onDisconnect).toHaveBeenCalledTimes(kind === "heartbeat" ? 1 : 0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    MockWebSocket.instances[1]!.authenticate()
    old.authenticate()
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
    const { channels, invoke } = installNativeLifecycleMock({ registrationId: 1 })
    const onForeground = vi.fn()
    const onConnectionStateChange = vi.fn()
    const { ws } = await mountAuthenticated({ onForeground, onConnectionStateChange })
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
    setVisibility("visible")
    channels[0]!.onmessage("resumed")
    mockDocument.dispatch("resume")
    dispatchPageShow(true)
    expect(onForeground).toHaveBeenCalledOnce()
    expect(connectionPings(ws)).toHaveLength(1)
    expect(MockWebSocket.instances).toHaveLength(1)
    cleanupAllEffects()
    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 1 })
    channels[0]!.onmessage("resumed")
    expect(onForeground).toHaveBeenCalledOnce()
  })

  it("keeps DOM recovery available when native lifecycle channel registration fails", async () => {
    const registration = deferred<{ registrationId: number; suspended: boolean }>()
    const { channels } = installNativeLifecycleMock(() => registration.promise)
    const onForeground = vi.fn()
    const onConnectionStateChange = vi.fn()
    const { ws } = await mountAuthenticated({ onForeground, onConnectionStateChange })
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
    const { invoke } = installNativeLifecycleMock({ registrationId: 5, suspended: true })
    setupTokenFetch()
    const onConnectionStateChange = vi.fn()
    await mountHook(vi.fn(), { onConnectionStateChange })
    expect(onConnectionStateChange).toHaveBeenLastCalledWith("suspended")
    expect(MockWebSocket.instances.every((socket) => socket.closed)).toBe(true)
    const beforeAdvance = MockWebSocket.instances.length
    await vi.advanceTimersByTimeAsync(40_000)
    expect(MockWebSocket.instances).toHaveLength(beforeAdvance)
    cleanupAllEffects()
    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 5 })
  })

  it("skips connection.ping and reconnects immediately with zero backoff after long visibility suspend", async () => {
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const onForeground = vi.fn()
    const { mod, ws: first } = await mountAuthenticated({ onDisconnect, onReconnect, onForeground })

    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS)
    setVisibility("visible")
    await flushPromises()

    expect(onForeground).toHaveBeenCalledOnce()
    expectImmediateReconnect(first)
    expect(onDisconnect).toHaveBeenCalledOnce()

    MockWebSocket.instances[1]!.authenticate()
    expect(onReconnect).toHaveBeenCalledOnce()
  })

  it("skips connection.ping and reconnects immediately after long native suspend", async () => {
    const { channels } = installNativeLifecycleMock({ registrationId: 9 })
    const onForeground = vi.fn()
    const { mod, ws: first } = await mountAuthenticated({ onForeground })

    channels[0]!.onmessage("suspended")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS)
    channels[0]!.onmessage("resumed")
    await flushPromises()

    expect(onForeground).toHaveBeenCalledOnce()
    expectImmediateReconnect(first)
  })

  it("skips connection.ping and reconnects immediately when sentinel observes a long sleep gap", async () => {
    const { mod, ws: first, fireGap } = await mountWithSentinel()
    fireGap(mod.WS_LONG_SUSPEND_RECONNECT_MS)
    await flushPromises()
    expectImmediateReconnect(first)
  })

  it("uses short foreground validation timeout and reconnects with zero backoff on short-suspend zombie socket", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    const { mod, ws: first } = await mountAuthenticated()

    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS - 1_000)
    setVisibility("visible")

    expect(connectionPings(first)).toHaveLength(1)
    expect(first.closed).toBe(false)

    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_VALIDATION_TIMEOUT_MS - 1)
    expect(first.closed).toBe(false)
    expect(MockWebSocket.instances).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expectReplacedOnce(first)
  })

  it("sends throttled connection.ping every 10m in foreground and raw ping in between without waking while backgrounded", async () => {
    const { mod, ws } = await mountAuthenticated()

    // Simulate 31 minutes of continuous foreground viewing, answering every ping/connection.ping.
    const totalTicks = Math.floor((31 * 60_000) / 15_000)
    for (let tick = 0; tick < totalTicks; tick++) {
      const beforeLen = ws.sent.length
      await vi.advanceTimersByTimeAsync(15_000)
      const latest = ws.sent[ws.sent.length - 1]
      if (ws.sent.length > beforeLen) {
        if (latest === "ping") {
          ws.simulateMessage("pong")
        } else {
          const parsed = JSON.parse(latest!) as { type?: string; nonce?: string }
          if (parsed.type === "connection.ping" && parsed.nonce) ws.pong(parsed.nonce)
        }
      }
    }

    expect(ws.closed).toBe(false)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(connectionPings(ws)).toHaveLength(3)
    expect(rawPings(ws)).toHaveLength(totalTicks - 3)

    // Going to background stops heartbeat pings completely (zero DO wakes while hidden).
    const pingsBeforeHidden = connectionPings(ws).length
    const rawBeforeHidden = rawPings(ws).length
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(mod.WS_ROOM_RENEW_INTERVAL_MS + 60_000)
    expect(connectionPings(ws)).toHaveLength(pingsBeforeHidden)
    expect(rawPings(ws)).toHaveLength(rawBeforeHidden)
  })

  it("reuses the SDK session on port-offset single-runtime stacks (3000 -> 3100) while preserving split-port discovery (8789)", async () => {
    const originalLocation = mockWindow.location
    onTestCleanup(() => {
      mockWindow.location = originalLocation
      vi.stubEnv("NEXT_PUBLIC_WS_DO_PORT", "8789")
      vi.resetModules()
    })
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
    resetHookCounters()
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
    mockFetch.mockResolvedValue(tokenResponse("user-1", "tok-discovered", { wsPort: 8789 }))

    await mountHook(vi.fn(), { viewerUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/ws/token",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(MockWebSocket.instances[0]!.url).toBe("ws://localhost:8789/api/ws/user?userId=user-1")
  })

  it("passes willReconnect: true to onForeground on >=45s suspend and undefined on <45s suspend", async () => {
    const onForeground = vi.fn()
    const { mod, ws: ws1 } = await mountAuthenticated({ onForeground })

    // <45s suspend -> onForeground(undefined) (socket stays open, resync runs)
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS - 5_000)
    setVisibility("visible")
    expect(onForeground).toHaveBeenLastCalledWith(undefined)
    answerLatestPing(ws1, 1)

    // >=45s suspend -> onForeground({ willReconnect: true }) (socket retires & reconnects)
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS + 1_000)
    setVisibility("visible")
    expect(onForeground).toHaveBeenLastCalledWith({ willReconnect: true })
  })

  it("extracts the numeric version from a newer community:events.batch.vN frame and triggers requestBusinessSchemaUpdate", async () => {
    const lifecycleMod = await import("../lib/business-schema-lifecycle")
    const upgrade = vi.spyOn(lifecycleMod, "requestBusinessSchemaUpdate").mockImplementation(
      (version = BUSINESS_SCHEMA_VERSION) => new lifecycleMod.BusinessSchemaMismatch(version),
    )
    const { ws } = await mountAuthenticated()
    const newerVersion = BUSINESS_SCHEMA_VERSION + 1
    ws.simulateMessage({ type: `community:events.batch.v${newerVersion}`, events: [] })
    expect(upgrade).toHaveBeenCalledExactlyOnceWith(newerVersion)
    expect(ws.closed).toBe(true)
  })

  it("sends clientKind: desktop and reports client.activity lifecycle only on Tauri desktop", async () => {
    const mockWindowRecord = mockWindow as unknown as Record<string, unknown>
    const activityFrames = (socket: MockWebSocket) =>
      socket.sent.flatMap((raw) => {
        try {
          const parsed = JSON.parse(raw) as { type?: string; active?: boolean }
          return parsed.type === "client.activity" ? [parsed.active] : []
        } catch {
          return []
        }
      })
    mockWindowRecord.__TAURI__ = {}
    mockWindowRecord.__ALOOK_NATIVE_RUNTIME__ = { formFactor: "desktop" }
    const { ws } = await mountAuthenticated()
    expect(ws.sent).toEqual([
      authFrame("tok-123", BUSINESS_SCHEMA_VERSION, "desktop"),
      JSON.stringify({ type: "client.activity", active: true }),
    ])

    setVisibility("hidden")
    expect(activityFrames(ws)).toEqual([true, false])

    setVisibility("visible")
    expect(activityFrames(ws)).toEqual([true, false, true])
    answerLatestPing(ws, 1)

    for (let i = 0; i < 8; i += 1) {
      await vi.advanceTimersByTimeAsync(15_000)
      ws.simulateRawMessage("pong")
    }
    expect(activityFrames(ws)).toEqual([true, false, true, false])

    // Reconnecting while still unattended idle must not re-arm active: true.
    const ws2 = await closeAndAdvanceReconnect(ws, 1_000, 1006, "drop")
    ws2.authenticate()
    expect(activityFrames(ws2)).toEqual([])

    mockWindow.dispatch("pointerdown")
    expect(activityFrames(ws2)).toEqual([true])
  })

  it("recovers after a missed browser online event on foreground, regular 10s sentinel tick, and manual Retry while keeping hidden deferred", async () => {
    const onForeground = vi.fn()
    const onReconnect = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onForeground, onReconnect })

    const triggerMissedOnline = async (recover: () => unknown, expectedCount: number) => {
      goOffline()
      mockNavigator.onLine = true
      await recover()
      expect(onForeground).toHaveBeenCalledTimes(expectedCount)
      const nonce = answerLatestPing(ws, expectedCount)
      expect(onReconnect).toHaveBeenCalledTimes(expectedCount)
      return nonce
    }

    // 1. Missed online event -> regular 10s sentinel tick recovers once navigator.onLine is true.
    const sentinelNonce = await triggerMissedOnline(
      () => vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS),
      1,
    )
    // Subsequent ordinary 10s tick with no offline edge does not poll.
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    expect(onForeground).toHaveBeenCalledTimes(1)
    expect(connectionPings(ws)).toHaveLength(1)

    // 2. Missed online event -> foreground focus recovers without waiting for online event.
    const secondNonce = await triggerMissedOnline(() => dispatchWindowFocus(), 2)
    expect(secondNonce).not.toBe(sentinelNonce)

    // 3. Missed online event while hidden retains pending validation until visible (zero requests while hidden).
    setVisibility("hidden")
    goOffline()
    mockNavigator.onLine = true
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    expect(onForeground).toHaveBeenCalledTimes(2)
    expect(connectionPings(ws)).toHaveLength(2)

    setVisibility("visible")
    expect(onForeground).toHaveBeenCalledTimes(3)
    answerLatestPing(ws, 3)
    expect(onReconnect).toHaveBeenCalledTimes(3)

    // 4. Missed online event -> manual reconnectNow() recovers immediately when navigator.onLine is true.
    goOffline()
    mockNavigator.onLine = true
    setupTokenFetch()
    const replacement = (await triggerManualReconnect())!
    expect(ws.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    replacement.authenticate()
    expect(onReconnect).toHaveBeenCalledTimes(4)
  })

  it("validates a live authenticated OPEN socket on online without prior offline edge without aborting healthy handshakes or repeating foreground work", async () => {
    const onForeground = vi.fn()
    const { ws } = await mountAuthenticated({ onForeground })

    // No prior offline edge: online validates live OPEN socket once without triggering duplicate onForeground.
    mockWindow.dispatch("online")
    expect(onForeground).not.toHaveBeenCalled()
    expect(connectionPings(ws)).toHaveLength(1)

    // Coalesces while validation is already in flight.
    mockWindow.dispatch("online")
    answerLatestPing(ws, 1)
    expect(ws.closed).toBe(false)

    // Healthy in-flight token fetch or pre-auth handshake is NOT aborted by online without offline edge.
    effectCleanup?.()
    MockWebSocket.instances.length = 0
    mockFetch.mockReset()
    const pendingToken = deferred<Response>()
    mockFetch.mockReturnValueOnce(pendingToken.promise)
    await mountHook(vi.fn(), { onForeground })
    const tokenSignal = (mockFetch.mock.calls[0]?.[1] as RequestInit).signal
    mockWindow.dispatch("online")
    expect(tokenSignal?.aborted).toBe(false)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    pendingToken.resolve(tokenResponse("user-1", "tok-fresh"))
    await flushPromises()
    const connectingWs = MockWebSocket.instances[0]!
    expect(connectingWs.readyState).toBe(MockWebSocket.CONNECTING)
    mockWindow.dispatch("online")
    expect(connectingWs.closed).toBe(false)
  })

  it("reconciles stuck TanStack Query onlineManager once on recovery so paused default online queries resume", async () => {
    const { QueryClient, QueryObserver, onlineManager } = await import("@tanstack/react-query")
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.mount()
    const fetchSpy = vi.fn(async () => ({ ok: true }))
    onTestCleanup(() => {
      queryClient.unmount()
      queryClient.clear()
      onlineManager.setOnline(true)
    })

    const { mod, ws } = await mountAuthenticated()
    goOffline()
    onlineManager.setOnline(false)
    expect(onlineManager.isOnline()).toBe(false)

    const observer = new QueryObserver(queryClient, {
      queryKey: ["offline-stuck-online-manager-test"],
      queryFn: fetchSpy,
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    onTestCleanup(unsubscribe)
    expect(queryClient.getQueryState(["offline-stuck-online-manager-test"])?.fetchStatus).toBe("paused")
    expect(fetchSpy).not.toHaveBeenCalled()

    // Browser recovers online without emitting window "online".
    mockNavigator.onLine = true
    await vi.advanceTimersByTimeAsync(mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    await flushPromises()

    expect(onlineManager.isOnline()).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryState(["offline-stuck-online-manager-test"])?.status).toBe("success")

    answerLatestPing(ws)
    expect(onlineManager.isOnline()).toBe(true)
  })

  it("emits sync_online_reconciled telemetry only on genuine stuck-offline onlineManager self-heal while navigator.onLine is true", async () => {
    const { onlineManager } = await import("@tanstack/react-query")
    const { resetClientErrorTelemetryForTests } = await import("@alook/shared/client-errors")
    const { reconcileOnlineManager } = await import("./use-user-ws-helpers")
    const sentBeacons: Array<{ url: string; body: string }> = []
    const prevLocation = mockWindow.location
    const nav = mockNavigator as { onLine: boolean; sendBeacon?: (url: string, data?: Blob) => boolean }
    const prevSendBeacon = nav.sendBeacon
    resetClientErrorTelemetryForTests()
    onTestCleanup(() => {
      mockWindow.location = prevLocation
      if (prevSendBeacon === undefined) delete nav.sendBeacon
      else nav.sendBeacon = prevSendBeacon
      Reflect.deleteProperty(mockWindow, "__ALOOK_NATIVE_RUNTIME__")
      onlineManager.setOnline(true)
      mockNavigator.onLine = true
      resetClientErrorTelemetryForTests()
    })
    mockWindow.location = {
      origin: "https://alook.ai",
      hostname: "alook.ai",
      pathname: "/c/channels/s1/c1",
    } as unknown as typeof mockWindow.location
    nav.sendBeacon = (url: string, data?: Blob) => {
      if (data) void data.text().then((body) => sentBeacons.push({ url, body }))
      return true
    }

    // Normal online traffic: onlineManager already online -> zero telemetry
    mockNavigator.onLine = true
    onlineManager.setOnline(true)
    reconcileOnlineManager()
    await flushPromises()
    expect(sentBeacons).toHaveLength(0)

    // Actually offline: navigator.onLine === false -> zero telemetry and stays offline
    mockNavigator.onLine = false
    onlineManager.setOnline(false)
    reconcileOnlineManager()
    await flushPromises()
    expect(onlineManager.isOnline()).toBe(false)
    expect(sentBeacons).toHaveLength(0)

    // Genuine self-heal while navigator.onLine === true -> flips online and emits sync_online_reconciled once
    Object.assign(mockWindow, { __ALOOK_NATIVE_RUNTIME__: { appVersion: "0.2.7" } })
    mockNavigator.onLine = true
    reconcileOnlineManager()
    await flushPromises()
    expect(onlineManager.isOnline()).toBe(true)
    expect(sentBeacons).toHaveLength(1)
    expect(sentBeacons[0]?.url).toBe("/api/client-errors")
    const payload = JSON.parse(sentBeacons[0]!.body) as { events: Array<Record<string, unknown>> }
    expect(payload.events).toHaveLength(1)
    expect(payload.events[0]).toMatchObject({
      kind: "sync_online_reconciled",
      boundary: "use_user_ws",
      code: "online_manager_reconciled",
      message: "Reconciled stuck offline QueryClient onlineManager",
      stack: [],
      state: expect.objectContaining({ shellVersion: "0.2.7" }),
    })

    // Repeated calls while healthy online emit zero additional events
    reconcileOnlineManager()
    await flushPromises()
    expect(sentBeacons).toHaveLength(1)
  })

  it("emits ws.connect telemetry for initial, reconnect, token/connect errors & timeouts, and tears down cleanly without spurious errors", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    const mod = await import("./use-user-ws")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
    const wsEvents = () =>
      trackSpy.mock.calls
        .map((c) => c[0])
        .filter((e) => e.name === "ws.connect")
        .map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode ?? ""])
    const cleanupEffect = () => {
      effectCleanup?.()
      effectCleanup = null
    }
    const runFailureCase = async (
      arrange: () => void,
      expectedOutcome: string,
      expectedCode: string,
      afterMount?: () => unknown,
    ) => {
      trackSpy.mockClear()
      resetMockState()
      arrange()
      await mountHook(vi.fn(), { viewerUserId: "user-1" })
      await afterMount?.()
      expect(wsEvents()).toEqual([["operation", "ws.connect", "initial", expectedOutcome, expectedCode]])
      cleanupEffect()
    }

    // 1. Initial connect ok -> disconnect -> reconnect ok
    const { ws: ws1 } = await mountAuthenticated({ viewerUserId: "user-1" })
    expect(wsEvents()).toEqual([["operation", "ws.connect", "initial", "ok", ""]])
    const ws2 = await closeAndAdvanceReconnect(ws1, 1_500, 1006)
    ws2.authenticate()
    expect(wsEvents()).toEqual([
      ["operation", "ws.connect", "initial", "ok", ""],
      ["operation", "ws.connect", "reconnect", "ok", ""],
    ])

    // 2. Clean teardown on visibility hidden / offline / unmount emits ZERO extra errors
    await closeAndAdvanceReconnect(ws2, 1_500, 1006)
    expect(MockWebSocket.instances).toHaveLength(3)
    setVisibility("hidden")
    MockWebSocket.instances[2]!.simulateClose(1006)
    setVisibility("visible")
    await flushPromises()
    goOffline()
    goOnline()
    cleanupEffect()
    expect(wsEvents()).toHaveLength(2)

    // 3-7. Token & connect failure / timeout telemetry cases
    await runFailureCase(
      () => mockFetch.mockResolvedValueOnce({ ok: false, status: 503 } as Response),
      "error",
      "http_503",
    )
    await runFailureCase(() => mockFetch.mockRejectedValueOnce(new Error("dns fail")), "error", "token_fetch_failed")
    await runFailureCase(
      () => mockFetch.mockImplementationOnce(() => new Promise(() => {})),
      "timeout",
      "token_timeout",
      () => vi.advanceTimersByTimeAsync(10_000),
    )
    await runFailureCase(
      () => mockFetch.mockResolvedValueOnce(tokenResponse("wrong-user", "tok-x")),
      "error",
      "viewer_mismatch",
    )
    await runFailureCase(
      setupTokenFetch,
      "timeout",
      "connect_timeout",
      () => vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS),
    )
    await runFailureCase(setupTokenFetch, "error", "ws_close_1006", () => {
      MockWebSocket.instances[0]!.simulateClose(1006)
    })
    await runFailureCase(setupTokenFetch, "error", "contract_mismatch", () => {
      const ws = MockWebSocket.instances[0]!
      ws.simulateOpen()
      ws.simulateMessage({ type: "auth.error", communityContract: BUSINESS_SCHEMA_VERSION + 1 })
    })
    await runFailureCase(
      () => {
        setupTokenFetch()
        vi.stubGlobal("WebSocket", class { constructor() { throw new Error("ws blocked") } })
      },
      "error",
      "ws_create_failed",
    )
    vi.stubGlobal("WebSocket", MockWebSocket)
  })

  it("uses 1-RTT cookie upgrade URL on non-local origins and falls back cleanly on unauthenticated 101", async () => {
    const prevLocation = mockWindow.location
    onTestCleanup(() => {
      mockWindow.location = prevLocation
      vi.unstubAllEnvs()
    })
    vi.stubEnv("NODE_ENV", "production")
    mockWindow.location = {
      origin: "https://alook.ai",
      hostname: "alook.ai",
      pathname: "/c",
    } as unknown as typeof mockWindow.location

    const mountProd = async () => {
      resetMockState()
      mockSdkSession.set({ data: null, isPending: true, error: null })
      await mountHook(vi.fn(), { viewerUserId: "user-1" })
      return MockWebSocket.instances[0]!
    }

    // 1. Cold start: session atom pending, viewerUserId known -> opens WS directly without /api/ws/token
    const ws1 = await mountProd()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(ws1.url).toBe(
      `wss://alook.ai/api/ws/user?userId=user-1&communityContract=${BUSINESS_SCHEMA_VERSION}&clientKind=web`,
    )
    ws1.simulateOpen()
    expect(ws1.sent).toEqual([])
    ws1.authOk()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockFetch).not.toHaveBeenCalled()

    // 2. Real ws-do fallback: unauthenticated 101 -> 400ms timer -> /api/ws/token -> { type: "auth" }
    cleanupAllEffects()
    const wsUnauth = await mountProd()
    mockFetch.mockResolvedValueOnce(tokenResponse("user-1", "fallback-tok"))
    wsUnauth.simulateOpen()
    expect(wsUnauth.sent).toEqual([])
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()
    expect(fetchedUrls()).toEqual(["/api/ws/token"])
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(wsUnauth.sent).toEqual([authFrame("fallback-tok")])
    wsUnauth.authOk()
    cleanupAllEffects()

    // 3. Revoked session with stale Better Auth cookieCache (s1) must NOT ping-pong
    resetMockState()
    mockSdkSession.set(sdkSession("user-1", "s1", "revoked-tok"))
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 } as Response)
    await mountHook(vi.fn(), { viewerUserId: "user-1" })
    expect(MockWebSocket.instances).toHaveLength(1)
    const wsStale = MockWebSocket.instances[0]!
    wsStale.simulateOpen()
    expect(wsStale.sent).toEqual([authFrame("revoked-tok")])
    wsStale.simulateClose(1008, "Unauthorized")
    await vi.advanceTimersByTimeAsync(1_500)
    await flushPromises()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/api/ws/token?refresh=1")
    expect(MockWebSocket.instances).toHaveLength(1)
    cleanupAllEffects()
  })

  it(
    "probes live sockets on native network_changed, escalates dead ones, and ignores hidden or offline states",
    async () => {
      const { channels } = installNativeLifecycleMock({ registrationId: 42 })
      const onNetworkChange = vi.fn()
      const { mod, ws } = await mountAuthenticated({ onNetworkChange })

      // 1. Live foreground socket: network_changed probes with connection.ping first (zero eager onNetworkChange).
      channels[0]!.onmessage("network_changed")
      expect(onNetworkChange).not.toHaveBeenCalled()
      expect(connectionPings(ws)).toHaveLength(1)

      // If dead socket does not answer validation within validationTimeoutMs, escalates once and reconnects.
      setupTokenFetch()
      await advanceValidationTimeout(mod)
      expect(ws.closed).toBe(true)
      expect(onNetworkChange).toHaveBeenCalledTimes(1)
      expect(onNetworkChange).toHaveBeenLastCalledWith({ willReconnect: true })
      expect(MockWebSocket.instances).toHaveLength(2)

      // 2. While sleeping in reconnect backoff, network_changed (after unauth cooldown) wakes immediately.
      const ws2 = MockWebSocket.instances[1]!
      ws2.simulateOpen()
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_UNAUTH_RECONNECT_COOLDOWN_MS)
      channels[0]!.onmessage("network_changed")
      await flushPromises()
      expect(onNetworkChange).toHaveBeenCalledTimes(2)
      expect(onNetworkChange).toHaveBeenLastCalledWith({ willReconnect: true })
      expect(ws2.closed).toBe(true)
      const ws3 = MockWebSocket.instances.at(-1)!
      expect(ws3).not.toBe(ws2)

      // 3. Backgrounded or offline: native network_changed is ignored (zero DO wakes / callbacks).
      ws3.authenticate()
      setVisibility("hidden")
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_PROBE_HEALTHY_COOLDOWN_MS)
      channels[0]!.onmessage("network_changed")
      expect(onNetworkChange).toHaveBeenCalledTimes(2)
      expect(connectionPings(ws3)).toHaveLength(0)

      setVisibility("visible")
      answerLatestPing(ws3, 1)
      mockNavigator.onLine = false
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_PROBE_HEALTHY_COOLDOWN_MS)
      channels[0]!.onmessage("network_changed")
      expect(onNetworkChange).toHaveBeenCalledTimes(2)
    },
  )

  it(
    "filters navigator.connection jitter, debounces type switches, enforces probe cooldown, and cleans up",
    async () => {
      const navRecord = globalThis.navigator as unknown as Record<string, unknown>
      const prevConnection = navRecord.connection
      onTestCleanup(() => {
        if (prevConnection === undefined) delete navRecord.connection
        else navRecord.connection = prevConnection
      })
      const listeners = new Set<EventListener>()
      const fakeConnection = {
        type: "wifi",
        effectiveType: "4g",
        addEventListener: vi.fn((event: string, fn: EventListener) => {
          if (event === "change") listeners.add(fn)
        }),
        removeEventListener: vi.fn((event: string, fn: EventListener) => {
          if (event === "change") listeners.delete(fn)
        }),
      }
      const dispatchConnectionChange = () => {
        for (const fn of [...listeners]) fn(new Event("change"))
      }
      navRecord.connection = fakeConnection

      const onNetworkChange = vi.fn()
      const { mod, ws } = await mountAuthenticated({ onNetworkChange })
      expect(fakeConnection.addEventListener).toHaveBeenCalledWith("change", expect.any(Function))

      // 1. Harmless rtt/downlink jitter with unchanged (type, effectiveType) is ignored.
      dispatchConnectionChange()
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_CHANGE_DEBOUNCE_MS + 100)
      expect(onNetworkChange).not.toHaveBeenCalled()
      expect(connectionPings(ws)).toHaveLength(0)

      // 2. Real interface switch (wifi -> cellular) is debounced then probes WS; healthy pong keeps queries untouched.
      fakeConnection.type = "cellular"
      dispatchConnectionChange()
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_CHANGE_DEBOUNCE_MS - 1)
      expect(connectionPings(ws)).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(connectionPings(ws)).toHaveLength(1)
      expect(onNetworkChange).not.toHaveBeenCalled()
      answerLatestPing(ws, 1)
      expect(onNetworkChange).not.toHaveBeenCalled()

      // 3. Another rapid switch within healthy-probe cooldown is suppressed without sending another ping.
      fakeConnection.type = "wifi"
      dispatchConnectionChange()
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_CHANGE_DEBOUNCE_MS)
      expect(connectionPings(ws)).toHaveLength(1)
      expect(onNetworkChange).not.toHaveBeenCalled()

      // 4. After healthy-probe cooldown, unmount removes listener & cancels pending debounce cleanly.
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_PROBE_HEALTHY_COOLDOWN_MS)
      fakeConnection.type = "cellular"
      dispatchConnectionChange()
      cleanupAllEffects()
      expect(fakeConnection.removeEventListener).toHaveBeenCalledWith("change", expect.any(Function))
      expect(listeners.size).toBe(0)
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_CHANGE_DEBOUNCE_MS + 100)
      expect(connectionPings(ws)).toHaveLength(1)
      expect(onNetworkChange).not.toHaveBeenCalled()
    },
  )

  it("P2-6: fires onValidated when window online verifies live WS without a prior offline event", async () => {
    const onValidated = vi.fn()
    const onForeground = vi.fn()
    const { ws } = await mountAuthenticated({ onValidated, onForeground })

    // 1. Bare window "online" without preceding "offline" validates WS and invokes onValidated on pong.
    goOnline()
    expect(onForeground).not.toHaveBeenCalled()
    answerLatestPing(ws, 1)
    expect(onValidated).toHaveBeenCalledTimes(1)

    // 2. Normal foreground visibility validation uses onForeground and does NOT double-fire onValidated.
    dispatchHiddenToVisible()
    expect(onForeground).toHaveBeenCalledTimes(1)
    answerLatestPing(ws, 2)
    expect(onValidated).toHaveBeenCalledTimes(1)
  })

  it("uses 8s reconnect timeout with backoff, retires sockets on wake, and drops sleep-jump timeouts", async () => {
    vi.resetModules()
    const analytics = await import("@/lib/analytics-foundation")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.99)
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    const wsTimeouts = () => trackSpy.mock.calls
      .map((c) => c[0])
      .filter((e) => e.name === "ws.connect" && e.errorCode === "connect_timeout")
    try {
      const { channels } = installNativeLifecycleMock(async (command) => (
        command === "window_lifecycle_listen" ? { registrationId: 77, suspended: false } : undefined
      ))
      const { mod, ws: ws1 } = await mountAuthenticated()
      expect(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS).toBe(10_000)
      expect(mod.WS_RECONNECT_CONNECT_TIMEOUT_MS).toBe(8_000)

      // 1. First reconnect attempt times out at 8s and waits in jittered backoff (no immediate retry).
      setupTokenFetch()
      ws1.simulateClose(1006)
      await vi.advanceTimersByTimeAsync(990)
      await flushPromises()
      const ws2 = MockWebSocket.instances[1]!
      await vi.advanceTimersByTimeAsync(mod.WS_RECONNECT_CONNECT_TIMEOUT_MS - 1)
      expect(ws2.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await flushPromises()
      expect(ws2.closed).toBe(true)
      expect(wsTimeouts()).toHaveLength(1)
      expect(MockWebSocket.instances).toHaveLength(2)

      // Backoff fires at ~1_980ms (window=2000 * 0.99) to dial ws3.
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(2_000)
      await flushPromises()
      expect(MockWebSocket.instances).toHaveLength(3)

      // 2. Native OS resume retires an in-flight CONNECTING socket instead of stalling until connect timeout.
      const ws3 = MockWebSocket.instances[2]!
      expect(ws3.readyState).toBe(MockWebSocket.CONNECTING)
      setupTokenFetch()
      channels[0]!.onmessage("resumed")
      await flushPromises()
      expect(ws3.closed).toBe(true)
      expect(MockWebSocket.instances).toHaveLength(4)

      // 3. Sentinel 30s+ sleep gap retires an awaiting-auth socket immediately even when connectTimeout is unelapsed.
      const ws4 = MockWebSocket.instances[3]!
      setupTokenFetch()
      const sentinelTick = findSentinelTick(intervalSpy, mod.WS_FOREGROUND_SENTINEL_INTERVAL_MS)
      vi.setSystemTime(Date.now() + mod.WS_FOREGROUND_SUSPENSION_GAP_MS + 1)
      sentinelTick()
      await flushPromises()
      expect(ws4.closed).toBe(true)
      expect(MockWebSocket.instances).toHaveLength(5)

      // 4. Wall-clock sleep jump during connect timer clears telemetry (no spurious connect_timeout) and re-dials.
      const ws5 = MockWebSocket.instances[4]!
      const timeoutsBeforeSleep = wsTimeouts().length
      setupTokenFetch()
      vi.setSystemTime(Date.now() + 30_000)
      await vi.advanceTimersByTimeAsync(mod.WS_RECONNECT_CONNECT_TIMEOUT_MS)
      await flushPromises()
      expect(ws5.closed).toBe(true)
      expect(wsTimeouts()).toHaveLength(timeoutsBeforeSleep)
      expect(MockWebSocket.instances).toHaveLength(6)

      // 5. A fresh socket opened synchronously inside onForeground is not retired by wakeRecovery,
      // even when another socket was already awaiting auth before resumed fired.
      for (const entry of effectMemo.values()) entry.cleanup?.()
      resetMockState()
      mockSdkSession.set(sdkSession())
      setupTokenFetch()
      const { channels: channels2 } = installNativeLifecycleMock(async (command) => (
        command === "window_lifecycle_listen" ? { registrationId: 78, suspended: false } : undefined
      ))
      let triggerReconnectInFg = false
      await mountHook(vi.fn(), {
        viewerUserId: "user-1",
        onForeground: () => {
          if (triggerReconnectInFg) latestHookResult!.reconnectNow()
        },
      })
      const initialWs = MockWebSocket.instances[0]!
      initialWs.authenticate()
      initialWs.simulateClose(1006)
      triggerReconnectInFg = true
      channels2[0]!.onmessage("resumed")
      await flushPromises()
      expect(MockWebSocket.instances).toHaveLength(2)
      const awaitingWs = MockWebSocket.instances[1]!
      expect(awaitingWs.closed).toBe(false)

      // Now socket #2 is already isAwaitingAuth; resumed triggers onForeground -> reconnectNow()
      // which synchronously opens socket #3 (higher generation) that resumed MUST NOT retire.
      channels2[0]!.onmessage("resumed")
      await flushPromises()
      expect(awaitingWs.closed).toBe(true)
      expect(MockWebSocket.instances).toHaveLength(3)
      expect(MockWebSocket.instances[2]!.closed).toBe(false)
    } finally {
      for (const entry of effectMemo.values()) entry.cleanup?.()
      intervalSpy.mockRestore()
      randomSpy.mockRestore()
      trackSpy.mockRestore()
    }
  })

  it(
    "gates healthy sockets under 500ms native network_changed storms and rolls up suppressed telemetry per 60s",
    async () => {
      vi.resetModules()
      const analytics = await import("@/lib/analytics-foundation")
      const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
      const probeEvents = () => trackSpy.mock.calls
        .map((c) => c[0])
        .filter((e) => e.name === "ws.network_probe")
      try {
        const { channels } = installNativeLifecycleMock({ registrationId: 91 })
        const onNetworkChange = vi.fn()
        const onValidated = vi.fn()
        const { mod, ws } = await mountAuthenticated({ onNetworkChange, onValidated })

        // First probe starts; rapid burst 100ms later while validating coalesces without a 2nd ping.
        channels[0]!.onmessage("network_changed")
        await vi.advanceTimersByTimeAsync(100)
        channels[0]!.onmessage("network_changed")
        expect(connectionPings(ws)).toHaveLength(1)
        answerLatestPing(ws, 1)

        // Simulate 19 additional 500ms bursts inside the 10s healthy cooldown window (total 20x storm).
        for (let i = 0; i < 19; i += 1) {
          await vi.advanceTimersByTimeAsync(500)
          channels[0]!.onmessage("network_changed")
        }
        expect(connectionPings(ws)).toHaveLength(1)
        expect(onNetworkChange).not.toHaveBeenCalled()
        expect(onValidated).not.toHaveBeenCalled()

        // No per-event WAE flood during the first <60s window: only the single healthy probe was emitted.
        const beforeSummary = probeEvents()
        expect(beforeSummary).toHaveLength(1)
        expect(beforeSummary[0]).toMatchObject({
          kind: "operation",
          name: "ws.network_probe",
          surface: "native",
          target: "healthy",
          outcome: "ok",
        })

        // Keep spamming across the 60s rollup boundary and answer each allowed 10s probe cleanly.
        for (let step = 0; step < 105; step += 1) {
          await vi.advanceTimersByTimeAsync(500)
          const pingsBefore = connectionPings(ws).length
          channels[0]!.onmessage("network_changed")
          const pingsAfter = connectionPings(ws).length
          if (pingsAfter > pingsBefore) answerLatestPing(ws, pingsAfter)
        }
        expect(onNetworkChange).not.toHaveBeenCalled()
        expect(onValidated).not.toHaveBeenCalled()
        expect(connectionPings(ws).length).toBeLessThanOrEqual(7)

        const rolledUp = probeEvents().filter((e) => e.target?.startsWith("suppressed_"))
        expect(rolledUp.length).toBeGreaterThanOrEqual(2)
        expect(rolledUp).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              surface: "native",
              target: "suppressed_validating",
              outcome: "ok",
              value: 1,
            }),
            expect.objectContaining({
              surface: "native",
              target: "suppressed_cooldown",
              outcome: "ok",
            }),
          ]),
        )
        const cooldownSummary = rolledUp.find((e) => e.target === "suppressed_cooldown")
        expect(cooldownSummary?.value).toBeGreaterThan(50)

        for (const event of probeEvents()) {
          const parsed = parseAnalyticsEvent(event, { clientType: "desktop", platform: "windows" })
          expect(parsed).not.toBeNull()
        }
        expect(mod.WS_NETWORK_PROBE_SUPPRESSED_SUMMARY_MS).toBe(60_000)
      } finally {
        cleanupAllEffects()
        trackSpy.mockRestore()
      }
    },
  )

  it(
    "escalates half-open timeout and mid-probe remote close once with dead_socket telemetry",
    async () => {
      vi.resetModules()
      const analytics = await import("@/lib/analytics-foundation")
      const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
      const probeEvents = () => trackSpy.mock.calls
        .map((c) => c[0])
        .filter((e) => e.name === "ws.network_probe")
      try {
        const { channels } = installNativeLifecycleMock({ registrationId: 92 })
        const onNetworkChange = vi.fn()
        const onDisconnect = vi.fn()
        const { mod, ws } = await mountAuthenticated({ onNetworkChange, onDisconnect })

        // 1. Half-open zombie socket: validation times out -> dead_socket (timeout / validation_timeout).
        channels[0]!.onmessage("network_changed")
        setupTokenFetch()
        await advanceValidationTimeout(mod)
        expect(onDisconnect).toHaveBeenCalledTimes(1)
        expect(onNetworkChange).toHaveBeenCalledTimes(1)
        expect(onNetworkChange).toHaveBeenLastCalledWith({ willReconnect: true })
        expect(probeEvents()).toContainEqual(
          expect.objectContaining({
            kind: "operation",
            name: "ws.network_probe",
            surface: "native",
            target: "dead_socket",
            outcome: "timeout",
            errorCode: "validation_timeout",
          }),
        )

        // 2. Real remote socket close mid-probe -> dead_socket (error / socket_closed) + immediate reconnect.
        const ws2 = MockWebSocket.instances[1]!
        ws2.authenticate()
        channels[0]!.onmessage("network_changed")
        setupTokenFetch()
        ws2.simulateClose(1006, "")
        await flushPromises()
        expect(onDisconnect).toHaveBeenCalledTimes(2)
        expect(onNetworkChange).toHaveBeenCalledTimes(2)
        expect(onNetworkChange).toHaveBeenLastCalledWith({ willReconnect: true })
        expect(MockWebSocket.instances).toHaveLength(3)
        expect(probeEvents()).toContainEqual(
          expect.objectContaining({
            kind: "operation",
            name: "ws.network_probe",
            surface: "native",
            target: "dead_socket",
            outcome: "error",
            errorCode: "socket_closed",
          }),
        )

        // 3. Intentional suspend mid-probe clears pendingNetworkValidation (0 spurious dead_socket).
        const ws3 = MockWebSocket.instances[2]!
        ws3.authenticate()
        const probeCountBeforeSuspend = probeEvents().length
        channels[0]!.onmessage("network_changed")
        channels[0]!.onmessage("suspended")
        ws3.simulateClose(1000, "")
        await flushPromises()
        expect(onNetworkChange).toHaveBeenCalledTimes(2)
        expect(probeEvents()).toHaveLength(probeCountBeforeSuspend)

        for (const event of probeEvents()) {
          expect(parseAnalyticsEvent(event, { clientType: "desktop", platform: "windows" })).not.toBeNull()
        }
      } finally {
        cleanupAllEffects()
        trackSpy.mockRestore()
      }
    },
  )

  it(
    "protects fresh token and awaiting-auth handshakes from 500ms spam and throttles unauthenticated reconnects to 10s",
    async () => {
      vi.resetModules()
      const analytics = await import("@/lib/analytics-foundation")
      const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
      const probeEvents = () => trackSpy.mock.calls
        .map((c) => c[0])
        .filter((e) => e.name === "ws.network_probe")
      try {
        const { channels } = installNativeLifecycleMock({ registrationId: 93 })
        const onNetworkChange = vi.fn()
        const firstToken = deferred<Response>()
        mockFetch.mockReturnValueOnce(firstToken.promise)
        const mod = await mountHook(vi.fn(), { onNetworkChange })

        // 1. Slow /api/ws/token (2s) under 500ms native spam: never aborted and completes auth cleanly.
        for (let i = 0; i < 4; i += 1) {
          await vi.advanceTimersByTimeAsync(500)
          channels[0]!.onmessage("network_changed")
        }
        expect(mockFetch).toHaveBeenCalledTimes(1)
        expect(onNetworkChange).not.toHaveBeenCalled()

        firstToken.resolve(tokenResponse("user-1", "tok-slow"))
        await flushPromises()
        expect(MockWebSocket.instances).toHaveLength(1)

        // 2. Fresh awaiting-auth socket (<4.5s total connect age) is also protected from 500ms spam.
        const ws1 = MockWebSocket.instances[0]!
        ws1.simulateOpen()
        for (let i = 0; i < 3; i += 1) {
          await vi.advanceTimersByTimeAsync(500)
          channels[0]!.onmessage("network_changed")
        }
        expect(ws1.closed).toBe(false)
        expect(onNetworkChange).not.toHaveBeenCalled()

        // 3. Past 4.5s grace window on a stuck socket: triggers reconnect once and throttles next 10s.
        setupTokenFetch()
        await vi.advanceTimersByTimeAsync(1_500)
        channels[0]!.onmessage("network_changed")
        await flushPromises()
        expect(ws1.closed).toBe(true)
        expect(onNetworkChange).toHaveBeenCalledTimes(1)
        expect(onNetworkChange).toHaveBeenLastCalledWith({ willReconnect: true })
        expect(MockWebSocket.instances).toHaveLength(2)
        expect(probeEvents()).toContainEqual(
          expect.objectContaining({
            kind: "operation",
            name: "ws.network_probe",
            surface: "native",
            target: "reconnect_triggered",
            outcome: "ok",
          }),
        )

        // Fail ws2 so controller enters reconnect backoff, then spam inside 10s cooldown -> suppressed.
        const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.99)
        try {
          const ws2 = MockWebSocket.instances[1]!
          ws2.simulateOpen()
          ws2.simulateClose(1006, "")
          await flushPromises()
          for (let i = 0; i < 4; i += 1) {
            await vi.advanceTimersByTimeAsync(200)
            channels[0]!.onmessage("network_changed")
          }
          expect(onNetworkChange).toHaveBeenCalledTimes(1)
          expect(MockWebSocket.instances).toHaveLength(2)
        } finally {
          randomSpy.mockRestore()
        }

        // Flushing on unmount emits rolled-up suppressed_connecting and suppressed_cooldown summaries.
        cleanupAllEffects()
        const summaries = probeEvents().filter((e) => e.target?.startsWith("suppressed_"))
        expect(summaries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              surface: "native",
              target: "suppressed_connecting",
              outcome: "ok",
              value: 7,
            }),
            expect.objectContaining({
              surface: "native",
              target: "suppressed_cooldown",
              outcome: "ok",
              value: 4,
            }),
          ]),
        )
        for (const event of probeEvents()) {
          expect(parseAnalyticsEvent(event, { clientType: "desktop", platform: "windows" })).not.toBeNull()
        }
        expect(mod.WS_NETWORK_UNAUTH_RECONNECT_COOLDOWN_MS).toBe(10_000)
      } finally {
        cleanupAllEffects()
        trackSpy.mockRestore()
      }
    },
  )

  it(
    "isolates window online pendingOnlineValidation from network_changed pendingNetworkValidation",
    async () => {
      const { channels } = installNativeLifecycleMock({ registrationId: 94 })
      const onNetworkChange = vi.fn()
      const onValidated = vi.fn()
      const { mod, ws } = await mountAuthenticated({ onNetworkChange, onValidated })

      // 1. Healthy network_changed pong must NOT invoke onValidated or onNetworkChange.
      channels[0]!.onmessage("network_changed")
      answerLatestPing(ws, 1)
      expect(onValidated).not.toHaveBeenCalled()
      expect(onNetworkChange).not.toHaveBeenCalled()

      // 2. When window "online" arrives mid-probe, pong satisfies both without calling onNetworkChange.
      await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_PROBE_HEALTHY_COOLDOWN_MS)
      channels[0]!.onmessage("network_changed")
      goOnline()
      expect(connectionPings(ws)).toHaveLength(2)
      answerLatestPing(ws, 2)
      expect(onValidated).toHaveBeenCalledTimes(1)
      expect(onNetworkChange).not.toHaveBeenCalled()

      // 3. Viewer switch resets cooldown and flushes without spurious callbacks.
      await mountHook(vi.fn(), { viewerUserId: "user-2", onNetworkChange, onValidated })
      expect(onNetworkChange).not.toHaveBeenCalled()
    },
  )

  it("tags ws.connect target and dedupes consecutive outage connect_timeout while keeping auth_timeout", async () => {
    vi.resetModules()
    const analytics = await import("@/lib/analytics-foundation")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {})
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5)
    const wsEvents = () =>
      trackSpy.mock.calls
        .map((c) => c[0])
        .filter((e) => e.name === "ws.connect")
    try {
      const { mod, ws: wsLive } = await mountAuthenticated()
      trackSpy.mockClear()

      // Attempt 0 (first_attempt) -> 8s connect_timeout (emitted)
      wsLive.simulateClose(1006)
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(500)
      await flushPromises()
      await vi.advanceTimersByTimeAsync(mod.WS_RECONNECT_CONNECT_TIMEOUT_MS)
      await flushPromises()

      // Attempt 1 (backoff_retry) -> 10s connect_timeout (emitted)
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(1_000)
      await flushPromises()
      await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS)
      await flushPromises()

      // Attempt 2 (backoff_retry) -> 10s connect_timeout (SUPPRESSED)
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(2_000)
      await flushPromises()
      await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS)
      await flushPromises()

      // Manual reconnectNow() resets suppression so next connect_timeout emits cleanly even at attempt >= 2.
      setupTokenFetch()
      latestHookResult!.reconnectNow()
      await flushPromises()
      await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS)
      await flushPromises()

      // Next retry opens, then auth_timeout (ALWAYS emitted!)
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(15_000)
      await flushPromises()
      const wsAuthHang = MockWebSocket.instances.at(-1)!
      wsAuthHang.simulateOpen()
      await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS)
      await flushPromises()

      // Next retry server close 1008 (ALWAYS emitted!)
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(15_000)
      await flushPromises()
      MockWebSocket.instances.at(-1)!.simulateClose(1008)
      await flushPromises()

      // Final retry recovers ok (ALWAYS emitted!)
      setupTokenFetch()
      await vi.advanceTimersByTimeAsync(15_000)
      await flushPromises()
      MockWebSocket.instances.at(-1)!.authenticate()

      const emitted = wsEvents()
      for (const ev of emitted) expect(parseAnalyticsEvent(ev)).not.toBeNull()
      expect(emitted.map((e) => [e.surface, e.target, e.outcome, e.errorCode ?? ""])).toEqual([
        ["reconnect", "first_attempt", "timeout", "connect_timeout"],
        ["reconnect", "backoff_retry", "timeout", "connect_timeout"],
        ["reconnect", "backoff_retry", "timeout", "connect_timeout"],
        ["reconnect", "backoff_retry", "timeout", "auth_timeout"],
        ["reconnect", "backoff_retry", "error", "ws_close_1008"],
        ["reconnect", "backoff_retry", "ok", ""],
      ])
    } finally {
      cleanupAllEffects()
      randomSpy.mockRestore()
      trackSpy.mockRestore()
    }
  })

  it("#6 intercepts community:owner.security_changed after assertCurrent and ignores retired sockets", async () => {
    const onMessage = vi.fn()
    const { ws } = await mountAuthenticated(undefined, onMessage)
    const {
      getAccountProtectionEnabled,
      onOwnerSecurityChanged,
      rememberActiveOwnerUserId,
      resetOwnerStubForTest,
    } = await import("@/lib/owner-auth/egress-stub")
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u-1")
    const events: Array<{ rootKeyId: string | null; protectionEnabled: boolean; updatedAt: number }> = []
    const unsub = onOwnerSecurityChanged((ev) => events.push(ev))
    try {
      ws.simulateMessage({
        type: "community:owner.security_changed",
        rootKeyId: "K".repeat(22),
        protectionEnabled: true,
        updatedAt: 1_760_000_000_000,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      expect(events).toEqual([{
        rootKeyId: "K".repeat(22),
        protectionEnabled: true,
        updatedAt: 1_760_000_000_000,
      }])
      expect(getAccountProtectionEnabled("u-1")).toBe(true)
      expect(onMessage).not.toHaveBeenCalled()

      // P1-2b: after switching active account / retiring socket, late frames are ignored
      cleanupAllEffects()
      rememberActiveOwnerUserId("u-2")
      ws.simulateMessage({
        type: "community:owner.security_changed",
        rootKeyId: "Z".repeat(22),
        protectionEnabled: true,
        updatedAt: 1_760_000_001_000,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      expect(events).toHaveLength(1)
      expect(getAccountProtectionEnabled("u-2")).toBeUndefined()
    } finally {
      unsub()
      resetOwnerStubForTest()
      cleanupAllEffects()
    }
  })

  it(
    "promotes Resumed-triggered validation on back-to-back native network_changed and handles hidden visibility",
    async () => {
    const { channels } = installNativeLifecycleMock({ registrationId: 101 })
    const onNetworkChange = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onNetworkChange })

    // 1. Short suspend -> Resumed + NetworkChanged back-to-back while socket is dead:
    // Resumed starts validateConnection(); immediate network_changed promotes it instead of dropping.
    channels[0]!.onmessage("suspended")
    channels[0]!.onmessage("resumed")
    channels[0]!.onmessage("network_changed")
    expect(connectionPings(ws)).toHaveLength(1)
    expect(onNetworkChange).not.toHaveBeenCalled()

    // Validation times out -> dead socket escalates to onNetworkChange({ willReconnect: true }).
    setupTokenFetch()
    await vi.advanceTimersByTimeAsync(mod.WS_CONNECTION_VALIDATION_TIMEOUT_MS)
    await flushPromises()
    expect(onNetworkChange).toHaveBeenCalledTimes(1)
    expect(onNetworkChange).toHaveBeenLastCalledWith({ willReconnect: true })

    // Authenticate replacement socket.
    const ws2 = MockWebSocket.instances[1]!
    ws2.simulateOpen()
    ws2.authenticate()
    await flushPromises()

    // 2. Long suspend -> Resumed triggers immediate reconnect (isFreshConnecting), then back-to-back
    // native network_changed cancels wedged queries once without double-reconnecting.
    setupTokenFetch()
    channels[0]!.onmessage("suspended")
    await vi.advanceTimersByTimeAsync(mod.WS_LONG_SUSPEND_RECONNECT_MS + 100)
    channels[0]!.onmessage("resumed")
    channels[0]!.onmessage("network_changed")
    await flushPromises()
    expect(MockWebSocket.instances).toHaveLength(3)
    expect(onNetworkChange).toHaveBeenCalledTimes(2)
    expect(onNetworkChange).toHaveBeenLastCalledWith({ willReconnect: true })

    const ws3 = MockWebSocket.instances[2]!
    ws3.simulateOpen()
    ws3.authenticate()
    await flushPromises()

    // 3. iOS visibilityState === "hidden" race: native resumed + network_changed arrive before
    // WebKit flips visibilityState to "visible"; probe latches and runs when visibility becomes visible.
    mockDocument.visibilityState = "hidden"
    channels[0]!.onmessage("suspended")
    channels[0]!.onmessage("resumed")
    channels[0]!.onmessage("network_changed")
    expect(connectionPings(ws3)).toHaveLength(0)

    setVisibility("visible")
    expect(connectionPings(ws3)).toHaveLength(1)
    answerLatestPing(ws3, 1)
    expect(onNetworkChange).toHaveBeenCalledTimes(2)
    cleanupAllEffects()
  })

  it("supports foreground mutation_timeout probes with 10s cooldown, hidden guard, and cleanup", async () => {
    const onNetworkChange = vi.fn()
    const { mod, ws } = await mountAuthenticated({ onNetworkChange })

    // Hidden document ignores mutation_timeout probe.
    mockDocument.visibilityState = "hidden"
    mod.triggerActiveUserWsNetworkProbe("mutation_timeout")
    expect(connectionPings(ws)).toHaveLength(0)

    // Visible document probes once, respects 10s healthy cooldown, then probes again.
    mockDocument.visibilityState = "visible"
    mod.triggerActiveUserWsNetworkProbe("mutation_timeout")
    expect(connectionPings(ws)).toHaveLength(1)
    // Duplicate while validating is deduped.
    mod.triggerActiveUserWsNetworkProbe("mutation_timeout")
    expect(connectionPings(ws)).toHaveLength(1)
    answerLatestPing(ws, 1)
    // Within 10s healthy cooldown -> suppressed.
    mod.triggerActiveUserWsNetworkProbe("mutation_timeout")
    expect(connectionPings(ws)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(mod.WS_NETWORK_PROBE_HEALTHY_COOLDOWN_MS)
    mod.triggerActiveUserWsNetworkProbe("mutation_timeout")
    expect(connectionPings(ws)).toHaveLength(2)
    answerLatestPing(ws, 2)

    // Unmount clears the active probe slot cleanly.
    cleanupAllEffects()
    mod.triggerActiveUserWsNetworkProbe("mutation_timeout")
    expect(connectionPings(ws)).toHaveLength(2)
  })
})
