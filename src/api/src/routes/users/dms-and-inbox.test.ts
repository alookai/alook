import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  DECISION_CARD_MESSAGE_TYPE,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetUsersByIdsInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockListFollowingBotsForUserDms = vi.fn()
const mockListDMs = vi.fn()
const mockListGroupDMs = vi.fn()
const mockListPinnedDmChannels = vi.fn()
const mockListEligibleUnreadDms = vi.fn()
const mockListEligibleUnreadGroupDms = vi.fn()
const mockPinDmConversation = vi.fn()
const mockUnpinDmConversation = vi.fn()
const mockCreateGroupDM = vi.fn()
const mockListGroupDmMembersWithMeta = vi.fn()
const mockIsBlocked = vi.fn()
const mockAreFriends = vi.fn()
const mockResolveChannelAccessContext = vi.fn()
const mockPinThreadConversation = vi.fn()
const mockUnpinThreadConversation = vi.fn()
const mockGetAccountAttentionProjectionWithChannels = vi.fn()
const mockListAccessVisibleAnchorScopeForUser = vi.fn()
const mockListMarksForUser = vi.fn()
const mockGetInboxSnapshotForAgent = vi.fn()
const mockToInboxRows = vi.fn()
const mockListUnreadMessagesForAgent = vi.fn()
const mockCountMarksForUser = vi.fn()
const mockToAgentMessages = vi.fn()
const mockLoadUserNotificationSettingLookup = vi.fn()
const mockBumpReadCursor = vi.fn()
const mockBumpReadCursorsBatch = vi.fn()
const mockMarkAllDmsRead = vi.fn()
const mockMarkAllServerChannelsRead = vi.fn()
const mockMarkAllMentionsReadWithRevision = vi.fn()
const mockDismissMentionWithRevision = vi.fn()
const mockGetMessage = vi.fn()
const mockListReadableMessageChannelsForUser = vi.fn()
const mockDismissQuestionTodoWithRevision = vi.fn()
const mockListVisibleChannelIdsForUser = vi.fn()
const mockGetChannel = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockCreateMessage = vi.fn()
const mockListByMessageIds = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
        getUsersByIdsInternal: (...args: unknown[]) => mockGetUsersByIdsInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
      communityBotFollow: {
        ...actual.queries.communityBotFollow,
        listFollowingBotsForUserDms: (...args: unknown[]) => mockListFollowingBotsForUserDms(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        listDMs: (...args: unknown[]) => mockListDMs(...args),
      },
      communityGroupDm: {
        ...actual.queries.communityGroupDm,
        listGroupDMs: (...args: unknown[]) => mockListGroupDMs(...args),
        createGroupDM: (...args: unknown[]) => mockCreateGroupDM(...args),
        listGroupDmMembersWithMeta: (...args: unknown[]) => mockListGroupDmMembersWithMeta(...args),
      },
      communityDmPin: {
        ...actual.queries.communityDmPin,
        listPinnedDmChannels: (...args: unknown[]) => mockListPinnedDmChannels(...args),
        pinDmConversation: (...args: unknown[]) => mockPinDmConversation(...args),
        unpinDmConversation: (...args: unknown[]) => mockUnpinDmConversation(...args),
      },
      communityThreadPin: {
        ...actual.queries.communityThreadPin,
        pinThreadConversation: (...args: unknown[]) => mockPinThreadConversation(...args),
        unpinThreadConversation: (...args: unknown[]) => mockUnpinThreadConversation(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        isBlocked: (...args: unknown[]) => mockIsBlocked(...args),
        areFriends: (...args: unknown[]) => mockAreFriends(...args),
        checkFriendshipRelationsBatch: async (db: unknown, actorId: string, targetIds: readonly string[]) => {
          const users = (await mockGetUsersByIdsInternal(db, targetIds)) as Array<{
            id: string; isBot?: boolean; ownerUserId?: string | null; deletedAt?: string | null
          }>
          const usersById = new Map(users.map((u) => [u.id, u]))
          const blockedTargetIds = new Set<string>()
          const acceptedTargetIds = new Set<string>()
          for (const targetId of targetIds) {
            const target = usersById.get(targetId)
            if (await mockIsBlocked(db, actorId, targetId)) blockedTargetIds.add(targetId)
            else if ((target?.isBot && target.ownerUserId === actorId) || (await mockAreFriends(db, actorId, targetId))) {
              acceptedTargetIds.add(targetId)
            }
          }
          return { usersById, blockedTargetIds, acceptedTargetIds }
        },
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        resolveChannelAccessContext: (...args: unknown[]) => mockResolveChannelAccessContext(...args),
        listReadableMessageChannelsForUser: (...args: unknown[]) =>
          mockListReadableMessageChannelsForUser(...args),
        listVisibleChannelIdsForUser: (...args: unknown[]) => mockListVisibleChannelIdsForUser(...args),
        listChannelMembershipsForUserInChannels: vi.fn(async () => []),
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        getChannelForMember: (...args: unknown[]) => mockGetChannelForMember(...args),
        getChannelsByIds: vi.fn(async () => []),
      },
      communityAttention: {
        ...actual.queries.communityAttention,
        getAccountAttentionProjectionWithChannels: (...args: unknown[]) =>
          mockGetAccountAttentionProjectionWithChannels(...args),
      },
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        listAccessVisibleAnchorScopeForUser: (...args: unknown[]) =>
          mockListAccessVisibleAnchorScopeForUser(...args),
        getInboxSnapshotForAgent: (...args: unknown[]) => mockGetInboxSnapshotForAgent(...args),
        toInboxRows: (...args: unknown[]) => mockToInboxRows(...args),
        listUnreadMessagesForAgent: (...args: unknown[]) => mockListUnreadMessagesForAgent(...args),
        toAgentMessages: (...args: unknown[]) => mockToAgentMessages(...args),
      },
      communityMessageMark: {
        ...actual.queries.communityMessageMark,
        listMarksForUser: (...args: unknown[]) => mockListMarksForUser(...args),
        countMarksForUser: (...args: unknown[]) => mockCountMarksForUser(...args),
        listOtherBotMarks: vi.fn(async () => new Map()),
      },
      communityNotificationEligibility: {
        ...actual.queries.communityNotificationEligibility,
        loadUserNotificationSettingLookup: (...args: unknown[]) =>
          mockLoadUserNotificationSettingLookup(...args),
      },
      communityReadState: {
        ...actual.queries.communityReadState,
        bumpReadCursor: (...args: unknown[]) => mockBumpReadCursor(...args),
        bumpReadCursorsBatch: (...args: unknown[]) => mockBumpReadCursorsBatch(...args),
        markAllDmsRead: (...args: unknown[]) => mockMarkAllDmsRead(...args),
        markAllServerChannelsRead: (...args: unknown[]) => mockMarkAllServerChannelsRead(...args),
      },
      communityMention: {
        ...actual.queries.communityMention,
        markAllMentionsReadWithRevision: (...args: unknown[]) =>
          mockMarkAllMentionsReadWithRevision(...args),
        dismissMentionWithRevision: (...args: unknown[]) => mockDismissMentionWithRevision(...args),
      },
      communityInbox: {
        ...actual.queries.communityInbox,
        listEligibleUnreadDms: (...args: unknown[]) => mockListEligibleUnreadDms(...args),
        listEligibleUnreadGroupDms: (...args: unknown[]) => mockListEligibleUnreadGroupDms(...args),
        dismissQuestionTodoWithRevision: (...args: unknown[]) =>
          mockDismissQuestionTodoWithRevision(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessage: (...args: unknown[]) => mockGetMessage(...args),
        getMessagesByIdsInChannels: vi.fn(async () => []),
        createMessage: (...args: unknown[]) => mockCreateMessage(...args),
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        listByMessageIds: (...args: unknown[]) => mockListByMessageIds(...args),
      },
      communityUserProfile: {
        ...actual.queries.communityUserProfile,
        getResourceProfiles: vi.fn(async () => []),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "users-dms-inbox-secret"

function makeCookie(token = "tok_dm"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    EMAIL_BUCKET: {} as R2Bucket,
    COMMUNITY_MEDIA: {} as R2Bucket,
    BUG_REPORTS: {} as R2Bucket,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ ok: true })) } as unknown as Fetcher,
    TASK_QUEUE: { send: vi.fn() } as unknown as Queue,
    CACHE_KV: {} as KVNamespace,
    BETTER_AUTH_SECRET: SECRET,
  }
}

const CONTRACT = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

describe("community/users DMs, pins, attention, marks & inbox routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u_alice",
      email: "alice@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "u_owner",
      machineId: "m_1",
      agentId: "b_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockListByMessageIds.mockResolvedValue([])
  })

  it("serves GET /me/dms, GET /me/dms/following-bots, PUT/DELETE /me/dms/:id/pin, POST /me/group-dms, and PUT/DELETE /me/threads/:id/pin", async () => {
    const env = makeEnv()

    mockListFollowingBotsForUserDms.mockResolvedValue([])
    const followingRes = await app.request(
      "https://alook.ai/api/community/users/me/dms/following-bots",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(followingRes.status).toBe(200)
    await expect(followingRes.json()).resolves.toEqual({ channels: {} })

    mockListDMs.mockResolvedValue([])
    mockListGroupDMs.mockResolvedValue([])
    mockListPinnedDmChannels.mockResolvedValue([])
    mockListEligibleUnreadDms.mockResolvedValue([])
    mockListEligibleUnreadGroupDms.mockResolvedValue([])
    const dmsRes = await app.request(
      "https://alook.ai/api/community/users/me/dms",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(dmsRes.status).toBe(200)
    await expect(dmsRes.json()).resolves.toMatchObject({ conversations: [] })

    mockPinDmConversation.mockResolvedValue({ pinned: true, pinnedAt: "2026-12-14T00:00:00.000Z" })
    const pinDm = await app.request(
      "https://alook.ai/api/community/users/me/dms/dm_1/pin",
      { method: "PUT", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(pinDm.status).toBe(200)

    const unpinDm = await app.request(
      "https://alook.ai/api/community/users/me/dms/dm_1/pin",
      { method: "DELETE", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(unpinDm.status).toBe(200)
    await expect(unpinDm.json()).resolves.toEqual({ channelId: "dm_1", pinnedAt: null })

    const botGroupDm = await app.request(
      "https://alook.ai/api/community/users/me/group-dms",
      { method: "POST", headers: { Authorization: "Bearer crk_valid" }, body: "not-json" },
      env,
    )
    expect(botGroupDm.status).toBe(403)

    mockGetUsersByIdsInternal.mockResolvedValue([
      { id: "u_bob", name: "Bob", deletedAt: null, isBot: false, ownerUserId: null },
    ])
    mockIsBlocked.mockResolvedValue(false)
    mockAreFriends.mockResolvedValue(true)
    mockCreateGroupDM.mockResolvedValue({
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
    mockCreateMessage.mockResolvedValue({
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
        resourceProfile: {
          id: "u_alice",
          name: "Alice",
          discriminator: "1234",
          avatar: null,
          avatarVersion: 0,
        },
      },
    })
    mockListGroupDmMembersWithMeta.mockResolvedValue([
      {
        userId: "u_alice",
        name: "Alice",
        discriminator: "1234",
        image: null,
        avatarVersion: 0,
        statusEmoji: null,
        statusText: null,
        isBot: false,
        ownerUserId: null,
      },
      {
        userId: "u_bob",
        name: "Bob",
        discriminator: "0002",
        image: null,
        avatarVersion: 0,
        statusEmoji: null,
        statusText: null,
        isBot: false,
        ownerUserId: null,
      },
    ])
    const createGroup = await app.request(
      "https://alook.ai/api/community/users/me/group-dms",
      {
        method: "POST",
        headers: { Cookie: makeCookie(), "Content-Type": "application/json", ...CONTRACT },
        body: JSON.stringify({ memberIds: ["u_bob"], name: "Squad" }),
      },
      env,
    )
    expect(createGroup.status).toBe(201)

    mockResolveChannelAccessContext.mockResolvedValue({
      channel: { id: "th_1", type: "thread", serverId: "s_1", parentChannelId: "ch_1" },
      anchor: { id: "ch_1" },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: true,
    })
    mockPinThreadConversation.mockResolvedValue({ status: "limit-reached", limit: 5 })
    const pinThreadLimit = await app.request(
      "https://alook.ai/api/community/users/me/threads/th_1/pin",
      { method: "PUT", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(pinThreadLimit.status).toBe(409)

    const unpinThread = await app.request(
      "https://alook.ai/api/community/users/me/threads/th_1/pin",
      { method: "DELETE", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(unpinThread.status).toBe(200)
  })

  it("serves attention, marks, bot inbox snapshot/pull/ack with inactive short-circuit, and inbox read-all/dismiss endpoints", async () => {
    const env = makeEnv()

    mockGetAccountAttentionProjectionWithChannels.mockResolvedValue({
      projection: {
        scopes: [],
        items: [],
        limit: 50,
        truncated: false,
        included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
      },
      prefetchedChannels: [],
    })
    const attentionRes = await app.request(
      "https://alook.ai/api/community/users/me/attention",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(attentionRes.status).toBe(200)

    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue({
      anchorChannelIds: [],
      topLevelServerChannels: [],
      dmAndGroupChannels: [],
    })
    mockListMarksForUser.mockResolvedValue([])
    const marksHuman = await app.request(
      "https://alook.ai/api/community/users/me/marks",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(marksHuman.status).toBe(200)
    await expect(marksHuman.json()).resolves.toMatchObject({ marked: [] })

    const marksBot = await app.request(
      "https://alook.ai/api/community/users/me/marks",
      { headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(marksBot.status).toBe(200)
    await expect(marksBot.json()).resolves.toEqual({ marked: [] })

    const humanPull = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT }, body: "bad-json" },
      env,
    )
    expect(humanPull.status).toBe(403)

    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValueOnce({
      userId: "u_owner",
      machineId: "m_1",
      agentId: "b_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: false },
    })
    const inactiveSnapshot = await app.request(
      "https://alook.ai/api/community/users/me/inbox/snapshot",
      { headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(inactiveSnapshot.status).toBe(200)
    await expect(inactiveSnapshot.json()).resolves.toEqual({
      rows: [],
      pendingChannels: 0,
      pendingMessages: 0,
    })
    expect(mockGetInboxSnapshotForAgent).not.toHaveBeenCalled()

    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValueOnce({
      userId: "u_owner",
      machineId: "m_1",
      agentId: "b_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: false },
    })
    const inactivePull = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      { method: "POST", headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(inactivePull.status).toBe(200)
    await expect(inactivePull.json()).resolves.toEqual({
      messages: [],
      hasMore: false,
      markedCount: 0,
    })
    expect(mockListUnreadMessagesForAgent).not.toHaveBeenCalled()

    mockLoadUserNotificationSettingLookup.mockResolvedValue({
      byServerId: new Map(),
      byChannelId: new Map(),
    })
    mockCountMarksForUser.mockResolvedValue(2)
    mockListUnreadMessagesForAgent.mockResolvedValue([])
    const activePull = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      { method: "POST", headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(activePull.status).toBe(200)
    await expect(activePull.json()).resolves.toEqual({
      messages: [],
      hasMore: false,
      markedCount: 2,
    })

    mockGetChannel.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    mockGetChannelForMember.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    mockBumpReadCursor.mockResolvedValue(true)
    const ackRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/ack",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ cursors: [{ channel: "/s#0001/gen", channelId: "ch_1", seq: 5 }] }),
      },
      env,
    )
    expect(ackRes.status).toBe(200)
    await expect(ackRes.json()).resolves.toEqual({
      ok: true,
      applied: [{ channel: "/s#0001/gen", channelId: "ch_1", seq: 5 }],
      failed: [],
    })

    mockMarkAllDmsRead.mockResolvedValue({ count: 1, changed: true, revision: 10 })
    const dmsReadAll = await app.request(
      "https://alook.ai/api/community/users/me/inbox/dms/read-all",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(dmsReadAll.status).toBe(200)

    mockMarkAllMentionsReadWithRevision.mockResolvedValue({ count: 1, changed: true, revision: 11 })
    const mentionsReadAll = await app.request(
      "https://alook.ai/api/community/users/me/inbox/mentions/read-all",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(mentionsReadAll.status).toBe(200)

    mockDismissMentionWithRevision.mockResolvedValue({ changed: true, revision: 12 })
    const dismissMention = await app.request(
      "https://alook.ai/api/community/users/me/inbox/mentions/men_1",
      { method: "DELETE", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(dismissMention.status).toBe(200)

    mockGetMessage.mockResolvedValue({
      id: "q_1",
      channelId: "ch_1",
      type: DECISION_CARD_MESSAGE_TYPE,
      authorId: "b_1",
      deletedAt: null,
    })
    mockListReadableMessageChannelsForUser.mockResolvedValue([{ id: "ch_1" }])
    mockDismissQuestionTodoWithRevision.mockResolvedValue({ changed: true, revision: 13 })
    const dismissTodo = await app.request(
      "https://alook.ai/api/community/users/me/inbox/todos/q_1",
      { method: "DELETE", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(dismissTodo.status).toBe(200)

    mockListVisibleChannelIdsForUser.mockResolvedValue(["ch_1"])
    mockMarkAllServerChannelsRead.mockResolvedValue({ count: 1, changed: true, revision: 14 })
    const unreadsReadAll = await app.request(
      "https://alook.ai/api/community/users/me/inbox/unreads/read-all",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(unreadsReadAll.status).toBe(200)
  })

  it("forwards displayMode='sticker' on bot GET /me/marks and POST /me/inbox/pull attachment refs", async () => {
    const env = makeEnv()

    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue({
      anchorChannelIds: ["ch_1"],
      topLevelServerChannels: [],
      dmAndGroupChannels: [],
    })
    mockListMarksForUser.mockResolvedValueOnce([
      {
        message: { id: "msg_s1", channelId: "ch_1", seq: 1, authorId: "u_alice", content: "", createdAt: "2026-12-15T00:00:00.000Z" },
        note: null,
        following: 1,
        updatedAt: null,
        createdAt: "2026-12-15T00:00:00.000Z",
      },
    ])
    mockListByMessageIds.mockResolvedValueOnce([
      { id: "att_st", messageId: "msg_s1", filename: "wave.webp", contentType: "image/webp", size: 123, displayMode: "sticker" },
      { id: "att_reg", messageId: "msg_s1", filename: "doc.txt", contentType: "text/plain", size: 10, displayMode: null },
    ])
    let capturedMarkAttachments: Map<string, unknown[]> | undefined
    mockToAgentMessages.mockImplementationOnce(async (_db, _rows, _uid, atts) => {
      capturedMarkAttachments = await Promise.resolve(atts)
      return []
    })

    const marksRes = await app.request(
      "https://alook.ai/api/community/users/me/marks",
      { headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(marksRes.status).toBe(200)
    expect(capturedMarkAttachments?.get("msg_s1")).toEqual([
      { id: "att_st", filename: "wave.webp", contentType: "image/webp", size: 123, displayMode: "sticker" },
      { id: "att_reg", filename: "doc.txt", contentType: "text/plain", size: 10 },
    ])

    mockLoadUserNotificationSettingLookup.mockResolvedValueOnce({
      byServerId: new Map(),
      byChannelId: new Map(),
    })
    mockCountMarksForUser.mockResolvedValueOnce(0)
    mockListUnreadMessagesForAgent.mockResolvedValueOnce([
      { id: "msg_s2", channelId: "ch_1", seq: 2, authorId: "u_alice", content: "", createdAt: "2026-12-15T00:01:00.000Z" },
    ])
    mockListByMessageIds.mockResolvedValueOnce([
      { id: "att_st2", messageId: "msg_s2", filename: "cat.gif", contentType: "image/gif", size: 456, displayMode: "sticker" },
    ])
    let capturedPullAttachments: Map<string, unknown[]> | undefined
    mockToAgentMessages.mockImplementationOnce(async (_db, _rows, _uid, atts) => {
      capturedPullAttachments = await Promise.resolve(atts)
      return []
    })

    const pullRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      { method: "POST", headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(pullRes.status).toBe(200)
    expect(capturedPullAttachments?.get("msg_s2")).toEqual([
      { id: "att_st2", filename: "cat.gif", contentType: "image/gif", size: 456, displayMode: "sticker" },
    ])
  })

  it("enforces maxBytes before ackPulled batch ack so unseen messages beyond max/maxBytes are never acked", async () => {
    const env = makeEnv()
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue({
      anchorChannelIds: ["ch_1"],
      topLevelServerChannels: [],
      dmAndGroupChannels: [],
    })
    mockLoadUserNotificationSettingLookup.mockResolvedValue({
      byServerId: new Map(),
      byChannelId: new Map(),
    })
    mockCountMarksForUser.mockResolvedValue(0)
    mockListByMessageIds.mockResolvedValue([])
    mockGetChannel.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    mockGetChannelForMember.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1" })
    mockBumpReadCursor.mockResolvedValue(true)

    const rows = [
      { id: "m1", channelId: "ch_1", seq: 1, authorId: "u_a", content: "a".repeat(80), createdAt: "2026-12-17T01:00:00.000Z" },
      { id: "m2", channelId: "ch_1", seq: 2, authorId: "u_a", content: "b".repeat(80), createdAt: "2026-12-17T01:01:00.000Z" },
      { id: "m3", channelId: "ch_1", seq: 3, authorId: "u_a", content: "c".repeat(80), createdAt: "2026-12-17T01:02:00.000Z" },
    ]
    const hydrated = rows.map((r) => ({
      seq: `#${r.seq}`,
      channel: "/s#0001/gen",
      sender: "@alice#0001",
      content: { text: r.content },
      time: r.createdAt,
    }))
    const singleWireBytes = new TextEncoder().encode(JSON.stringify(hydrated[0])).byteLength

    // 1. Legacy pull (ackPulled omitted): never acks
    mockListUnreadMessagesForAgent.mockResolvedValueOnce(rows.slice(0, 2))
    mockToAgentMessages.mockResolvedValueOnce(hydrated.slice(0, 2))
    const legacyRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ max: 20 }),
      },
      env,
    )
    expect(legacyRes.status).toBe(200)
    const legacyBody = (await legacyRes.json()) as Record<string, unknown>
    expect(legacyBody.hasMore).toBe(false)
    expect(legacyBody.ackApplied).toBeUndefined()
    expect(mockBumpReadCursor).not.toHaveBeenCalled()

    // 2. ackPulled: true with max: 2 and 3 rows (hasMore: true): acks ONLY seq #2, never #3
    mockListUnreadMessagesForAgent.mockResolvedValueOnce(rows)
    mockToAgentMessages.mockResolvedValueOnce(hydrated.slice(0, 2))
    const maxCapRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ max: 2, ackPulled: true }),
      },
      env,
    )
    expect(maxCapRes.status).toBe(200)
    const maxCapBody = (await maxCapRes.json()) as {
      messages: unknown[]
      hasMore: boolean
      ackApplied?: Array<{ channel: string; seq: number }>
      ackFailed?: unknown[]
    }
    expect(maxCapBody.messages).toHaveLength(2)
    expect(maxCapBody.hasMore).toBe(true)
    expect(maxCapBody.ackApplied).toEqual([{ channel: "/s#0001/gen", channelId: "ch_1", seq: 2 }])
    expect(maxCapBody.ackFailed).toEqual([])
    expect(mockBumpReadCursor).toHaveBeenCalledTimes(1)
    expect(mockBumpReadCursor).toHaveBeenCalledWith(expect.anything(), "b_1", { channelId: "ch_1" }, 2)
    mockBumpReadCursor.mockClear()

    // 3. ackPulled: true with maxBytes fitting only 1 message: returns 1, hasMore: true, acks ONLY seq #1
    mockListUnreadMessagesForAgent.mockResolvedValueOnce(rows.slice(0, 2))
    mockToAgentMessages.mockResolvedValueOnce(hydrated.slice(0, 2))
    const byteCapRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ max: 20, maxBytes: singleWireBytes + 5, ackPulled: true }),
      },
      env,
    )
    expect(byteCapRes.status).toBe(200)
    const byteCapBody = (await byteCapRes.json()) as {
      messages: Array<{ seq: string }>
      hasMore: boolean
      ackApplied?: Array<{ channel: string; seq: number }>
      ackCursors?: Array<{ channel: string; seq: number }>
    }
    expect(byteCapBody.messages.map((m) => m.seq)).toEqual(["#1"])
    expect(byteCapBody.hasMore).toBe(true)
    expect(byteCapBody.ackCursors).toEqual([{ channel: "/s#0001/gen", channelId: "ch_1", seq: 1 }])
    expect(byteCapBody.ackApplied).toEqual([{ channel: "/s#0001/gen", channelId: "ch_1", seq: 1 }])
    expect(mockBumpReadCursor).toHaveBeenCalledTimes(1)
    expect(mockBumpReadCursor).toHaveBeenCalledWith(expect.anything(), "b_1", { channelId: "ch_1" }, 1)
    mockBumpReadCursor.mockClear()

    // 4. First message alone exceeds maxBytes: returns messages: [], hasMore: true, and acks NOTHING
    mockListUnreadMessagesForAgent.mockResolvedValueOnce(rows.slice(0, 1))
    mockToAgentMessages.mockResolvedValueOnce(hydrated.slice(0, 1))
    const oversizeRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ max: 20, maxBytes: 16, ackPulled: true }),
      },
      env,
    )
    expect(oversizeRes.status).toBe(200)
    const oversizeBody = (await oversizeRes.json()) as {
      messages: unknown[]
      hasMore: boolean
      ackApplied?: unknown[]
      ackFailed?: unknown[]
    }
    expect(oversizeBody.messages).toEqual([])
    expect(oversizeBody.hasMore).toBe(true)
    expect(oversizeBody.ackApplied).toEqual([])
    expect(oversizeBody.ackFailed).toEqual([])
    expect(mockBumpReadCursor).not.toHaveBeenCalled()
  })
})
