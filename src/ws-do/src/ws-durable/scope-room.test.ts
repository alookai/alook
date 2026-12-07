import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_FOCUS_SET_EVENT,
  WS_EVENTS,
} from "@alook/shared"
import { createMockCtx, createMockWebSocket } from "../__mocks__/cf"
import { createInternalBrowserBroadcastRequest } from "../internal-user-broadcast"
import { createCountingSqliteD1, seedServerWithMembers } from "../test/sqlite-d1"

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

const { WebSocketDurableObject } = await import("../ws-durable")

const openDbs: Array<{ close: () => void }> = []

afterEach(() => {
  for (const sqlite of openDbs) sqlite.close()
  openDbs.length = 0
})

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

describe("scope room coordination", () => {
  it("routes auth presence and channel typing through O(1) scope rooms with a single batched presence snapshot", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 1200)
    const now = "2026-11-26T00:00:00.000Z"
    const insertFriend = db.sqlite.prepare(
      "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES (?, ?, ?, 'accepted', ?, ?)",
    )
    for (let i = 1; i <= 5; i++) {
      insertFriend.run(`fr-${i}`, "user-0", `user-${i}`, now, now)
    }

    const fetchedTargets: Array<{ id: string; path: string }> = []
    const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
    const userDeliveries: Array<{ userId: string; body: Record<string, unknown> }> = []

    const env = {
      DB: db.d1,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((id: string) => ({
          fetch: vi.fn(async (request: Request) => {
            const url = new URL(request.url)
            fetchedTargets.push({ id, path: url.pathname })
            if (id.startsWith("room:")) {
              let roomDo = roomInstances.get(id)
              if (!roomDo) {
                const { ctx } = createMockCtx()
                roomDo = new WebSocketDurableObject(ctx, env)
                roomInstances.set(id, roomDo)
              }
              return roomDo.fetch(request)
            }
            if (url.pathname === "/check-user-online") {
              const online = id === "user:user-1" || id === "user:user-2" || id === "user:user-3"
              return Response.json({ online })
            }
            if (url.pathname === "/community-broadcast") {
              userDeliveries.push({ userId: id, body: await request.clone().json() as Record<string, unknown> })
              return Response.json({ sent: 1 })
            }
            return Response.json({ ok: true })
          }),
        })),
      },
    } as unknown as Env

    const { ctx } = createMockCtx()
    const durable = new WebSocketDurableObject(ctx, env)
    const ws = createMockWebSocket()
    ws.serializeAttachment({
      type: "user",
      userId: "",
      targetUserId: "user-0",
      authenticated: false,
    })

    await durable.webSocketMessage(
      ws as unknown as WebSocket,
      JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
    )
    await flush()

    const roomPresenceFetches = fetchedTargets.filter((t) => t.id === "room:server:srv-1" && t.path === "/room/presence-change")
    const friendCheckFetches = fetchedTargets.filter((t) => t.path === "/check-user-online")
    const friendBroadcastFetches = fetchedTargets.filter((t) => t.path === "/community-broadcast")

    expect(roomPresenceFetches).toHaveLength(1)
    expect(friendCheckFetches).toHaveLength(5)
    expect(friendBroadcastFetches).toHaveLength(5)
    expect(fetchedTargets.length).toBeLessThan(20)

    const sentFrames = ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as { type: string; onlineUserIds?: string[] })
    const snapshotFrames = sentFrames.filter((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    const individualPresenceFrames = sentFrames.filter((f) => f.type === WS_EVENTS.PRESENCE_UPDATE)
    expect(snapshotFrames).toHaveLength(1)
    expect(snapshotFrames[0]!.onlineUserIds?.sort()).toEqual(["user-1", "user-2", "user-3"])
    expect(individualPresenceFrames).toHaveLength(0)

    const viewerWs = createMockWebSocket()
    viewerWs.serializeAttachment({
      type: "user",
      userId: "user-9",
      targetUserId: "user-9",
      authenticated: true,
      communityContract: BUSINESS_SCHEMA_VERSION,
      sessionId: "sess-9",
      sessionValidUntil: Date.now() + 60_000,
    })
    await durable.webSocketMessage(
      viewerWs as unknown as WebSocket,
      JSON.stringify({
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: "srv-1",
        channelIds: ["ch-1"],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    )
    await flush()

    fetchedTargets.length = 0
    userDeliveries.length = 0
    await durable.webSocketMessage(
      ws as unknown as WebSocket,
      JSON.stringify({ type: WS_EVENTS.TYPING_START, channelId: "ch-1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
    )
    await flush()

    const channelRoomFetches = fetchedTargets.filter((t) => t.id === "room:channel:ch-1" && t.path === "/room/typing")
    expect(channelRoomFetches).toHaveLength(1)
    expect(userDeliveries.map((d) => d.userId)).toEqual(["user:user-9"])
    expect(userDeliveries[0]!.body).toMatchObject({
      type: WS_EVENTS.TYPING_START,
      channelId: "ch-1",
      userId: "user-0",
    })
  })

  it("persists active viewers and online users across DO eviction and renews TTL past 30m on connection.ping", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 2)
    let nowMs = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs)
    try {
      const roomStores = new Map<string, Map<string, unknown>>()
      const deliveredToUsers: string[] = []

      const makePersistedRoomDo = (roomId: string) => {
        let backing = roomStores.get(roomId)
        if (!backing) {
          backing = new Map<string, unknown>()
          roomStores.set(roomId, backing)
        }
        const { ctx } = createMockCtx()
        const sharedStorage = {
          get: vi.fn(async (key: string) => backing!.get(key)),
          put: vi.fn(async (key: string, val: unknown) => { backing!.set(key, val) }),
          delete: vi.fn(async (key: string) => { backing!.delete(key) }),
        }
        const roomCtx = { ...ctx, storage: sharedStorage } as unknown as DurableObjectState
        return new WebSocketDurableObject(roomCtx, env)
      }

      const env = {
        DB: db.d1,
        WS_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn((id: string) => ({
            fetch: vi.fn(async (request: Request) => {
              if (id.startsWith("room:")) {
                return makePersistedRoomDo(id).fetch(request)
              }
              deliveredToUsers.push(id)
              return Response.json({ sent: 1 })
            }),
          })),
        },
      } as unknown as Env

      const { ctx: userCtx } = createMockCtx()
      const userDo = new WebSocketDurableObject(userCtx, env)
      const viewerWs = createMockWebSocket()
      viewerWs.serializeAttachment({
        type: "user",
        userId: "user-1",
        targetUserId: "user-1",
        authenticated: true,
        communityContract: BUSINESS_SCHEMA_VERSION,
        sessionId: "sess-1",
        sessionValidUntil: nowMs + 60 * 60_000,
        focusRenewedAt: nowMs,
      })

      await userDo.webSocketMessage(
        viewerWs as unknown as WebSocket,
        JSON.stringify({
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: "srv-1",
          channelIds: ["ch-1"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
      await makePersistedRoomDo("room:server:srv-1").fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", online: true }),
      }))

      deliveredToUsers.length = 0
      await makePersistedRoomDo("room:channel:ch-1").fetch(new Request("http://internal/room/typing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderUserId: "user-0",
          event: { type: WS_EVENTS.TYPING_START, channelId: "ch-1", userId: "user-0" },
        }),
      }))
      expect(deliveredToUsers).toEqual(["user:user-1"])

      nowMs += 12 * 60_000
      await userDo.webSocketMessage(
        viewerWs as unknown as WebSocket,
        JSON.stringify({ type: "connection.ping", nonce: "n-1" }),
      )
      await flush()

      nowMs += 23 * 60_000
      deliveredToUsers.length = 0
      await makePersistedRoomDo("room:channel:ch-1").fetch(new Request("http://internal/room/typing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderUserId: "user-0",
          event: { type: WS_EVENTS.TYPING_START, channelId: "ch-1", userId: "user-0" },
        }),
      }))
      expect(deliveredToUsers).toEqual(["user:user-1"])

      const snapshotResp = await makePersistedRoomDo("room:server:srv-1").fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", active: true, includeSnapshot: true }),
      }))
      expect(await snapshotResp.json()).toEqual({ ok: true, onlineUserIds: ["user-1"] })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("relays to 500 room viewers and 500 friends within <= 400 subrequests per hop and bounded server fan-out concurrency", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 500)
    const now = "2026-11-26T00:00:00.000Z"
    const insertFriend = db.sqlite.prepare(
      "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES (?, 'user-0', ?, 'accepted', ?, ?)",
    )
    const insertServer = db.sqlite.prepare(
      "INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES (?, ?, '0001', '', 'user-0', ?)",
    )
    const insertMember = db.sqlite.prepare(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, 'user-0', 'owner', ?)",
    )
    db.sqlite.exec("BEGIN")
    for (let i = 1; i <= 500; i++) {
      insertFriend.run(`fr-big-${i}`, `user-${i}`, now, now)
    }
    for (let s = 2; s <= 85; s++) {
      insertServer.run(`srv-${s}`, `Srv${s}`, now)
      insertMember.run(`mem-s-${s}`, `srv-${s}`, now)
    }
    db.sqlite.exec("COMMIT")

    const deliveredViewers = new Set<string>()
    const subrequestsByCaller = new Map<string, number>()
    const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
    let activeServerFetches = 0
    let maxConcurrentServerFetches = 0

    const makeEnvForCaller = (callerId: string): Env => ({
      DB: db.d1,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((targetId: string) => ({
          fetch: vi.fn(async (request: Request) => {
            subrequestsByCaller.set(callerId, (subrequestsByCaller.get(callerId) ?? 0) + 1)
            const url = new URL(request.url)
            if (targetId.startsWith("room:server:")) {
              activeServerFetches += 1
              maxConcurrentServerFetches = Math.max(maxConcurrentServerFetches, activeServerFetches)
              await Promise.resolve()
              activeServerFetches -= 1
              return Response.json({ ok: true, notified: 0 })
            }
            if (targetId.startsWith("room:")) {
              let roomDo = roomInstances.get(targetId)
              if (!roomDo) {
                const { ctx } = createMockCtx()
                roomDo = new WebSocketDurableObject(ctx, makeEnvForCaller(targetId))
                roomInstances.set(targetId, roomDo)
              }
              return await roomDo.fetch(request)
            }
            if (url.pathname === "/check-user-online") {
              return Response.json({ online: true })
            }
            deliveredViewers.add(targetId)
            return Response.json({ sent: 1 })
          }),
        })),
      },
    } as unknown as Env)

    const { ctx: roomCtx } = createMockCtx()
    const channelRoom = new WebSocketDurableObject(roomCtx, makeEnvForCaller("room:channel:ch-500"))
    for (let i = 1; i <= 500; i++) {
      await channelRoom.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: `user-${i}`, active: true }),
      }))
    }
    const typingRes = await channelRoom.fetch(new Request("http://internal/room/typing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        senderUserId: "user-0",
        event: { type: WS_EVENTS.TYPING_START, channelId: "ch-500", userId: "user-0" },
      }),
    }))
    expect(typingRes.status).toBe(200)
    expect(await typingRes.json()).toEqual({ ok: true, notified: 500 })
    expect(deliveredViewers.size).toBe(500)
    expect(subrequestsByCaller.get("room:channel:ch-500")).toBe(400)
    expect(subrequestsByCaller.get("room:relay:broadcast:1")).toBe(101)

    subrequestsByCaller.clear()
    deliveredViewers.clear()
    const { ctx: userCtx } = createMockCtx()
    const userDo = new WebSocketDurableObject(userCtx, makeEnvForCaller("user:user-0"))
    const ws = createMockWebSocket()
    ws.serializeAttachment({
      type: "user",
      userId: "",
      targetUserId: "user-0",
      authenticated: false,
    })
    await userDo.webSocketMessage(
      ws as unknown as WebSocket,
      JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
    )
    await flush()

    expect(maxConcurrentServerFetches).toBeLessThanOrEqual(40)
    expect(deliveredViewers.size).toBe(500)
    const snapshotFrame = ws.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as { type: string; onlineUserIds?: string[] })
      .find((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(snapshotFrame?.onlineUserIds).toHaveLength(500)
    expect(subrequestsByCaller.get("room:relay:broadcast:1")).toBe(101)
    expect(subrequestsByCaller.get("room:relay:presence:1")).toBe(101)
  })

  it("includes unfriended DM peers (and excludes blocked peers) in presence snapshots and live updates", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 2)
    const now = "2026-11-26T00:00:00.000Z"
    db.sqlite.exec("BEGIN")
    db.sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, topic, position, archived, message_count, created_at, creator_id) VALUES ('dm-1', NULL, 'dm-1', 'dm', '', 0, 0, 0, ?, 'user-0')",
    ).run(now)
    db.sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('cm-0', 'dm-1', 'user-0', 'access', 'dm', ?)",
    ).run(now)
    db.sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('cm-1', 'dm-1', 'user-1', 'access', 'dm', ?)",
    ).run(now)
    db.sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, topic, position, archived, message_count, created_at, creator_id) VALUES ('dm-blocked', NULL, 'dm-blocked', 'dm', '', 0, 0, 0, ?, 'user-0')",
    ).run(now)
    db.sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('cm-b0', 'dm-blocked', 'user-0', 'access', 'dm', ?)",
    ).run(now)
    db.sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('cm-b2', 'dm-blocked', 'user-2', 'access', 'dm', ?)",
    ).run(now)
    db.sqlite.prepare(
      "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES ('fr-block', 'user-0', 'user-2', 'blocked', ?, ?)",
    ).run(now, now)
    db.sqlite.exec("COMMIT")

    const delivered: Array<{ id: string; body: Record<string, unknown> }> = []
    const env = {
      DB: db.d1,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((id: string) => ({
          fetch: vi.fn(async (request: Request) => {
            const url = new URL(request.url)
            if (id.startsWith("room:")) return Response.json({ ok: true, notified: 0 })
            if (url.pathname === "/check-user-online") {
              return Response.json({ online: id === "user:user-1" || id === "user:user-2" })
            }
            if (url.pathname === "/community-broadcast") {
              delivered.push({ id, body: await request.clone().json() as Record<string, unknown> })
              return Response.json({ sent: 1 })
            }
            return Response.json({ ok: true })
          }),
        })),
      },
    } as unknown as Env

    const { ctx } = createMockCtx()
    const userDo = new WebSocketDurableObject(ctx, env)
    const ws = createMockWebSocket()
    ws.serializeAttachment({
      type: "user",
      userId: "",
      targetUserId: "user-0",
      authenticated: false,
    })

    await userDo.webSocketMessage(
      ws as unknown as WebSocket,
      JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
    )
    await flush()

    const snapshotFrame = ws.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as { type: string; onlineUserIds?: string[] })
      .find((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(snapshotFrame?.onlineUserIds).toEqual(["user-1"])
    expect(delivered.map((d) => d.id)).toEqual(["user:user-1"])
    expect(delivered[0]!.body).toMatchObject({
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId: "user-0",
      online: true,
    })
  })

  it("refuses to overwrite persisted room maps when hydration fails and recovers once storage is healthy", async () => {
    const nowMs = Date.now()
    const backing = new Map<string, unknown>([
      ["scope-room:active-viewers", { "user-1": nowMs }],
      ["scope-room:online-users", { "user-1": nowMs, "user-2": nowMs }],
    ])
    let failGet = true
    const storage = {
      get: vi.fn(async (key: string) => {
        if (failGet) throw new Error("transient storage failure")
        return backing.get(key)
      }),
      put: vi.fn(async (key: string, val: unknown) => {
        backing.set(key, val)
      }),
      delete: vi.fn(async (key: string) => {
        backing.delete(key)
      }),
    }
    const { ctx } = createMockCtx()
    const roomCtx = { ...ctx, storage } as unknown as DurableObjectState
    const env = {
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ fetch: vi.fn(async () => Response.json({ sent: 1 })) })),
      },
    } as unknown as Env
    const roomDo = new WebSocketDurableObject(roomCtx, env)

    const failedFocus = await roomDo.fetch(new Request("http://internal/room/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-3", active: true, includeSnapshot: true }),
    }))
    expect(failedFocus.status).toBe(503)
    expect(storage.put).not.toHaveBeenCalled()
    expect(backing.get("scope-room:active-viewers")).toEqual({ "user-1": nowMs })
    expect(backing.get("scope-room:online-users")).toEqual({ "user-1": nowMs, "user-2": nowMs })

    failGet = false
    const recoveredFocus = await roomDo.fetch(new Request("http://internal/room/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-3", active: true, includeSnapshot: true }),
    }))
    expect(recoveredFocus.status).toBe(200)
    const body = await recoveredFocus.json() as { ok: boolean; onlineUserIds?: string[] }
    expect(body.ok).toBe(true)
    expect(body.onlineUserIds?.sort()).toEqual(["user-1", "user-2"])
    expect(Object.keys(backing.get("scope-room:active-viewers") as Record<string, number>).sort()).toEqual(["user-1", "user-3"])
  })

  it("renews focused channel and server rooms across 10m connection.ping so typing and server broadcasts continue past 30m", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 7, 12, 0, 0)
      vi.setSystemTime(startMs)

      const db = createCountingSqliteD1(openDbs as never)
      seedServerWithMembers(db.sqlite, 4)

      const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
      const userInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()

      const env = {
        DB: db.d1,
        WS_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn((id: string) => ({
            fetch: vi.fn(async (request: Request) => {
              if (id.startsWith("room:")) {
                let roomDo = roomInstances.get(id)
                if (!roomDo) {
                  const { ctx } = createMockCtx()
                  roomDo = new WebSocketDurableObject(ctx, env)
                  roomInstances.set(id, roomDo)
                }
                return roomDo.fetch(request)
              }
              if (id.startsWith("user:")) {
                const targetDo = userInstances.get(id)
                if (targetDo) return targetDo.fetch(request)
                return Response.json({ sent: 0 })
              }
              return Response.json({ ok: true })
            }),
          })),
        },
      } as unknown as Env

      const { ctx: viewerCtx, getWebSockets: viewerSockets } = createMockCtx()
      const viewerDo = new WebSocketDurableObject(viewerCtx, env)
      userInstances.set("user:user-0", viewerDo)

      const viewerWs = createMockWebSocket()
      viewerWs.serializeAttachment({
        type: "user",
        userId: "user-0",
        targetUserId: "user-0",
        authenticated: true,
        sessionId: "sess-0",
        sessionValidUntil: startMs + 2 * 60 * 60_000,
        name: "User 0",
        discriminator: "0000",
        communityContract: BUSINESS_SCHEMA_VERSION,
        focusRenewedAt: startMs,
      })
      viewerSockets.mockReturnValue([viewerWs])

      // Viewer focuses srv-1 + ch-1 at t = 0.
      await viewerDo.webSocketMessage(
        viewerWs as unknown as WebSocket,
        JSON.stringify({
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: "srv-1",
          channelIds: ["ch-1"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )

      // Advance 35 minutes (> 30m ROOM_ENTRY_TTL_MS), sending connection.ping every 10 minutes.
      for (const minute of [10, 20, 30, 35]) {
        vi.setSystemTime(startMs + minute * 60_000)
        if (minute <= 30) {
          await viewerDo.webSocketMessage(
            viewerWs as unknown as WebSocket,
            JSON.stringify({ type: "connection.ping", nonce: `ping-${minute}` }),
          )
          await vi.advanceTimersByTimeAsync(10)
        }
      }

      viewerWs.send.mockClear()

      // Past 30m (at t = 35m), typing in room:channel:ch-1 and status broadcast in room:server:srv-1 still reach user-0!
      const channelRoom = roomInstances.get("room:channel:ch-1")!
      const typingRes = await channelRoom.fetch(new Request("http://internal/room/typing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderUserId: "user-1",
          event: {
            type: WS_EVENTS.TYPING_START,
            channelId: "ch-1",
            userId: "user-1",
          },
        }),
      }))
      expect(typingRes.status).toBe(200)
      expect(await typingRes.json()).toEqual({ ok: true, notified: 1 })

      const serverRoom = roomInstances.get("room:server:srv-1")!
      const broadcastRes = await serverRoom.fetch(new Request("http://internal/room/server-broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: "user-1",
          event: {
            type: WS_EVENTS.STATUS_UPDATE,
            userId: "user-1",
            statusEmoji: "⚡",
            statusText: "Working",
          },
        }),
      }))
      expect(broadcastRes.status).toBe(200)
      expect(await broadcastRes.json()).toEqual({ ok: true, notified: 1 })

      const receivedTypes = viewerWs.send.mock.calls.map(([raw]) => (JSON.parse(String(raw)) as { type: string }).type)
      expect(receivedTypes).toContain(WS_EVENTS.TYPING_START)
      expect(receivedTypes).toContain(WS_EVENTS.STATUS_UPDATE)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps unchanged server room, split-view channel, and presence alive past 30m during frequent same-server channel switches and sub-10m jitter", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 7, 13, 0, 0)
      vi.setSystemTime(startMs)

      const db = createCountingSqliteD1(openDbs as never)
      seedServerWithMembers(db.sqlite, 4)
      const nowIso = "2026-12-07T13:00:00.000Z"
      db.sqlite.prepare(
        "INSERT INTO community_channel (id, server_id, category_id, name, type, parent_channel_id, creator_id, created_at) VALUES ('ch-2', 'srv-1', NULL, 'ch-2', 'text', NULL, 'user-0', ?), ('ch-3', 'srv-1', NULL, 'ch-3', 'text', NULL, 'user-0', ?)",
      ).run(nowIso, nowIso)

      const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
      const userInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()

      const env = {
        DB: db.d1,
        WS_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn((id: string) => ({
            fetch: vi.fn(async (request: Request) => {
              if (id.startsWith("room:")) {
                let roomDo = roomInstances.get(id)
                if (!roomDo) {
                  const { ctx } = createMockCtx()
                  roomDo = new WebSocketDurableObject(ctx, env)
                  roomInstances.set(id, roomDo)
                }
                return roomDo.fetch(request)
              }
              if (id.startsWith("user:")) {
                const targetDo = userInstances.get(id)
                if (targetDo) return targetDo.fetch(request)
                return Response.json({ sent: 0 })
              }
              return Response.json({ ok: true })
            }),
          })),
        },
      } as unknown as Env

      const { ctx: viewerCtx, getWebSockets: viewerSockets } = createMockCtx()
      const viewerDo = new WebSocketDurableObject(viewerCtx, env)
      userInstances.set("user:user-0", viewerDo)

      const viewerWs = createMockWebSocket()
      viewerWs.serializeAttachment({
        type: "user",
        userId: "user-0",
        targetUserId: "user-0",
        authenticated: true,
        sessionId: "sess-0",
        sessionValidUntil: startMs + 2 * 60 * 60_000,
        name: "User 0",
        discriminator: "0000",
        communityContract: BUSINESS_SCHEMA_VERSION,
        focusRenewedAt: startMs,
      })
      viewerSockets.mockReturnValue([viewerWs])

      // Register online presence in room:server:srv-1 at t = 0 and focus split-view [ch-1, ch-2] at t = 20s (startup offset).
      vi.setSystemTime(startMs + 20_000)
      await viewerDo.webSocketMessage(
        viewerWs as unknown as WebSocket,
        JSON.stringify({
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: "srv-1",
          channelIds: ["ch-1", "ch-2"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
      await roomInstances.get("room:server:srv-1")!.fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-0", online: true }),
      }))

      // Switch secondary channel every 5m while keeping srv-1 and split-view ch-1 unchanged,
      // and send connection.ping with sub-10m jitter (9m 30s intervals: 9.5m, 19m, 28.5m).
      const timelineEvents: Array<{ ms: number; kind: "switch" | "ping"; channel?: "ch-2" | "ch-3" }> = [
        { ms: 5 * 60_000, kind: "switch", channel: "ch-3" },
        { ms: 9 * 60_000 + 30_000, kind: "ping" },
        { ms: 10 * 60_000, kind: "switch", channel: "ch-2" },
        { ms: 15 * 60_000, kind: "switch", channel: "ch-3" },
        { ms: 19 * 60_000, kind: "ping" },
        { ms: 20 * 60_000, kind: "switch", channel: "ch-2" },
        { ms: 25 * 60_000, kind: "switch", channel: "ch-3" },
        { ms: 28 * 60_000 + 30_000, kind: "ping" },
        { ms: 30 * 60_000, kind: "switch", channel: "ch-2" },
      ]

      for (const step of timelineEvents) {
        vi.setSystemTime(startMs + step.ms)
        if (step.kind === "switch") {
          await viewerDo.webSocketMessage(
            viewerWs as unknown as WebSocket,
            JSON.stringify({
              type: COMMUNITY_FOCUS_SET_EVENT,
              serverId: "srv-1",
              channelIds: ["ch-1", step.channel!],
              schemaVersion: BUSINESS_SCHEMA_VERSION,
            }),
          )
        } else {
          await viewerDo.webSocketMessage(
            viewerWs as unknown as WebSocket,
            JSON.stringify({ type: "connection.ping", nonce: `jitter-${step.ms}` }),
          )
          await vi.advanceTimersByTimeAsync(10)
          const attachment = viewerWs.deserializeAttachment() as { focusRenewedAt?: number }
          expect(attachment.focusRenewedAt).toBe(startMs + step.ms)
        }
      }

      // Advance to t = 50m (> 30m since 19m ping, < 30m since 28.5m ping) so skipping the 28.5m sub-10m jitter ping would expire rooms.
      vi.setSystemTime(startMs + 50 * 60_000)
      viewerWs.send.mockClear()

      // Unchanged split-view channel ch-1 still delivers typing past 30m.
      const ch1TypingRes = await roomInstances.get("room:channel:ch-1")!.fetch(new Request("http://internal/room/typing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderUserId: "user-1",
          event: { type: WS_EVENTS.TYPING_START, channelId: "ch-1", userId: "user-1" },
        }),
      }))
      expect(await ch1TypingRes.json()).toEqual({ ok: true, notified: 1 })

      // Unchanged server room srv-1 still delivers broadcasts AND preserves online presence past 30m.
      const serverRoom = roomInstances.get("room:server:srv-1")!
      const broadcastRes = await serverRoom.fetch(new Request("http://internal/room/server-broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: "user-1",
          event: {
            type: WS_EVENTS.STATUS_UPDATE,
            userId: "user-1",
            statusEmoji: "⚡",
            statusText: "Active",
          },
        }),
      }))
      expect(await broadcastRes.json()).toEqual({ ok: true, notified: 1 })

      const presenceSnapRes = await serverRoom.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", active: true, includeSnapshot: true }),
      }))
      expect(await presenceSnapRes.json()).toEqual({ ok: true, onlineUserIds: ["user-0"] })

      const receivedTypes = viewerWs.send.mock.calls.map(([raw]) => (JSON.parse(String(raw)) as { type: string }).type)
      expect(receivedTypes).toContain(WS_EVENTS.TYPING_START)
      expect(receivedTypes).toContain(WS_EVENTS.STATUS_UPDATE)
    } finally {
      vi.useRealTimers()
    }
  })

  it("enforces 1:1 DM blocks in canDeliverCommunityContent, handleClientFocusSet, and friend.block focus eviction", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 3)
    const now = "2026-12-07T00:00:00.000Z"
    db.sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, category_id, name, type, parent_channel_id, creator_id, created_at) VALUES (?, NULL, NULL, NULL, 'dm', NULL, NULL, ?)",
    ).run("dm-0-1", now)
    db.sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation) VALUES ('dm-a', 'dm-0-1', 'user-0', 'access'), ('dm-b', 'dm-0-1', 'user-1', 'access')",
    ).run()

    const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
    const userInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
    const env = {
      DB: db.d1,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((id: string) => ({
          fetch: vi.fn(async (request: Request) => {
            if (id.startsWith("room:")) {
              let roomDo = roomInstances.get(id)
              if (!roomDo) {
                const { ctx } = createMockCtx()
                roomDo = new WebSocketDurableObject(ctx, env)
                roomInstances.set(id, roomDo)
              }
              return roomDo.fetch(request)
            }
            const targetDo = userInstances.get(id)
            return targetDo ? targetDo.fetch(request) : Response.json({ sent: 0 })
          }),
        })),
      },
    } as unknown as Env

    const { ctx: viewerCtx, getWebSockets: viewerSockets } = createMockCtx()
    const viewerDo = new WebSocketDurableObject(viewerCtx, env)
    userInstances.set("user:user-0", viewerDo)

    const viewerWs = createMockWebSocket()
    viewerWs.serializeAttachment({
      type: "user",
      userId: "user-0",
      targetUserId: "user-0",
      authenticated: true,
      sessionId: "sess-0",
      sessionValidUntil: Date.now() + 60 * 60_000,
      name: "User 0",
      discriminator: "0000",
      communityContract: BUSINESS_SCHEMA_VERSION,
      focusRenewedAt: Date.now(),
    })
    viewerSockets.mockReturnValue([viewerWs])

    // Focus the open DM while unblocked -> allowed.
    await viewerDo.webSocketMessage(
      viewerWs as unknown as WebSocket,
      JSON.stringify({
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: null,
        channelIds: ["dm-0-1"],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    )
    expect((viewerWs._attachment as { focusedChannelIds?: string[] }).focusedChannelIds).toEqual(["dm-0-1"])

    // User-0 blocks user-1 in D1 and receives community:friend.block control event.
    db.sqlite.prepare(
      "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES ('blk-0-1', 'user-0', 'user-1', 'blocked', ?, ?)",
    ).run(now, now)
    const blockDelivery = await viewerDo.fetch(createInternalBrowserBroadcastRequest("user-0", {
      type: WS_EVENTS.FRIEND_BLOCK,
      userId: "user-1",
      blockedByViewer: true,
    }))
    expect(blockDelivery.status).toBe(200)
    // DM focus is immediately evicted from socket and channel room.
    expect((viewerWs._attachment as { focusedChannelIds?: string[] }).focusedChannelIds).toEqual([])

    viewerWs.send.mockClear()

    // Subsequent typing.start delivery to user-0 for blocked DM is rejected by canDeliverCommunityContent.
    const blockedTyping = await viewerDo.fetch(createInternalBrowserBroadcastRequest("user-0", {
      type: WS_EVENTS.TYPING_START,
      channelId: "dm-0-1",
      userId: "user-1",
    }))
    expect(blockedTyping.status).toBe(200)
    expect(await blockedTyping.json()).toEqual({ sent: 0 })
    expect(viewerWs.send).not.toHaveBeenCalled()

    // Re-focusing the blocked DM via handleClientFocusSet is also rejected.
    await viewerDo.webSocketMessage(
      viewerWs as unknown as WebSocket,
      JSON.stringify({
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: null,
        channelIds: ["dm-0-1"],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    )
    expect((viewerWs._attachment as { focusedChannelIds?: string[] }).focusedChannelIds).toEqual([])
  })

  it("evicts revoked focus on kick/channel removal and re-authorizes on 10m renewal so zero control events leak", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 7, 13, 0, 0)
      vi.setSystemTime(startMs)

      const db = createCountingSqliteD1(openDbs as never)
      seedServerWithMembers(db.sqlite, 3)

      const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
      const userInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
      const env = {
        DB: db.d1,
        WS_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn((id: string) => ({
            fetch: vi.fn(async (request: Request) => {
              if (id.startsWith("room:")) {
                let roomDo = roomInstances.get(id)
                if (!roomDo) {
                  const { ctx } = createMockCtx()
                  roomDo = new WebSocketDurableObject(ctx, env)
                  roomInstances.set(id, roomDo)
                }
                return roomDo.fetch(request)
              }
              const targetDo = userInstances.get(id)
              return targetDo ? targetDo.fetch(request) : Response.json({ sent: 0 })
            }),
          })),
        },
      } as unknown as Env

      const { ctx: kickedCtx, getWebSockets: kickedSockets } = createMockCtx()
      const kickedDo = new WebSocketDurableObject(kickedCtx, env)
      userInstances.set("user:user-1", kickedDo)

      const kickedWs = createMockWebSocket()
      kickedWs.serializeAttachment({
        type: "user",
        userId: "user-1",
        targetUserId: "user-1",
        authenticated: true,
        sessionId: "sess-1",
        sessionValidUntil: startMs + 2 * 60 * 60_000,
        name: "User 1",
        discriminator: "0001",
        communityContract: BUSINESS_SCHEMA_VERSION,
        focusRenewedAt: startMs,
      })
      kickedSockets.mockReturnValue([kickedWs])

      // Focus srv-1 + ch-1.
      await kickedDo.webSocketMessage(
        kickedWs as unknown as WebSocket,
        JSON.stringify({
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: "srv-1",
          channelIds: ["ch-1"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
      expect((kickedWs._attachment as { focusedServerId?: string | null; focusedChannelIds?: string[] })).toMatchObject({
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-1"],
      })

      // Kick user-1 from srv-1 in D1 and deliver community:member.leave control event.
      db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-1'").run()
      await kickedDo.fetch(createInternalBrowserBroadcastRequest("user-1", {
        type: WS_EVENTS.MEMBER_LEAVE,
        serverId: "srv-1",
        userId: "user-1",
      }))

      // Focused server & channel immediately cleared and unregistered from scope rooms.
      expect((kickedWs._attachment as { focusedServerId?: string | null; focusedChannelIds?: string[] })).toMatchObject({
        focusedServerId: null,
        focusedChannelIds: [],
      })

      kickedWs.send.mockClear()

      const serverRoom = roomInstances.get("room:server:srv-1")!
      const controlEvents = [
        { type: WS_EVENTS.STATUS_UPDATE, userId: "user-0", statusEmoji: "⚡", statusText: "Busy" },
        { type: WS_EVENTS.PROFILE_UPDATE, userId: "user-0", name: "Renamed", discriminator: "0000", aboutMe: "Bio", bannerColor: null, kind: "human", ownerUserId: null },
        { type: WS_EVENTS.IDENTITY_UPDATE, userId: "user-0", avatar: "new-av", avatarVersion: 2 },
      ]
      await serverRoom.fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-0", online: true }),
      }))
      for (const event of controlEvents) {
        await serverRoom.fetch(new Request("http://internal/room/server-broadcast", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: "user-0", event }),
        }))
      }
      expect(kickedWs.send).not.toHaveBeenCalled()

      // Now test direct renewal re-authorization: simulate a stale socket attachment that missed the leave event.
      const { ctx: staleCtx, getWebSockets: staleSockets } = createMockCtx()
      const staleDo = new WebSocketDurableObject(staleCtx, env)
      userInstances.set("user:user-2", staleDo)
      const staleWs = createMockWebSocket()
      staleWs.serializeAttachment({
        type: "user",
        userId: "user-2",
        targetUserId: "user-2",
        authenticated: true,
        sessionId: "sess-2",
        sessionValidUntil: startMs + 2 * 60 * 60_000,
        name: "User 2",
        discriminator: "0002",
        communityContract: BUSINESS_SCHEMA_VERSION,
        focusRenewedAt: startMs,
      })
      staleSockets.mockReturnValue([staleWs])

      await staleDo.webSocketMessage(
        staleWs as unknown as WebSocket,
        JSON.stringify({
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: "srv-1",
          channelIds: ["ch-1"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )

      // Remove user-2 in D1 WITHOUT delivering member.leave, then trigger 10m renewal via connection.ping.
      db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-2'").run()
      vi.setSystemTime(startMs + 10 * 60_000)
      await staleDo.webSocketMessage(
        staleWs as unknown as WebSocket,
        JSON.stringify({ type: "connection.ping", nonce: "renew-reauth" }),
      )
      await vi.advanceTimersByTimeAsync(10)

      expect((staleWs._attachment as { focusedServerId?: string | null; focusedChannelIds?: string[] })).toMatchObject({
        focusedServerId: null,
        focusedChannelIds: [],
      })

      staleWs.send.mockClear()
      await serverRoom.fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-0", online: false }),
      }))
      for (const event of controlEvents) {
        await serverRoom.fetch(new Request("http://internal/room/server-broadcast", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: "user-0", event }),
        }))
      }
      expect(staleWs.send).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
