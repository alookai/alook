import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_VERSION, communityBrowserEventBatchType } from "@alook/shared/community-contract"
import {
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED,
} from "@alook/shared/community-ws-frame"
import { createAlookClient } from "./client"
import { createAlookStream, type AlookStreamOptions, type AlookStreamSocketLike } from "./stream"

class FakeSocket implements AlookStreamSocketLike {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static instances: FakeSocket[] = []
  readyState = FakeSocket.CONNECTING
  sent: string[] = []
  closeCalls: Array<{ code?: number; reason?: string }> = []
  throwOnSend = false
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null

  constructor(public readonly url: string) {
    FakeSocket.instances.push(this)
  }

  send(data: string) {
    if (this.throwOnSend) throw new Error("send boom")
    this.sent.push(data)
  }

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
  }

  emitOpen() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.({})
  }

  emitMessage(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) })
  }

  emitAuthOk(contract: number = COMMUNITY_CONTRACT_VERSION) {
    this.emitOpen()
    this.emitMessage({ type: "auth.ok", communityContract: contract })
  }

  emitClose(code = 1006, reason = "") {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

const tokenRes = (body: Record<string, unknown> = { userId: "u1", token: "wst1.abc" }, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response

const fastCreds = () => ({ userId: "u1", token: "t1" })

const makeStream = (overrides: AlookStreamOptions = {}) => createAlookStream({
  baseUrl: "https://alook.test",
  WebSocket: FakeSocket,
  resolveCredentials: fastCreds,
  ...overrides,
})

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

  it("authenticates headless client with Bearer token and derives wss URL", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes())
    const client = createAlookClient({ baseUrl: "https://alook.test", token: "aac_secret", fetch: fetchMock })
    const onAuth = vi.fn()
    const stream = client.createStream({ WebSocket: FakeSocket, clientKind: () => "desktop", onAuthenticated: onAuth })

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

  it("dispatches typed on() and onAny() listeners and cleans up on unsubscribe", async () => {
    const dropped = vi.fn()
    const stream = makeStream({ onDroppedFrame: dropped })
    const typed = vi.fn().mockRejectedValueOnce(new Error("typed-err"))
    const any = vi.fn().mockRejectedValueOnce(new Error("any-err"))
    const offTyped = stream.on("community:ping", typed)
    const offAny = stream.onAny(any)

    stream.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()

    ws.emitMessage({ type: "community:ping", schemaVersion: COMMUNITY_CONTRACT_VERSION, v: 1 })
    await flush()
    expect(typed).toHaveBeenCalledTimes(1)
    expect(any).toHaveBeenCalledTimes(1)
    expect(dropped).toHaveBeenCalledTimes(2)

    offTyped()
    offAny()
    ws.emitMessage({ type: "community:ping", schemaVersion: COMMUNITY_CONTRACT_VERSION, v: 2 })
    expect(typed).toHaveBeenCalledTimes(1)
    expect(any).toHaveBeenCalledTimes(1)
    stream.close()
  })

  it("derives ws URL with localhost wsPort override and works with globalThis.WebSocket", async () => {
    vi.stubGlobal("WebSocket", FakeSocket)
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(tokenRes({ userId: "u2", token: "wst1.x", wsPort: 8789 }))
    const client = createAlookClient({ baseUrl: "http://localhost:3000", token: "aac_dev", fetch: fetchMock })
    const stream = client.createStream()

    stream.start()
    await flush()

    const ws = FakeSocket.instances[0]!
    expect(ws.url).toBe("ws://localhost:8789/api/ws/user?userId=u2")
    ws.emitAuthOk()
    expect(stream.send({ type: "community:typing", channelId: "c1" })).toBe(true)
    expect(stream.send({ type: "client.activity", active: true })).toBe(true)
    expect(stream.send('{"type":"raw"}')).toBe(true)
    expect(JSON.parse(ws.sent[1]!)).toEqual({
      type: "community:typing",
      channelId: "c1",
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    })
    expect(JSON.parse(ws.sent[2]!)).toEqual({ type: "client.activity", active: true })
    expect(ws.sent[3]).toBe('{"type":"raw"}')
    stream.close()
    expect(stream.send({ type: "client.activity", active: false })).toBe(false)
  })

  it("handles missing baseUrl, missing WebSocket, and ws.onopen send/offline failures", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const finish = vi.fn()
    const s1 = createAlookStream({
      WebSocket: FakeSocket,
      resolveCredentials: fastCreds,
      onConnectAttemptFinish: finish,
    })
    s1.start()
    await flush()
    expect(finish).toHaveBeenCalledWith({ generation: 1, outcome: "error", errorCode: "ws_create_failed" })
    s1.close()

    vi.stubGlobal("WebSocket", undefined)
    const finish2 = vi.fn()
    const s2 = createAlookStream({
      baseUrl: "wss://alook.test",
      resolveCredentials: fastCreds,
      onConnectAttemptFinish: finish2,
    })
    s2.start()
    await flush()
    expect(finish2).toHaveBeenCalledWith({ generation: 1, outcome: "error", errorCode: "ws_create_failed" })
    s2.close()

    let offline = false
    const s3 = createAlookStream({
      baseUrl: "wss://alook.test",
      WebSocket: FakeSocket,
      isOffline: () => offline,
      resolveCredentials: fastCreds,
    })
    s3.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.throwOnSend = true
    ws.emitOpen()
    expect(ws.closeCalls).toHaveLength(1)

    offline = true
    ws.throwOnSend = false
    ws.emitOpen()
    expect(ws.closeCalls).toHaveLength(2)
    s3.close()
  })

  it("runs heartbeat ping, room-renew connection.ping, and liveness timeout recovery", async () => {
    const onDisconnect = vi.fn()
    const stream = makeStream({
      heartbeatIntervalMs: 1_000,
      livenessIntervalMs: 500,
      livenessTimeoutMs: 2_500,
      roomRenewIntervalMs: 1_500,
      onDisconnect,
    })
    stream.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(ws.sent.at(-1)).toBe("ping")
    ws.emitMessage("pong")

    await vi.advanceTimersByTimeAsync(1_000)
    expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({ type: "connection.ping", nonce: expect.any(String) })

    await vi.advanceTimersByTimeAsync(3_000)
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(ws.closeCalls).toHaveLength(1)
    stream.close()
  })

  it("validates active socket via connection.ping/pong and reconnects on send error or timeout", async () => {
    const onValidated = vi.fn()
    const stream = makeStream({ validationTimeoutMs: 500, onValidated })
    stream.start()
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.emitAuthOk()

    stream.pause({ markDisconnected: true, phase: "offline" })
    await vi.advanceTimersByTimeAsync(100)
    stream.validateConnection()
    stream.validateConnection()
    const ping = JSON.parse(ws1.sent.at(-1)!) as { type: string; nonce: string }
    ws1.emitMessage({ type: "connection.pong", nonce: "wrong" })
    expect(onValidated).not.toHaveBeenCalled()
    ws1.emitMessage({ type: "connection.pong", nonce: ping.nonce })
    expect(onValidated).toHaveBeenCalledWith({ reconnectDurationMs: 100 })

    ws1.throwOnSend = true
    stream.validateConnection()
    await flush()
    expect(FakeSocket.instances).toHaveLength(2)

    FakeSocket.instances[1]!.emitAuthOk()
    stream.validateConnection()
    await vi.advanceTimersByTimeAsync(500)
    await flush()
    expect(FakeSocket.instances).toHaveLength(3)
    stream.close()
  })

  it("drops malformed, pre-auth, duplicate auth.ok, and oversized frames safely", async () => {
    const dropped = vi.fn()
    const stream = makeStream({ onDroppedFrame: dropped })
    stream.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitOpen()

    ws.onmessage?.({ data: 123 })
    ws.onmessage?.({ data: "{bad-json" })
    ws.emitMessage([1, 2])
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

    expect(dropped.mock.calls.map(([info]) => info.reason)).toEqual([
      "invalid-json",
      "invalid-json",
      "non-object",
      "missing-type",
      "pre-auth-frame",
      "duplicate-auth-ok",
      "oversized",
      "oversized",
    ])
    stream.close()
  })

  it("handles contract mismatches across auth.error, auth.ok, batches, and single events", async () => {
    const mismatch = vi.fn()
    const stream = makeStream({ onContractMismatch: mismatch })
    stream.start()
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.emitOpen()
    ws1.emitMessage({ type: "auth.error", communityContract: COMMUNITY_CONTRACT_VERSION - 1 })
    ws1.emitClose(1008, "Unsupported community contract")
    await vi.advanceTimersByTimeAsync(2_000)
    expect(FakeSocket.instances).toHaveLength(2)

    const ws2 = FakeSocket.instances[1]!
    ws2.emitAuthOk()
    ws2.emitMessage({ type: `community:events.batch.v${COMMUNITY_CONTRACT_VERSION + 1}` })
    ws2.emitClose(1000)
    expect(mismatch).toHaveBeenCalledWith(COMMUNITY_CONTRACT_VERSION + 1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeSocket.instances).toHaveLength(2)

    stream.reset()
    stream.start()
    await flush()
    const ws3 = FakeSocket.instances[2]!
    ws3.emitAuthOk()
    ws3.emitMessage({ type: "community:message.create", schemaVersion: COMMUNITY_CONTRACT_VERSION + 2 })
    expect(mismatch).toHaveBeenCalledWith(COMMUNITY_CONTRACT_VERSION + 2)
    stream.close()
  })

  it("serializes community batches, enforces backpressure 4011, and handles callback errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const dropped = vi.fn()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => { releaseFirst = r })
    const order: string[] = []
    const stream = makeStream({
      maxPendingAdmissions: 2,
      onDroppedFrame: dropped,
      onMessage: async (msg, assertCurrent) => {
        if (msg.id === "b1") {
          await firstGate
          assertCurrent?.()
        }
        order.push(String(msg.id ?? msg.type))
      },
    })
    stream.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()

    const batchType = communityBrowserEventBatchType()
    ws.emitMessage({ type: batchType, id: "b1" })
    ws.emitMessage({ type: batchType, id: "b2" })
    ws.emitMessage({ type: batchType, id: "b3" })
    expect(ws.closeCalls.at(-1)).toEqual({
      code: WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED,
      reason: "Community admission overloaded",
    })

    stream.setOptions({
      onMessage: (msg) => {
        if (msg.type === "bad type!") throw new Error("hidden")
        if (msg.type === "async.fail") return Promise.reject(new Error("hidden"))
      },
    })
    releaseFirst()
    await flush()
    expect(order).toEqual([])

    stream.reconnect({ clearCredentialRetry: true })
    await flush()
    const ws2 = FakeSocket.instances[1]!
    ws2.emitAuthOk()
    ws2.emitMessage({ type: "bad type!" })
    ws2.emitMessage({ type: "async.fail" })
    await flush()
    expect(warn).toHaveBeenCalledWith("[ws] message callback threw", { type: "unknown" })
    expect(dropped).toHaveBeenCalledWith(expect.objectContaining({ reason: "invalid-payload" }))
    stream.close()
  })

  it("handles token HTTP errors, viewer mismatch, and 1008 refresh rotation", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const rejected = vi.fn()
    const finish = vi.fn()
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(tokenRes({ userId: "u1", token: "wst1.refreshed" }))
      .mockResolvedValueOnce(tokenRes({ userId: "other", token: "wst1.x" }))
      .mockResolvedValueOnce(new Response("no", { status: 401 }))
      .mockRejectedValueOnce(new Error("net down"))
    const client = createAlookClient({ baseUrl: "https://alook.test", token: "aac_1", fetch: fetchMock })
    let useCached = true
    const stream = client.createStream({
      WebSocket: FakeSocket,
      resolveCredentials: ({ rejectedCredentialId }) => (
        useCached && rejectedCredentialId !== "c1" ? { userId: "u1", token: "cached", credentialId: "c1" } : undefined
      ),
      acceptCredentials: (creds) => creds.userId === "u1",
      onCredentialRejected: rejected,
      onConnectAttemptFinish: finish,
    })

    stream.start()
    await flush()
    FakeSocket.instances[0]!.emitClose(1008, "Unauthorized")
    await vi.advanceTimersByTimeAsync(1_500)
    await flush()
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://alook.test/api/ws/token?refresh=1")

    useCached = false
    stream.reconnect({ clearCredentialRetry: true })
    await flush()
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error", errorCode: "viewer_mismatch" }))
    expect(rejected).toHaveBeenCalledWith({ reason: "viewer_mismatch" })

    stream.reconnect({ clearCredentialRetry: true })
    await flush()
    expect(rejected).toHaveBeenCalledWith({ fromHttp: true, status: 401 })

    stream.resetCredentialState()
    stream.start()
    await flush()
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error", errorCode: "token_fetch_failed" }))
    stream.close()
  })

  it("handles token timeout, connect timeout, pause/resume, and close states", async () => {
    const finish = vi.fn()
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
      }))
    const client = createAlookClient({ baseUrl: "https://alook.test", token: "aac_1", fetch: fetchMock })
    const stream = client.createStream({
      WebSocket: FakeSocket,
      tokenTimeoutMs: 200,
      onConnectAttemptFinish: finish,
    })

    stream.start()
    await vi.advanceTimersByTimeAsync(200)
    expect(finish).toHaveBeenCalledWith({ generation: 1, outcome: "timeout", errorCode: "token_timeout" })
    stream.close()

    let offline = false
    const stream2 = makeStream({
      connectTimeoutMs: 250,
      isOffline: () => offline,
      onConnectAttemptFinish: finish,
    })
    stream2.start()
    await flush()
    expect(stream2.getStatus().isAwaitingAuth).toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ outcome: "timeout", errorCode: "connect_timeout" }))

    stream2.pause({ retireSocket: true, phase: "suspended" })
    expect(stream2.getPhase()).toBe("suspended")
    offline = true
    stream2.reconnect()
    expect(stream2.getPhase()).toBe("offline")
    stream2.invalidateAndRetire(false)
    stream2.close()
  })

  it("retries on HTTP 500, rejects mismatched auth.ok, and stops on uncached 1008 Unauthorized", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const rejected = vi.fn()
    const dropped = vi.fn()
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(tokenRes({}, 500))
      .mockResolvedValueOnce(tokenRes({ userId: "u1", token: "wst1.ok" }))
    const client = createAlookClient({ baseUrl: "https://alook.test", token: "aac_1", fetch: fetchMock })
    const stream = client.createStream({
      WebSocket: FakeSocket,
      onCredentialRejected: rejected,
      onDroppedFrame: dropped,
    })

    stream.start()
    await flush()
    await vi.advanceTimersByTimeAsync(1_500)
    await flush()
    const ws1 = FakeSocket.instances[0]!
    ws1.onerror?.({})
    ws1.emitOpen()
    ws1.emitMessage({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION + 1 })
    expect(dropped).toHaveBeenCalledWith(expect.objectContaining({ reason: "invalid-payload" }))

    stream.reset()
    fetchMock.mockResolvedValueOnce(tokenRes({ userId: "u1", token: "wst1.bad" }))
    stream.start()
    await flush()
    FakeSocket.instances[1]!.emitClose(1008, "Unauthorized")
    expect(rejected).toHaveBeenCalledWith({ reason: "Unauthorized" })
    stream.close()
  })

  it("handles paused start, non-retiring pause, offline pause, and close-during-validation", async () => {
    let paused = true
    const stream = makeStream({ isPaused: () => paused })
    stream.start()
    expect(stream.getPhase()).toBe("suspended")

    paused = false
    stream.start()
    await flush()
    const ws1 = FakeSocket.instances[0]!
    stream.pause({ markDisconnected: true, phase: "offline" })
    expect(ws1.closeCalls).toHaveLength(1)

    stream.reconnect({ resetBackoff: true, keepRejectedCredential: true })
    await flush()
    const ws2 = FakeSocket.instances[1]!
    ws2.emitAuthOk()
    stream.pause({ retireSocket: false, phase: "suspended" })
    expect(ws2.closeCalls).toHaveLength(0)

    stream.validateConnection()
    ws2.emitClose(1006, "dropped")
    await flush()
    expect(FakeSocket.instances).toHaveLength(3)
    stream.close()
  })
})
