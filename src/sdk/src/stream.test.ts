import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
  WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED,
} from "@alook/shared/community-contract"
import { createAlookClient } from "./client"
import { FakeSocket } from "./domain-test-helpers"
import { createWebWsController } from "./internal-web-ws"
import {
  ALOOK_STREAM_DEFAULTS,
  createAlookStream,
  type AlookStreamOptions,
  type AlookStreamOutboundFrame,
} from "./stream"
import { createAlookTransport, tokenAuth } from "./transport"

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

const tokenRes = (body: Record<string, unknown> = { userId: "u1", token: "wst1.abc" }, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response

describe("createAlookStream", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.instances = []
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("fails fast synchronously when baseUrl is missing/invalid or WebSocket is unavailable", () => {
    expect(() => createAlookStream({ WebSocket: FakeSocket })).toThrow("AlookStream requires baseUrl")
    expect(() => createAlookStream({ baseUrl: "not-a-url", WebSocket: FakeSocket })).toThrow()
    vi.stubGlobal("WebSocket", undefined)
    expect(() => createAlookStream({ baseUrl: "https://alook.test" })).toThrow(
      "WebSocket implementation is unavailable",
    )
  })

  it("authenticates standalone headless stream with Bearer token and derives wss URL", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const onAuth = vi.fn()
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_secret",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      clientKind: "desktop",
      onAuthenticated: onAuth,
    })

    stream.start()
    await flush()

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe("https://alook.test/api/ws/token")
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer aac_secret")
    expect(init?.credentials).toBe("omit")
    const ws = FakeSocket.instances[0]!
    expect(ws.url).toBe("wss://alook.test/api/ws/user?userId=u1")

    ws.emitAuthOk()
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      type: "auth",
      token: "wst1.abc",
      communityContract: COMMUNITY_CONTRACT_VERSION,
      clientKind: "desktop",
    })
    expect(onAuth).toHaveBeenCalledWith({ isReconnect: false, reconnectDurationMs: 0 })
    expect(stream.isAuthenticated()).toBe(true)
    expect(stream.getPhase()).toBe("authenticated")
    stream.close()
  })

  it("inherits client baseUrl/transport, enforces auth-gated plain send(), and unpacks batch events", async () => {
    vi.stubGlobal("WebSocket", FakeSocket)
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes({ userId: "u2", token: "wst1.x", wsPort: 8789 }))
    const client = createAlookClient({ baseUrl: "http://localhost:3000", token: "aac_dev", fetch: fetchMock })
    const onError = vi.fn()
    const stream = client.createStream({ onError })
    const deleted: string[] = []
    const seenAny: string[] = []
    const offDel = stream.on("community:message.delete", (ev) => { deleted.push(ev.messageId) })
    const offAny = stream.onAny((ev) => { seenAny.push(ev.type) })

    stream.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    expect(ws.url).toBe("ws://localhost:8789/api/ws/user?userId=u2")

    ws.emitOpen()
    expect(stream.send({ type: "client.activity", active: true })).toBe(false)

    ws.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    expect(stream.send([] as unknown as AlookStreamOutboundFrame)).toBe(false)
    expect(stream.send(new Date() as unknown as AlookStreamOutboundFrame)).toBe(false)
    expect(stream.send({ type: "" })).toBe(false)
    expect(stream.send({ type: "community:typing", channelId: "c1" })).toBe(true)
    expect(stream.send({ type: "client.activity", active: true })).toBe(true)
    expect(JSON.parse(ws.sent[1]!)).toMatchObject({
      type: "community:typing",
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    })

    ws.emitMessage({
      type: communityBrowserEventBatchType(),
      events: [{
        type: "community:message.delete",
        messageId: "m1",
        channelId: "c1",
        seq: 1,
        deletedAt: "",
        lastMessageAt: null,
      }],
    })
    await flush()
    expect(deleted).toEqual(["m1"])
    expect(seenAny).toEqual([communityBrowserEventBatchType()])

    ws.throwOnSend = true
    expect(stream.send({ type: "client.activity", active: false })).toBe(false)
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { phase: "send" })
    offDel()
    offAny()
    stream.close()
  })

  it("isolates truthy non-Promise returns, sync throws, and async rejections without dropping frames", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const onError = vi.fn()
    const onDropped = vi.fn()
    const events: unknown[] = []
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onError,
      onDroppedFrame: onDropped,
    })

    stream.on("custom.ev", (m) => events.push(m) as unknown as void)
    stream.on("custom.ev", () => { throw new Error("sync boom") })
    stream.on("custom.ev", () => Promise.reject(new Error("async boom")))
    const healthy = vi.fn()
    stream.on("custom.ev", healthy)
    const anyFn = vi.fn()
    stream.onAny(anyFn)

    stream.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()
    FakeSocket.instances[0]!.emitMessage({ type: "custom.ev", ok: true })
    await flush()

    expect(events).toHaveLength(1)
    expect(healthy).toHaveBeenCalledTimes(1)
    expect(anyFn).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { phase: "listener", eventType: "custom.ev" })
    expect(onDropped).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    stream.close()
  })

  it("clears authenticated state on close() so subsequent start() does not fire spurious onDisconnect", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const onDisconnect = vi.fn()
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onDisconnect,
    })

    stream.start()
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.emitAuthOk()
    stream.close()
    expect(ws1.onopen).toBeNull()
    expect(ws1.onmessage).toBeNull()
    expect(ws1.onclose).toBeNull()
    expect(ws1.onerror).toBeTypeOf("function")

    stream.start()
    await flush()
    FakeSocket.instances[1]!.emitAuthOk()
    expect(onDisconnect).not.toHaveBeenCalled()
    stream.close()
  })

  it("aborts reconnect() if re-entrant onDisconnect closes the stream", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onDisconnect: () => { stream.close() },
    })

    stream.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()
    stream.reconnect()
    await flush()

    expect(FakeSocket.instances).toHaveLength(1)
  })

  it("runs heartbeat ping, room-renew ping, safe send error catch, and liveness timeout recovery", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const onError = vi.fn()
    const onReconnect = vi.fn()
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      heartbeatIntervalMs: 1_000,
      livenessIntervalMs: 500,
      livenessTimeoutMs: 2_500,
      roomRenewIntervalMs: 1_500,
      onError,
      onReconnect,
    })

    stream.start()
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.emitAuthOk()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(ws1.sent.at(-1)).toBe("ping")
    ws1.emitMessage("pong")

    await vi.advanceTimersByTimeAsync(1_000)
    expect(JSON.parse(ws1.sent.at(-1)!)).toMatchObject({ type: "connection.ping", nonce: expect.any(String) })

    ws1.throwOnSend = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { phase: "send" })

    await vi.advanceTimersByTimeAsync(3_000)
    await flush()
    FakeSocket.instances[1]!.emitAuthOk()
    expect(onReconnect).toHaveBeenCalledWith({ reconnectDurationMs: expect.any(Number) })
    stream.close()
  })

  it("drops malformed, pre-auth, duplicate auth.ok, oversized, and contract-mismatch frames", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const dropped = vi.fn()
    const mismatch = vi.fn()
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onDroppedFrame: dropped,
      onContractMismatch: mismatch,
    })

    stream.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitOpen()
    ws.onmessage?.({ data: 123 })
    ws.onmessage?.({ data: "{bad" })
    ws.emitMessage([1])
    ws.emitMessage({ type: "" })
    ws.emitMessage({ type: "early.frame" })
    ws.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    ws.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    ws.emitMessage({
      type: "community:message.create",
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
      pad: "a".repeat(COMMUNITY_BROWSER_EVENT_MAX_BYTES + 10),
    })
    ws.emitMessage({
      type: communityBrowserEventBatchType(),
      pad: "b".repeat(COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES + 10),
    })
    ws.emitMessage({ type: "community:message.create", schemaVersion: COMMUNITY_CONTRACT_VERSION + 2 })
    ws.emitMessage({ type: `community:events.batch.v${COMMUNITY_CONTRACT_VERSION + 1}` })

    expect(dropped.mock.calls.map(([i]) => i.reason)).toEqual([
      "invalid-json",
      "invalid-json",
      "non-object",
      "missing-type",
      "pre-auth-frame",
      "duplicate-auth-ok",
      "oversized",
      "oversized",
      "invalid-payload",
      "invalid-payload",
    ])
    expect(mismatch).toHaveBeenCalledWith(COMMUNITY_CONTRACT_VERSION + 2)
    expect(mismatch).toHaveBeenCalledWith(COMMUNITY_CONTRACT_VERSION + 1)
    stream.close()
  })

  it("routes token/socket errors via onError with zero console.warn and handles 1008/timeouts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onError = vi.fn()
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(tokenRes({}, 500))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(tokenRes({}, 401))
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onError,
    })

    stream.start()
    await flush()
    await vi.advanceTimersByTimeAsync(1_500)
    await flush()
    await vi.advanceTimersByTimeAsync(3_000)
    await flush()

    expect(onError.mock.calls.map(([, c]) => c)).toEqual([
      { phase: "token", status: 500 },
      { phase: "token" },
      { phase: "token", status: 401 },
    ])
    expect(warn).not.toHaveBeenCalled()
    stream.close()
  })

  it("supports internal web controller validation, pause/offline, backpressure 4011, and rotation", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes({ userId: "u1", token: "refreshed" }))
    const onValidated = vi.fn()
    let useCached = true
    const ctrl = createWebWsController({
      transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetchMock }),
      WebSocket: FakeSocket,
      resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
      resolveCredentials: ({ rejectedSessionTag }) => (
        useCached && rejectedSessionTag !== "s1" ? { userId: "u1", token: "cached", sessionTag: "s1" } : undefined
      ),
      maxPendingAdmissions: 1,
      onValidated,
      onMessage: async () => new Promise<void>(() => {}),
    })

    ctrl.start()
    await flush()
    FakeSocket.instances[0]!.emitClose(1008, "Unauthorized")
    await vi.advanceTimersByTimeAsync(1_500)
    await flush()
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://alook.test/api/ws/token?refresh=1")

    useCached = false
    const ws2 = FakeSocket.instances[1]!
    ws2.emitAuthOk()
    expect(ctrl.send({ type: "client.activity", active: true })).toBe(true)
    expect(ctrl.sendRaw('{"type":"client.activity","active":true}')).toBe(true)
    ctrl.pause({ markDisconnected: true, phase: "offline" })
    ctrl.validateConnection()
    const ping = JSON.parse(ws2.sent.at(-1)!) as { nonce: string }
    ws2.emitMessage({ type: "connection.pong", nonce: ping.nonce })
    expect(onValidated).toHaveBeenCalledTimes(1)

    ws2.emitMessage({ type: communityBrowserEventBatchType(), id: "1" })
    ws2.emitMessage({ type: communityBrowserEventBatchType(), id: "2" })
    expect(ws2.closeCalls.at(-1)).toEqual({
      code: WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED,
      reason: "Community admission overloaded",
    })
    ctrl.resetAccount()
    ctrl.close()
  })

  it("ignores injected internal engine options and omits internal defaults on public createAlookStream", async () => {
    expect("validationTimeoutMs" in ALOOK_STREAM_DEFAULTS).toBe(false)
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes({ userId: "real-u1", token: "wst1.real" }))
    const injected = {
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      isPaused: () => true,
      isOffline: () => true,
      resolveCredentials: () => ({ userId: "evil", token: "evil" }),
    } as unknown as AlookStreamOptions

    const stream = createAlookStream(injected)
    expect(stream.getPhase()).toBe("disconnected")
    stream.start()
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(FakeSocket.instances[0]?.url).toBe("wss://alook.test/api/ws/user?userId=real-u1")
    stream.close()
  })

  it("resets phase on close() without spurious callback and re-emits phases on restart", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const phases: string[] = []
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onPhaseChange: (p) => { phases.push(p) },
    })

    expect(stream.getPhase()).toBe("disconnected")
    stream.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()
    expect(stream.getPhase()).toBe("authenticated")

    stream.close()
    expect(stream.getPhase()).toBe("disconnected")
    expect(phases).toEqual(["reconnecting", "authenticated"])

    stream.start()
    await flush()
    FakeSocket.instances[1]!.emitAuthOk()
    expect(phases).toEqual(["reconnecting", "authenticated", "reconnecting", "authenticated"])
    stream.close()
  })

  it("stops heartbeat before onDisconnect and safely catches circular JSON in send()", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const onError = vi.fn()
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      heartbeatIntervalMs: 500,
      onError,
      onDisconnect: () => { vi.advanceTimersByTime(1_500) },
    })

    stream.start()
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.emitAuthOk()
    const circular: Record<string, unknown> = { type: "client.activity" }
    circular.self = circular
    expect(stream.send(circular as AlookStreamOutboundFrame)).toBe(false)
    expect(onError).toHaveBeenCalledWith(expect.any(TypeError), { phase: "send" })

    const sentBeforeClose = ws1.sent.length
    ws1.emitClose(1006, "drop")
    expect(ws1.sent.length).toBe(sentBeforeClose)
    stream.close()
  })

  it("skips onReconnect when onAuthenticated synchronously closes the stream", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const onReconnect = vi.fn()
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onReconnect,
      onAuthenticated: ({ isReconnect }) => {
        if (isReconnect) stream.close()
      },
    })

    stream.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()
    FakeSocket.instances[0]!.emitClose(1006, "drop")
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    FakeSocket.instances[1]!.emitAuthOk()

    expect(onReconnect).not.toHaveBeenCalled()
    expect(stream.isAuthenticated()).toBe(false)
  })

  it("supports 1-RTT cookie upgrade auth with N-1 fallback, race abort, and clean close teardown", async () => {
    expect("upgradeAuthFallbackMs" in ALOOK_STREAM_DEFAULTS).toBe(false)

    // 1. Happy path: 1-RTT server sends auth.ok immediately -> 0 /api/ws/token calls & 0 outbound auth frames
    const fetch1 = vi.fn<typeof fetch>()
    const ctrl1 = createWebWsController({
      transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetch1 }),
      WebSocket: FakeSocket,
      upgradeAuthFallbackMs: 200,
      resolveUrl: (c) =>
        `wss://alook.test/api/ws/user?userId=${c.userId}&communityContract=${COMMUNITY_CONTRACT_VERSION}`,
      resolveCredentials: ({ rejectedSessionTag }) => (
        rejectedSessionTag !== "__cookie__" ? { userId: "u1", token: "", sessionTag: "__cookie__" } : undefined
      ),
    })
    ctrl1.start()
    await flush()
    expect(fetch1).not.toHaveBeenCalled()
    const ws1 = FakeSocket.instances[0]!
    expect(ws1.sent).toEqual([])
    ws1.emitAuthOk()
    expect(ctrl1.isAuthenticated()).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(fetch1).not.toHaveBeenCalled()
    ctrl1.close()

    // 2. N-1 fallback: no auth.ok within upgradeAuthFallbackMs -> fetches /api/ws/token (without ?refresh=1)
    const fetch2 = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenRes({ userId: "u1", token: "fallback-tok" }))
    const onCredRejected = vi.fn()
    const ctrl2 = createWebWsController({
      transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetch2 }),
      WebSocket: FakeSocket,
      upgradeAuthFallbackMs: 200,
      resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
      resolveCredentials: ({ rejectedSessionTag, upgradeAuthUnavailable }) => (
        rejectedSessionTag === null && !upgradeAuthUnavailable
          ? { userId: "u1", token: "", sessionTag: "__cookie__" }
          : undefined
      ),
      onCredentialRejected: onCredRejected,
    })
    ctrl2.start()
    await flush()
    const ws2 = FakeSocket.instances.at(-1)!
    ws2.emitOpen()
    expect(ws2.sent).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    await flush()
    expect(fetch2).toHaveBeenCalledTimes(1)
    expect(fetch2.mock.calls[0]?.[0]).toBe("https://alook.test/api/ws/token")
    expect(ws2.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "auth", token: "fallback-tok", communityContract: COMMUNITY_CONTRACT_VERSION },
    ])
    // If the fallback token itself is rejected with 1008, stops immediately without looping on __cookie__
    ws2.emitClose(1008, "Unauthorized")
    expect(onCredRejected).toHaveBeenCalledTimes(1)
    ctrl2.close()

    // 3. Race: auth.ok arrives while fallback /api/ws/token fetch is in flight -> aborts fetch cleanly
    let aborted = false
    const fetch3 = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true
        reject(new DOMException("Aborted", "AbortError"))
      })
    }))
    const ctrl3 = createWebWsController({
      transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetch3 }),
      WebSocket: FakeSocket,
      upgradeAuthFallbackMs: 100,
      resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
      resolveCredentials: ({ rejectedSessionTag, upgradeAuthUnavailable }) => (
        rejectedSessionTag === null && !upgradeAuthUnavailable
          ? { userId: "u1", token: "", sessionTag: "__cookie__" }
          : undefined
      ),
    })
    ctrl3.start()
    await flush()
    const ws3 = FakeSocket.instances.at(-1)!
    ws3.emitOpen()
    await vi.advanceTimersByTimeAsync(100)
    expect(fetch3).toHaveBeenCalledTimes(1)
    ws3.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    expect(aborted).toBe(true)
    expect(ctrl3.isAuthenticated()).toBe(true)
    ctrl3.close()

    // 4. Race: connectTimeout fires while fallback fetch is in flight -> aborts pendingToken & reconnects cleanly
    let abortedOnTimeout = false
    const fetch4 = vi.fn<typeof fetch>()
      .mockImplementationOnce((_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedOnTimeout = true
          reject(new DOMException("Aborted", "AbortError"))
        })
      }))
      .mockResolvedValueOnce(tokenRes({ userId: "u1", token: "tok-after-timeout" }))
    const ctrl4 = createWebWsController({
      transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetch4 }),
      WebSocket: FakeSocket,
      upgradeAuthFallbackMs: 100,
      reconnectInitMs: 100,
      connectTimeoutMs: 500,
      tokenTimeoutMs: 2_000,
      resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
      resolveCredentials: ({ rejectedSessionTag, upgradeAuthUnavailable }) => (
        rejectedSessionTag === null && !upgradeAuthUnavailable
          ? { userId: "u1", token: "", sessionTag: "__cookie__" }
          : undefined
      ),
    })
    ctrl4.start()
    await flush()
    const ws4 = FakeSocket.instances.at(-1)!
    ws4.emitOpen()
    await vi.advanceTimersByTimeAsync(100)
    expect(fetch4).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(abortedOnTimeout).toBe(true)
    await vi.advanceTimersByTimeAsync(150)
    await flush()
    expect(fetch4).toHaveBeenCalledTimes(2)
    expect(FakeSocket.instances.at(-1)!).not.toBe(ws4)
    ctrl4.close()

    // 5. Transient >upgradeAuthFallbackMs cold start does NOT permanently latch upgradeAuthUnavailable
    const fetch5 = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenRes({ userId: "u1", token: "slow-fallback-tok" }))
    const ctrl5 = createWebWsController({
      transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetch5 }),
      WebSocket: FakeSocket,
      upgradeAuthFallbackMs: 100,
      reconnectInitMs: 100,
      resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
      resolveCredentials: ({ rejectedSessionTag, upgradeAuthUnavailable }) => (
        rejectedSessionTag === null && !upgradeAuthUnavailable
          ? { userId: "u1", token: "", sessionTag: "__cookie__" }
          : undefined
      ),
    })
    ctrl5.start()
    await flush()
    const ws5a = FakeSocket.instances.at(-1)!
    ws5a.emitOpen()
    await vi.advanceTimersByTimeAsync(100)
    await flush()
    expect(fetch5).toHaveBeenCalledTimes(1)
    expect(fetch5.mock.calls[0]?.[0]).toBe("https://alook.test/api/ws/token")
    expect(ws5a.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "auth", token: "slow-fallback-tok", communityContract: COMMUNITY_CONTRACT_VERSION },
    ])
    ws5a.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    expect(ctrl5.isAuthenticated()).toBe(true)

    // Subsequent reconnect must re-attempt 1-RTT upgrade with 0 /api/ws/token calls
    ws5a.emitClose(1006, "network blip")
    await vi.advanceTimersByTimeAsync(200)
    await flush()
    const ws5b = FakeSocket.instances.at(-1)!
    expect(ws5b).not.toBe(ws5a)
    expect(fetch5).toHaveBeenCalledTimes(1)
    ws5b.emitOpen()
    expect(ws5b.sent).toEqual([])
    ws5b.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    expect(ctrl5.isAuthenticated()).toBe(true)
    ctrl5.close()
  })

  it("tightens default heartbeat to 15s and retires zombie sockets within 5s pongTimeoutMs even after recent traffic", async () => {
    expect(ALOOK_STREAM_DEFAULTS.heartbeatIntervalMs).toBe(15_000)
    expect(ALOOK_STREAM_DEFAULTS.pongTimeoutMs).toBe(5_000)
    expect(ALOOK_STREAM_DEFAULTS.livenessTimeoutMs).toBe(20_000)
    expect(ALOOK_STREAM_DEFAULTS.roomRenewIntervalMs).toBe(10 * 60 * 1_000)

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const onDisconnect = vi.fn()
    const onReconnect = vi.fn()
    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      token: "aac_1",
      fetch: fetchMock,
      WebSocket: FakeSocket,
      onDisconnect,
      onReconnect,
    })

    stream.start()
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.emitAuthOk()

    // Normal inbound frame right before heartbeat refreshes lastMessageAt,
    // but an unanswered ping at 15s must still retire the dead socket at 20s (5s pongTimeoutMs).
    await vi.advanceTimersByTimeAsync(14_000)
    ws1.emitMessage({ type: "custom.ev" })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ws1.sent.at(-1)).toBe("ping")
    expect(ws1.closeCalls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(ws1.closeCalls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(ws1.closeCalls).toHaveLength(1)
    expect(onDisconnect).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_000)
    await flush()
    const ws2 = FakeSocket.instances[1]!
    ws2.emitAuthOk()
    expect(onReconnect).toHaveBeenCalledTimes(1)

    // Receiving raw pong cancels the pong timeout and keeps the socket open.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ws2.sent.at(-1)).toBe("ping")
    await vi.advanceTimersByTimeAsync(2_000)
    ws2.emitMessage("pong")
    await vi.advanceTimersByTimeAsync(4_000)
    expect(ws2.closeCalls).toHaveLength(0)
    stream.close()
  })

  it("uses 4.5s reconnect timeout with immediate first retry and clears sleep-jump timeouts", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.99)
    try {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
      const finishes: Array<{ generation: number; outcome: string; errorCode?: string }> = []
      const onClear = vi.fn()
      const ctrl = createWebWsController({
        transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetchMock }),
        WebSocket: FakeSocket,
        resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
        onConnectAttemptFinish: (info) => finishes.push(info),
        onConnectAttemptClear: onClear,
      })

      // Initial connect uses full 10s connectTimeoutMs, then authenticates.
      ctrl.start()
      await flush()
      const ws1 = FakeSocket.instances[0]!
      await vi.advanceTimersByTimeAsync(5_000)
      expect(ws1.closeCalls).toHaveLength(0)
      ws1.emitAuthOk()
      expect(finishes).toEqual([{ generation: 1, outcome: "ok" }])

      // First reconnect attempt times out at 4.5s and re-dials immediately (0ms backoff).
      ctrl.reconnect({ resetBackoff: true })
      await flush()
      const ws2 = FakeSocket.instances[1]!
      expect(ctrl.getStatus().isAwaitingAuth).toBe(true)
      await vi.advanceTimersByTimeAsync(4_499)
      expect(ws2.closeCalls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await flush()
      expect(ws2.closeCalls).toHaveLength(1)
      expect(finishes.at(-1)).toEqual({ generation: 2, outcome: "timeout", errorCode: "connect_timeout" })
      expect(FakeSocket.instances).toHaveLength(3)

      // Second consecutive reconnect attempt uses full 10s connectTimeoutMs and waits in backoff.
      const ws3 = FakeSocket.instances[2]!
      await vi.advanceTimersByTimeAsync(4_500)
      expect(ws3.closeCalls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(5_500)
      await flush()
      expect(ws3.closeCalls).toHaveLength(1)
      expect(finishes.at(-1)).toEqual({ generation: 3, outcome: "timeout", errorCode: "connect_timeout" })
      expect(FakeSocket.instances).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(1_000)
      await flush()
      expect(FakeSocket.instances).toHaveLength(4)

      // OS sleep jump during connect timer clears telemetry and re-dials immediately without connect_timeout.
      const ws4 = FakeSocket.instances[3]!
      const finishCountBeforeSleep = finishes.length
      onClear.mockClear()
      const realDateNow = Date.now()
      vi.setSystemTime(realDateNow + 35_000)
      await vi.advanceTimersByTimeAsync(10_000)
      await flush()
      expect(ws4.closeCalls).toHaveLength(1)
      expect(onClear).toHaveBeenCalledTimes(1)
      expect(finishes).toHaveLength(finishCountBeforeSleep)
      expect(FakeSocket.instances).toHaveLength(5)
      ctrl.close()

      // WebSocket constructor throw increments reconnectAttempt and reports ws_create_failed.
      const errFinishes: Array<{ outcome: string; errorCode?: string }> = []
      const ThrowingWs = class {
        constructor() {
          throw new Error("ws create failed")
        }
      } as unknown as typeof FakeSocket
      const brokenCtrl = createWebWsController({
        transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetchMock }),
        WebSocket: ThrowingWs,
        resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
        onConnectAttemptFinish: (info) => errFinishes.push(info),
      })
      brokenCtrl.start()
      await flush()
      expect(errFinishes).toEqual([{ generation: 1, outcome: "error", errorCode: "ws_create_failed" }])
      brokenCtrl.close()
    } finally {
      randomSpy.mockRestore()
    }
  })

  it("extends first-reconnect timeout from 4.5s to full connectTimeoutMs after ws.onopen succeeds", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.99)
    try {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
      const finishes: Array<{ generation: number; outcome: string; errorCode?: string }> = []
      const onClear = vi.fn()
      const ctrl = createWebWsController({
        transport: createAlookTransport({ baseUrl: "https://alook.test", auth: tokenAuth("t"), fetch: fetchMock }),
        WebSocket: FakeSocket,
        resolveUrl: (c) => `wss://alook.test/api/ws/user?userId=${c.userId}`,
        onConnectAttemptFinish: (info) => finishes.push(info),
        onConnectAttemptClear: onClear,
      })

      ctrl.start()
      await flush()
      FakeSocket.instances[0]!.emitAuthOk()

      // First reconnect opens at 200ms while auth.ok is held until 6_000ms: must survive past 4.5s without redialing.
      ctrl.reconnect({ resetBackoff: true })
      await flush()
      const ws2 = FakeSocket.instances[1]!
      await vi.advanceTimersByTimeAsync(200)
      ws2.emitOpen()
      await vi.advanceTimersByTimeAsync(5_800)
      expect(ws2.closeCalls).toHaveLength(0)
      expect(FakeSocket.instances).toHaveLength(2)
      expect(ctrl.getStatus().isAwaitingAuth).toBe(true)

      ws2.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
      expect(ctrl.isAuthenticated()).toBe(true)
      expect(finishes.at(-1)).toEqual({ generation: 2, outcome: "ok" })

      // Without auth.ok after onopen, it still times out at 10_000ms total and backs off (no immediate retry).
      ctrl.reconnect({ resetBackoff: true })
      await flush()
      const ws3 = FakeSocket.instances[2]!
      await vi.advanceTimersByTimeAsync(200)
      ws3.emitOpen()
      await vi.advanceTimersByTimeAsync(9_799)
      expect(ws3.closeCalls).toHaveLength(0)
      expect(FakeSocket.instances).toHaveLength(3)

      await vi.advanceTimersByTimeAsync(1)
      await flush()
      expect(ws3.closeCalls).toHaveLength(1)
      expect(finishes.at(-1)).toEqual({ generation: 3, outcome: "timeout", errorCode: "connect_timeout" })
      expect(FakeSocket.instances).toHaveLength(3)

      await vi.advanceTimersByTimeAsync(1_000)
      await flush()
      expect(FakeSocket.instances).toHaveLength(4)

      // OS sleep jump while awaiting auth.ok after onopen still clears telemetry and redials immediately.
      FakeSocket.instances[3]!.emitAuthOk()
      ctrl.reconnect({ resetBackoff: true })
      await flush()
      const ws5 = FakeSocket.instances[4]!
      await vi.advanceTimersByTimeAsync(200)
      ws5.emitOpen()
      const finishCountBeforeSleep = finishes.length
      onClear.mockClear()
      vi.setSystemTime(Date.now() + 35_000)
      await vi.advanceTimersByTimeAsync(9_800)
      await flush()
      expect(ws5.closeCalls).toHaveLength(1)
      expect(onClear).toHaveBeenCalledTimes(1)
      expect(finishes).toHaveLength(finishCountBeforeSleep)
      expect(FakeSocket.instances).toHaveLength(6)

      // If onopen fires after a 12s wall-clock stall, auth.ok gets a 4.5s floor instead of collapsing to 1ms.
      FakeSocket.instances[5]!.emitAuthOk()
      ctrl.reconnect({ resetBackoff: true })
      await flush()
      const ws7 = FakeSocket.instances[6]!
      vi.setSystemTime(Date.now() + 12_000)
      ws7.emitOpen()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(ws7.closeCalls).toHaveLength(0)
      expect(ctrl.getStatus().isAwaitingAuth).toBe(true)
      ws7.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
      expect(ctrl.isAuthenticated()).toBe(true)
      expect(finishes.at(-1)).toEqual({ generation: 7, outcome: "ok" })

      // If auth.ok never arrives after a 12s stall, the 4.5s floor expires cleanly as connect_timeout.
      ctrl.reconnect({ resetBackoff: true })
      await flush()
      const ws8 = FakeSocket.instances[7]!
      vi.setSystemTime(Date.now() + 12_000)
      ws8.emitOpen()
      await vi.advanceTimersByTimeAsync(4_499)
      expect(ws8.closeCalls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      await flush()
      expect(ws8.closeCalls).toHaveLength(1)
      expect(finishes.at(-1)).toEqual({ generation: 8, outcome: "timeout", errorCode: "connect_timeout" })
      ctrl.close()
    } finally {
      randomSpy.mockRestore()
    }
  })
})
