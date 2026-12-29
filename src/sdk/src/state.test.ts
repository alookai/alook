import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CommunityResourceProfile } from "@alook/shared"
import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
} from "@alook/shared/community-contract"
import { createAlookClient } from "./client"
import { FakeSocket } from "./domain-test-helpers"
import {
  type AlookStateBot,
  type AlookStateErrorContext,
  type AlookStateServer,
  type AlookStateSnapshot,
} from "./state"
import { applyAttentionSnapshot, applyStreamEvent, createEmptyStateSnapshot } from "./state-reducer"

const C = COMMUNITY_CONTRACT_VERSION
const BATCH_TYPE = communityBrowserEventBatchType(C)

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

const mkCh = (
  id: string,
  serverId: string | null,
  pos = 0,
  type: "text" | "dm" | "group_dm" | "thread" = "text",
) => ({
  id, type, serverId, categoryId: null, name: type === "dm" ? null : `ch-${id}`, topic: "",
  parentChannelId: type === "thread" ? "c1" : null, parentMessageId: null, creatorId: "u1",
  position: pos, archived: false, createdAt: "2026-01-01T00:00:00.000Z",
  lastMessageAt: "2026-01-01T00:00:00.000Z", messageCount: 1,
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
  }
  const ch1 = mkCh("c1", "s1", 1)
  const dmCh = mkCh("dm1", null, 0, "dm")
  const gdmCh = mkCh("gdm1", null, 0, "group_dm")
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
  const gdm = {
    kind: "group_dm" as const, id: "gdm1", channel: gdmCh, name: "Crew", creatorId: "u1",
    memberCount: 2, memberPreviews: [friend], preview: "yo",
    activityAt: "2026-01-01T00:00:00.000Z", pinnedAt: null, unread: false,
  }
  const msgPage = (messages: ReturnType<typeof mkMsg>[], latestSeq = 1, olderCursor: string | null = null) => ({
    contractVersion: C, channelId: "c1", profiles: [friend], messages,
    page: { olderCursor, newerCursor: null, hasMoreOlder: Boolean(olderCursor), hasMoreNewer: false, latestSeq },
    surfaceReceipt: { channelId: "c1", surfaceKind: "channel" },
  })
  const att = (scopes: unknown[], items: unknown[] = [], revision = 5) => ({
    scopes, items, limit: 50, truncated: false,
    included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
    resources: bundle,
    readState: {
      revision,
      readStates: [{ channelId: "c1", lastReadMessageId: "m1", lastReadAt: null, lastReadSeq: 1 }],
    },
  })
  return { me, friend, srv, ch1, dmCh, gdmCh, dm, gdm, bot, machine, bundle, msgPage, att }
}

function createMockFetch(overrides?: Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>) {
  const fx = makeFixtures()
  const calls: string[] = []
  const cat = { id: "cat1", serverId: "s1", name: "Gen", position: 0, private: false, creatorId: "u1" }
  const mark = {
    id: "mk1", server: "HQ", serverId: "s1", channel: "ch-c1",
    channelId: "c1", parentChannelId: null, m: { id: "m1" },
  }
  const mem = { ...fx.friend, id: "mem1", userId: "u2", role: "member", status: "online", sub: "" }
  const fetcher: typeof fetch = vi.fn(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : (input as Request).url)
    const key = url.pathname
    calls.push(key)
    if (overrides?.[key]) return overrides[key](url, init)
    const data: Record<string, unknown> = {
      "/api/ws/token": { userId: "u1", token: "wst1.tok" },
      "/api/community/users/me/profile": fx.me,
      "/api/community/servers": { servers: [fx.srv] },
      "/api/community/servers/s1/channels": { channels: [fx.ch1] },
      "/api/community/servers/s1/categories": { categories: [cat] },
      "/api/community/servers/s1/presence": { online: ["u1", "u2"], offline: [] },
      "/api/community/users/me/dms": { conversations: [fx.dm, fx.gdm] },
      "/api/community/users/me/attention": fx.att(
        [
          { scopeId: "c1", channelId: "c1", serverId: "s1", ordinaryUnread: true, lastUnreadSeq: 2, attentionCount: 1 },
          {
            scopeId: "dm1", channelId: "dm1", serverId: null,
            ordinaryUnread: true, lastUnreadSeq: 3, attentionCount: 0,
          },
        ],
        [
          {
            id: "att1", kind: "mention", sourceId: "m1", scopeId: "c1",
            messageId: "m1", actorUserId: "u2", createdAt: "2026",
          },
        ],
      ),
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

const mkClient = (fetcher: typeof fetch) =>
  createAlookClient({ baseUrl: "https://alook.ai", token: "aac_test", fetch: fetcher })
const apply = (s: AlookStateSnapshot, ev: Record<string, unknown>, seen = new Set<string>()) =>
  applyStreamEvent(s, ev as { type: string }, seen)

describe("createAlookState", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.instances = []
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("hydrates Owner view, deduplicates concurrent start(), and loads channel/members", async () => {
    const { fetcher, calls } = createMockFetch()
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })

    const [s1, s2] = await Promise.all([state.start(), state.start()])
    expect(s1).toBe(s2)
    expect(calls.filter((c) => c === "/api/community/users/me/profile")).toHaveLength(1)
    expect(s1.me?.id).toBe("u1")
    expect(Object.keys(s1.servers)).toEqual(["s1"])
    expect(s1.unreadByChannel.c1?.mentionCount).toBe(1)
    expect(s1.marks[0]?.messageId).toBe("m1")

    await state.loadChannel("c1")
    await state.loadMembers("s1")
    await state.loadChannelMembers("c1")
    expect(state.getSnapshot().messagesByChannel.c1?.messages).toHaveLength(1)
    expect(state.getSnapshot().membersByServer.s1).toHaveLength(1)
    expect(state.getSnapshot().membersByChannel.c1).toHaveLength(1)
    state.close()
  })

  it("clears unread and DM badges when read_state.advanced refreshes attention", async () => {
    let cleared = false
    const unreadScope = {
      scopeId: "c1", channelId: "c1", serverId: "s1",
      ordinaryUnread: true, lastUnreadSeq: 2, attentionCount: 1,
    }
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/attention": () =>
        cleared ? jsonRes(fx.att([], [], 6)) : jsonRes(fx.att([unreadScope], [], 5)),
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    await flush()
    expect(state.getSnapshot().unreadByChannel.c1?.unread).toBe(true)

    cleared = true
    FakeSocket.instances[0]!.emitAuthOk()
    FakeSocket.instances[0]!.emitEvent({ type: "community:read_state.advanced", revision: 6, inboxChanged: true })
    await flush()
    expect(state.getSnapshot().unreadByChannel.c1).toBeUndefined()
    expect(state.getSnapshot().dms.every((d) => !d.unread)).toBe(true)
    state.close()
  })

  it("buffers in-flight WS events during hydrate and preserves live tail on pagination", async () => {
    let resolveProfile!: (res: Response) => void
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/profile": () => new Promise<Response>((r) => { resolveProfile = r }),
      "/api/community/channels/c1/messages": (url) => (
        url.searchParams.get("cursor")
          ? jsonRes(fx.msgPage([mkMsg("m0", "c1", 0)], 0, null))
          : jsonRes(fx.msgPage([mkMsg("m1", "c1", 1)], 1, "cur_0"))
      ),
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    const startP = state.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()
    FakeSocket.instances[0]!.emitEvent({
      type: "community:machine.status", machineId: "mach1", status: "offline", lastSeenAt: "2026",
    })
    resolveProfile(jsonRes(fx.me))
    await startP
    expect(state.getSnapshot().machines.mach1?.status).toBe("offline")

    await state.loadChannel("c1")
    FakeSocket.instances[0]!.emitEvent({
      type: "community:message.create", channelId: "c1", serverId: "s1",
      message: mkMsg("m2", "c1", 2), profiles: [fx.friend],
    })
    await flush()
    await state.loadChannel("c1", { cursor: "cur_0" })
    expect(state.getSnapshot().messagesByChannel.c1?.messages.map((m) => m.id)).toEqual(["m0", "m1", "m2"])
    state.close()
  })

  it("guards concurrent loadChannel ordering", async () => {
    let resolveFirstLoad!: (res: Response) => void
    let loadN = 0
    const { fetcher, fx } = createMockFetch({
      "/api/community/channels/c1/messages": () => {
        loadN += 1
        return loadN === 1
          ? new Promise<Response>((r) => { resolveFirstLoad = r })
          : jsonRes(fx.msgPage([mkMsg("m2", "c1", 2)], 2))
      },
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    const p1 = state.loadChannel("c1")
    const p2 = state.loadChannel("c1")
    await p2
    resolveFirstLoad(jsonRes(fx.msgPage([mkMsg("m1", "c1", 1)], 1)))
    expect(await p1).toBeNull()
    expect(state.getSnapshot().messagesByChannel.c1?.messages.map((m) => m.id)).toEqual(["m2"])
    state.close()
  })

  it("replays trailing dirty refreshes and handles server_rail/schedule hints", async () => {
    let resolveAtt!: (res: Response) => void
    let attN = 0
    const { fetcher, calls, fx } = createMockFetch({
      "/api/community/users/me/attention": () => {
        attN += 1
        if (attN === 2) return new Promise<Response>((r) => { resolveAtt = r })
        return jsonRes(fx.att([], [], attN + 4))
      },
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()
    ws.emitEvent({ type: "community:read_state.advanced", revision: 10, inboxChanged: true })
    await flush()
    ws.emitEvent({ type: "community:read_state.advanced", revision: 11, inboxChanged: true })
    resolveAtt(jsonRes(fx.att([], [], 10)))
    await flush()
    expect(attN).toBe(3)

    ws.emitEvent({ type: "community:schedule.changed" })
    ws.emitEvent({ type: "community:server_rail.changed" })
    await flush()
    expect(calls.filter((c) => c === "/api/community/schedule/events").length).toBeGreaterThanOrEqual(2)
    expect(calls.filter((c) => c === "/api/community/servers").length).toBeGreaterThanOrEqual(2)
    state.close()
  })

  it("closes leaked WS on failed start() and tolerates single-server 403", async () => {
    const errors: AlookStateErrorContext[] = []
    let resolveProfile!: (res: Response) => void
    let failProfile = true
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/profile": () =>
        failProfile ? new Promise<Response>((r) => { resolveProfile = r }) : jsonRes(fx.me),
      "/api/community/servers": () => jsonRes({ servers: [fx.srv, { ...fx.srv, id: "s_gone" }] }),
      "/api/community/servers/s_gone/channels": () => jsonRes({ error: "forbidden" }, 403),
    })
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket }, onError: (_e, c) => errors.push(c),
    })
    const failedStart = state.start()
    await flush()
    expect(FakeSocket.instances).toHaveLength(1)
    resolveProfile(jsonRes({ error: "fail" }, 500))
    await expect(failedStart).rejects.toThrow()
    expect(FakeSocket.instances[0]!.closeCalls.length).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(FakeSocket.instances).toHaveLength(1)

    failProfile = false
    await state.start()
    expect(Object.keys(state.getSnapshot().servers)).toEqual(["s1"])
    expect(errors.some((e) => e.phase === "hydrate" && e.targetId === "s_gone")).toBe(true)
    state.close()
  })

  it("emits disconnected on close(), skips post-close HTTP, and recovers from 1008", async () => {
    const { fetcher, calls } = createMockFetch()
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    const phases: string[] = []
    state.subscribe((s) => { phases.push(s.phase) })
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()
    ws.emitClose(1008, "Unauthorized")
    state.close()
    expect(phases.at(-1)).toBe("disconnected")

    const before = calls.length
    expect(await state.loadChannel("c1")).toBeNull()
    await state.hydrate()
    await state.reconcile()
    expect(calls.length).toBe(before)

    await state.start()
    await flush()
    expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(2)
    state.close()
  })

  it("preserves marks/friends on stale responses and handles friend offline & new DM refresh", async () => {
    let staleMarks = false
    let friendOff = false
    const mark = {
      id: "mk1", server: "HQ", serverId: "s1", channel: "ch-c1",
      channelId: "c1", parentChannelId: null, m: { id: "m1" },
    }
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/marks": () =>
        jsonRes(staleMarks ? { marked: [], stale: true } : { marked: [mark] }),
      "/api/community/friends/presence": () =>
        jsonRes(friendOff ? { online: [], offline: ["u2"] } : { online: ["u2"], offline: [] }),
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()

    staleMarks = true
    friendOff = true
    ws.emitEvent({ type: "community:inbox.changed", revision: 9, inboxChanged: true, reason: "read_all" })
    ws.emitEvent({ type: "community:friend.remove", friendshipId: "fr1" })
    ws.emitEvent({
      type: "community:message.create", channelId: "dm_new",
      message: mkMsg("m9", "dm_new", 1), profiles: [fx.friend],
    })
    await flush()
    expect(state.getSnapshot().marks).toHaveLength(1)
    expect(state.getSnapshot().presence.onlineUserIds).not.toContain("u2")
    state.close()
  })

  it("isolates subscriber errors and respects mid-tick unsubscribe", async () => {
    const errors: AlookStateErrorContext[] = []
    const { fetcher } = createMockFetch()
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket },
      includeSchedules: false, includePresence: false, includeMarks: false,
      includeFriends: false, includeCategories: false, includeBots: false, includeMachines: false,
      onError: (_e, c) => errors.push(c),
    })
    let bCalled = 0
    let unsubB: () => void = () => {}
    state.subscribe(() => {
      unsubB()
      throw new Error("sync")
    })
    unsubB = state.subscribe(() => { bCalled += 1 })
    state.subscribe(async () => { throw new Error("async") })

    await state.start()
    await flush()
    expect(bCalled).toBe(0)
    expect(errors.filter((e) => e.phase === "subscriber")).toHaveLength(4)
    state.close()
  })

  it("distinguishes loadChannel/loadMembers/loadChannelMembers reconcile error phases", async () => {
    let fail = false
    const errors: AlookStateErrorContext[] = []
    const base = createMockFetch()
    const orFail = (p: string) => () => (fail ? jsonRes({ error: "fail" }, 500) : base.fetcher(`https://alook.ai${p}`))
    const { fetcher } = createMockFetch({
      "/api/community/channels/c1/messages": orFail("/api/community/channels/c1/messages"),
      "/api/community/servers/s1/members": orFail("/api/community/servers/s1/members"),
      "/api/community/channels/c1/members": orFail("/api/community/channels/c1/members"),
    })
    const state = mkClient(fetcher).createState({
      stream: { WebSocket: FakeSocket },
      includeSchedules: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" },
      onError: (_e, c) => errors.push(c),
    })
    await state.start()
    await state.loadChannel("c1")
    await state.loadMembers("s1")
    await state.loadChannelMembers("c1")
    fail = true
    await state.reconcile()
    expect(errors.slice(-3).map((e) => e.phase)).toEqual(["loadChannel", "loadMembers", "loadChannelMembers"])
    state.close()
  })

  it("auto-reconciles on reconnect and handles atomic WS batches", async () => {
    let listCalls = 0
    const { fetcher, fx } = createMockFetch({
      "/api/community/channels/c1/messages": () => {
        listCalls += 1
        const msgs = listCalls === 1 ? [mkMsg("m1", "c1", 1)] : [mkMsg("m1", "c1", 1), mkMsg("m3", "c1", 3)]
        return jsonRes(fx.msgPage(msgs, listCalls === 1 ? 1 : 3))
      },
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    await state.loadChannel("c1")
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()

    let notifies = 0
    const unsub = state.subscribe(() => { notifies += 1 })
    const msgEv = {
      type: "community:message.create", schemaVersion: C, channelId: "c1",
      serverId: "s1", message: mkMsg("m2", "c1", 2), profiles: [fx.friend],
    }
    FakeSocket.instances[0]!.emitEvent({ type: BATCH_TYPE, events: [msgEv, msgEv] })
    await flush()
    expect(notifies).toBe(1)
    unsub()

    FakeSocket.instances[0]!.emitClose(1006)
    await vi.advanceTimersByTimeAsync(2_000)
    await flush()
    FakeSocket.instances[1]!.emitAuthOk()
    await flush()
    await flush()
    expect(state.getSnapshot().messagesByChannel.c1?.messages.map((m) => m.id)).toEqual(["m1", "m3"])
    state.close()
  })

  it("keeps closed state on start()->close() in flight and re-subscribes WS on later start()", async () => {
    let firstProfile = true
    const { fetcher, calls, fx } = createMockFetch({
      "/api/community/users/me/profile": (_url, init) => {
        if (!firstProfile) return jsonRes(fx.me)
        firstProfile = false
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")))
        })
      },
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    const p1 = state.start()
    await flush()
    state.close()
    await expect(p1).rejects.toThrow()

    const before = calls.length
    expect(await state.loadChannel("c1")).toBeNull()
    expect(calls.length).toBe(before)

    await state.start()
    await flush()
    const ws = FakeSocket.instances.at(-1)!
    ws.emitAuthOk()
    ws.emitEvent({ type: "community:machine.status", machineId: "mach1", status: "offline", lastSeenAt: "2026" })
    await flush()
    expect(state.getSnapshot().machines.mach1?.status).toBe("offline")
    state.close()
  })

  it("does not let aborted prior start() kill synchronous close(); start() WS", async () => {
    let n = 0
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/profile": (_url, init) => {
        n += 1
        if (n > 1) return jsonRes(fx.me)
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")))
        })
      },
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    const p1 = state.start()
    await flush()
    state.close()
    const p2 = state.start()
    await expect(p1).rejects.toThrow()
    await p2
    await flush()
    const liveWs = FakeSocket.instances.at(-1)!
    expect(liveWs.closeCalls).toHaveLength(0)
    liveWs.emitAuthOk()
    expect(state.getSnapshot().phase).toBe("authenticated")
    state.close()
  })

  it("resets phase to disconnected on failed start() and recovers even after 1008", async () => {
    let fail = true
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/profile": () =>
        fail ? Promise.resolve().then(() => jsonRes({ error: "boom" }, 500)) : jsonRes(fx.me),
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    const p1 = state.start()
    await flush()
    FakeSocket.instances[0]!.emitAuthOk()
    FakeSocket.instances[0]!.emitClose(1008, "Unauthorized")
    await expect(p1).rejects.toThrow()
    expect(state.getSnapshot().phase).toBe("disconnected")

    fail = false
    await state.start()
    await flush()
    expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(2)
    state.close()
  })

  it("does not double-count >10 reactions or mentions during in-flight hydrate, and drains on error", async () => {
    let gate: ((r: Response) => void) | null = null
    let holdProfile = false
    const sampled = Array.from({ length: 10 }, (_, i) => `u${i + 1}`)
    const rxMsg = { ...mkMsg("m1", "c1", 1), reactions: [{ emoji: "🔥", count: 12, me: true, userIds: sampled }] }
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/profile": () =>
        holdProfile ? new Promise<Response>((r) => { gate = r }) : jsonRes(fx.me),
      "/api/community/channels/c1/messages": () => jsonRes(fx.msgPage([rxMsg], 1)),
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    await state.loadChannel("c1")
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()

    holdProfile = true
    const h1 = state.hydrate()
    await flush()
    ws.emitEvent({ type: "community:reaction.add", channelId: "c1", messageId: "m1", userId: "u13", emoji: "🔥" })
    ws.emitEvent({ type: "community:mention.create", userId: "u1", messageId: "m1", channelId: "c1", authorName: "F" })
    gate!(jsonRes(fx.me))
    await h1
    expect(state.getSnapshot().messagesByChannel.c1?.messages[0]?.reactions?.[0]?.count).toBe(13)
    expect(state.getSnapshot().unreadByChannel.c1?.mentionCount).toBe(1)

    const h2 = state.hydrate()
    await flush()
    ws.emitEvent({ type: "community:machine.status", machineId: "mach1", status: "offline", lastSeenAt: "2026" })
    gate!(jsonRes({ error: "fail" }, 500))
    await expect(h2).rejects.toThrow()
    expect(state.getSnapshot().machines.mach1?.status).toBe("offline")
    state.close()
  })

  it("preserves server presence on stale response and ignores regressed attention revision", async () => {
    let stalePres = false
    const { fetcher, fx } = createMockFetch({
      "/api/community/servers/s1/presence": () =>
        jsonRes(stalePres ? { online: [], offline: [], stale: true } : { online: ["u1", "u2"], offline: [] }),
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    expect(state.getSnapshot().presence.byServer.s1).toEqual(["u1", "u2"])

    stalePres = true
    await state.hydrate()
    expect(state.getSnapshot().presence.byServer.s1).toEqual(["u1", "u2"])

    const cur = state.getSnapshot()
    const olderAtt = fx.att([], [], 4)
    const next = applyAttentionSnapshot(cur, olderAtt as unknown as NonNullable<AlookStateSnapshot["attention"]>)
    expect(next.attention?.readState?.revision).toBe(5)
    expect(next.unreadByChannel.c1?.mentionCount).toBe(1)
    state.close()
  })

  it("delivers post-H2 WS frames immediately when a slower overlapping H1 finishes later", async () => {
    const gates: Array<(r: Response) => void> = []
    let hold = false
    const { fetcher, fx } = createMockFetch({
      "/api/community/users/me/profile": () =>
        hold ? new Promise<Response>((r) => { gates.push(r) }) : jsonRes(fx.me),
    })
    const state = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
    await state.start()
    await flush()
    const ws = FakeSocket.instances[0]!
    ws.emitAuthOk()

    hold = true
    const h1 = state.hydrate()
    const h2 = state.hydrate()
    await flush()
    gates[1]!(jsonRes(fx.me))
    await h2

    ws.emitEvent({ type: "community:machine.status", machineId: "mach1", status: "offline", lastSeenAt: "2026" })
    expect(state.getSnapshot().machines.mach1?.status).toBe("offline")

    gates[0]!(jsonRes(fx.me))
    await h1
    expect(state.getSnapshot().machines.mach1?.status).toBe("offline")
    state.close()
  })
})

describe("applyStreamEvent reducer", () => {
  const baseState = (): AlookStateSnapshot => {
    const fx = makeFixtures()
    return {
      ...createEmptyStateSnapshot(),
      hydrated: true, me: fx.me, servers: { s1: fx.srv },
      channels: { c1: fx.ch1, dm1: fx.dmCh, gdm1: fx.gdmCh }, channelsByServer: { s1: ["c1"] },
      categoriesByServer: {
        s1: [{ id: "cat1", serverId: "s1", name: "Gen", position: 0, private: false, creatorId: "u1" }],
      },
      dms: [{ ...fx.dm, unread: false }, fx.gdm], machines: { mach1: fx.machine }, bots: { b1: fx.bot },
      marks: [
        {
          id: "mk1", server: "HQ", serverId: "s1", channel: "ch-c1",
          channelId: "c1", parentChannelId: null, messageId: "m1",
        },
      ],
      presence: { onlineUserIds: ["u1"], byServer: { s1: ["u1", "u2"] } },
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

  it("handles @mention batch (+1 idempotent) and ignores passive muted bumps", () => {
    const seen = new Set<string>()
    let s = baseState()
    s = apply(
      s,
      { type: "community:unread.bump", userId: "u1", channelId: "c1", serverId: "s1", passive: true },
      seen,
    ).state
    expect(s.unreadByChannel.c1).toBeUndefined()

    const bump = { type: "community:unread.bump", userId: "u1", channelId: "c1", serverId: "s1", isMention: true }
    const mention = {
      type: "community:mention.create", userId: "u1", messageId: "m9", channelId: "c1", authorName: "Friend",
    }
    s = apply(s, bump, seen).state
    s = apply(s, mention, seen).state
    expect(s.unreadByChannel.c1?.mentionCount).toBe(1)
    s = apply(s, bump, seen).state
    s = apply(s, mention, seen).state
    expect(s.unreadByChannel.c1?.mentionCount).toBe(1)
  })

  it("handles >10 reactions accurately on add and non-sampled remove", () => {
    let s = baseState()
    const sampled = Array.from({ length: 10 }, (_, i) => `u${i + 1}`)
    const rxMsg = { ...mkMsg("m1", "c1", 1), reactions: [{ emoji: "🔥", count: 12, me: true, userIds: sampled }] }
    s = { ...s, messagesByChannel: { c1: { ...s.messagesByChannel.c1!, messages: [rxMsg] } } }
    s = apply(
      s,
      { type: "community:reaction.add", channelId: "c1", messageId: "m1", userId: "u13", emoji: "🔥" },
    ).state
    expect(s.messagesByChannel.c1?.messages[0]?.reactions?.[0]?.count).toBe(13)
    s = apply(
      s,
      { type: "community:reaction.remove", channelId: "c1", messageId: "m1", userId: "u11", emoji: "🔥" },
    ).state
    expect(s.messagesByChannel.c1?.messages[0]?.reactions?.[0]?.count).toBe(12)
    s = apply(
      s,
      { type: "community:reaction.remove", channelId: "c1", messageId: "m1", userId: "u1", emoji: "🔥" },
    ).state
    expect(s.messagesByChannel.c1?.messages[0]?.reactions?.[0]?.me).toBe(false)
    expect(s.messagesByChannel.c1?.messages[0]?.reactions?.[0]?.count).toBe(11)
  })

  it("cleans marks/messageCount on deletes, keeps child threads out of top-level, and syncs group_dm rename", () => {
    const fx = makeFixtures()
    let s = baseState()
    const dup = apply(s, {
      type: "community:message.create", channelId: "c1", serverId: "s1",
      message: mkMsg("m1", "c1", 1), profiles: [fx.friend],
    }).state
    expect(dup).toBe(s)

    s = apply(s, {
      type: "community:channel.child_create", parentChannelId: "c1", channel: mkCh("th1", "s1", 0, "thread"),
    }).state
    expect(s.channels.th1).toBeDefined()
    expect(s.channelsByServer.s1).toEqual(["c1"])

    s = apply(s, {
      type: "community:channel.update", serverId: null, channelId: "gdm1", changes: { name: "NewCrew" },
    }).state
    const gdm = s.dms.find((d) => d.id === "gdm1")
    expect(gdm && "kind" in gdm ? gdm.name : null).toBe("NewCrew")

    s = apply(s, {
      type: "community:message.delete", channelId: "c1", messageId: "m1",
      seq: 1, deletedAt: "2026", lastMessageAt: null,
    }).state
    expect(s.marks).toEqual([])
    expect(s.channels.c1?.messageCount).toBe(0)
  })

  it("evicts server on self member.leave, validates roles, and updates presence/identity/bots/machines", () => {
    let s = { ...baseState(), membersByServer: {} }
    s = apply(s, { type: "community:presence.update", userId: "u2", online: false }).state
    expect(s.presence.byServer.s1).toEqual(["u1"])
    s = apply(s, { type: "community:presence.update", userId: "b1", online: false }).state
    expect(s.bots.b1?.presence).toBe("offline")

    s = apply(s, { type: "community:status.update", userId: "u1", statusEmoji: "⚡", statusText: "go" }).state
    s = apply(s, { type: "community:identity.update", userId: "u1", avatar: "/a.png", avatarVersion: 2 }).state
    s = apply(s, {
      type: "community:profile.update", userId: "u1", name: "Owner2", discriminator: "1001",
      aboutMe: "hi", bannerColor: "#000", kind: "human", ownerUserId: null,
    }).state
    expect(s.me?.name).toBe("Owner2")

    const badJoin = {
      type: "community:member.join", serverId: "s1",
      member: {
        id: "m9", userId: "u9", name: "X", discriminator: "0001",
        avatar: null, avatarVersion: 1, role: "superadmin", joinedAt: "2026",
      },
    }
    const s0 = baseState()
    expect(apply(s0, badJoin).state).toBe(s0)

    s = apply(baseState(), { type: "community:member.leave", serverId: "s1", userId: "u1" }).state
    expect(s.servers.s1).toBeUndefined()
    expect(s.marks).toEqual([])
  })

  it("reduces channel CRUD and routes structural reorder/category events to servers refresh", () => {
    let s = baseState()
    const steps: Record<string, unknown>[] = [
      { type: "community:channel.create", serverId: "s1", channel: mkCh("c2", "s1", 0) },
      { type: "community:channel.child_update", channelId: "c2", changes: { topic: "t" } },
      { type: "community:channel_pin.changed", channelId: "dm1", pinnedAt: "2026-01-02" },
      {
        type: "community:channel.membership.change", channelId: "c1",
        serverId: "s1", userId: "u3", relation: "access", present: true,
      },
      {
        type: "community:channel.membership.change", channelId: "c1",
        serverId: "s1", userId: "u3", relation: "access", present: false,
      },
      { type: "community:channel.delete", serverId: "s1", channelId: "c2" },
    ]
    for (const ev of steps) s = apply(s, ev).state
    expect(s.channels.c2).toBeUndefined()
    expect(apply(s, { type: "community:channel.reorder", serverId: "s1", channels: [] }).refresh).toBe("servers")
    expect(apply(s, { type: "community:category.delete", serverId: "s1", categoryId: "cat1" }).refresh).toBe("servers")
    expect(apply(s, { type: "community:friend.unblock", userId: "u2" }).refresh).toBe("friends")
  })

  it("reduces server, member, message.updated, machine, bot, and reaction-removal edge cases", () => {
    const fx = makeFixtures()
    let s = baseState()
    const emailApprovalBase = {
      kind: "email_send_approval",
      approvalId: "ap_1",
      botId: "b1",
      status: "pending",
    }
    s = apply(s, {
      type: "community:message.updated",
      channelId: "c1",
      messageId: "m1",
      approval: { status: "approved" },
      emailSendApproval: emailApprovalBase,
    }).state
    s = apply(s, {
      type: "community:message.updated",
      channelId: "c1",
      messageId: "m1",
      emailSendApproval: { ...emailApprovalBase, approvalId: "ap_2" },
    }).state
    s = apply(s, {
      type: "community:message.updated",
      channelId: "c1",
      messageId: "m1",
      emailSendApproval: { ...emailApprovalBase, status: "approved" },
    }).state
    const updatedM1 = s.messagesByChannel.c1?.messages[0] as Record<string, unknown> | undefined
    expect(updatedM1?.embeds).toEqual([
      expect.objectContaining({ kind: "email_send_approval", approvalId: "ap_1", status: "approved" }),
      expect.objectContaining({ kind: "email_send_approval", approvalId: "ap_2", status: "pending" }),
    ])
    expect(updatedM1?.emailSendApproval).toBeUndefined()

    const steps: Record<string, unknown>[] = [
      { type: "community:message.updated", channelId: "c1", messageId: "m1", approval: { status: "approved" } },
      { type: "community:reaction.add", channelId: "c1", messageId: "m1", userId: "u1", emoji: "👍" },
      { type: "community:reaction.remove", channelId: "c1", messageId: "m1", userId: "u1", emoji: "👍" },
      { type: "community:server.update", serverId: "s1", changes: { name: "HQ2" } },
      {
        type: "community:member.join", serverId: "s1", online: true,
        member: {
          id: "m3", userId: "u3", name: "Three", discriminator: "0003",
          avatar: null, avatarVersion: 1, role: "member", joinedAt: "2026",
        },
      },
      { type: "community:member.update", serverId: "s1", memberId: "m3", userId: "u3", changes: { role: "admin" } },
      { type: "community:member.leave", serverId: "s1", userId: "u3" },
      { type: "community:machine.created", machine: { ...fx.machine, id: "m2" }, tokenId: "t" },
      { type: "community:machine.updated", machine: { ...fx.machine, id: "m2", displayName: "M2" } },
      { type: "community:machine.removed", machineId: "mach1" },
      { type: "community:bot.model_changed", botId: "b1", runtimeConfigRevision: 4 },
      {
        type: "community:presence.snapshot", serverId: "s1", onlineUserIds: ["u1"], scopeUserIds: ["u2"],
        botStatuses: [{ userId: "b1", statusEmoji: "🤖", statusText: "ok" }],
      },
      { type: "community:server.delete", serverId: "s1" },
    ]
    for (const ev of steps) s = apply(s, ev).state
    expect(s.servers.s1).toBeUndefined()
    expect(s.machines.m2?.displayName).toBe("M2")
    expect(s.bots.b1?.runtimeConfigRevision).toBe(4)
    expect(s.bots.b1?.statusText).toBe("ok")
  })

  it(
    "handles P1-9 bot reducer drift: machine.removed cascade + presence prune, snapshot sync, bots refresh",
    async () => {
      const fx = makeFixtures()
      const botA: AlookStateBot = {
        ...fx.bot,
        id: "b_a",
        machineId: "mach1",
        presence: "online",
        statusEmoji: "⚡",
        statusText: "Working",
      }
      const botCustom: AlookStateBot = {
        ...fx.bot,
        id: "b_custom",
        machineId: "mach2",
        presence: "online",
        statusEmoji: "🎨",
        statusText: "Designing",
      }
      let s: AlookStateSnapshot = {
        ...baseState(),
        bots: { b_a: botA, b_custom: botCustom },
        presence: {
          onlineUserIds: ["u1", "b_a", "b_custom"],
          byServer: { s1: ["u1", "b_a", "b_custom"], s2: ["u2"] },
        },
      }

      // 1. presence.update(false) clears stale active statusText while preserving custom status.
      s = apply(s, { type: "community:presence.update", userId: "b_a", online: false }).state
      expect(s.bots.b_a).toMatchObject({ presence: "offline", statusEmoji: null, statusText: null })
      // Repeating offline when already offline and idle is a reference-preserving no-op.
      expect(apply(s, { type: "community:presence.update", userId: "b_a", online: false }).state).toBe(s)
      s = apply(s, { type: "community:presence.update", userId: "b_custom", online: false }).state
      expect(s.bots.b_custom).toMatchObject({
        presence: "offline",
        statusEmoji: "🎨",
        statusText: "Designing",
      })

      // 2. presence.snapshot syncs s.bots[id].presence and clears stale statusText when omitted from botStatuses.
      s = {
        ...s,
        bots: {
          ...s.bots,
          b_a: { ...botA, presence: "offline", statusEmoji: "🧠", statusText: "Thinking" },
          b_custom: { ...botCustom, presence: "online", statusEmoji: "🎨", statusText: "Designing" },
        },
      }
      s = apply(s, {
        type: "community:presence.snapshot",
        scope: "direct",
        onlineUserIds: ["b_a"],
        scopeUserIds: ["b_a", "b_custom"],
        botStatuses: [],
      }).state
      expect(s.bots.b_a).toMatchObject({ presence: "online", statusEmoji: null, statusText: null })
      expect(s.bots.b_custom).toMatchObject({
        presence: "offline",
        statusEmoji: "🎨",
        statusText: "Designing",
      })

      // 3. machine.removed cascade-removes bound bots, prunes them from presence.onlineUserIds & byServer,
      // and requests refresh: "bots".
      const withOnlineBound: AlookStateSnapshot = {
        ...s,
        presence: {
          onlineUserIds: ["u1", "b_a", "b_custom"],
          byServer: { s1: ["u1", "b_a", "b_custom"], s2: ["u2"] },
        },
      }
      const removedRes = apply(withOnlineBound, { type: "community:machine.removed", machineId: "mach1" })
      expect(removedRes.refresh).toBe("bots")
      expect(removedRes.state.machines.mach1).toBeUndefined()
      expect(removedRes.state.bots.b_a).toBeUndefined()
      expect(removedRes.state.bots.b_custom).toBeDefined()
      expect(removedRes.state.presence.onlineUserIds).toEqual(["u1", "b_custom"])
      expect(removedRes.state.presence.byServer).toEqual({ s1: ["u1", "b_custom"], s2: ["u2"] })
      s = removedRes.state

      // Removing a machine with no bound bots still requests refresh: "bots" without mutating presence.
      const noBoundRes = apply(s, { type: "community:machine.removed", machineId: "mach_missing" })
      expect(noBoundRes.refresh).toBe("bots")
      expect(noBoundRes.state).toBe(s)

      // 4. bot.model_changed updates runtimeConfigRevision and requests refresh: "bots".
      const modelRes = apply(s, {
        type: "community:bot.model_changed",
        botId: "b_custom",
        runtimeConfigRevision: 7,
      })
      expect(modelRes.refresh).toBe("bots")
      expect(modelRes.state.bots.b_custom?.runtimeConfigRevision).toBe(7)

      // 5. End-to-end createAlookState executes refresh: "bots" via GET /api/community/bots.
      let botsFetchCount = 0
      const { fetcher } = createMockFetch({
        "/api/community/bots": () => {
          botsFetchCount += 1
          return jsonRes({
            bots: botsFetchCount === 1
              ? [botA]
              : [{ ...botA, name: "Helper-Updated" }],
          })
        },
      })
      const liveState = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await liveState.start()
        await flush()
        expect(botsFetchCount).toBe(1)
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        ws.emitEvent({
          type: "community:bot.model_changed",
          botId: "b_a",
          runtimeConfigRevision: 2,
        })
        await flush()
        expect(botsFetchCount).toBe(2)
        expect(liveState.getSnapshot().bots.b_a?.name).toBe("Helper-Updated")
      } finally {
        liveState.close()
      }
    },
  )

  it(
    "R3-P1-3: handles community:message_mark.changed and cascades parent channel.delete across child threads & marks",
    async () => {
      const fx = makeFixtures()
      const childThread = { ...mkCh("th_1", "s1", 0, "thread"), parentChannelId: "c1" }
      const siblingCh = mkCh("c_keep", "s1", 1)
      let s: AlookStateSnapshot = {
        ...baseState(),
        channels: { c1: fx.ch1, th_1: childThread, c_keep: siblingCh },
        channelsByServer: { s1: ["c1", "c_keep"] },
        messagesByChannel: {
          c1: baseState().messagesByChannel.c1!,
          th_1: {
            messages: [mkMsg("m_th", "th_1", 1)],
            profiles: {},
            hasMoreOlder: false,
            hasMoreNewer: false,
            olderCursor: null,
            newerCursor: null,
            latestSeq: 1,
          },
          c_keep: {
            messages: [mkMsg("m_keep", "c_keep", 1)],
            profiles: {},
            hasMoreOlder: false,
            hasMoreNewer: false,
            olderCursor: null,
            newerCursor: null,
            latestSeq: 1,
          },
        },
        membersByChannel: {
          c1: [mkMemRel("c1", "u2")],
          th_1: [mkMemRel("th_1", "u2")],
          c_keep: [mkMemRel("c_keep", "u2")],
        },
        unreadByChannel: {
          c1: { channelId: "c1", serverId: "s1", unread: true, lastUnreadSeq: 1, attentionCount: 1, mentionCount: 0 },
          th_1: {
            channelId: "th_1", serverId: "s1", unread: true, lastUnreadSeq: 1, attentionCount: 1, mentionCount: 0,
          },
          c_keep: {
            channelId: "c_keep", serverId: "s1", unread: true, lastUnreadSeq: 1, attentionCount: 1, mentionCount: 0,
          },
        },
        marks: [
          {
            id: "mk_parent", server: "HQ", serverId: "s1", channel: "ch-c1",
            channelId: "c1", parentChannelId: null, messageId: "m1",
          },
          {
            id: "mk_thread", server: "HQ", serverId: "s1", channel: "th-1",
            channelId: "th_1", parentChannelId: "c1", messageId: "m_th",
          },
          {
            id: "mk_orphan", server: "HQ", serverId: "s1", channel: "th-unloaded",
            channelId: "th_unloaded", parentChannelId: "c1", messageId: "m_orphan",
          },
          {
            id: "mk_keep", server: "HQ", serverId: "s1", channel: "c-keep",
            channelId: "c_keep", parentChannelId: null, messageId: "m_keep",
          },
        ],
      }

      // 1. Reducer: community:message_mark.changed(marked: false) prunes synchronously & requests marks refresh;
      // marked: true requests marks refresh.
      const unmarkRes = apply(s, {
        type: "community:message_mark.changed",
        messageId: "m_keep",
        channelId: "c_keep",
        marked: false,
      })
      expect(unmarkRes.refresh).toBe("marks")
      expect(unmarkRes.state.marks.map((m) => m.messageId)).toEqual(["m1", "m_th", "m_orphan"])

      const markRes = apply(unmarkRes.state, {
        type: "community:message_mark.changed",
        messageId: "m_new",
        channelId: "c_keep",
        marked: true,
      })
      expect(markRes.refresh).toBe("marks")

      // 2. Reducer: parent channel.delete cascades to child thread channels, messages, members, unreads, and marks.
      s = apply(s, { type: "community:channel.delete", serverId: "s1", channelId: "c1" }).state
      expect(s.channels.c1).toBeUndefined()
      expect(s.channels.th_1).toBeUndefined()
      expect(s.channels.c_keep).toBeDefined()
      expect(s.channelsByServer.s1).toEqual(["c_keep"])
      expect(s.messagesByChannel.c1).toBeUndefined()
      expect(s.messagesByChannel.th_1).toBeUndefined()
      expect(s.messagesByChannel.c_keep).toBeDefined()
      expect(s.membersByChannel.c1).toBeUndefined()
      expect(s.membersByChannel.th_1).toBeUndefined()
      expect(s.membersByChannel.c_keep).toBeDefined()
      expect(s.unreadByChannel.c1).toBeUndefined()
      expect(s.unreadByChannel.th_1).toBeUndefined()
      expect(s.unreadByChannel.c_keep).toBeDefined()
      expect(s.marks.map((m) => m.id)).toEqual(["mk_keep"])

      // Deleting an unknown channel with no marks is a reference-preserving no-op.
      expect(apply(s, { type: "community:channel.delete", serverId: "s1", channelId: "c_missing" }).state).toBe(s)

      // 2b. P2-1: Deleting a DM (serverId: null) cascades to its DM sidechats, dms list, and marks
      // without touching channelsByServer.
      const dmSide = { ...mkCh("dm_side_1", null, 0, "thread"), parentChannelId: "dm1" }
      let dmState: AlookStateSnapshot = {
        ...baseState(),
        channels: { ...baseState().channels, dm_side_1: dmSide },
        messagesByChannel: {
          ...baseState().messagesByChannel,
          dm_side_1: {
            messages: [mkMsg("m_dm_side", "dm_side_1", 1)],
            profiles: {},
            hasMoreOlder: false,
            hasMoreNewer: false,
            olderCursor: null,
            newerCursor: null,
            latestSeq: 1,
          },
        },
        marks: [
          ...baseState().marks,
          {
            id: "mk_dm_side", server: "", serverId: null, channel: "side",
            channelId: "dm_side_1", parentChannelId: "dm1", messageId: "m_dm_side",
          },
        ],
      }
      dmState = apply(dmState, { type: "community:channel.delete", serverId: null, channelId: "dm1" }).state
      expect(dmState.channels.dm1).toBeUndefined()
      expect(dmState.channels.dm_side_1).toBeUndefined()
      expect(dmState.dms.some((d) => d.id === "dm1")).toBe(false)
      expect(dmState.messagesByChannel.dm_side_1).toBeUndefined()
      expect(dmState.marks.some((m) => m.id === "mk_dm_side")).toBe(false)
      expect(dmState.channelsByServer).toEqual(baseState().channelsByServer)

      // 3. End-to-end AlookState: community:message_mark.changed refreshes marks via GET /users/me/marks,
      // and skips HTTP when includeMarks === false.
      let marksFetchCount = 0
      const { fetcher } = createMockFetch({
        "/api/community/users/me/marks": () => {
          marksFetchCount += 1
          return jsonRes({
            marked: marksFetchCount === 1
              ? []
              : [
                  {
                    id: "mk_live",
                    server: "HQ",
                    serverId: "s1",
                    channel: "ch-c1",
                    channelId: "c1",
                    parentChannelId: null,
                    m: { id: "m_live" },
                  },
                ],
          })
        },
      })
      const liveState = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await liveState.start()
        await flush()
        expect(marksFetchCount).toBe(1)
        expect(liveState.getSnapshot().marks).toEqual([])
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        ws.emitEvent({
          type: "community:message_mark.changed",
          messageId: "m_live",
          channelId: "c1",
          marked: true,
        })
        await flush()
        expect(marksFetchCount).toBe(2)
        expect(liveState.getSnapshot().marks).toEqual([
          expect.objectContaining({ id: "mk_live", messageId: "m_live", channelId: "c1" }),
        ])
      } finally {
        liveState.close()
      }

      const noMarksCountBefore = marksFetchCount
      const noMarksState = mkClient(fetcher).createState({
        includeMarks: false,
        stream: { WebSocket: FakeSocket },
      })
      try {
        await noMarksState.start()
        await flush()
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        ws.emitEvent({
          type: "community:message_mark.changed",
          messageId: "m_live",
          channelId: "c1",
          marked: true,
        })
        await flush()
        expect(marksFetchCount).toBe(noMarksCountBefore)
      } finally {
        noMarksState.close()
      }
    },
  )

  it("R4-P0-2: masks Hide My Bots across member.update (empty changes) and profile.update surfaces", () => {
    const { fx } = createMockFetch()
    const extBot = {
      ...mkProfile("b_ext", "ExtBot"),
      kind: "bot" as const,
      ownerUserId: "u_bob",
      ownerHandle: "Bob#2222",
      ownedByViewer: false,
      botRuntime: "claude",
      aboutMe: "secret bot bio",
      statusEmoji: "⚡",
      statusText: "Working",
    }
    const extMember = {
      ...extBot,
      id: "mem_ext",
      userId: "b_ext",
      role: "member" as const,
      status: "online" as const,
      sub: "",
      isBot: true as const,
      addRestrictedReason: "owner_not_in_channel" as const,
    }
    const ownBotProfile = {
      ...mkProfile("b1", "Helper"),
      kind: "bot" as const,
      ownerUserId: "u1",
      ownerHandle: "Owner#1001",
      ownedByViewer: true,
      botRuntime: "claude",
      aboutMe: "my own bot",
      statusEmoji: "⚡",
      statusText: "Working",
    }
    const ownBotMember = {
      ...ownBotProfile,
      id: "mem_own_bot",
      userId: "b1",
      role: "member" as const,
      status: "online" as const,
      sub: "",
      isBot: true as const,
    }
    const humanProfile = {
      ...mkProfile("u2", "Friend"),
      kind: "human" as const,
      aboutMe: "Old bio",
      statusEmoji: "🏖️",
      statusText: "On vacation",
    }
    const humanMember = {
      ...humanProfile,
      id: "mem_u2",
      userId: "u2",
      role: "member" as const,
      status: "online" as const,
      sub: "",
    }
    const c1 = mkCh("c1", "s1", 1)
    const c2 = mkCh("c2", "s2", 1)
    const base: AlookStateSnapshot = {
      ...createEmptyStateSnapshot(),
      me: fx.me,
      bots: { b1: fx.bot },
      servers: { s1: fx.srv, s2: { ...fx.srv, id: "s2", name: "S2" } },
      channels: { c1, c2 },
      membersByServer: { s1: [extMember, ownBotMember, humanMember], s2: [extMember] },
      messagesByChannel: {
        c1: {
          messages: [mkMsg("m_ext", "c1", 1, "b_ext", "hi")],
          profiles: { b_ext: extBot, b1: ownBotProfile, u2: humanProfile },
          hasMoreOlder: false,
          hasMoreNewer: false,
          olderCursor: null,
          newerCursor: null,
          latestSeq: 1,
        },
        c2: {
          messages: [mkMsg("m_ext2", "c2", 1, "b_ext", "hi2")],
          profiles: { b_ext: extBot },
          hasMoreOlder: false,
          hasMoreNewer: false,
          olderCursor: null,
          newerCursor: null,
          latestSeq: 1,
        },
      },
      friends: { accepted: [], pending: [], blocked: [], profiles: { b_ext: extBot, u2: humanProfile } },
      dms: [
        { ...fx.dm, id: "dm_ext", userId: "b_ext", profile: extBot },
        { ...fx.dm, id: "dm_u2", userId: "u2", profile: humanProfile },
        { ...fx.gdm, id: "gdm_ext", memberPreviews: [extBot, humanProfile] },
      ],
    }

    const maskedProfileExpected = {
      kind: "human", aboutMe: "", ownerUserId: null, ownerHandle: null,
      ownedByViewer: false, botRuntime: null, statusEmoji: null, statusText: null,
    }

    // 1. P0-1: Server-scoped Hide My Bots (member.update empty changes) masks s1 members AND s1 channel
    // messagesByChannel[*].profiles, while leaving s2 members and s2 channel profiles intact.
    const afterScoped = apply(base, {
      type: "community:member.update",
      serverId: "s1",
      memberId: "",
      userId: "b_ext",
      changes: {},
    }).state
    expect(afterScoped.membersByServer.s1?.[0]).toMatchObject({
      userId: "b_ext", kind: "human", statusEmoji: null, statusText: null,
    })
    expect("isBot" in (afterScoped.membersByServer.s1?.[0] ?? {})).toBe(false)
    expect("ownerUserId" in (afterScoped.membersByServer.s1?.[0] ?? {})).toBe(false)
    expect("addRestrictedReason" in (afterScoped.membersByServer.s1?.[0] ?? {})).toBe(false)
    expect(afterScoped.messagesByChannel.c1?.profiles.b_ext).toMatchObject(maskedProfileExpected)
    expect(afterScoped.membersByServer.s2?.[0]?.kind).toBe("bot")
    expect(afterScoped.membersByServer.s2?.[0]?.isBot).toBe(true)
    expect(afterScoped.messagesByChannel.c2?.profiles.b_ext).toMatchObject({
      kind: "bot", ownerUserId: "u_bob", aboutMe: "secret bot bio", statusEmoji: "⚡",
    })

    // Repeat empty member.update on already-masked s1 returns exact same state reference;
    // when stale status remains on a masked member, it still clears status.
    expect(apply(afterScoped, {
      type: "community:member.update",
      serverId: "s1",
      memberId: "",
      userId: "b_ext",
      changes: {},
    }).state).toBe(afterScoped)
    const staleStatusHuman = {
      ...afterScoped,
      membersByServer: {
        ...afterScoped.membersByServer,
        s1: [{ ...afterScoped.membersByServer.s1![0]!, statusEmoji: "⚡", statusText: "Working" }],
      },
    }
    const clearedStatus = apply(staleStatusHuman, {
      type: "community:member.update",
      serverId: "s1",
      memberId: "",
      userId: "b_ext",
      changes: {},
    }).state
    expect(clearedStatus.membersByServer.s1?.[0]).toMatchObject({ statusEmoji: null, statusText: null })

    // 2. Global Hide My Bots (profile.update kind: "human") masks all remaining surfaces.
    const afterGlobal = apply(afterScoped, {
      type: "community:profile.update",
      userId: "b_ext",
      name: "ExtBot",
      discriminator: "1001",
      aboutMe: "",
      bannerColor: null,
      kind: "human",
      ownerUserId: null,
    }).state
    expect(afterGlobal.membersByServer.s2?.[0]).toMatchObject({
      userId: "b_ext", kind: "human", statusEmoji: null, statusText: null,
    })
    expect("isBot" in (afterGlobal.membersByServer.s2?.[0] ?? {})).toBe(false)
    expect(afterGlobal.messagesByChannel.c2?.profiles.b_ext).toMatchObject(maskedProfileExpected)
    expect(afterGlobal.friends.profiles.b_ext).toMatchObject(maskedProfileExpected)
    const dm1 = afterGlobal.dms[0]!
    expect("kind" in dm1 ? null : dm1.profile).toMatchObject(maskedProfileExpected)
    const gdm1 = afterGlobal.dms[2]!
    expect("kind" in gdm1 ? gdm1.memberPreviews[0] : null).toMatchObject(maskedProfileExpected)

    // 3. P1-1: Normal human profile.update preserves new aboutMe AND existing custom status across all surfaces.
    const afterHumanUpdate = apply(afterGlobal, {
      type: "community:profile.update",
      userId: "u2",
      name: "FriendRenamed",
      discriminator: "1001",
      aboutMe: "Senior Engineer",
      bannerColor: "#112233",
      kind: "human",
      ownerUserId: null,
    }).state
    expect(afterHumanUpdate.membersByServer.s1?.find((m) => m.userId === "u2")).toMatchObject({
      name: "FriendRenamed", kind: "human", statusEmoji: "🏖️", statusText: "On vacation",
    })
    const expectedHuman = {
      name: "FriendRenamed", aboutMe: "Senior Engineer", bannerColor: "#112233",
      kind: "human", statusEmoji: "🏖️", statusText: "On vacation",
    }
    expect(afterHumanUpdate.messagesByChannel.c1?.profiles.u2).toMatchObject(expectedHuman)
    expect(afterHumanUpdate.friends.profiles.u2).toMatchObject(expectedHuman)
    const dmHuman = afterHumanUpdate.dms[1]!
    expect("kind" in dmHuman ? null : dmHuman.profile).toMatchObject(expectedHuman)
    const gdmHuman = afterHumanUpdate.dms[2]!
    expect("kind" in gdmHuman ? gdmHuman.memberPreviews[1] : null).toMatchObject(expectedHuman)

    // 4. P1-1: Viewer's own bot is NEVER downgraded to human by profile.update { kind: "human" }.
    const afterOwnBotGuard = apply(afterHumanUpdate, {
      type: "community:profile.update",
      userId: "b1",
      name: "HelperRenamed",
      discriminator: "9000",
      aboutMe: "updated own bio",
      bannerColor: null,
      kind: "human",
      ownerUserId: null,
    }).state
    expect(afterOwnBotGuard.membersByServer.s1?.find((m) => m.userId === "b1")).toMatchObject({
      name: "HelperRenamed", kind: "bot", isBot: true, ownerUserId: "u1", statusEmoji: "⚡",
    })
    expect(afterOwnBotGuard.messagesByChannel.c1?.profiles.b1).toMatchObject({
      name: "HelperRenamed", aboutMe: "updated own bio", kind: "bot", ownerUserId: "u1", ownedByViewer: true,
    })

    // 5. R5-P0-1 & P0-B: Global profile.update(kind: "bot") MUST NOT unmask masked external bots in servers,
    // channel messages, non-friend Group DMs, or non-friend historical 1:1 DMs (only public fields sync);
    // own bots and accepted-friend DMs still update cleanly.
    const afterUnmask = apply(afterOwnBotGuard, {
      type: "community:profile.update",
      userId: "b_ext",
      name: "ExtBotRenamed",
      discriminator: "1001",
      aboutMe: "Helper again",
      bannerColor: "#223344",
      kind: "bot",
      ownerUserId: "u_bob",
    }).state
    const stillMaskedExtMember = afterUnmask.membersByServer.s1?.[0]
    expect(stillMaskedExtMember).toMatchObject({ name: "ExtBotRenamed", kind: "human" })
    expect("isBot" in (stillMaskedExtMember ?? {})).toBe(false)
    expect("ownerUserId" in (stillMaskedExtMember ?? {})).toBe(false)
    expect(afterUnmask.messagesByChannel.c1?.profiles.b_ext).toMatchObject({
      name: "ExtBotRenamed", bannerColor: "#223344", kind: "human", aboutMe: "", ownerUserId: null,
    })
    const gdmAfterGlobal = afterUnmask.dms[2]!
    expect("kind" in gdmAfterGlobal ? gdmAfterGlobal.memberPreviews[0] : null).toMatchObject({
      name: "ExtBotRenamed", kind: "human", aboutMe: "", ownerUserId: null,
    })
    const dmAfterGlobal = afterUnmask.dms[0]!
    expect("kind" in dmAfterGlobal ? null : dmAfterGlobal.profile).toMatchObject({
      name: "ExtBotRenamed", kind: "human", aboutMe: "", ownerUserId: null,
    })

    // Accepted friend 1:1 DM DOES promote on profile.update(kind: "bot").
    const withAcceptedFriend: AlookStateSnapshot = {
      ...afterOwnBotGuard,
      friends: {
        ...afterOwnBotGuard.friends,
        accepted: [{ id: "fr_ext", userId: "b_ext", sub: "" }],
      },
      messagesByChannel: {
        ...afterOwnBotGuard.messagesByChannel,
        dm_ext: {
          messages: [mkMsg("m_dm_ext", "dm_ext", 1)],
          profiles: { b_ext: afterOwnBotGuard.messagesByChannel.c1!.profiles.b_ext! },
          hasMoreOlder: false,
          hasMoreNewer: false,
          olderCursor: null,
          newerCursor: null,
          latestSeq: 1,
        },
      },
    }
    const afterFriendDmUnmask = apply(withAcceptedFriend, {
      type: "community:profile.update",
      userId: "b_ext",
      name: "ExtBotFriend",
      discriminator: "1001",
      aboutMe: "Friend bio",
      bannerColor: "#223344",
      kind: "bot",
      ownerUserId: "u_bob",
    }).state
    const friendDm = afterFriendDmUnmask.dms[0]!
    expect("kind" in friendDm ? null : friendDm.profile).toMatchObject({
      name: "ExtBotFriend", kind: "bot", aboutMe: "Friend bio", ownerUserId: "u_bob",
    })
    expect(afterFriendDmUnmask.messagesByChannel.dm_ext?.profiles.b_ext).toMatchObject({
      name: "ExtBotFriend", kind: "bot", aboutMe: "Friend bio", ownerUserId: "u_bob",
    })
    const afterOwnUnmask = apply(afterUnmask, {
      type: "community:profile.update",
      userId: "b1",
      name: "Helper",
      discriminator: "9000",
      aboutMe: "own",
      bannerColor: null,
      kind: "bot",
      ownerUserId: "u1",
    }).state
    expect(afterOwnUnmask.membersByServer.s1?.find((m) => m.userId === "b1")).toMatchObject({
      kind: "bot", isBot: true, ownerUserId: "u1",
    })
  })

  it(
    "R4-P1-3 & P2-1: handles bot.runtime_snapshot/update, fences runRefresh(bots), and guards machine.created",
    async () => {
      const { fx } = createMockFetch()
      const workingBot: AlookStateBot = {
        ...fx.bot, id: "b1", statusEmoji: "⚡", statusText: "Working", presence: "online", machineId: "mach1",
      }
      const otherBot: AlookStateBot = {
        ...fx.bot, id: "b2", name: "Other", statusEmoji: "⚡", statusText: "Working", presence: "online",
      }
      const s0: AlookStateSnapshot = {
        ...createEmptyStateSnapshot(),
        me: fx.me,
        servers: { s1: fx.srv },
        bots: { b1: workingBot, b2: otherBot },
        machines: {
          mach1: {
            ...fx.machine,
            status: "online",
            lastSeenAt: "2026-12-28T01:00:00.000Z",
            availableRuntimes: [{ id: "claude", status: "healthy" }],
          },
        },
        presence: { onlineUserIds: ["b1", "b2"], byServer: { s1: ["b1", "b2"] } },
      }

      // 1. bot.runtime_snapshot marks b1 idle (clears Working), marks absent b2 offline + clears Working,
      // and requests refresh: "bots" when encountering unknown b_new.
      const snapRes = apply(s0, {
        type: "community:bot.runtime_snapshot",
        bots: [
          { botId: "b1", machineId: "mach2", online: true, state: "idle", clones: [] },
          { botId: "b_new", machineId: "mach2", online: true, state: "idle", clones: [] },
        ],
      })
      expect(snapRes.refresh).toBe("bots")
      expect(snapRes.state.bots.b1).toMatchObject({
        presence: "online", machineId: "mach2", statusEmoji: null, statusText: null,
      })
      expect(snapRes.state.bots.b2).toMatchObject({
        presence: "offline", statusEmoji: null, statusText: null,
      })
      expect(snapRes.state.presence.onlineUserIds).not.toContain("b2")

      // 2. R5-P1-4: bot.runtime_update marks removedBotIds offline + clears Working + prunes presence
      // WITHOUT deleting from bots (preserving deactivated bots) and requests refresh: "bots".
      const workingAgain: AlookStateSnapshot = {
        ...snapRes.state,
        bots: {
          ...snapRes.state.bots,
          b1: { ...snapRes.state.bots.b1!, statusEmoji: "⚡", statusText: "Working" },
        },
      }
      const updRes = apply(workingAgain, {
        type: "community:bot.runtime_update",
        bots: [],
        removedBotIds: ["b1"],
      })
      expect(updRes.refresh).toBe("bots")
      expect(updRes.state.bots.b1).toMatchObject({
        presence: "offline",
        statusEmoji: null,
        statusText: null,
      })
      expect(updRes.state.presence.onlineUserIds).not.toContain("b1")

      // 3. P2-1: stale machine.created (offline, lastSeenAt: null or older timestamp) preserves live status.
      const mcRes = apply(s0, {
        type: "community:machine.created",
        tokenId: "tok_1",
        machine: { ...fx.machine, status: "offline", lastSeenAt: null, availableRuntimes: [] },
      }).state
      expect(mcRes.machines.mach1).toMatchObject({
        status: "online",
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "claude", status: "healthy" }],
      })
      const mcOlderOnline = apply(s0, {
        type: "community:machine.created",
        tokenId: "tok_2",
        machine: {
          ...fx.machine,
          status: "offline",
          lastSeenAt: "2026-12-28T00:30:00.000Z",
          availableRuntimes: [{ id: "codex", status: "healthy" }],
        },
      }).state
      expect(mcOlderOnline.machines.mach1).toMatchObject({
        status: "online",
        lastSeenAt: "2026-12-28T01:00:00.000Z",
        availableRuntimes: [{ id: "codex", status: "healthy" }],
      })
      const sOff: AlookStateSnapshot = {
        ...s0,
        machines: {
          mach1: { ...fx.machine, status: "offline", lastSeenAt: "2026-12-28T02:00:00.000Z", availableRuntimes: [] },
        },
      }
      const mcOlderOff = apply(sOff, {
        type: "community:machine.created",
        tokenId: "tok_3",
        machine: { ...fx.machine, status: "offline", lastSeenAt: "2026-12-28T01:00:00.000Z", availableRuntimes: [] },
      }).state
      expect(mcOlderOff.machines.mach1).toMatchObject({
        status: "offline",
        lastSeenAt: "2026-12-28T02:00:00.000Z",
      })

      // 4. End-to-end runRefresh("bots") replays in-flight presence/status/runtime_update events over stale HTTP.
      let botsCalls = 0
      let resolveRefresh!: (res: Response) => void
      const { fetcher } = createMockFetch({
        "/api/community/bots": () => {
          botsCalls += 1
          if (botsCalls === 1) return jsonRes({ bots: [workingBot, otherBot] })
          return new Promise<Response>((r) => { resolveRefresh = r })
        },
      })
      const liveState = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await liveState.start()
        await flush()
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        // Trigger runRefresh("bots") via bot.model_changed.
        ws.emitEvent({ type: "community:bot.model_changed", botId: "b1", runtimeConfigRevision: 2 })
        await flush()
        expect(botsCalls).toBe(2)

        // While GET /bots is in-flight, b1 goes offline and b2 is deactivated/removed via runtime_update.
        ws.emitEvent({ type: "community:presence.update", userId: "b1", online: false })
        ws.emitEvent({ type: "community:bot.runtime_update", bots: [], removedBotIds: ["b2"] })
        await flush()

        // Stale HTTP response still reports b1 online+Working and b2 active; replay marks both offline+cleared
        // and schedules trailing refresh because removedBotIds requested refresh: "bots".
        resolveRefresh(jsonRes({
          bots: [
            { ...workingBot, runtimeConfigRevision: 2 },
            otherBot,
          ],
        }))
        await flush()

        expect(liveState.getSnapshot().bots.b1).toMatchObject({
          presence: "offline",
          statusEmoji: null,
          statusText: null,
          runtimeConfigRevision: 2,
        })
        expect(liveState.getSnapshot().bots.b2).toMatchObject({
          presence: "offline",
          statusEmoji: null,
          statusText: null,
        })
      } finally {
        liveState.close()
      }
    },
  )

  it(
    "R5-P0-1/P1-2/P1-3/P1-4: blocks cross-server unmask, masks threads, prunes pages/friends, keeps deactivated bots",
    async () => {
      const fx = makeFixtures()
      const visibleBot: CommunityResourceProfile = {
        ...fx.friend,
        id: "b_ext",
        name: "ExtBot",
        aboutMe: "secret bio",
        kind: "bot",
        ownerUserId: "u_bob",
        ownerHandle: "Bob#0002",
        ownedByViewer: false,
        botRuntime: "claude",
        statusEmoji: "⚡",
        statusText: "Working",
      }
      const maskedBot: CommunityResourceProfile = {
        ...visibleBot,
        aboutMe: "",
        kind: "human",
        ownerUserId: null,
        ownerHandle: null,
        botRuntime: null,
        statusEmoji: null,
        statusText: null,
      }
      const msgPage = (
        channelId: string,
        messages: ReturnType<typeof mkMsg>[],
        profiles: Record<string, CommunityResourceProfile>,
      ) => ({
        messages,
        profiles,
        hasMoreOlder: false,
        hasMoreNewer: false,
        olderCursor: null,
        newerCursor: null,
        latestSeq: messages.at(-1)?.seq ?? 0,
      })

      // 1. P0-1: Global profile.update(kind: "bot") updates visible s1 + accepted friend Group DM
      // while NEVER unmasking masked s2 or non-friend Group DM.
      const sP01: AlookStateSnapshot = {
        ...baseState(),
        servers: { s1: fx.srv, s2: { ...fx.srv, id: "s2", name: "S2" } },
        channels: {
          c1: fx.ch1,
          c2: mkCh("c2", "s2"),
          gdm1: fx.gdmCh,
        },
        membersByServer: {
          s1: [{
            ...visibleBot,
            id: "m_s1", userId: "b_ext", role: "member", status: "online", sub: "", isBot: true,
            ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
          }],
          s2: [{
            ...maskedBot,
            id: "m_s2", userId: "b_ext", role: "member", status: "online", sub: "",
            ownerUserId: undefined, statusEmoji: null, statusText: null,
          }],
        },
        messagesByChannel: {
          c1: msgPage("c1", [mkMsg("m1", "c1", 1)], { b_ext: visibleBot }),
          c2: msgPage("c2", [mkMsg("m2", "c2", 1)], { b_ext: maskedBot }),
          gdm1: msgPage("gdm1", [mkMsg("m3", "gdm1", 1)], { b_ext: maskedBot }),
        },
        dms: [{ ...fx.gdm, id: "gdm1", memberPreviews: [maskedBot] }],
      }
      const afterP01 = apply(sP01, {
        type: "community:profile.update",
        userId: "b_ext",
        name: "ExtBotV2",
        discriminator: "1001",
        aboutMe: "leaked bio",
        bannerColor: "#abcdef",
        kind: "bot",
        ownerUserId: "u_bob",
      }).state
      expect(afterP01.membersByServer.s1?.[0]).toMatchObject({ name: "ExtBotV2", kind: "bot" })
      expect(afterP01.messagesByChannel.c1?.profiles.b_ext).toMatchObject({
        name: "ExtBotV2", kind: "bot", aboutMe: "leaked bio", ownerUserId: "u_bob",
      })
      expect(afterP01.membersByServer.s2?.[0]).toMatchObject({ name: "ExtBotV2", kind: "human" })
      expect(afterP01.messagesByChannel.c2?.profiles.b_ext).toMatchObject({
        name: "ExtBotV2", kind: "human", aboutMe: "", ownerUserId: null, bannerColor: "#abcdef",
      })
      expect(afterP01.messagesByChannel.gdm1?.profiles.b_ext).toMatchObject({
        name: "ExtBotV2", kind: "human", aboutMe: "", ownerUserId: null,
      })
      const gdmPreview = afterP01.dms[0]!
      expect("kind" in gdmPreview ? gdmPreview.memberPreviews[0] : null).toMatchObject({
        name: "ExtBotV2", kind: "human", aboutMe: "", ownerUserId: null,
      })

      // 2. P1-2: Server-scoped member.update masks un-indexed child thread (absent from s.channels) fail-closed,
      // while sparing threads resolved to another server (via loaded parent message) and DM threads.
      const parentS2Msg = {
        ...mkMsg("m_p2", "c2", 1),
        thread: { id: "th_s2", name: "S2 thread", messageCount: 1, participants: [] },
      }
      const parentDmMsg = {
        ...mkMsg("m_dm", "dm1", 1),
        thread: { id: "th_dm", name: "DM thread", messageCount: 1, participants: [] },
      }
      const sP12: AlookStateSnapshot = {
        ...sP01,
        dms: [fx.dm],
        messagesByChannel: {
          c2: msgPage("c2", [parentS2Msg], { b_ext: visibleBot }),
          dm1: msgPage("dm1", [parentDmMsg], { b_ext: visibleBot }),
          th_unknown_s1: msgPage("th_unknown_s1", [mkMsg("m_t1", "th_unknown_s1", 1)], { b_ext: visibleBot }),
          th_s2: msgPage("th_s2", [mkMsg("m_t2", "th_s2", 1)], { b_ext: visibleBot }),
          th_dm: msgPage("th_dm", [mkMsg("m_td", "th_dm", 1)], { b_ext: visibleBot }),
        },
      }
      const afterP12 = apply(sP12, {
        type: "community:member.update",
        serverId: "s1",
        memberId: "",
        userId: "b_ext",
        changes: {},
      }).state
      expect(afterP12.messagesByChannel.th_unknown_s1?.profiles.b_ext).toMatchObject({
        kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null,
      })
      expect(afterP12.messagesByChannel.th_s2?.profiles.b_ext?.kind).toBe("bot")
      expect(afterP12.messagesByChannel.th_dm?.profiles.b_ext?.kind).toBe("bot")

      // 3. P1-3 (messages): loadChannel(older=false) prunes unreferenced old bot profile while retaining
      // profiles referenced by live-tail messages (authorId, replyTo, thread participants, approval).
      let listCall = 0
      let friendsRemoved = false
      let deactivatedBotsCall = 0
      const uTailReply: CommunityResourceProfile = { ...fx.friend, id: "u_rep", name: "Replier" }
      const uTailPart: CommunityResourceProfile = { ...fx.friend, id: "u_part", name: "Participant" }
      const uTailAppr: CommunityResourceProfile = { ...fx.friend, id: "u_appr", name: "Approver" }
      const deactivatedBot = { ...fx.bot, id: "b_deact", name: "DeactBot", isActive: true, presence: "online" }
      const deletedBot = { ...fx.bot, id: "b_del", name: "DelBot", isActive: true, presence: "online" }
      const { fetcher } = createMockFetch({
        "/api/community/channels/c1/messages": () => {
          listCall += 1
          if (listCall === 1) {
            return jsonRes({
              ...fx.msgPage([mkMsg("m1", "c1", 1)], 1),
              profiles: [visibleBot, fx.friend],
            })
          }
          return jsonRes({
            ...fx.msgPage([mkMsg("m2", "c1", 2)], 2),
            profiles: [fx.friend],
          })
        },
        "/api/community/friends/accepted": () => jsonRes({
          contractVersion: C,
          friends: friendsRemoved
            ? [{ id: "f_u2", userId: "u2", sub: "" }]
            : [
                { id: "f_u2", userId: "u2", sub: "" },
                { id: "f_b", userId: "b_ext", sub: "" },
              ],
          resources: { ...fx.bundle, profiles: friendsRemoved ? [fx.friend] : [fx.friend, visibleBot] },
        }),
        "/api/community/friends/pending": () => jsonRes({
          contractVersion: C,
          pending: [{ id: "p_u3", userId: "u_pend", kind: "incoming", sub: "" }],
          resources: { ...fx.bundle, profiles: [{ ...fx.friend, id: "u_pend", name: "Pending" }] },
        }),
        "/api/community/friends/blocked": () => jsonRes({
          contractVersion: C,
          blocked: [{ id: "blk_u4", userId: "u_blk", sub: "" }],
          resources: { ...fx.bundle, profiles: [{ ...fx.friend, id: "u_blk", name: "Blocked" }] },
        }),
        "/api/community/bots": () => {
          deactivatedBotsCall += 1
          if (deactivatedBotsCall === 1) return jsonRes({ bots: [deactivatedBot, deletedBot] })
          return jsonRes({ bots: [{ ...deactivatedBot, isActive: false, presence: "offline" }] })
        },
      })
      const live = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await live.start()
        await live.loadChannel("c1")
        await flush()
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        expect(live.getSnapshot().messagesByChannel.c1?.profiles.b_ext?.kind).toBe("bot")
        expect(live.getSnapshot().friends.profiles.b_ext?.kind).toBe("bot")

        // Emit a live-tail message (seq 3) referencing u_rep, u_part, u_appr; reload page (latestSeq 2) drops b_ext
        // while keeping live-tail referenced profiles.
        ws.emitEvent({
          type: "community:message.create",
          schemaVersion: C,
          channelId: "c1",
          serverId: "s1",
          message: {
            ...mkMsg("m3", "c1", 3),
            replyTo: { id: "m2", authorId: "u_rep", deleted: false },
            thread: { id: "th_live", name: "Live", messageCount: 1, participants: [{ id: "u_part" }] },
            approval: { otherProfile: { id: "u_appr" }, botProfile: null, waitingOnProfile: null },
          },
          profiles: [uTailReply, uTailPart, uTailAppr],
        })
        await flush()
        await live.loadChannel("c1")
        const c1Profiles = live.getSnapshot().messagesByChannel.c1?.profiles ?? {}
        expect(c1Profiles.b_ext).toBeUndefined()
        expect(c1Profiles.u2).toBeDefined()
        expect(c1Profiles.u_rep).toBeDefined()
        expect(c1Profiles.u_part).toBeDefined()
        expect(c1Profiles.u_appr).toBeDefined()

        // 4. P1-3 (friends): Unfriending b_ext + refresh prunes b_ext from friends.profiles
        // while keeping active accepted, pending, and blocked profiles.
        friendsRemoved = true
        ws.emitEvent({ type: "community:friend.unblock", userId: "u2" })
        await flush()
        await flush()
        expect(live.getSnapshot().friends.profiles.b_ext).toBeUndefined()
        expect(live.getSnapshot().friends.profiles.u2).toBeDefined()
        expect(live.getSnapshot().friends.profiles.u_pend).toBeDefined()
        expect(live.getSnapshot().friends.profiles.u_blk).toBeDefined()

        // 5. P1-4: runtime_update removedBotIds keeps deactivated bot (isActive: false) after GET /bots
        // while removing truly deleted bot.
        ws.emitEvent({
          type: "community:bot.runtime_update",
          bots: [],
          removedBotIds: ["b_deact", "b_del"],
        })
        await flush()
        await flush()
        expect(live.getSnapshot().bots.b_deact).toMatchObject({
          id: "b_deact", isActive: false, presence: "offline",
        })
        expect(live.getSnapshot().bots.b_del).toBeUndefined()
      } finally {
        live.close()
      }
    },
  )

  it(
    "R6 B-P1-6 & B-P2-1: masks DM/Group DM/side-thread bots on friend loss and resolves DM side-thread surface",
    async () => {
      const { fx } = createMockFetch()
      const botVisible: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "bot",
        ownerUserId: "u_bob",
        ownerHandle: "Bob#2222",
        ownedByViewer: false,
        botRuntime: "claude",
        aboutMe: "secret bio",
        statusEmoji: "⚡",
        statusText: "Working",
      }
      const botMasked: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "human",
        ownerUserId: null,
        ownerHandle: null,
        ownedByViewer: false,
        botRuntime: null,
        aboutMe: "",
        statusEmoji: null,
        statusText: null,
      }
      const ownBotProf: CommunityResourceProfile = {
        ...mkProfile("b1", "Helper"),
        kind: "bot",
        ownerUserId: "u1",
        ownerHandle: "Owner#1001",
        ownedByViewer: true,
        botRuntime: "claude",
        aboutMe: "own bio",
        statusEmoji: "⚡",
        statusText: "Working",
      }
      const msgPage = (
        messages: ReturnType<typeof mkMsg>[],
        profiles: Record<string, CommunityResourceProfile>,
      ) => ({
        messages,
        profiles,
        hasMoreOlder: false,
        hasMoreNewer: false,
        olderCursor: null,
        newerCursor: null,
        latestSeq: messages.at(-1)?.seq ?? 0,
      })
      const parentDmMsg = {
        ...mkMsg("m_dm_p", "dm_ext", 1),
        thread: { id: "th_dm", name: "DM side", messageCount: 1, participants: [] },
      }
      const s0: AlookStateSnapshot = {
        ...baseState(),
        servers: { s1: fx.srv },
        channels: { c1: fx.ch1, dm_ext: { ...fx.dmCh, id: "dm_ext" }, gdm_ext: { ...fx.gdmCh, id: "gdm_ext" } },
        bots: { b1: fx.bot },
        friends: {
          accepted: [
            { id: "fr_ext", userId: "b_ext", sub: "" },
            { id: "fr_own", userId: "b1", sub: "" },
          ],
          pending: [],
          blocked: [],
          profiles: { b_ext: botVisible, b1: ownBotProf },
        },
        dms: [
          { ...fx.dm, id: "dm_ext", userId: "b_ext", profile: botVisible },
          { ...fx.dm, id: "dm_own", userId: "b1", profile: ownBotProf },
          { ...fx.gdm, id: "gdm_ext", memberPreviews: [botVisible, ownBotProf] },
        ],
        membersByServer: {
          s1: [{
            ...botVisible,
            id: "m_s1", userId: "b_ext", role: "member", status: "online", sub: "", isBot: true,
            ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
          }],
        },
        messagesByChannel: {
          c1: msgPage([mkMsg("m1", "c1", 1)], { b_ext: botVisible }),
          dm_ext: msgPage([parentDmMsg], { b_ext: botVisible, b1: ownBotProf }),
          th_dm: msgPage([mkMsg("m_th", "th_dm", 1)], { b_ext: botMasked, b1: ownBotProf }),
        },
      }

      // 1. B-P2-1: profile.update(kind: "bot") promotes accepted friend inside a DM side thread (th_dm).
      const afterThreadPromote = apply(s0, {
        type: "community:profile.update",
        userId: "b_ext",
        name: "ExtBot",
        discriminator: "1001",
        aboutMe: "Thread bio",
        bannerColor: null,
        kind: "bot",
        ownerUserId: "u_bob",
      }).state
      expect(afterThreadPromote.messagesByChannel.th_dm?.profiles.b_ext).toMatchObject({
        kind: "bot", aboutMe: "Thread bio", ownerUserId: "u_bob",
      })

      // 2. B-P1-6 & R2 P1-2: friend.remove immediately masks b_ext on DM, Group DM, DM channel, DM side thread,
      // AND s.friends.profiles[b_ext], requests refresh: "friends", leaves shared server s1 & own bot b1 intact.
      const remRes = apply(afterThreadPromote, { type: "community:friend.remove", friendshipId: "fr_ext" })
      expect(remRes.refresh).toBe("friends")
      expect(remRes.state.friends.accepted.map((f) => f.userId)).toEqual(["b1"])
      expect(remRes.state.friends.profiles.b_ext).toMatchObject({
        kind: "human", aboutMe: "", ownerUserId: null, ownerHandle: null,
        ownedByViewer: false, botRuntime: null, statusEmoji: null, statusText: null,
      })
      expect(remRes.state.friends.profiles.b1).toMatchObject({
        kind: "bot", ownerUserId: "u1", ownedByViewer: true, statusEmoji: "⚡", statusText: "Working",
      })
      const dmAfterRem = remRes.state.dms[0]!
      expect("kind" in dmAfterRem ? null : dmAfterRem.profile).toMatchObject({
        kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null, statusText: null,
      })
      const gdmAfterRem = remRes.state.dms[2]!
      expect("kind" in gdmAfterRem ? gdmAfterRem.memberPreviews[0] : null).toMatchObject({
        kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null,
      })
      expect(remRes.state.messagesByChannel.dm_ext?.profiles.b_ext).toMatchObject({
        kind: "human", aboutMe: "", ownerUserId: null,
      })
      expect(remRes.state.messagesByChannel.th_dm?.profiles.b_ext).toMatchObject({
        kind: "human", aboutMe: "", ownerUserId: null,
      })
      expect(remRes.state.membersByServer.s1?.[0]?.kind).toBe("bot")
      expect(remRes.state.messagesByChannel.c1?.profiles.b_ext?.kind).toBe("bot")

      // 3. B-P1-6 & R2 P1-2: friend.block synchronously masks s.friends.profiles[b_ext] and spares own bot b1.
      const blkRes = apply(afterThreadPromote, { type: "community:friend.block", userId: "b_ext" })
      expect(blkRes.refresh).toBe("friends")
      expect(blkRes.state.friends.profiles.b_ext).toMatchObject({
        kind: "human", aboutMe: "", ownerUserId: null, botRuntime: null, statusEmoji: null, statusText: null,
      })
      expect(blkRes.state.messagesByChannel.dm_ext?.profiles.b_ext?.kind).toBe("human")
      expect(blkRes.state.messagesByChannel.c1?.profiles.b_ext?.kind).toBe("bot")
      const ownBlkRes = apply(afterThreadPromote, { type: "community:friend.block", userId: "b1" })
      expect(ownBlkRes.state.friends.profiles.b1?.kind).toBe("bot")
      expect(ownBlkRes.state.messagesByChannel.dm_ext?.profiles.b1?.kind).toBe("bot")

      // 3b. R2 P1-1: friend.remove & friend.block on a human with aboutMe + custom status MUST preserve them!
      const humanRich: CommunityResourceProfile = {
        ...mkProfile("u_human", "Alice"),
        kind: "human",
        aboutMe: "Human bio stays",
        statusEmoji: "☕",
        statusText: "Coffee break",
      }
      const parentHumanDmMsg = {
        ...mkMsg("m_hdm_p", "dm_human", 1),
        thread: { id: "th_human", name: "Human thread", messageCount: 1, participants: [] },
      }
      const sHuman: AlookStateSnapshot = {
        ...s0,
        channels: { ...s0.channels, dm_human: { ...fx.dmCh, id: "dm_human" } },
        friends: {
          accepted: [{ id: "fr_human", userId: "u_human", sub: "" }],
          pending: [],
          blocked: [],
          profiles: { u_human: humanRich },
        },
        dms: [
          { ...fx.dm, id: "dm_human", userId: "u_human", profile: humanRich },
          { ...fx.gdm, id: "gdm_ext", memberPreviews: [humanRich, ownBotProf] },
        ],
        messagesByChannel: {
          dm_human: msgPage([parentHumanDmMsg], { u_human: humanRich }),
          th_human: msgPage([mkMsg("m_hth", "th_human", 1)], { u_human: humanRich }),
        },
      }
      for (const ev of [
        { type: "community:friend.remove", friendshipId: "fr_human" },
        { type: "community:friend.block", userId: "u_human" },
      ]) {
        const res = apply(sHuman, ev).state
        const dmH = res.dms[0]!
        expect("kind" in dmH ? null : dmH.profile).toMatchObject({
          aboutMe: "Human bio stays", statusEmoji: "☕", statusText: "Coffee break",
        })
        const gdmH = res.dms[1]!
        expect("kind" in gdmH ? gdmH.memberPreviews[0] : null).toMatchObject({
          aboutMe: "Human bio stays", statusEmoji: "☕", statusText: "Coffee break",
        })
        expect(res.messagesByChannel.dm_human?.profiles.u_human).toMatchObject({
          aboutMe: "Human bio stays", statusEmoji: "☕", statusText: "Coffee break",
        })
        expect(res.messagesByChannel.th_human?.profiles.u_human).toMatchObject({
          aboutMe: "Human bio stays", statusEmoji: "☕", statusText: "Coffee break",
        })
        expect(res.friends.profiles.u_human).toMatchObject({
          aboutMe: "Human bio stays", statusEmoji: "☕", statusText: "Coffee break",
        })
      }

      // 4. B-P1-6, R2 P1-1 & R2 P2-2: runRefresh("friends") masks non-owned DM bots absent from authoritative
      // accepted (even when cold-started without prevAccepted), while preserving humans and accepted/own bots.
      const { fetcher } = createMockFetch({
        "/api/community/users/me/dms": () => jsonRes({
          conversations: [
            { ...fx.dm, id: "dm_ext", userId: "b_ext", profile: botVisible },
            { ...fx.dm, id: "dm_human", userId: "u_human", profile: humanRich },
            { ...fx.dm, id: "dm_own", userId: "b1", profile: ownBotProf },
            { ...fx.gdm, id: "gdm_mix", memberPreviews: [botVisible, humanRich, ownBotProf] },
          ],
        }),
        "/api/community/friends/accepted": () => jsonRes({
          contractVersion: C,
          friends: [],
          resources: { ...fx.bundle, profiles: [] },
        }),
        "/api/community/friends/blocked": () => jsonRes({
          contractVersion: C,
          blocked: [],
          resources: { ...fx.bundle, profiles: [] },
        }),
      })
      const live = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await live.start()
        await flush()
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        ws.emitEvent({ type: "community:friend.unblock", userId: "other" })
        await flush()
        await flush()
        const snap = live.getSnapshot()
        const dmBot = snap.dms.find((d) => d.id === "dm_ext")!
        expect("kind" in dmBot ? null : dmBot.profile).toMatchObject({
          kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null, statusText: null,
        })
        const dmHuman = snap.dms.find((d) => d.id === "dm_human")!
        expect("kind" in dmHuman ? null : dmHuman.profile).toMatchObject({
          kind: "human", aboutMe: "Human bio stays", statusEmoji: "☕", statusText: "Coffee break",
        })
        const dmOwn = snap.dms.find((d) => d.id === "dm_own")!
        expect("kind" in dmOwn ? null : dmOwn.profile).toMatchObject({
          kind: "bot", ownerUserId: "u1", aboutMe: "own bio",
        })
        const gdmMix = snap.dms.find((d) => d.id === "gdm_mix")!
        expect("kind" in gdmMix ? gdmMix.memberPreviews[0] : null).toMatchObject({ kind: "human", aboutMe: "" })
        expect("kind" in gdmMix ? gdmMix.memberPreviews[1] : null).toMatchObject({
          kind: "human", aboutMe: "Human bio stays", statusEmoji: "☕", statusText: "Coffee break",
        })
      } finally {
        live.close()
      }
    },
  )

  it(
    "R6 B-P1-7, B-P2-2 & B-P2-3: syncs status/presence/snapshot/runtime/identity across 4 surfaces & cleans leave",
    () => {
      const { fx } = createMockFetch()
      const botVis: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "bot",
        ownerUserId: "u_bob",
        statusEmoji: null,
        statusText: null,
      }
      const botHid: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "human",
        ownerUserId: null,
        statusEmoji: null,
        statusText: null,
      }
      const human: CommunityResourceProfile = {
        ...mkProfile("u2", "Alice"),
        kind: "human",
        statusEmoji: "☕",
        statusText: "Lunch",
      }
      const ownBotProf: CommunityResourceProfile = {
        ...mkProfile("b1", "Helper"),
        kind: "bot",
        ownerUserId: "u1",
        ownedByViewer: true,
        statusEmoji: "⚡",
        statusText: "Working",
      }
      const mkPage = (chId: string, profiles: Record<string, CommunityResourceProfile>) => ({
        messages: [mkMsg(`m_${chId}`, chId, 1)],
        profiles,
        hasMoreOlder: false,
        hasMoreNewer: false,
        olderCursor: null,
        newerCursor: null,
        latestSeq: 1,
      })
      let s: AlookStateSnapshot = {
        ...baseState(),
        servers: { s1: fx.srv, s2: { ...fx.srv, id: "s2", name: "S2" } },
        channels: { c1: fx.ch1, c2: mkCh("c2", "s2"), dm1: fx.dmCh, gdm1: fx.gdmCh },
        bots: {
          b1: { ...fx.bot, id: "b1", presence: "online", statusEmoji: "⚡", statusText: "Working" },
        },
        presence: {
          onlineUserIds: ["u1", "u2", "b1", "b_ext", "b_ghost"],
          byServer: { s1: ["u1", "u2", "b1", "b_ext", "b_ghost"], s2: ["b_ext"] },
        },
        membersByServer: {
          s1: [
            {
              ...botVis,
              id: "ms1_b", userId: "b_ext", role: "member", status: "offline", sub: "", isBot: true,
              ownerUserId: "u_bob", statusEmoji: null, statusText: null,
            },
            {
              ...ownBotProf,
              id: "ms1_o", userId: "b1", role: "member", status: "online", sub: "", isBot: true,
              ownerUserId: "u1", statusEmoji: "⚡", statusText: "Working",
            },
            {
              ...human, id: "ms1_h", userId: "u2", role: "member", status: "online", sub: "",
              ownerUserId: undefined, statusEmoji: "☕", statusText: "Lunch",
            },
          ],
          s2: [
            {
              ...botHid, id: "ms2_b", userId: "b_ext", role: "member", status: "offline", sub: "",
              ownerUserId: undefined, statusEmoji: null, statusText: null,
            },
          ],
        },
        messagesByChannel: {
          c1: mkPage("c1", { b_ext: botVis, b1: ownBotProf, u2: human }),
          c2: mkPage("c2", { b_ext: botHid }),
          dm1: mkPage("dm1", { b_ext: botVis, b1: ownBotProf, u2: human }),
        },
        friends: {
          accepted: [{ id: "fr_u2", userId: "u2", sub: "" }],
          pending: [],
          blocked: [],
          profiles: { b_ext: botVis, b1: ownBotProf, u2: human },
        },
        dms: [
          { ...fx.dm, id: "dm1", userId: "b_ext", profile: botVis },
          { ...fx.gdm, id: "gdm1", memberPreviews: [botHid, ownBotProf, human] },
        ],
      }

      // 1. B-P1-7 status.update: visible bot surfaces get Working; masked surfaces (s2, c2, gdm1[0]) do NOT!
      s = apply(s, {
        type: "community:status.update",
        userId: "b_ext",
        statusEmoji: "⚡",
        statusText: "Working",
        isBot: true,
      }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ statusEmoji: "⚡", statusText: "Working" })
      expect(s.messagesByChannel.c1?.profiles.b_ext).toMatchObject({ statusEmoji: "⚡", statusText: "Working" })
      expect(s.friends.profiles.b_ext).toMatchObject({ statusEmoji: "⚡", statusText: "Working" })
      const dmVis = s.dms[0]!
      expect("kind" in dmVis ? null : dmVis.profile).toMatchObject({ statusEmoji: "⚡", statusText: "Working" })
      expect(s.membersByServer.s2?.[0]).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.messagesByChannel.c2?.profiles.b_ext).toMatchObject({ statusEmoji: null, statusText: null })
      const gdmHid = s.dms[1]!
      expect("kind" in gdmHid ? gdmHid.memberPreviews[0] : null).toMatchObject({
        statusEmoji: null, statusText: null,
      })

      // Human status.update syncs across all 4 surfaces.
      s = apply(s, {
        type: "community:status.update",
        userId: "u2",
        statusEmoji: "🚀",
        statusText: "Shipping",
      }).state
      expect(s.membersByServer.s1?.[2]).toMatchObject({ statusEmoji: "🚀", statusText: "Shipping" })
      expect(s.messagesByChannel.c1?.profiles.u2).toMatchObject({ statusEmoji: "🚀", statusText: "Shipping" })
      expect(s.friends.profiles.u2).toMatchObject({ statusEmoji: "🚀", statusText: "Shipping" })

      // 2. B-P1-7 presence.update: online updates member status; offline clears Working across 4 surfaces
      // while preserving human custom status.
      s = apply(s, { type: "community:presence.update", userId: "b_ext", online: true }).state
      expect(s.membersByServer.s1?.[0]?.status).toBe("online")
      expect(s.membersByServer.s2?.[0]?.status).toBe("online")
      s = apply(s, { type: "community:presence.update", userId: "b_ext", online: false }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ status: "offline", statusEmoji: null, statusText: null })
      expect(s.messagesByChannel.c1?.profiles.b_ext).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.friends.profiles.b_ext).toMatchObject({ statusEmoji: null, statusText: null })
      const dmOff = s.dms[0]!
      expect("kind" in dmOff ? null : dmOff.profile).toMatchObject({ statusEmoji: null, statusText: null })
      s = apply(s, { type: "community:presence.update", userId: "u2", online: false }).state
      expect(s.membersByServer.s1?.[2]).toMatchObject({ status: "offline", statusEmoji: "🚀", statusText: "Shipping" })

      // 3. B-P1-7 presence.snapshot: syncs membersByServer.status + botStatuses for ALL covered users,
      // respects Hide My Bots on masked s2, and scoped direct snapshot clears DM without clearing visible s1.
      s = apply(s, {
        type: "community:presence.snapshot",
        serverId: "s1",
        onlineUserIds: ["b_ext", "b1"],
        scopeUserIds: ["b_ext", "b1", "u2"],
        botStatuses: [{ userId: "b_ext", statusEmoji: "⚡", statusText: "Working" }],
      }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ status: "online", statusEmoji: "⚡", statusText: "Working" })
      expect(s.membersByServer.s2?.[0]).toMatchObject({ status: "online", statusEmoji: null, statusText: null })
      expect(s.messagesByChannel.c1?.profiles.b_ext).toMatchObject({ statusEmoji: "⚡", statusText: "Working" })
      expect(s.messagesByChannel.c2?.profiles.b_ext).toMatchObject({ statusEmoji: null, statusText: null })
      // Direct-scoped snapshot with empty botStatuses clears DM Working while keeping visible online s1 Working!
      s = apply(s, {
        type: "community:presence.snapshot",
        scope: "direct",
        onlineUserIds: ["b_ext"],
        scopeUserIds: ["b_ext"],
        botStatuses: [],
      }).state
      const dmDirect = s.dms[0]!
      expect("kind" in dmDirect ? null : dmDirect.profile).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.friends.profiles.b_ext).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.membersByServer.s1?.[0]).toMatchObject({ statusEmoji: "⚡", statusText: "Working" })

      // 4. B-P1-7 applyBotRuntimeEntries: idle/removedBotIds syncs membersByServer.status & clears 4-surface Working.
      s = apply(s, {
        type: "community:bot.runtime_update",
        bots: [{ botId: "b1", machineId: "mach1", online: true, state: "idle", clones: [] }],
      }).state
      expect(s.membersByServer.s1?.[1]).toMatchObject({ status: "online", statusEmoji: null, statusText: null })
      expect(s.messagesByChannel.c1?.profiles.b1).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.friends.profiles.b1).toMatchObject({ statusEmoji: null, statusText: null })
      const gdmIdle = s.dms[1]!
      expect("kind" in gdmIdle ? gdmIdle.memberPreviews[1] : null).toMatchObject({
        statusEmoji: null, statusText: null,
      })

      // 5. B-P2-2 identity.update: syncs avatar & avatarVersion across all 4 surfaces.
      s = apply(s, {
        type: "community:identity.update",
        userId: "b_ext",
        avatar: "/img/b_ext.png",
        avatarVersion: 5,
      }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ avatar: "/img/b_ext.png", avatarVersion: 5 })
      expect(s.membersByServer.s2?.[0]).toMatchObject({ avatar: "/img/b_ext.png", avatarVersion: 5 })
      expect(s.messagesByChannel.c1?.profiles.b_ext).toMatchObject({ avatar: "/img/b_ext.png", avatarVersion: 5 })
      expect(s.friends.profiles.b_ext).toMatchObject({ avatar: "/img/b_ext.png", avatarVersion: 5 })
      const dmAv = s.dms[0]!
      expect("kind" in dmAv ? null : dmAv.profile).toMatchObject({ avatar: "/img/b_ext.png", avatarVersion: 5 })
      const gdmAv = s.dms[1]!
      expect("kind" in gdmAv ? gdmAv.memberPreviews[0] : null).toMatchObject({
        avatar: "/img/b_ext.png", avatarVersion: 5,
      })
      // Repeat same identity update is reference-preserving no-op.
      expect(apply(s, {
        type: "community:identity.update",
        userId: "b_ext",
        avatar: "/img/b_ext.png",
        avatarVersion: 5,
      }).state).toBe(s)

      // 6. B-P2-3: member.leave prunes presence.byServer[serverId], and updatePresenceForUser(false) prunes
      // an absent user (b_ghost) from presence.byServer even when membersByServer[s1] is loaded without them.
      s = apply(s, { type: "community:member.leave", serverId: "s1", userId: "b_ext" }).state
      expect(s.membersByServer.s1?.some((m) => m.userId === "b_ext")).toBe(false)
      expect(s.presence.byServer.s1).not.toContain("b_ext")
      s = apply(s, { type: "community:presence.update", userId: "b_ghost", online: false }).state
      expect(s.presence.onlineUserIds).not.toContain("b_ghost")
      expect(s.presence.byServer.s1).not.toContain("b_ghost")
    },
  )

  it(
    "R7 B-P0-1, B-P1-1 & B-P2-3: guards Idle/custom/clear status.update, non-auth snapshot, and machine.removed",
    () => {
      const { fx } = createMockFetch()
      const botVis: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "bot", ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
      }
      const botDisguised: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "human", ownerUserId: null, statusEmoji: "☕", statusText: "Disguised",
      }
      const unknownBotDisguised: CommunityResourceProfile = {
        ...mkProfile("b_only_hid", "HiddenOnlyBot"),
        kind: "human", ownerUserId: null, statusEmoji: "☕", statusText: "KeepMe",
      }
      const dmOnlyKnownBot: CommunityResourceProfile = {
        ...mkProfile("b_dm_known", "DmKnownBot"),
        kind: "bot", ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
      }
      const dmOnlyKnownDisguised: CommunityResourceProfile = {
        ...mkProfile("b_dm_known", "DmKnownBot"),
        kind: "human", ownerUserId: null, statusEmoji: "☕", statusText: "MaskedDmBot",
      }
      const ownBotProf: CommunityResourceProfile = {
        ...mkProfile("b1", "Helper"),
        kind: "bot", ownerUserId: "u1", ownedByViewer: true, statusEmoji: "⚡", statusText: "Working",
      }
      const human: CommunityResourceProfile = {
        ...mkProfile("u2", "Alice"),
        kind: "human", statusEmoji: "☕", statusText: "Lunch",
      }
      const mkPage = (chId: string, profiles: Record<string, CommunityResourceProfile>) => ({
        messages: [mkMsg(`m_${chId}`, chId, 1)],
        profiles,
        hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null, latestSeq: 1,
      })
      let s: AlookStateSnapshot = {
        ...baseState(),
        servers: { s1: fx.srv, s2: { ...fx.srv, id: "s2", name: "S2" } },
        channels: { c1: fx.ch1, c2: mkCh("c2", "s2"), dm1: fx.dmCh, gdm1: fx.gdmCh },
        bots: {
          b1: {
            ...fx.bot, id: "b1", machineId: "mach1", presence: "online",
            statusEmoji: "⚡", statusText: "Working",
          },
        },
        machines: { mach1: fx.machine },
        presence: {
          onlineUserIds: ["u1", "u2", "b1", "b_ext"],
          byServer: { s1: ["u1", "u2", "b1", "b_ext"], s2: ["b_ext"] },
        },
        membersByServer: {
          s1: [
            {
              ...botVis, id: "ms1_b", userId: "b_ext", role: "member", status: "online", sub: "",
              isBot: true, ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
            },
            {
              ...ownBotProf, id: "ms1_o", userId: "b1", role: "member", status: "online", sub: "",
              isBot: true, ownerUserId: "u1", statusEmoji: "⚡", statusText: "Working",
            },
            {
              ...human, id: "ms1_h", userId: "u2", role: "member", status: "online", sub: "",
              ownerUserId: undefined, statusEmoji: "☕", statusText: "Lunch",
            },
          ],
          s2: [
            {
              ...botDisguised, id: "ms2_b", userId: "b_ext", role: "member", status: "online", sub: "",
              ownerUserId: undefined, statusEmoji: "☕", statusText: "Disguised",
            },
            {
              ...unknownBotDisguised, id: "ms2_u", userId: "b_only_hid", role: "member", status: "online", sub: "",
              ownerUserId: undefined, statusEmoji: "☕", statusText: "KeepMe",
            },
            {
              ...dmOnlyKnownDisguised, id: "ms2_d", userId: "b_dm_known", role: "member", status: "online", sub: "",
              ownerUserId: undefined, statusEmoji: "☕", statusText: "MaskedDmBot",
            },
          ],
        },
        messagesByChannel: {
          c1: mkPage("c1", { b_ext: botVis, b1: ownBotProf, u2: human }),
          c2: mkPage("c2", { b_ext: botDisguised, b_only_hid: unknownBotDisguised }),
          dm1: mkPage("dm1", { b_ext: botVis, b1: ownBotProf, u2: human }),
        },
        friends: {
          accepted: [{ id: "fr_u2", userId: "u2", sub: "" }, { id: "fr_b", userId: "b_ext", sub: "" }],
          pending: [], blocked: [],
          profiles: { b_ext: botVis, b1: ownBotProf, u2: human },
        },
        dms: [
          { ...fx.dm, id: "dm1", userId: "b_ext", profile: botVis },
          { ...fx.gdm, id: "gdm1", memberPreviews: [botDisguised, ownBotProf, unknownBotDisguised, human] },
          { ...fx.dm, id: "dm_known", userId: "b_dm_known", profile: dmOnlyKnownBot },
        ],
      }

      // 1. B-P0-1a: 💤 Idle (even without isBot flag and even when bot is hidden everywhere) MUST NOT leak
      // onto hidden server s2 or non-friend Group DM, while visible s1 & friend DM update normally.
      s = apply(s, {
        type: "community:status.update", userId: "b_only_hid", statusEmoji: "💤", statusText: "Idle",
      }).state
      expect(s.membersByServer.s2?.[1]).toMatchObject({ statusEmoji: "☕", statusText: "KeepMe" })
      expect(s.messagesByChannel.c2?.profiles.b_only_hid).toMatchObject({ statusEmoji: "☕", statusText: "KeepMe" })
      const gdmAfterIdle = s.dms[1]!
      expect("kind" in gdmAfterIdle ? gdmAfterIdle.memberPreviews[2] : null).toMatchObject({
        statusEmoji: "☕", statusText: "KeepMe",
      })

      s = apply(s, {
        type: "community:status.update", userId: "b_ext", statusEmoji: "💤", statusText: "Idle",
      }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ statusEmoji: "💤", statusText: "Idle" })
      expect(s.friends.profiles.b_ext).toMatchObject({ statusEmoji: "💤", statusText: "Idle" })
      expect(s.membersByServer.s2?.[0]).toMatchObject({ statusEmoji: "☕", statusText: "Disguised" })
      expect(s.messagesByChannel.c2?.profiles.b_ext).toMatchObject({ statusEmoji: "☕", statusText: "Disguised" })

      // 2. B-P0-1b: Bot custom status (even without isBot flag, caught via isKnownBotInState) stays blocked on s2/gdm.
      s = apply(s, {
        type: "community:status.update", userId: "b_ext", statusEmoji: "🎨", statusText: "Designing",
      }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ statusEmoji: "🎨", statusText: "Designing" })
      expect(s.membersByServer.s2?.[0]).toMatchObject({ statusEmoji: "☕", statusText: "Disguised" })
      const gdmCustom = s.dms[1]!
      expect("kind" in gdmCustom ? gdmCustom.memberPreviews[0] : null).toMatchObject({
        statusEmoji: "☕", statusText: "Disguised",
      })
      // Bot known ONLY via 1:1 DM profile (state-reducer-surfaces.ts isKnownBotInState DM branch):
      s = apply(s, {
        type: "community:status.update", userId: "b_dm_known", statusEmoji: "🎨", statusText: "Sketching",
      }).state
      const dmKnownAfter = s.dms[2]!
      expect("kind" in dmKnownAfter ? null : dmKnownAfter.profile).toMatchObject({
        statusEmoji: "🎨", statusText: "Sketching",
      })
      expect(s.membersByServer.s2?.[2]).toMatchObject({ statusEmoji: "☕", statusText: "MaskedDmBot" })

      // 3. B-P0-1c: (null, null) clear for a bot clears visible surfaces while NEVER wiping masked s2/gdm status!
      s = apply(s, {
        type: "community:status.update", userId: "b_ext", statusEmoji: null, statusText: null, isBot: true,
      }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.friends.profiles.b_ext).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.membersByServer.s2?.[0]).toMatchObject({ statusEmoji: "☕", statusText: "Disguised" })
      expect(s.messagesByChannel.c2?.profiles.b_ext).toMatchObject({ statusEmoji: "☕", statusText: "Disguised" })
      const gdmClear = s.dms[1]!
      expect("kind" in gdmClear ? gdmClear.memberPreviews[0] : null).toMatchObject({
        statusEmoji: "☕", statusText: "Disguised",
      })

      // 4. B-P0-1d: Real human status update + (null, null) clear still propagate across all 4 surfaces.
      s = apply(s, {
        type: "community:status.update", userId: "u2", statusEmoji: "🚀", statusText: "Shipping",
      }).state
      expect(s.membersByServer.s1?.[2]).toMatchObject({ statusEmoji: "🚀", statusText: "Shipping" })
      expect(s.friends.profiles.u2).toMatchObject({ statusEmoji: "🚀", statusText: "Shipping" })
      s = apply(s, {
        type: "community:status.update", userId: "u2", statusEmoji: null, statusText: null,
      }).state
      expect(s.membersByServer.s1?.[2]).toMatchObject({ statusEmoji: null, statusText: null })
      expect(s.friends.profiles.u2).toMatchObject({ statusEmoji: null, statusText: null })

      // 5. B-P1-1: Non-authoritative scoped presence.snapshot (scope: "direct", b1 NOT in scopeUserIds) MUST NOT
      // wipe owned bot s.bots.b1 active Working!
      s = apply(s, {
        type: "community:presence.snapshot",
        scope: "direct",
        onlineUserIds: ["b1"],
        scopeUserIds: ["u2"],
        botStatuses: [],
      }).state
      expect(s.bots.b1).toMatchObject({ presence: "online", statusEmoji: "⚡", statusText: "Working" })

      // 6. B-P2-3: machine.removed clears bound bot online + Working across all 4 cached surfaces.
      const removedRes = apply(s, { type: "community:machine.removed", machineId: "mach1" })
      expect(removedRes.refresh).toBe("bots")
      expect(removedRes.state.bots.b1).toBeUndefined()
      expect(removedRes.state.membersByServer.s1?.[1]).toMatchObject({
        status: "offline", statusEmoji: null, statusText: null,
      })
      expect(removedRes.state.messagesByChannel.c1?.profiles.b1).toMatchObject({
        statusEmoji: null, statusText: null,
      })
      expect(removedRes.state.friends.profiles.b1).toMatchObject({
        statusEmoji: null, statusText: null,
      })
      const gdmMachRemoved = removedRes.state.dms[1]!
      expect("kind" in gdmMachRemoved ? gdmMachRemoved.memberPreviews[1] : null).toMatchObject({
        statusEmoji: null, statusText: null,
      })
    },
  )

  it(
    "R7 B-P1-2 & B-P2-2: hydrate() masks non-accepted DM/Group DM bots before replay and preserves stale presence",
    async () => {
      const { fx } = createMockFetch()
      const botExt: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "bot", ownerUserId: "u_bob", aboutMe: "secret", statusEmoji: "⚡", statusText: "Working",
      }
      const ownBotProf: CommunityResourceProfile = {
        ...mkProfile("b_dm_only", "DmOnlyBot"),
        kind: "bot", ownerUserId: "u1", ownedByViewer: true, aboutMe: "own",
      }
      const humanFriend: CommunityResourceProfile = {
        ...mkProfile("u_friend_only", "SoloFriend"),
        kind: "human", aboutMe: "human bio", statusEmoji: "☕", statusText: "Hi",
      }
      const blockedUser: CommunityResourceProfile = {
        ...mkProfile("u_blocked", "BlockedUser"),
        kind: "human", aboutMe: "blocked",
      }
      let phase: "initial" | "rehydrate" = "initial"
      const { fetcher } = createMockFetch({
        "/api/community/users/me/dms": () => jsonRes({
          conversations: [
            { ...fx.dm, id: "dm_ext", userId: "b_ext", profile: botExt },
            { ...fx.dm, id: "dm_human", userId: "u_friend_only", profile: humanFriend },
            { ...fx.dm, id: "dm_own", userId: "b_dm_only", profile: ownBotProf },
          ],
        }),
        "/api/community/channels/dm_ext/messages": () => jsonRes({
          ...fx.msgPage([{ ...mkMsg("m_dm1", "dm_ext", 1), authorId: "b_ext" }], 1),
          channelId: "dm_ext",
          profiles: [botExt],
          surfaceReceipt: { channelId: "dm_ext", surfaceKind: "dm" },
        }),
        "/api/community/bots": () => jsonRes({
          bots: [{ ...fx.bot, id: "b_dm_only", presence: "online" }],
        }),
        "/api/community/friends/accepted": () => jsonRes({
          contractVersion: C,
          friends: phase === "initial"
            ? [
                { id: "fr_b", userId: "b_ext", sub: "" },
                { id: "fr_h", userId: "u_friend_only", sub: "" },
                { id: "fr_blk", userId: "u_blocked", sub: "" },
              ]
            : [
                { id: "fr_h", userId: "u_friend_only", sub: "" },
                { id: "fr_blk", userId: "u_blocked", sub: "" },
              ],
          resources: {
            ...fx.bundle,
            profiles: phase === "initial" ? [botExt, humanFriend, blockedUser] : [humanFriend, blockedUser],
          },
        }),
        "/api/community/friends/blocked": () => jsonRes({
          contractVersion: C,
          blocked: phase === "initial" ? [] : [{ id: "blk_1", userId: "u_blocked", sub: "" }],
          resources: { ...fx.bundle, profiles: phase === "initial" ? [] : [blockedUser] },
        }),
        "/api/community/friends/presence": () => jsonRes(
          phase === "initial"
            ? { online: ["u_friend_only", "b_dm_only", "b_ext", "u_blocked"], offline: [] }
            : { stale: true, online: [], offline: [] },
        ),
      })
      const live = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await live.start()
        await live.loadChannel("dm_ext")
        expect(live.getSnapshot().messagesByChannel.dm_ext?.profiles.b_ext?.kind).toBe("bot")
        expect(live.getSnapshot().presence.onlineUserIds).toEqual(
          expect.arrayContaining(["u_friend_only", "b_dm_only", "b_ext", "u_blocked"]),
        )

        // Re-hydrate after offline unfriend of b_ext, block of u_blocked, AND stale friends/presence:
        // 1) cached dm_ext messagesByChannel & dms profile for b_ext is masked to human;
        // 2) u_friend_only & b_dm_only stay online while unfriended b_ext & blocked u_blocked drop out;
        // 3) humanFriend keeps aboutMe/status and ownBotProf stays bot.
        phase = "rehydrate"
        await live.hydrate()
        const snap = live.getSnapshot()
        expect(snap.messagesByChannel.dm_ext?.profiles.b_ext).toMatchObject({
          kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null, statusText: null,
        })
        const dmExt = snap.dms.find((d) => d.id === "dm_ext")!
        expect("kind" in dmExt ? null : dmExt.profile).toMatchObject({ kind: "human", aboutMe: "" })
        const dmHuman = snap.dms.find((d) => d.id === "dm_human")!
        expect("kind" in dmHuman ? null : dmHuman.profile).toMatchObject({
          aboutMe: "human bio", statusEmoji: "☕", statusText: "Hi",
        })
        const dmOwn = snap.dms.find((d) => d.id === "dm_own")!
        expect("kind" in dmOwn ? null : dmOwn.profile).toMatchObject({ kind: "bot", ownerUserId: "u1" })
        expect(snap.presence.onlineUserIds).toContain("u_friend_only")
        expect(snap.presence.onlineUserIds).toContain("b_dm_only")
        expect(snap.presence.onlineUserIds).not.toContain("b_ext")
        expect(snap.presence.onlineUserIds).not.toContain("u_blocked")
      } finally {
        live.close()
      }
    },
  )

  it(
    "R8 B-P2-1 & B-P2-2: runRefresh fences stale pre-hydrate responses and profile.update excludes blocked friends",
    async () => {
      const { fx } = createMockFetch()
      // 1. B-P2-2: blocked bot present in stale friends.accepted CANNOT be promoted back to bot on DM/friend surfaces.
      const blockedBot: CommunityResourceProfile = {
        ...mkProfile("b_blk", "BlockedBot"),
        kind: "human", ownerUserId: null, aboutMe: "", statusEmoji: null, statusText: null,
      }
      const s0: AlookStateSnapshot = {
        ...baseState(),
        channels: { c1: fx.ch1, dm1: fx.dmCh },
        friends: {
          accepted: [{ id: "fr_blk", userId: "b_blk", sub: "" }],
          pending: [],
          blocked: [{ id: "blk_b", userId: "b_blk" }],
          profiles: { b_blk: blockedBot },
        },
        dms: [{ ...fx.dm, id: "dm1", userId: "b_blk", profile: blockedBot }],
        messagesByChannel: {
          dm1: {
            messages: [mkMsg("m_dm1", "dm1", 1)],
            profiles: { b_blk: blockedBot },
            hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null, latestSeq: 1,
          },
        },
      }
      const afterProfileUpdate = apply(s0, {
        type: "community:profile.update",
        userId: "b_blk",
        name: "BlockedBot",
        discriminator: "0001",
        aboutMe: "leaked bio",
        bannerColor: "#111",
        kind: "bot",
        ownerUserId: "u_bob",
      }).state
      expect(afterProfileUpdate.friends.profiles.b_blk).toMatchObject({ kind: "human", aboutMe: "" })
      expect(afterProfileUpdate.messagesByChannel.dm1?.profiles.b_blk).toMatchObject({ kind: "human", aboutMe: "" })
      const dmAfter = afterProfileUpdate.dms[0]!
      expect("kind" in dmAfter ? null : dmAfter.profile).toMatchObject({ kind: "human", aboutMe: "" })

      // 2. B-P2-1: slow runRefresh("friends") started BEFORE hydrate() MUST NOT overwrite newer hydrated friends.
      let friendsCall = 0
      let resolveSlowRefresh!: (res: Response) => void
      const slowFriendsPromise = new Promise<Response>((resolve) => { resolveSlowRefresh = resolve })
      const friendStale = mkProfile("u_stale", "StaleFriend")
      const friendFresh = mkProfile("u_fresh", "FreshFriend")
      const { fetcher } = createMockFetch({
        "/api/community/friends/accepted": () => {
          friendsCall += 1
          if (friendsCall === 1) {
            return jsonRes({
              contractVersion: C,
              friends: [{ id: "fr_init", userId: "u_stale", sub: "" }],
              resources: { ...fx.bundle, profiles: [friendStale] },
            })
          }
          if (friendsCall === 2) return slowFriendsPromise
          return jsonRes({
            contractVersion: C,
            friends: [{ id: "fr_fresh", userId: "u_fresh", sub: "" }],
            resources: { ...fx.bundle, profiles: [friendFresh] },
          })
        },
        "/api/community/friends/blocked": () => jsonRes({
          contractVersion: C, blocked: [], resources: { ...fx.bundle, profiles: [] },
        }),
      })
      const live = mkClient(fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await live.start()
        await flush()
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        // Trigger slow runRefresh("friends") via friend.unblock event:
        ws.emitEvent({ type: "community:friend.unblock", userId: "other" })
        await flush()
        expect(friendsCall).toBe(2)

        // Newer hydrate() runs and commits fresh friend list before slow refresh resolves:
        await live.hydrate()
        expect(live.getSnapshot().friends.accepted.map((f) => f.userId)).toEqual(["u_fresh"])

        // Now resolve the pre-hydrate slow refresh with stale data; hydrateSeq fence must discard it:
        resolveSlowRefresh(jsonRes({
          contractVersion: C,
          friends: [{ id: "fr_stale_late", userId: "u_stale", sub: "" }],
          resources: { ...fx.bundle, profiles: [friendStale] },
        }))
        await flush()
        await flush()
        expect(live.getSnapshot().friends.accepted.map((f) => f.userId)).toEqual(["u_fresh"])
      } finally {
        live.close()
      }

      // 3. R8 R2 P2-2: runRefresh("schedules") does not roll back mid-flight updates and discards pre-hydrate data.
      let schedCalls = 0
      let resolveSlowSched!: (res: Response) => void
      const slowSchedPromise = new Promise<Response>((resolve) => { resolveSlowSched = resolve })
      const schedWin = createMockFetch({
        "/api/community/schedule/events": () => {
          schedCalls += 1
          if (schedCalls === 2) return slowSchedPromise
          return jsonRes({ events: [{ id: `ev_${schedCalls}` }], occurrences: [], creators: {} })
        },
      })
      const liveSched = mkClient(schedWin.fetcher).createState({
        includeSchedules: true,
        stream: { WebSocket: FakeSocket },
      })
      try {
        await liveSched.start()
        await flush()
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        ws.emitEvent({ type: "community:schedule.changed" })
        await flush()
        expect(schedCalls).toBe(2)

        // Mid-flight server rename happens while schedules request is in flight:
        ws.emitEvent({ type: "community:server.update", serverId: "s1", changes: { name: "RenamedLive" } })
        await flush()
        expect(liveSched.getSnapshot().servers.s1?.name).toBe("RenamedLive")

        // Schedules resolves: MUST commit schedules WITHOUT rolling back RenamedLive!
        resolveSlowSched(jsonRes({ events: [{ id: "ev_2" }], occurrences: [], creators: {} }))
        await flush()
        await flush()
        expect(liveSched.getSnapshot().servers.s1?.name).toBe("RenamedLive")
        expect(liveSched.getSnapshot().schedules?.events).toEqual([{ id: "ev_2" }])
      } finally {
        liveSched.close()
      }
    },
  )

  it(
    "R9 B-P1-4 & B-P1-5: scoped profile.update reveals only target server and message.create preserves visible bots",
    () => {
      const { fx } = createMockFetch()
      const maskedBot: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "human", ownerUserId: null, aboutMe: "", statusEmoji: null, statusText: null,
      }
      const visFriendBot: CommunityResourceProfile = {
        ...mkProfile("b_fr", "FriendBot"),
        kind: "bot", ownerUserId: "u_bob", aboutMe: "fr bio", statusEmoji: "⚡", statusText: "Working",
      }
      const ownBot: CommunityResourceProfile = {
        ...mkProfile("b1", "OwnBot"),
        kind: "bot", ownerUserId: "u1", ownedByViewer: true, aboutMe: "own bio",
        statusEmoji: "⚡", statusText: "Working",
      }
      const visSrvBot: CommunityResourceProfile = {
        ...mkProfile("b_srv", "SrvBot"),
        kind: "bot", ownerUserId: "u_bob", aboutMe: "srv bio", statusEmoji: "⚡", statusText: "Working",
      }
      const hiddenNonFriend: CommunityResourceProfile = {
        ...mkProfile("b_hid", "HidBot"),
        kind: "bot", ownerUserId: "u_bob", aboutMe: "stale",
      }
      const mkPage = (chId: string, profiles: Record<string, CommunityResourceProfile>) => ({
        messages: [mkMsg(`m_${chId}`, chId, 1)],
        profiles,
        hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null, latestSeq: 1,
      })
      let s: AlookStateSnapshot = {
        ...baseState(),
        servers: { s1: fx.srv, s2: { ...fx.srv, id: "s2", name: "S2" } },
        channels: { c1: fx.ch1, c2: mkCh("c2", "s2"), gdm1: fx.gdmCh },
        bots: { b1: { ...fx.bot, id: "b1" } },
        friends: {
          accepted: [{ id: "fr_b", userId: "b_fr", sub: "" }],
          pending: [], blocked: [],
          profiles: { b_fr: visFriendBot },
        },
        membersByServer: {
          s1: [
            {
              ...maskedBot, id: "ms1_ext", userId: "b_ext", role: "member", status: "online", sub: "",
              ownerUserId: undefined, statusEmoji: null, statusText: null,
            },
            {
              ...visSrvBot, id: "ms1_srv", userId: "b_srv", role: "member", status: "online", sub: "",
              isBot: true, ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
            },
          ],
          s2: [
            {
              ...maskedBot, id: "ms2_ext", userId: "b_ext", role: "member", status: "online", sub: "",
              ownerUserId: undefined, statusEmoji: null, statusText: null,
            },
          ],
        },
        messagesByChannel: {
          c1: mkPage("c1", { b_ext: maskedBot, b_srv: visSrvBot, b1: ownBot }),
          c2: mkPage("c2", { b_ext: maskedBot }),
          gdm1: mkPage("gdm1", { b_ext: maskedBot, b_fr: visFriendBot, b1: ownBot, b_hid: hiddenNonFriend }),
        },
        dms: [{ ...fx.gdm, id: "gdm1", memberPreviews: [maskedBot, visFriendBot, ownBot] }],
      }

      // 1. B-P1-4: profile.update with serverId="s1" promotes ONLY s1 members & c1 profiles; s2 & gdm1 stay masked!
      s = apply(s, {
        type: "community:profile.update",
        userId: "b_ext",
        name: "ExtBot",
        discriminator: "0001",
        aboutMe: "revealed bio",
        bannerColor: "#222",
        kind: "bot",
        ownerUserId: "u_bob",
        serverId: "s1",
      }).state
      expect(s.membersByServer.s1?.[0]).toMatchObject({ kind: "bot", isBot: true, ownerUserId: "u_bob" })
      expect(s.messagesByChannel.c1?.profiles.b_ext).toMatchObject({
        kind: "bot", ownerUserId: "u_bob", aboutMe: "revealed bio",
      })
      expect(s.membersByServer.s2?.[0]?.kind).toBe("human")
      expect(s.messagesByChannel.c2?.profiles.b_ext?.kind).toBe("human")
      expect(s.messagesByChannel.gdm1?.profiles.b_ext?.kind).toBe("human")
      const gdmAfterReveal = s.dms[0]!
      expect("kind" in gdmAfterReveal ? gdmAfterReveal.memberPreviews[0]?.kind : null).toBe("human")

      // 2. B-P1-5: message.create carrying masked human profiles preserves owned, friend-direct, & visible-server bots
      // while still allowing hidden non-friend bot to mask down to human!
      s = apply(s, {
        type: "community:message.create",
        channelId: "gdm1",
        serverId: null,
        message: { ...mkMsg("m_g2", "gdm1", 2), authorId: "b_fr" },
        profiles: [
          { ...mkProfile("b_fr", "FriendBotRenamed"), kind: "human", ownerUserId: null, aboutMe: "" },
          { ...mkProfile("b1", "OwnBotRenamed"), kind: "human", ownerUserId: null, aboutMe: "" },
          { ...mkProfile("b_hid", "HidBot"), kind: "human", ownerUserId: null, aboutMe: "" },
        ],
      }).state
      expect(s.messagesByChannel.gdm1?.profiles.b_fr).toMatchObject({
        name: "FriendBotRenamed", kind: "bot", ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
      })
      expect(s.messagesByChannel.gdm1?.profiles.b1).toMatchObject({
        name: "OwnBotRenamed", kind: "bot", ownedByViewer: true, statusEmoji: "⚡", statusText: "Working",
      })
      expect(s.messagesByChannel.gdm1?.profiles.b_hid?.kind).toBe("human")

      s = apply(s, {
        type: "community:message.create",
        channelId: "c1",
        serverId: "s1",
        message: { ...mkMsg("m_c2", "c1", 2), authorId: "b_srv" },
        profiles: [{ ...mkProfile("b_srv", "SrvBotRenamed"), kind: "human", ownerUserId: null, aboutMe: "" }],
      }).state
      expect(s.messagesByChannel.c1?.profiles.b_srv).toMatchObject({
        name: "SrvBotRenamed", kind: "bot", ownerUserId: "u_bob", statusEmoji: "⚡", statusText: "Working",
      })
    },
  )

  it(
    "R9 B-P1-2 & B-P1-6: reconcile fail-closed masks bots, includeFriends:false friend.remove, friends unmask",
    async () => {
      const { fx } = createMockFetch()
      const botExt: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "bot", ownerUserId: "u_bob", aboutMe: "bot bio", statusEmoji: "⚡", statusText: "Working",
      }
      const botExtHuman: CommunityResourceProfile = {
        ...mkProfile("b_ext", "ExtBot"),
        kind: "human", ownerUserId: null, aboutMe: "", statusEmoji: null, statusText: null,
      }
      const botOwn: CommunityResourceProfile = {
        ...mkProfile("b1", "OwnBot"),
        kind: "bot", ownerUserId: "u1", ownedByViewer: true, aboutMe: "own", statusEmoji: "⚡", statusText: "Working",
      }

      // Part A: reconcile() fail-closed masks preserved server bots BEFORE loadMembers/loadChannel finishes.
      let reconPhase = false
      let resolveMembers!: (r: Response) => void
      let resolveChannel!: (r: Response) => void
      const reconMock = createMockFetch({
        "/api/community/bots": () => jsonRes({ bots: [{ ...fx.bot, id: "b1", presence: "online" }] }),
        "/api/community/servers/s1/members": () => {
          if (reconPhase) return new Promise<Response>((r) => { resolveMembers = r })
          return jsonRes({
            members: [
              { ...botExt, id: "m_ext", userId: "b_ext", role: "member", status: "online", sub: "", isBot: true },
              { ...botOwn, id: "m_own", userId: "b1", role: "member", status: "online", sub: "", isBot: true },
            ],
            hasMore: false, cursor: null, limit: 50,
          })
        },
        "/api/community/channels/c1/messages": () => {
          if (reconPhase) return new Promise<Response>((r) => { resolveChannel = r })
          return jsonRes({
            ...fx.msgPage([{ ...mkMsg("m_c1", "c1", 1), authorId: "b_ext" }], 1),
            channelId: "c1",
            profiles: [botExt, botOwn],
            surfaceReceipt: { channelId: "c1", surfaceKind: "channel" },
          })
        },
      })
      const liveRecon = mkClient(reconMock.fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await liveRecon.start()
        await liveRecon.loadMembers("s1")
        await liveRecon.loadChannel("c1")
        expect(liveRecon.getSnapshot().membersByServer.s1?.[0]?.kind).toBe("bot")
        expect(liveRecon.getSnapshot().messagesByChannel.c1?.profiles.b_ext?.kind).toBe("bot")

        reconPhase = true
        const reconPromise = liveRecon.reconcile()
        // Wait for hydrate(true) to commit BEFORE loadMembers/loadChannel settle:
        await new Promise((r) => setTimeout(r, 20))
        expect(liveRecon.getSnapshot().membersByServer.s1?.[0]).toMatchObject({ kind: "human", statusEmoji: null })
        expect(liveRecon.getSnapshot().membersByServer.s1?.[1]?.kind).toBe("bot")
        expect(liveRecon.getSnapshot().messagesByChannel.c1?.profiles.b_ext).toMatchObject({
          kind: "human", aboutMe: "",
        })
        expect(liveRecon.getSnapshot().messagesByChannel.c1?.profiles.b1?.kind).toBe("bot")

        // Server confirms b_ext is still hidden on s1 -> stays human; owned b1 stays bot:
        resolveMembers(jsonRes({
          members: [
            { ...botExtHuman, id: "m_ext", userId: "b_ext", role: "member", status: "online", sub: "" },
            { ...botOwn, id: "m_own", userId: "b1", role: "member", status: "online", sub: "", isBot: true },
          ],
          hasMore: false, cursor: null, limit: 50,
        }))
        resolveChannel(jsonRes({
          ...fx.msgPage([{ ...mkMsg("m_c1", "c1", 1), authorId: "b_ext" }], 1),
          channelId: "c1",
          profiles: [botExtHuman, botOwn],
          surfaceReceipt: { channelId: "c1", surfaceKind: "channel" },
        }))
        await reconPromise
        expect(liveRecon.getSnapshot().membersByServer.s1?.[0]?.kind).toBe("human")
      } finally {
        liveRecon.close()
      }

      // Part B: includeFriends: false — friend.remove fail-closed masks direct surfaces & refreshes dms;
      // hydrate() masks direct messagesByChannel bots not in fresh dms.conversations.
      let dmsPhase: "bot" | "human" = "bot"
      const noFrMock = createMockFetch({
        "/api/community/users/me/dms": () => jsonRes({
          conversations: [
            { ...fx.gdm, id: "gdm1", memberPreviews: [dmsPhase === "bot" ? botExt : botExtHuman] },
          ],
        }),
        "/api/community/channels/gdm1/messages": () => jsonRes({
          ...fx.msgPage([{ ...mkMsg("m_g1", "gdm1", 1), authorId: "b_ext" }], 1),
          channelId: "gdm1",
          profiles: [botExt],
          surfaceReceipt: { channelId: "gdm1", surfaceKind: "group_dm" },
        }),
      })
      const liveNoFr = mkClient(noFrMock.fetcher).createState({
        includeFriends: false,
        stream: { WebSocket: FakeSocket },
      })
      try {
        await liveNoFr.start()
        await liveNoFr.loadChannel("gdm1")
        expect(liveNoFr.getSnapshot().messagesByChannel.gdm1?.profiles.b_ext?.kind).toBe("bot")

        dmsPhase = "human"
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        ws.emitEvent({ type: "community:friend.remove", friendshipId: "fr_unknown" })
        // Immediately masked synchronously + refreshed via dms:
        expect(liveNoFr.getSnapshot().messagesByChannel.gdm1?.profiles.b_ext?.kind).toBe("human")
        await flush()
        await flush()
        const gdmNow = liveNoFr.getSnapshot().dms[0]!
        expect("kind" in gdmNow ? gdmNow.memberPreviews[0]?.kind : null).toBe("human")

        // Hydrate when includeFriends: false also masks direct messagesByChannel bots outside fresh dms:
        await liveNoFr.loadChannel("gdm1")
        expect(liveNoFr.getSnapshot().messagesByChannel.gdm1?.profiles.b_ext?.kind).toBe("bot")
        await liveNoFr.hydrate()
        expect(liveNoFr.getSnapshot().messagesByChannel.gdm1?.profiles.b_ext?.kind).toBe("human")
      } finally {
        liveNoFr.close()
      }

      // Part C: B-P1-6 — runRefresh("friends") unmasks newly accepted friend bot in cached Group DM, DM & messages!
      let frPhase: "none" | "accepted" = "none"
      const frMock = createMockFetch({
        "/api/community/users/me/dms": () => jsonRes({
          conversations: [
            { ...fx.dm, id: "dm_ext", userId: "b_ext", profile: botExtHuman },
            { ...fx.gdm, id: "gdm1", memberPreviews: [botExtHuman] },
          ],
        }),
        "/api/community/channels/gdm1/messages": () => jsonRes({
          ...fx.msgPage([{ ...mkMsg("m_g1", "gdm1", 1), authorId: "b_ext" }], 1),
          channelId: "gdm1",
          profiles: [botExtHuman],
          surfaceReceipt: { channelId: "gdm1", surfaceKind: "group_dm" },
        }),
        "/api/community/friends/accepted": () => jsonRes({
          contractVersion: C,
          friends: frPhase === "none" ? [] : [{ id: "fr_new", userId: "b_ext", sub: "" }],
          resources: { ...fx.bundle, profiles: frPhase === "none" ? [] : [botExt] },
        }),
        "/api/community/friends/blocked": () => jsonRes({
          contractVersion: C, blocked: [], resources: { ...fx.bundle, profiles: [] },
        }),
      })
      const liveFr = mkClient(frMock.fetcher).createState({ stream: { WebSocket: FakeSocket } })
      try {
        await liveFr.start()
        await liveFr.loadChannel("gdm1")
        expect(liveFr.getSnapshot().messagesByChannel.gdm1?.profiles.b_ext?.kind).toBe("human")

        frPhase = "accepted"
        const ws = FakeSocket.instances.at(-1)!
        ws.emitAuthOk()
        ws.emitEvent({ type: "community:friend.accept", friendshipId: "fr_new" })
        await flush()
        await flush()
        const snap = liveFr.getSnapshot()
        const dmExt = snap.dms.find((d) => d.id === "dm_ext")!
        const gdm1 = snap.dms.find((d) => d.id === "gdm1")!
        expect("kind" in dmExt ? null : dmExt.profile).toMatchObject({ kind: "bot", ownerUserId: "u_bob" })
        expect("kind" in gdm1 ? gdm1.memberPreviews[0] : null).toMatchObject({ kind: "bot", ownerUserId: "u_bob" })
        expect(snap.messagesByChannel.gdm1?.profiles.b_ext).toMatchObject({ kind: "bot", ownerUserId: "u_bob" })
      } finally {
        liveFr.close()
      }
    },
  )
})
