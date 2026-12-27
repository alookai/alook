import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_FOCUS_SET_EVENT,
  WS_EVENTS,
} from "@alook/shared"
import { createMockCtx, createUserSocket } from "../__mocks__/cf"
import { createInternalBrowserBroadcastRequest } from "../internal-user-broadcast"
import { createCountingSqliteD1, seedServerWithMembers } from "../test/sqlite-d1"
import { assertValidWsTestFrame, type WsFrameBuilderOptions } from "../test/ws-frame-validator"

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

const createDeferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

async function withFakeTime(startMs: number, fn: (atMin: (mins: number) => void) => Promise<void>) {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(startMs)
    await fn((mins) => vi.setSystemTime(startMs + mins * 60_000))
  } finally {
    vi.useRealTimers()
  }
}

const DEFAULT_ISO = "2026-11-26T00:00:00.000Z"
const makeIds = (prefix: string, count: number, start = 1) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${i + start}`)

const createSeededDb = (memberCount: number) => {
  const db = createCountingSqliteD1(openDbs as never)
  seedServerWithMembers(db.sqlite, memberCount)
  return db
}

const seedFriendship = (
  db: ReturnType<typeof createCountingSqliteD1>,
  id: string,
  requesterId: string,
  addresseeId: string,
  status: "accepted" | "blocked" = "accepted",
  now = DEFAULT_ISO,
) =>
  db.sqlite.prepare(
    "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, requesterId, addresseeId, status, now, now)

const seedDm = (
  db: ReturnType<typeof createCountingSqliteD1>,
  channelId: string,
  members: string[],
  now = DEFAULT_ISO,
) => {
  db.sqlite.prepare(
    "INSERT INTO community_channel (id, server_id, name, type, topic, position, archived, message_count, "
      + "created_at, creator_id) VALUES (?, NULL, ?, 'dm', '', 0, 0, 0, ?, NULL)",
  ).run(channelId, channelId, now)
  const stmt = db.sqlite.prepare(
    "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) "
      + "VALUES (?, ?, ?, 'access', 'dm', ?)",
  )
  members.forEach((userId, idx) => stmt.run(`${channelId}-m${idx}`, channelId, userId, now))
}

const addToSetMap = (map: Map<string, Set<string>>, key: string, value: string) => {
  const set = map.get(key) ?? new Set<string>()
  set.add(value)
  map.set(key, set)
}

const createViewerSocket = (userId: string, extra: Record<string, unknown> = {}) => {
  const num = userId.replace(/^user-/, "")
  return createUserSocket({
    userId,
    targetUserId: userId,
    authenticated: true,
    sessionId: `sess-${num}`,
    sessionValidUntil: Date.now() + 2 * 60 * 60_000,
    communityContract: BUSINESS_SCHEMA_VERSION,
    focusRenewedAt: Date.now(),
    name: `User ${num}`,
    discriminator: num.padStart(4, "0"),
    ...extra,
  })
}
const createUnauthUserSocket = (targetUserId = "user-0") =>
  createUserSocket({ userId: "", targetUserId, authenticated: false })

const seedTimestampMap = (ids: Iterable<string>, now = Date.now()) => {
  const map: Record<string, number> = {}
  for (const id of ids) map[id] = now
  return map
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

const postRoom = (roomDo: WsDoInstance, path: string, body?: Record<string, unknown>) =>
  roomDo.fetch(new Request(`http://internal${path}`, {
    method: "POST",
    ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  }))
const postFocus = (roomDo: WsDoInstance, userId: string, opts: Record<string, unknown> = {}) =>
  postRoom(roomDo, "/room/focus", { userId, active: true, ...opts })
const postPresence = (roomDo: WsDoInstance, payload: Record<string, unknown>) =>
  postRoom(roomDo, "/room/presence-change", payload)
const postTyping = (roomDo: WsDoInstance, channelId: string, senderUserId = "user-1") =>
  postRoom(roomDo, "/room/typing", {
    senderUserId,
    event: { type: WS_EVENTS.TYPING_START, channelId, userId: senderUserId },
  })
const postStatusBroadcast = (roomDo: WsDoInstance, userId: string, statusText: string | null) =>
  postRoom(roomDo, "/room/server-broadcast", {
    userId,
    event: { type: WS_EVENTS.STATUS_UPDATE, userId, statusEmoji: "⚡", statusText },
  })
const postInternalEvent = (userDo: WsDoInstance, userId: string, event: Record<string, unknown>) =>
  userDo.fetch(createInternalBrowserBroadcastRequest(userId, event))

const expectRoomJson = async (resPromise: Promise<Response>, expected: unknown, status = 200) => {
  const res = await resPromise
  expect(res.status).toBe(status)
  await expect(res.json()).resolves.toEqual(expected)
}
const expectSubrequestsAtMost = (counts: Map<string, number>, max: number) => {
  for (const count of counts.values()) expect(count).toBeLessThanOrEqual(max)
}
const presenceEventMatcher = (userId: string, online: boolean) =>
  expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId, online })
const readSentFrames = (ws: { send: ReturnType<typeof vi.fn> }) =>
  ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as { type: string; onlineUserIds?: string[] })
const readPresenceSnapshot = (ws: { send: ReturnType<typeof vi.fn> }) =>
  readSentFrames(ws).find((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
const unpackEvents = (body: { events?: Array<Record<string, unknown>>; userId?: string }) =>
  body.events ?? (body.userId ? [body as Record<string, unknown>] : [])

const expectRoomOnline = async (roomDo: WsDoInstance, expected: string[], sorted = false) => {
  const actual = await readRoomOnline(roomDo)
  expect(sorted ? actual.sort() : actual).toEqual(expected)
}

const countPath = (targets: Array<{ id: string; path: string }>, path: string, id?: string) =>
  targets.filter((t) => t.path === path && (!id || t.id === id)).length

const readRoomOnline = async (roomDo: WsDoInstance): Promise<string[]> => {
  const res = await postRoom(roomDo, "/room/online-users")
  expect(res.ok).toBe(true)
  const body = (await res.json()) as { ok: boolean; onlineUserIds: string[] }
  expect(body.ok).toBe(true)
  return body.onlineUserIds
}

const sendUserFrame = (
  doInst: WsDoInstance,
  ws: unknown,
  frame: Record<string, unknown>,
  options?: WsFrameBuilderOptions,
) => {
  if (!options?.allowInvalid) assertValidWsTestFrame(frame, "sendUserFrame")
  return doInst.webSocketMessage(ws as WebSocket, JSON.stringify(frame))
}
const sendFocus = (doInst: WsDoInstance, ws: unknown, serverId: string | null, channelIds: string[]) =>
  sendUserFrame(doInst, ws, {
    type: COMMUNITY_FOCUS_SET_EVENT,
    serverId,
    channelIds,
    schemaVersion: BUSINESS_SCHEMA_VERSION,
  })
const sendAuth = (doInst: WsDoInstance, ws: unknown, token = "token-0") =>
  sendUserFrame(doInst, ws, { type: "auth", token, communityContract: BUSINESS_SCHEMA_VERSION })
const sendAuthAndFlush = async (doInst: WsDoInstance, ws: unknown, token?: string) => {
  await sendAuth(doInst, ws, token)
  await flush()
}
const sendPing = (doInst: WsDoInstance, ws: unknown, nonce: string) =>
  sendUserFrame(doInst, ws, { type: "connection.ping", nonce })
const sendPingAndTick = async (doInst: WsDoInstance, ws: unknown, nonce: string) => {
  await sendPing(doInst, ws, nonce)
  await vi.advanceTimersByTimeAsync(10)
}

const connectTab = async (userDo: WsDoInstance, webSockets: unknown[], fakeMs?: number) => {
  const tab = createUnauthUserSocket()
  webSockets.push(tab)
  await sendAuth(userDo, tab)
  if (fakeMs !== undefined) await vi.advanceTimersByTimeAsync(fakeMs)
  else await flush()
  return tab
}

const setupViewer = (
  createUserDo: ReturnType<typeof createScopeRoomHarness>["createUserDo"],
  userId: string,
  extra: Record<string, unknown> = {},
) => {
  const { doInst, getWebSockets } = createUserDo(userId)
  const ws = createViewerSocket(userId, extra)
  getWebSockets.mockReturnValue([ws])
  return { doInst, ws }
}

const expectFocusAttachment = (
  ws: { _attachment?: unknown },
  focusedServerId: string | null,
  focusedChannelIds: string[],
) => expect(ws._attachment).toMatchObject({ focusedServerId, focusedChannelIds })

const expectTypingAndStatus = (ws: { send: ReturnType<typeof vi.fn> }) => {
  const receivedTypes = readSentFrames(ws).map((f) => f.type)
  expect(receivedTypes).toContain(WS_EVENTS.TYPING_START)
  expect(receivedTypes).toContain(WS_EVENTS.STATUS_UPDATE)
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
    getAlarm: vi.fn(async () => (opts.onGetAlarm ? opts.onGetAlarm(() => alarmAt) : alarmAt)),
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

const createRoomWithStorage = (storage: Record<string, unknown>, env: Env = {} as Env) =>
  new WebSocketDurableObject({ ...createMockCtx().ctx, storage } as unknown as DurableObjectState, env)

const makeRoom = (env?: Env, opts?: Parameters<typeof createMockStorage>[0]) => {
  const store = createMockStorage(opts)
  return Object.assign(store, { room: createRoomWithStorage(store.storage, env) })
}

const createSeededRoom = (entries: Array<[string, unknown]>, env?: Env) =>
  makeRoom(env, { backing: new Map<string, unknown>(entries) })

const makeWsDoEnv = (
  onFetch: (targetId: string, req: Request) => Promise<Response>,
  db?: D1Database,
): Env => ({
  ...(db ? { DB: db } : {}),
  WS_DO: {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn((targetId: string) => ({ fetch: vi.fn((req: Request) => onFetch(targetId, req)) })),
  },
} as unknown as Env)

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
  const env = makeWsDoEnv(async (id, request) => {
    const url = new URL(request.url)
    fetchedTargets.push({ id, path: url.pathname })
    const custom = await opts.onFetch?.(id, request, url)
    if (custom) return custom
    if (id.startsWith("room:")) {
      return opts.stubRooms ? Response.json({ ok: true, notified: 0 }) : getRoom(id).fetch(request)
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
  }, db?.d1)

  function getRoom(id: string): WsDoInstance {
    let inst = roomInstances.get(id)
    if (!inst) {
      inst = new WebSocketDurableObject(createMockCtx().ctx, env)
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

  const clear = () => {
    fetchedTargets.length = 0
    userDeliveries.length = 0
  }

  return { env, roomInstances, userInstances, fetchedTargets, userDeliveries, getRoom, createUserDo, clear }
}

function createRelayRoomEnv(
  subrequestsByCaller: Map<string, number>,
  onUserEvent: (targetId: string, userId: string, ev: Record<string, unknown>) => void,
  opts: {
    selfFetches?: string[]
    db?: D1Database
    relayRooms?: Map<string, WsDoInstance>
    onRequest?: (
      callerId: string,
      targetId: string,
      req: Request,
    ) => Promise<Response | undefined> | Response | undefined
    onFetchStart?: (callerId: string, targetId: string) => void
    onFetchEnd?: (callerId: string, targetId: string) => void
  } = {},
) {
  const relayRooms = opts.relayRooms ?? new Map<string, WsDoInstance>()
  const makeEnv = (callerId: string): Env => makeWsDoEnv(async (targetId, req) => {
    subrequestsByCaller.set(callerId, (subrequestsByCaller.get(callerId) ?? 0) + 1)
    opts.onFetchStart?.(callerId, targetId)
    try {
      if (opts.selfFetches && callerId === targetId) {
        opts.selfFetches.push(callerId)
        return Response.json({ ok: false, error: "self-fetch" }, { status: 500 })
      }
      const custom = await opts.onRequest?.(callerId, targetId, req)
      if (custom) return custom
      if (targetId.startsWith("room:")) {
        let relay = relayRooms.get(targetId)
        if (!relay) {
          relay = new WebSocketDurableObject(createMockCtx().ctx, makeEnv(targetId))
          relayRooms.set(targetId, relay)
        }
        return await relay.fetch(req)
      }
      const body = (await req.clone().json()) as { events?: Array<Record<string, unknown>>; userId?: string }
      const events = unpackEvents(body)
      for (const ev of events) onUserEvent(targetId, String(ev.userId ?? ""), ev)
      return Response.json({ sent: events.length || 1 })
    } finally {
      opts.onFetchEnd?.(callerId, targetId)
    }
  }, opts.db)
  return makeEnv
}

type BoundStmt = ReturnType<ReturnType<D1Database["prepare"]>["bind"]>

const wrapBound = (bound: BoundStmt, before: () => Promise<void> | void) => ({
  ...bound,
  all: async () => {
    await before()
    return bound.all()
  },
  raw: async () => {
    await before()
    return bound.raw()
  },
})

function createInterceptedD1(
  baseD1: D1Database,
  onPrepare: (sql: string, bound: BoundStmt) => Record<string, unknown> | undefined,
): D1Database {
  const d1 = {
    ...baseD1,
    withSession: () => d1,
    prepare(sql: string) {
      const inner = baseD1.prepare(sql)
      return {
        ...inner,
        bind(...args: unknown[]) {
          const bound = inner.bind(...args)
          return onPrepare(sql, bound) ?? bound
        },
      }
    },
  } as unknown as D1Database
  return d1
}

function createGatedParallelD1(baseD1: D1Database) {
  let memberStarted = false
  let channelsStartedWhileMemberPending = false
  const gate = createDeferred()
  const d1 = createInterceptedD1(baseD1, (sql, bound) => {
    if (sql.includes("community_server_member") && !sql.includes("community_channel")) {
      return wrapBound(bound, async () => {
        memberStarted = true
        await gate.promise
      })
    }
    if (sql.includes("community_channel")) {
      return wrapBound(bound, () => {
        if (memberStarted) channelsStartedWhileMemberPending = true
      })
    }
    return undefined
  })
  return { d1, release: gate.resolve, hasChannelsStarted: () => channelsStartedWhileMemberPending }
}

describe("scope room coordination", () => {
  it("routes auth presence and channel typing through O(1) scope rooms with a single batched presence snapshot", async () => {
    const db = createSeededDb(1200)
    for (let i = 1; i <= 5; i++) seedFriendship(db, `fr-${i}`, "user-0", `user-${i}`)

    const { fetchedTargets, userDeliveries, createUserDo, clear } = createScopeRoomHarness(db, {
      onlineUserIds: new Set(["user:user-1", "user:user-2", "user:user-3"]),
    })

    const { doInst: durable } = createUserDo()
    const ws = createUnauthUserSocket()
    await sendAuthAndFlush(durable, ws)

    expect(countPath(fetchedTargets, "/room/presence-change", "room:server:srv-1")).toBe(1)
    expect(countPath(fetchedTargets, "/check-user-online")).toBe(5)
    expect(countPath(fetchedTargets, "/community-broadcast")).toBe(5)
    expect(fetchedTargets.length).toBeLessThan(20)

    const sentFrames = readSentFrames(ws)
    const snapshotFrames = sentFrames.filter((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
    expect(snapshotFrames).toHaveLength(1)
    expect(snapshotFrames[0]!.onlineUserIds?.sort()).toEqual(["user-1", "user-2", "user-3"])
    expect(sentFrames.filter((f) => f.type === WS_EVENTS.PRESENCE_UPDATE)).toHaveLength(0)

    const viewerWs = createViewerSocket("user-9", { sessionValidUntil: Date.now() + 60_000 })
    await sendFocus(durable, viewerWs, "srv-1", ["ch-1"])
    await flush()

    clear()
    await sendUserFrame(durable, ws, {
      type: WS_EVENTS.TYPING_START,
      channelId: "ch-1",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    })
    await flush()

    expect(countPath(fetchedTargets, "/room/typing", "room:channel:ch-1")).toBe(1)
    expect(userDeliveries.map((d) => d.target)).toEqual(["user:user-9"])
    expect(userDeliveries[0]!.body).toMatchObject({
      type: WS_EVENTS.TYPING_START,
      channelId: "ch-1",
      userId: "user-0",
    })
  })

  it("persists active viewers and online users across DO eviction and renews TTL past 30m on connection.ping", async () => {
    const db = createSeededDb(2)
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
      const viewerWs = createViewerSocket("user-1", { sessionValidUntil: nowMs + 60 * 60_000, focusRenewedAt: nowMs })

      await sendFocus(userDo, viewerWs, "srv-1", ["ch-1"])
      await postPresence(makePersistedRoomDo("room:server:srv-1"), { userId: "user-1", online: true })

      userDeliveries.length = 0
      await postTyping(makePersistedRoomDo("room:channel:ch-1"), "ch-1", "user-0")
      expect(userDeliveries.map((d) => d.target)).toEqual(["user:user-1"])

      nowMs += 12 * 60_000
      await sendPing(userDo, viewerWs, "n-1")
      await flush()

      nowMs += 23 * 60_000
      userDeliveries.length = 0
      await postTyping(makePersistedRoomDo("room:channel:ch-1"), "ch-1", "user-0")
      expect(userDeliveries.map((d) => d.target)).toEqual(["user:user-1"])

      await expectRoomJson(
        postFocus(makePersistedRoomDo("room:server:srv-1"), "user-2", { includeSnapshot: true }),
        { ok: true, onlineUserIds: ["user-1"] },
      )
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("relays to 500 room viewers and 500 friends within <= 400 subrequests per hop and bounded server fan-out concurrency", async () => {
    const db = createSeededDb(500)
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
    for (let i = 1; i <= 500; i++) insertFriend.run(`fr-big-${i}`, `user-${i}`, now, now)
    for (let s = 2; s <= 85; s++) {
      insertServer.run(`srv-${s}`, `Srv${s}`, now)
      insertMember.run(`mem-s-${s}`, `srv-${s}`, now)
    }
    db.sqlite.exec("COMMIT")

    const deliveredViewers = new Set<string>()
    const subrequestsByCaller = new Map<string, number>()
    let activeServerFetches = 0
    let maxConcurrentServerFetches = 0

    const makeEnvForCaller = createRelayRoomEnv(subrequestsByCaller, (targetId) => {
      deliveredViewers.add(targetId)
    }, {
      db: db.d1,
      onRequest: async (_callerId, targetId, req) => {
        if (targetId.startsWith("room:server:")) {
          activeServerFetches += 1
          maxConcurrentServerFetches = Math.max(maxConcurrentServerFetches, activeServerFetches)
          await Promise.resolve()
          activeServerFetches -= 1
          return Response.json({ ok: true, notified: 0 })
        }
        if (new URL(req.url).pathname === "/check-user-online") return Response.json({ online: true })
        return undefined
      },
    })

    const { room: channelRoom } = makeRoom(makeEnvForCaller("room:channel:ch-500"))
    for (let i = 1; i <= 500; i++) await postFocus(channelRoom, `user-${i}`)
    await expectRoomJson(postTyping(channelRoom, "ch-500", "user-0"), { ok: true, notified: 500 })
    expect(deliveredViewers.size).toBe(500)
    expect(subrequestsByCaller.get("room:channel:ch-500")).toBe(400)
    expect(subrequestsByCaller.get("room:relay:broadcast:1")).toBe(101)

    subrequestsByCaller.clear()
    deliveredViewers.clear()
    const userDo = new WebSocketDurableObject(createMockCtx().ctx, makeEnvForCaller("user:user-0"))
    const ws = createUnauthUserSocket()
    await sendAuthAndFlush(userDo, ws)

    expect(maxConcurrentServerFetches).toBeLessThanOrEqual(40)
    expect(deliveredViewers.size).toBe(500)
    expect(readPresenceSnapshot(ws)?.onlineUserIds).toHaveLength(500)
    expect(subrequestsByCaller.get("room:relay:broadcast:1")).toBe(101)
    expect(subrequestsByCaller.get("room:relay:presence:1")).toBe(101)
  })

  it("includes unfriended DM peers (and excludes blocked peers) in presence snapshots and live updates", async () => {
    const db = createSeededDb(2)
    db.sqlite.exec("BEGIN")
    seedDm(db, "dm-1", ["user-0", "user-1"])
    seedDm(db, "dm-blocked", ["user-0", "user-2"])
    seedFriendship(db, "fr-block", "user-0", "user-2", "blocked")
    db.sqlite.exec("COMMIT")

    const { userDeliveries, createUserDo } = createScopeRoomHarness(db, {
      stubRooms: true,
      onlineUserIds: new Set(["user:user-1", "user:user-2"]),
    })
    const { doInst: userDo } = createUserDo()
    const ws = createUnauthUserSocket()
    await sendAuthAndFlush(userDo, ws)

    expect(readPresenceSnapshot(ws)?.onlineUserIds).toEqual(["user-1"])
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
    const { env } = createScopeRoomHarness()
    const { backing, storage, room: roomDo } = makeRoom(env, {
      backing: new Map<string, unknown>([
        ["scope-room:active-viewers", { "user-1": nowMs }],
        ["scope-room:online-users", { "user-1": nowMs, "user-2": nowMs }],
      ]),
      onGet: (key, map) => {
        if (failGet) throw new Error("transient storage failure")
        return map.get(key)
      },
    })

    expect((await postFocus(roomDo, "user-3", { includeSnapshot: true })).status).toBe(503)
    expect(storage.put).not.toHaveBeenCalled()
    expect(backing.get("scope-room:active-viewers")).toEqual({ "user-1": nowMs })
    expect(backing.get("scope-room:online-users")).toEqual({ "user-1": nowMs, "user-2": nowMs })

    failGet = false
    const recoveredFocus = await postFocus(roomDo, "user-3", { includeSnapshot: true })
    expect(recoveredFocus.status).toBe(200)
    const body = await recoveredFocus.json() as { ok: boolean; onlineUserIds?: string[] }
    expect(body.ok).toBe(true)
    expect(body.onlineUserIds?.sort()).toEqual(["user-1", "user-2"])
    expect(Object.keys(backing.get("scope-room:active-viewers") as Record<string, number>).sort()).toEqual([
      "user-1",
      "user-3",
    ])
  })

  it("renews focused channel and server rooms across 10m connection.ping so typing and server broadcasts continue past 30m", async () => {
    const startMs = Date.UTC(2026, 11, 7, 12, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
      const db = createSeededDb(4)
      const { roomInstances, createUserDo } = createScopeRoomHarness(db)
      const { doInst: viewerDo, ws: viewerWs } = setupViewer(createUserDo, "user-0")

      await sendFocus(viewerDo, viewerWs, "srv-1", ["ch-1"])

      for (const minute of [10, 20, 30, 35]) {
        atMin(minute)
        if (minute <= 30) await sendPingAndTick(viewerDo, viewerWs, `ping-${minute}`)
      }

      viewerWs.send.mockClear()

      await expectRoomJson(postTyping(roomInstances.get("room:channel:ch-1")!, "ch-1"), { ok: true, notified: 1 })
      await expectRoomJson(
        postStatusBroadcast(roomInstances.get("room:server:srv-1")!, "user-1", "Working"),
        { ok: true, notified: 1 },
      )
      expectTypingAndStatus(viewerWs)
    })
  })

  it("keeps unchanged server room, split-view channel, and presence alive past 30m during frequent same-server channel switches and sub-10m jitter", async () => {
    const startMs = Date.UTC(2026, 11, 7, 13, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
      const db = createSeededDb(4)
      const nowIso = "2026-12-07T13:00:00.000Z"
      db.sqlite.prepare(
        "INSERT INTO community_channel (id, server_id, category_id, name, type, parent_channel_id, creator_id, created_at) VALUES ('ch-2', 'srv-1', NULL, 'ch-2', 'text', NULL, 'user-0', ?), ('ch-3', 'srv-1', NULL, 'ch-3', 'text', NULL, 'user-0', ?)",
      ).run(nowIso, nowIso)

      const { roomInstances, createUserDo } = createScopeRoomHarness(db)
      const { doInst: viewerDo, ws: viewerWs } = setupViewer(createUserDo, "user-0")

      vi.setSystemTime(startMs + 20_000)
      await sendFocus(viewerDo, viewerWs, "srv-1", ["ch-1", "ch-2"])
      await postPresence(roomInstances.get("room:server:srv-1")!, { userId: "user-0", online: true })

      const timelineEvents: Array<[number, "switch" | "ping", ("ch-2" | "ch-3")?]> = [
        [5 * 60_000, "switch", "ch-3"],
        [9 * 60_000 + 30_000, "ping"],
        [10 * 60_000, "switch", "ch-2"],
        [15 * 60_000, "switch", "ch-3"],
        [19 * 60_000, "ping"],
        [20 * 60_000, "switch", "ch-2"],
        [25 * 60_000, "switch", "ch-3"],
        [28 * 60_000 + 30_000, "ping"],
        [30 * 60_000, "switch", "ch-2"],
      ]
      for (const [ms, kind, channel] of timelineEvents) {
        vi.setSystemTime(startMs + ms)
        if (kind === "switch") {
          await sendFocus(viewerDo, viewerWs, "srv-1", ["ch-1", channel!])
        } else {
          await sendPingAndTick(viewerDo, viewerWs, `jitter-${ms}`)
          expect((viewerWs.deserializeAttachment() as { focusRenewedAt?: number }).focusRenewedAt).toBe(startMs + ms)
        }
      }

      atMin(50)
      viewerWs.send.mockClear()

      await expectRoomJson(postTyping(roomInstances.get("room:channel:ch-1")!, "ch-1"), { ok: true, notified: 1 })
      const serverRoom = roomInstances.get("room:server:srv-1")!
      await expectRoomJson(postStatusBroadcast(serverRoom, "user-1", "Active"), { ok: true, notified: 1 })
      await expectRoomJson(
        postFocus(serverRoom, "user-2", { includeSnapshot: true }),
        { ok: true, onlineUserIds: ["user-0"] },
      )
      expectTypingAndStatus(viewerWs)
    })
  })

  it("enforces 1:1 DM blocks in canDeliverCommunityContent, handleClientFocusSet, and friend.block focus eviction", async () => {
    const db = createSeededDb(3)
    const now = "2026-12-07T00:00:00.000Z"
    seedDm(db, "dm-0-1", ["user-0", "user-1"], now)

    const { createUserDo } = createScopeRoomHarness(db)
    const { doInst: viewerDo, ws: viewerWs } = setupViewer(createUserDo, "user-0")

    await sendFocus(viewerDo, viewerWs, null, ["dm-0-1"])
    expect((viewerWs._attachment as { focusedChannelIds?: string[] }).focusedChannelIds).toEqual(["dm-0-1"])

    seedFriendship(db, "blk-0-1", "user-0", "user-1", "blocked", now)
    expect((await postInternalEvent(viewerDo, "user-0", {
      type: WS_EVENTS.FRIEND_BLOCK,
      userId: "user-1",
      blockedByViewer: true,
    })).status).toBe(200)
    expect((viewerWs._attachment as { focusedChannelIds?: string[] }).focusedChannelIds).toEqual([])

    viewerWs.send.mockClear()
    await expectRoomJson(
      postInternalEvent(viewerDo, "user-0", { type: WS_EVENTS.TYPING_START, channelId: "dm-0-1", userId: "user-1" }),
      { sent: 0 },
    )
    expect(viewerWs.send).not.toHaveBeenCalled()

    await sendFocus(viewerDo, viewerWs, null, ["dm-0-1"])
    expect((viewerWs._attachment as { focusedChannelIds?: string[] }).focusedChannelIds).toEqual([])
  })

  it("evicts revoked focus on kick/channel removal and re-authorizes on 10m renewal so zero control events leak", async () => {
    const startMs = Date.UTC(2026, 11, 7, 13, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
      const db = createSeededDb(3)
      const { roomInstances, createUserDo } = createScopeRoomHarness(db)
      const { doInst: kickedDo, ws: kickedWs } = setupViewer(createUserDo, "user-1")
      const serverRoom = roomInstances.get("room:server:srv-1")
      const controlEvents = [
        { type: WS_EVENTS.STATUS_UPDATE, userId: "user-0", statusEmoji: "⚡", statusText: "Busy" },
        {
          type: WS_EVENTS.PROFILE_UPDATE,
          userId: "user-0",
          name: "Renamed",
          discriminator: "0000",
          aboutMe: "Bio",
          bannerColor: null,
          kind: "human",
          ownerUserId: null,
        },
        { type: WS_EVENTS.IDENTITY_UPDATE, userId: "user-0", avatar: "new-av", avatarVersion: 2 },
      ]
      const sendControlBurst = async (room: WsDoInstance, online: boolean) => {
        await postPresence(room, { userId: "user-0", online })
        for (const event of controlEvents) await postRoom(room, "/room/server-broadcast", { userId: "user-0", event })
      }

      await sendFocus(kickedDo, kickedWs, "srv-1", ["ch-1"])
      expectFocusAttachment(kickedWs, "srv-1", ["ch-1"])

      db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-1'").run()
      await postInternalEvent(kickedDo, "user-1", { type: WS_EVENTS.MEMBER_LEAVE, serverId: "srv-1", userId: "user-1" })
      expectFocusAttachment(kickedWs, null, [])

      kickedWs.send.mockClear()
      const activeServerRoom = serverRoom ?? roomInstances.get("room:server:srv-1")!
      await sendControlBurst(activeServerRoom, true)
      expect(kickedWs.send).not.toHaveBeenCalled()

      const { doInst: staleDo, ws: staleWs } = setupViewer(createUserDo, "user-2")
      await sendFocus(staleDo, staleWs, "srv-1", ["ch-1"])

      db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-2'").run()
      atMin(10)
      await sendPingAndTick(staleDo, staleWs, "renew-reauth")
      expectFocusAttachment(staleWs, null, [])

      staleWs.send.mockClear()
      await sendControlBurst(activeServerRoom, false)
      expect(staleWs.send).not.toHaveBeenCalled()
    })
  })

  it("handles /room/online-users cold-start hydration, 503 fail-closed storage errors, and alarm TTL expiration broadcast", async () => {
    const startMs = Date.UTC(2026, 11, 13, 10, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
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
      await postPresence(makeRoomDo(), { userId: "user-1", online: true })
      await postFocus(makeRoomDo(), "user-2", { markOnline: true })
      expect(store.alarmAt).toBe(startMs + 30 * 60_000)

      // Cold-start instance recovers onlineUsers from ctx.storage via /room/online-users.
      await expectRoomJson(
        postRoom(makeRoomDo(), "/room/online-users"),
        { ok: true, onlineUserIds: ["user-1", "user-2"] },
      )

      // Storage failure fails closed with 503 instead of returning empty (false-offline).
      failGet = true
      expect((await postRoom(makeRoomDo(), "/room/online-users")).status).toBe(503)
      failGet = false

      // Renew user-2 at t = 15m; user-1 crashes abnormally and never renews.
      atMin(15)
      await postFocus(makeRoomDo(), "user-2", { markOnline: true })

      // Advance to user-1's exact 30m TTL boundary (t = 30m) and trigger DO alarm on a cold-started instance.
      // Verifies exact-boundary pruning (<= cutoff) with no spin loop: alarmAt must immediately advance to user-2's expiry.
      atMin(30)
      deliveredToViewers.length = 0
      await makeRoomDo().alarm()

      // User-1 is pruned and active viewer user-2 receives PRESENCE_UPDATE(offline) for user-1.
      await expectRoomOnline(makeRoomDo(), ["user-2"])
      expect(deliveredToViewers).toEqual([
        { target: "user:user-2", body: presenceEventMatcher("user-1", false) },
      ])
      expect(store.alarmAt).toBe(startMs + 45 * 60_000)

      // Advance to user-2's exact TTL boundary -> alarm sweeps everything and deletes the alarm.
      atMin(45)
      await makeRoomDo().alarm()
      await expectRoomOnline(makeRoomDo(), [])
      expect(store.alarmAt).toBeNull()
    })
  })

  it("skips stale offline broadcast when a user reconnects during alarm fan-out and caches empty hydration on non-room DO alarms", async () => {
    const startMs = Date.UTC(2026, 11, 13, 11, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
      // Part A: Non-room DO (empty storage) pays storage.get once on first alarm, then 0 on subsequent alarms.
      const { storage: emptyStorage, room: machineDo } = makeRoom()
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
      const alarmPutGate = createDeferred()
      const alarmPutStarted = createDeferred()

      const { env } = createScopeRoomHarness(undefined, {
        onFetch: async (id, req) => {
          delivered.push({ target: id, body: await req.clone().json() as Record<string, unknown> })
          return Response.json({ sent: 1 })
        },
      })
      const { room: roomDo } = makeRoom(env, {
        onPut: async (key, val, backing) => {
          backing.set(key, val)
          if (pauseAlarmPut && key === "scope-room:online-users") {
            pauseAlarmPut = false
            alarmPutStarted.resolve()
            await alarmPutGate.promise
          }
        },
      })

      await postPresence(roomDo, { userId: "user-1", online: true })
      await postPresence(roomDo, { userId: "user-2", online: true })
      atMin(15)
      await postFocus(roomDo, "user-3", { markOnline: true })

      atMin(30)
      delivered.length = 0
      pauseAlarmPut = true
      const alarmPromise = roomDo.alarm()
      await alarmPutStarted.promise

      const reconnectPromise = postPresence(roomDo, { userId: "user-2", online: true })
      alarmPutGate.resolve()
      await Promise.all([alarmPromise, reconnectPromise])

      // user-2 must NOT receive a stale offline broadcast after reconnecting, and must remain online!
      const offlineUsersBroadcast = delivered
        .flatMap((d) => unpackEvents(d.body as { events?: Array<Record<string, unknown>>; userId?: string }))
        .filter((ev) => ev.type === WS_EVENTS.PRESENCE_UPDATE && ev.online === false)
        .map((ev) => ev.userId)
      expect(offlineUsersBroadcast).toEqual(["user-1"])
      await expectRoomOnline(roomDo, ["user-2", "user-3"], true)
    })
  })

  it("prunes room:server presence on MEMBER_LEAVE/SERVER_DELETE even with 0 open sockets, and serializes focus/renewal races against disconnect", async () => {
    const startMs = Date.UTC(2026, 11, 13, 12, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
      const db = createSeededDb(3)
      let deferFocusRpc = false
      const focusRpcStarted = createDeferred()
      const focusRpcGate = createDeferred()

      const { env, getRoom, createUserDo } = createScopeRoomHarness(db, {
        onFetch: async (id, _request, url) => {
          if (deferFocusRpc && id === "room:server:srv-1" && url.pathname === "/room/focus") {
            deferFocusRpc = false
            focusRpcStarted.resolve()
            await focusRpcGate.promise
          }
          return undefined
        },
      })
      const srv1 = () => getRoom("room:server:srv-1")

      // 1. Offline / bot user with 0 open sockets is still removed from room:server on MEMBER_LEAVE and SERVER_DELETE.
      await postPresence(srv1(), { userId: "user-1", online: true })
      await postPresence(srv1(), { userId: "user-2", online: true })
      await postInternalEvent(createUserDo().doInst, "user-1", {
        type: WS_EVENTS.MEMBER_LEAVE,
        serverId: "srv-1",
        userId: "user-1",
      })
      await expectRoomOnline(srv1(), ["user-2"])

      await postInternalEvent(createUserDo().doInst, "user-2", { type: WS_EVENTS.SERVER_DELETE, serverId: "srv-1" })
      await expectRoomOnline(srv1(), [])

      // 2. In-flight handleClientFocusSet (markOnline: true) racing webSocketClose must finish offline.
      const { doInst: raceDo, webSockets } = createUserDo()
      const ws = createViewerSocket("user-0")
      webSockets.push(ws)
      deferFocusRpc = true
      const focusPromise = sendFocus(raceDo, ws, "srv-1", ["ch-1"])
      await focusRpcStarted.promise
      const closePromise = raceDo.webSocketClose(ws as unknown as WebSocket, 1000, "closed", true)
      focusRpcGate.resolve()
      await Promise.all([focusPromise, closePromise])
      await expectRoomOnline(srv1(), [])

      const createCustomD1UserDo = (d1: D1Database, sock: ReturnType<typeof createUserSocket>) => {
        const { ctx, webSockets: sockets } = createMockCtx()
        sockets.push(sock)
        return new WebSocketDurableObject(ctx, { ...env, DB: d1 } as unknown as Env)
      }

      // 3. Stale connection.ping renewal racing webSocketClose must NOT resurrect the closed user.
      let deferServerList = false
      const serverListStarted = createDeferred()
      const serverListGate = createDeferred()
      const wrappedD1 = createInterceptedD1(db.d1, (sql, bound) => {
        if (!deferServerList || !sql.includes("community_server_member") || !sql.includes("server_id")) return undefined
        return wrapBound(bound, async () => {
          if (deferServerList) {
            deferServerList = false
            serverListStarted.resolve()
            await serverListGate.promise
          }
        })
      })
      const renewWs = createViewerSocket("user-0")
      const renewDo = createCustomD1UserDo(wrappedD1, renewWs)
      atMin(10)
      deferServerList = true
      const pingPromise = sendPing(renewDo, renewWs, "race-renew")
      await serverListStarted.promise
      const renewClosePromise = renewDo.webSocketClose(renewWs as unknown as WebSocket, 1000, "closed", true)
      serverListGate.resolve()
      await Promise.all([pingPromise, renewClosePromise])
      await vi.advanceTimersByTimeAsync(10)
      await expectRoomOnline(srv1(), [])

      // 4. Transient D1 failure in listDirectPresencePeerIds does not block server room presence,
      // and transient D1 failure in listServerIdsForUser during renewal resets focusRenewedAt to 0.
      let failFriendsQuery = true
      let failServerListQuery = false
      const busy = async () => { throw new Error("D1_ERROR: SQLITE_BUSY") }
      const flakyD1 = createInterceptedD1(db.d1, (sql) => {
        const shouldFail = (failFriendsQuery && sql.includes("community_friendship"))
          || (failServerListQuery && sql.includes("community_server_member"))
        return shouldFail ? { all: busy, first: busy, run: busy, raw: busy } : undefined
      })
      const flakyWs = createUnauthUserSocket()
      const flakyDo = createCustomD1UserDo(flakyD1, flakyWs)

      await sendAuth(flakyDo, flakyWs)
      await vi.advanceTimersByTimeAsync(2_000)
      await expectRoomOnline(srv1(), ["user-0"])

      failFriendsQuery = false
      failServerListQuery = true
      atMin(25)
      await sendPing(flakyDo, flakyWs, "flaky-renew")
      await vi.advanceTimersByTimeAsync(1_000)
      expect((flakyWs.deserializeAttachment() as { focusRenewedAt?: number }).focusRenewedAt).toBe(0)
    })
  })

  it("clears presence on session revocation & webSocketError, serializes multi-tab races, and syncs cross-server join/leave", async () => {
    const db = createSeededDb(3)
    const nowIso = "2026-12-13T10:00:00.000Z"
    db.sqlite.prepare(
      "INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) "
        + "VALUES ('srv-2', 'Srv2', '0002', '', 'user-0', ?)",
    ).run(nowIso)

    const { getRoom, createUserDo } = createScopeRoomHarness(db)
    const expectSrv = (serverId: string, expected: string[]) =>
      expectRoomOnline(getRoom(`room:server:${serverId}`), expected)
    const { doInst: userDo, webSockets } = createUserDo()

    const tab1 = await connectTab(userDo, webSockets)
    await expectSrv("srv-1", ["user-0"])

    db.sqlite.prepare(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) "
        + "VALUES ('m-s2', 'srv-2', 'user-0', 'member', ?)",
    ).run(nowIso)
    await postInternalEvent(userDo, "user-0", {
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
    })
    await expectSrv("srv-2", ["user-0"])

    db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-0'").run()
    await postInternalEvent(userDo, "user-0", { type: WS_EVENTS.MEMBER_LEAVE, serverId: "srv-1", userId: "user-0" })
    await expectSrv("srv-1", [])
    await expectSrv("srv-2", ["user-0"])

    const tab2 = await connectTab(userDo, webSockets)
    await userDo.webSocketClose(tab1 as unknown as WebSocket, 1000, "closed", true)
    await expectSrv("srv-2", ["user-0"])

    await userDo.webSocketError(tab2 as unknown as WebSocket, new Error("network reset"))
    await expectSrv("srv-2", [])

    webSockets.length = 0
    const tab3 = await connectTab(userDo, webSockets)
    await expectSrv("srv-2", ["user-0"])

    db.sqlite.prepare("DELETE FROM session WHERE userId = 'user-0'").run()
    tab3.serializeAttachment({ ...(tab3.deserializeAttachment() as Record<string, unknown>), sessionValidUntil: 0 })
    await userDo.fetch(new Request("http://internal/check-user-online?userId=user-0"))
    await expectSrv("srv-2", [])
  })

  it("broadcasts online:true when presence-renew or focus(markOnline) resurrects a user after 30m alarm eviction, and restores immediately when Tab 2 opens while Tab 1 was idle >30m", async () => {
    const startMs = Date.UTC(2026, 11, 13, 14, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
      const db = createSeededDb(3)
      const { getRoom, userDeliveries: deliveredToViewers, createUserDo } = createScopeRoomHarness(db)
      const room = getRoom("room:server:srv-1")
      const readServerOnline = () => readRoomOnline(room)

      const expectUser2Delivery = (userId: string, online: boolean) =>
        expect(deliveredToViewers).toEqual([{ target: "user:user-2", body: presenceEventMatcher(userId, online) }])

      await postPresence(room, { userId: "user-1", online: true })
      atMin(15)
      await postFocus(room, "user-2", { markOnline: true })

      // Alarm evicts user-1 at t = 30m -> user-2 receives online:false.
      atMin(30)
      deliveredToViewers.length = 0
      await room.alarm()
      await expectRoomOnline(room, ["user-2"])
      expectUser2Delivery("user-1", false)

      // user-1's live socket resumes and sends /room/presence-renew -> must broadcast online:true to user-2.
      deliveredToViewers.length = 0
      await postRoom(room, "/room/presence-renew", { userId: "user-1" })
      await expectRoomOnline(room, ["user-1", "user-2"], true)
      expectUser2Delivery("user-1", true)

      // Renewing an ALREADY-online user must NOT spam duplicate online:true broadcasts.
      deliveredToViewers.length = 0
      await postRoom(room, "/room/presence-renew", { userId: "user-1" })
      expect(deliveredToViewers).toEqual([])

      // Focus with markOnline:true for an absent user also broadcasts online:true to other viewers.
      deliveredToViewers.length = 0
      await postFocus(room, "user-0", { markOnline: true })
      expectUser2Delivery("user-0", true)

      const { doInst: userDo, webSockets } = createUserDo()
      atMin(31)
      await connectTab(userDo, webSockets, 10)
      expect(await readServerOnline()).toContain("user-0")

      atMin(46)
      await postFocus(room, "user-2", { markOnline: true })

      atMin(62)
      await room.alarm()
      expect(await readServerOnline()).not.toContain("user-0")

      deliveredToViewers.length = 0
      await connectTab(userDo, webSockets, 10)
      expect(await readServerOnline()).toContain("user-0")
      expect(deliveredToViewers).toContainEqual({
        target: "user:user-2",
        body: presenceEventMatcher("user-0", true),
      })
    })
  })

  it("A7: /room/presence-renew batches { userIds } in 1 RPC and stays backward-compatible with { userId }", async () => {
    const db = createSeededDb(4)
    const { env: roomEnv, userDeliveries: delivered } = createScopeRoomHarness(db)
    const { room } = makeRoom(roomEnv)

    await postFocus(room, "user-3")
    delivered.length = 0

    await expectRoomJson(
      postRoom(room, "/room/presence-renew", { userIds: ["user-1", "user-2", "user-1"] }),
      { ok: true },
    )
    expect(delivered.filter((d) => d.target === "user:user-3")).toHaveLength(2)

    delivered.length = 0
    await expectRoomJson(postRoom(room, "/room/presence-renew", { userIds: ["user-1", "user-2"] }), { ok: true })
    expect(delivered).toHaveLength(0)

    await expectRoomJson(postRoom(room, "/room/presence-renew", { userId: "user-0" }), { ok: true })
    expect(delivered.filter((d) => d.target === "user:user-3")).toHaveLength(1)
    expect((await readRoomOnline(room)).sort()).toEqual(["user-0", "user-1", "user-2"])
  })

  it("re-arms DO alarm after an early alarm fire when targetMs matches the previously scheduled alarm", async () => {
    const startMs = Date.UTC(2026, 11, 16, 12, 0, 0)
    await withFakeTime(startMs, async () => {
      const setAlarmCalls: number[] = []
      const store = makeRoom(undefined, { onSetAlarm: (ms) => { setAlarmCalls.push(ms) } })

      expect((await postFocus(store.room, "user-1", { markOnline: false })).status).toBe(200)
      expect(store.alarmAt).toBe(startMs + 30 * 60_000)
      expect(setAlarmCalls).toEqual([startMs + 30 * 60_000])

      // Simulate Cloudflare DO runtime clearing the alarm upon early/spurious wake before alarm() runs.
      store.alarmAt = null
      await store.room.alarm()

      expect(store.alarmAt).toBe(startMs + 30 * 60_000)
      expect(setAlarmCalls).toEqual([startMs + 30 * 60_000, startMs + 30 * 60_000])
    })
  })

  it("does not skip deleteAlarm when hydration getAlarm() threw transiently and the room later empties", async () => {
    const startMs = Date.UTC(2026, 11, 16, 12, 5, 0)
    await withFakeTime(startMs, async () => {
      let failFirstGetAlarm = true
      const store = makeRoom(undefined, {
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

      // Unfocusing the only viewer hydrates (with transient getAlarm throw) and empties the room.
      expect((await postFocus(store.room, "user-1", { active: false })).status).toBe(200)
      expect(store.storage.deleteAlarm).toHaveBeenCalledTimes(1)
      expect(store.alarmAt).toBeNull()
    })
  })

  it("coalesces concurrent /room/focus writes durably and fans out 1,200 viewers in parallel within <= 400 subrequests per DO", async () => {
    let putCalls = 0
    const { backing, room } = makeRoom(undefined, {
      onPut: async (key, val, map) => {
        putCalls += 1
        await new Promise((r) => setTimeout(r, 2))
        map.set(key, val)
      },
    })

    const concurrentFocus = await Promise.all(
      makeIds("user", 20, 0).map((id) => postFocus(room, id, { markOnline: true })),
    )
    expect(concurrentFocus.every((r) => r.status === 200)).toBe(true)
    expect(Object.keys((backing.get("scope-room:active-viewers") as Record<string, number>) ?? {})).toHaveLength(20)
    expect(Object.keys((backing.get("scope-room:online-users") as Record<string, number>) ?? {})).toHaveLength(20)
    expect(putCalls).toBeLessThanOrEqual(6)

    const delivered = new Set<string>()
    const subrequestsByCaller = new Map<string, number>()
    const makeEnv = createRelayRoomEnv(subrequestsByCaller, (targetId) => { delivered.add(targetId) })
    const { room: bigRoom } = createSeededRoom(
      [["scope-room:active-viewers", seedTimestampMap(makeIds("user", 1200))]],
      makeEnv("room:channel:big"),
    )
    await expectRoomJson(postTyping(bigRoom, "big", "user-0"), { ok: true, notified: 1200 })
    expect(delivered.size).toBe(1200)
    expectSubrequestsAtMost(subrequestsByCaller, 400)
  })

  it("bounds group-commit latency per caller without starving earlier requests behind continuous writes", async () => {
    const putGates: Array<() => void> = []
    const { backing, room } = makeRoom(undefined, {
      onPut: (key, val, map) => new Promise<void>((resolve) => {
        putGates.push(() => {
          map.set(key, val)
          resolve()
        })
      }),
    })
    const trackFocus = (userId: string, onDone: () => void) =>
      postFocus(room, userId, { markOnline: false }).then((r) => {
        onDone()
        return r
      })

    let req1Done = false
    const p1 = trackFocus("user-1", () => { req1Done = true })
    await vi.waitFor(() => expect(putGates.length).toBe(1))

    let wave2Done = 0
    const wave2 = ["user-2", "user-3", "user-4"].map((id) => trackFocus(id, () => { wave2Done += 1 }))
    await new Promise((r) => setTimeout(r, 10))

    putGates[0]!()
    await vi.waitFor(() => expect(putGates.length).toBe(2))
    await vi.waitFor(() => expect(req1Done).toBe(true))
    expect(wave2Done).toBe(0)

    let req5Done = false
    const p5 = trackFocus("user-5", () => { req5Done = true })
    await new Promise((r) => setTimeout(r, 10))

    putGates[1]!()
    await vi.waitFor(() => expect(putGates.length).toBe(3))
    await vi.waitFor(() => expect(wave2Done).toBe(3))
    expect(req5Done).toBe(false)

    putGates[2]!()
    expect((await Promise.all([p1, ...wave2, p5])).every((r) => r.status === 200)).toBe(true)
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
    const store1 = makeRoom(undefined, { onSetAlarm: () => { setAlarmCalls += 1 } })
    expect((await postFocus(store1.room, "user-1", { markOnline: false })).status).toBe(200)
    expect(store1.alarmAt).not.toBeNull()
    const initialAlarm = store1.alarmAt!
    expect(setAlarmCalls).toBe(1)

    // Cold hydration where getAlarm failed transiently + in-flight flush capturing stale pre-fire alarm.
    setAlarmCalls = 0
    getAlarmCalls = 0
    let failFirstGetAlarm = true
    const store2 = makeRoom(undefined, {
      backing: new Map<string, unknown>([["scope-room:active-viewers", { "user-1": initialAlarm - 30 * 60 * 1000 }]]),
      initialAlarm,
      onGetAlarm: (current) => {
        getAlarmCalls += 1
        if (failFirstGetAlarm) {
          failFirstGetAlarm = false
          return Promise.reject(new Error("transient getAlarm error during hydration"))
        }
        if (holdNextGetAlarm) {
          holdNextGetAlarm = false
          const snapshot = capturedStaleAlarm
          return new Promise<number | null>((resolve) => { releaseStaleGetAlarm = () => resolve(snapshot) })
        }
        return current()
      },
      onSetAlarm: () => { setAlarmCalls += 1 },
    })

    capturedStaleAlarm = initialAlarm
    holdNextGetAlarm = true
    const inFlightFocus = postFocus(store2.room, "user-2", { markOnline: false })
    await vi.waitFor(() => expect(releaseStaleGetAlarm).not.toBeNull())

    store2.alarmAt = null
    const alarmPromise = store2.room.alarm()
    await Promise.resolve()
    await Promise.resolve()

    releaseStaleGetAlarm!()
    const [focusRes] = await Promise.all([inFlightFocus, alarmPromise])
    expect(focusRes.status).toBe(200)
    expect(getAlarmCalls).toBeGreaterThanOrEqual(3)
    expect(setAlarmCalls).toBeGreaterThanOrEqual(1)
    expect(store2.alarmAt).not.toBeNull()
  })

  it("batches /room/presence-change with userIds[] in a single storage flush and rejects malformed entries", async () => {
    const { env, userDeliveries } = createScopeRoomHarness()
    const { storage, room } = makeRoom(env)

    await postFocus(room, "viewer-1", { markOnline: false })
    storage.put.mockClear()
    userDeliveries.length = 0

    await expectRoomJson(postPresence(room, { userIds: ["bot-1", "bot-2", "bot-3", "bot-1"], online: true }), {
      ok: true,
      notified: 3,
    })
    expect(storage.put).toHaveBeenCalledTimes(1)
    await expectRoomOnline(room, ["bot-1", "bot-2", "bot-3"], true)
    expect(userDeliveries.map((d) => d.body.userId).sort()).toEqual(["bot-1", "bot-2", "bot-3"])
    expect((await postPresence(room, { userIds: ["bot-1", ""], online: true })).status).toBe(400)
  })

  it("keeps multi-bot /room/presence-change strictly within <= 400 subrequests per DO invocation via relay hops", async () => {
    const delivered: Array<{ viewer: string; userId: string; online: boolean }> = []
    const subrequestsByCaller = new Map<string, number>()
    const relayInstances = new Map<string, WsDoInstance>()
    let activeFetches = 0
    let peakFetches = 0
    const makeEnv = createRelayRoomEnv(
      subrequestsByCaller,
      (targetId, userId, ev) => {
        delivered.push({ viewer: targetId, userId, online: Boolean(ev.online) })
      },
      {
        relayRooms: relayInstances,
        onFetchStart: (callerId) => {
          if (callerId === "room:server:big") {
            activeFetches += 1
            peakFetches = Math.max(peakFetches, activeFetches)
          }
        },
        onFetchEnd: (callerId) => {
          if (callerId === "room:server:big") activeFetches -= 1
        },
      },
    )

    const { room } = createSeededRoom(
      [["scope-room:active-viewers", seedTimestampMap(makeIds("viewer", 100))]],
      makeEnv("room:server:big"),
    )

    await expectRoomJson(
      postPresence(room, { userIds: makeIds("bot", 10, 0), online: true }),
      { ok: true, notified: 1000 },
    )
    expect(delivered).toHaveLength(1000)
    expect(peakFetches).toBeLessThanOrEqual(40)
    expect(subrequestsByCaller.get("room:server:big")).toBe(100)
    expect(relayInstances.size).toBe(0)
    expectSubrequestsAtMost(subrequestsByCaller, 400)
  })

  it("stays <= 399 subrequests per DO with >400 viewers and enforces exact self-exclusion across multi-chunk batches", async () => {
    const bigDelivered: Array<{ viewer: string; userId: string }> = []
    const bigSubrequests = new Map<string, number>()
    const makeBigEnv = createRelayRoomEnv(bigSubrequests, (targetId, userId) => {
      bigDelivered.push({ viewer: targetId, userId })
    })
    const now = Date.now()
    const { room: bigRoom } = createSeededRoom(
      [["scope-room:active-viewers", seedTimestampMap(makeIds("viewer", 500), now)]],
      makeBigEnv("room:server:huge"),
    )
    await expectRoomJson(
      postPresence(bigRoom, { userIds: ["bot-1", "bot-2", "bot-3", "bot-4", "bot-5"], online: true }),
      { ok: true, notified: 2500 },
    )
    expect(bigDelivered).toHaveLength(2500)
    expectSubrequestsAtMost(bigSubrequests, 399)

    // 200 self-viewers + 100 non-self viewers (each viewer needs 2 batch chunks): strictly <= 399 subrequests/DO
    const receivedByViewer = new Map<string, Set<string>>()
    const selfSubrequests = new Map<string, number>()
    const makeSelfEnv = createRelayRoomEnv(selfSubrequests, (targetId, userId) => {
      const viewerKey = targetId.replace(/^user:/, "")
      expect(userId).not.toBe(viewerKey)
      addToSetMap(receivedByViewer, viewerKey, userId)
    })
    const botIds = makeIds("bot", 200, 0)
    const nonSelfViewers = makeIds("viewer", 100, 0)
    const { room: selfRoom } = createSeededRoom(
      [["scope-room:active-viewers", seedTimestampMap([...botIds, ...nonSelfViewers], now)]],
      makeSelfEnv("room:server:self-cap"),
    )
    await expectRoomJson(postPresence(selfRoom, { userIds: botIds, online: true }), {
      ok: true,
      notified: 200 * 199 + 100 * 200,
    })
    expect(receivedByViewer.size).toBe(300)
    for (const botId of botIds) {
      const seen = receivedByViewer.get(botId)
      expect(seen?.size).toBe(199)
      expect(seen?.has(botId)).toBe(false)
    }
    for (const viewerId of nonSelfViewers) expect(receivedByViewer.get(viewerId)?.size).toBe(200)
    expectSubrequestsAtMost(selfSubrequests, 399)
  })

  it("gates notified on resp.ok and rejects invalid /room/relay-broadcast batch payloads", async () => {
    const env500 = makeWsDoEnv(async () => new Response("err", { status: 500 }))
    const { room: room500 } = createSeededRoom([["scope-room:active-viewers", { "viewer-1": Date.now() }]], env500)
    await expectRoomJson(
      postPresence(room500, { userIds: ["bot-1", "bot-2"], online: true }),
      { ok: true, notified: 0 },
    )

    const { room: relayRoom } = makeRoom(env500)
    const tooManyPayloads = makeIds("bot", 201, 0).map((userId) => ({
      type: WS_EVENTS.PRESENCE_UPDATE,
      userId,
      online: true,
    }))
    for (const payloads of [[], [{ bad: true }], tooManyPayloads]) {
      const res = await postRoom(relayRoom, "/room/relay-broadcast", { recipients: ["viewer-1"], payloads, hop: 1 })
      expect(res.status).toBe(400)
    }
  })

  it("batches ScopeRoom 30m presence expiry alarm into 1xV RPCs, preserves 1-user parity, and re-checks live reconnects across >200 chunks", async () => {
    const startMs = Date.UTC(2026, 11, 24, 5, 0, 0)
    await withFakeTime(startMs, async (atMin) => {
      // 1. Multi-user expiry (12 expired users, 3 viewers) -> 3 /community-broadcast-batch RPCs (1xV)
      const { env, fetchedTargets, userDeliveries, clear } = createScopeRoomHarness()
      const { room } = makeRoom(env)
      const triggerAlarmAt = async (offsetMin: number) => {
        atMin(offsetMin)
        clear()
        await room.alarm()
      }

      const expectBroadcastPaths = (batch: number, single: number) => {
        expect(countPath(fetchedTargets, "/community-broadcast-batch")).toBe(batch)
        expect(countPath(fetchedTargets, "/community-broadcast")).toBe(single)
      }

      const expiredIds = makeIds("expired", 12)
      await postPresence(room, { userIds: expiredIds, online: true })
      atMin(15)
      for (const viewerId of ["viewer-1", "viewer-2", "viewer-3"]) {
        await postFocus(room, viewerId, { markOnline: true })
      }

      await triggerAlarmAt(30)
      expectBroadcastPaths(3, 0)
      expect(userDeliveries).toHaveLength(36)
      for (const viewerId of ["viewer-1", "viewer-2", "viewer-3"]) {
        const offlineForViewer = userDeliveries
          .filter((d) => d.target === `user:${viewerId}` && d.body.online === false)
          .map((d) => d.body.userId)
          .sort()
        expect(offlineForViewer).toEqual([...expiredIds].sort())
      }

      // 2. Single-user expiry stays on /community-broadcast (0 batch overhead)
      atMin(45)
      await postPresence(room, { userId: "solo-1", online: true })
      atMin(60)
      await postFocus(room, "viewer-1", { markOnline: true })
      await triggerAlarmAt(75)
      expectBroadcastPaths(0, 1)
      expect(userDeliveries).toEqual([
        { target: "user:viewer-1", body: presenceEventMatcher("solo-1", false) },
      ])

      // 3. >200 expired users chunk safely and skip a chunk-2 user who reconnects while chunk-1 is in flight
      const chunkStartMs = startMs + 100 * 60_000
      atMin(100)
      const chunk1Gate = createDeferred()
      const chunk1Started = createDeferred()
      let fetchIndex = 0
      const deliveredOffline: string[] = []
      const { env: hugeEnv } = createScopeRoomHarness(undefined, {
        onFetch: async (_id, req) => {
          const events = unpackEvents(await req.clone().json() as {
            events?: Array<Record<string, unknown>>
            userId?: string
          })
          for (const ev of events) {
            if (ev.online === false) deliveredOffline.push(String(ev.userId))
          }
          fetchIndex += 1
          if (fetchIndex === 1) {
            chunk1Started.resolve()
            await chunk1Gate.promise
          }
          return Response.json({ sent: events.length })
        },
      })
      const { room: hugeRoom } = createSeededRoom(
        [
          ["scope-room:active-viewers", { "viewer-big": chunkStartMs + 15 * 60_000 }],
          ["scope-room:online-users", seedTimestampMap(makeIds("u", 205), chunkStartMs)],
        ],
        hugeEnv,
      )
      atMin(130)
      const hugeAlarmPromise = hugeRoom.alarm()
      await chunk1Started.promise
      // Reconnect u-203 (in chunk 2) while chunk 1 is paused on network I/O
      await postPresence(hugeRoom, { userId: "u-203", online: true })
      chunk1Gate.resolve()
      await hugeAlarmPromise

      expect(deliveredOffline).toHaveLength(204)
      expect(deliveredOffline).not.toContain("u-203")
      await expectRoomOnline(hugeRoom, ["u-203"])
    })
  })

  it("batches /room/server-broadcast { events } with self-exclusion and validates malformed batches", async () => {
    const { env, fetchedTargets, userDeliveries, clear } = createScopeRoomHarness()
    const { room } = makeRoom(env)
    const statusEvt = (userId: string) => ({
      type: WS_EVENTS.STATUS_UPDATE,
      userId,
      statusEmoji: null,
      statusText: null,
    })

    await postFocus(room, "viewer-1")
    await postFocus(room, "bot-1")
    clear()

    await expectRoomJson(
      postRoom(room, "/room/server-broadcast", { events: [statusEvt("bot-1"), statusEvt("bot-2")] }),
      { ok: true, notified: 3 },
    )
    expect(countPath(fetchedTargets, "/community-broadcast-batch")).toBe(1)
    expect(countPath(fetchedTargets, "/community-broadcast")).toBe(1)
    expect(userDeliveries.filter((d) => d.target === "user:viewer-1").map((d) => d.body.userId).sort()).toEqual([
      "bot-1",
      "bot-2",
    ])
    expect(userDeliveries.filter((d) => d.target === "user:bot-1").map((d) => d.body.userId)).toEqual(["bot-2"])

    expect((await postRoom(room, "/room/server-broadcast", { events: [] })).status).toBe(400)
    expect((await postRoom(room, "/room/server-broadcast", { events: [{ bad: true }] })).status).toBe(400)

    const { room: emptyRoom } = makeRoom(env)
    fetchedTargets.length = 0
    await expectRoomJson(
      postRoom(emptyRoom, "/room/server-broadcast", { events: [statusEvt("bot-1")] }),
      { ok: true, notified: 0 },
    )
    expect(fetchedTargets).toEqual([])
  })

  it("deduplicates direct-peer D1 queries on WS auth and runs focus/renew D1 checks in a single parallel wave", async () => {
    const db = createSeededDb(5)
    const now = "2026-12-24T05:00:00.000Z"
    seedFriendship(db, "fr-1", "user-0", "user-1", "accepted", now)
    seedDm(db, "dm-1", ["user-0", "user-2"], now)

    const { createUserDo, userDeliveries } = createScopeRoomHarness(db, {
      onlineUserIds: new Set(["user:user-1", "user:user-2"]),
    })
    const { doInst: userDo, webSockets } = createUserDo()
    const ws = createUnauthUserSocket()
    webSockets.push(ws)

    db.resetCount()
    await sendAuthAndFlush(userDo, ws)

    // Direct-peer queries must run ONCE (shared between enqueueUserPresenceTransition and sendPresenceSnapshot)
    expect(db.queries.filter((q) => q.sql.includes("identity_dm_self"))).toHaveLength(1)
    expect(db.queries.filter((q) => q.sql.includes("identity_group_dm_self"))).toHaveLength(1)
    const friendshipQueries = db.queries.filter(
      (q) => q.sql.includes("community_friendship") && q.bindings.includes("accepted"),
    )
    expect(friendshipQueries).toHaveLength(2) // 1 asRequester + 1 asAddressee (not 4!)

    // Both direct presence fanout AND direct snapshot received both peers
    expect(userDeliveries.map((d) => d.target).sort()).toEqual(["user:user-1", "user:user-2"])
    expect(readPresenceSnapshot(ws)?.onlineUserIds?.sort()).toEqual(["user-1", "user-2"])

    const createGatedUserDo = (socketExtra: Record<string, unknown> = {}) => {
      const gate = createGatedParallelD1(db.d1)
      const { env: gatedEnv } = createScopeRoomHarness({ d1: gate.d1 })
      const { ctx, webSockets: sockets } = createMockCtx()
      const pending: Promise<unknown>[] = []
      ctx.waitUntil = (p: Promise<unknown>) => { pending.push(p) }
      const sock = createViewerSocket("user-0", { sessionValidUntil: Date.now() + 60_000, ...socketExtra })
      sockets.push(sock)
      return { gate, doInst: new WebSocketDurableObject(ctx, gatedEnv), ws: sock, pending }
    }

    // Cold focus.set runs getMember and listReadableChannelsForUser concurrently before awaiting either
    const focus = createGatedUserDo()
    const focusPromise = sendFocus(focus.doInst, focus.ws, "srv-1", ["ch-1"])
    await vi.waitFor(() => expect(focus.gate.hasChannelsStarted()).toBe(true))
    focus.gate.release()
    await focusPromise
    expect(focus.ws.deserializeAttachment()).toMatchObject({ focusedServerId: "srv-1", focusedChannelIds: ["ch-1"] })

    // 8m renewSocketRoomsIfDue also starts server membership and focused-channel checks concurrently
    const renew = createGatedUserDo({ focusedServerId: "srv-1", focusedChannelIds: ["ch-1"], focusRenewedAt: 0 })
    await sendPing(renew.doInst, renew.ws, "parallel-renew")
    await vi.waitFor(() => expect(renew.gate.hasChannelsStarted()).toBe(true))
    renew.gate.release()
    await Promise.allSettled(renew.pending)
    expect((renew.ws.deserializeAttachment() as { focusRenewedAt?: number }).focusRenewedAt).toBeGreaterThan(0)
  })

  it("P1-1 & P1-2: enforces <= 399 caller subrequests, falls back per-delivery on >399 subsets, warns on overflow, and avoids relay self-fetch", async () => {
    const { fanOutEventsByRecipient } = await import("./room-presence-broadcast")
    const presenceDelivery = (recipients: string[], userId: string) => ({
      recipients,
      event: { type: WS_EVENTS.PRESENCE_UPDATE, userId, online: true } as const,
    })
    const runFanoutCase = async (
      callerId: string,
      deliveries: ReturnType<typeof presenceDelivery>[],
      onEvent: (targetId: string, userId: string) => void = () => {},
    ) => {
      const subrequests = new Map<string, number>()
      const selfFetches: string[] = []
      const warn = vi.fn()
      const makeEnv = createRelayRoomEnv(subrequests, onEvent, { selfFetches })
      const context = {
        ctx: createMockCtx().ctx,
        env: makeEnv(callerId),
        log: { debug: () => {}, info: () => {}, warn, error: () => {} },
        subrequestBatchSize: 40,
      } as never
      const notified = await fanOutEventsByRecipient(context, deliveries)
      expect(selfFetches).toEqual([])
      expectSubrequestsAtMost(subrequests, 399)
      return { notified, subrequests, warn }
    }

    // Case 1 (mixed large + direct): Group 0 (1,000 peers) + Group 1 (398 peers)
    const delivered1 = new Map<string, Set<string>>()
    const res1 = await runFanoutCase(
      "machine:1",
      [presenceDelivery(makeIds("g0-u", 1000, 0), "bot-0"), presenceDelivery(makeIds("g1-u", 398, 0), "bot-1")],
      (targetId, userId) => addToSetMap(delivered1, targetId, userId),
    )
    expect(res1.notified).toBe(1398)
    expect(delivered1.size).toBe(1398)

    // Case 2 (10 bots x 450 distinct subsets -> >399 groups): per-delivery fallback delivers 450/450 with <=399/DO
    const receivedByPeer = new Map<string, Set<string>>()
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
    const res2 = await runFanoutCase(
      "machine:10bots",
      recipientsByBot.map((recipients, b) => presenceDelivery(recipients, `bot-${b}`)),
      (targetId, userId) => { addToSetMap(receivedByPeer, targetId.replace(/^user:/, ""), userId) },
    )
    expect(res2.warn).not.toHaveBeenCalled()
    expect(res2.notified).toBe(expectedTotal)
    expect(receivedByPeer.size).toBe(450)
    for (const [peerId, expected] of expectedByPeer) expect(receivedByPeer.get(peerId)).toEqual(expected)

    // Case 3 (>399 truly distinct single-recipient deliveries): enforces <=399 cap AND logs warning (no silent drop)
    const res3 = await runFanoutCase(
      "machine:many",
      Array.from({ length: 450 }, (_, i) => presenceDelivery([`solo-peer-${i}`], `bot-${i}`)),
    )
    expect(res3.notified).toBe(399)
    expect(res3.subrequests.get("machine:many") ?? 0).toBeLessThanOrEqual(399)
    expect(res3.warn).toHaveBeenCalledWith(
      "fanout_events_subrequest_budget_exhausted",
      expect.objectContaining({ droppedRecipients: 51, droppedSlices: 51, budget: 399 }),
    )

    // Case 4 (>128 events across multiple groups hitting shardHop>=2): 0 self-fetch, 0 drops, <=399/DO
    const countsByTarget = new Map<string, number>()
    const g0 = makeIds("chunk-g0", 300, 0)
    const g1 = makeIds("chunk-g1", 300, 0)
    const res4 = await runFanoutCase(
      "machine:bigbatch",
      [
        ...Array.from({ length: 150 }, (_, i) => presenceDelivery(g0, `g0-bot-${i}`)),
        ...Array.from({ length: 150 }, (_, i) => presenceDelivery(g1, `g1-bot-${i}`)),
      ],
      (targetId) => { countsByTarget.set(targetId, (countsByTarget.get(targetId) ?? 0) + 1) },
    )
    expect(res4.notified).toBe(600 * 150)
    expect(countsByTarget.size).toBe(600)
    for (const count of countsByTarget.values()) expect(count).toBe(150)
  })
})
