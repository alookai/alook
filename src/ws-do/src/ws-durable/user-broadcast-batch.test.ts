import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  type CommunityWsEvent,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { ChannelAccessCache } from "./channel-access-cache"
import {
  chunkEncodedCommunityBodies,
  createInternalCommunityUserBatchRequest,
  createInternalCommunityUserBroadcastRequest,
} from "../internal-user-broadcast"
import { handleCommunityDeliveriesBroadcast } from "../routes/broadcast"
import { handleUserFetch } from "./user-delivery"
import { createOwnedBotRuntimeState } from "./owned-bot-runtime"
import { handleUserBroadcastBatch, notifyUserDOBatch } from "./user-broadcast-batch"
import type { WsDurableContext } from "./internal"

function makeLog() {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => log,
  }
  return log as unknown as WsDurableContext["log"]
}

function makeUserSocket(userId: string, sentFrames: string[]): WebSocket {
  return {
    send: (body: string) => {
      sentFrames.push(body)
    },
    close: vi.fn(),
    serializeAttachment: vi.fn(),
    deserializeAttachment: () => ({
      type: "user",
      authenticated: true,
      userId,
      sessionId: "sess_1",
      sessionValidUntil: Date.now() + 60_000,
      communityContract: BUSINESS_SCHEMA_VERSION,
    }),
  } as unknown as WebSocket
}

function makeRuntimeEvent(botId: string, removedBotIds?: string[]) {
  return {
    type: WS_EVENTS.BOT_RUNTIME_UPDATE,
    bots: removedBotIds
      ? []
      : [{ botId, machineId: "mach_1", online: true, state: "idle" as const, clones: [] }],
    ...(removedBotIds ? { removedBotIds } : {}),
    schemaVersion: BUSINESS_SCHEMA_VERSION,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("user-broadcast-batch", () => {
  it("collapses 50 work:stream frames into 1 /community-broadcast-batch RPC and delivers in strict streamSeq order", async () => {
    const deliveredFrames: string[] = []
    const ws = makeUserSocket("u_owner", deliveredFrames)

    const authorizeCommunityDeliveryEvents = vi.fn(
      async (_ctx, _uid, events: readonly CommunityWsEvent[]) => events.map(() => true),
    )
    const broadcastCommunityBatch = vi.fn((_ctx, entries: ReadonlyArray<{ body: string }>) => {
      for (const entry of entries) ws.send(entry.body)
      return entries.length
    })

    const stubFetch = vi.fn(async (req: Request) =>
      handleUserBroadcastBatch(context, req, new Set(), {
        authorizeCommunityDeliveryEvents,
        broadcastCommunityBatch,
      }),
    )

    const context = {
      ctx: { getWebSockets: () => [ws] },
      env: {
        WS_DO: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: stubFetch }),
        },
      },
      log: makeLog(),
    } as unknown as WsDurableContext

    const payloads = Array.from({ length: 50 }, (_, i) => ({
      type: WS_EVENTS.PAGE_STATE_UPDATED,
      pageId: "page_1",
      version: i + 1,
      updatedAt: "2026-12-20T00:00:00.000Z",
    }))

    const ok = await notifyUserDOBatch(context, "u_owner", payloads)
    expect(ok).toBe(true)
    expect(stubFetch).toHaveBeenCalledTimes(1)
    expect(authorizeCommunityDeliveryEvents).toHaveBeenCalledTimes(1)
    expect(deliveredFrames).toHaveLength(50)
    const versions = deliveredFrames.map((raw) => (JSON.parse(raw) as { version: number }).version)
    expect(versions).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
  })

  it("filters per-event via real filterDeliverableCommunityContent in handleUserFetch without dropping readable or control events", async () => {
    const deliveredFrames: string[] = []
    const ws = makeUserSocket("u_owner", deliveredFrames)
    const storageMap = new Map<string, unknown>()
    const listReadableSpy = vi
      .spyOn(queries.communityChannel, "listReadableChannelsForUser")
      .mockResolvedValueOnce([{ id: "ch_readable", serverId: "srv_1", parentChannelId: null }])

    const log = makeLog()
    const context = {
      ctx: {
        getWebSockets: () => [ws],
        storage: {
          get: vi.fn(async (key: string) => storageMap.get(key)),
          put: vi.fn(async (key: string, value: unknown) => {
            storageMap.set(key, value)
          }),
          delete: vi.fn(async (key: string) => storageMap.delete(key)),
        },
      },
      env: { DB: {} as D1Database },
      log,
      channelAccessCache: new ChannelAccessCache(),
      ownedBotRuntime: createOwnedBotRuntimeState(),
    } as unknown as WsDurableContext

    const events = [
      JSON.stringify({
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: "ch_readable",
        serverId: "srv_1",
        botId: "bot_1",
        state: "following",
        updatedAt: "2026-12-22T00:00:00.000Z",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
      JSON.stringify({
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: "ch_deleted",
        serverId: "srv_1",
        botId: "bot_1",
        state: "following",
        updatedAt: "2026-12-22T00:00:00.000Z",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
      JSON.stringify(makeRuntimeEvent("bot_1")),
    ]

    const req = createInternalCommunityUserBatchRequest("u_owner", events)
    const res = await handleUserFetch(context, req, new URL(req.url))

    expect(res?.status).toBe(200)
    await expect(res?.json()).resolves.toEqual({ sent: 2 })
    expect(listReadableSpy).toHaveBeenCalledTimes(1)
    expect(listReadableSpy).toHaveBeenCalledWith(expect.anything(), "u_owner", ["ch_readable", "ch_deleted"])
    const delivered = deliveredFrames.map((raw) => JSON.parse(raw) as { type: string; channelId?: string })
    expect(delivered).toEqual([
      expect.objectContaining({ type: WS_EVENTS.BOT_FOLLOW_UPDATE, channelId: "ch_readable" }),
      expect.objectContaining({ type: WS_EVENTS.BOT_RUNTIME_UPDATE }),
    ])
    expect(log.info).toHaveBeenCalledWith(
      "community_content_access_denied",
      expect.objectContaining({ targetUserId: "u_owner", deniedCount: 1, eventCount: 3 }),
    )

    // Repeat identical BOT_RUNTIME_UPDATE -> unchanged, so skipped without re-broadcasting.
    deliveredFrames.length = 0
    const repeatReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify(makeRuntimeEvent("bot_1")),
    ])
    const repeatRes = await handleUserFetch(context, repeatReq, new URL(repeatReq.url))
    expect(repeatRes?.status).toBe(200)
    await expect(repeatRes?.json()).resolves.toEqual({ sent: 0 })
    expect(deliveredFrames).toHaveLength(0)

    // D1 access failure fails closed with 503.
    listReadableSpy.mockRejectedValueOnce(new Error("D1 unavailable"))
    const errReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify({
        type: WS_EVENTS.UNREAD_BUMP,
        userId: "u_owner",
        channelId: "ch_uncached",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    ])
    const errRes = await handleUserFetch(context, errReq, new URL(errReq.url))
    expect(errRes?.status).toBe(503)
  })

  it("isolates BOT_RUNTIME_UPDATE storage failure in mixed batches but returns error on single-event failure", async () => {
    const deliveredFrames: string[] = []
    const ws = makeUserSocket("u_owner", deliveredFrames)
    const log = makeLog()
    const context = {
      ctx: {
        getWebSockets: () => [ws],
        storage: {
          get: vi.fn(async () => {
            throw new Error("DO storage offline")
          }),
        },
      },
      env: {},
      log,
      ownedBotRuntime: createOwnedBotRuntimeState(),
    } as unknown as WsDurableContext

    const deps = {
      authorizeCommunityDeliveryEvents: vi.fn(
        async (_ctx, _uid, evs: readonly CommunityWsEvent[]) => evs.map(() => true),
      ),
      broadcastCommunityBatch: vi.fn((_ctx, entries: ReadonlyArray<{ body: string }>) => {
        for (const entry of entries) ws.send(entry.body)
        return entries.length
      }),
    }

    const mixedReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify(makeRuntimeEvent("bot_1")),
      JSON.stringify({
        type: WS_EVENTS.UNREAD_BUMP,
        userId: "u_owner",
        channelId: "wt_1",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    ])
    const mixedRes = await handleUserBroadcastBatch(context, mixedReq, new Set(), deps)
    expect(mixedRes.status).toBe(200)
    await expect(mixedRes.json()).resolves.toEqual({ sent: 1 })
    expect(deliveredFrames).toHaveLength(1)
    expect(JSON.parse(deliveredFrames[0]!)).toMatchObject({ type: WS_EVENTS.UNREAD_BUMP, channelId: "wt_1" })
    expect(log.warn).toHaveBeenCalledWith(
      "owned_bot_runtime_batch_update_failed",
      expect.objectContaining({ targetUserId: "u_owner", status: 503 }),
    )

    const singleReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify(makeRuntimeEvent("bot_1")),
    ])
    const singleRes = await handleUserBroadcastBatch(context, singleReq, new Set(), deps)
    expect(singleRes.status).toBe(503)

    const pureMultiReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify(makeRuntimeEvent("bot_1")),
      JSON.stringify(makeRuntimeEvent("bot_2")),
    ])
    const pureMultiRes = await handleUserBroadcastBatch(context, pureMultiReq, new Set(), deps)
    expect(pureMultiRes.status).toBe(503)
  })

  it("validates batch envelope strictly (extra keys with non-empty valid events, empty, >400, bad target/header/event)", async () => {
    const context = { ctx: { getWebSockets: () => [] }, env: {}, log: makeLog() } as unknown as WsDurableContext
    const validEvent = {
      type: WS_EVENTS.UNREAD_BUMP,
      userId: "u_owner",
      channelId: "wt_1",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }
    const deps = {
      authorizeCommunityDeliveryEvents: vi.fn(
        async (_ctx, _uid, evs: readonly CommunityWsEvent[]) => evs.map(() => true),
      ),
      broadcastCommunityBatch: vi.fn(() => 1),
    }

    const makeReq = (body: unknown, overrides?: { target?: string; contract?: string }) =>
      new Request("http://internal/community-broadcast-batch", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(overrides?.target === undefined
            ? { "x-alook-internal-user-target": "u_owner" }
            : overrides.target
              ? { "x-alook-internal-user-target": overrides.target }
              : {}),
          [COMMUNITY_CONTRACT_HEADER]: overrides?.contract ?? String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify(body),
      })

    // Non-empty valid events + extra top-level key must still reject 400 (tests extra-key rejection cleanly).
    expect((await handleUserBroadcastBatch(context, makeReq({ events: [validEvent], extra: true }), new Set(), deps)).status).toBe(400)
    expect((await handleUserBroadcastBatch(context, makeReq({ events: [] }), new Set(), deps)).status).toBe(400)
    expect((await handleUserBroadcastBatch(context, makeReq({ events: Array.from({ length: 401 }, () => validEvent) }), new Set(), deps)).status).toBe(400)
    expect((await handleUserBroadcastBatch(context, makeReq({ events: [validEvent] }, { target: "" }), new Set(), deps)).status).toBe(400)
    expect((await handleUserBroadcastBatch(context, makeReq({ events: [validEvent] }, { contract: "999" }), new Set(), deps)).status).toBe(400)
    expect((await handleUserBroadcastBatch(context, makeReq({ events: [{ type: "not:real" }] }), new Set(), deps)).status).toBe(400)
    expect(deps.broadcastCommunityBatch).not.toHaveBeenCalled()
  })

  it("handles notifyUserDOBatch invalid payloads, mid-batch shouldContinue, non-200/throw, and byte chunking", async () => {
    const calls: string[] = []
    let mode: "ok" | "500" | "throw" = "ok"
    const stubFetch = vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname
      calls.push(path)
      if (mode === "throw") throw new Error("stub unavailable")
      if (mode === "500") return new Response("err", { status: 500 })
      return Response.json({ sent: 1 })
    })
    const context = {
      ctx: { getWebSockets: () => [] },
      env: {
        WS_DO: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: stubFetch }),
        },
      },
      log: makeLog(),
    } as unknown as WsDurableContext

    const valid1 = { type: WS_EVENTS.UNREAD_BUMP, userId: "u_owner", channelId: "wt_1" }
    const valid2 = { type: WS_EVENTS.UNREAD_BUMP, userId: "u_owner", channelId: "wt_2" }

    // Empty payloads -> true, no RPC
    await expect(notifyUserDOBatch(context, "u_owner", [])).resolves.toBe(true)
    expect(calls).toEqual([])

    // Invalid community payload mixed with valid payload -> returns false (never silently true), still sends valid item
    const invalidCommunity = { type: WS_EVENTS.UNREAD_BUMP }
    await expect(notifyUserDOBatch(context, "u_owner", [valid1, invalidCommunity])).resolves.toBe(false)
    expect(calls).toEqual(["/community-broadcast"])

    // All invalid community payloads -> returns false, no RPC
    calls.length = 0
    await expect(notifyUserDOBatch(context, "u_owner", [invalidCommunity, invalidCommunity])).resolves.toBe(false)
    expect(calls).toEqual([])

    // Non-community raw payload -> sequential fallback (/broadcast + /community-broadcast)
    calls.length = 0
    await expect(notifyUserDOBatch(context, "u_owner", [valid1, { type: "custom:raw", ok: true }])).resolves.toBe(true)
    expect(calls).toEqual(["/community-broadcast", "/broadcast"])

    // Mid-batch shouldContinue turning false across 2 chunks (> 128 frames)
    calls.length = 0
    let chunkChecks = 0
    const many = Array.from({ length: 130 }, (_, i) => ({
      type: WS_EVENTS.UNREAD_BUMP,
      userId: "u_owner",
      channelId: `wt_${i}`,
    }))
    await expect(
      notifyUserDOBatch(context, "u_owner", many, {
        shouldContinue: () => {
          chunkChecks += 1
          return chunkChecks === 1
        },
      }),
    ).resolves.toBe(true)
    expect(calls).toEqual(["/community-broadcast-batch"])

    // Non-200 and thrown DO responses return false
    mode = "500"
    await expect(notifyUserDOBatch(context, "u_owner", [valid1, valid2])).resolves.toBe(false)
    mode = "throw"
    await expect(notifyUserDOBatch(context, "u_owner", [valid1, valid2])).resolves.toBe(false)

    // Rolling-upgrade 426 on /community-broadcast-batch falls back to single /community-broadcast per frame
    const fallbackCalls: string[] = []
    const fallbackCtx = {
      env: {
        WS_DO: {
          idFromName: (name: string) => name,
          get: () => ({
            fetch: async (req: Request) => {
              const pathname = new URL(req.url).pathname
              fallbackCalls.push(pathname)
              return pathname === "/community-broadcast-batch"
                ? new Response("Expected WebSocket", { status: 426 })
                : Response.json({ sent: 1 })
            },
          }),
        },
      } as unknown as Env,
      log: context.log,
    }
    await expect(notifyUserDOBatch(fallbackCtx, "u_owner", [valid1, valid2])).resolves.toBe(true)
    expect(fallbackCalls).toEqual([
      "/community-broadcast-batch",
      "/community-broadcast",
      "/community-broadcast",
    ])

    // chunkEncodedCommunityBodies enforces maxBytes cap
    const split = chunkEncodedCommunityBodies(['{"a":"123456"}', '{"b":"123456"}', '{"c":"123456"}'], 10, 40)
    expect(split).toEqual([['{"a":"123456"}'], ['{"b":"123456"}'], ['{"c":"123456"}']])
  })

  it("groups multi-event same-user deliveries in FIFO order in handleCommunityDeliveriesBroadcast", async () => {
    const stubCalls: Array<{ target: string; pathname: string; count: number; firstChannel?: string }> = []
    let activeForOwner = 0
    let maxConcurrentForOwner = 0
    const env = {
      WS_DO: {
        idFromName: (name: string) => name,
        get: (id: string) => ({
          fetch: async (req: Request) => {
            const url = new URL(req.url)
            const body = (await req.json()) as { events?: Array<{ channelId?: string }>; channelId?: string }
            if (String(id) === "user:u_owner") {
              activeForOwner += 1
              maxConcurrentForOwner = Math.max(maxConcurrentForOwner, activeForOwner)
              await new Promise((r) => setTimeout(r, 2))
              activeForOwner -= 1
            }
            const count = Array.isArray(body.events) ? body.events.length : 1
            const firstChannel = Array.isArray(body.events) ? body.events[0]?.channelId : body.channelId
            stubCalls.push({ target: String(id), pathname: url.pathname, count, firstChannel })
            return Response.json({ sent: count })
          },
        }),
      },
    } as unknown as Env

    const makeFollow = (channelId: string) => ({
      userId: "u_owner",
      event: {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId,
        serverId: "srv_1",
        botId: "bot_1",
        state: "unfollowed",
        updatedAt: "2026-12-22T00:00:00.000Z",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
    })

    const deliveries = [
      ...Array.from({ length: 12 }, (_, i) => makeFollow(`ch_${i}`)),
      {
        userId: "u_single",
        event: {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: 7,
          inboxChanged: true,
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        },
      },
    ]

    const sendDeliveries = async (items: unknown[]) => {
      const request = new Request("http://internal/broadcast/community/deliveries", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ deliveries: items }),
      })
      return handleCommunityDeliveriesBroadcast({
        request,
        env,
        url: new URL(request.url),
        traceId: "trace-batch",
        log: makeLog(),
      })
    }

    const res = await sendDeliveries(deliveries)
    expect(res?.status).toBe(200)
    await expect(res?.json()).resolves.toEqual({ sent: 13 })
    expect(stubCalls).toHaveLength(2)
    expect(stubCalls).toEqual(
      expect.arrayContaining([
        { target: "user:u_owner", pathname: "/community-broadcast-batch", count: 12, firstChannel: "ch_0" },
        { target: "user:u_single", pathname: "/community-broadcast", count: 1, firstChannel: undefined },
      ]),
    )

    // Multi-chunk same-user deliveries (> 128 items) execute chunks strictly sequentially (FIFO, concurrency = 1 per user)
    stubCalls.length = 0
    maxConcurrentForOwner = 0
    const largeDeliveries = Array.from({ length: 205 }, (_, i) => makeFollow(`ch_${i}`))
    const fifoRes = await sendDeliveries(largeDeliveries)
    expect(fifoRes?.status).toBe(200)
    await expect(fifoRes?.json()).resolves.toEqual({ sent: 205 })
    expect(maxConcurrentForOwner).toBe(1)
    expect(stubCalls).toEqual([
      { target: "user:u_owner", pathname: "/community-broadcast-batch", count: 128, firstChannel: "ch_0" },
      { target: "user:u_owner", pathname: "/community-broadcast-batch", count: 77, firstChannel: "ch_128" },
    ])
  })

  it("batches BOT_RUNTIME_UPDATE into 1 DO write, skips duplicates, deletes on empty, and scans sockets once", async () => {
    const storagePut = vi.fn(async () => {})
    const storageDelete = vi.fn(async () => true)
    const humanFrames: string[] = []
    const sdkFrames: string[] = []
    const deserializeSpy = vi.fn()
    vi.spyOn(queries.communityChannel, "listReadableChannelsForUser").mockResolvedValueOnce(
      Array.from({ length: 4 }, (_, i) => ({ id: `ch_${i}`, serverId: "srv_1", parentChannelId: null })),
    )
    const makeTrackedSocket = (sessionId: string, out: string[]) => ({
      close: vi.fn(),
      serializeAttachment: vi.fn(),
      deserializeAttachment: () => {
        deserializeSpy(sessionId)
        return {
          type: "user",
          authenticated: true,
          userId: "u_owner",
          sessionId,
          sessionValidUntil: Date.now() + 60_000,
          communityContract: BUSINESS_SCHEMA_VERSION,
        }
      },
      send: (body: string) => {
        out.push(body)
      },
    })
    const humanWs = makeTrackedSocket("sess_human", humanFrames)
    const sdkWs = makeTrackedSocket("aac:code_1", sdkFrames)

    const ownedBotRuntime = createOwnedBotRuntimeState()
    ownedBotRuntime.hydrated = true

    const context = {
      ctx: {
        getWebSockets: () => [humanWs, sdkWs],
        storage: { get: vi.fn(async () => undefined), put: storagePut, delete: storageDelete },
      },
      env: { DB: {} as D1Database },
      log: makeLog(),
      channelAccessCache: new ChannelAccessCache(),
      ownedBotRuntime,
    } as unknown as WsDurableContext

    // Include duplicate bot_0 runtime update (unchanged -> masked) alongside changed updates & UNREAD_BUMP.
    const clone = {
      id: "c_0123456789abcdef",
      purpose: "Private clone task",
      status: "working" as const,
      createdAt: "2026-12-29T00:00:00.000Z",
    }
    const events = [
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{ botId: "bot_0", machineId: "mach_1", online: true, state: "working", clones: [clone] }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
      ...Array.from({ length: 7 }, (_, i) => JSON.stringify(makeRuntimeEvent(`bot_${i + 1}`))),
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{ botId: "bot_0", machineId: "mach_1", online: true, state: "working", clones: [clone] }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
      ...Array.from({ length: 4 }, (_, i) =>
        JSON.stringify({
          type: WS_EVENTS.UNREAD_BUMP,
          userId: "u_owner",
          channelId: `ch_${i}`,
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      ),
    ]
    const req = createInternalCommunityUserBatchRequest("u_owner", events)
    const res = await handleUserFetch(context, req, new URL(req.url))

    expect(res?.status).toBe(200)
    await expect(res!.json()).resolves.toEqual({ sent: 24 })
    expect(storagePut).toHaveBeenCalledTimes(1)
    // refreshSockets (2) + active-socket check (1) + 1 broadcastCommunityBatch scan (2) = 5, vs 27 per-event.
    expect(deserializeSpy).toHaveBeenCalledTimes(5)
    expect(humanFrames).toHaveLength(12)
    expect(JSON.parse(humanFrames[0]!).bots[0].clones).toEqual([clone])
    expect(sdkFrames).toHaveLength(12)
    const sdkRuntimeFrames = sdkFrames
      .map((raw) => JSON.parse(raw))
      .filter((ev) => ev.type === WS_EVENTS.BOT_RUNTIME_UPDATE)
    expect(sdkRuntimeFrames).toHaveLength(8)
    expect(
      sdkRuntimeFrames.every((ev) => ev.bots.every((b: { clones: unknown[] }) => b.clones.length === 0)),
    ).toBe(true)
    expect(
      sdkFrames.filter((raw) => JSON.parse(raw).type === WS_EVENTS.UNREAD_BUMP),
    ).toHaveLength(4)

    // Clone-only BOT_RUNTIME_UPDATE via /community-broadcast-batch and /community-broadcast delivers to
    // browser sockets while emitting ZERO redundant frames to SDK sockets (P2-2).
    humanFrames.length = 0
    sdkFrames.length = 0
    const clone2 = { ...clone, id: "c_fedcba9876543210", purpose: "Second private clone" }
    const cloneOnlyBatchReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{
          botId: "bot_0",
          machineId: "mach_1",
          online: true,
          state: "working",
          clones: [clone, clone2],
        }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    ])
    const cloneOnlyBatchRes = await handleUserFetch(
      context,
      cloneOnlyBatchReq,
      new URL(cloneOnlyBatchReq.url),
    )
    expect(cloneOnlyBatchRes?.status).toBe(200)
    await expect(cloneOnlyBatchRes!.json()).resolves.toEqual({ sent: 1 })
    expect(humanFrames).toHaveLength(1)
    expect(JSON.parse(humanFrames[0]!).bots[0].clones).toEqual([clone, clone2])
    expect(sdkFrames).toHaveLength(0)

    humanFrames.length = 0
    const cloneOnlySingleReq = createInternalCommunityUserBroadcastRequest(
      "u_owner",
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{ botId: "bot_0", machineId: "mach_1", online: true, state: "working", clones: [clone2] }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    )
    const cloneOnlySingleRes = await handleUserFetch(
      context,
      cloneOnlySingleReq,
      new URL(cloneOnlySingleReq.url),
    )
    expect(cloneOnlySingleRes?.status).toBe(200)
    await expect(cloneOnlySingleRes!.json()).resolves.toEqual({ sent: 1 })
    expect(humanFrames).toHaveLength(1)
    expect(JSON.parse(humanFrames[0]!).bots[0].clones).toEqual([clone2])
    expect(sdkFrames).toHaveLength(0)

    // Folding working clones into SDK state across /community-broadcast-batch and /community-broadcast:
    // 1) main=working+[clone2] -> main=idle+[clone2]: SDK stays "working" (0 frames).
    humanFrames.length = 0
    sdkFrames.length = 0
    const mainIdleCloneWorkingReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{ botId: "bot_0", machineId: "mach_1", online: true, state: "idle", clones: [clone2] }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    ])
    const mainIdleCloneWorkingRes = await handleUserFetch(
      context,
      mainIdleCloneWorkingReq,
      new URL(mainIdleCloneWorkingReq.url),
    )
    expect(mainIdleCloneWorkingRes?.status).toBe(200)
    await expect(mainIdleCloneWorkingRes!.json()).resolves.toEqual({ sent: 1 })
    expect(sdkFrames).toHaveLength(0)

    // 2) Last working clone finishes -> SDK receives state="idle", clones=[].
    humanFrames.length = 0
    sdkFrames.length = 0
    const lastCloneIdleReq = createInternalCommunityUserBroadcastRequest(
      "u_owner",
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{ botId: "bot_0", machineId: "mach_1", online: true, state: "idle", clones: [] }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    )
    const lastCloneIdleRes = await handleUserFetch(
      context,
      lastCloneIdleReq,
      new URL(lastCloneIdleReq.url),
    )
    expect(lastCloneIdleRes?.status).toBe(200)
    await expect(lastCloneIdleRes!.json()).resolves.toEqual({ sent: 2 })
    expect(JSON.parse(sdkFrames[0]!).bots).toEqual([
      { botId: "bot_0", machineId: "mach_1", online: true, state: "idle", clones: [] },
    ])

    // 3) main=idle + working clone starts -> SDK receives state="working", clones=[];
    //    adding a second working clone emits 0 SDK frames.
    humanFrames.length = 0
    sdkFrames.length = 0
    const firstCloneWorkingReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{ botId: "bot_0", machineId: "mach_1", online: true, state: "idle", clones: [clone] }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    ])
    const firstCloneWorkingRes = await handleUserFetch(
      context,
      firstCloneWorkingReq,
      new URL(firstCloneWorkingReq.url),
    )
    expect(firstCloneWorkingRes?.status).toBe(200)
    await expect(firstCloneWorkingRes!.json()).resolves.toEqual({ sent: 2 })
    expect(JSON.parse(sdkFrames[0]!).bots).toEqual([
      { botId: "bot_0", machineId: "mach_1", online: true, state: "working", clones: [] },
    ])

    humanFrames.length = 0
    sdkFrames.length = 0
    const secondCloneWorkingReq = createInternalCommunityUserBroadcastRequest(
      "u_owner",
      JSON.stringify({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{
          botId: "bot_0",
          machineId: "mach_1",
          online: true,
          state: "idle",
          clones: [clone, clone2],
        }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    )
    const secondCloneWorkingRes = await handleUserFetch(
      context,
      secondCloneWorkingReq,
      new URL(secondCloneWorkingReq.url),
    )
    expect(secondCloneWorkingRes?.status).toBe(200)
    await expect(secondCloneWorkingRes!.json()).resolves.toEqual({ sent: 1 })
    expect(sdkFrames).toHaveLength(0)

    // Removing all remaining bots in one batch calls storage.delete once (no extra storage.put).
    storagePut.mockClear()
    const removeReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify(makeRuntimeEvent("bot_0", Array.from({ length: 8 }, (_, i) => `bot_${i}`))),
    ])
    const removeRes = await handleUserFetch(context, removeReq, new URL(removeReq.url))
    expect(removeRes?.status).toBe(200)
    expect(storageDelete).toHaveBeenCalledTimes(1)
    expect(storagePut).not.toHaveBeenCalled()
  })

  it(
    "P1-1: broadcasts non-empty removedBotIds even when bot is absent from byBotId while deduping batch repeats",
    async () => {
    const humanFrames: string[] = []
    const sdkFrames: string[] = []
    const humanWs = makeUserSocket("u_owner", humanFrames)
    const sdkWs = {
      ...makeUserSocket("u_owner", sdkFrames),
      deserializeAttachment: () => ({
        type: "user",
        authenticated: true,
        userId: "u_owner",
        sessionId: `${SDK_WS_SESSION_PREFIX}code_1`,
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
      }),
    } as unknown as WebSocket
    const storagePut = vi.fn(async () => {})
    const storageDelete = vi.fn(async () => true)
    const context = {
      ctx: {
        getWebSockets: () => [humanWs, sdkWs],
        storage: {
          get: vi.fn(async () => undefined),
          put: storagePut,
          delete: storageDelete,
        },
      },
      env: { DB: {} as D1Database },
      log: makeLog(),
      channelAccessCache: new ChannelAccessCache(),
      ownedBotRuntime: createOwnedBotRuntimeState(),
    } as unknown as WsDurableContext

    // Single broadcast for an already-inactive or offline-created bot absent from byBotId.
    const singleReq = createInternalCommunityUserBroadcastRequest(
      "u_owner",
      JSON.stringify(makeRuntimeEvent("bot_inactive", ["bot_inactive"])),
    )
    const singleRes = await handleUserFetch(context, singleReq, new URL(singleReq.url))
    expect(singleRes?.status).toBe(200)
    await expect(singleRes!.json()).resolves.toEqual({ sent: 2 })
    expect(humanFrames).toHaveLength(1)
    expect(sdkFrames).toHaveLength(1)
    expect(JSON.parse(humanFrames[0]!)).toMatchObject({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [],
      removedBotIds: ["bot_inactive"],
    })
    expect(JSON.parse(sdkFrames[0]!)).toMatchObject({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [],
      removedBotIds: ["bot_inactive"],
    })
    expect(storagePut).not.toHaveBeenCalled()
    expect(storageDelete).not.toHaveBeenCalledWith("owned-bot-runtime")

    // Batch with duplicate absent removedBotIds + an SDK-blocked event delivers removedBotIds once to SDK
    // while proving sdkWs truly took the sdkTargets branch (blocked event delivered only to humanWs).
    humanFrames.length = 0
    sdkFrames.length = 0
    const blockedEvent = JSON.stringify({
      type: WS_EVENTS.BOT_CONTEXT_USAGE,
      bots: [{ botId: "bot_offline", contextUsage: null }],
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    })
    const batchReq = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify(makeRuntimeEvent("bot_offline", ["bot_offline"])),
      JSON.stringify(makeRuntimeEvent("bot_offline", ["bot_offline"])),
      blockedEvent,
    ])
    const batchRes = await handleUserFetch(context, batchReq, new URL(batchReq.url))
    expect(batchRes?.status).toBe(200)
    await expect(batchRes!.json()).resolves.toEqual({ sent: 3 })
    expect(humanFrames.map((raw) => JSON.parse(raw))).toEqual([
      expect.objectContaining({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [], removedBotIds: ["bot_offline"] }),
      expect.objectContaining({ type: WS_EVENTS.BOT_CONTEXT_USAGE }),
    ])
    expect(sdkFrames.map((raw) => JSON.parse(raw))).toEqual([
      expect.objectContaining({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [], removedBotIds: ["bot_offline"] }),
    ])
  })
})
