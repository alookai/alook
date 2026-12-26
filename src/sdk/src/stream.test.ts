import { afterEach, describe, expect, it, vi } from "vitest"
import {
  COMMUNITY_CONTRACT_VERSION,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEvent,
  encodeCommunityBrowserEventBatch,
  prepareCommunityDeliveryEvents,
  WS_EVENTS,
} from "@alook/shared"
import { createAlookStream } from "./stream"

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readyState = 0
  sent: string[] = []
  closed = false
  closeCode?: number
  closeReason?: string
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = 1
    this.onopen?.(new Event("open"))
  }

  receive(data: unknown) {
    const payload = typeof data === "string" ? data : JSON.stringify(data)
    this.onmessage?.({ data: payload } as MessageEvent)
  }

  receiveRaw(data: unknown) {
    this.onmessage?.({ data } as MessageEvent)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close(code = 1000, reason = "") {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.closeCode = code
    this.closeReason = reason
    this.onclose?.({ code, reason } as CloseEvent)
  }
}

afterEach(() => {
  FakeWebSocket.instances = []
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("@alook/sdk stream", () => {
  it("authenticates, dispatches single events and atomic batches with operationId dedup, and handles send/pause/resume/disconnect", async () => {
    vi.useFakeTimers()
    const states: string[] = []
    const onAuthenticated = vi.fn()
    const onDisconnect = vi.fn()
    const onDroppedFrame = vi.fn()

    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      getToken: async () => ({ userId: "u1", token: "tok_1" }),
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      pingIntervalMs: 1_000,
      roomRenewIntervalMs: 2_000,
      livenessTimeoutMs: 5_000,
      onStateChange: (s) => states.push(s),
      onAuthenticated,
      onDisconnect,
      onDroppedFrame,
    })

    const typedEvents: unknown[] = []
    const anyEvents: unknown[] = []
    const offTyped = stream.on(WS_EVENTS.SCHEDULE_CHANGED, (event) => typedEvents.push(event))
    const offAny = stream.onAny((event) => anyEvents.push(event))

    expect(stream.getState()).toBe("idle")
    expect(stream.send({ type: "noop" })).toBe(false)

    stream.connect()
    await vi.advanceTimersByTimeAsync(0)
    const ws = FakeWebSocket.instances[0]!
    expect(ws.url).toBe("wss://alook.test/api/ws/user?userId=u1")

    ws.open()
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      type: "auth",
      token: "tok_1",
      communityContract: COMMUNITY_CONTRACT_VERSION,
      clientKind: "sdk",
    })

    // Pre-auth frame is dropped
    ws.receive({ type: WS_EVENTS.SCHEDULE_CHANGED, schemaVersion: COMMUNITY_CONTRACT_VERSION })
    expect(onDroppedFrame).toHaveBeenCalledWith("pre-auth-frame", expect.any(Object))

    ws.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    expect(stream.getState()).toBe("authenticated")
    expect(onAuthenticated).toHaveBeenCalledWith({ reconnect: false, reconnectDurationMs: 0 })

    // Duplicate auth.ok dropped
    ws.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    expect(onDroppedFrame).toHaveBeenCalledWith("duplicate-auth-ok", expect.any(Object))

    // Valid send while authenticated
    expect(stream.send({ type: "agent:interrupt", botId: "b1" })).toBe(true)
    expect(stream.send("raw-ping")).toBe(true)

    // Non-string, invalid JSON, non-object, missing type, unknown event, bad connection.pong
    ws.receiveRaw(new ArrayBuffer(2))
    ws.receive("{bad")
    ws.receive("[]")
    ws.receive({ type: "" })
    ws.receive({ type: "unknown.event" })
    ws.receive({ type: "connection.pong" })
    ws.receive("pong")

    // Single community event
    const scheduleEvt = { type: WS_EVENTS.SCHEDULE_CHANGED, eventId: "ev_1", reason: "created" as const }
    const encoded = encodeCommunityBrowserEvent(scheduleEvt)
    expect(encoded.ok).toBe(true)
    if (encoded.ok) {
      ws.receive(encoded.body)
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(typedEvents).toHaveLength(1)
    expect(anyEvents).toHaveLength(1)

    // Atomic batch admission + duplicate operationId dedup
    const prepared = await prepareCommunityDeliveryEvents([scheduleEvt])
    expect(prepared.ok).toBe(true)
    const opId = await deriveCommunityDeliveryOperationId("sdk-stream-test-op-1")
    const batchEncoded = prepared.ok
      ? await encodeCommunityBrowserEventBatch({
          operationId: opId,
          operationDigest: prepared.prepared.digest,
          events: [scheduleEvt],
        })
      : null
    expect(batchEncoded?.ok).toBe(true)
    if (batchEncoded?.ok) {
      ws.receive(batchEncoded.body)
      ws.receive(batchEncoded.body)
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      }
    }
    expect(typedEvents).toHaveLength(2)

    // Heartbeat ping + room renew ping
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ws.sent).toContain("ping")
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ws.sent.some((frame) => frame.includes('"connection.ping"'))).toBe(true)

    offTyped()
    offAny()

    // Pause & resume
    stream.pause()
    expect(stream.getState()).toBe("paused")
    expect(onDisconnect).toHaveBeenCalledOnce()

    stream.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeWebSocket.instances).toHaveLength(2)
    FakeWebSocket.instances[1]!.open()
    FakeWebSocket.instances[1]!.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    expect(onAuthenticated).toHaveBeenCalledWith(expect.objectContaining({ reconnect: true }))

    stream.disconnect()
    expect(stream.getState()).toBe("closed")
    expect(states).toContain("authenticated")
  })

  it("supports awaitAsyncRequest resolution, timeout, abort, and disconnect rejection", async () => {
    vi.useFakeTimers()
    const stream = createAlookStream({
      baseUrl: "http://127.0.0.1:3000",
      getToken: async () => ({ userId: "u1", token: "t1", wsPort: 3001 }),
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
    })

    stream.connect()
    await vi.advanceTimersByTimeAsync(0)
    const ws = FakeWebSocket.instances[0]!
    expect(ws.url).toBe("ws://127.0.0.1:3001/api/ws/user?userId=u1")
    ws.open()
    ws.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })

    const waiter = stream.awaitAsyncRequest("req-1", WS_EVENTS.BOT_PII, 5_000)
    const piiEvent = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_PII,
      requestId: "req-1",
      botId: "b1",
      machineId: "m1",
      result: { status: "complete", snapshot: { revision: 1, plugins: [] } },
    })
    expect(piiEvent.ok).toBe(true)
    if (piiEvent.ok) {
      ws.receive(piiEvent.body)
    }
    const resolved = await waiter
    expect(resolved.requestId).toBe("req-1")

    const timeoutWaiter = stream.awaitAsyncRequest("req-timeout", WS_EVENTS.BOT_PII, 200).catch((e) => e)
    await vi.advanceTimersByTimeAsync(250)
    await expect(timeoutWaiter).resolves.toMatchObject({ name: "TimeoutError" })

    const ac = new AbortController()
    const abortWaiter = stream.awaitAsyncRequest("req-abort", WS_EVENTS.BOT_PII, 5_000, ac.signal).catch((e) => e)
    ac.abort()
    await expect(abortWaiter).resolves.toMatchObject({ name: "AbortError" })

    const disconnectWaiter = stream.awaitAsyncRequest("req-close", WS_EVENTS.BOT_PII, 5_000).catch((e) => e)
    stream.disconnect()
    await expect(disconnectWaiter).resolves.toMatchObject({ name: "AbortError" })
    await expect(stream.awaitAsyncRequest("req-after", WS_EVENTS.BOT_PII)).rejects.toMatchObject({ name: "AbortError" })
  })

  it("handles auth.error schema mismatch, 1008 refresh, token error reconnect, and liveness timeout", async () => {
    vi.useFakeTimers()
    const onSchemaMismatch = vi.fn()
    const getToken = vi
      .fn<({ refresh }: { refresh: boolean; signal: AbortSignal }) => Promise<{ userId: string; token: string; wsUrl?: string }>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ userId: "u1", token: "tok_bad", wsUrl: "wss://ws.alook.test/api/ws/user" })
      .mockResolvedValueOnce({ userId: "u1", token: "tok_good", wsUrl: "wss://ws.alook.test/api/ws/user" })
      .mockResolvedValue({ userId: "u1", token: "tok_next", wsUrl: "wss://ws.alook.test/api/ws/user" })

    const stream = createAlookStream({
      baseUrl: "https://alook.test",
      getToken,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      reconnectInitMs: 100,
      reconnectMaxMs: 200,
      livenessTimeoutMs: 500,
      pingIntervalMs: 1_000,
      onSchemaMismatch,
    })

    stream.connect()
    await vi.advanceTimersByTimeAsync(200)
    expect(FakeWebSocket.instances).toHaveLength(1)
    const ws1 = FakeWebSocket.instances[0]!
    expect(ws1.url).toBe("wss://ws.alook.test/api/ws/user?userId=u1")
    ws1.open()
    ws1.close(1008, "Unauthorized")

    await vi.advanceTimersByTimeAsync(300)
    expect(getToken).toHaveBeenCalledWith(expect.objectContaining({ refresh: true }))
    const ws2 = FakeWebSocket.instances[1]!
    ws2.open()
    ws2.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })

    // Trigger liveness timeout
    await vi.advanceTimersByTimeAsync(1_200)
    expect(ws2.closed).toBe(true)

    await vi.advanceTimersByTimeAsync(300)
    const ws3 = FakeWebSocket.instances[2]!
    ws3.open()
    ws3.receive({ type: "auth.error", communityContract: COMMUNITY_CONTRACT_VERSION + 1 })
    expect(onSchemaMismatch).toHaveBeenCalledWith(COMMUNITY_CONTRACT_VERSION + 1)
    expect(stream.getState()).toBe("closed")
  })

  it("covers oversized frames, contract mismatch on auth.ok/events, invalid batches/events, connect/token timeouts, and overload close", async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const dropped: string[] = []
    const onSchemaMismatch = vi.fn()
    let throwOnConstruct = true
    class EdgeWebSocket extends FakeWebSocket {
      constructor(url: string) {
        if (throwOnConstruct) {
          throwOnConstruct = false
          throw new Error("ws ctor failed")
        }
        super(url)
      }
    }
    const stream = createAlookStream({
      baseUrl: "wss://alook.test/custom-ws",
      getToken: async ({ signal }) => {
        if (signal.aborted) throw new DOMException("aborted", "AbortError")
        return { userId: "u1", token: "t1" }
      },
      WebSocket: EdgeWebSocket as unknown as typeof WebSocket,
      reconnectInitMs: 50,
      reconnectMaxMs: 100,
      connectTimeoutMs: 200,
      tokenTimeoutMs: 200,
      onDroppedFrame: (reason) => dropped.push(reason),
      onSchemaMismatch,
    })

    stream.connect()
    // First attempt throws in WebSocket ctor -> schedules reconnect (delay = 25ms)
    await vi.advanceTimersByTimeAsync(40)
    expect(FakeWebSocket.instances).toHaveLength(1)
    const ws1 = FakeWebSocket.instances[0]!
    expect(ws1.url).toBe("wss://alook.test/custom-ws?userId=u1")
    // Connect timeout triggers before auth.ok (200ms) -> schedules reconnect (delay = 50ms)
    await vi.advanceTimersByTimeAsync(210)
    expect(ws1.closed).toBe(true)

    // Reconnect opens ws2 (at +50ms, well before its 200ms connect timeout)
    await vi.advanceTimersByTimeAsync(60)
    const ws2 = FakeWebSocket.instances[1]!
    ws2.open()
    // auth.ok with behind contract -> reconnects (delay = 50ms)
    ws2.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION - 1 })
    expect(ws2.closed).toBe(true)

    await vi.advanceTimersByTimeAsync(60)
    const ws3 = FakeWebSocket.instances[2]!
    ws3.open()
    ws3.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })

    // Valid connection.pong ignored cleanly
    ws3.receive({ type: "connection.pong", nonce: "n1" })
    // Oversized single event
    ws3.receive(
      JSON.stringify({
        type: WS_EVENTS.SCHEDULE_CHANGED,
        schemaVersion: COMMUNITY_CONTRACT_VERSION,
        pad: "x".repeat(70_000),
      }),
    )
    expect(dropped).toContain("oversized")

    // Invalid single event payload
    ws3.receive({ type: WS_EVENTS.SCHEDULE_CHANGED, schemaVersion: COMMUNITY_CONTRACT_VERSION, eventId: "" })
    await Promise.resolve()
    expect(dropped).toContain("invalid-payload")

    // Invalid batch payload
    ws3.receive({
      type: `community:events.batch.v${COMMUNITY_CONTRACT_VERSION}`,
      operationId: "bad",
      operationDigest: "bad",
      wireDigest: "bad",
      events: [],
    })
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(dropped).toContain("invalid-operation-id")

    // Wrong schemaVersion on event triggers contract rejection (server ahead -> stop)
    ws3.receive({
      type: WS_EVENTS.SCHEDULE_CHANGED,
      schemaVersion: COMMUNITY_CONTRACT_VERSION + 2,
      eventId: "e1",
      reason: "created",
    })
    expect(onSchemaMismatch).toHaveBeenCalledWith(COMMUNITY_CONTRACT_VERSION + 2)
    expect(ws3.closed).toBe(true)

    // Overload queue closes with 4008
    const stream2 = createAlookStream({
      baseUrl: "https://alook.test",
      getToken: async () => ({ userId: "u1", token: "t1" }),
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
    })
    stream2.connect()
    await vi.advanceTimersByTimeAsync(0)
    const ws4 = FakeWebSocket.instances.at(-1)!
    ws4.open()
    ws4.receive({ type: "auth.ok", communityContract: COMMUNITY_CONTRACT_VERSION })
    for (let i = 0; i < 35; i += 1) {
      ws4.receive({
        type: `community:events.batch.v${COMMUNITY_CONTRACT_VERSION}`,
        operationId: `bad_${i}`,
        operationDigest: "bad",
        wireDigest: "bad",
        events: [],
      })
    }
    expect(ws4.closeCode).toBe(4008)
    stream2.disconnect()
  })
})
