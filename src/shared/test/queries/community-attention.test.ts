import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  visible: vi.fn(),
  channels: vi.fn(),
  dms: vi.fn(),
  groupDms: vi.fn(),
  groupDmThreads: vi.fn(),
  groupDmIds: vi.fn(),
  groupDmSummaries: vi.fn(),
  questions: vi.fn(),
  readableDmIds: vi.fn(),
  readableDmSummaries: vi.fn(),
  mentions: vi.fn(),
  mentionScopes: vi.fn(),
  friends: vi.fn(),
  channelOwners: vi.fn(),
  serverOwners: vi.fn(),
  forumOpeners: vi.fn(),
  threadOpeners: vi.fn(),
  notificationSettings: vi.fn(),
  workThreads: vi.fn(),
}))

vi.mock("../../src/community/kernel/discovery", () => ({
  addAccountDiscoverySlots: (plan: any) => {
    const slot = plan.add(
      Promise.resolve().then(async () => {
        const [visibleTopLevelChannels, dmChannelIds, dmSummaries, unreadDms, groupDmChannelIds, settings, friends] =
          await Promise.all([
            mocks.visible(),
            mocks.readableDmIds(),
            mocks.readableDmSummaries(),
            mocks.dms(),
            mocks.groupDmIds(),
            mocks.notificationSettings(),
            mocks.friends(),
          ])
        const dmPeerByChannelId = new Map<string, any>()
        for (const r of [...(unreadDms ?? []), ...(dmSummaries ?? [])]) {
          if (r.channelId) dmPeerByChannelId.set(r.channelId, r)
        }
        return {
          rawFriendships: (friends ?? []).map((f: any) => ({
            id: f.id,
            status: "pending",
            requesterId: f.userId,
            addresseeId: "user_1",
            createdAt: f.createdAt,
            reqName: f.name,
            reqDiscriminator: f.discriminator,
            reqImage: f.image,
            reqAvatarVersion: f.avatarVersion,
          })),
          discovery: {
            visibleTopLevelChannels: visibleTopLevelChannels ?? [],
            candidateTopLevelIds: (visibleTopLevelChannels ?? []).map((c: any) => c.id),
            dmChannelIds: dmChannelIds ?? [],
            candidateDmIds: dmChannelIds ?? [],
            dmPeerByChannelId,
            groupDmChannelIds: groupDmChannelIds ?? [],
            candidateGroupDmIds: groupDmChannelIds ?? [],
            workThreadChannelIds: [],
            candidateWorkThreadIds: [],
            candidateServerThreads: [],
            candidateGroupDmThreads: [],
            channelById: new Map(),
            serverSummaryById: new Map(),
            notificationSettings: {
              byChannelId: settings?.byChannelId ?? new Map(),
              byServerId: settings?.byServerId ?? new Map(),
              serverDefaultByServerId: settings?.serverDefaultByServerId ?? new Map(),
              channelDefaultByChannelId: settings?.channelDefaultByChannelId ?? new Map(),
            },
          },
        }
      }),
    )
    return (res: any) => res.get(slot)
  },
}))
vi.mock("../../src/db/queries/community/inbox-unread-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/queries/community/inbox-unread-helpers")>()
  let callIndex = 0
  return {
    ...actual,
    buildChannelsByIdsQuery: (...args: unknown[]) => mocks.channelOwners(...args),
    addUnreadBucketSlots: (plan: any) => {
      const idx = callIndex++ % 4
      const fn = [mocks.channels, mocks.dms, mocks.groupDms, mocks.groupDmThreads][idx]!
      const slot = plan.add(Promise.resolve().then(() => fn()))
      return (res: any) => res.get(slot) ?? []
    },
  }
})
vi.mock("../../src/db/queries/community/channel", () => ({
  CHANNEL_COLUMNS: {},
  getChannelsByIds: (...args: unknown[]) => mocks.channelOwners(...args),
}))
vi.mock("../../src/db/queries/community/group-dm", () => ({
  listGroupDmChannelIdsForUser: (...args: unknown[]) => mocks.groupDmIds(...args),
  listGroupDmSummariesByChannelIds: (db: unknown, ids: unknown, opts?: { plan?: any }) => {
    if (opts?.plan) {
      const slot = opts.plan.add(Promise.resolve().then(() => mocks.groupDmSummaries(db, ids)))
      return (res: any) => res.get(slot) ?? []
    }
    return mocks.groupDmSummaries(db, ids)
  },
}))
vi.mock("../../src/db/queries/community/inbox", () => ({
  addUnreadForumOpenersSlots: (plan: any, ...args: unknown[]) => {
    const slot = plan.add(Promise.resolve().then(() => mocks.forumOpeners(...args)))
    return (res: any) => res.get(slot) ?? []
  },
  buildThreadOpenersByChildIdsQuery: (...args: unknown[]) => mocks.threadOpeners(...args),
  mapThreadOpenerRows: (rows: unknown[]) => rows,
  listPendingQuestionMessages: (...args: unknown[]) => mocks.questions(...args),
  listUnreadForumOpeners: (...args: unknown[]) => mocks.forumOpeners(...args),
  listThreadOpenersByChildIds: (...args: unknown[]) => mocks.threadOpeners(...args),
}))
vi.mock("../../src/db/queries/community/notification-eligibility", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/queries/community/notification-eligibility")>()
  return {
    ...actual,
    loadUserNotificationSettingLookup: (...args: unknown[]) => mocks.notificationSettings(...args),
  }
})
vi.mock("../../src/db/queries/community/mention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/queries/community/mention")>()
  return {
    ...actual,
    buildUnreadMentionsBatchQuery: (_db: unknown, _uid: string, fetchLimit: number, extra?: unknown[]) =>
      Promise.resolve().then(async () => {
        const rows = (await mocks.mentions()) ?? []
        const scopes = (await mocks.mentionScopes()) ?? []
        const mapped = rows.map((r: any) => ({
          mentionId: r.mention.id,
          mentionKind: r.mention.kind,
          mentionCreatedAt: r.message.createdAt,
          msgId: r.message.id,
          msgChannelId: r.message.channelId,
          msgType: r.message.type,
          msgSeq: r.message.seq,
          msgCreatedAt: r.message.createdAt,
          msgContent: r.message.content,
          channelServerId: r.message.serverId ?? "s1",
          channelParentChannelId: r.message.parentChannelId ?? null,
          authorId: r.author.id,
          authorName: r.author.name,
          authorDiscriminator: r.author.discriminator,
          authorImage: r.author.image,
          authorAvatarVersion: r.author.avatarVersion,
        }))
        // If explicit mentionScopes mock has extra/higher counts than raw rows, trigger truncated path so mentionScopes is consulted.
        if (!extra?.length && scopes.length > 0 && mapped.length < fetchLimit) {
          const pad = Array.from({ length: fetchLimit - mapped.length }, (_, i) => ({
            ...mapped[0],
            mentionId: `__pad_${i}`,
            msgChannelId: "__pad_unvisible",
            channelParentChannelId: null,
          }))
          return [...mapped, ...pad]
        }
        return mapped
      }),
    buildUnreadMentionScopesAnchorScopedQuery: (...args: unknown[]) => mocks.mentionScopes(...args),
    filterUnreadMentionScopes: (rows: unknown[]) => rows,
    listUnreadMentions: (...args: unknown[]) => mocks.mentions(...args),
  }
})
vi.mock("../../src/db/queries/community/server", () => ({
  getServersByIds: (...args: unknown[]) => mocks.serverOwners(...args),
}))
vi.mock("../../src/db/queries/community/work-thread-attention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/queries/community/work-thread-attention")>()
  return {
    ...actual,
    buildAttentionWorkThreadsQuery: (...args: unknown[]) => mocks.workThreads(...args),
    mapAttentionWorkThreadRows: (rows: any[]) => ({ workThreads: rows ?? [], channels: [] }),
  }
})

const mockDb = {
  batch: (stmts: Promise<unknown>[]) => Promise.all(stmts),
} as never

import { getAccountAttentionProjection } from "../../src/db/queries/community/attention"
import { AccountAttentionProjectionSchema } from "../../src/community/attention"

describe("account attention snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.visible.mockResolvedValue([{
      id: "c1",
      type: "text",
      serverId: "s1",
      parentChannelId: null,
      archived: 0,
    }])
    mocks.channels.mockResolvedValue([{
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      lastUnreadSeq: 12,
      unreadCount: 10,
      lastAttentionSeq: 9,
      mentionCount: 9,
    }])
    mocks.dms.mockResolvedValue([])
    mocks.channelOwners.mockResolvedValue([{
      id: "c1",
      serverId: "s1",
      name: "general",
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: "owner",
      archived: 0,
      lastMessageAt: "2026-09-27T00:00:02.000Z",
    }])
    mocks.serverOwners.mockResolvedValue([{
      id: "s1",
      name: "One",
      discriminator: "0001",
    }])
    mocks.forumOpeners.mockResolvedValue([])
    mocks.threadOpeners.mockResolvedValue([])
    mocks.questions.mockResolvedValue([])
    mocks.readableDmIds.mockResolvedValue([])
    mocks.readableDmSummaries.mockResolvedValue([])
    mocks.groupDmIds.mockResolvedValue([])
    mocks.groupDms.mockResolvedValue([])
    mocks.groupDmThreads.mockResolvedValue([])
    mocks.groupDmSummaries.mockResolvedValue([])
    mocks.notificationSettings.mockResolvedValue({ byChannelId: new Map(), byServerId: new Map() })
    mocks.workThreads.mockResolvedValue([])
    mocks.mentionScopes.mockResolvedValue([{
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      attentionCount: 9,
      lastAttentionSeq: 9,
    }])
    mocks.mentions.mockResolvedValue(Array.from({ length: 3 }, (_, index) => ({
      mention: { id: `men${index}`, kind: "mention" },
      message: {
        id: `m${index}`,
        channelId: "c1",
        type: "chat",
        seq: 9 - index,
        createdAt: `2026-09-27T00:00:0${index}.000Z`,
        content: `message ${index}`,
      },
      author: {
        id: `u${index}`,
        name: `User ${index}`,
        discriminator: `000${index}`,
        image: null,
        avatarVersion: 1,
      },
    })))
    mocks.friends.mockResolvedValue(Array.from({ length: 3 }, (_, index) => ({
      id: `f${index}`,
      userId: `friend${index}`,
      name: `Friend ${index}`,
      discriminator: `100${index}`,
      image: null,
      avatarVersion: 1,
      createdAt: `2026-09-27T00:01:0${index}.000Z`,
    })))
  })

  it("caps only mention rows while keeping exact scope counts and every friend request", async () => {
    const snapshot = await getAccountAttentionProjection(mockDb, "viewer", 2)

    expect(snapshot.truncated).toBe(true)
    expect(snapshot.scopes[0]).toMatchObject({ attentionCount: 9, unreadCount: 10 })
    expect(snapshot.items.filter((item) => item.kind !== "friend_request")).toHaveLength(2)
    expect(snapshot.items.filter((item) => item.kind === "friend_request")).toHaveLength(3)
    expect(snapshot.included?.profiles).toHaveLength(5)
    expect(mocks.mentions).toHaveBeenCalledTimes(1)
  })

  it("keeps an attention-only scope after its ordinary unread cursor advances", async () => {
    mocks.visible.mockResolvedValue([{
      id: "forum1",
      type: "forum",
      serverId: "s1",
      parentChannelId: null,
      archived: 0,
    }])
    mocks.channels.mockResolvedValue([])
    mocks.mentionScopes.mockResolvedValue([{
      channelId: "c1",
      serverId: "s1",
      parentChannelId: "forum1",
      attentionCount: 3,
      lastAttentionSeq: 7,
    }])
    mocks.channelOwners.mockResolvedValue([{
      id: "c1",
      serverId: "s1",
      name: "Post",
      type: "thread",
      parentChannelId: "forum1",
      parentMessageId: "opener1",
      creatorId: "owner",
      archived: 0,
      lastMessageAt: "2026-09-27T00:00:02.000Z",
    }, {
      id: "forum1",
      serverId: "s1",
      name: "Ideas",
      type: "forum",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: "owner",
      archived: 0,
      lastMessageAt: "2026-09-27T00:00:00.000Z",
    }])
    mocks.threadOpeners.mockResolvedValue([{
      parentChannelId: "forum1",
      parentType: "forum",
      openerMessageId: "opener1",
      childChannelId: "c1",
      title: "Post",
      createdAt: "2026-09-27T00:00:00.000Z",
      openerSeq: 1,
      openerUnread: false,
    }])
    const snapshot = await getAccountAttentionProjection(mockDb, "viewer", 2)

    expect(snapshot.scopes).toEqual([{
      scopeId: "c1",
      channelId: "c1",
      serverId: "s1",
      parentChannelId: "forum1",
      ordinaryUnread: false,
      lastUnreadSeq: 7,
      lastAttentionSeq: 7,
      attentionCount: 3,
    }])
    expect(mocks.mentions).toHaveBeenCalled()
  })

  it("drops a raced-in item whose aggregate scope is not present", async () => {
    mocks.channels.mockResolvedValue([])
    mocks.mentionScopes.mockResolvedValue([])

    const snapshot = await getAccountAttentionProjection(mockDb, "viewer", 2)

    expect(snapshot.scopes).toEqual([])
    expect(snapshot.items.filter((item) => item.kind !== "friend_request")).toEqual([])
    expect(snapshot.truncated).toBe(false)
    expect(() => AccountAttentionProjectionSchema.parse(snapshot)).not.toThrow()
  })

  it("keeps a raced aggregate scope without requiring a bounded item row", async () => {
    mocks.channels.mockResolvedValue([])
    mocks.mentionScopes.mockResolvedValue([{
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      attentionCount: 3,
      lastAttentionSeq: 9,
    }])
    mocks.mentions.mockResolvedValue([])

    const snapshot = await getAccountAttentionProjection(mockDb, "viewer", 2)

    expect(snapshot.scopes).toEqual([expect.objectContaining({
      scopeId: "c1",
      ordinaryUnread: false,
      attentionCount: 3,
    })])
    expect(snapshot.items.filter((item) => item.kind !== "friend_request")).toEqual([])
    expect(snapshot.truncated).toBe(true)
    expect(() => AccountAttentionProjectionSchema.parse(snapshot)).not.toThrow()
  })

  it("emits one explicit presentation unit for each unread forum opener", async () => {
    mocks.channels.mockResolvedValue([{
      channelId: "forum1",
      channelName: "Ideas",
      serverId: "s1",
      serverName: "One",
      type: "forum",
      parentChannelId: null,
      lastMessageAt: "2026-09-27T00:00:02.000Z",
      lastUnreadSeq: 2,
      lastAttentionSeq: null,
      mentionCount: 0,
    }])
    mocks.mentionScopes.mockResolvedValue([])
    mocks.mentions.mockResolvedValue([])
    mocks.friends.mockResolvedValue([])
    mocks.forumOpeners.mockResolvedValue([1, 2].map((seq) => ({
      forumChannelId: "forum1",
      openerMessageId: `opener${seq}`,
      childChannelId: `post${seq}`,
      title: `Post ${seq}`,
      createdAt: `2026-09-27T00:00:0${seq}.000Z`,
      openerSeq: seq,
    })))
    mocks.channelOwners.mockResolvedValue([{
      id: "forum1",
      serverId: "s1",
      name: "Ideas",
      type: "forum",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: "owner",
      archived: 0,
      lastMessageAt: "2026-09-27T00:00:02.000Z",
    }, ...[1, 2].map((seq) => ({
      id: `post${seq}`,
      serverId: "s1",
      name: `Post ${seq}`,
      type: "thread",
      parentChannelId: "forum1",
      parentMessageId: `opener${seq}`,
      creatorId: "owner",
      archived: 0,
      lastMessageAt: `2026-09-27T00:00:0${seq}.000Z`,
    }))])

    const snapshot = await getAccountAttentionProjection(mockDb, "viewer", 100)
    const posts = snapshot.items.filter((entry) => entry.kind === "forum_post")

    expect(posts).toEqual([
      expect.objectContaining({ sourceId: "post2", openerSeq: 2 }),
      expect.objectContaining({ sourceId: "post1", openerSeq: 1 }),
    ])
    expect(snapshot.items.filter((entry) => entry.kind === "mention")).toEqual([])
    expect(() => AccountAttentionProjectionSchema.parse(snapshot)).not.toThrow()
  })
})
