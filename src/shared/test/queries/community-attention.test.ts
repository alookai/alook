import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  buildDiscoveryMockSlot,
  createMockForumOpenersSlotAdder,
  createMockGroupDmSummaryLoader,
  createUnreadBucketSlotAdder,
  mapMockUnreadMentionRow,
  mockBatchDb as mockDb,
} from "../../src/db/queries/community/__tests__/attention-mock-helpers"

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
}))

vi.mock("../../src/community/kernel/discovery", () => ({
  addAccountDiscoverySlots: (plan: any) => buildDiscoveryMockSlot(mocks)(plan),
}))
vi.mock("../../src/db/queries/community/inbox-unread-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/db/queries/community/inbox-unread-helpers")>()
  return {
    ...actual,
    buildChannelsByIdsQuery: (...args: unknown[]) => mocks.channelOwners(...args),
    addUnreadBucketSlots: createUnreadBucketSlotAdder(mocks),
  }
})
vi.mock("../../src/db/queries/community/channel", () => ({
  CHANNEL_COLUMNS: {},
  getChannelsByIds: (...args: unknown[]) => mocks.channelOwners(...args),
}))
vi.mock("../../src/db/queries/community/group-dm", () => ({
  listGroupDmChannelIdsForUser: (...args: unknown[]) => mocks.groupDmIds(...args),
  listGroupDmSummariesByChannelIds: (...args: [unknown, unknown, { plan?: any }?]) =>
    createMockGroupDmSummaryLoader(mocks.groupDmSummaries)(...args),
}))
vi.mock("../../src/db/queries/community/inbox", () => ({
  addUnreadForumOpenersSlots: (plan: any, ...args: unknown[]) =>
    createMockForumOpenersSlotAdder(mocks.forumOpeners)(plan, ...args),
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
        const mapped = rows.map((r: any) => mapMockUnreadMentionRow(r, "s1"))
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

import { getAccountAttentionProjection } from "../../src/db/queries/community/attention"
import { AccountAttentionProjectionSchema } from "../../src/community/attention"
import { buildDecisionCardEmbed } from "../../src/community/decision-card"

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

  it("canonicalizes custom bot avatars across DMs, friends, mentions, questions, and group DMs", async () => {
    mocks.channels.mockResolvedValue([{
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      lastUnreadSeq: 2,
      unreadCount: 1,
      lastAttentionSeq: 2,
      mentionCount: 1,
    }])
    mocks.mentionScopes.mockResolvedValue([])
    mocks.mentions.mockResolvedValue([{
      mention: { id: "m1", kind: "mention" },
      message: {
        id: "msg1",
        channelId: "c1",
        type: "message",
        seq: 2,
        content: "hi",
        createdAt: "2026-09-27T00:00:02.000Z",
      },
      author: {
        id: "bot_mention",
        name: "BotM",
        discriminator: "1001",
        image: "/api/community/bots/bot_mention/avatar",
        avatarVersion: 3,
      },
    }])
    mocks.dms.mockResolvedValue([{
      channelId: "dm_1",
      otherUserId: "bot_dm",
      otherUserName: "BotDm",
      otherUserDiscriminator: "1002",
      otherUserImage: "/api/community/bots/bot_dm/avatar",
      otherUserAvatarVersion: 5,
      lastMessageAt: "2026-09-27T00:00:03.000Z",
      lastUnreadSeq: 1,
    }])
    mocks.friends.mockResolvedValue([
      {
        id: "fr_1",
        userId: "bot_fr",
        name: "BotFr",
        discriminator: "1003",
        image: "/api/community/bots/bot_fr/avatar",
        avatarVersion: 2,
        createdAt: "2026-09-27T00:00:04.000Z",
      },
      {
        id: "fr_2",
        userId: "human_no_img",
        name: "HumanNoImg",
        discriminator: "1004",
        image: null,
        avatarVersion: 0,
        createdAt: "2026-09-27T00:00:01.000Z",
      },
    ])
    mocks.questions.mockResolvedValue([{
      id: "q_msg_1",
      channelId: "c1",
      seq: 3,
      content: "Approve?",
      embeds: JSON.stringify([
        buildDecisionCardEmbed(
          {
            summary: "Check",
            questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
          },
          [{ userId: "viewer", handle: "@viewer#0001" }],
        ),
      ]),
      createdAt: "2026-09-27T00:00:05.000Z",
      authorId: "bot_q",
      authorName: "BotQ",
      authorDiscriminator: "1005",
      authorImage: "/api/community/bots/bot_q/avatar",
      authorAvatarVersion: 4,
    }])
    mocks.groupDmIds.mockResolvedValue(["gdm_1"])
    mocks.groupDms.mockResolvedValue([{
      channelId: "gdm_1",
      lastUnreadSeq: 1,
      lastMessageAt: "2026-09-27T00:00:06.000Z",
    }])
    mocks.groupDmSummaries.mockResolvedValue([{
      id: "gdm_1",
      channel: { id: "gdm_1", name: "Crew", creatorId: "viewer" },
      memberCount: 2,
      memberPreviews: [{
        userId: "bot_gdm",
        name: "BotGdm",
        discriminator: "1006",
        image: "/api/community/bots/bot_gdm/avatar",
        avatarVersion: 6,
      }],
      lastMessageAt: "2026-09-27T00:00:06.000Z",
      createdAt: "2026-09-27T00:00:00.000Z",
    }])

    const snapshot = await getAccountAttentionProjection(mockDb, "viewer", 20)
    expect(JSON.stringify(snapshot)).not.toContain("/api/community/bots/")
    expect(snapshot.included.dms).toEqual([
      expect.objectContaining({
        id: "dm_1",
        userId: "bot_dm",
        avatar: "/api/community/users/bot_dm/avatar?v=5",
      }),
    ])
    const byId = new Map(snapshot.included.profiles.map((p) => [p.userId, p]))
    expect(byId.get("bot_dm")?.avatar).toBe("/api/community/users/bot_dm/avatar?v=5")
    expect(byId.get("bot_fr")?.avatar).toBe("/api/community/users/bot_fr/avatar?v=2")
    expect(byId.get("human_no_img")?.avatar).toBeNull()
    expect(byId.get("bot_mention")?.avatar).toBe("/api/community/users/bot_mention/avatar?v=3")
    expect(byId.get("bot_q")?.avatar).toBe("/api/community/users/bot_q/avatar?v=4")
    expect(byId.get("bot_gdm")?.avatar).toBe("/api/community/users/bot_gdm/avatar?v=6")
  })
})
