import { afterEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityMessageResourceSchema } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { applyBotAckCursors } from "./bot-inbox-ack"
import { loadApiMessageContext, mapMessageForApi } from "./message-payload"

describe("deterministic call-count regressions: bot inbox ack batching & memoized message hydration", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("batches multi-channel applyBotAckCursors into 3 batched query calls with zero per-channel waterfall calls", async () => {
    const fakeDb = { batch: vi.fn(), select: vi.fn() } as unknown as Database
    const botId = "u_bot_count"
    const channelCount = 12
    const cursors = Array.from({ length: channelCount }, (_, i) => ({
      channel: `/CountServer#1234/chan-${i}`,
      channelId: `ch_${i}`,
      seq: i + 1,
    }))

    const listReadableSpy = vi
      .spyOn(queries.communityChannel, "listReadableMessageChannelsForUser")
      .mockResolvedValue(
        cursors.map((c) => ({
          id: c.channelId,
          serverId: "srv_count",
          parentChannelId: null,
          type: "text",
          isPrivate: false,
          archived: false,
          name: c.channel.split("/").pop()!,
        })) as never,
      )
    const getChannelSpy = vi.spyOn(queries.communityChannel, "getChannel")
    const getChannelForMemberSpy = vi.spyOn(queries.communityChannel, "getChannelForMember")
    const getChannelsByIdsSpy = vi.spyOn(queries.communityChannel, "getChannelsByIds")
    const listMessagesByPairsSpy = vi
      .spyOn(queries.communityReadState, "listMessagesByChannelAndSeqPairs")
      .mockResolvedValue(
        cursors.map((c, i) => ({
          id: `msg_${i}`,
          channelId: c.channelId,
          seq: c.seq,
          createdAt: "2026-12-14T01:00:00.000Z",
        })),
      )
    const bumpBatchSpy = vi
      .spyOn(queries.communityReadState, "bumpReadCursorsBatch")
      .mockResolvedValue(undefined)
    const bumpSingleSpy = vi.spyOn(queries.communityReadState, "bumpReadCursor")

    const ackRes = await applyBotAckCursors(fakeDb, botId, cursors)

    expect(ackRes.ok).toBe(true)
    if (ackRes.ok) {
      expect(ackRes.applied).toHaveLength(channelCount)
    }
    expect(listReadableSpy).toHaveBeenCalledTimes(1)
    expect(listMessagesByPairsSpy).toHaveBeenCalledTimes(1)
    expect(bumpBatchSpy).toHaveBeenCalledTimes(1)
    expect(getChannelSpy).toHaveBeenCalledTimes(0)
    expect(getChannelForMemberSpy).toHaveBeenCalledTimes(0)
    expect(getChannelsByIdsSpy).toHaveBeenCalledTimes(0)
    expect(bumpSingleSpy).toHaveBeenCalledTimes(0)
  })

  it("preserves exact single-cursor 404/403 existence-hiding and blocked-DM error parity when batch ack contains denied channels (P0-1)", async () => {
    const fakeDb = { batch: vi.fn(), select: vi.fn() } as unknown as Database
    const botId = "u_bot_oracle"

    const baseChannel = (id: string, overrides: Record<string, unknown>) => ({
      id,
      serverId: null,
      parentChannelId: null,
      parentMessageId: null,
      categoryId: null,
      creatorId: "u_other",
      type: "dm",
      name: id,
      topic: "",
      position: 0,
      isPrivate: false,
      archived: false,
      postingPolicy: "everyone",
      botDefaultPermission: "poster",
      lastMessageAt: "2026-12-14T00:00:00.000Z",
      messageCount: 1,
      createdAt: "2026-12-14T00:00:00.000Z",
      ...overrides,
    })

    const ctxByChannelId = new Map<string, Record<string, unknown> | null>([
      [
        "dm_non_participant",
        {
          channel: baseChannel("dm_non_participant", { type: "dm" }),
          hasAnchorAccess: false,
          dmOtherUserId: null,
          dmBlocked: false,
          dmAreFriends: false,
          parentExists: true,
          parentServerId: null,
          parentCreatorId: null,
          parentPostingPolicy: null,
          parentBotDefaultPermission: null,
          anchorCategoryPrivate: false,
          serverMemberId: null,
          serverMemberRole: null,
          isBot: true,
          permissionOverride: null,
          isAllowedPoster: false,
        },
      ],
      [
        "gdm_non_participant",
        {
          channel: baseChannel("gdm_non_participant", { type: "group_dm" }),
          hasAnchorAccess: false,
          dmOtherUserId: null,
          dmBlocked: false,
          dmAreFriends: false,
          parentExists: true,
          parentServerId: null,
          parentCreatorId: null,
          parentPostingPolicy: null,
          parentBotDefaultPermission: null,
          anchorCategoryPrivate: false,
          serverMemberId: null,
          serverMemberRole: null,
          isBot: true,
          permissionOverride: null,
          isAllowedPoster: false,
        },
      ],
      [
        "wt_non_owner",
        {
          channel: baseChannel("wt_non_owner", { type: "work_thread", creatorId: "u_someone_else" }),
          hasAnchorAccess: false,
          dmOtherUserId: null,
          dmBlocked: false,
          dmAreFriends: false,
          parentExists: true,
          parentServerId: null,
          parentCreatorId: null,
          parentPostingPolicy: null,
          parentBotDefaultPermission: null,
          anchorCategoryPrivate: false,
          serverMemberId: null,
          serverMemberRole: null,
          isBot: true,
          permissionOverride: null,
          isAllowedPoster: false,
        },
      ],
      [
        "ch_perm_none",
        {
          channel: baseChannel("ch_perm_none", { type: "text", serverId: "srv_1" }),
          hasAnchorAccess: true,
          dmOtherUserId: null,
          dmBlocked: false,
          dmAreFriends: false,
          parentExists: true,
          parentServerId: "srv_1",
          parentCreatorId: "u_owner",
          parentPostingPolicy: null,
          parentBotDefaultPermission: null,
          anchorCategoryPrivate: false,
          serverMemberId: "sm_1",
          serverMemberRole: "member",
          isBot: true,
          permissionOverride: "perm_none",
          isAllowedPoster: false,
        },
      ],
      [
        "dm_blocked",
        {
          channel: baseChannel("dm_blocked", { type: "dm" }),
          hasAnchorAccess: true,
          dmOtherUserId: "u_blocker",
          dmBlocked: true,
          dmAreFriends: false,
          parentExists: true,
          parentServerId: null,
          parentCreatorId: null,
          parentPostingPolicy: null,
          parentBotDefaultPermission: null,
          anchorCategoryPrivate: false,
          serverMemberId: null,
          serverMemberRole: null,
          isBot: true,
          permissionOverride: null,
          isAllowedPoster: false,
        },
      ],
      ["ch_nonexistent", null],
    ])

    vi.spyOn(queries.communityChannel, "listReadableMessageChannelsForUser").mockResolvedValue([
      baseChannel("ch_valid", { type: "text", serverId: "srv_1" }),
    ] as never)
    const getChannelsByIdsSpy = vi.spyOn(queries.communityChannel, "getChannelsByIds")
    vi.spyOn(queries.communityChannel, "getMessageSurfaceAccessContext").mockImplementation(
      async (_db, channelId) => (ctxByChannelId.get(channelId) ?? null) as never,
    )
    vi.spyOn(queries.communityReadState, "bumpReadCursor").mockResolvedValue({ ok: true, seq: 1 } as never)

    const validCursor = { channel: "/Srv#1234/valid", channelId: "ch_valid", seq: 1 }
    const deniedCursors = [
      { channel: "/.dm/other#1001", channelId: "dm_non_participant", seq: 1 },
      { channel: "/.group/g1", channelId: "gdm_non_participant", seq: 1 },
      { channel: "/.work/w1", channelId: "wt_non_owner", seq: 1 },
      { channel: "/Srv#1234/secret", channelId: "ch_perm_none", seq: 1 },
      { channel: "/.dm/blocker#1002", channelId: "dm_blocked", seq: 1 },
      { channel: "/Srv#1234/missing", channelId: "ch_nonexistent", seq: 1 },
    ]

    const batchRes = await applyBotAckCursors(fakeDb, botId, [validCursor, ...deniedCursors])
    expect(batchRes.ok).toBe(false)
    expect(getChannelsByIdsSpy).toHaveBeenCalledTimes(0)
    expect(batchRes.applied).toHaveLength(1)
    expect(batchRes.failed).toHaveLength(deniedCursors.length)

    // Compare every denied cursor's batch failure against single-cursor applyBotAckCursors
    for (const denied of deniedCursors) {
      const singleRes = await applyBotAckCursors(fakeDb, botId, [denied])
      expect(singleRes.ok).toBe(false)
      const batchFailure = batchRes.failed.find((f) => f.channel === denied.channel)
      expect(batchFailure).toEqual(singleRes.failed[0])
    }

    // Existence oracle check: non-participant DM/group_dm/work_thread/perm_none MUST match nonexistent channel identically
    const nonexistentErr = batchRes.failed.find((f) => f.channel === "/Srv#1234/missing")!
    for (const hiddenRef of ["/.dm/other#1001", "/.group/g1", "/.work/w1", "/Srv#1234/secret"]) {
      const failure = batchRes.failed.find((f) => f.channel === hiddenRef)!
      expect(failure.code).toBe(nonexistentErr.code)
      expect(failure.error).toBe(nonexistentErr.error)
      expect(failure.code).toBe("unresolvable")
    }
    // Blocked DM must preserve exact "blocked" error, not "not a member of this channel"
    const blockedErr = batchRes.failed.find((f) => f.channel === "/.dm/blocker#1002")!
    expect(blockedErr.code).toBe("forbidden")
    expect(blockedErr.error).toBe("blocked")
  })

  it("memoizes loadApiMessageContext per channelId so relatedMessages are mapped once per unique channel instead of once per root message", async () => {
    const fakeDb = { batch: vi.fn() } as unknown as Database
    vi.spyOn(queries.communityBatchReads, "batchLoadMessageContext").mockResolvedValue({
      attachments: [],
      reactionsByMessage: {},
    } as never)
    const chId = "ch_memo"
    const makeRow = (overrides: { id: string; authorId: string; authorName: string; discriminator: string; content: string; replyToId: string | null; seq: number; createdAt: string }) => ({
      id: overrides.id,
      channelId: chId,
      authorId: overrides.authorId,
      authorName: overrides.authorName,
      authorEmail: `${overrides.authorId}@example.com`,
      authorImage: null,
      authorAvatarVersion: 0,
      authorOwnerUserId: null,
      discriminator: overrides.discriminator,
      content: overrides.content,
      type: "chat",
      mentionType: null,
      clientNonce: null,
      friendshipId: null,
      embeds: null,
      replyToId: overrides.replyToId,
      seq: overrides.seq,
      createdAt: overrides.createdAt,
      editedAt: null,
      deletedAt: null,
    })
    const replies = Array.from({ length: 5 }, (_, i) => makeRow({
      id: `rep_${i}`,
      authorId: "u_1",
      authorName: "Alice",
      discriminator: "0001",
      content: `reply ${i}`,
      replyToId: null,
      seq: i + 1,
      createdAt: "2026-12-14T00:00:00.000Z",
    }))
    const roots = Array.from({ length: 20 }, (_, i) => makeRow({
      id: `msg_${i}`,
      authorId: "u_2",
      authorName: "Bob",
      discriminator: "0002",
      content: `root ${i}`,
      replyToId: `rep_${i % replies.length}`,
      seq: 10 + i,
      createdAt: "2026-12-14T00:01:00.000Z",
    }))

    const context = await loadApiMessageContext(
      fakeDb,
      "u_viewer",
      roots.map((r) => r.id),
      async () => replies,
      {
        skipEmpty: true,
        rootMessages: roots,
        prefetchedContext: {
          attachments: [],
          reactionsByMessage: {},
          replyRows: replies,
        },
      },
    )

    const parseSpy = vi.spyOn(CommunityMessageResourceSchema, "parse")
    const firstCtx = context(chId)
    for (const root of roots) {
      expect(context(root.channelId)).toBe(firstCtx)
      mapMessageForApi(root, context(root.channelId), COMMUNITY_RESOURCE_CONTRACT_VERSION, root.channelId)
    }
    // 5 unique relatedMessages parsed once (inside memoized context(chId)) + 20 root messages = 25 total.
    // Pre-optimization would re-parse all 5 replies on every root message = 20*5 + 20 = 120 parses.
    expect(parseSpy).toHaveBeenCalledTimes(25)
  })

  it("never falls back to bot-only bumpReadCursor when ownerSync batch fails transiently", async () => {
    const fakeDb = { batch: vi.fn(), select: vi.fn() } as unknown as Database
    vi.spyOn(queries.communityChannel, "listReadableMessageChannelsForUser").mockResolvedValue([
      {
        id: "ch_owner_1",
        serverId: "srv_1",
        parentChannelId: null,
        type: "text",
        isPrivate: false,
        archived: false,
        name: "general",
      },
      {
        id: "ch_owner_2",
        serverId: "srv_1",
        parentChannelId: null,
        type: "text",
        isPrivate: false,
        archived: false,
        name: "ops",
      },
    ] as never)
    vi.spyOn(queries.communityReadState, "listMessagesByChannelAndSeqPairs").mockResolvedValue([
      { id: "m_1", channelId: "ch_owner_1", seq: 4, createdAt: "2026-12-16T00:00:00.000Z" },
      { id: "m_2", channelId: "ch_owner_2", seq: 7, createdAt: "2026-12-16T00:00:01.000Z" },
    ])
    const syncOwnerSpy = vi
      .spyOn(queries.communityReadState, "syncOwnerAckReadStateBatch")
      .mockRejectedValue(new Error("D1 transient failure"))
    const bumpBatchSpy = vi.spyOn(queries.communityReadState, "bumpReadCursorsBatch")
    const bumpSingleSpy = vi.spyOn(queries.communityReadState, "bumpReadCursor")

    const changedChannelIds = new Set<string>()
    const res = await applyBotAckCursors(
      fakeDb,
      "u_owner_1",
      [
        { channel: "/Demo#1234/general", channelId: "ch_owner_1", seq: 4 },
        { channel: "/Demo#1234/ops", channelId: "ch_owner_2", seq: 7 },
      ],
      {
        isolateTransientErrors: true,
        callerKind: "human",
        syncOwnerReadState: {
          fanoutDeps: { db: fakeDb, env: {} as never },
          changedChannelIds,
        },
      },
    )

    expect(syncOwnerSpy).toHaveBeenCalledTimes(1)
    expect(bumpBatchSpy).not.toHaveBeenCalled()
    expect(bumpSingleSpy).not.toHaveBeenCalled()
    expect(changedChannelIds.size).toBe(0)
    expect(res.ok).toBe(false)
    expect(res.applied).toEqual([])
    expect(res.failed).toHaveLength(2)
    expect(res.failed.every((item) => item.code === "transient_error")).toBe(true)
  })
})
