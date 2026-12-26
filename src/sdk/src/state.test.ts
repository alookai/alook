import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
} from "@alook/shared/community-contract"
import { createAlookClient } from "./client"
import { createAlookState, type AlookStateErrorContext, type AlookStateSnapshot } from "./state"
import {
  applyStreamEvent,
  createEmptyStateSnapshot,
  type AlookStateBot,
  type AlookStateServer,
} from "./state-reducer"
import { createAlookStream, type AlookStreamSocketLike } from "./stream"

const C = COMMUNITY_CONTRACT_VERSION
const BATCH_TYPE = communityBrowserEventBatchType(C)

class FakeSocket implements AlookStreamSocketLike {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static instances: FakeSocket[] = []
  readyState = FakeSocket.CONNECTING
  sent: string[] = []
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: ((e: { code?: number; reason?: string }) => void) | null = null
  constructor(public readonly url: string) { FakeSocket.instances.push(this) }
  send(data: string) { this.sent.push(data) }
  close() { this.readyState = 3 }
  emitAuthOk() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.({})
    this.onmessage?.({ data: JSON.stringify({ type: "auth.ok", communityContract: C }) })
  }
  emitEvent(frame: Record<string, unknown>) {
    const needsVer = typeof frame.type === "string"
      && frame.type.startsWith("community:")
      && !frame.type.startsWith("community:events.batch")
      && frame.schemaVersion === undefined
    this.onmessage?.({ data: JSON.stringify(needsVer ? { ...frame, schemaVersion: C } : frame) })
  }
  emitClose(code = 1006) {
    this.readyState = 3
    this.onclose?.({ code, reason: "" })
  }
}

const flush = async () => {
  for (let i = 0; i < 32; i += 1) await Promise.resolve()
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(C) },
  })

const mkProfile = (id: string, name: string) => ({
  id, name, discriminator: "1001", avatar: null, avatarVersion: 1,
  aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null,
})

const mkCh = (id: string, serverId: string | null, pos = 0, type: "text" | "dm" = "text") => ({
  id, type, serverId, categoryId: null, name: type === "dm" ? null : `ch-${id}`, topic: "",
  parentChannelId: null, parentMessageId: null, creatorId: "u1", position: pos, archived: false,
  createdAt: "2026-01-01T00:00:00.000Z", lastMessageAt: "2026-01-01T00:00:00.000Z", messageCount: 1,
})

const mkMsg = (id: string, channelId: string, seq: number, authorId = "u2", content = "hi") => ({
  id, channelId, seq, authorId, authorName: authorId === "u1" ? "Owner" : "Friend", authorAvatarVersion: 1,
  createdAt: `2026-01-01T00:00:0${seq}.000Z`, type: "chat" as const, content,
  replyToId: null, clientNonce: null, attachments: [],
})

const mkMemRel = (channelId: string, userId: string) => ({
  channelId, userId, relation: "access" as const, source: "explicit" as const,
  isCreator: false, role: null, memberId: null,
})

function makeFixtures() {
  const me = mkProfile("u1", "Owner")
  const friend = mkProfile("u2", "Friend")
  const srv: AlookStateServer = {
    id: "s1", name: "HQ", discriminator: "0001", description: null, icon: null, official: false,
    ownerId: "u1", createdAt: "2026-01-01T00:00:00.000Z", invitePolicy: "everyone",
    privateChannelCreatePolicy: "everyone", defaultNotificationLevel: "all", theme: null,
    unreadSources: [{ channelId: "c1", lastUnreadSeq: 2 }],
    mentionSources: [{ channelId: "c1", count: 1, lastSeq: 2 }],
  }
  const ch1 = mkCh("c1", "s1", 1)
  const dmCh = mkCh("dm1", null, 0, "dm")
  const bot: AlookStateBot = {
    id: "b1", name: "Helper", discriminator: "9000", description: "bot", image: null,
    avatarVersion: 1, statusEmoji: null, statusText: null, presence: "online", ownerUserId: "u1",
  }
  const machine = {
    id: "mach1", hostname: "mac-studio", displayName: "Studio", platform: "darwin", arch: "arm64",
    osRelease: "24.0", daemonVersion: "1.0.0", status: "online" as const,
    lastSeenAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z", availableRuntimes: [],
  }
  const bundle = {
    viewerId: "u1", messages: [], profiles: [friend], servers: [],
    serverMemberships: [], channels: [], memberships: [],
  }
  const dm = {
    id: "dm1", userId: "u2", channel: dmCh, profile: friend,
    memberships: [mkMemRel("dm1", "u1"), mkMemRel("dm1", "u2")],
    preview: "hello", activityAt: "2026-01-01T00:00:00.000Z", pinnedAt: null, unread: true, lastUnreadSeq: 3,
  }
  const msgPage = (messages: ReturnType<typeof mkMsg>[], latestSeq = 1) => ({
    contractVersion: C, channelId: "c1", profiles: [friend], messages,
    page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq },
    surfaceReceipt: { channelId: "c1", surfaceKind: "channel" },
  })
  return { me, friend, srv, ch1, dmCh, dm, bot, machine, bundle, msgPage }
}

function createMockFetch(overrides?: Record<string, () => Response | Promise<Response>>) {
  const fx = makeFixtures()
  const calls: string[] = []
  const cat = { id: "cat1", serverId: "s1", name: "Gen", position: 0, private: false, creatorId: "u1" }
  const scope = {
    scopeId: "c1", channelId: "c1", serverId: "s1", ordinaryUnread: true, lastUnreadSeq: 2, attentionCount: 1,
  }
  const readState = {
    revision: 5,
    readStates: [{ channelId: "c1", lastReadMessageId: "m1", lastReadAt: null, lastReadSeq: 1 }],
  }
  const mark = {
    id: "mk1", server: "HQ", serverId: "s1", channel: "ch-c1",
    channelId: "c1", parentChannelId: null, m: { id: "m1" },
  }
  const mem = { ...fx.friend, id: "mem1", userId: "u2", role: "member", status: "online", sub: "" }
  const fetcher: typeof fetch = vi.fn(async (input) => {
    const key = new URL(typeof input === "string" ? input : (input as Request).url).pathname
    calls.push(key)
    if (overrides?.[key]) return overrides[key]()
    const data: Record<string, unknown> = {
      "/api/ws/token": { userId: "u1", token: "wst1.tok" },
      "/api/community/users/me/profile": fx.me,
      "/api/community/servers": { servers: [fx.srv] },
      "/api/community/servers/s1/channels": { channels: [fx.ch1] },
      "/api/community/servers/s1/categories": { categories: [cat] },
      "/api/community/servers/s1/presence": { online: ["u1", "u2"], offline: [] },
      "/api/community/users/me/dms": { conversations: [fx.dm] },
      "/api/community/users/me/attention": {
        scopes: [scope], items: [], limit: 50, truncated: false,
        included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
        resources: fx.bundle, readState,
      },
      "/api/community/users/me/marks": { marked: [mark], limit: 50 },
      "/api/community/friends/accepted": {
        contractVersion: C, friends: [{ id: "fr1", userId: "u2", sub: "" }], resources: fx.bundle,
      },
      "/api/community/friends/pending": { contractVersion: C, stale: true, pending: [] },
      "/api/community/friends/blocked": { contractVersion: C, stale: true, blocked: [] },
      "/api/community/friends/presence": { online: ["u2"], offline: [] },
      "/api/community/machines": { machines: [fx.machine], complete: true },
      "/api/community/bots": { bots: [fx.bot] },
      "/api/community/schedule/events": { events: [{ id: "ev1" }], occurrences: [], creators: {} },
      "/api/community/channels/c1/messages": fx.msgPage([mkMsg("m1", "c1", 1)], 1),
      "/api/community/servers/s1/members": {
        viewerId: "u1", serverId: "s1", total: 1, hasMore: false, limit: 50, members: [mem],
      },
      "/api/community/channels/c1/members": {
        contractVersion: C, channelId: "c1", relation: "access",
        members: [mkMemRel("c1", "u2")], profiles: [fx.friend],
      },
    }
    return key in data ? jsonRes(data[key]) : jsonRes({ error: `unexpected ${key}` }, 404)
  })
  return { fetcher, calls, fx }
}

const apply = (s: AlookStateSnapshot, ev: Record<string, unknown>) =>
  applyStreamEvent(s, ev as { type: string })

const mkClient = (fetcher: typeof fetch) =>
  createAlookClient({ baseUrl: "https://alook.ai", token: "aac_test", fetch: fetcher })

describe("createAlookState", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.instances = []
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("hydrates the full Owner view via client.createState and loads channel/members", async () => {
    const state = mkClient(createMockFetch().fetcher).createState({ stream: { WebSocket: FakeSocket } })

    const snap = await state.start()
    expect(snap.hydrated).toBe(true)
    expect(snap.me?.id).toBe("u1")
    expect(snap.serverIds).toEqual(["s1"])
    expect(snap.channels.c1?.name).toBe("ch-c1")
    expect(snap.categoriesByServer.s1).toHaveLength(1)
    expect(snap.friends.accepted).toHaveLength(1)
    expect(snap.machines.mach1?.displayName).toBe("Studio")
    expect(snap.bots.b1?.name).toBe("Helper")
    expect(snap.marks[0]?.messageId).toBe("m1")
    expect(snap.unreadByChannel.c1?.unread).toBe(true)

    await state.loadChannel("c1")
    await state.loadMembers("s1")
    await state.loadChannelMembers("c1")
    expect(state.getSnapshot().messagesByChannel.c1?.messages).toHaveLength(1)
    expect(state.getSnapshot().membersByServer.s1).toHaveLength(1)
    expect(state.getSnapshot().membersByChannel.c1).toHaveLength(1)
    state.close()
  })

  it("supports opt-out flags, explicit schedule window, and external stream", async () => {
    const { fetcher, calls } = createMockFetch()
    const ext = createAlookStream({
      baseUrl: "https://alook.ai", token: "aac_test", fetch: fetcher, WebSocket: FakeSocket,
    })
    ext.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()

    const state = createAlookState(mkClient(fetcher), {
      stream: ext,
      includeSchedules: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" },
      includePresence: false, includeMarks: false, includeFriends: false,
      includeCategories: false, includeBots: false, includeMachines: false,
    })
    expect(state.getSnapshot().phase).toBe("authenticated")
    await state.start()
    expect(calls).not.toContain("/api/community/bots")
    expect(calls).not.toContain("/api/community/machines")
    state.close()
    expect(ext.isAuthenticated()).toBe(true)
    ext.close()
  })

  it("applies WS batches atomically and auto-reconciles on reconnect", async () => {
    let listCalls = 0
    const { fetcher, fx } = createMockFetch({
      "/api/community/channels/c1/messages": () => {
        listCalls += 1
        const msgs = listCalls === 1
          ? [mkMsg("m1", "c1", 1)]
          : [mkMsg("m1", "c1", 1), mkMsg("m3", "c1", 3, "u2", "missed")]
        return jsonRes(fx.msgPage(msgs, listCalls === 1 ? 1 : 3))
      },
    })
    const reconnects: number[] = []
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket, onReconnect: (i) => reconnects.push(i.reconnectDurationMs) },
    })
    await state.start()
    await state.loadChannel("c1")
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()

    let notifyCount = 0
    const unsub = state.subscribe(() => { notifyCount += 1 })
    const msgEv = {
      type: "community:message.create", schemaVersion: C, channelId: "c1",
      serverId: "s1", message: mkMsg("m2", "c1", 2), profiles: [fx.friend],
    }
    const rxEv = {
      type: "community:reaction.add", schemaVersion: C, channelId: "c1", messageId: "m2", userId: "u1", emoji: "🔥",
    }
    FakeSocket.instances[0]!.emitEvent({ type: BATCH_TYPE, events: [msgEv, rxEv] })
    await flush()
    expect(notifyCount).toBe(1)
    unsub()

    FakeSocket.instances[0]!.emitClose(1006)
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    FakeSocket.instances[1]!.emitAuthOk()
    await flush()
    await flush()
    expect(reconnects).toHaveLength(1)
    expect(state.getSnapshot().messagesByChannel.c1?.messages.map((m) => m.id)).toEqual(["m1", "m3"])
    state.close()
  })

  it("handles dirty-hint refreshes, deduping, and refresh errors", async () => {
    const errors: AlookStateErrorContext[] = []
    let failSchedules = false
    const { fetcher, calls } = createMockFetch({
      "/api/community/schedule/events": () => (
        failSchedules
          ? jsonRes({ error: "boom" }, 500)
          : jsonRes({ events: [{ id: "ev2" }], occurrences: [], creators: {} })
      ),
    })
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket }, includePresence: false, onError: (_e, c) => errors.push(c),
    })
    await state.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()
    ws.emitEvent({ type: "community:read_state.advanced", revision: 5, inboxChanged: true })
    ws.emitEvent({ type: "community:read_state.advanced", revision: 6, inboxChanged: true })
    ws.emitEvent({ type: "community:read_state.advanced", revision: 7, inboxChanged: true })
    ws.emitEvent({ type: "community:inbox.changed", revision: 8, inboxChanged: true, reason: "read_all" })
    ws.emitEvent({ type: "community:friend.accept", friendshipId: "fr1" })
    ws.emitEvent({ type: "community:server_rail.changed" })
    ws.emitEvent({ type: "community:schedule.changed", eventId: "ev2", reason: "updated" })
    ws.emitEvent({ type: "non-community.frame" })
    await flush()
    failSchedules = true
    ws.emitEvent({ type: "community:schedule.changed", eventId: "ev3", reason: "created" })
    await flush()

    expect(calls.filter((c) => c === "/api/community/users/me/attention").length).toBeGreaterThanOrEqual(2)
    expect(calls.filter((c) => c === "/api/community/friends/accepted").length).toBeGreaterThanOrEqual(2)
    expect(errors.some((e) => e.phase === "refresh" && e.targetId === "schedules")).toBe(true)
    state.close()
  })

  it("skips disabled refresh hints and reports top-level reconnect failure", async () => {
    const errors: AlookStateErrorContext[] = []
    let failProfile = false
    const { fetcher, calls, fx } = createMockFetch({
      "/api/community/users/me/profile": () => (failProfile ? jsonRes({ error: "down" }, 500) : jsonRes(fx.me)),
    })
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket }, includeSchedules: false, includeFriends: false,
      onError: (_e, c) => errors.push(c),
    })
    await state.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()
    FakeSocket.instances[0]!.emitEvent({ type: "community:schedule.changed", eventId: "e", reason: "created" })
    FakeSocket.instances[0]!.emitEvent({ type: "community:friend.remove", friendshipId: "fr1" })
    await flush()
    expect(calls).not.toContain("/api/community/schedule/events")

    failProfile = true
    FakeSocket.instances[0]!.emitClose(1006)
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    FakeSocket.instances[1]!.emitAuthOk()
    await flush()
    expect(errors.some((e) => e.phase === "reconcile")).toBe(true)
    state.close()
  })

  it("guards stale hydrates, post-close loads, restart, and subscriber errors", async () => {
    let resolveFirst!: (res: Response) => void
    let profileCalls = 0
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/profile": () => {
        profileCalls += 1
        return profileCalls === 1
          ? new Promise<Response>((r) => { resolveFirst = r })
          : jsonRes({ ...fx.me, name: "FreshOwner" })
      },
    })
    const errors: AlookStateErrorContext[] = []
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket },
      onError: (_e, c) => errors.push(c),
    })

    const names: string[] = []
    state.subscribe(() => { throw new Error("sync boom") })
    state.subscribe(async () => { throw new Error("async boom") })
    state.subscribe((s) => { if (s.me) names.push(s.me.name) })

    const p1 = state.hydrate()
    const p2 = state.hydrate()
    await p2
    resolveFirst(jsonRes({ ...fx.me, name: "StaleOwner" }))
    await p1
    await flush()
    expect(state.getSnapshot().me?.name).toBe("FreshOwner")
    expect(names).toEqual(["FreshOwner"])
    expect(errors.filter((e) => e.phase === "subscriber")).toHaveLength(2)

    state.close()
    state.close()
    expect(await state.loadChannel("c1")).toBeNull()
    await state.start()
    expect(state.getSnapshot().hydrated).toBe(true)
    state.close()
  })

  it("isolates partial reconcile load failures", async () => {
    let fail = false
    const errors: AlookStateErrorContext[] = []
    const base = createMockFetch()
    const failOr = (path: string) =>
      () => (fail ? jsonRes({ error: "fail" }, 500) : base.fetcher(`https://alook.ai${path}`))
    const { fetcher } = createMockFetch({
      "/api/community/channels/c1/messages": failOr("/api/community/channels/c1/messages"),
      "/api/community/servers/s1/members": failOr("/api/community/servers/s1/members"),
      "/api/community/channels/c1/members": failOr("/api/community/channels/c1/members"),
    })
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket },
      onError: (_e, c) => errors.push(c),
    })

    await state.start()
    await state.loadChannel("c1")
    await state.loadMembers("s1")
    await state.loadChannelMembers("c1")
    fail = true
    await state.reconcile()
    expect(errors.map((e) => e.phase)).toEqual(["loadChannel", "loadMembers", "loadMembers"])
    state.close()
  })
})

describe("applyStreamEvent reducer", () => {
  const baseState = (): AlookStateSnapshot => {
    const fx = makeFixtures()
    return {
      ...createEmptyStateSnapshot(),
      hydrated: true, me: fx.me, serverIds: ["s1"], servers: { s1: fx.srv },
      channels: { c1: fx.ch1, dm1: fx.dmCh }, channelsByServer: { s1: ["c1"] },
      categoriesByServer: {
        s1: [{ id: "cat1", serverId: "s1", name: "Gen", position: 0, private: false, creatorId: "u1" }],
      },
      dms: [{ ...fx.dm, unread: false }], machines: { mach1: fx.machine }, bots: { b1: fx.bot },
      messagesByChannel: {
        c1: {
          messages: [mkMsg("m1", "c1", 1)], profiles: { u2: fx.friend },
          hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null, latestSeq: 1,
        },
      },
      membersByServer: {
        s1: [{ ...fx.friend, id: "mem1", userId: "u2", role: "member", status: "online", sub: "" }],
      },
      membersByChannel: { c1: [mkMemRel("c1", "u2")] },
    }
  }

  it("reduces message create, update, and delete idempotently", () => {
    const fx = makeFixtures()
    let s = baseState()
    const ev = {
      type: "community:message.create", channelId: "c1", serverId: "s1",
      message: mkMsg("m2", "c1", 2, "u2", "yo"), profiles: [fx.friend],
    }
    s = apply(s, ev).state
    s = apply(s, ev).state
    expect(s.messagesByChannel.c1?.messages).toHaveLength(2)

    s = apply(s, { ...ev, channelId: "dm1", serverId: undefined, message: mkMsg("m3", "dm1", 1, "u2", "dm") }).state
    expect(s.dms[0]?.preview).toBe("dm")
    s = apply(s, {
      type: "community:message.updated", channelId: "c1", messageId: "m2", botCreation: { requestId: "r1" },
    }).state
    expect(s.messagesByChannel.c1?.messages[1]?.botCreation).toBeDefined()

    const del = { type: "community:message.delete", channelId: "c1", messageId: "m2", seq: 2, deletedAt: "2026" }
    s = apply(s, { ...del, lastMessageAt: null }).state
    expect(s.messagesByChannel.c1?.messages.map((m) => m.id)).toEqual(["m1"])
    expect(apply(s, { ...del, channelId: "x", lastMessageAt: null }).changed).toBe(false)
  })

  it("reduces reactions idempotently across add and remove", () => {
    let s = baseState()
    const rx = { channelId: "c1", messageId: "m1", userId: "u1", emoji: "👍" }
    s = apply(s, { type: "community:reaction.add", ...rx }).state
    expect(apply(s, { type: "community:reaction.add", ...rx }).changed).toBe(false)
    s = apply(s, { type: "community:reaction.add", ...rx, userId: "u2" }).state
    expect(s.messagesByChannel.c1?.messages[0]?.reactions?.[0]?.count).toBe(2)

    s = apply(s, { type: "community:reaction.remove", ...rx }).state
    s = apply(s, { type: "community:reaction.remove", ...rx, userId: "u2" }).state
    expect(s.messagesByChannel.c1?.messages[0]?.reactions).toEqual([])
    expect(apply(s, { type: "community:reaction.remove", ...rx, userId: "u2" }).changed).toBe(false)
  })

  it("reduces channel CRUD, reorder, pins, and membership", () => {
    let s = baseState()
    s = apply(s, { type: "community:channel.create", serverId: "s1", channel: mkCh("c2", "s1", 0) }).state
    s = apply(s, { type: "community:channel.update", serverId: "s1", channelId: "c2", changes: { name: "x" } }).state
    s = apply(s, {
      type: "community:channel.reorder", serverId: "s1",
      channels: [{ id: "c2", position: 5 }, { id: "c1", position: 1 }],
    }).state
    expect(s.channelsByServer.s1).toEqual(["c1", "c2"])
    s = apply(s, { type: "community:channel_pin.changed", channelId: "dm1", pinnedAt: "2026-01-02" }).state
    expect(s.dms[0]?.pinnedAt).toBe("2026-01-02")

    const mem = {
      type: "community:channel.membership.change", channelId: "c1", serverId: "s1",
      userId: "u3", relation: "access", present: true,
    }
    s = apply(s, mem).state
    expect(apply(s, mem).changed).toBe(false)
    s = apply(s, { ...mem, present: false }).state
    expect(s.membersByChannel.c1).toHaveLength(1)
    s = apply(s, { type: "community:channel.delete", serverId: "s1", channelId: "c2" }).state
    expect(s.channels.c2).toBeUndefined()
  })

  it("reduces category CRUD and reorder", () => {
    let s = baseState()
    const cat2 = { id: "cat2", serverId: "s1", name: "Ops", position: 1, private: false, creatorId: "u1" }
    s = apply(s, { type: "community:category.create", serverId: "s1", category: cat2 }).state
    s = apply(s, {
      type: "community:category.update", serverId: "s1", categoryId: "cat2", changes: { name: "Dev" },
    }).state
    s = apply(s, {
      type: "community:category.reorder", serverId: "s1",
      categories: [{ id: "cat2", position: 0 }, { id: "cat1", position: 2 }],
    }).state
    expect(s.categoriesByServer.s1?.map((c) => c.id)).toEqual(["cat2", "cat1"])
    s = apply(s, { type: "community:category.delete", serverId: "s1", categoryId: "cat2" }).state
    expect(s.categoriesByServer.s1?.map((c) => c.id)).toEqual(["cat1"])
  })

  it("reduces server and member updates", () => {
    let s = baseState()
    s = apply(s, { type: "community:server.update", serverId: "s1", changes: { name: "HQ2" } }).state
    const member = {
      id: "mem2", userId: "u3", name: "New", discriminator: "2222",
      avatar: null, avatarVersion: 1, role: "member", joinedAt: "2026-01-01",
    }
    s = apply(s, { type: "community:member.join", serverId: "s1", member, online: true }).state
    s = apply(s, {
      type: "community:member.update", serverId: "s1", memberId: "mem2", changes: { role: "admin" },
    }).state
    expect(s.membersByServer.s1?.find((m) => m.userId === "u3")?.role).toBe("admin")
    s = apply(s, { type: "community:member.leave", serverId: "s1", userId: "u3" }).state
    s = apply(s, { type: "community:server.delete", serverId: "s1" }).state
    expect(s.serverIds).toEqual([])
  })

  it("reduces presence snapshots, status, identity, and profile updates", () => {
    let s = baseState()
    s = apply(s, { type: "community:presence.update", userId: "u2", online: true }).state
    s = apply(s, { type: "community:presence.update", userId: "u2", online: false }).state
    expect(s.presence.byServer.s1).toEqual([])
    s = apply(s, {
      type: "community:presence.snapshot", serverId: "s1", onlineUserIds: ["u1"],
      scopeUserIds: ["u2"], botStatuses: [{ userId: "b1", statusEmoji: "🤖", statusText: "ready" }],
    }).state
    expect(s.bots.b1?.statusText).toBe("ready")

    s = apply(s, { type: "community:status.update", userId: "u1", statusEmoji: "⚡", statusText: "go" }).state
    s = apply(s, { type: "community:identity.update", userId: "u1", avatar: "/a.png", avatarVersion: 2 }).state
    s = apply(s, {
      type: "community:profile.update", userId: "u1", name: "Owner2", discriminator: "1001",
      aboutMe: "hi", bannerColor: "#000", kind: "human", ownerUserId: null,
    }).state
    expect(s.me?.name).toBe("Owner2")
    expect(apply(s, { type: "community:typing.start", channelId: "c1", userId: "u2" }).changed).toBe(false)
  })

  it("reduces machine create, status, and remove events", () => {
    const fx = makeFixtures()
    let s = baseState()
    s = apply(s, { type: "community:machine.created", machine: { ...fx.machine, id: "mach2" }, tokenId: "t1" }).state
    expect(s.machines.mach2?.id).toBe("mach2")
    s = apply(s, { type: "community:machine.status", machineId: "mach1", status: "offline", lastSeenAt: "2026" }).state
    expect(s.machines.mach1?.status).toBe("offline")
    s = apply(s, { type: "community:machine.removed", machineId: "mach1" }).state
    expect(s.machines.mach1).toBeUndefined()
  })

  it("reduces bot runtimes, model revision, tasks, and unreads", () => {
    let s = baseState()
    const rt = { botId: "b1", machineId: "mach1", online: true, state: "working", clones: [] }
    s = apply(s, { type: "community:bot.runtime_snapshot", bots: [rt] }).state
    s = apply(s, { type: "community:bot.runtime_update", bots: [], removedBotIds: ["b1"] }).state
    expect(s.botRuntimes.b1).toBeUndefined()
    s = apply(s, { type: "community:bot.model_changed", botId: "b1", runtimeConfigRevision: 4 }).state
    s = apply(s, {
      type: "community:bot_task.update", botId: "b1", channelId: "c1",
      messageId: "m1", state: "running", updatedAt: "2026",
    }).state
    expect(s.bots.b1?.runtimeConfigRevision).toBe(4)
    expect(s.botTasks.m1?.state).toBe("running")

    s = apply(s, {
      type: "community:unread.bump", userId: "u1", channelId: "c1", serverId: "s1", isMention: true,
    }).state
    s = apply(s, {
      type: "community:mention.create", userId: "u1", messageId: "m1", channelId: "c1", authorName: "Friend",
    }).state
    expect(s.unreadByChannel.c1?.mentionCount).toBe(2)
  })
})
