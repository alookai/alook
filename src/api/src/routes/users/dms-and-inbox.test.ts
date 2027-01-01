import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { DECISION_CARD_MESSAGE_TYPE } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  findActiveAgentRunnerKeyByBearer: vi.fn(),
  getUserInternal: vi.fn(),
  getUsersByIdsInternal: vi.fn(),
  getBotBinding: vi.fn(),
  listFollowingBotsForUserDms: vi.fn(),
  listDMs: vi.fn(),
  listGroupDMs: vi.fn(),
  listPinnedDmChannels: vi.fn(),
  listEligibleUnreadDms: vi.fn(),
  listEligibleUnreadGroupDms: vi.fn(),
  pinDmConversation: vi.fn(),
  unpinDmConversation: vi.fn(),
  createGroupDM: vi.fn(),
  listGroupDmMembersWithMeta: vi.fn(),
  isBlocked: vi.fn(),
  areFriends: vi.fn(),
  resolveChannelAccessContext: vi.fn(),
  pinThreadConversation: vi.fn(),
  unpinThreadConversation: vi.fn(),
  getAccountAttentionProjectionWithChannels: vi.fn(),
  listAccessVisibleAnchorScopeForUser: vi.fn(),
  listMarksForUser: vi.fn(),
  listOtherBotMarks: vi.fn(),
  getInboxSnapshotForAgent: vi.fn(),
  toInboxRows: vi.fn(),
  listUnreadMessagesForAgent: vi.fn(),
  countMarksForUser: vi.fn(),
  toAgentMessages: vi.fn(),
  loadUserNotificationSettingLookup: vi.fn(),
  bumpReadCursor: vi.fn(),
  bumpReadCursorsBatch: vi.fn(),
  markAllDmsRead: vi.fn(),
  markAllServerChannelsRead: vi.fn(),
  markAllMentionsReadWithRevision: vi.fn(),
  dismissMentionWithRevision: vi.fn(),
  getMessage: vi.fn(),
  listReadableMessageChannelsForUser: vi.fn(),
  dismissQuestionTodoWithRevision: vi.fn(),
  listVisibleChannelIdsForUser: vi.fn(),
  getChannel: vi.fn(),
  getChannelForMember: vi.fn(),
  createMessage: vi.fn(),
  listByMessageIds: vi.fn(),
}))

vi.mock("../../services/db", () => makeMockDbServices())

vi.mock("@alook/shared/messaging-kernel", () =>
  mockMessagingKernelFromLegacyQueries({
    communityChannel: {
      resolveChannelAccessContext: m.resolveChannelAccessContext,
      listReadableMessageChannelsForUser: m.listReadableMessageChannelsForUser,
      listVisibleChannelIdsForUser: m.listVisibleChannelIdsForUser,
      getChannel: m.getChannel,
      getChannelForMember: m.getChannelForMember,
    },
    communityReadState: { bumpReadCursor: m.bumpReadCursor },
  }),
)
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: m.getSessionWithUserByToken },
    communityMachine: { findActiveAgentRunnerKeyByBearer: m.findActiveAgentRunnerKeyByBearer },
    user: { getUserInternal: m.getUserInternal, getUsersByIdsInternal: m.getUsersByIdsInternal },
    communityBot: { getBotBinding: m.getBotBinding },
    communityBotFollow: { listFollowingBotsForUserDms: m.listFollowingBotsForUserDms },
    communityDm: { listDMs: m.listDMs },
    communityGroupDm: {
      listGroupDMs: m.listGroupDMs,
      createGroupDM: m.createGroupDM,
      listGroupDmMembersWithMeta: m.listGroupDmMembersWithMeta,
    },
    communityDmPin: {
      listPinnedDmChannels: m.listPinnedDmChannels,
      pinDmConversation: m.pinDmConversation,
      unpinDmConversation: m.unpinDmConversation,
    },
    communityThreadPin: {
      pinThreadConversation: m.pinThreadConversation,
      unpinThreadConversation: m.unpinThreadConversation,
    },
    communityFriendship: {
      isBlocked: m.isBlocked,
      areFriends: m.areFriends,
      checkFriendshipRelationsBatch: async (db: unknown, actorId: string, targetIds: readonly string[]) => {
        const users = (await m.getUsersByIdsInternal(db, targetIds)) as Array<{
          id: string; isBot?: boolean; ownerUserId?: string | null; deletedAt?: string | null
        }>
        const usersById = new Map(users.map((u) => [u.id, u]))
        const blockedTargetIds = new Set<string>()
        const acceptedTargetIds = new Set<string>()
        for (const targetId of targetIds) {
          const target = usersById.get(targetId)
          if (await m.isBlocked(db, actorId, targetId)) blockedTargetIds.add(targetId)
          else if ((target?.isBot && target.ownerUserId === actorId) || (await m.areFriends(db, actorId, targetId))) {
            acceptedTargetIds.add(targetId)
          }
        }
        return { usersById, blockedTargetIds, acceptedTargetIds }
      },
    },
    communityChannel: {
      resolveChannelAccessContext: m.resolveChannelAccessContext,
      listReadableMessageChannelsForUser: m.listReadableMessageChannelsForUser,
      listVisibleChannelIdsForUser: m.listVisibleChannelIdsForUser,
      listChannelMembershipsForUserInChannels: vi.fn(async () => []),
      getChannel: m.getChannel,
      getChannelForMember: m.getChannelForMember,
      getChannelsByIds: vi.fn(async () => []),
    },
    communityAttention: {
      getAccountAttentionProjectionWithChannels: m.getAccountAttentionProjectionWithChannels,
    },
    communityAgentInbox: {
      listAccessVisibleAnchorScopeForUser: m.listAccessVisibleAnchorScopeForUser,
      discoverAgentInboxPull: async (db: unknown, botId: string) => {
        const scope = (await m.listAccessVisibleAnchorScopeForUser(db, botId)) as {
          anchorChannelIds?: string[]
        } | undefined
        const anchorIds = scope?.anchorChannelIds?.length ? scope.anchorChannelIds : ["ch_1"]
        const markedCount = (await m.countMarksForUser(db, botId, { visibleAnchorChannelIds: anchorIds })) ?? 0
        return {
          allIds: anchorIds,
          mentionsIds: [],
          markedCount,
          resolvedChannels: new Map(),
          prefetchedScopeRefs: new Map(),
        }
      },
      batchFetchAttachmentsAndAckCursors: async (
        db: unknown,
        botId: string,
        messageIds: readonly string[],
        directTargets: ReadonlyArray<{ id: string; channelId: string; createdAt: string; seq: number }>,
      ) => {
        const [atts] = await Promise.all([
          m.listByMessageIds(db, [...messageIds]),
          directTargets.length === 1
            ? m.bumpReadCursor(db, botId, { channelId: directTargets[0]!.channelId }, directTargets[0]!.seq)
            : directTargets.length > 1
              ? m.bumpReadCursorsBatch(db, botId, directTargets)
              : Promise.resolve(),
        ])
        return atts ?? []
      },
      getInboxSnapshotForAgent: m.getInboxSnapshotForAgent,
      toInboxRows: m.toInboxRows,
      listUnreadMessagesForAgent: m.listUnreadMessagesForAgent,
      toAgentMessages: m.toAgentMessages,
    },
    communityMessageMark: {
      listMarksForUser: m.listMarksForUser,
      countMarksForUser: m.countMarksForUser,
      listOtherBotMarks: m.listOtherBotMarks,
      parseBlockedByIds: (raw: string | null | undefined): string[] => {
        if (!raw) return []
        try {
          const parsed: unknown = JSON.parse(raw)
          return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : []
        } catch {
          return []
        }
      },
    },
    communityNotificationEligibility: {
      loadUserNotificationSettingLookup: m.loadUserNotificationSettingLookup,
    },
    communityReadState: {
      bumpReadCursor: m.bumpReadCursor,
      bumpReadCursorsBatch: async (
        db: unknown,
        botId: string,
        targets: ReadonlyArray<{ channelId: string; seq: number }>,
      ) => {
        for (const t of targets) await m.bumpReadCursor(db, botId, { channelId: t.channelId }, t.seq)
        return m.bumpReadCursorsBatch(db, botId, targets)
      },
      markAllDmsRead: m.markAllDmsRead,
      markAllServerChannelsRead: m.markAllServerChannelsRead,
    },
    communityMention: {
      markAllMentionsReadWithRevision: m.markAllMentionsReadWithRevision,
      dismissMentionWithRevision: m.dismissMentionWithRevision,
    },
    communityInbox: {
      listReadableDmChannelIds: async (db: unknown, userId: string) => {
        const rows = (await m.listDMs(db, userId)) as Array<{ id: string }> | undefined
        return (rows ?? []).map((r) => r.id)
      },
      listEligibleUnreadDms: m.listEligibleUnreadDms,
      listEligibleUnreadGroupDms: m.listEligibleUnreadGroupDms,
      dismissQuestionTodoWithRevision: m.dismissQuestionTodoWithRevision,
    },
    communityMessage: {
      getMessage: m.getMessage,
      getMessagesByIdsInChannels: vi.fn(async () => []),
      createMessage: m.createMessage,
    },
    communityAttachment: { listByMessageIds: m.listByMessageIds },
    communityUserProfile: { getResourceProfiles: vi.fn(async () => []) },
  }),
)

import { app } from "../../app"

const SECRET = "users-dms-inbox-secret"
const makeEnv = () =>
  makeApiEnv(SECRET, {
    wsFetch: async () => Response.json({ ok: true }),
    overrides: {
      EMAIL_BUCKET: {} as R2Bucket,
      BUG_REPORTS: {} as R2Bucket,
      TASK_QUEUE: { send: vi.fn() } as unknown as Queue,
      CACHE_KV: {} as KVNamespace,
    },
  })
const req = createRouteRequester(app, SECRET, { token: "tok_dm", makeEnv })
const botReq = (method: string, path: string, body?: unknown, rawBody?: string, env = makeEnv()) =>
  req.raw(method, path, { headers: { Authorization: "Bearer crk_valid" }, body, rawBody, env })

describe("community/users DMs, pins, attention, marks & inbox routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.resolveChannelAccessContext.mockReset()
    m.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "u_alice", email: "alice@example.test" }))
    m.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "u_owner", machineId: "m_1", agentId: "b_1" }))
    m.getUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    m.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    m.listByMessageIds.mockResolvedValue([])
    m.listOtherBotMarks.mockResolvedValue(new Map())
  })

  it("serves GET /me/dms, GET /me/dms/following-bots, PUT/DELETE /me/dms/:id/pin, POST /me/group-dms, and PUT/DELETE /me/threads/:id/pin", async () => {
    const env = makeEnv()

    m.listFollowingBotsForUserDms.mockResolvedValue([])
    const followingRes = await req.human("GET", "/api/community/users/me/dms/following-bots", { env })
    expect(followingRes.status).toBe(200)
    await expect(followingRes.json()).resolves.toEqual({ channels: {} })

    m.listDMs.mockResolvedValue([])
    m.listGroupDMs.mockResolvedValue([])
    m.listPinnedDmChannels.mockResolvedValue([])
    m.listEligibleUnreadDms.mockResolvedValue([])
    m.listEligibleUnreadGroupDms.mockResolvedValue([])
    const dmsRes = await req.human("GET", "/api/community/users/me/dms", { env })
    expect(dmsRes.status).toBe(200)
    await expect(dmsRes.json()).resolves.toMatchObject({ conversations: [] })

    m.pinDmConversation.mockResolvedValue({ pinned: true, pinnedAt: "2026-12-14T00:00:00.000Z" })
    expect((await req.human("PUT", "/api/community/users/me/dms/dm_1/pin", { env })).status).toBe(200)

    const unpinDm = await req.human("DELETE", "/api/community/users/me/dms/dm_1/pin", { env })
    expect(unpinDm.status).toBe(200)
    await expect(unpinDm.json()).resolves.toEqual({ channelId: "dm_1", pinnedAt: null })

    expect((await botReq("POST", "/api/community/users/me/group-dms", undefined, "not-json", env)).status).toBe(403)

    m.getUsersByIdsInternal.mockResolvedValue([
      { id: "u_bob", name: "Bob", deletedAt: null, isBot: false, ownerUserId: null },
    ])
    m.isBlocked.mockResolvedValue(false)
    m.areFriends.mockResolvedValue(true)
    m.createGroupDM.mockResolvedValue({
      id: "grp12345",
      name: "Squad",
      topic: "",
      type: "group_dm",
      serverId: null,
      parentChannelId: null,
      parentMessageId: null,
      categoryId: null,
      creatorId: "u_alice",
      position: 0,
      archived: 0,
      messageCount: 0,
      lastMessageAt: null,
      createdAt: "2026-12-14T00:00:00.000Z",
    })
    m.createMessage.mockResolvedValue({
      id: "msg_sys",
      authorId: "u_alice",
      content: "Created the group and added Bob",
      type: "system",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-12-14T00:00:01.000Z",
      deletedAt: null,
      channelId: "grp12345",
      seq: 1,
      clientNonce: null,
      authorProfile: {
        name: "Alice",
        email: "alice@example.test",
        image: null,
        avatarVersion: 0,
        resourceProfile: { id: "u_alice", name: "Alice", discriminator: "1234", avatar: null, avatarVersion: 0 },
      },
    })
    m.listGroupDmMembersWithMeta.mockResolvedValue([
      { userId: "u_alice", name: "Alice", discriminator: "1234", image: null, avatarVersion: 0, statusEmoji: null, statusText: null, isBot: false, ownerUserId: null },
      { userId: "u_bob", name: "Bob", discriminator: "0002", image: null, avatarVersion: 0, statusEmoji: null, statusText: null, isBot: false, ownerUserId: null },
    ])
    const createGroup = await req.human("POST", "/api/community/users/me/group-dms", {
      body: { memberIds: ["u_bob"], name: "Squad" },
      env,
    })
    expect(createGroup.status).toBe(201)
    await expect(createGroup.json()).resolves.toMatchObject({
      conversation: {
        id: "grp12345",
        activityAt: "2026-12-14T00:00:00.000Z",
        channel: { lastMessageAt: null, messageCount: 1 },
      },
    })

    m.resolveChannelAccessContext.mockResolvedValue({
      channel: { id: "th_1", type: "thread", serverId: "s_1", parentChannelId: "ch_1" },
      anchor: { id: "ch_1" },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: true,
    })
    m.pinThreadConversation.mockResolvedValue({ status: "limit-reached", limit: 5 })
    expect((await req.human("PUT", "/api/community/users/me/threads/th_1/pin", { env })).status).toBe(409)
    expect((await req.human("DELETE", "/api/community/users/me/threads/th_1/pin", { env })).status).toBe(200)
  })

  it("serves attention, marks, bot inbox snapshot/pull/ack with inactive short-circuit, and inbox read-all/dismiss endpoints", async () => {
    const env = makeEnv()

    m.getAccountAttentionProjectionWithChannels.mockResolvedValue({
      projection: {
        scopes: [],
        items: [],
        limit: 50,
        truncated: false,
        included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
      },
      prefetchedChannels: [],
    })
    expect((await req.human("GET", "/api/community/users/me/attention", { env })).status).toBe(200)

    m.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: [], topLevelServerChannels: [], dmAndGroupChannels: [] })
    m.listMarksForUser.mockResolvedValue([])
    const marksHuman = await req.human("GET", "/api/community/users/me/marks", { env })
    expect(marksHuman.status).toBe(200)
    await expect(marksHuman.json()).resolves.toMatchObject({ marked: [] })

    const marksBot = await botReq("GET", "/api/community/users/me/marks", undefined, undefined, env)
    expect(marksBot.status).toBe(200)
    await expect(marksBot.json()).resolves.toEqual({ marked: [] })

    expect((await req.human("POST", "/api/community/users/me/inbox/pull", { rawBody: "bad-json", env })).status).toBe(403)

    const inactiveAuth = makeRunnerKeyAuth({
      userId: "u_owner",
      machineId: "m_1",
      agentId: "b_1",
      binding: { machineId: "m_1", isActive: false },
    })
    m.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(inactiveAuth)
    const inactiveSnapshot = await botReq("GET", "/api/community/users/me/inbox/snapshot", undefined, undefined, env)
    expect(inactiveSnapshot.status).toBe(200)
    await expect(inactiveSnapshot.json()).resolves.toEqual({ rows: [], pendingChannels: 0, pendingMessages: 0 })
    expect(m.getInboxSnapshotForAgent).not.toHaveBeenCalled()

    m.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(inactiveAuth)
    const inactivePull = await botReq("POST", "/api/community/users/me/inbox/pull", undefined, undefined, env)
    expect(inactivePull.status).toBe(200)
    await expect(inactivePull.json()).resolves.toEqual({ messages: [], hasMore: false, markedCount: 0 })
    expect(m.listUnreadMessagesForAgent).not.toHaveBeenCalled()

    m.loadUserNotificationSettingLookup.mockResolvedValue({ byServerId: new Map(), byChannelId: new Map() })
    m.countMarksForUser.mockResolvedValue(2)
    m.listUnreadMessagesForAgent.mockResolvedValue([])
    const activePull = await botReq("POST", "/api/community/users/me/inbox/pull", undefined, undefined, env)
    expect(activePull.status).toBe(200)
    await expect(activePull.json()).resolves.toEqual({ messages: [], hasMore: false, markedCount: 2 })

    m.getChannel.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    m.getChannelForMember.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    m.bumpReadCursor.mockResolvedValue(true)
    const ackRes = await botReq("POST", "/api/community/users/me/inbox/ack", {
      cursors: [{ channel: "/s#0001/gen", channelId: "ch_1", seq: 5 }],
    }, undefined, env)
    expect(ackRes.status).toBe(200)
    await expect(ackRes.json()).resolves.toEqual({
      ok: true,
      applied: [{ channel: "/s#0001/gen", channelId: "ch_1", seq: 5 }],
      failed: [],
    })

    m.markAllDmsRead.mockResolvedValue({ count: 1, changed: true, revision: 10 })
    expect((await req.human("POST", "/api/community/users/me/inbox/dms/read-all", { env })).status).toBe(200)

    m.markAllMentionsReadWithRevision.mockResolvedValue({ count: 1, changed: true, revision: 11 })
    expect((await req.human("POST", "/api/community/users/me/inbox/mentions/read-all", { env })).status).toBe(200)

    m.dismissMentionWithRevision.mockResolvedValue({ changed: true, revision: 12 })
    expect((await req.human("DELETE", "/api/community/users/me/inbox/mentions/men_1", { env })).status).toBe(200)

    m.getMessage.mockResolvedValue({ id: "q_1", channelId: "ch_1", type: DECISION_CARD_MESSAGE_TYPE, authorId: "b_1", deletedAt: null })
    m.listReadableMessageChannelsForUser.mockResolvedValue([{ id: "ch_1" }])
    m.dismissQuestionTodoWithRevision.mockResolvedValue({ changed: true, revision: 13 })
    expect((await req.human("DELETE", "/api/community/users/me/inbox/todos/q_1", { env })).status).toBe(200)

    m.listVisibleChannelIdsForUser.mockResolvedValue(["ch_1"])
    m.markAllServerChannelsRead.mockResolvedValue({ count: 1, changed: true, revision: 14 })
    expect((await req.human("POST", "/api/community/users/me/inbox/unreads/read-all", { env })).status).toBe(200)
  })

  it("forwards displayMode='sticker' on bot GET /me/marks and POST /me/inbox/pull attachment refs", async () => {
    const env = makeEnv()

    m.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: ["ch_1"], topLevelServerChannels: [], dmAndGroupChannels: [] })
    m.listMarksForUser.mockResolvedValueOnce([
      {
        message: { id: "msg_s1", channelId: "ch_1", seq: 1, authorId: "u_alice", content: "", createdAt: "2026-12-15T00:00:00.000Z" },
        note: null,
        following: 1,
        updatedAt: null,
        createdAt: "2026-12-15T00:00:00.000Z",
      },
    ])
    m.listByMessageIds.mockResolvedValueOnce([
      { id: "att_st", messageId: "msg_s1", filename: "wave.webp", contentType: "image/webp", size: 123, displayMode: "sticker" },
      { id: "att_reg", messageId: "msg_s1", filename: "doc.txt", contentType: "text/plain", size: 10, displayMode: null },
    ])
    let capturedMarkAttachments: Map<string, unknown[]> | undefined
    m.toAgentMessages.mockImplementationOnce(async (_db, _rows, _uid, atts) => {
      capturedMarkAttachments = await Promise.resolve(atts)
      return []
    })

    expect((await botReq("GET", "/api/community/users/me/marks", undefined, undefined, env)).status).toBe(200)
    expect(capturedMarkAttachments?.get("msg_s1")).toEqual([
      { id: "att_st", filename: "wave.webp", contentType: "image/webp", size: 123, displayMode: "sticker" },
      { id: "att_reg", filename: "doc.txt", contentType: "text/plain", size: 10 },
    ])

    m.loadUserNotificationSettingLookup.mockResolvedValueOnce({ byServerId: new Map(), byChannelId: new Map() })
    m.countMarksForUser.mockResolvedValueOnce(0)
    m.listUnreadMessagesForAgent.mockResolvedValueOnce([
      { id: "msg_s2", channelId: "ch_1", seq: 2, authorId: "u_alice", content: "", createdAt: "2026-12-15T00:01:00.000Z" },
    ])
    m.listByMessageIds.mockResolvedValueOnce([
      { id: "att_st2", messageId: "msg_s2", filename: "cat.gif", contentType: "image/gif", size: 456, displayMode: "sticker" },
    ])
    let capturedPullAttachments: Map<string, unknown[]> | undefined
    m.toAgentMessages.mockImplementationOnce(async (_db, _rows, _uid, atts) => {
      capturedPullAttachments = await Promise.resolve(atts)
      return []
    })

    expect((await botReq("POST", "/api/community/users/me/inbox/pull", undefined, undefined, env)).status).toBe(200)
    expect(capturedPullAttachments?.get("msg_s2")).toEqual([
      { id: "att_st2", filename: "cat.gif", contentType: "image/gif", size: 456, displayMode: "sticker" },
    ])
  })

  it("enforces maxBytes before ackPulled batch ack so unseen messages beyond max/maxBytes are never acked", async () => {
    const env = makeEnv()
    m.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: ["ch_1"], topLevelServerChannels: [], dmAndGroupChannels: [] })
    m.loadUserNotificationSettingLookup.mockResolvedValue({ byServerId: new Map(), byChannelId: new Map() })
    m.countMarksForUser.mockResolvedValue(0)
    m.listByMessageIds.mockResolvedValue([])
    m.getChannel.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    m.getChannelForMember.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    m.bumpReadCursor.mockResolvedValue(true)

    const rows = [1, 2, 3].map((seq) => ({
      id: `m${seq}`, channelId: "ch_1", seq, authorId: "u_a",
      content: String.fromCharCode(96 + seq).repeat(80), createdAt: `2026-12-17T01:0${seq}:00.000Z`,
    }))
    const hydrated = rows.map((r) => ({ seq: `#${r.seq}`, channel: "/s#0001/gen", sender: "@alice#0001", content: { text: r.content }, time: r.createdAt }))
    const singleWireBytes = new TextEncoder().encode(JSON.stringify(hydrated[0])).byteLength
    const postPull = async (body: Record<string, unknown>, dbRows = rows.slice(0, 2), hydratedRows = hydrated.slice(0, 2)) => {
      m.listUnreadMessagesForAgent.mockResolvedValueOnce(dbRows)
      m.toAgentMessages.mockResolvedValueOnce(hydratedRows)
      const res = await botReq("POST", "/api/community/users/me/inbox/pull", body, undefined, env)
      expect(res.status).toBe(200)
      return (await res.json()) as {
        messages: Array<{ seq: string }>; hasMore: boolean;
        ackCursors?: Array<{ channel: string; channelId: string; seq: number }>;
        ackApplied?: Array<{ channel: string; channelId: string; seq: number }>;
        ackFailed?: unknown[];
      }
    }

    // 1. Legacy pull (ackPulled omitted): never acks
    const legacy = await postPull({ max: 20 })
    expect(legacy.hasMore).toBe(false)
    expect(legacy.ackApplied).toBeUndefined()
    expect(m.bumpReadCursor).not.toHaveBeenCalled()

    // 2. ackPulled: true with max: 2 and 3 rows (hasMore: true): acks ONLY seq #2, never #3
    const maxCap = await postPull({ max: 2, ackPulled: true }, rows, hydrated.slice(0, 2))
    expect(maxCap.messages).toHaveLength(2)
    expect(maxCap.hasMore).toBe(true)
    expect(maxCap.ackApplied).toEqual([{ channel: "/s#0001/gen", channelId: "ch_1", seq: 2 }])
    expect(maxCap.ackFailed).toEqual([])
    expect(m.bumpReadCursor).toHaveBeenCalledTimes(1)
    expect(m.bumpReadCursor).toHaveBeenCalledWith(expect.anything(), "b_1", { channelId: "ch_1" }, 2)
    m.bumpReadCursor.mockClear()

    // 3. ackPulled: true with maxBytes fitting only 1 message: returns 1, hasMore: true, acks ONLY seq #1
    const byteCap = await postPull({ max: 20, maxBytes: singleWireBytes + 5, ackPulled: true })
    expect(byteCap.messages.map((msg) => msg.seq)).toEqual(["#1"])
    expect(byteCap.hasMore).toBe(true)
    expect(byteCap.ackCursors).toEqual([{ channel: "/s#0001/gen", channelId: "ch_1", seq: 1 }])
    expect(byteCap.ackApplied).toEqual([{ channel: "/s#0001/gen", channelId: "ch_1", seq: 1 }])
    expect(m.bumpReadCursor).toHaveBeenCalledTimes(1)
    expect(m.bumpReadCursor).toHaveBeenCalledWith(expect.anything(), "b_1", { channelId: "ch_1" }, 1)
    m.bumpReadCursor.mockClear()

    // 4. First message alone exceeds maxBytes: returns messages: [], hasMore: true, acks NOTHING
    const oversize = await postPull({ max: 20, maxBytes: 16, ackPulled: true }, rows.slice(0, 1), hydrated.slice(0, 1))
    expect(oversize.messages).toEqual([])
    expect(oversize.hasMore).toBe(true)
    expect(oversize.ackApplied).toEqual([])
    expect(oversize.ackFailed).toEqual([])
    expect(m.bumpReadCursor).not.toHaveBeenCalled()
  })

  it("hydrates own blockedBy handles and forwards otherBotMarks blocked/blockedBy on bot GET /me/marks", async () => {
    const env = makeEnv()
    m.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: ["ch_1"], topLevelServerChannels: [], dmAndGroupChannels: [] })
    m.listByMessageIds.mockResolvedValue([])
    m.listOtherBotMarks.mockResolvedValueOnce(
      new Map([
        ["msg_b1", [{ handle: "@Peer#0002", note: "Waiting on Gus", blocked: true, blockedBy: ["@gus#1813"], updatedAt: "2026-12-15T00:02:00.000Z" }]],
      ]),
    )
    m.listMarksForUser.mockResolvedValueOnce([
      {
        message: { id: "msg_b1", channelId: "ch_1", seq: 1, authorId: "u_alice", content: "Ship it?", createdAt: "2026-12-15T00:00:00.000Z" },
        mark: {
          note: "Need sign-off",
          following: 1,
          blocked: 1,
          hold: 0,
          blockedBy: '["u_gus","u_deleted"]',
          updatedAt: "2026-12-15T00:01:00.000Z",
          createdAt: "2026-12-15T00:00:00.000Z",
        },
      },
      {
        message: { id: "msg_b2", channelId: "ch_1", seq: 2, authorId: "u_alice", content: "Deferred task", createdAt: "2026-12-15T00:02:00.000Z" },
        mark: {
          note: "Revisit next week",
          following: 0,
          blocked: 0,
          hold: 1,
          blockedBy: null,
          holdBy: '["u_gus","u_deleted"]',
          updatedAt: "2026-12-15T00:02:00.000Z",
          createdAt: "2026-12-15T00:02:00.000Z",
        },
      },
    ])
    m.toAgentMessages.mockResolvedValueOnce([
      { msg_ref: "/s#0001/gen#1", sender: "@alice#0001", content: { text: "Ship it?" }, time: "2026-12-15T00:00:00.000Z" },
      { msg_ref: "/s#0001/gen#2", sender: "@alice#0001", content: { text: "Deferred task" }, time: "2026-12-15T00:02:00.000Z" },
    ])
    m.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "u_gus", name: "gus", discriminator: "1813", deletedAt: null },
      { id: "u_deleted", name: "gone", discriminator: "9999", deletedAt: "2026-12-14T00:00:00.000Z" },
    ])

    const res = await botReq("GET", "/api/community/users/me/marks", undefined, undefined, env)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { marked: Array<Record<string, unknown>> }
    expect(body.marked).toEqual([
      expect.objectContaining({
        msg_ref: "/s#0001/gen#1",
        following: true,
        blocked: true,
        hold: false,
        blockedBy: ["@gus#1813"],
        otherBotMarks: [{ handle: "@Peer#0002", note: "Waiting on Gus", blocked: true, blockedBy: ["@gus#1813"], updatedAt: "2026-12-15T00:02:00.000Z" }],
      }),
      expect.objectContaining({
        msg_ref: "/s#0001/gen#2",
        following: false,
        blocked: false,
        hold: true,
        holdBy: ["@gus#1813"],
      }),
    ])
    expect("blockedBy" in body.marked[1]!).toBe(false)
    expect("holdBy" in body.marked[0]!).toBe(false)

    // Unblocked-only marks skip getUsersByIdsInternal completely (0 extra queries)
    m.getUsersByIdsInternal.mockClear()
    m.listOtherBotMarks.mockResolvedValueOnce(new Map())
    m.listMarksForUser.mockResolvedValueOnce([
      {
        message: { id: "msg_b2", channelId: "ch_1", seq: 2, authorId: "u_alice", content: "Active task", createdAt: "2026-12-15T00:02:00.000Z" },
        mark: {
          note: "Working",
          following: 1,
          blocked: 0,
          blockedBy: null,
          updatedAt: "2026-12-15T00:02:00.000Z",
          createdAt: "2026-12-15T00:02:00.000Z",
        },
      },
    ])
    m.toAgentMessages.mockResolvedValueOnce([
      { msg_ref: "/s#0001/gen#2", sender: "@alice#0001", content: { text: "Active task" }, time: "2026-12-15T00:02:00.000Z" },
    ])
    const resUnblocked = await botReq("GET", "/api/community/users/me/marks", undefined, undefined, env)
    expect(resUnblocked.status).toBe(200)
    expect(m.getUsersByIdsInternal).not.toHaveBeenCalled()
  })

  it("enqueues scoped mobile-push-dismiss tasks for dms/read-all and unreads/read-all when changed", async () => {
    const sendBatch = vi.fn(async (_batch: Array<{ body: Record<string, unknown> }>) => undefined)
    const env = { ...makeEnv(), TASK_QUEUE: { send: vi.fn(), sendBatch } as unknown as Queue }
    const installationId = "123e4567-e89b-42d3-a456-426614174000"

    m.markAllDmsRead.mockResolvedValueOnce({ count: 2, changed: true, revision: 20 })
    const dmRes = await req.human("POST", "/api/community/users/me/inbox/dms/read-all", {
      env,
      headers: { "X-Alook-Push-Installation-Id": installationId },
    })
    expect(dmRes.status).toBe(200)

    m.listVisibleChannelIdsForUser.mockResolvedValueOnce(["ch_1"])
    m.markAllServerChannelsRead.mockResolvedValueOnce({ count: 1, changed: true, revision: 21 })
    const srvRes = await req.human("POST", "/api/community/users/me/inbox/unreads/read-all", {
      env,
      headers: { "X-Alook-Installation-Id": installationId },
    })
    expect(srvRes.status).toBe(200)

    m.markAllDmsRead.mockResolvedValueOnce({ count: 0, changed: false, revision: 21 })
    expect((await req.human("POST", "/api/community/users/me/inbox/dms/read-all", { env })).status).toBe(200)

    await new Promise((r) => setTimeout(r, 0))
    expect(sendBatch).toHaveBeenCalledTimes(2)
    expect(sendBatch.mock.calls[0]?.[0]?.[0]?.body).toMatchObject({
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u_alice",
      scope: "dm",
      excludeInstallationId: installationId,
    })
    expect(sendBatch.mock.calls[1]?.[0]?.[0]?.body).toMatchObject({
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u_alice",
      scope: "server",
      excludeInstallationId: installationId,
    })
  })

  it("emits canonical domain codes and params for DM/group-DM/thread/inbox 4xx errors", async () => {
    const env = makeEnv()

    m.pinDmConversation.mockResolvedValueOnce({ pinned: false, pinnedAt: null })
    const dmMissing = await req.human("PUT", "/api/community/users/me/dms/dm_missing/pin", { env })
    expect(dmMissing.status).toBe(404)
    await expect(dmMissing.json()).resolves.toMatchObject({ error: { domainCode: "dm_not_found" } })

    const badIds = await req.human("POST", "/api/community/users/me/group-dms", {
      body: { memberIds: [123] },
      env,
    })
    expect(badIds.status).toBe(400)
    await expect(badIds.json()).resolves.toMatchObject({ error: { domainCode: "invalid_member_ids" } })

    const emptyIds = await req.human("POST", "/api/community/users/me/group-dms", {
      body: { memberIds: ["u_alice"] },
      env,
    })
    expect(emptyIds.status).toBe(400)
    await expect(emptyIds.json()).resolves.toMatchObject({
      error: { domainCode: "group_dm_members_required" },
    })

    const tooMany = await req.human("POST", "/api/community/users/me/group-dms", {
      body: { memberIds: Array.from({ length: 32 }, (_, i) => `u_${i}`) },
      env,
    })
    expect(tooMany.status).toBe(400)
    await expect(tooMany.json()).resolves.toMatchObject({
      error: { domainCode: "group_dm_member_limit_reached", params: { max: expect.any(Number) } },
    })

    const badName = await req.human("POST", "/api/community/users/me/group-dms", {
      body: { memberIds: ["u_bob"], name: 42 },
      env,
    })
    expect(badName.status).toBe(400)
    await expect(badName.json()).resolves.toMatchObject({
      error: { domainCode: "group_dm_name_invalid" },
    })

    const longName = await req.human("POST", "/api/community/users/me/group-dms", {
      body: { memberIds: ["u_bob"], name: "a".repeat(200) },
      env,
    })
    expect(longName.status).toBe(400)
    await expect(longName.json()).resolves.toMatchObject({
      error: { domainCode: "group_dm_name_too_long", params: { max: expect.any(Number) } },
    })

    m.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "u_bob", name: "Bob", deletedAt: null, isBot: false, ownerUserId: null },
    ])
    m.isBlocked.mockResolvedValueOnce(false)
    m.areFriends.mockResolvedValueOnce(false)
    const notAllowed = await req.human("POST", "/api/community/users/me/group-dms", {
      body: { memberIds: ["u_bob"] },
      env,
    })
    expect(notAllowed.status).toBe(403)
    await expect(notAllowed.json()).resolves.toMatchObject({
      error: { domainCode: "group_dm_invitee_not_allowed" },
    })

    m.getChannel.mockResolvedValueOnce(null)
    const noThread = await req.human("PUT", "/api/community/users/me/threads/th_1/pin", { env })
    expect(noThread.status).toBe(404)
    await expect(noThread.json()).resolves.toMatchObject({
      error: { domainCode: "thread_not_found" },
    })

    const textCh = { id: "ch_1", type: "text", serverId: "s_1", parentChannelId: null }
    m.getChannel.mockResolvedValueOnce(textCh)
    m.getChannelForMember.mockResolvedValueOnce(textCh)
    const notThread = await req.human("PUT", "/api/community/users/me/threads/ch_1/pin", { env })
    expect(notThread.status).toBe(404)
    await expect(notThread.json()).resolves.toMatchObject({
      error: { domainCode: "thread_not_found" },
    })

    const threadCh = { id: "th_2", type: "thread", serverId: "s_1", parentChannelId: "ch_1" }
    m.getChannel.mockResolvedValueOnce(threadCh)
    m.getChannelForMember.mockResolvedValueOnce(threadCh)
    m.pinThreadConversation.mockResolvedValueOnce({ status: "not-eligible" })
    const notEligible = await req.human("PUT", "/api/community/users/me/threads/th_2/pin", { env })
    expect(notEligible.status).toBe(404)
    await expect(notEligible.json()).resolves.toMatchObject({
      error: { domainCode: "thread_not_found" },
    })

    m.getChannel.mockResolvedValueOnce(threadCh)
    m.getChannelForMember.mockResolvedValueOnce(threadCh)
    m.pinThreadConversation.mockResolvedValueOnce({ status: "limit-reached", limit: 3 })
    const pinLimit = await req.human("PUT", "/api/community/users/me/threads/th_2/pin", { env })
    expect(pinLimit.status).toBe(409)
    await expect(pinLimit.json()).resolves.toMatchObject({
      error: { domainCode: "thread_pin_limit_reached", params: { limit: 3 } },
    })

    const badPullJson = await botReq("POST", "/api/community/users/me/inbox/pull", undefined, "{bad", env)
    expect(badPullJson.status).toBe(400)
    await expect(badPullJson.json()).resolves.toMatchObject({ code: "invalid_json_body" })

    const badPullPayload = await botReq("POST", "/api/community/users/me/inbox/pull", { max: -5 }, undefined, env)
    expect(badPullPayload.status).toBe(400)
    await expect(badPullPayload.json()).resolves.toMatchObject({ code: "invalid_payload" })

    const badAckPayload = await botReq("POST", "/api/community/users/me/inbox/ack", { cursors: "bad" }, undefined, env)
    expect(badAckPayload.status).toBe(400)
    await expect(badAckPayload.json()).resolves.toMatchObject({ code: "invalid_payload" })

    m.dismissMentionWithRevision.mockResolvedValueOnce({ changed: false, revision: 1 })
    const missingMention = await req.human("DELETE", "/api/community/users/me/inbox/mentions/mn_x", { env })
    expect(missingMention.status).toBe(404)
    await expect(missingMention.json()).resolves.toMatchObject({
      error: { domainCode: "mention_not_found" },
    })

    m.getMessage.mockResolvedValueOnce(null)
    const missingTodo = await req.human("DELETE", "/api/community/users/me/inbox/todos/msg_x", { env })
    expect(missingTodo.status).toBe(404)
    await expect(missingTodo.json()).resolves.toMatchObject({
      error: { domainCode: "question_message_not_found" },
    })

    m.getMessage.mockResolvedValueOnce({
      id: "msg_q",
      channelId: "ch_secret",
      authorId: "u_bob",
      type: DECISION_CARD_MESSAGE_TYPE,
      deletedAt: null,
    })
    m.listReadableMessageChannelsForUser.mockResolvedValueOnce([])
    const unreadableTodo = await req.human("DELETE", "/api/community/users/me/inbox/todos/msg_q", { env })
    expect(unreadableTodo.status).toBe(404)
    await expect(unreadableTodo.json()).resolves.toMatchObject({
      error: { domainCode: "question_message_not_found" },
    })
  })
})
