import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  listVisibleTopLevelChannelsForUser: vi.fn(),
  listEligibleUnreadChannels: vi.fn(),
  listEligibleUnreadDms: vi.fn(),
  listEligibleUnreadGroupDms: vi.fn(),
  listEligibleUnreadGroupDmThreads: vi.fn(),
  listGroupDmChannelIdsForUser: vi.fn(),
  listGroupDmSummariesByChannelIds: vi.fn(),
  listPendingQuestionMessages: vi.fn(),
  listReadableDmChannelIds: vi.fn(),
  listReadableDmSummariesByChannelIds: vi.fn(),
  listActionableIncomingRequests: vi.fn(),
  listUnreadMentionScopes: vi.fn(),
  listUnreadMentions: vi.fn(),
  getChannelsByIds: vi.fn(),
  getServersByIds: vi.fn(),
  listUnreadForumOpeners: vi.fn(),
  listThreadOpenersByChildIds: vi.fn(),
  loadUserNotificationSettingLookup: vi.fn(),
  listAttentionWorkThreadsForOwner: vi.fn(),
}))

vi.mock("../../../community/kernel/discovery", () => ({
  addAccountDiscoverySlots: (plan: any) => {
    const slot = plan.add(
      Promise.resolve().then(async () => {
        const [visibleTopLevelChannels, dmChannelIds, dmSummaries, unreadDms, groupDmChannelIds, settings, friends] =
          await Promise.all([
            mocks.listVisibleTopLevelChannelsForUser(),
            mocks.listReadableDmChannelIds(),
            mocks.listReadableDmSummariesByChannelIds(),
            mocks.listEligibleUnreadDms(),
            mocks.listGroupDmChannelIdsForUser(),
            mocks.loadUserNotificationSettingLookup(),
            mocks.listActionableIncomingRequests(),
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
vi.mock("./inbox-unread-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./inbox-unread-helpers")>()
  let callIndex = 0
  return {
    ...actual,
    buildChannelsByIdsQuery: mocks.getChannelsByIds,
    addUnreadBucketSlots: (plan: any) => {
      const idx = callIndex++ % 4
      const fn = [
        mocks.listEligibleUnreadChannels,
        mocks.listEligibleUnreadDms,
        mocks.listEligibleUnreadGroupDms,
        mocks.listEligibleUnreadGroupDmThreads,
      ][idx]!
      const slot = plan.add(Promise.resolve().then(() => fn()))
      return (res: any) => res.get(slot) ?? []
    },
  }
})
vi.mock("./channel", () => ({
  CHANNEL_COLUMNS: {},
  getChannelsByIds: mocks.getChannelsByIds,
}))
vi.mock("./group-dm", () => ({
  listGroupDmChannelIdsForUser: mocks.listGroupDmChannelIdsForUser,
  listGroupDmSummariesByChannelIds: (db: unknown, ids: unknown, opts?: { plan?: any }) => {
    if (opts?.plan) {
      const slot = opts.plan.add(Promise.resolve().then(() => mocks.listGroupDmSummariesByChannelIds(db, ids)))
      return (res: any) => res.get(slot) ?? []
    }
    return mocks.listGroupDmSummariesByChannelIds(db, ids)
  },
}))
vi.mock("./inbox", () => ({
  addUnreadForumOpenersSlots: (plan: any, ...args: unknown[]) => {
    const slot = plan.add(Promise.resolve().then(() => mocks.listUnreadForumOpeners(...args)))
    return (res: any) => res.get(slot) ?? []
  },
  buildThreadOpenersByChildIdsQuery: mocks.listThreadOpenersByChildIds,
  mapThreadOpenerRows: (rows: unknown[]) => rows,
  listPendingQuestionMessages: mocks.listPendingQuestionMessages,
  listUnreadForumOpeners: mocks.listUnreadForumOpeners,
  listThreadOpenersByChildIds: mocks.listThreadOpenersByChildIds,
}))
vi.mock("./notification-eligibility", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./notification-eligibility")>()
  return {
    ...actual,
    loadUserNotificationSettingLookup: mocks.loadUserNotificationSettingLookup,
  }
})
vi.mock("./mention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mention")>()
  return {
    ...actual,
    buildUnreadMentionsBatchQuery: () =>
      Promise.resolve().then(async () => {
        const rows = (await mocks.listUnreadMentions()) ?? []
        return rows.map((r: any) => ({
          mentionId: r.mention.id,
          mentionKind: r.mention.kind,
          mentionCreatedAt: r.message.createdAt,
          msgId: r.message.id,
          msgChannelId: r.message.channelId,
          msgType: r.message.type,
          msgSeq: r.message.seq,
          msgCreatedAt: r.message.createdAt,
          msgContent: r.message.content,
          channelServerId: null,
          channelParentChannelId: null,
          authorId: r.author.id,
          authorName: r.author.name,
          authorDiscriminator: r.author.discriminator,
          authorImage: r.author.image,
          authorAvatarVersion: r.author.avatarVersion,
        }))
      }),
    buildUnreadMentionScopesAnchorScopedQuery: mocks.listUnreadMentionScopes,
    filterUnreadMentionScopes: (rows: unknown[]) => rows,
    deriveMentionScopesFromRows: (rows: any[]) =>
      mocks.listUnreadMentionScopes.mock.calls.length > 0 || mocks.listUnreadMentionScopes.getMockImplementation()
        ? actual.deriveMentionScopesFromRows(rows)
        : actual.deriveMentionScopesFromRows(rows),
    listUnreadMentions: mocks.listUnreadMentions,
  }
})
vi.mock("./server", () => ({ getServersByIds: mocks.getServersByIds }))
vi.mock("./work-thread-attention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./work-thread-attention")>()
  return {
    ...actual,
    buildAttentionWorkThreadsQuery: mocks.listAttentionWorkThreadsForOwner,
    mapAttentionWorkThreadRows: (rows: any[]) => ({ workThreads: rows ?? [], channels: [] }),
  }
})

const mockDb = {
  batch: (stmts: Promise<unknown>[]) => Promise.all(stmts),
} as never

import { DEFAULT_ATTENTION_ITEM_LIMIT, getAccountAttentionProjection } from "./attention"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "../../../community/decision-card"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listVisibleTopLevelChannelsForUser.mockResolvedValue([])
  mocks.listEligibleUnreadChannels.mockResolvedValue([])
  mocks.listEligibleUnreadDms.mockResolvedValue([{
    channelId: "dm_1",
    otherUserId: "user_2",
    otherUserName: "Peer",
    otherUserDiscriminator: "0002",
    otherUserImage: null,
    otherUserAvatarVersion: 1,
    lastMessageAt: "2026-09-27T00:00:00.000Z",
    lastUnreadSeq: 4,
    unreadCount: 2,
  }])
  mocks.listActionableIncomingRequests.mockResolvedValue([])
  mocks.listUnreadMentionScopes.mockResolvedValue([])
  mocks.listUnreadMentions.mockResolvedValue([])
  mocks.getChannelsByIds.mockResolvedValue([])
  mocks.getServersByIds.mockResolvedValue([])
  mocks.listUnreadForumOpeners.mockResolvedValue([])
  mocks.listThreadOpenersByChildIds.mockResolvedValue([])
  mocks.listPendingQuestionMessages.mockResolvedValue([])
  mocks.listReadableDmChannelIds.mockResolvedValue(["dm_1"])
  mocks.listReadableDmSummariesByChannelIds.mockResolvedValue([])
  mocks.listGroupDmChannelIdsForUser.mockResolvedValue([])
  mocks.listGroupDmSummariesByChannelIds.mockResolvedValue([])
  mocks.listEligibleUnreadGroupDms.mockResolvedValue([])
  mocks.listEligibleUnreadGroupDmThreads.mockResolvedValue([])
  mocks.loadUserNotificationSettingLookup.mockResolvedValue({ byChannelId: new Map(), byServerId: new Map() })
  mocks.listAttentionWorkThreadsForOwner.mockResolvedValue([])
})

describe("getAccountAttentionProjection", () => {
  it("uses the default limit and projects ordinary DM unread scopes", async () => {
    const snapshot = await getAccountAttentionProjection(mockDb, "user_1")

    expect(snapshot.limit).toBe(DEFAULT_ATTENTION_ITEM_LIMIT)
    expect(snapshot.scopes).toEqual([{
      scopeId: "dm_1",
      channelId: "dm_1",
      serverId: null,
      parentChannelId: null,
      ordinaryUnread: true,
      passiveUnread: true,
      lastUnreadSeq: 4,
      unreadCount: 2,
      lastAttentionSeq: null,
      attentionCount: 0,
    }])
    expect(snapshot.included.dms).toEqual([expect.objectContaining({
      id: "dm_1",
      userId: "user_2",
    })])
  })

  it("skips channel rows that cannot become canonical owners", async () => {
    mocks.listEligibleUnreadDms.mockResolvedValue([])
    mocks.listEligibleUnreadChannels.mockResolvedValue([{
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      type: "text",
      lastUnreadSeq: 4,
    }])
    mocks.getChannelsByIds.mockResolvedValue([{
      id: "c1",
      serverId: "s1",
      name: null,
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
    }])
    mocks.getServersByIds.mockResolvedValue([{
      id: "s1", name: "Server", discriminator: "0001",
    }])

    const snapshot = await getAccountAttentionProjection(mockDb, "user_1")

    expect(snapshot.included.channels).toEqual([])
    expect(snapshot.scopes).toEqual([])
  })

  it("drops a scope whose canonical channel belongs to another server", async () => {
    mocks.listEligibleUnreadDms.mockResolvedValue([])
    mocks.listEligibleUnreadChannels.mockResolvedValue([{
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      type: "text",
      lastUnreadSeq: 4,
    }])
    mocks.getChannelsByIds.mockResolvedValue([{
      id: "c1",
      serverId: "s2",
      name: "General",
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: null,
    }])
    mocks.getServersByIds.mockResolvedValue([{
      id: "s2", name: "Other", discriminator: "0002",
    }])

    const snapshot = await getAccountAttentionProjection(mockDb, "user_1")

    expect(snapshot.included.channels).toHaveLength(1)
    expect(snapshot.scopes).toEqual([])
  })

  it("drops a forum presentation whose child does not own the opener", async () => {
    mocks.listEligibleUnreadDms.mockResolvedValue([])
    mocks.listEligibleUnreadChannels.mockResolvedValue([{
      channelId: "forum",
      serverId: "s1",
      parentChannelId: null,
      type: "forum",
      lastUnreadSeq: 7,
    }])
    mocks.listUnreadForumOpeners.mockResolvedValue([{
      forumChannelId: "forum",
      openerMessageId: "opener",
      childChannelId: "post",
      title: "Launch",
      createdAt: "2026-09-27T00:00:00.000Z",
      openerSeq: 7,
    }])
    mocks.getChannelsByIds.mockResolvedValue([{
      id: "forum",
      serverId: "s1",
      name: "Ideas",
      type: "forum",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: null,
    }, {
      id: "post",
      serverId: "s1",
      name: "Launch",
      type: "thread",
      parentChannelId: "forum",
      parentMessageId: "different-opener",
      creatorId: null,
      archived: false,
      lastMessageAt: null,
    }])
    mocks.getServersByIds.mockResolvedValue([{
      id: "s1", name: "Server", discriminator: "0001",
    }])

    const snapshot = await getAccountAttentionProjection(mockDb, "user_1")

    expect(snapshot.scopes).toHaveLength(1)
    expect(snapshot.items.filter((item) => item.kind === "forum_post")).toEqual([])
  })

  const makeCardEmbeds = (assignees: Array<{ userId: string; handle: string }>) => JSON.stringify([
    buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "Choose when we should ship the release.",
        questions: [{
          id: "q1",
          question: "When should we ship?",
          multiSelect: false,
          allowOther: false,
          options: [
            { id: "o1", label: "Today" },
            { id: "o2", label: "Tomorrow" },
          ],
        }],
      }),
      assignees,
    ),
  ])

  it("projects assigned server questions and DM questions even when read, while excluding unassigned server polls and other-assignee cards", async () => {
    mocks.listVisibleTopLevelChannelsForUser.mockResolvedValue([
      { id: "c1", type: "text", serverId: "s1", parentChannelId: null, archived: 0 },
    ])
    mocks.listEligibleUnreadDms.mockResolvedValue([])
    mocks.listReadableDmChannelIds.mockResolvedValue(["dm_1"])
    mocks.listReadableDmSummariesByChannelIds.mockResolvedValue([{
      channelId: "dm_1",
      otherUserId: "user_2",
      otherUserName: "Peer",
      otherUserDiscriminator: "0002",
      otherUserImage: null,
      otherUserAvatarVersion: 1,
      lastMessageAt: "2026-09-27T00:00:00.000Z",
    }])
    mocks.getChannelsByIds.mockResolvedValue([{
      id: "c1",
      serverId: "s1",
      name: "general",
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: "2026-09-27T00:00:00.000Z",
    }])
    mocks.getServersByIds.mockResolvedValue([{
      id: "s1",
      name: "Server",
      discriminator: "0001",
    }])
    mocks.listPendingQuestionMessages.mockResolvedValue([
      {
        id: "q_dm",
        channelId: "dm_1",
        seq: 4,
        content: "Pick launch window",
        embeds: makeCardEmbeds([{ userId: "user_1", handle: "gus#1813" }]),
        createdAt: "2026-09-27T00:00:00.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
      {
        id: "q_chan_mine",
        channelId: "c1",
        seq: 5,
        content: "Assigned in read channel",
        embeds: makeCardEmbeds([{ userId: "user_1", handle: "gus#1813" }]),
        createdAt: "2026-09-26T23:59:30.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
      {
        id: "q_chan_open",
        channelId: "c1",
        seq: 3,
        content: "Unassigned channel poll",
        embeds: makeCardEmbeds([]),
        createdAt: "2026-09-26T23:59:00.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
      {
        id: "q_other",
        channelId: "c1",
        seq: 2,
        content: "For someone else",
        embeds: makeCardEmbeds([{ userId: "user_99", handle: "other#9999" }]),
        createdAt: "2026-09-26T23:58:00.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
    ])

    const snapshot = await getAccountAttentionProjection(mockDb, "user_1")
    const questions = snapshot.items.filter((item) => item.kind === "question")

    expect(snapshot.scopes).toEqual([])
    expect(questions.map((item) => item.messageId)).toEqual(["q_dm", "q_chan_mine"])
    expect(snapshot.included.messages.filter((message) => message.type === "question").map((m) => m.id)).toEqual([
      "q_dm",
      "q_chan_mine",
    ])
    expect(snapshot.included.dms.map((dm) => dm.id)).toEqual(["dm_1"])
  })

  it("caps pending Todo question items and downstream hydration to todoLimit and marks truncated", async () => {
    mocks.listVisibleTopLevelChannelsForUser.mockResolvedValue(["c1", "c2", "c3"].map((id) => ({
      id, type: "text", serverId: "s1", parentChannelId: null, archived: 0,
    })))
    mocks.listReadableDmChannelIds.mockResolvedValue([])
    mocks.listEligibleUnreadChannels.mockResolvedValue([])
    mocks.listEligibleUnreadDms.mockResolvedValue([])
    mocks.listActionableIncomingRequests.mockResolvedValue([])
    mocks.listUnreadMentionScopes.mockResolvedValue([])
    mocks.listUnreadMentions.mockResolvedValue([])
    mocks.listReadableDmSummariesByChannelIds.mockResolvedValue([])
    mocks.getChannelsByIds.mockImplementation(async (_db: unknown, ids: string[]) => ids.map((id) => ({
      id,
      serverId: "s1",
      name: id,
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: "2026-09-27T00:00:00.000Z",
    })))
    mocks.getServersByIds.mockResolvedValue([{ id: "s1", name: "Server", discriminator: "0001" }])
    mocks.listPendingQuestionMessages.mockResolvedValue([
      {
        id: "q3",
        channelId: "c3",
        seq: 3,
        content: "Third",
        embeds: makeCardEmbeds([{ userId: "user_1", handle: "gus#1813" }]),
        createdAt: "2026-09-27T00:00:03.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
      {
        id: "q2",
        channelId: "c2",
        seq: 2,
        content: "Second",
        embeds: makeCardEmbeds([{ userId: "user_1", handle: "gus#1813" }]),
        createdAt: "2026-09-27T00:00:02.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
      {
        id: "q1",
        channelId: "c1",
        seq: 1,
        content: "First",
        embeds: makeCardEmbeds([{ userId: "user_1", handle: "gus#1813" }]),
        createdAt: "2026-09-27T00:00:01.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
    ])

    const snapshot = await getAccountAttentionProjection(mockDb, "user_1", 2)

    expect(mocks.listPendingQuestionMessages).toHaveBeenCalledWith(
      mockDb,
      "user_1",
      [],
      [],
      { limit: 3, unscoped: true, asBatchItem: true },
    )
    expect(snapshot.truncated).toBe(false)
    expect(snapshot.todosTruncated).toBe(true)
    expect(snapshot.items.filter((item) => item.kind === "question").map((item) => item.messageId)).toEqual(["q3", "q2"])
    expect(snapshot.included.messages.map((message) => message.id)).toEqual(["q3", "q2"])
    expect(snapshot.included.channels.map((channel) => channel.id)).toEqual(["c3", "c2"])
    expect(mocks.getChannelsByIds).toHaveBeenCalledWith(mockDb, ["c3", "c2"])
  })

  it("projects group_dm unread scopes, mentions, and explicitly assigned group questions", async () => {
    mocks.listEligibleUnreadDms.mockResolvedValue([])
    mocks.listReadableDmChannelIds.mockResolvedValue([])
    mocks.listGroupDmChannelIdsForUser.mockResolvedValue(["grp12345"])
    mocks.listEligibleUnreadGroupDms.mockResolvedValue([{
      channelId: "grp12345",
      lastMessageAt: "2026-09-27T00:01:00.000Z",
      lastUnreadSeq: 6,
      unreadCount: 2,
    }])
    mocks.listUnreadMentionScopes.mockResolvedValue([{
      channelId: "grp12345",
      serverId: null,
      parentChannelId: null,
      attentionCount: 1,
      lastAttentionSeq: 6,
    }])
    mocks.listUnreadMentions.mockResolvedValue([{
      mention: { id: "ment_1", kind: "mention" },
      message: {
        id: "msg_6",
        channelId: "grp12345",
        type: "default",
        seq: 6,
        createdAt: "2026-09-27T00:01:00.000Z",
        content: "hey @user_1#0001",
      },
      author: {
        id: "user_2",
        name: "Peer",
        discriminator: "0002",
        image: null,
        avatarVersion: 1,
      },
    }])
    mocks.listPendingQuestionMessages.mockResolvedValue([
      {
        id: "q_group_assigned",
        channelId: "grp12345",
        seq: 5,
        content: "Assigned group decision",
        embeds: makeCardEmbeds([{ userId: "user_1", handle: "gus#1813" }]),
        createdAt: "2026-09-27T00:00:30.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
      {
        id: "q_group_unassigned",
        channelId: "grp12345",
        seq: 4,
        content: "Unassigned group poll",
        embeds: makeCardEmbeds([]),
        createdAt: "2026-09-27T00:00:10.000Z",
        authorId: "user_2",
        authorName: "Peer",
        authorDiscriminator: "0002",
        authorImage: null,
        authorAvatarVersion: 1,
      },
    ])
    mocks.listGroupDmSummariesByChannelIds.mockResolvedValue([{
      id: "grp12345",
      channel: {
        id: "grp12345",
        name: "Launch Crew",
        creatorId: "user_2",
        type: "group_dm",
        lastMessageAt: "2026-09-27T00:01:00.000Z",
        createdAt: "2026-09-27T00:00:00.000Z",
      },
      memberCount: 3,
      memberPreviews: [
        { userId: "user_1", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0 },
        { userId: "user_2", name: "Peer", discriminator: "0002", image: null, avatarVersion: 1 },
        { userId: "user_3", name: "Alli", discriminator: "6011", image: null, avatarVersion: 2 },
      ],
      lastMessageAt: "2026-09-27T00:01:00.000Z",
      createdAt: "2026-09-27T00:00:00.000Z",
    }])

    const snapshot = await getAccountAttentionProjection(mockDb, "user_1")

    expect(snapshot.scopes).toEqual([{
      scopeId: "grp12345",
      channelId: "grp12345",
      serverId: null,
      parentChannelId: null,
      ordinaryUnread: true,
      passiveUnread: true,
      lastUnreadSeq: 6,
      unreadCount: 2,
      lastAttentionSeq: 6,
      attentionCount: 1,
    }])
    expect(snapshot.included.groupDms).toEqual([{
      id: "grp12345",
      name: "Launch Crew",
      creatorId: "user_2",
      memberCount: 3,
      memberPreviewIds: ["user_1", "user_2", "user_3"],
      lastMessageAt: "2026-09-27T00:01:00.000Z",
      lastUnreadSeq: 6,
    }])
    expect(snapshot.items.map((item) => item.id)).toEqual([
      "mention:ment_1",
      "question:q_group_assigned",
    ])
    expect(snapshot.included.profiles.map((p) => p.userId).sort()).toEqual(["user_1", "user_2", "user_3"])
  })
})
