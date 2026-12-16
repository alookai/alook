import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_FOCUS_SET_EVENT,
  WS_EVENTS,
} from "@alook/shared"
import { createMockCtx, createUserSocket } from "../__mocks__/cf"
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
  vi.useRealTimers()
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
    const ws = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })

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

    const viewerWs = createUserSocket({ userId: "user-9", targetUserId: "user-9", communityContract: BUSINESS_SCHEMA_VERSION, sessionId: "sess-9", sessionValidUntil: Date.now() + 60_000 })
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
      const viewerWs = createUserSocket({ userId: "user-1", targetUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION, sessionId: "sess-1", sessionValidUntil: nowMs + 60 * 60_000, focusRenewedAt: nowMs })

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
    const ws = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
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
    const ws = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })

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

      const viewerWs = createUserSocket({ userId: "user-0", targetUserId: "user-0", sessionId: "sess-0", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 0", discriminator: "0000", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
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

      const viewerWs = createUserSocket({ userId: "user-0", targetUserId: "user-0", sessionId: "sess-0", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 0", discriminator: "0000", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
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

    const viewerWs = createUserSocket({ userId: "user-0", targetUserId: "user-0", sessionId: "sess-0", sessionValidUntil: Date.now() + 60 * 60_000, name: "User 0", discriminator: "0000", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: Date.now() })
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

      const kickedWs = createUserSocket({ userId: "user-1", targetUserId: "user-1", sessionId: "sess-1", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 1", discriminator: "0001", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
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
      const staleWs = createUserSocket({ userId: "user-2", targetUserId: "user-2", sessionId: "sess-2", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 2", discriminator: "0002", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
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

  it("handles /room/online-users cold-start hydration, 503 fail-closed storage errors, and alarm TTL expiration broadcast", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 13, 10, 0, 0)
      vi.setSystemTime(startMs)

      const backing = new Map<string, unknown>()
      let alarmAt: number | null = null
      let failGet = false
      const deliveredToViewers: Array<{ target: string; body: Record<string, unknown> }> = []

      const makeRoomDo = () => {
        const { ctx } = createMockCtx()
        const storage = {
          get: vi.fn(async (key: string) => {
            if (failGet) throw new Error("storage offline")
            return backing.get(key)
          }),
          put: vi.fn(async (key: string, value: unknown) => { backing.set(key, value) }),
          delete: vi.fn(async (key: string) => { backing.delete(key) }),
          getAlarm: vi.fn(async () => alarmAt),
          setAlarm: vi.fn(async (ts: number) => { alarmAt = ts }),
          deleteAlarm: vi.fn(async () => { alarmAt = null }),
        }
        const env = {
          WS_DO: {
            idFromName: vi.fn((name: string) => name),
            get: vi.fn((id: string) => ({
              fetch: vi.fn(async (req: Request) => {
                deliveredToViewers.push({ target: id, body: await req.clone().json() as Record<string, unknown> })
                return Response.json({ sent: 1 })
              }),
            })),
          },
        } as unknown as Env
        return new WebSocketDurableObject({ ...ctx, storage } as unknown as DurableObjectState, env)
      }

      // User-1 connects and user-2 focuses server room at t = 0.
      await makeRoomDo().fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", online: true }),
      }))
      await makeRoomDo().fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", active: true, markOnline: true }),
      }))
      expect(alarmAt).toBe(startMs + 30 * 60_000)

      // Cold-start instance recovers onlineUsers from ctx.storage via /room/online-users.
      const hydrated = await makeRoomDo().fetch(new Request("http://internal/room/online-users", { method: "POST" }))
      expect(hydrated.status).toBe(200)
      expect(await hydrated.json()).toEqual({ ok: true, onlineUserIds: ["user-1", "user-2"] })

      // Storage failure fails closed with 503 instead of returning empty (false-offline).
      failGet = true
      const failed = await makeRoomDo().fetch(new Request("http://internal/room/online-users", { method: "POST" }))
      expect(failed.status).toBe(503)
      failGet = false

      // Renew user-2 at t = 15m; user-1 crashes abnormally and never renews.
      vi.setSystemTime(startMs + 15 * 60_000)
      await makeRoomDo().fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", active: true, markOnline: true }),
      }))

      // Advance to user-1's exact 30m TTL boundary (t = 30m) and trigger DO alarm on a cold-started instance.
      // Verifies exact-boundary pruning (<= cutoff) with no spin loop: alarmAt must immediately advance to user-2's expiry.
      vi.setSystemTime(startMs + 30 * 60_000)
      deliveredToViewers.length = 0
      await makeRoomDo().alarm()

      // User-1 is pruned and active viewer user-2 receives PRESENCE_UPDATE(offline) for user-1.
      const afterAlarm = await makeRoomDo().fetch(new Request("http://internal/room/online-users", { method: "POST" }))
      expect(await afterAlarm.json()).toEqual({ ok: true, onlineUserIds: ["user-2"] })
      expect(deliveredToViewers).toEqual([
        {
          target: "user:user-2",
          body: expect.objectContaining({
            type: WS_EVENTS.PRESENCE_UPDATE,
            userId: "user-1",
            online: false,
          }),
        },
      ])
      expect(alarmAt).toBe(startMs + 45 * 60_000)

      // Advance to user-2's exact TTL boundary -> alarm sweeps everything and deletes the alarm.
      vi.setSystemTime(startMs + 45 * 60_000)
      await makeRoomDo().alarm()
      const empty = await makeRoomDo().fetch(new Request("http://internal/room/online-users", { method: "POST" }))
      expect(await empty.json()).toEqual({ ok: true, onlineUserIds: [] })
      expect(alarmAt).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("skips stale offline broadcast when a user reconnects during alarm fan-out and caches empty hydration on non-room DO alarms", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 13, 11, 0, 0)
      vi.setSystemTime(startMs)

      // Part A: Non-room DO (empty storage) pays storage.get once on first alarm, then 0 on subsequent alarms.
      const emptyBacking = new Map<string, unknown>()
      const emptyStorage = {
        get: vi.fn(async (key: string) => emptyBacking.get(key)),
        put: vi.fn(async (key: string, val: unknown) => { emptyBacking.set(key, val) }),
        delete: vi.fn(async (key: string) => { emptyBacking.delete(key) }),
        getAlarm: vi.fn(async () => null),
        setAlarm: vi.fn(async () => {}),
        deleteAlarm: vi.fn(async () => {}),
      }
      const { ctx: machineCtx } = createMockCtx()
      const machineDo = new WebSocketDurableObject(
        { ...machineCtx, storage: emptyStorage } as unknown as DurableObjectState,
        {} as unknown as Env,
      )
      await machineDo.alarm()
      expect(emptyStorage.get).toHaveBeenCalledWith("scope-room:active-viewers")
      expect(emptyStorage.get).toHaveBeenCalledWith("scope-room:online-users")
      emptyStorage.get.mockClear()
      await machineDo.alarm()
      expect(emptyStorage.get).not.toHaveBeenCalledWith("scope-room:active-viewers")
      expect(emptyStorage.get).not.toHaveBeenCalledWith("scope-room:online-users")

      // Part B: Concurrent reconnect while alarm() is fanning out offline notifications.
      const backing = new Map<string, unknown>()
      const delivered: Array<{ target: string; body: Record<string, unknown> }> = []
      let releaseFirstBroadcast!: () => void
      const firstBroadcastGate = new Promise<void>((resolve) => { releaseFirstBroadcast = resolve })
      let firstBroadcastStarted!: () => void
      const firstBroadcastStartedPromise = new Promise<void>((resolve) => { firstBroadcastStarted = resolve })
      let broadcastCount = 0

      const { ctx: roomCtx } = createMockCtx()
      const storage = {
        get: vi.fn(async (key: string) => backing.get(key)),
        put: vi.fn(async (key: string, val: unknown) => { backing.set(key, val) }),
        delete: vi.fn(async (key: string) => { backing.delete(key) }),
        getAlarm: vi.fn(async () => null),
        setAlarm: vi.fn(async () => {}),
        deleteAlarm: vi.fn(async () => {}),
      }
      const env = {
        WS_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn((id: string) => ({
            fetch: vi.fn(async (req: Request) => {
              const body = await req.clone().json() as Record<string, unknown>
              delivered.push({ target: id, body })
              broadcastCount += 1
              if (broadcastCount === 1) {
                firstBroadcastStarted()
                await firstBroadcastGate
              }
              return Response.json({ sent: 1 })
            }),
          })),
        },
      } as unknown as Env
      const roomDo = new WebSocketDurableObject({ ...roomCtx, storage } as unknown as DurableObjectState, env)

      // Seed expired user-1 and user-2, plus fresh active viewer user-3.
      await roomDo.fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", online: true }),
      }))
      await roomDo.fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", online: true }),
      }))
      vi.setSystemTime(startMs + 15 * 60_000)
      await roomDo.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-3", active: true, markOnline: true }),
      }))

      // Fire alarm at t = 30m: user-1 and user-2 expire; pause while broadcasting user-1 offline,
      // and reconnect user-2 before alarm reaches user-2's offline broadcast.
      vi.setSystemTime(startMs + 30 * 60_000)
      delivered.length = 0
      const alarmPromise = roomDo.alarm()
      await firstBroadcastStartedPromise

      await roomDo.fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", online: true }),
      }))
      releaseFirstBroadcast()
      await alarmPromise

      // user-2 must NOT receive a stale offline broadcast after reconnecting, and must remain online!
      const offlineUsersBroadcast = delivered
        .filter((d) => d.body.type === WS_EVENTS.PRESENCE_UPDATE && d.body.online === false)
        .map((d) => d.body.userId)
      expect(offlineUsersBroadcast).toEqual(["user-1"])
      const snap = await roomDo.fetch(new Request("http://internal/room/online-users", { method: "POST" }))
      expect(((await snap.json()) as { onlineUserIds: string[] }).onlineUserIds.sort()).toEqual(["user-2", "user-3"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("prunes room:server presence on MEMBER_LEAVE/SERVER_DELETE even with 0 open sockets, and serializes focus/renewal races against disconnect", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 13, 12, 0, 0)
      vi.setSystemTime(startMs)

      const db = createCountingSqliteD1(openDbs as never)
      seedServerWithMembers(db.sqlite, 3)

      const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
      let deferFocusRpc = false
      let releaseFocusRpc!: () => void
      let focusRpcStarted!: () => void
      const focusRpcStartedPromise = new Promise<void>((resolve) => { focusRpcStarted = resolve })
      const focusRpcGate = new Promise<void>((resolve) => { releaseFocusRpc = resolve })

      const getRoom = (id: string) => {
        let inst = roomInstances.get(id)
        if (!inst) {
          const { ctx } = createMockCtx()
          inst = new WebSocketDurableObject(ctx, env)
          roomInstances.set(id, inst)
        }
        return inst
      }
      const readRoomOnline = async (serverId: string) => {
        const res = await getRoom(`room:server:${serverId}`).fetch(new Request("http://internal/room/online-users", { method: "POST" }))
        return ((await res.json()) as { onlineUserIds: string[] }).onlineUserIds
      }

      const env = {
        DB: db.d1,
        WS_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn((id: string) => ({
            fetch: vi.fn(async (request: Request) => {
              const url = new URL(request.url)
              if (deferFocusRpc && id === "room:server:srv-1" && url.pathname === "/room/focus") {
                deferFocusRpc = false
                focusRpcStarted()
                await focusRpcGate
              }
              if (id.startsWith("room:")) return getRoom(id).fetch(request)
              return Response.json({ sent: 0 })
            }),
          })),
        },
      } as unknown as Env

      // 1. Offline / bot user with 0 open sockets is still removed from room:server on MEMBER_LEAVE and SERVER_DELETE.
      await getRoom("room:server:srv-1").fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", online: true }),
      }))
      await getRoom("room:server:srv-1").fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", online: true }),
      }))
      const { ctx: zeroCtx1 } = createMockCtx()
      const zeroDo1 = new WebSocketDurableObject(zeroCtx1, env)
      await zeroDo1.fetch(createInternalBrowserBroadcastRequest("user-1", {
        type: WS_EVENTS.MEMBER_LEAVE,
        serverId: "srv-1",
        userId: "user-1",
      }))
      expect(await readRoomOnline("srv-1")).toEqual(["user-2"])

      const { ctx: zeroCtx2 } = createMockCtx()
      const zeroDo2 = new WebSocketDurableObject(zeroCtx2, env)
      await zeroDo2.fetch(createInternalBrowserBroadcastRequest("user-2", {
        type: WS_EVENTS.SERVER_DELETE,
        serverId: "srv-1",
      }))
      expect(await readRoomOnline("srv-1")).toEqual([])

      // 2. In-flight handleClientFocusSet (markOnline: true) racing webSocketClose must finish offline.
      const { ctx: raceCtx, webSockets } = createMockCtx()
      const raceDo = new WebSocketDurableObject(raceCtx, env)
      const ws = createUserSocket({
        userId: "user-0",
        targetUserId: "user-0",
        sessionId: "sess-0",
        sessionValidUntil: startMs + 2 * 60 * 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
        focusRenewedAt: startMs,
      })
      webSockets.push(ws)

      deferFocusRpc = true
      const focusPromise = raceDo.webSocketMessage(
        ws as unknown as WebSocket,
        JSON.stringify({
          type: COMMUNITY_FOCUS_SET_EVENT,
          serverId: "srv-1",
          channelIds: ["ch-1"],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      )
      await focusRpcStartedPromise

      const closePromise = raceDo.webSocketClose(ws as unknown as WebSocket, 1000, "closed", true)
      releaseFocusRpc()
      await Promise.all([focusPromise, closePromise])
      expect(await readRoomOnline("srv-1")).toEqual([])

      // 3. Stale connection.ping renewal racing webSocketClose must NOT resurrect the closed user.
      let deferServerList = false
      let releaseServerList!: () => void
      let serverListStarted!: () => void
      const serverListStartedPromise = new Promise<void>((resolve) => { serverListStarted = resolve })
      const serverListGate = new Promise<void>((resolve) => { releaseServerList = resolve })
      const wrappedD1: D1Database = {
        ...db.d1,
        withSession() { return wrappedD1 },
        prepare(sql: string) {
          const stmt = db.d1.prepare(sql)
          if (deferServerList && sql.includes("community_server_member") && sql.includes("server_id")) {
            return {
              ...stmt,
              bind(...args: unknown[]) {
                const bound = stmt.bind(...args)
                const gate = async () => {
                  if (deferServerList) {
                    deferServerList = false
                    serverListStarted()
                    await serverListGate
                  }
                }
                return {
                  ...bound,
                  async raw() {
                    await gate()
                    return bound.raw()
                  },
                  async all() {
                    await gate()
                    return bound.all()
                  },
                }
              },
            }
          }
          return stmt
        },
      } as unknown as D1Database
      const { ctx: renewCtx, webSockets: renewSockets } = createMockCtx()
      const renewDo = new WebSocketDurableObject(renewCtx, { ...env, DB: wrappedD1 } as unknown as Env)
      const renewWs = createUserSocket({
        userId: "user-0",
        targetUserId: "user-0",
        sessionId: "sess-0",
        sessionValidUntil: startMs + 2 * 60 * 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
        focusRenewedAt: startMs,
      })
      renewSockets.push(renewWs)

      vi.setSystemTime(startMs + 10 * 60_000)
      deferServerList = true
      const pingPromise = renewDo.webSocketMessage(
        renewWs as unknown as WebSocket,
        JSON.stringify({ type: "connection.ping", nonce: "race-renew" }),
      )
      await serverListStartedPromise

      const renewClosePromise = renewDo.webSocketClose(renewWs as unknown as WebSocket, 1000, "closed", true)
      releaseServerList()
      await Promise.all([pingPromise, renewClosePromise])
      await vi.advanceTimersByTimeAsync(10)
      expect(await readRoomOnline("srv-1")).toEqual([])

      // 4. Transient D1 failure in listDirectPresencePeerIds does not block server room presence,
      // and transient D1 failure in listServerIdsForUser during renewal resets focusRenewedAt to 0.
      let failFriendsQuery = true
      let failServerListQuery = false
      const flakyD1: D1Database = {
        ...db.d1,
        withSession() { return flakyD1 },
        prepare(sql: string) {
          const stmt = db.d1.prepare(sql)
          const shouldFail = (failFriendsQuery && sql.includes("community_friendship"))
            || (failServerListQuery && sql.includes("community_server_member"))
          if (!shouldFail) return stmt
          return {
            ...stmt,
            bind(..._args: unknown[]) {
              return {
                all: async () => { throw new Error("D1_ERROR: SQLITE_BUSY") },
                first: async () => { throw new Error("D1_ERROR: SQLITE_BUSY") },
                run: async () => { throw new Error("D1_ERROR: SQLITE_BUSY") },
                raw: async () => { throw new Error("D1_ERROR: SQLITE_BUSY") },
              }
            },
          }
        },
      } as unknown as D1Database
      const { ctx: flakyCtx, webSockets: flakySockets } = createMockCtx()
      const flakyDo = new WebSocketDurableObject(flakyCtx, { ...env, DB: flakyD1 } as unknown as Env)
      const flakyWs = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
      flakySockets.push(flakyWs)

      await flakyDo.webSocketMessage(
        flakyWs as unknown as WebSocket,
        JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
      )
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await readRoomOnline("srv-1")).toEqual(["user-0"])

      failFriendsQuery = false
      failServerListQuery = true
      vi.setSystemTime(startMs + 25 * 60_000)
      await flakyDo.webSocketMessage(
        flakyWs as unknown as WebSocket,
        JSON.stringify({ type: "connection.ping", nonce: "flaky-renew" }),
      )
      await vi.advanceTimersByTimeAsync(1_000)
      expect((flakyWs.deserializeAttachment() as { focusRenewedAt?: number }).focusRenewedAt).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("clears presence on session revocation & webSocketError, serializes multi-tab races, and syncs cross-server join/leave", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 3)
    const nowIso = "2026-12-13T10:00:00.000Z"
    db.sqlite.prepare(
      "INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES ('srv-2', 'Srv2', '0002', '', 'user-0', ?)",
    ).run(nowIso)

    const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
    const getRoom = (serverId: string) => {
      const id = `room:server:${serverId}`
      let inst = roomInstances.get(id)
      if (!inst) {
        const { ctx } = createMockCtx()
        inst = new WebSocketDurableObject(ctx, env)
        roomInstances.set(id, inst)
      }
      return inst
    }
    const readRoomOnline = async (serverId: string) => {
      const res = await getRoom(serverId).fetch(new Request("http://internal/room/online-users", { method: "POST" }))
      return ((await res.json()) as { onlineUserIds: string[] }).onlineUserIds
    }

    const env = {
      DB: db.d1,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((id: string) => ({
          fetch: vi.fn(async (request: Request) => {
            if (id.startsWith("room:server:")) {
              return getRoom(id.slice("room:server:".length)).fetch(request)
            }
            return Response.json({ sent: 0 })
          }),
        })),
      },
    } as unknown as Env

    const { ctx: userCtx, webSockets } = createMockCtx()
    const userDo = new WebSocketDurableObject(userCtx, env)

    // Tab 1 authenticates -> user-0 is online in srv-1.
    const tab1 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
    webSockets.push(tab1)
    await userDo.webSocketMessage(
      tab1 as unknown as WebSocket,
      JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
    )
    await flush()
    expect(await readRoomOnline("srv-1")).toEqual(["user-0"])

    // Cross-server: user-0 joins srv-2 while already online -> member.join immediately marks user-0 online in srv-2.
    db.sqlite.prepare(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('m-s2', 'srv-2', 'user-0', 'member', ?)",
    ).run(nowIso)
    await userDo.fetch(createInternalBrowserBroadcastRequest("user-0", {
      type: WS_EVENTS.MEMBER_JOIN,
      serverId: "srv-2",
      online: true,
      member: {
        id: "m-s2",
        userId: "user-0",
        name: "User 0",
        discriminator: "0000",
        avatar: null,
        avatarVersion: 0,
        role: "member",
        joinedAt: nowIso,
      },
    }))
    expect(await readRoomOnline("srv-2")).toEqual(["user-0"])

    // Cross-server: user-0 leaves srv-1 -> removed from srv-1, remains online in srv-2.
    db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-0'").run()
    await userDo.fetch(createInternalBrowserBroadcastRequest("user-0", {
      type: WS_EVENTS.MEMBER_LEAVE,
      serverId: "srv-1",
      userId: "user-0",
    }))
    expect(await readRoomOnline("srv-1")).toEqual([])
    expect(await readRoomOnline("srv-2")).toEqual(["user-0"])

    // Multi-tab: Tab 2 connects; closing Tab 1 keeps user-0 online in srv-2.
    const tab2 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
    webSockets.push(tab2)
    await userDo.webSocketMessage(
      tab2 as unknown as WebSocket,
      JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
    )
    await flush()
    await userDo.webSocketClose(tab1 as unknown as WebSocket, 1000, "closed", true)
    expect(await readRoomOnline("srv-2")).toEqual(["user-0"])

    // Abnormal error on last socket (Tab 2) immediately marks user-0 offline without waiting for webSocketClose.
    await userDo.webSocketError(tab2 as unknown as WebSocket, new Error("network reset"))
    expect(await readRoomOnline("srv-2")).toEqual([])

    // Reconnect Tab 3, then revoke session in D1 and expire sessionValidUntil -> refreshUserSession clears presence.
    const tab3 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
    webSockets.length = 0
    webSockets.push(tab3)
    await userDo.webSocketMessage(
      tab3 as unknown as WebSocket,
      JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
    )
    await flush()
    expect(await readRoomOnline("srv-2")).toEqual(["user-0"])

    db.sqlite.prepare("DELETE FROM session WHERE userId = 'user-0'").run()
    const att = tab3.deserializeAttachment() as Record<string, unknown>
    tab3.serializeAttachment({ ...att, sessionValidUntil: 0 })
    await userDo.fetch(new Request("http://internal/check-user-online?userId=user-0"))
    expect(await readRoomOnline("srv-2")).toEqual([])
  })

  it("broadcasts online:true when presence-renew or focus(markOnline) resurrects a user after 30m alarm eviction, and restores immediately when Tab 2 opens while Tab 1 was idle >30m", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 13, 14, 0, 0)
      vi.setSystemTime(startMs)

      const db = createCountingSqliteD1(openDbs as never)
      seedServerWithMembers(db.sqlite, 3)

      const deliveredToViewers: Array<{ target: string; body: Record<string, unknown> }> = []
      const roomInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()

      const getRoom = (id: string) => {
        let inst = roomInstances.get(id)
        if (!inst) {
          const { ctx } = createMockCtx()
          inst = new WebSocketDurableObject(ctx, env)
          roomInstances.set(id, inst)
        }
        return inst
      }
      const readRoomOnline = async (serverId: string) => {
        const res = await getRoom(`room:server:${serverId}`).fetch(new Request("http://internal/room/online-users", { method: "POST" }))
        return ((await res.json()) as { onlineUserIds: string[] }).onlineUserIds
      }

      const env = {
        DB: db.d1,
        WS_DO: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn((id: string) => ({
            fetch: vi.fn(async (request: Request) => {
              if (id.startsWith("room:")) return getRoom(id).fetch(request)
              deliveredToViewers.push({ target: id, body: await request.clone().json() as Record<string, unknown> })
              return Response.json({ sent: 1 })
            }),
          })),
        },
      } as unknown as Env

      // Part 1: user-1 is evicted by 30m alarm while viewer user-2 stays fresh;
      // subsequent /room/presence-renew must restore user-1 AND broadcast online:true to user-2.
      const room = getRoom("room:server:srv-1")
      await room.fetch(new Request("http://internal/room/presence-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", online: true }),
      }))
      vi.setSystemTime(startMs + 15 * 60_000)
      await room.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", active: true, markOnline: true }),
      }))

      // Alarm evicts user-1 at t = 30m -> user-2 receives online:false.
      vi.setSystemTime(startMs + 30 * 60_000)
      deliveredToViewers.length = 0
      await room.alarm()
      expect(await readRoomOnline("srv-1")).toEqual(["user-2"])
      expect(deliveredToViewers).toEqual([
        { target: "user:user-2", body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "user-1", online: false }) },
      ])

      // user-1's live socket resumes and sends /room/presence-renew -> must broadcast online:true to user-2.
      deliveredToViewers.length = 0
      await room.fetch(new Request("http://internal/room/presence-renew", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1" }),
      }))
      expect((await readRoomOnline("srv-1")).sort()).toEqual(["user-1", "user-2"])
      expect(deliveredToViewers).toEqual([
        { target: "user:user-2", body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "user-1", online: true }) },
      ])

      // Renewing an ALREADY-online user must NOT spam duplicate online:true broadcasts.
      deliveredToViewers.length = 0
      await room.fetch(new Request("http://internal/room/presence-renew", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1" }),
      }))
      expect(deliveredToViewers).toEqual([])

      // Focus with markOnline:true for an absent user also broadcasts online:true to other viewers.
      deliveredToViewers.length = 0
      await room.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-0", active: true, markOnline: true }),
      }))
      expect(deliveredToViewers).toEqual([
        { target: "user:user-2", body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "user-0", online: true }) },
      ])

      // Part 2: Tab 1 authenticates for user-0, sits backgrounded > 30m (evicted by alarm),
      // then Tab 2 authenticates while Tab 1 is still open -> user-0 must immediately be
      // restored in room:server:srv-1 AND broadcast online:true to active viewer user-2.
      const { ctx: userCtx, webSockets } = createMockCtx()
      const userDo = new WebSocketDurableObject(userCtx, env)
      const tab1Start = startMs + 31 * 60_000
      vi.setSystemTime(tab1Start)
      const tab1 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
      webSockets.push(tab1)
      await userDo.webSocketMessage(
        tab1 as unknown as WebSocket,
        JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
      )
      await vi.advanceTimersByTimeAsync(10)
      expect(await readRoomOnline("srv-1")).toContain("user-0")

      // Keep viewer user-2 fresh at t+15m, while Tab 1 stays backgrounded without pinging.
      vi.setSystemTime(tab1Start + 15 * 60_000)
      await room.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-2", active: true, markOnline: true }),
      }))

      // At t+31m, alarm evicts idle user-0 (even though Tab 1 socket is still open in userDo).
      vi.setSystemTime(tab1Start + 31 * 60_000)
      await room.alarm()
      expect(await readRoomOnline("srv-1")).not.toContain("user-0")

      // Now Tab 2 opens and authenticates while Tab 1 is still open -> must NOT skip online transition!
      deliveredToViewers.length = 0
      const tab2 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
      webSockets.push(tab2)
      await userDo.webSocketMessage(
        tab2 as unknown as WebSocket,
        JSON.stringify({ type: "auth", token: "token-0", communityContract: BUSINESS_SCHEMA_VERSION }),
      )
      await vi.advanceTimersByTimeAsync(10)
      expect(await readRoomOnline("srv-1")).toContain("user-0")
      expect(deliveredToViewers).toContainEqual({
        target: "user:user-2",
        body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "user-0", online: true }),
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("A7: /room/presence-renew batches { userIds } in 1 RPC and stays backward-compatible with { userId }", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 4)
    const delivered: Array<{ target: string; body: unknown }> = []
    const roomEnv: Env = {
      DB: db.d1,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((target: string) => ({
          fetch: vi.fn(async (req: Request) => {
            delivered.push({ target, body: await req.json() })
            return Response.json({ sent: 1 })
          }),
        })),
      },
    } as unknown as Env
    const { ctx } = createMockCtx()
    const room = new WebSocketDurableObject(ctx, roomEnv)

    // Register viewer user-3 in server room
    await room.fetch(new Request("http://internal/room/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-3", active: true }),
    }))
    delivered.length = 0

    // Batched { userIds } payload marks both user-1 and user-2 online in 1 RPC
    const batchResp = await room.fetch(new Request("http://internal/room/presence-renew", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userIds: ["user-1", "user-2", "user-1"] }),
    }))
    expect(await batchResp.json()).toEqual({ ok: true })
    expect(delivered.filter((d) => d.target === "user:user-3")).toHaveLength(2)

    // Re-renewing the same users produces 0 duplicate broadcasts
    delivered.length = 0
    const repeatResp = await room.fetch(new Request("http://internal/room/presence-renew", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userIds: ["user-1", "user-2"] }),
    }))
    expect(await repeatResp.json()).toEqual({ ok: true })
    expect(delivered).toHaveLength(0)

    // Legacy single { userId } payload continues working seamlessly
    const legacyResp = await room.fetch(new Request("http://internal/room/presence-renew", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-0" }),
    }))
    expect(await legacyResp.json()).toEqual({ ok: true })
    expect(delivered.filter((d) => d.target === "user:user-3")).toHaveLength(1)

    const onlineResp = await room.fetch(new Request("http://internal/room/online-users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }))
    const onlineBody = (await onlineResp.json()) as { onlineUserIds: string[] }
    expect(onlineBody.onlineUserIds.sort()).toEqual(["user-0", "user-1", "user-2"])
  })

  it("re-arms DO alarm after an early alarm fire when targetMs matches the previously scheduled alarm", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 16, 12, 0, 0)
      vi.setSystemTime(startMs)
      const backing = new Map<string, unknown>()
      let alarmAt: number | null = null
      const setAlarmCalls: number[] = []
      const storage = {
        get: vi.fn(async (key: string) => backing.get(key)),
        put: vi.fn(async (key: string, val: unknown) => { backing.set(key, val) }),
        delete: vi.fn(async (key: string) => { backing.delete(key) }),
        getAlarm: vi.fn(async () => alarmAt),
        setAlarm: vi.fn(async (ms: number) => { setAlarmCalls.push(ms); alarmAt = ms }),
        deleteAlarm: vi.fn(async () => { alarmAt = null }),
      }
      const { ctx } = createMockCtx()
      const room = new WebSocketDurableObject({ ...ctx, storage } as unknown as DurableObjectState, {} as Env)

      const focusRes = await room.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", active: true, markOnline: false }),
      }))
      expect(focusRes.status).toBe(200)
      expect(alarmAt).toBe(startMs + 30 * 60_000)
      expect(setAlarmCalls).toEqual([startMs + 30 * 60_000])

      // Simulate Cloudflare DO runtime clearing the alarm upon early/spurious wake before alarm() runs.
      alarmAt = null
      await room.alarm()

      expect(alarmAt).toBe(startMs + 30 * 60_000)
      expect(setAlarmCalls).toEqual([startMs + 30 * 60_000, startMs + 30 * 60_000])
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not skip deleteAlarm when hydration getAlarm() threw transiently and the room later empties", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 16, 12, 5, 0)
      vi.setSystemTime(startMs)
      const backing = new Map<string, unknown>([
        ["scope-room:active-viewers", { "user-1": startMs }],
      ])
      let alarmAt: number | null = startMs + 30 * 60_000
      let failFirstGetAlarm = true
      const storage = {
        get: vi.fn(async (key: string) => backing.get(key)),
        put: vi.fn(async (key: string, val: unknown) => { backing.set(key, val) }),
        delete: vi.fn(async (key: string) => { backing.delete(key) }),
        getAlarm: vi.fn(async () => {
          if (failFirstGetAlarm) {
            failFirstGetAlarm = false
            throw new Error("transient getAlarm failure")
          }
          return alarmAt
        }),
        setAlarm: vi.fn(async (ms: number) => { alarmAt = ms }),
        deleteAlarm: vi.fn(async () => { alarmAt = null }),
      }
      const { ctx } = createMockCtx()
      const room = new WebSocketDurableObject({ ...ctx, storage } as unknown as DurableObjectState, {} as Env)

      // Unfocusing the only viewer hydrates (with transient getAlarm throw) and empties the room.
      const res = await room.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-1", active: false }),
      }))
      expect(res.status).toBe(200)
      expect(storage.deleteAlarm).toHaveBeenCalledTimes(1)
      expect(alarmAt).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("coalesces concurrent /room/focus writes durably and fans out 1,200 viewers in parallel within <= 400 subrequests per DO", async () => {
    const backing = new Map<string, unknown>()
    let putCalls = 0
    let alarmAt: number | null = null
    const storage = {
      get: vi.fn(async (key: string) => backing.get(key)),
      put: vi.fn(async (key: string, val: unknown) => {
        putCalls += 1
        await new Promise((r) => setTimeout(r, 2))
        backing.set(key, val)
      }),
      delete: vi.fn(async (key: string) => { backing.delete(key) }),
      getAlarm: vi.fn(async () => alarmAt),
      setAlarm: vi.fn(async (ms: number) => { alarmAt = ms }),
      deleteAlarm: vi.fn(async () => { alarmAt = null }),
    }
    const { ctx } = createMockCtx()
    const room = new WebSocketDurableObject({ ...ctx, storage } as unknown as DurableObjectState, {} as Env)

    const concurrentFocus = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        room.fetch(new Request("http://internal/room/focus", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: `user-${i}`, active: true, markOnline: true }),
        })),
      ),
    )
    expect(concurrentFocus.every((r) => r.status === 200)).toBe(true)
    expect(Object.keys((backing.get("scope-room:active-viewers") as Record<string, number>) ?? {})).toHaveLength(20)
    expect(Object.keys((backing.get("scope-room:online-users") as Record<string, number>) ?? {})).toHaveLength(20)
    expect(putCalls).toBeLessThanOrEqual(6)

    const delivered = new Set<string>()
    const subrequestsByCaller = new Map<string, number>()
    const relayInstances = new Map<string, InstanceType<typeof WebSocketDurableObject>>()
    const makeEnv = (callerId: string): Env => ({
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((targetId: string) => ({
          fetch: vi.fn(async (req: Request) => {
            subrequestsByCaller.set(callerId, (subrequestsByCaller.get(callerId) ?? 0) + 1)
            if (targetId.startsWith("room:")) {
              let relay = relayInstances.get(targetId)
              if (!relay) {
                const { ctx: rCtx } = createMockCtx()
                relay = new WebSocketDurableObject(rCtx, makeEnv(targetId))
                relayInstances.set(targetId, relay)
              }
              return relay.fetch(req)
            }
            delivered.add(targetId)
            return Response.json({ sent: 1 })
          }),
        })),
      },
    } as unknown as Env)

    const { ctx: bigCtx } = createMockCtx()
    const bigBacking = new Map<string, unknown>()
    const seedViewers: Record<string, number> = {}
    const now = Date.now()
    for (let i = 1; i <= 1200; i += 1) seedViewers[`user-${i}`] = now
    bigBacking.set("scope-room:active-viewers", seedViewers)
    const bigStorage = {
      get: vi.fn(async (key: string) => bigBacking.get(key)),
      put: vi.fn(async (key: string, val: unknown) => { bigBacking.set(key, val) }),
      delete: vi.fn(async (key: string) => { bigBacking.delete(key) }),
    }
    const bigRoom = new WebSocketDurableObject(
      { ...bigCtx, storage: bigStorage } as unknown as DurableObjectState,
      makeEnv("room:channel:big"),
    )
    const res = await bigRoom.fetch(new Request("http://internal/room/typing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        senderUserId: "user-0",
        event: { type: WS_EVENTS.TYPING_START, channelId: "big", userId: "user-0" },
      }),
    }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, notified: 1200 })
    expect(delivered.size).toBe(1200)
    for (const count of subrequestsByCaller.values()) {
      expect(count).toBeLessThanOrEqual(400)
    }
  })

  it("maintains exact UTF-8 byte cap parity for split UTF-16 surrogates, duplicate tool callIds, and oversize tool_upsert", async () => {
    const { applyWorkStreamBlocksWithinCap } = await import("./work-stream-cap")
    const { applyWorkStreamPatch, utf8ByteLength } = await import("@alook/shared")

    // (a) Split UTF-16 emoji surrogate across text_delta and reasoning_delta appends cleanly with exact byte accounting
    const surrogateSnap = {
      channelId: "ch-surrogate",
      turnId: "t-surrogate",
      streamSeq: 0,
      status: "streaming" as const,
      blocks: [] as Array<Record<string, unknown>>,
    }
    const surrogatePatches = [
      { op: "text_delta" as const, blockIndex: 0, text: "Hello world \ud83d" },
      { op: "text_delta" as const, blockIndex: 0, text: "\ude80 after rocket" },
      { op: "text_delta" as const, blockIndex: 0, text: " more text" },
      { op: "reasoning_delta" as const, blockIndex: 1, text: "think \ud83d" },
      { op: "reasoning_delta" as const, blockIndex: 1, text: "\ude80 done" },
    ]
    let expectedBlocks: unknown[] = []
    for (const p of surrogatePatches) {
      applyWorkStreamBlocksWithinCap(surrogateSnap as never, p)
      expectedBlocks = applyWorkStreamPatch(expectedBlocks as never, p)
    }
    expect(surrogateSnap.blocks).toEqual(expectedBlocks)
    expect(surrogateSnap.blocks).toEqual([
      { kind: "text", text: "Hello world 🚀 after rocket more text" },
      { kind: "reasoning", text: "think 🚀 done" },
    ])

    // Fill right up to the exact 64 KiB boundary after the split surrogate merge to prove byte accounting is exact
    const currentBytes = utf8ByteLength(JSON.stringify(surrogateSnap.blocks))
    const exactFill = 65_536 - currentBytes
    applyWorkStreamBlocksWithinCap(surrogateSnap as never, { op: "text_delta", blockIndex: 0, text: "a".repeat(exactFill) })
    expect(utf8ByteLength(JSON.stringify(surrogateSnap.blocks))).toBe(65_536)
    const atCap = surrogateSnap.blocks.slice()
    applyWorkStreamBlocksWithinCap(surrogateSnap as never, { op: "text_delta", blockIndex: 0, text: "b" })
    expect(surrogateSnap.blocks).toEqual(atCap)

    // (b) Duplicate tool callId replacement matches applyWorkStreamPatch 100%
    const dupInitial = [
      { kind: "tool_call" as const, callId: "dup", name: "a", status: "running" as const },
      { kind: "tool_call" as const, callId: "dup", name: "b", status: "running" as const },
    ]
    const dupSnap = {
      channelId: "ch-dup",
      turnId: "t-dup",
      streamSeq: 0,
      status: "streaming" as const,
      blocks: structuredClone(dupInitial),
    }
    let dupExpected = structuredClone(dupInitial) as unknown[]
    const dupPatches = [
      { op: "text_delta" as const, blockIndex: 0, text: "replaced" },
      { op: "tool_upsert" as const, blockIndex: 5, block: { kind: "tool_call" as const, callId: "dup", name: "c", status: "done" as const } },
    ]
    for (const p of dupPatches) {
      applyWorkStreamBlocksWithinCap(dupSnap as never, p)
      dupExpected = applyWorkStreamPatch(dupExpected as never, p)
    }
    expect(dupSnap.blocks).toEqual(dupExpected)
    expect(dupSnap.blocks).toHaveLength(2)

    // (c) Incremental tool_upsert + oversize tool_upsert > 64 KiB rejected without mutating blocks
    const capSnap = {
      channelId: "ch-cap",
      turnId: "t-cap",
      streamSeq: 0,
      status: "streaming" as const,
      blocks: [] as Array<Record<string, unknown>>,
    }
    applyWorkStreamBlocksWithinCap(capSnap as never, { op: "reasoning_delta", blockIndex: 0, text: "thinking caf\u00e9 🚀" })
    applyWorkStreamBlocksWithinCap(capSnap as never, { op: "text_delta", blockIndex: 1, text: "hello" })
    applyWorkStreamBlocksWithinCap(capSnap as never, {
      op: "tool_upsert",
      blockIndex: 2,
      block: { kind: "tool_call", callId: "c1", name: "read", status: "running", inputPreview: "a.ts" },
    })
    applyWorkStreamBlocksWithinCap(capSnap as never, {
      op: "tool_upsert",
      blockIndex: 2,
      block: { kind: "tool_call", callId: "c1", name: "read", status: "done", inputPreview: "a.ts", outputPreview: "ok" },
    })
    expect(capSnap.blocks).toHaveLength(3)
    expect(utf8ByteLength(JSON.stringify(capSnap.blocks))).toBeLessThanOrEqual(65_536)

    applyWorkStreamBlocksWithinCap(capSnap as never, { op: "text_delta", blockIndex: 1, text: "x".repeat(65_000) })
    const beforeOversize = capSnap.blocks.slice()
    applyWorkStreamBlocksWithinCap(capSnap as never, {
      op: "tool_upsert",
      blockIndex: 3,
      block: { kind: "tool_call", callId: "c2", name: "bash", status: "running", inputPreview: "y".repeat(2000) },
    })
    expect(capSnap.blocks).toEqual(beforeOversize)
  })

  it("bounds group-commit latency per caller without starving earlier requests behind continuous writes", async () => {
    const backing = new Map<string, unknown>()
    const putGates: Array<() => void> = []
    const storage = {
      get: vi.fn(async (key: string) => backing.get(key)),
      put: vi.fn((key: string, val: unknown) => new Promise<void>((resolve) => {
        putGates.push(() => {
          backing.set(key, val)
          resolve()
        })
      })),
      delete: vi.fn(async (key: string) => { backing.delete(key) }),
      getAlarm: vi.fn(async () => null),
      setAlarm: vi.fn(async () => undefined),
      deleteAlarm: vi.fn(async () => undefined),
    }
    const { ctx } = createMockCtx()
    const room = new WebSocketDurableObject({ ...ctx, storage } as unknown as DurableObjectState, {} as Env)

    const focus = (userId: string) =>
      room.fetch(new Request("http://internal/room/focus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, active: true, markOnline: false }),
      }))

    let req1Done = false
    const p1 = focus("user-1").then((r) => { req1Done = true; return r })
    await vi.waitFor(() => expect(putGates.length).toBe(1))

    // Requests 2..4 arrive while flush #1 is still in flight
    let wave2Done = 0
    const p2 = focus("user-2").then((r) => { wave2Done += 1; return r })
    const p3 = focus("user-3").then((r) => { wave2Done += 1; return r })
    const p4 = focus("user-4").then((r) => { wave2Done += 1; return r })
    await new Promise((r) => setTimeout(r, 10))

    // Complete flush #1 -> flush #2 starts and blocks on putGates[1], but req #1 must finish immediately
    putGates[0]!()
    await vi.waitFor(() => expect(putGates.length).toBe(2))
    await vi.waitFor(() => expect(req1Done).toBe(true))
    expect(wave2Done).toBe(0)

    // Request 5 arrives while flush #2 is blocked; releasing flush #2 must finish wave 2 without waiting for flush #3
    let req5Done = false
    const p5 = focus("user-5").then((r) => { req5Done = true; return r })
    await new Promise((r) => setTimeout(r, 10))

    putGates[1]!()
    await vi.waitFor(() => expect(putGates.length).toBe(3))
    await vi.waitFor(() => expect(wave2Done).toBe(3))
    expect(req5Done).toBe(false)

    putGates[2]!()
    const responses = await Promise.all([p1, p2, p3, p4, p5])
    expect(responses.every((r) => r.status === 200)).toBe(true)
    expect(Object.keys((backing.get("scope-room:active-viewers") as Record<string, number>) ?? {}).sort()).toEqual([
      "user-1", "user-2", "user-3", "user-4", "user-5",
    ])
  })

  it("drains in-flight flushes before clearing alarm cache so a stale getAlarm cannot drop alarm re-arm", async () => {
    const backing = new Map<string, unknown>()
    let alarmAt: number | null = null
    let setAlarmCalls = 0
    let getAlarmCalls = 0
    let releaseStaleGetAlarm: (() => void) | null = null
    let holdNextGetAlarm = false
    let capturedStaleAlarm: number | null = null
    const storage = {
      get: vi.fn(async (key: string) => backing.get(key)),
      put: vi.fn(async (key: string, val: unknown) => { backing.set(key, val) }),
      delete: vi.fn(async (key: string) => { backing.delete(key) }),
      getAlarm: vi.fn(() => {
        getAlarmCalls += 1
        if (holdNextGetAlarm) {
          holdNextGetAlarm = false
          const snapshot = capturedStaleAlarm
          return new Promise<number | null>((resolve) => {
            releaseStaleGetAlarm = () => resolve(snapshot)
          })
        }
        return Promise.resolve(alarmAt)
      }),
      setAlarm: vi.fn(async (ms: number) => {
        setAlarmCalls += 1
        alarmAt = ms
      }),
      deleteAlarm: vi.fn(async () => { alarmAt = null }),
    }
    const { ctx } = createMockCtx()
    const room = new WebSocketDurableObject({ ...ctx, storage } as unknown as DurableObjectState, {} as Env)

    // Seed initial viewer and arm alarm at T
    const r1 = await room.fetch(new Request("http://internal/room/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-1", active: true, markOnline: false }),
    }))
    expect(r1.status).toBe(200)
    expect(alarmAt).not.toBeNull()
    const initialAlarm = alarmAt!
    expect(setAlarmCalls).toBe(1)

    // Simulate a room whose alarmKnown is reset (e.g. cold hydration where getAlarm failed transiently)
    // and an in-flight flush whose getAlarm() captured the pre-fire alarm timestamp right before alarm() fired.
    const backing2 = new Map<string, unknown>([
      ["scope-room:active-viewers", { "user-1": initialAlarm - 30 * 60 * 1000 }],
    ])
    alarmAt = initialAlarm
    setAlarmCalls = 0
    getAlarmCalls = 0
    let failFirstGetAlarm = true
    const storage2 = {
      get: vi.fn(async (key: string) => backing2.get(key)),
      put: vi.fn(async (key: string, val: unknown) => { backing2.set(key, val) }),
      delete: vi.fn(async (key: string) => { backing2.delete(key) }),
      getAlarm: vi.fn(() => {
        getAlarmCalls += 1
        if (failFirstGetAlarm) {
          failFirstGetAlarm = false
          return Promise.reject(new Error("transient getAlarm error during hydration"))
        }
        if (holdNextGetAlarm) {
          holdNextGetAlarm = false
          const snapshot = capturedStaleAlarm
          return new Promise<number | null>((resolve) => {
            releaseStaleGetAlarm = () => resolve(snapshot)
          })
        }
        return Promise.resolve(alarmAt)
      }),
      setAlarm: vi.fn(async (ms: number) => {
        setAlarmCalls += 1
        alarmAt = ms
      }),
      deleteAlarm: vi.fn(async () => { alarmAt = null }),
    }
    const { ctx: ctx2 } = createMockCtx()
    const room2 = new WebSocketDurableObject({ ...ctx2, storage: storage2 } as unknown as DurableObjectState, {} as Env)

    capturedStaleAlarm = initialAlarm
    holdNextGetAlarm = true
    const inFlightFocus = room2.fetch(new Request("http://internal/room/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-2", active: true, markOnline: false }),
    }))
    await vi.waitFor(() => expect(releaseStaleGetAlarm).not.toBeNull())

    // Cloudflare fires the alarm and clears storage alarmAt = null while focus's getAlarm() is still in flight
    alarmAt = null
    const alarmPromise = room2.alarm()
    await Promise.resolve()
    await Promise.resolve()

    // In-flight getAlarm() resolves with the stale pre-fire timestamp
    releaseStaleGetAlarm!()
    const [focusRes] = await Promise.all([inFlightFocus, alarmPromise])
    expect(focusRes.status).toBe(200)
    expect(getAlarmCalls).toBeGreaterThanOrEqual(3)
    expect(setAlarmCalls).toBeGreaterThanOrEqual(1)
    expect(alarmAt).not.toBeNull()
  })
})
