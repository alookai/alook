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

type WsDoInstance = InstanceType<typeof WebSocketDurableObject>

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

function postRoom(roomDo: WsDoInstance, path: string, body?: Record<string, unknown>) {
  return roomDo.fetch(
    new Request(`http://internal${path}`, {
      method: "POST",
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    }),
  )
}

async function readRoomOnline(roomDo: WsDoInstance): Promise<string[]> {
  const res = await postRoom(roomDo, "/room/online-users")
  expect(res.ok).toBe(true)
  const body = (await res.json()) as { ok: boolean; onlineUserIds: string[] }
  expect(body.ok).toBe(true)
  return body.onlineUserIds
}

function sendUserFrame(doInst: WsDoInstance, ws: unknown, frame: Record<string, unknown>) {
  return doInst.webSocketMessage(ws as WebSocket, JSON.stringify(frame))
}

function sendFocus(doInst: WsDoInstance, ws: unknown, serverId: string | null, channelIds: string[]) {
  return sendUserFrame(doInst, ws, {
    type: COMMUNITY_FOCUS_SET_EVENT,
    serverId,
    channelIds,
    schemaVersion: BUSINESS_SCHEMA_VERSION,
  })
}

function sendAuth(doInst: WsDoInstance, ws: unknown, token = "token-0") {
  return sendUserFrame(doInst, ws, { type: "auth", token, communityContract: BUSINESS_SCHEMA_VERSION })
}

function sendPing(doInst: WsDoInstance, ws: unknown, nonce: string) {
  return sendUserFrame(doInst, ws, { type: "connection.ping", nonce })
}

function createMockStorage(opts: {
  backing?: Map<string, unknown>
  initialAlarm?: number | null
  onGet?: (key: string, backing: Map<string, unknown>) => unknown | Promise<unknown>
  onPut?: (key: string, val: unknown, backing: Map<string, unknown>) => void | Promise<void>
  onGetAlarm?: (current: () => number | null) => number | null | Promise<number | null>
  onSetAlarm?: (ms: number) => void
} = {}) {
  const backing = opts.backing ?? new Map<string, unknown>()
  let alarmAt: number | null = opts.initialAlarm ?? null
  const storage = {
    get: vi.fn(async (key: string) => (opts.onGet ? opts.onGet(key, backing) : backing.get(key))),
    put: vi.fn(async (key: string, val: unknown) => {
      if (opts.onPut) await opts.onPut(key, val, backing)
      else backing.set(key, val)
    }),
    delete: vi.fn(async (key: string) => { backing.delete(key) }),
    getAlarm: vi.fn(() => {
      try {
        return Promise.resolve(opts.onGetAlarm ? opts.onGetAlarm(() => alarmAt) : alarmAt)
      } catch (err) {
        return Promise.reject(err)
      }
    }),
    setAlarm: vi.fn(async (ms: number) => {
      opts.onSetAlarm?.(ms)
      alarmAt = ms
    }),
    deleteAlarm: vi.fn(async () => { alarmAt = null }),
  }
  return {
    backing,
    storage,
    get alarmAt() { return alarmAt },
    set alarmAt(v: number | null) { alarmAt = v },
  }
}

function createRoomWithStorage(storage: Record<string, unknown>, env: Env = {} as Env) {
  const { ctx } = createMockCtx()
  return new WebSocketDurableObject({ ...ctx, storage } as unknown as DurableObjectState, env)
}

function createScopeRoomHarness(
  db?: { d1: D1Database },
  opts: {
    onlineUserIds?: Set<string>
    stubRooms?: boolean
    onFetch?: (id: string, request: Request, url: URL) => Promise<Response | undefined> | Response | undefined
  } = {},
) {
  const roomInstances = new Map<string, WsDoInstance>()
  const userInstances = new Map<string, WsDoInstance>()
  const fetchedTargets: Array<{ id: string; path: string }> = []
  const userDeliveries: Array<{ target: string; body: Record<string, unknown> }> = []
  const env = {
    ...(db ? { DB: db.d1 } : {}),
    WS_DO: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn((id: string) => ({
        fetch: vi.fn(async (request: Request) => {
          const url = new URL(request.url)
          fetchedTargets.push({ id, path: url.pathname })
          if (opts.onFetch) {
            const custom = await opts.onFetch(id, request, url)
            if (custom) return custom
          }
          if (id.startsWith("room:")) {
            if (opts.stubRooms) return Response.json({ ok: true, notified: 0 })
            return getRoom(id).fetch(request)
          }
          if (url.pathname === "/check-user-online") {
            return Response.json({ online: opts.onlineUserIds?.has(id) ?? false })
          }
          const targetDo = userInstances.get(id)
          if (targetDo) return targetDo.fetch(request)
          if (url.pathname === "/community-broadcast-batch" && request.method === "POST") {
            const parsed = await request.clone().json() as { events?: Record<string, unknown>[] }
            for (const ev of parsed.events ?? []) userDeliveries.push({ target: id, body: ev })
            return Response.json({ sent: parsed.events?.length ?? 0 })
          }
          if (url.pathname === "/community-broadcast" || request.method === "POST") {
            userDeliveries.push({ target: id, body: await request.clone().json() as Record<string, unknown> })
            return Response.json({ sent: 1 })
          }
          return Response.json({ ok: true })
        }),
      })),
    },
  } as unknown as Env

  function getRoom(id: string): WsDoInstance {
    let inst = roomInstances.get(id)
    if (!inst) {
      const { ctx } = createMockCtx()
      inst = new WebSocketDurableObject(ctx, env)
      roomInstances.set(id, inst)
    }
    return inst
  }

  const createUserDo = (userId?: string) => {
    const mock = createMockCtx()
    const doInst = new WebSocketDurableObject(mock.ctx, env)
    if (userId) userInstances.set(`user:${userId}`, doInst)
    return { doInst, ...mock }
  }

  return { env, roomInstances, userInstances, fetchedTargets, userDeliveries, getRoom, createUserDo }
}

function createRelayRoomEnv(
  subrequestsByCaller: Map<string, number>,
  onUserEvent: (targetId: string, userId: string) => void,
  selfFetches?: string[],
) {
  const relayRooms = new Map<string, WsDoInstance>()
  const makeEnv = (callerId: string): Env => ({
    WS_DO: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn((targetId: string) => ({
        fetch: vi.fn(async (req: Request) => {
          subrequestsByCaller.set(callerId, (subrequestsByCaller.get(callerId) ?? 0) + 1)
          if (selfFetches && callerId === targetId) {
            selfFetches.push(callerId)
            return Response.json({ ok: false, error: "self-fetch" }, { status: 500 })
          }
          if (targetId.startsWith("room:")) {
            let relay = relayRooms.get(targetId)
            if (!relay) {
              const { ctx: rCtx } = createMockCtx()
              relay = new WebSocketDurableObject(rCtx, makeEnv(targetId))
              relayRooms.set(targetId, relay)
            }
            return relay.fetch(req)
          }
          const body = await req.clone().json() as { events?: Array<{ userId: string }>; userId?: string }
          const events = body.events ?? (body.userId ? [{ userId: body.userId }] : [])
          for (const ev of events) onUserEvent(targetId, ev.userId)
          return Response.json({ sent: events.length })
        }),
      })),
    },
  } as unknown as Env)
  return makeEnv
}

function createGatedParallelD1(baseD1: D1Database) {
  let memberStarted = false
  let channelsStartedWhileMemberPending = false
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const d1 = {
    ...baseD1,
    withSession() { return d1 },
    prepare(sql: string) {
      const inner = baseD1.prepare(sql)
      return {
        ...inner,
        bind(...args: unknown[]) {
          const bound = inner.bind(...args)
          if (sql.includes("community_server_member") && !sql.includes("community_channel")) {
            return {
              ...bound,
              all: async () => { memberStarted = true; await gate; return bound.all() },
              raw: async () => { memberStarted = true; await gate; return bound.raw() },
            }
          }
          if (sql.includes("community_channel")) {
            return {
              ...bound,
              all: async () => { if (memberStarted) channelsStartedWhileMemberPending = true; return bound.all() },
              raw: async () => { if (memberStarted) channelsStartedWhileMemberPending = true; return bound.raw() },
            }
          }
          return bound
        },
      }
    },
  } as unknown as D1Database
  return { d1, release, hasChannelsStarted: () => channelsStartedWhileMemberPending }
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

    const { fetchedTargets, userDeliveries, createUserDo } = createScopeRoomHarness(db, {
      onlineUserIds: new Set(["user:user-1", "user:user-2", "user:user-3"]),
    })

    const { doInst: durable } = createUserDo()
    const ws = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })

    await sendAuth(durable, ws)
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
    await sendFocus(durable, viewerWs, "srv-1", ["ch-1"])
    await flush()

    fetchedTargets.length = 0
    userDeliveries.length = 0
    await sendUserFrame(durable, ws, { type: WS_EVENTS.TYPING_START, channelId: "ch-1", schemaVersion: BUSINESS_SCHEMA_VERSION })
    await flush()

    const channelRoomFetches = fetchedTargets.filter((t) => t.id === "room:channel:ch-1" && t.path === "/room/typing")
    expect(channelRoomFetches).toHaveLength(1)
    expect(userDeliveries.map((d) => d.target)).toEqual(["user:user-9"])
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
      const envRef: { current?: Env } = {}
      const makePersistedRoomDo = (roomId: string): WsDoInstance => {
        let backing = roomStores.get(roomId)
        if (!backing) {
          backing = new Map<string, unknown>()
          roomStores.set(roomId, backing)
        }
        return createRoomWithStorage(createMockStorage({ backing }).storage, envRef.current!)
      }

      const { env, userDeliveries, createUserDo } = createScopeRoomHarness(db, {
        onFetch: (id, request) => (id.startsWith("room:") ? makePersistedRoomDo(id).fetch(request) : undefined),
      })
      envRef.current = env

      const { doInst: userDo } = createUserDo()
      const viewerWs = createUserSocket({ userId: "user-1", targetUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION, sessionId: "sess-1", sessionValidUntil: nowMs + 60 * 60_000, focusRenewedAt: nowMs })

      await sendFocus(userDo, viewerWs, "srv-1", ["ch-1"])
      await postRoom(makePersistedRoomDo("room:server:srv-1"), "/room/presence-change", { userId: "user-1", online: true })

      userDeliveries.length = 0
      await postRoom(makePersistedRoomDo("room:channel:ch-1"), "/room/typing", {
        senderUserId: "user-0",
        event: { type: WS_EVENTS.TYPING_START, channelId: "ch-1", userId: "user-0" },
      })
      expect(userDeliveries.map((d) => d.target)).toEqual(["user:user-1"])

      nowMs += 12 * 60_000
      await sendPing(userDo, viewerWs, "n-1")
      await flush()

      nowMs += 23 * 60_000
      userDeliveries.length = 0
      await postRoom(makePersistedRoomDo("room:channel:ch-1"), "/room/typing", {
        senderUserId: "user-0",
        event: { type: WS_EVENTS.TYPING_START, channelId: "ch-1", userId: "user-0" },
      })
      expect(userDeliveries.map((d) => d.target)).toEqual(["user:user-1"])

      const snapshotResp = await postRoom(makePersistedRoomDo("room:server:srv-1"), "/room/focus", {
        userId: "user-2",
        active: true,
        includeSnapshot: true,
      })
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
    const roomInstances = new Map<string, WsDoInstance>()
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
      await postRoom(channelRoom, "/room/focus", { userId: `user-${i}`, active: true })
    }
    const typingRes = await postRoom(channelRoom, "/room/typing", {
      senderUserId: "user-0",
      event: { type: WS_EVENTS.TYPING_START, channelId: "ch-500", userId: "user-0" },
    })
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
    await sendAuth(userDo, ws)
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
      "INSERT INTO community_channel (id, server_id, name, type, topic, position, archived, message_count, created_at, creator_id) VALUES ('dm-1', NULL, 'dm-1', 'dm', '', 0, 0, 0, ?, 'user-0'), ('dm-blocked', NULL, 'dm-blocked', 'dm', '', 0, 0, 0, ?, 'user-0')",
    ).run(now, now)
    db.sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('cm-0', 'dm-1', 'user-0', 'access', 'dm', ?), ('cm-1', 'dm-1', 'user-1', 'access', 'dm', ?), ('cm-b0', 'dm-blocked', 'user-0', 'access', 'dm', ?), ('cm-b2', 'dm-blocked', 'user-2', 'access', 'dm', ?)",
    ).run(now, now, now, now)
    db.sqlite.prepare(
      "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES ('fr-block', 'user-0', 'user-2', 'blocked', ?, ?)",
    ).run(now, now)
    db.sqlite.exec("COMMIT")

    const { userDeliveries, createUserDo } = createScopeRoomHarness(db, {
      stubRooms: true,
      onlineUserIds: new Set(["user:user-1", "user:user-2"]),
    })
    const { doInst: userDo } = createUserDo()
    const ws = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })

    await sendAuth(userDo, ws)
    await flush()

    const snapshotFrame = ws.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as { type: string; onlineUserIds?: string[] })
      .find((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(snapshotFrame?.onlineUserIds).toEqual(["user-1"])
    expect(userDeliveries.map((d) => d.target)).toEqual(["user:user-1"])
    expect(userDeliveries[0]!.body).toMatchObject({
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId: "user-0",
      online: true,
    })
  })

  it("refuses to overwrite persisted room maps when hydration fails and recovers once storage is healthy", async () => {
    const nowMs = Date.now()
    let failGet = true
    const { backing, storage } = createMockStorage({
      backing: new Map<string, unknown>([
        ["scope-room:active-viewers", { "user-1": nowMs }],
        ["scope-room:online-users", { "user-1": nowMs, "user-2": nowMs }],
      ]),
      onGet: (key, map) => {
        if (failGet) throw new Error("transient storage failure")
        return map.get(key)
      },
    })
    const { env } = createScopeRoomHarness()
    const roomDo = createRoomWithStorage(storage, env)

    const failedFocus = await postRoom(roomDo, "/room/focus", { userId: "user-3", active: true, includeSnapshot: true })
    expect(failedFocus.status).toBe(503)
    expect(storage.put).not.toHaveBeenCalled()
    expect(backing.get("scope-room:active-viewers")).toEqual({ "user-1": nowMs })
    expect(backing.get("scope-room:online-users")).toEqual({ "user-1": nowMs, "user-2": nowMs })

    failGet = false
    const recoveredFocus = await postRoom(roomDo, "/room/focus", { userId: "user-3", active: true, includeSnapshot: true })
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

      const { roomInstances, createUserDo } = createScopeRoomHarness(db)
      const { doInst: viewerDo, getWebSockets: viewerSockets } = createUserDo("user-0")
      const viewerWs = createUserSocket({ userId: "user-0", targetUserId: "user-0", sessionId: "sess-0", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 0", discriminator: "0000", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
      viewerSockets.mockReturnValue([viewerWs])

      // Viewer focuses srv-1 + ch-1 at t = 0.
      await sendFocus(viewerDo, viewerWs, "srv-1", ["ch-1"])

      // Advance 35 minutes (> 30m ROOM_ENTRY_TTL_MS), sending connection.ping every 10 minutes.
      for (const minute of [10, 20, 30, 35]) {
        vi.setSystemTime(startMs + minute * 60_000)
        if (minute <= 30) {
          await sendPing(viewerDo, viewerWs, `ping-${minute}`)
          await vi.advanceTimersByTimeAsync(10)
        }
      }

      viewerWs.send.mockClear()

      // Past 30m (at t = 35m), typing in room:channel:ch-1 and status broadcast in room:server:srv-1 still reach user-0!
      const typingRes = await postRoom(roomInstances.get("room:channel:ch-1")!, "/room/typing", {
        senderUserId: "user-1",
        event: { type: WS_EVENTS.TYPING_START, channelId: "ch-1", userId: "user-1" },
      })
      expect(typingRes.status).toBe(200)
      expect(await typingRes.json()).toEqual({ ok: true, notified: 1 })

      const broadcastRes = await postRoom(roomInstances.get("room:server:srv-1")!, "/room/server-broadcast", {
        userId: "user-1",
        event: { type: WS_EVENTS.STATUS_UPDATE, userId: "user-1", statusEmoji: "⚡", statusText: "Working" },
      })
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

      const { roomInstances, createUserDo } = createScopeRoomHarness(db)
      const { doInst: viewerDo, getWebSockets: viewerSockets } = createUserDo("user-0")
      const viewerWs = createUserSocket({ userId: "user-0", targetUserId: "user-0", sessionId: "sess-0", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 0", discriminator: "0000", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
      viewerSockets.mockReturnValue([viewerWs])

      // Register online presence in room:server:srv-1 at t = 0 and focus split-view [ch-1, ch-2] at t = 20s (startup offset).
      vi.setSystemTime(startMs + 20_000)
      await sendFocus(viewerDo, viewerWs, "srv-1", ["ch-1", "ch-2"])
      await postRoom(roomInstances.get("room:server:srv-1")!, "/room/presence-change", { userId: "user-0", online: true })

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
          await sendFocus(viewerDo, viewerWs, "srv-1", ["ch-1", step.channel!])
        } else {
          await sendPing(viewerDo, viewerWs, `jitter-${step.ms}`)
          await vi.advanceTimersByTimeAsync(10)
          const attachment = viewerWs.deserializeAttachment() as { focusRenewedAt?: number }
          expect(attachment.focusRenewedAt).toBe(startMs + step.ms)
        }
      }

      // Advance to t = 50m (> 30m since 19m ping, < 30m since 28.5m ping) so skipping the 28.5m sub-10m jitter ping would expire rooms.
      vi.setSystemTime(startMs + 50 * 60_000)
      viewerWs.send.mockClear()

      // Unchanged split-view channel ch-1 still delivers typing past 30m.
      const ch1TypingRes = await postRoom(roomInstances.get("room:channel:ch-1")!, "/room/typing", {
        senderUserId: "user-1",
        event: { type: WS_EVENTS.TYPING_START, channelId: "ch-1", userId: "user-1" },
      })
      expect(await ch1TypingRes.json()).toEqual({ ok: true, notified: 1 })

      // Unchanged server room srv-1 still delivers broadcasts AND preserves online presence past 30m.
      const serverRoom = roomInstances.get("room:server:srv-1")!
      const broadcastRes = await postRoom(serverRoom, "/room/server-broadcast", {
        userId: "user-1",
        event: { type: WS_EVENTS.STATUS_UPDATE, userId: "user-1", statusEmoji: "⚡", statusText: "Active" },
      })
      expect(await broadcastRes.json()).toEqual({ ok: true, notified: 1 })

      const presenceSnapRes = await postRoom(serverRoom, "/room/focus", {
        userId: "user-2",
        active: true,
        includeSnapshot: true,
      })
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

    const { createUserDo } = createScopeRoomHarness(db)
    const { doInst: viewerDo, getWebSockets: viewerSockets } = createUserDo("user-0")
    const viewerWs = createUserSocket({ userId: "user-0", targetUserId: "user-0", sessionId: "sess-0", sessionValidUntil: Date.now() + 60 * 60_000, name: "User 0", discriminator: "0000", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: Date.now() })
    viewerSockets.mockReturnValue([viewerWs])

    // Focus the open DM while unblocked -> allowed.
    await sendFocus(viewerDo, viewerWs, null, ["dm-0-1"])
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
    await sendFocus(viewerDo, viewerWs, null, ["dm-0-1"])
    expect((viewerWs._attachment as { focusedChannelIds?: string[] }).focusedChannelIds).toEqual([])
  })

  it("evicts revoked focus on kick/channel removal and re-authorizes on 10m renewal so zero control events leak", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 7, 13, 0, 0)
      vi.setSystemTime(startMs)

      const db = createCountingSqliteD1(openDbs as never)
      seedServerWithMembers(db.sqlite, 3)

      const { roomInstances, createUserDo } = createScopeRoomHarness(db)
      const { doInst: kickedDo, getWebSockets: kickedSockets } = createUserDo("user-1")
      const kickedWs = createUserSocket({ userId: "user-1", targetUserId: "user-1", sessionId: "sess-1", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 1", discriminator: "0001", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
      kickedSockets.mockReturnValue([kickedWs])

      // Focus srv-1 + ch-1.
      await sendFocus(kickedDo, kickedWs, "srv-1", ["ch-1"])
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
      await postRoom(serverRoom, "/room/presence-change", { userId: "user-0", online: true })
      for (const event of controlEvents) {
        await postRoom(serverRoom, "/room/server-broadcast", { userId: "user-0", event })
      }
      expect(kickedWs.send).not.toHaveBeenCalled()

      // Now test direct renewal re-authorization: simulate a stale socket attachment that missed the leave event.
      const { doInst: staleDo, getWebSockets: staleSockets } = createUserDo("user-2")
      const staleWs = createUserSocket({ userId: "user-2", targetUserId: "user-2", sessionId: "sess-2", sessionValidUntil: startMs + 2 * 60 * 60_000, name: "User 2", discriminator: "0002", communityContract: BUSINESS_SCHEMA_VERSION, focusRenewedAt: startMs })
      staleSockets.mockReturnValue([staleWs])

      await sendFocus(staleDo, staleWs, "srv-1", ["ch-1"])

      // Remove user-2 in D1 WITHOUT delivering member.leave, then trigger 10m renewal via connection.ping.
      db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-2'").run()
      vi.setSystemTime(startMs + 10 * 60_000)
      await sendPing(staleDo, staleWs, "renew-reauth")
      await vi.advanceTimersByTimeAsync(10)

      expect((staleWs._attachment as { focusedServerId?: string | null; focusedChannelIds?: string[] })).toMatchObject({
        focusedServerId: null,
        focusedChannelIds: [],
      })

      staleWs.send.mockClear()
      await postRoom(serverRoom, "/room/presence-change", { userId: "user-0", online: false })
      for (const event of controlEvents) {
        await postRoom(serverRoom, "/room/server-broadcast", { userId: "user-0", event })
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

      let failGet = false
      const store = createMockStorage({
        onGet: (key, map) => {
          if (failGet) throw new Error("storage offline")
          return map.get(key)
        },
      })
      const { env, userDeliveries: deliveredToViewers } = createScopeRoomHarness()
      const makeRoomDo = () => createRoomWithStorage(store.storage, env)

      // User-1 connects and user-2 focuses server room at t = 0.
      await postRoom(makeRoomDo(), "/room/presence-change", { userId: "user-1", online: true })
      await postRoom(makeRoomDo(), "/room/focus", { userId: "user-2", active: true, markOnline: true })
      expect(store.alarmAt).toBe(startMs + 30 * 60_000)

      // Cold-start instance recovers onlineUsers from ctx.storage via /room/online-users.
      const hydrated = await postRoom(makeRoomDo(), "/room/online-users")
      expect(hydrated.status).toBe(200)
      expect(await hydrated.json()).toEqual({ ok: true, onlineUserIds: ["user-1", "user-2"] })

      // Storage failure fails closed with 503 instead of returning empty (false-offline).
      failGet = true
      const failed = await postRoom(makeRoomDo(), "/room/online-users")
      expect(failed.status).toBe(503)
      failGet = false

      // Renew user-2 at t = 15m; user-1 crashes abnormally and never renews.
      vi.setSystemTime(startMs + 15 * 60_000)
      await postRoom(makeRoomDo(), "/room/focus", { userId: "user-2", active: true, markOnline: true })

      // Advance to user-1's exact 30m TTL boundary (t = 30m) and trigger DO alarm on a cold-started instance.
      // Verifies exact-boundary pruning (<= cutoff) with no spin loop: alarmAt must immediately advance to user-2's expiry.
      vi.setSystemTime(startMs + 30 * 60_000)
      deliveredToViewers.length = 0
      await makeRoomDo().alarm()

      // User-1 is pruned and active viewer user-2 receives PRESENCE_UPDATE(offline) for user-1.
      expect(await readRoomOnline(makeRoomDo())).toEqual(["user-2"])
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
      expect(store.alarmAt).toBe(startMs + 45 * 60_000)

      // Advance to user-2's exact TTL boundary -> alarm sweeps everything and deletes the alarm.
      vi.setSystemTime(startMs + 45 * 60_000)
      await makeRoomDo().alarm()
      expect(await readRoomOnline(makeRoomDo())).toEqual([])
      expect(store.alarmAt).toBeNull()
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
      const { storage: emptyStorage } = createMockStorage()
      const machineDo = createRoomWithStorage(emptyStorage)
      await machineDo.alarm()
      expect(emptyStorage.get).toHaveBeenCalledWith("scope-room:active-viewers")
      expect(emptyStorage.get).toHaveBeenCalledWith("scope-room:online-users")
      emptyStorage.get.mockClear()
      await machineDo.alarm()
      expect(emptyStorage.get).not.toHaveBeenCalledWith("scope-room:active-viewers")
      expect(emptyStorage.get).not.toHaveBeenCalledWith("scope-room:online-users")

      // Part B: Concurrent reconnect while alarm() flushes expired state before broadcasting.
      const delivered: Array<{ target: string; body: Record<string, unknown> }> = []
      let pauseAlarmPut = false
      let releaseAlarmPut!: () => void
      const alarmPutGate = new Promise<void>((resolve) => { releaseAlarmPut = resolve })
      let alarmPutStarted!: () => void
      const alarmPutStartedPromise = new Promise<void>((resolve) => { alarmPutStarted = resolve })

      const { storage } = createMockStorage({
        onPut: async (key, val, backing) => {
          backing.set(key, val)
          if (pauseAlarmPut && key === "scope-room:online-users") {
            pauseAlarmPut = false
            alarmPutStarted()
            await alarmPutGate
          }
        },
      })
      const { env } = createScopeRoomHarness(undefined, {
        onFetch: async (id, req) => {
          const body = await req.clone().json() as Record<string, unknown>
          delivered.push({ target: id, body })
          return Response.json({ sent: 1 })
        },
      })
      const roomDo = createRoomWithStorage(storage, env)

      // Seed expired user-1 and user-2, plus fresh active viewer user-3.
      await postRoom(roomDo, "/room/presence-change", { userId: "user-1", online: true })
      await postRoom(roomDo, "/room/presence-change", { userId: "user-2", online: true })
      vi.setSystemTime(startMs + 15 * 60_000)
      await postRoom(roomDo, "/room/focus", { userId: "user-3", active: true, markOnline: true })

      // Fire alarm at t = 30m: user-1 and user-2 expire; pause during alarm storage flush,
      // and reconnect user-2 before alarm reaches offline broadcast.
      vi.setSystemTime(startMs + 30 * 60_000)
      delivered.length = 0
      pauseAlarmPut = true
      const alarmPromise = roomDo.alarm()
      await alarmPutStartedPromise

      const reconnectPromise = postRoom(roomDo, "/room/presence-change", { userId: "user-2", online: true })
      releaseAlarmPut()
      await Promise.all([alarmPromise, reconnectPromise])

      // user-2 must NOT receive a stale offline broadcast after reconnecting, and must remain online!
      const allEvents = delivered.flatMap((d) =>
        Array.isArray(d.body.events) ? (d.body.events as Array<Record<string, unknown>>) : [d.body],
      )
      const offlineUsersBroadcast = allEvents
        .filter((ev) => ev.type === WS_EVENTS.PRESENCE_UPDATE && ev.online === false)
        .map((ev) => ev.userId)
      expect(offlineUsersBroadcast).toEqual(["user-1"])
      expect((await readRoomOnline(roomDo)).sort()).toEqual(["user-2", "user-3"])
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

      let deferFocusRpc = false
      let releaseFocusRpc!: () => void
      let focusRpcStarted!: () => void
      const focusRpcStartedPromise = new Promise<void>((resolve) => { focusRpcStarted = resolve })
      const focusRpcGate = new Promise<void>((resolve) => { releaseFocusRpc = resolve })

      const { env, getRoom, createUserDo } = createScopeRoomHarness(db, {
        onFetch: async (id, _request, url) => {
          if (deferFocusRpc && id === "room:server:srv-1" && url.pathname === "/room/focus") {
            deferFocusRpc = false
            focusRpcStarted()
            await focusRpcGate
          }
          return undefined
        },
      })
      const readServerOnline = (serverId: string) => readRoomOnline(getRoom(`room:server:${serverId}`))

      // 1. Offline / bot user with 0 open sockets is still removed from room:server on MEMBER_LEAVE and SERVER_DELETE.
      await postRoom(getRoom("room:server:srv-1"), "/room/presence-change", { userId: "user-1", online: true })
      await postRoom(getRoom("room:server:srv-1"), "/room/presence-change", { userId: "user-2", online: true })
      await createUserDo().doInst.fetch(createInternalBrowserBroadcastRequest("user-1", {
        type: WS_EVENTS.MEMBER_LEAVE,
        serverId: "srv-1",
        userId: "user-1",
      }))
      expect(await readServerOnline("srv-1")).toEqual(["user-2"])

      await createUserDo().doInst.fetch(createInternalBrowserBroadcastRequest("user-2", {
        type: WS_EVENTS.SERVER_DELETE,
        serverId: "srv-1",
      }))
      expect(await readServerOnline("srv-1")).toEqual([])

      // 2. In-flight handleClientFocusSet (markOnline: true) racing webSocketClose must finish offline.
      const { doInst: raceDo, webSockets } = createUserDo()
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
      const focusPromise = sendFocus(raceDo, ws, "srv-1", ["ch-1"])
      await focusRpcStartedPromise

      const closePromise = raceDo.webSocketClose(ws as unknown as WebSocket, 1000, "closed", true)
      releaseFocusRpc()
      await Promise.all([focusPromise, closePromise])
      expect(await readServerOnline("srv-1")).toEqual([])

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
      const pingPromise = sendPing(renewDo, renewWs, "race-renew")
      await serverListStartedPromise

      const renewClosePromise = renewDo.webSocketClose(renewWs as unknown as WebSocket, 1000, "closed", true)
      releaseServerList()
      await Promise.all([pingPromise, renewClosePromise])
      await vi.advanceTimersByTimeAsync(10)
      expect(await readServerOnline("srv-1")).toEqual([])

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

      await sendAuth(flakyDo, flakyWs)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await readServerOnline("srv-1")).toEqual(["user-0"])

      failFriendsQuery = false
      failServerListQuery = true
      vi.setSystemTime(startMs + 25 * 60_000)
      await sendPing(flakyDo, flakyWs, "flaky-renew")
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

    const { getRoom, createUserDo } = createScopeRoomHarness(db)
    const readServerOnline = (serverId: string) => readRoomOnline(getRoom(`room:server:${serverId}`))
    const { doInst: userDo, webSockets } = createUserDo()

    // Tab 1 authenticates -> user-0 is online in srv-1.
    const tab1 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
    webSockets.push(tab1)
    await sendAuth(userDo, tab1)
    await flush()
    expect(await readServerOnline("srv-1")).toEqual(["user-0"])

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
    expect(await readServerOnline("srv-2")).toEqual(["user-0"])

    // Cross-server: user-0 leaves srv-1 -> removed from srv-1, remains online in srv-2.
    db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-0'").run()
    await userDo.fetch(createInternalBrowserBroadcastRequest("user-0", {
      type: WS_EVENTS.MEMBER_LEAVE,
      serverId: "srv-1",
      userId: "user-0",
    }))
    expect(await readServerOnline("srv-1")).toEqual([])
    expect(await readServerOnline("srv-2")).toEqual(["user-0"])

    // Multi-tab: Tab 2 connects; closing Tab 1 keeps user-0 online in srv-2.
    const tab2 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
    webSockets.push(tab2)
    await sendAuth(userDo, tab2)
    await flush()
    await userDo.webSocketClose(tab1 as unknown as WebSocket, 1000, "closed", true)
    expect(await readServerOnline("srv-2")).toEqual(["user-0"])

    // Abnormal error on last socket (Tab 2) immediately marks user-0 offline without waiting for webSocketClose.
    await userDo.webSocketError(tab2 as unknown as WebSocket, new Error("network reset"))
    expect(await readServerOnline("srv-2")).toEqual([])

    // Reconnect Tab 3, then revoke session in D1 and expire sessionValidUntil -> refreshUserSession clears presence.
    const tab3 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
    webSockets.length = 0
    webSockets.push(tab3)
    await sendAuth(userDo, tab3)
    await flush()
    expect(await readServerOnline("srv-2")).toEqual(["user-0"])

    db.sqlite.prepare("DELETE FROM session WHERE userId = 'user-0'").run()
    const att = tab3.deserializeAttachment() as Record<string, unknown>
    tab3.serializeAttachment({ ...att, sessionValidUntil: 0 })
    await userDo.fetch(new Request("http://internal/check-user-online?userId=user-0"))
    expect(await readServerOnline("srv-2")).toEqual([])
  })

  it("broadcasts online:true when presence-renew or focus(markOnline) resurrects a user after 30m alarm eviction, and restores immediately when Tab 2 opens while Tab 1 was idle >30m", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 13, 14, 0, 0)
      vi.setSystemTime(startMs)

      const db = createCountingSqliteD1(openDbs as never)
      seedServerWithMembers(db.sqlite, 3)

      const { getRoom, userDeliveries: deliveredToViewers, createUserDo } = createScopeRoomHarness(db)
      const room = getRoom("room:server:srv-1")
      const readServerOnline = () => readRoomOnline(room)

      // Part 1: user-1 is evicted by 30m alarm while viewer user-2 stays fresh;
      // subsequent /room/presence-renew must restore user-1 AND broadcast online:true to user-2.
      await postRoom(room, "/room/presence-change", { userId: "user-1", online: true })
      vi.setSystemTime(startMs + 15 * 60_000)
      await postRoom(room, "/room/focus", { userId: "user-2", active: true, markOnline: true })

      // Alarm evicts user-1 at t = 30m -> user-2 receives online:false.
      vi.setSystemTime(startMs + 30 * 60_000)
      deliveredToViewers.length = 0
      await room.alarm()
      expect(await readServerOnline()).toEqual(["user-2"])
      expect(deliveredToViewers).toEqual([
        { target: "user:user-2", body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "user-1", online: false }) },
      ])

      // user-1's live socket resumes and sends /room/presence-renew -> must broadcast online:true to user-2.
      deliveredToViewers.length = 0
      await postRoom(room, "/room/presence-renew", { userId: "user-1" })
      expect((await readServerOnline()).sort()).toEqual(["user-1", "user-2"])
      expect(deliveredToViewers).toEqual([
        { target: "user:user-2", body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "user-1", online: true }) },
      ])

      // Renewing an ALREADY-online user must NOT spam duplicate online:true broadcasts.
      deliveredToViewers.length = 0
      await postRoom(room, "/room/presence-renew", { userId: "user-1" })
      expect(deliveredToViewers).toEqual([])

      // Focus with markOnline:true for an absent user also broadcasts online:true to other viewers.
      deliveredToViewers.length = 0
      await postRoom(room, "/room/focus", { userId: "user-0", active: true, markOnline: true })
      expect(deliveredToViewers).toEqual([
        { target: "user:user-2", body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "user-0", online: true }) },
      ])

      // Part 2: Tab 1 authenticates for user-0, sits backgrounded > 30m (evicted by alarm),
      // then Tab 2 authenticates while Tab 1 is still open -> user-0 must immediately be
      // restored in room:server:srv-1 AND broadcast online:true to active viewer user-2.
      const { doInst: userDo, webSockets } = createUserDo()
      const tab1Start = startMs + 31 * 60_000
      vi.setSystemTime(tab1Start)
      const tab1 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
      webSockets.push(tab1)
      await sendAuth(userDo, tab1)
      await vi.advanceTimersByTimeAsync(10)
      expect(await readServerOnline()).toContain("user-0")

      // Keep viewer user-2 fresh at t+15m, while Tab 1 stays backgrounded without pinging.
      vi.setSystemTime(tab1Start + 15 * 60_000)
      await postRoom(room, "/room/focus", { userId: "user-2", active: true, markOnline: true })

      // At t+31m, alarm evicts idle user-0 (even though Tab 1 socket is still open in userDo).
      vi.setSystemTime(tab1Start + 31 * 60_000)
      await room.alarm()
      expect(await readServerOnline()).not.toContain("user-0")

      // Now Tab 2 opens and authenticates while Tab 1 is still open -> must NOT skip online transition!
      deliveredToViewers.length = 0
      const tab2 = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
      webSockets.push(tab2)
      await sendAuth(userDo, tab2)
      await vi.advanceTimersByTimeAsync(10)
      expect(await readServerOnline()).toContain("user-0")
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
    const { env: roomEnv, userDeliveries: delivered } = createScopeRoomHarness(db)
    const { ctx } = createMockCtx()
    const room = new WebSocketDurableObject(ctx, roomEnv)

    // Register viewer user-3 in server room
    await postRoom(room, "/room/focus", { userId: "user-3", active: true })
    delivered.length = 0

    // Batched { userIds } payload marks both user-1 and user-2 online in 1 RPC
    const batchResp = await postRoom(room, "/room/presence-renew", { userIds: ["user-1", "user-2", "user-1"] })
    expect(await batchResp.json()).toEqual({ ok: true })
    expect(delivered.filter((d) => d.target === "user:user-3")).toHaveLength(2)

    // Re-renewing the same users produces 0 duplicate broadcasts
    delivered.length = 0
    const repeatResp = await postRoom(room, "/room/presence-renew", { userIds: ["user-1", "user-2"] })
    expect(await repeatResp.json()).toEqual({ ok: true })
    expect(delivered).toHaveLength(0)

    // Legacy single { userId } payload continues working seamlessly
    const legacyResp = await postRoom(room, "/room/presence-renew", { userId: "user-0" })
    expect(await legacyResp.json()).toEqual({ ok: true })
    expect(delivered.filter((d) => d.target === "user:user-3")).toHaveLength(1)

    expect((await readRoomOnline(room)).sort()).toEqual(["user-0", "user-1", "user-2"])
  })

  it("re-arms DO alarm after an early alarm fire when targetMs matches the previously scheduled alarm", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 16, 12, 0, 0)
      vi.setSystemTime(startMs)
      const setAlarmCalls: number[] = []
      const store = createMockStorage({ onSetAlarm: (ms) => { setAlarmCalls.push(ms) } })
      const room = createRoomWithStorage(store.storage)

      const focusRes = await postRoom(room, "/room/focus", { userId: "user-1", active: true, markOnline: false })
      expect(focusRes.status).toBe(200)
      expect(store.alarmAt).toBe(startMs + 30 * 60_000)
      expect(setAlarmCalls).toEqual([startMs + 30 * 60_000])

      // Simulate Cloudflare DO runtime clearing the alarm upon early/spurious wake before alarm() runs.
      store.alarmAt = null
      await room.alarm()

      expect(store.alarmAt).toBe(startMs + 30 * 60_000)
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
      let failFirstGetAlarm = true
      const store = createMockStorage({
        backing: new Map<string, unknown>([["scope-room:active-viewers", { "user-1": startMs }]]),
        initialAlarm: startMs + 30 * 60_000,
        onGetAlarm: (current) => {
          if (failFirstGetAlarm) {
            failFirstGetAlarm = false
            throw new Error("transient getAlarm failure")
          }
          return current()
        },
      })
      const room = createRoomWithStorage(store.storage)

      // Unfocusing the only viewer hydrates (with transient getAlarm throw) and empties the room.
      const res = await postRoom(room, "/room/focus", { userId: "user-1", active: false })
      expect(res.status).toBe(200)
      expect(store.storage.deleteAlarm).toHaveBeenCalledTimes(1)
      expect(store.alarmAt).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("coalesces concurrent /room/focus writes durably and fans out 1,200 viewers in parallel within <= 400 subrequests per DO", async () => {
    let putCalls = 0
    const { backing, storage } = createMockStorage({
      onPut: async (key, val, map) => {
        putCalls += 1
        await new Promise((r) => setTimeout(r, 2))
        map.set(key, val)
      },
    })
    const room = createRoomWithStorage(storage)

    const concurrentFocus = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        postRoom(room, "/room/focus", { userId: `user-${i}`, active: true, markOnline: true }),
      ),
    )
    expect(concurrentFocus.every((r) => r.status === 200)).toBe(true)
    expect(Object.keys((backing.get("scope-room:active-viewers") as Record<string, number>) ?? {})).toHaveLength(20)
    expect(Object.keys((backing.get("scope-room:online-users") as Record<string, number>) ?? {})).toHaveLength(20)
    expect(putCalls).toBeLessThanOrEqual(6)

    const delivered = new Set<string>()
    const subrequestsByCaller = new Map<string, number>()
    const relayInstances = new Map<string, WsDoInstance>()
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

    const seedViewers: Record<string, number> = {}
    const now = Date.now()
    for (let i = 1; i <= 1200; i += 1) seedViewers[`user-${i}`] = now
    const { storage: bigStorage } = createMockStorage({
      backing: new Map<string, unknown>([["scope-room:active-viewers", seedViewers]]),
    })
    const bigRoom = createRoomWithStorage(bigStorage, makeEnv("room:channel:big"))
    const res = await postRoom(bigRoom, "/room/typing", {
      senderUserId: "user-0",
      event: { type: WS_EVENTS.TYPING_START, channelId: "big", userId: "user-0" },
    })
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
    const putGates: Array<() => void> = []
    const { backing, storage } = createMockStorage({
      onPut: (key, val, map) => new Promise<void>((resolve) => {
        putGates.push(() => {
          map.set(key, val)
          resolve()
        })
      }),
    })
    const room = createRoomWithStorage(storage)

    const focus = (userId: string) => postRoom(room, "/room/focus", { userId, active: true, markOnline: false })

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
    let setAlarmCalls = 0
    let getAlarmCalls = 0
    let releaseStaleGetAlarm: (() => void) | null = null
    let holdNextGetAlarm = false
    let capturedStaleAlarm: number | null = null
    const makeAlarmStore = (opts: { backing?: Map<string, unknown>; initialAlarm?: number | null; failFirst?: boolean } = {}) => {
      let failFirstGetAlarm = opts.failFirst ?? false
      return createMockStorage({
        backing: opts.backing,
        initialAlarm: opts.initialAlarm,
        onGetAlarm: (current) => {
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
          return current()
        },
        onSetAlarm: () => { setAlarmCalls += 1 },
      })
    }

    const store1 = makeAlarmStore()
    const room = createRoomWithStorage(store1.storage)

    // Seed initial viewer and arm alarm at T
    const r1 = await postRoom(room, "/room/focus", { userId: "user-1", active: true, markOnline: false })
    expect(r1.status).toBe(200)
    expect(store1.alarmAt).not.toBeNull()
    const initialAlarm = store1.alarmAt!
    expect(setAlarmCalls).toBe(1)

    // Simulate a room whose alarmKnown is reset (e.g. cold hydration where getAlarm failed transiently)
    // and an in-flight flush whose getAlarm() captured the pre-fire alarm timestamp right before alarm() fired.
    setAlarmCalls = 0
    getAlarmCalls = 0
    const store2 = makeAlarmStore({
      backing: new Map<string, unknown>([["scope-room:active-viewers", { "user-1": initialAlarm - 30 * 60 * 1000 }]]),
      initialAlarm,
      failFirst: true,
    })
    const room2 = createRoomWithStorage(store2.storage)

    capturedStaleAlarm = initialAlarm
    holdNextGetAlarm = true
    const inFlightFocus = postRoom(room2, "/room/focus", { userId: "user-2", active: true, markOnline: false })
    await vi.waitFor(() => expect(releaseStaleGetAlarm).not.toBeNull())

    // Cloudflare fires the alarm and clears storage alarmAt = null while focus's getAlarm() is still in flight
    store2.alarmAt = null
    const alarmPromise = room2.alarm()
    await Promise.resolve()
    await Promise.resolve()

    // In-flight getAlarm() resolves with the stale pre-fire timestamp
    releaseStaleGetAlarm!()
    const [focusRes] = await Promise.all([inFlightFocus, alarmPromise])
    expect(focusRes.status).toBe(200)
    expect(getAlarmCalls).toBeGreaterThanOrEqual(3)
    expect(setAlarmCalls).toBeGreaterThanOrEqual(1)
    expect(store2.alarmAt).not.toBeNull()
  })

  it("batches /room/presence-change with userIds[] in a single storage flush and rejects malformed entries", async () => {
    const { storage } = createMockStorage()
    const { env, userDeliveries } = createScopeRoomHarness()
    const room = createRoomWithStorage(storage, env)

    await postRoom(room, "/room/focus", { userId: "viewer-1", active: true, markOnline: false })
    storage.put.mockClear()
    userDeliveries.length = 0

    const res = await postRoom(room, "/room/presence-change", {
      userIds: ["bot-1", "bot-2", "bot-3", "bot-1"],
      online: true,
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, notified: 3 })
    expect(storage.put).toHaveBeenCalledTimes(1)
    expect((await readRoomOnline(room)).sort()).toEqual(["bot-1", "bot-2", "bot-3"])
    expect(userDeliveries.map((d) => d.body.userId).sort()).toEqual(["bot-1", "bot-2", "bot-3"])

    const bad = await postRoom(room, "/room/presence-change", { userIds: ["bot-1", ""], online: true })
    expect(bad.status).toBe(400)
  })

  it("keeps multi-bot /room/presence-change strictly within <= 400 subrequests per DO invocation via relay hops", async () => {
    const delivered: Array<{ viewer: string; userId: string; online: boolean }> = []
    const subrequestsByCaller = new Map<string, number>()
    const relayInstances = new Map<string, WsDoInstance>()
    let activeFetches = 0
    let peakFetches = 0
    const makeEnv = (callerId: string): Env => ({
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn((targetId: string) => ({
          fetch: vi.fn(async (req: Request) => {
            subrequestsByCaller.set(callerId, (subrequestsByCaller.get(callerId) ?? 0) + 1)
            if (callerId === "room:server:big") {
              activeFetches += 1
              peakFetches = Math.max(peakFetches, activeFetches)
            }
            try {
              if (targetId.startsWith("room:")) {
                let relay = relayInstances.get(targetId)
                if (!relay) {
                  const { ctx: rCtx } = createMockCtx()
                  relay = new WebSocketDurableObject(rCtx, makeEnv(targetId))
                  relayInstances.set(targetId, relay)
                }
                return await relay.fetch(req)
              }
              const reqUrl = new URL(req.url)
              if (reqUrl.pathname === "/community-broadcast-batch") {
                const body = await req.clone().json() as { events: Array<{ userId: string; online: boolean }> }
                for (const ev of body.events) {
                  delivered.push({ viewer: targetId, userId: ev.userId, online: ev.online })
                }
                return Response.json({ sent: body.events.length })
              }
              const body = await req.clone().json() as { userId: string; online: boolean }
              delivered.push({ viewer: targetId, userId: body.userId, online: body.online })
              return Response.json({ sent: 1 })
            } finally {
              if (callerId === "room:server:big") activeFetches -= 1
            }
          }),
        })),
      },
    } as unknown as Env)

    const now = Date.now()
    const seedViewers: Record<string, number> = {}
    for (let i = 1; i <= 100; i += 1) seedViewers[`viewer-${i}`] = now
    const { storage } = createMockStorage({
      backing: new Map<string, unknown>([["scope-room:active-viewers", seedViewers]]),
    })
    const room = createRoomWithStorage(storage, makeEnv("room:server:big"))
    const botIds = Array.from({ length: 10 }, (_, i) => `bot-${i}`)

    const res = await postRoom(room, "/room/presence-change", { userIds: botIds, online: true })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, notified: 1000 })
    expect(delivered).toHaveLength(1000)
    expect(peakFetches).toBeLessThanOrEqual(40)
    expect(subrequestsByCaller.get("room:server:big")).toBe(100)
    expect(relayInstances.size).toBe(0)
    for (const count of subrequestsByCaller.values()) {
      expect(count).toBeLessThanOrEqual(400)
    }
  })

  it("stays <= 399 subrequests per DO with >400 viewers and enforces exact self-exclusion across multi-chunk batches", async () => {
    const bigDelivered: Array<{ viewer: string; userId: string }> = []
    const bigSubrequests = new Map<string, number>()
    const makeBigEnv = createRelayRoomEnv(bigSubrequests, (targetId, userId) => {
      bigDelivered.push({ viewer: targetId, userId })
    })
    const now = Date.now()
    const viewers500: Record<string, number> = {}
    for (let i = 1; i <= 500; i += 1) viewers500[`viewer-${i}`] = now
    const { storage: bigStorage } = createMockStorage({
      backing: new Map<string, unknown>([["scope-room:active-viewers", viewers500]]),
    })
    const bigRoom = createRoomWithStorage(bigStorage, makeBigEnv("room:server:huge"))
    const bigRes = await postRoom(bigRoom, "/room/presence-change", {
      userIds: ["bot-1", "bot-2", "bot-3", "bot-4", "bot-5"],
      online: true,
    })
    expect(bigRes.status).toBe(200)
    await expect(bigRes.json()).resolves.toEqual({ ok: true, notified: 2500 })
    expect(bigDelivered).toHaveLength(2500)
    for (const count of bigSubrequests.values()) {
      expect(count).toBeLessThanOrEqual(399)
    }

    // 200 self-viewers + 100 non-self viewers (each viewer needs 2 batch chunks): strictly <= 399 subrequests/DO
    const receivedByViewer = new Map<string, Set<string>>()
    const selfSubrequests = new Map<string, number>()
    const makeSelfEnv = createRelayRoomEnv(selfSubrequests, (targetId, userId) => {
      const viewerKey = targetId.replace(/^user:/, "")
      expect(userId).not.toBe(viewerKey)
      let set = receivedByViewer.get(viewerKey)
      if (!set) {
        set = new Set<string>()
        receivedByViewer.set(viewerKey, set)
      }
      set.add(userId)
    })
    const botIds = Array.from({ length: 200 }, (_, i) => `bot-${i}`)
    const nonSelfViewers = Array.from({ length: 100 }, (_, i) => `viewer-${i}`)
    const viewers: Record<string, number> = {}
    for (const id of [...botIds, ...nonSelfViewers]) viewers[id] = now

    const { storage: selfStorage } = createMockStorage({
      backing: new Map<string, unknown>([["scope-room:active-viewers", viewers]]),
    })
    const selfRoom = createRoomWithStorage(selfStorage, makeSelfEnv("room:server:self-cap"))
    const selfRes = await postRoom(selfRoom, "/room/presence-change", { userIds: botIds, online: true })

    expect(selfRes.status).toBe(200)
    await expect(selfRes.json()).resolves.toEqual({ ok: true, notified: 200 * 199 + 100 * 200 })
    expect(receivedByViewer.size).toBe(300)
    for (const botId of botIds) {
      const seen = receivedByViewer.get(botId)
      expect(seen?.size).toBe(199)
      expect(seen?.has(botId)).toBe(false)
    }
    for (const viewerId of nonSelfViewers) {
      expect(receivedByViewer.get(viewerId)?.size).toBe(200)
    }
    for (const count of selfSubrequests.values()) {
      expect(count).toBeLessThanOrEqual(399)
    }
  })

  it("gates notified on resp.ok and rejects invalid /room/relay-broadcast batch payloads", async () => {
    const now = Date.now()

    // Non-ok response from UserDO must NOT be counted as notified
    const env500 = {
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ fetch: vi.fn(async () => new Response("err", { status: 500 })) })),
      },
    } as unknown as Env
    const { storage: s500 } = createMockStorage({
      backing: new Map<string, unknown>([["scope-room:active-viewers", { "viewer-1": now }]]),
    })
    const room500 = createRoomWithStorage(s500, env500)
    const res500 = await postRoom(room500, "/room/presence-change", { userIds: ["bot-1", "bot-2"], online: true })
    expect(res500.status).toBe(200)
    await expect(res500.json()).resolves.toEqual({ ok: true, notified: 0 })

    // /room/relay-broadcast rejects empty, invalid, and >200 payloads with 400
    const relayRoom = createRoomWithStorage(createMockStorage().storage, env500)
    const emptyRelay = await postRoom(relayRoom, "/room/relay-broadcast", { recipients: ["viewer-1"], payloads: [], hop: 1 })
    expect(emptyRelay.status).toBe(400)
    const badRelay = await postRoom(relayRoom, "/room/relay-broadcast", { recipients: ["viewer-1"], payloads: [{ bad: true }], hop: 1 })
    expect(badRelay.status).toBe(400)
    const tooManyPayloads = Array.from({ length: 201 }, (_, i) => ({ type: WS_EVENTS.PRESENCE_UPDATE, userId: `bot-${i}`, online: true }))
    const oversizedRelay = await postRoom(relayRoom, "/room/relay-broadcast", { recipients: ["viewer-1"], payloads: tooManyPayloads, hop: 1 })
    expect(oversizedRelay.status).toBe(400)
  })

  it("batches ScopeRoom 30m presence expiry alarm into 1xV RPCs, preserves 1-user parity, and re-checks live reconnects across >200 chunks", async () => {
    vi.useFakeTimers()
    try {
      const startMs = Date.UTC(2026, 11, 24, 5, 0, 0)
      vi.setSystemTime(startMs)

      // 1. Multi-user expiry (12 expired users, 3 viewers) -> 3 /community-broadcast-batch RPCs (1xV)
      const { storage } = createMockStorage()
      const { env, fetchedTargets, userDeliveries } = createScopeRoomHarness()
      const room = createRoomWithStorage(storage, env)

      const expiredIds = Array.from({ length: 12 }, (_, i) => `expired-${i + 1}`)
      await postRoom(room, "/room/presence-change", { userIds: expiredIds, online: true })
      vi.setSystemTime(startMs + 15 * 60_000)
      for (const viewerId of ["viewer-1", "viewer-2", "viewer-3"]) {
        await postRoom(room, "/room/focus", { userId: viewerId, active: true, markOnline: true })
      }

      vi.setSystemTime(startMs + 30 * 60_000)
      fetchedTargets.length = 0
      userDeliveries.length = 0
      await room.alarm()

      const batchCalls = fetchedTargets.filter((t) => t.path === "/community-broadcast-batch")
      expect(batchCalls).toHaveLength(3)
      expect(fetchedTargets.filter((t) => t.path === "/community-broadcast")).toHaveLength(0)
      expect(userDeliveries).toHaveLength(36)
      for (const viewerId of ["viewer-1", "viewer-2", "viewer-3"]) {
        const offlineForViewer = userDeliveries
          .filter((d) => d.target === `user:${viewerId}` && d.body.online === false)
          .map((d) => d.body.userId)
          .sort()
        expect(offlineForViewer).toEqual([...expiredIds].sort())
      }

      // 2. Single-user expiry stays on /community-broadcast (0 batch overhead)
      vi.setSystemTime(startMs + 45 * 60_000)
      await postRoom(room, "/room/presence-change", { userId: "solo-1", online: true })
      vi.setSystemTime(startMs + 60 * 60_000)
      await postRoom(room, "/room/focus", { userId: "viewer-1", active: true, markOnline: true })
      vi.setSystemTime(startMs + 75 * 60_000)
      fetchedTargets.length = 0
      userDeliveries.length = 0
      await room.alarm()
      expect(fetchedTargets.filter((t) => t.path === "/community-broadcast")).toHaveLength(1)
      expect(fetchedTargets.filter((t) => t.path === "/community-broadcast-batch")).toHaveLength(0)
      expect(userDeliveries).toEqual([
        { target: "user:viewer-1", body: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "solo-1", online: false }) },
      ])

      // 3. >200 expired users chunk safely and skip a chunk-2 user who reconnects while chunk-1 is in flight
      const chunkStartMs = startMs + 100 * 60_000
      vi.setSystemTime(chunkStartMs)
      const hugeOnline: Record<string, number> = {}
      for (let i = 1; i <= 205; i += 1) hugeOnline[`u-${i}`] = chunkStartMs
      const { storage: hugeStorage } = createMockStorage({
        backing: new Map<string, unknown>([
          ["scope-room:active-viewers", { "viewer-big": chunkStartMs + 15 * 60_000 }],
          ["scope-room:online-users", hugeOnline],
        ]),
      })
      let releaseChunk1!: () => void
      const chunk1Gate = new Promise<void>((resolve) => { releaseChunk1 = resolve })
      let chunk1Started!: () => void
      const chunk1StartedPromise = new Promise<void>((resolve) => { chunk1Started = resolve })
      let fetchIndex = 0
      const deliveredOffline: string[] = []
      const { env: hugeEnv } = createScopeRoomHarness(undefined, {
        onFetch: async (_id, req) => {
          const parsed = await req.clone().json() as { events?: Array<{ userId: string; online: boolean }>; userId?: string; online?: boolean }
          const events = parsed.events ?? (parsed.userId ? [{ userId: parsed.userId, online: parsed.online }] : [])
          for (const ev of events) {
            if (ev.online === false) deliveredOffline.push(ev.userId)
          }
          fetchIndex += 1
          if (fetchIndex === 1) {
            chunk1Started()
            await chunk1Gate
          }
          return Response.json({ sent: events.length })
        },
      })
      const hugeRoom = createRoomWithStorage(hugeStorage, hugeEnv)
      vi.setSystemTime(chunkStartMs + 30 * 60_000)
      const hugeAlarmPromise = hugeRoom.alarm()
      await chunk1StartedPromise
      // Reconnect u-203 (in chunk 2) while chunk 1 is paused on network I/O
      await postRoom(hugeRoom, "/room/presence-change", { userId: "u-203", online: true })
      releaseChunk1()
      await hugeAlarmPromise

      expect(deliveredOffline).toHaveLength(204)
      expect(deliveredOffline).not.toContain("u-203")
      expect(await readRoomOnline(hugeRoom)).toEqual(["u-203"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("batches /room/server-broadcast { events } with self-exclusion and validates malformed batches", async () => {
    const { storage } = createMockStorage()
    const { env, fetchedTargets, userDeliveries } = createScopeRoomHarness()
    const room = createRoomWithStorage(storage, env)

    await postRoom(room, "/room/focus", { userId: "viewer-1", active: true })
    await postRoom(room, "/room/focus", { userId: "bot-1", active: true })
    fetchedTargets.length = 0
    userDeliveries.length = 0

    const res = await postRoom(room, "/room/server-broadcast", {
      events: [
        { type: WS_EVENTS.STATUS_UPDATE, userId: "bot-1", statusEmoji: null, statusText: null },
        { type: WS_EVENTS.STATUS_UPDATE, userId: "bot-2", statusEmoji: null, statusText: null },
      ],
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, notified: 3 })
    expect(fetchedTargets.filter((t) => t.path === "/community-broadcast-batch")).toHaveLength(1)
    expect(fetchedTargets.filter((t) => t.path === "/community-broadcast")).toHaveLength(1)
    expect(userDeliveries.filter((d) => d.target === "user:viewer-1").map((d) => d.body.userId).sort()).toEqual([
      "bot-1",
      "bot-2",
    ])
    expect(userDeliveries.filter((d) => d.target === "user:bot-1").map((d) => d.body.userId)).toEqual(["bot-2"])

    expect((await postRoom(room, "/room/server-broadcast", { events: [] })).status).toBe(400)
    expect((await postRoom(room, "/room/server-broadcast", { events: [{ bad: true }] })).status).toBe(400)

    const emptyRoom = createRoomWithStorage(createMockStorage().storage, env)
    fetchedTargets.length = 0
    const emptyRes = await postRoom(emptyRoom, "/room/server-broadcast", {
      events: [{ type: WS_EVENTS.STATUS_UPDATE, userId: "bot-1", statusEmoji: null, statusText: null }],
    })
    expect(emptyRes.status).toBe(200)
    await expect(emptyRes.json()).resolves.toEqual({ ok: true, notified: 0 })
    expect(fetchedTargets).toEqual([])
  })

  it("deduplicates direct-peer D1 queries on WS auth and runs focus/renew D1 checks in a single parallel wave", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 5)
    const now = "2026-12-24T05:00:00.000Z"
    db.sqlite.prepare(
      "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES ('fr-1', 'user-0', 'user-1', 'accepted', ?, ?)",
    ).run(now, now)
    db.sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, topic, position, archived, message_count, created_at, creator_id) VALUES ('dm-1', NULL, NULL, 'dm', '', 0, 0, 0, ?, NULL)",
    ).run(now)
    db.sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('dm-m1', 'dm-1', 'user-0', 'access', 'added', ?), ('dm-m2', 'dm-1', 'user-2', 'access', 'added', ?)",
    ).run(now, now)

    const { createUserDo, userDeliveries } = createScopeRoomHarness(db, {
      onlineUserIds: new Set(["user:user-1", "user:user-2"]),
    })
    const { doInst: userDo, webSockets } = createUserDo()
    const ws = createUserSocket({ userId: "", targetUserId: "user-0", authenticated: false })
    webSockets.push(ws)

    db.resetCount()
    await sendAuth(userDo, ws)
    await flush()

    // Direct-peer queries must run ONCE (shared between enqueueUserPresenceTransition and sendPresenceSnapshot)
    const dmPeerQueries = db.queries.filter((q) => q.sql.includes("identity_dm_self"))
    const groupDmPeerQueries = db.queries.filter((q) => q.sql.includes("identity_group_dm_self"))
    const friendshipQueries = db.queries.filter(
      (q) => q.sql.includes("community_friendship") && q.bindings.includes("accepted"),
    )
    expect(dmPeerQueries).toHaveLength(1)
    expect(groupDmPeerQueries).toHaveLength(1)
    expect(friendshipQueries).toHaveLength(2) // 1 asRequester + 1 asAddressee (not 4!)

    // Both direct presence fanout AND direct snapshot received both peers
    expect(userDeliveries.map((d) => d.target).sort()).toEqual(["user:user-1", "user:user-2"])
    const snap = ws.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as { type: string; onlineUserIds?: string[] })
      .find((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(snap?.onlineUserIds?.sort()).toEqual(["user-1", "user-2"])

    // Cold focus.set runs getMember and listReadableChannelsForUser concurrently before awaiting either
    const focusGate = createGatedParallelD1(db.d1)
    const { env: parallelEnv } = createScopeRoomHarness({ d1: focusGate.d1 })
    const { ctx: focusCtx, webSockets: focusSockets } = createMockCtx()
    const focusDo = new WebSocketDurableObject(focusCtx, parallelEnv)
    const focusWs = createUserSocket({
      userId: "user-0",
      targetUserId: "user-0",
      authenticated: true,
      sessionId: "sess-0",
      sessionValidUntil: Date.now() + 60_000,
      communityContract: BUSINESS_SCHEMA_VERSION,
    })
    focusSockets.push(focusWs)

    const focusPromise = sendFocus(focusDo, focusWs, "srv-1", ["ch-1"])
    await vi.waitFor(() => expect(focusGate.hasChannelsStarted()).toBe(true))
    focusGate.release()
    await focusPromise
    expect((focusWs.deserializeAttachment() as { focusedServerId?: string; focusedChannelIds?: string[] })).toMatchObject({
      focusedServerId: "srv-1",
      focusedChannelIds: ["ch-1"],
    })

    // 8m renewSocketRoomsIfDue also starts server membership and focused-channel checks concurrently
    const renewGate = createGatedParallelD1(db.d1)
    const { env: renewEnv } = createScopeRoomHarness({ d1: renewGate.d1 })
    const { ctx: renewCtx, webSockets: renewSockets } = createMockCtx()
    const renewPending: Promise<unknown>[] = []
    renewCtx.waitUntil = (p: Promise<unknown>) => { renewPending.push(p) }
    const renewDo = new WebSocketDurableObject(renewCtx, renewEnv)
    const renewWs = createUserSocket({
      userId: "user-0",
      targetUserId: "user-0",
      authenticated: true,
      sessionId: "sess-0",
      sessionValidUntil: Date.now() + 60_000,
      communityContract: BUSINESS_SCHEMA_VERSION,
      focusedServerId: "srv-1",
      focusedChannelIds: ["ch-1"],
      focusRenewedAt: 0,
    })
    renewSockets.push(renewWs)

    await sendPing(renewDo, renewWs, "parallel-renew")
    await vi.waitFor(() => expect(renewGate.hasChannelsStarted()).toBe(true))
    renewGate.release()
    await Promise.allSettled(renewPending)
    expect((renewWs.deserializeAttachment() as { focusRenewedAt?: number }).focusRenewedAt).toBeGreaterThan(0)
  })

  it("P1-1 & P1-2: enforces <= 399 caller subrequests, falls back per-delivery on >399 subsets, warns on overflow, and avoids relay self-fetch", async () => {
    const { fanOutEventsByRecipient } = await import("./room-presence-broadcast")
    const makeContext = (env: Env, warn = vi.fn()) => ({
      ctx: createMockCtx().ctx,
      env,
      log: { debug: () => {}, info: () => {}, warn, error: () => {} },
      subrequestBatchSize: 40,
    }) as never

    // Case 1 (mixed large + direct): Group 0 (1,000 peers) + Group 1 (398 peers)
    {
      const subrequests = new Map<string, number>()
      const selfFetches: string[] = []
      const delivered = new Map<string, string[]>()
      const makeEnv = createRelayRoomEnv(subrequests, (targetId, userId) => {
        const list = delivered.get(targetId)
        if (list) list.push(userId)
        else delivered.set(targetId, [userId])
      }, selfFetches)
      const g0 = Array.from({ length: 1000 }, (_, i) => `g0-u-${i}`)
      const g1 = Array.from({ length: 398 }, (_, i) => `g1-u-${i}`)
      const notified = await fanOutEventsByRecipient(makeContext(makeEnv("machine:1")), [
        { recipients: g0, event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot-0", online: true } },
        { recipients: g1, event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot-1", online: true } },
      ])
      expect(notified).toBe(1398)
      expect(delivered.size).toBe(1398)
      expect(selfFetches).toEqual([])
      for (const count of subrequests.values()) expect(count).toBeLessThanOrEqual(399)
    }

    // Case 2 (10 bots x 450 distinct subsets -> >399 groups): per-delivery fallback delivers 450/450 with <=399/DO
    {
      const subrequests = new Map<string, number>()
      const selfFetches: string[] = []
      const receivedByPeer = new Map<string, Set<string>>()
      const warn = vi.fn()
      const makeEnv = createRelayRoomEnv(subrequests, (targetId, userId) => {
        const peer = targetId.replace(/^user:/, "")
        let set = receivedByPeer.get(peer)
        if (!set) { set = new Set(); receivedByPeer.set(peer, set) }
        set.add(userId)
      }, selfFetches)
      const expectedByPeer = new Map<string, Set<string>>()
      const recipientsByBot: string[][] = Array.from({ length: 10 }, () => [])
      let expectedTotal = 0
      for (let mask = 1; mask <= 450; mask += 1) {
        const peerId = `subset-peer-${mask}`
        const expected = new Set<string>()
        for (let b = 0; b < 10; b += 1) {
          if ((mask & (1 << b)) !== 0) {
            recipientsByBot[b]!.push(peerId)
            expected.add(`bot-${b}`)
            expectedTotal += 1
          }
        }
        expectedByPeer.set(peerId, expected)
      }
      const deliveries = recipientsByBot.map((recipients, b) => ({
        recipients,
        event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: `bot-${b}`, online: true } as const,
      }))
      const notified = await fanOutEventsByRecipient(makeContext(makeEnv("machine:10bots"), warn), deliveries)
      expect(selfFetches).toEqual([])
      expect(warn).not.toHaveBeenCalled()
      expect(notified).toBe(expectedTotal)
      expect(receivedByPeer.size).toBe(450)
      for (const [peerId, expected] of expectedByPeer) {
        expect(receivedByPeer.get(peerId)).toEqual(expected)
      }
      for (const count of subrequests.values()) expect(count).toBeLessThanOrEqual(399)
    }

    // Case 3 (>399 truly distinct single-recipient deliveries): enforces <=399 cap AND logs warning (no silent drop)
    {
      const subrequests = new Map<string, number>()
      const selfFetches: string[] = []
      const warn = vi.fn()
      const makeEnv = createRelayRoomEnv(subrequests, () => {}, selfFetches)
      const deliveries = Array.from({ length: 450 }, (_, i) => ({
        recipients: [`solo-peer-${i}`],
        event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: `bot-${i}`, online: true } as const,
      }))
      const notified = await fanOutEventsByRecipient(makeContext(makeEnv("machine:many"), warn), deliveries)
      expect(selfFetches).toEqual([])
      expect(notified).toBe(399)
      expect(subrequests.get("machine:many") ?? 0).toBeLessThanOrEqual(399)
      expect(warn).toHaveBeenCalledWith(
        "fanout_events_subrequest_budget_exhausted",
        expect.objectContaining({ droppedRecipients: 51, droppedSlices: 51, budget: 399 }),
      )
    }

    // Case 4 (>128 events across multiple groups hitting shardHop>=2): 0 self-fetch, 0 drops, <=399/DO
    {
      const subrequests = new Map<string, number>()
      const selfFetches: string[] = []
      const countsByTarget = new Map<string, number>()
      const makeEnv = createRelayRoomEnv(subrequests, (targetId) => {
        countsByTarget.set(targetId, (countsByTarget.get(targetId) ?? 0) + 1)
      }, selfFetches)
      const g0 = Array.from({ length: 300 }, (_, i) => `chunk-g0-${i}`)
      const g1 = Array.from({ length: 300 }, (_, i) => `chunk-g1-${i}`)
      const deliveries = [
        ...Array.from({ length: 150 }, (_, i) => ({
          recipients: g0,
          event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: `g0-bot-${i}`, online: true } as const,
        })),
        ...Array.from({ length: 150 }, (_, i) => ({
          recipients: g1,
          event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: `g1-bot-${i}`, online: true } as const,
        })),
      ]
      const notified = await fanOutEventsByRecipient(makeContext(makeEnv("machine:bigbatch")), deliveries)
      expect(selfFetches).toEqual([])
      expect(notified).toBe(600 * 150)
      expect(countsByTarget.size).toBe(600)
      for (const count of countsByTarget.values()) expect(count).toBe(150)
      for (const count of subrequests.values()) expect(count).toBeLessThanOrEqual(399)
    }
  })
})
