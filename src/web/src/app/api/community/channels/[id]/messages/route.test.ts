import { BUSINESS_SCHEMA_VERSION, queries } from "@alook/shared"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })),
}))

const mockGetChannelForMember = vi.fn()
const mockGetChannel = vi.fn()
const mockCreateMessage = vi.fn()
const mockGetMessage = vi.fn()
const mockGetMessageByAuthorAndNonce = vi.fn()
const mockGetMessageInScope = vi.fn()
const mockGetMessagesByIdsInScope = vi.fn()
const mockListMembers = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockFindServerMembersByHandles = vi.fn()
const mockCreateMentions = vi.fn()
const mockListChildChannels = vi.fn()
const mockIsChannelPrivate = vi.fn(() => false)
const mockGetPrivateChannelAudienceUserIds = vi.fn(() => [] as string[])
const mockListMessages = vi.fn()
const mockListMessagesAround = vi.fn()
const mockListMessagesSince = vi.fn()
const mockGetLatestMessageSeq = vi.fn()
const mockGetFirstPeerMessageAfterSeq = vi.fn<(...args: unknown[]) => Promise<null>>(async () => null)
const mockListByMessageIds = vi.fn()
const mockListReactionsByMessageIds = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetDM = vi.fn()
const mockGetDMPeer = vi.fn()
const mockIsBlocked = vi.fn()
const mockAreFriends = vi.fn()
const mockCreateOrGetDM = vi.fn()
const mockListMessagesBySeq = vi.fn()
const mockToAgentMessages = vi.fn()
const mockToAgentMessage = vi.fn()
const mockGetLatestSeqForScope = vi.fn()
const mockGetReadState = vi.fn()
const mockGetChannelReadStateSnapshot = vi.fn()
const mockListForumThreads = vi.fn()
const mockForumFirstMessages = vi.fn()
const mockForumTags = vi.fn()
const mockForumParticipants = vi.fn()
const mockHasDeliverableUnreadForAgentScope = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockResolveChannelByNameForMember = vi.fn()
const mockGetUserByNameAndDiscriminator = vi.fn()
const mockGetDMBetween = vi.fn()
const mockCreateChannel = vi.fn()
const mockGetThreadChannelByParentMessage = vi.fn()
const mockGetMessageByChannelAndSeq = vi.fn()
const mockAddThreadParticipant = vi.fn()
const mockListThreadParticipantUserIds = vi.fn()
const mockDeleteChannel = vi.fn()
const mockHardDeleteMessage = vi.fn()
const mockRecordFirstAgentReplyPersistedStatement = vi.fn(() => ({ kind: "first-agent-reply-statement" }))

const mockFanOutToChannel = vi.fn()
const mockFanOutToUsers = vi.fn()
const mockBroadcastToUserSafe = vi.fn()
const mockDispatchCommittedMessage = vi.fn(async () => {})
const mockBroadcastToUser = vi.fn()
const mockCheckMessageRateLimit = vi.fn()
const mockGetDb = vi.fn(() => ({}))
const mockGetPrimaryDb = vi.fn(() => ({}))
vi.mock("@/lib/db", () => ({
  getDb: (...a: unknown[]) => mockGetDb(...a),
  getPrimaryDb: (...a: unknown[]) => mockGetPrimaryDb(...a),
}))

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (...a: unknown[]) => mockCheckMessageRateLimit(...a),
}))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityChannel: {
        getChannelForMember: (...a: unknown[]) => mockGetChannelForMember(...a),
        getChannel: (...a: unknown[]) => mockGetChannel(...a),
        resolveChannelByNameForMember: (...a: unknown[]) => mockResolveChannelByNameForMember(...a),
        listChildChannels: (...a: unknown[]) => mockListChildChannels(...a),
        listChildChannelsByParentMessageIds: (...a: unknown[]) => mockListChildChannels(...a),
        isChannelPrivate: (...a: unknown[]) => mockIsChannelPrivate(...a),
        getChannelScopeDescriptor: async (db: unknown, channelId: string) => {
          const isPrivate = await mockIsChannelPrivate(db, channelId)
          return {
            id: channelId,
            type: "text",
            serverId: "s1",
            categoryId: null,
            parentChannelId: null,
            creatorId: null,
            anchorId: channelId,
            anchorCreatorId: null,
            isPrivate: Boolean(isPrivate),
            anchorBotAccessPolicy: "all" as const,
          }
        },
        getPrivateChannelAudienceUserIds: (...a: unknown[]) => mockGetPrivateChannelAudienceUserIds(...a),
        createChannel: (...a: unknown[]) => mockCreateChannel(...a),
        getThreadChannelByParentMessage: (...a: unknown[]) => mockGetThreadChannelByParentMessage(...a),
        deleteChannel: (...a: unknown[]) => mockDeleteChannel(...a),
      },
      communityMessage: {
        isMessageAttachmentConflict: actual.queries.communityMessage.isMessageAttachmentConflict,
        createMessage: (...a: unknown[]) => mockCreateMessage(...a),
        getMessage: (...a: unknown[]) => mockGetMessage(...a),
        getMessageByAuthorAndNonce: (...a: unknown[]) => mockGetMessageByAuthorAndNonce(...a),
        getMessageInScope: (...a: unknown[]) => mockGetMessageInScope(...a),
        getMessagesByIdsInScope: (...a: unknown[]) => mockGetMessagesByIdsInScope(...a),
        getMessagesByIdsInChannels: vi.fn(async () => []),
        getFirstMessageResourcesByChannelIds: (...a: unknown[]) => mockForumFirstMessages(...a),
        listMessages: (...a: unknown[]) => mockListMessages(...a),
        listMessagesAround: (...a: unknown[]) => mockListMessagesAround(...a),
        listMessagesSince: (...a: unknown[]) => mockListMessagesSince(...a),
        getLatestMessageSeq: (...a: unknown[]) => mockGetLatestMessageSeq(...a),
        getFirstPeerMessageAfterSeq: (...a: unknown[]) => mockGetFirstPeerMessageAfterSeq(...a),
        getMessageByChannelAndSeq: (...a: unknown[]) => mockGetMessageByChannelAndSeq(...a),
        hardDeleteMessage: (...a: unknown[]) => mockHardDeleteMessage(...a),
        getMessageByAuthorAndNonce: (...a: unknown[]) => mockGetMessageByAuthorAndNonce(...a),
      },
      communityMember: {
        listMembers: (...a: unknown[]) => mockListMembers(...a),
        listMemberUserIds: (...a: unknown[]) => mockListMemberUserIds(...a),
        findServerMembersByHandles: (...a: unknown[]) => mockFindServerMembersByHandles(...a),
      },
      communityMention: {
        createMentions: (...a: unknown[]) => mockCreateMentions(...a),
      },
      communityThread: {
        listForumThreadsByCreatedAt: (...a: unknown[]) => mockListForumThreads(...a),
        listParticipantsForChannels: (...a: unknown[]) => mockForumParticipants(...a),
        addThreadParticipants: vi.fn(async () => undefined),
        addThreadParticipant: (...a: unknown[]) => mockAddThreadParticipant(...a),
        listThreadParticipantUserIds: (...a: unknown[]) => mockListThreadParticipantUserIds(...a),
      },
      communityAttachment: {
        listByMessageIds: (...a: unknown[]) => mockListByMessageIds(...a),
      },
      communityMessageTag: { listTagsForMessages: (...a: unknown[]) => mockForumTags(...a) },
      communityReaction: {
        listReactionsByMessageIds: (...a: unknown[]) => mockListReactionsByMessageIds(...a),
      },
      communityUserProfile: { getResourceProfiles: vi.fn(async (_db: unknown, ids: string[]) => ids.map(id => ({ id, name: id === "peer" ? "Peer" : "Author", discriminator: "0042", avatar: null, avatarVersion: id === "peer" ? 5 : 0 }))), getProfilesByUserIds: vi.fn(async () => []) },
      user: {
        getUsersByIds: vi.fn(async (_db: unknown, ids: string[]) => ids.map(id => ({ id, name: "Author", discriminator: "0042", image: null, avatarVersion: 0 }))),
        getUserPublic: (...a: unknown[]) => mockGetUserPublic(...a),
        getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a),
        getUserByNameAndDiscriminator: (...a: unknown[]) => mockGetUserByNameAndDiscriminator(...a),
      },
      // The door's DM arm (requireDMAccess) uses these when a DM id is dispatched.
      communityDm: {
        getDM: (...a: unknown[]) => mockGetDM(...a),
        getDMPeer: (...a: unknown[]) => mockGetDMPeer(...a),
        getDMBetween: (...a: unknown[]) => mockGetDMBetween(...a),
        createOrGetDM: (...a: unknown[]) => mockCreateOrGetDM(...a),
      },
      communityFriendship: {
        isBlocked: (...a: unknown[]) => mockIsBlocked(...a),
        areFriends: (...a: unknown[]) => mockAreFriends(...a),
        hydrateApprovalsForDmMessages: vi.fn(async () => new Map()),
      },
      // Bot read arm (GET dual-actor): seq-window + agent-message projection.
      communityAgentInbox: {
        listMessagesBySeq: (...a: unknown[]) => mockListMessagesBySeq(...a),
        toAgentMessages: (...a: unknown[]) => mockToAgentMessages(...a),
        toAgentMessage: (...a: unknown[]) => mockToAgentMessage(...a),
        getLatestSeqForScope: (...a: unknown[]) => mockGetLatestSeqForScope(...a),
        hasDeliverableUnreadForAgentScope: (...a: unknown[]) => mockHasDeliverableUnreadForAgentScope(...a),
      },
      communityReadState: {
        getReadState: (...a: unknown[]) => mockGetReadState(...a),
        getChannelReadStateSnapshot: (...a: unknown[]) => mockGetChannelReadStateSnapshot(...a),
      },
      communityFunnelAnalytics: {
        recordFirstAgentReplyPersistedStatement: (...a: unknown[]) => mockRecordFirstAgentReplyPersistedStatement(...a),
      },
      // resolveTargetForMember (real, for the bot ref-via-query arm) resolves
      // the server then channel by name, both member-scoped.
      communityServer: {
        resolveServerByNameForMember: (...a: unknown[]) => mockResolveServerByNameForMember(...a),
      },
    },
  }
})

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToChannel: (...a: unknown[]) => mockFanOutToChannel(...a),
  fanOutToUsers: (...a: unknown[]) => mockFanOutToUsers(...a),
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
}))

vi.mock("@/lib/community/server/message-dispatcher.server", () => ({
  dispatchCommittedMessage: (...a: unknown[]) => mockDispatchCommittedMessage(...a),
}))

vi.mock("@/lib/broadcast", () => ({
  broadcastToUser: (...a: unknown[]) => mockBroadcastToUser(...a),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: any) => {

    return ({ context: { env: { DB: {} }, userId: "u1", email: "u@t.com" } })
  } },
}))

// POST is now the dual-actor door (communityActorPolicy). These POST tests
// exercise the HUMAN arm — mock the wrapper to yield a human actor + the real
// channelId from the path. The bot arm is covered in the send-fold tests.
vi.mock("@/lib/middleware/community-actor", () => ({
  // Credential-based actor dispatch (mirrors the real wrapper): a crk_ bearer →
  // bot actor, else → human. Lets the bot-read arm be exercised via header.
  communityActorPolicy: () => ({ resolve: async (req: any) => {

    const authz = req?.headers?.get?.("Authorization") ?? ""
    const actor = authz.startsWith("Bearer crk_")
      ? { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "m_1" }
      : { kind: "human", userId: "u1", email: "u@t.com" }
    return ({ context: { env: { DB: {} }, actor } })
  } }),
}))


import { POST, GET } from "./route"
import { MAX_MESSAGE_CONTENT_LENGTH, MAX_ATTACHMENTS_PER_MESSAGE, MAX_FORUM_TAG_LENGTH, WS_EVENTS, PARTICIPANT_SOURCE } from "@alook/shared"

function postReq(body: unknown) {
  return new NextRequest("http://localhost/api/community/channels/c1/messages", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) },
  })
}

function botPostReq(body: unknown) {
  return new NextRequest("http://localhost/api/community/channels/send/messages", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: "Bearer crk_test" },
  })
}

function getReq() {
  return new NextRequest("http://localhost/api/community/channels/c1/messages", { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } })
}

const ctx = { params: { id: "c1" } } as any

describe("POST /api/community/channels/[id]/messages", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
    // The door's single mask (requireMessageSurfaceAccess) probes getChannel
    // first to dispatch by surface; default = the same text channel.
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
    mockCreateMessage.mockImplementation(async (_db: unknown, data: { clientNonce?: string }) => ({ id: "m1", clientNonce: data.clientNonce ?? null }))
    // Human author by default.
    mockGetUserInternal.mockResolvedValue({ isBot: false, deletedAt: null })
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 12,
      authorId: "u1",
      authorName: "Alice",
      authorImage: null,
      authorAvatarVersion: 0,
      authorEmail: "u1@t.com",
      content: "hello",
      type: "default",
      mentionType: null,
      replyToId: null,
      channelId: "c1",
      embeds: null,
      createdAt: "2026-06-30T00:00:00.000Z",
    })
    mockGetMessageByAuthorAndNonce.mockResolvedValue(null)
    mockListMembers.mockResolvedValue([])
    mockFindServerMembersByHandles.mockResolvedValue([])
    mockListByMessageIds.mockResolvedValue([])
    mockListReactionsByMessageIds.mockResolvedValue([])
    mockListMemberUserIds.mockResolvedValue([])
    mockGetMessagesByIdsInScope.mockResolvedValue([])
    mockCreateMentions.mockResolvedValue(undefined)
    mockFanOutToChannel.mockResolvedValue(undefined)
    mockBroadcastToUser.mockResolvedValue(undefined)
    mockGetLatestSeqForScope.mockResolvedValue(0)
    mockGetReadState.mockResolvedValue(null)
    mockHasDeliverableUnreadForAgentScope.mockResolvedValue(false)
    mockToAgentMessage.mockImplementation(async (_db, row, _user, attachments) => ({ ...row, attachments }))
    mockCheckMessageRateLimit.mockResolvedValue({ allowed: true })
    mockCreateChannel.mockResolvedValue({ id: "thread_1", creatorId: "u1", createdAt: "t0", name: "thread" })
    mockGetThreadChannelByParentMessage.mockResolvedValue({ id: "thread_1", creatorId: "u1", createdAt: "t0", name: "thread" })
    mockAddThreadParticipant.mockResolvedValue(null)
    mockListThreadParticipantUserIds.mockResolvedValue([])
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
    mockIsBlocked.mockResolvedValue(false)
    mockAreFriends.mockResolvedValue(true)
    mockGetDMBetween.mockResolvedValue(null)
  })

  it.each([false, true])("confirms a full v3 human message from a nonce-free read-back with replay=%s", async (replay) => {
    const row = { id: "m1", channelId: "c1", seq: 12, authorId: "u1", authorName: "Alice", authorImage: null, authorAvatarVersion: 0,
      content: "hello", type: "default", mentionType: null, replyToId: null, embeds: null, createdAt: "now" }
    mockGetMessage.mockResolvedValue(row)
    mockGetMessageByAuthorAndNonce.mockResolvedValue(replay ? row : null)
    const request = postReq({ content: "hello", nonce: "v3-nonce" })
    request.headers.set("x-alook-community-contract", String(BUSINESS_SCHEMA_VERSION))
    request.headers.set("cookie", "_ga=GA1.1.123.456")
    const response = await POST(request, ctx)
    expect(response.status).toBe(replay ? 200 : 201)
    expect(response.headers.get("x-alook-community-contract")).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(response.cookies.get("alook_ga_session")).toBeUndefined()
    expect(await response.json()).toEqual({ relatedMessages: [], profiles: [{ id: "u1", name: "Author", discriminator: "0042", avatar: null, avatarVersion: 0 }], contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1", deduped: replay, message: {
      id: "m1", channelId: "c1", seq: 12, authorId: "u1", authorName: "Alice", authorAvatar: null, authorAvatarVersion: 0,
      content: "hello", type: "chat", mentionType: null, replyToId: null, clientNonce: "v3-nonce", createdAt: "now", attachments: [],
    } })
    if (replay) expect(mockCreateMessage).not.toHaveBeenCalled()
    else expect(mockCreateMessage).toHaveBeenCalledOnce()
  })

  it.each([
    {
      name: "field types",
      body: { channel: 42, content: { text: 17 } },
      details: {
        formErrors: [],
        fieldErrors: {
          channel: ["Invalid input: expected string, received number"],
          content: ["Invalid input: expected string, received number"],
        },
      },
    },
    {
      name: "empty message",
      body: { channel: "/demo#0042/general", content: { text: " " } },
      details: { formErrors: ["message must have text or attachments"], fieldErrors: {} },
    },
  ])("rejects bot schema-invalid $name with the original details wire before target or write work", async ({ body, details }) => {
    const res = await POST(botPostReq(body), ctx)

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: "invalid payload", details })
    expect(mockGetPrimaryDb).toHaveBeenCalledOnce()
    for (const [name, mock] of Object.entries({
      resolveServer: mockResolveServerByNameForMember,
      getChannel: mockGetChannel,
      getChannelForMember: mockGetChannelForMember,
      createDm: mockCreateOrGetDM,
      replay: mockGetMessageByAuthorAndNonce,
      rateLimit: mockCheckMessageRateLimit,
      createChannel: mockCreateChannel,
      createMessage: mockCreateMessage,
      createMentions: mockCreateMentions,
      agentProjection: mockToAgentMessage,
      dispatch: mockDispatchCommittedMessage,
      channelFanout: mockFanOutToChannel,
      userBroadcast: mockBroadcastToUserSafe,
    })) expect(mock, name).not.toHaveBeenCalled()
  })

  it.each(["sent", "unaligned", "forbidden", "attachment", "race"])("treats optional force flag as compatible no-op while preserving send guards: %s", async (outcome) => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "c1", serverId: "s1", type: "text", parentChannelId: null }])
    if (outcome === "unaligned") {
      mockGetLatestSeqForScope.mockResolvedValue(1)
      mockHasDeliverableUnreadForAgentScope.mockResolvedValue(true)
    }
    if (outcome === "forbidden") mockGetChannelForMember.mockResolvedValue(null)
    if (outcome === "attachment") mockCreateMessage.mockRejectedValueOnce(new Error("NOT NULL constraint failed: community_message.content"))
    if (outcome === "race") mockCreateMessage.mockResolvedValueOnce(null)
    const res = await POST(botPostReq({
      channel: "/demo#0042/general", content: { text: "same update" }, force: true,
      ...(outcome === "attachment" ? { attachments: ["foreign"] } : {}),
    }), ctx)
    const result = await res.json()
    if (outcome === "sent") {
      expect(result.state).toBe("sent")
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
      expect(mockCreateMessage.mock.calls[0][1].expectedSeq).toBeDefined()
    } else {
      expect(result.code).toBeUndefined()
      expect(result.hint).toBeUndefined()
      if (outcome === "unaligned" || outcome === "race") expect(result).toMatchObject({ state: "blocked", reason: "unaligned" })
      else expect(res.status).toBe(outcome === "forbidden" ? 403 : 400)
      expect(mockDispatchCommittedMessage).not.toHaveBeenCalled()
      if (outcome === "unaligned" || outcome === "forbidden") expect(mockCreateMessage).not.toHaveBeenCalled()
    }
  })

  it.each([false, true])("resolves a bot reply only within the selected channel (found=%s)", async (found) => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "c1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetMessageByChannelAndSeq.mockResolvedValueOnce(found ? { id: "reply_1", authorId: "u2", type: "default" } : null)
    const response = await POST(botPostReq({ channel: "/demo#0042/general", content: { text: "reply" }, replyToSeq: 7 }), ctx)
    expect(mockGetMessageByChannelAndSeq).toHaveBeenCalledWith({}, { channelId: "c1" }, 7)
    expect(mockGetMessageInScope).not.toHaveBeenCalled()
    if (found) {
      expect(response.status).toBe(200)
      expect((await response.json()).state).toBe("sent")
      expect(mockCreateMessage.mock.calls[0][1].replyToId).toBe("reply_1")
    } else {
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: "reply target #7 not found in /demo#0042/general" })
      expect(mockCreateMessage).not.toHaveBeenCalled()
    }
  })

  it("short-circuits deliverable unread check when latestSeq is already at or below seen", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "c1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetLatestSeqForScope.mockResolvedValue(5)
    mockGetReadState.mockResolvedValue({ lastReadSeq: 5 })

    const res = await POST(botPostReq({ channel: "/demo#0042/general", content: { text: "aligned reply" } }), ctx)

    expect(res.status).toBe(200)
    expect((await res.json()).state).toBe("sent")
    expect(mockHasDeliverableUnreadForAgentScope).not.toHaveBeenCalled()
    expect(mockCreateMessage.mock.calls[0][1].expectedSeq).toBe(5)
  })

  it.each([undefined, "", "resolve"])("rejects a human send without a real path ID (%s), even with a body ref", async (id) => {
    const params: Record<string, string> = id === undefined ? {} : { id }
    const response = await POST(postReq({ content: "hello", channel: "/demo#0042/general" }), { params })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "missing channel id" })
    expect(mockCheckMessageRateLimit).not.toHaveBeenCalled()
    expect(mockGetChannel).not.toHaveBeenCalled()
    expect(mockCreateMessage).not.toHaveBeenCalled()
    expect(mockHasDeliverableUnreadForAgentScope).not.toHaveBeenCalled()
  })

  it("starts the write path on a first-primary D1 session", async () => {
    const res = await POST(postReq({ content: "hello" }), ctx)

    expect(res.status).toBe(201)
    expect(mockGetPrimaryDb).toHaveBeenCalledTimes(1)
    expect(mockGetDb).not.toHaveBeenCalled()
  })

  it.each([BUSINESS_SCHEMA_VERSION])("accepts a forum opener with current contract %s without server analytics cookies", async (contract) => {
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "forum", parentChannelId: null })
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "forum", parentChannelId: null })
    const request = postReq({ content: "a post's opener message" })
    request.headers.set("x-alook-community-contract", String(contract))
    const res = await POST(request, ctx)
    expect(res.status).toBe(201)
    expect(mockCreateMessage).toHaveBeenCalled()
    expect(res.cookies.get("alook_ga_session")).toBeUndefined()
    expect(res.headers.get("x-alook-community-contract")).toBe(String(BUSINESS_SCHEMA_VERSION))
    const confirmation = await res.json()
    expect(confirmation).toMatchObject({ message: { id: "m1" }, threadId: "thread_1", contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1", deduped: false })
  })

  it("a DM id via the door routes to the DM arm — the block gate runs (blocked peer → 403, not a silent channel-route bypass)", async () => {
    // Corrected direction (one door): a DM id is a valid target here, dispatched
    // to requireDMAccess (which runs the block check) — NOT the old two-door
    // "reject DM on channel route with 400". The P0 the old test guarded (block
    // bypass) is now closed by the dm arm running requireDMAccess, proven here:
    // a blocked peer is refused 403, and createCommunityMessage never fires.
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: null, type: "dm", parentChannelId: null })
    mockGetDM.mockResolvedValue({ id: "c1", lastMessageAt: null, createdAt: "t" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "u2" })
    mockIsBlocked.mockResolvedValue(true)
    const res = await POST(postReq({ content: "sneaking past block" }), ctx)
    expect(res.status).toBe(403)
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("keeps an existing DM readable but denies a human send after unfriend", async () => {
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: null, type: "dm", parentChannelId: null })
    mockGetDM.mockResolvedValue({ id: "c1", lastMessageAt: "t", createdAt: "t0" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "u2" })
    mockAreFriends.mockResolvedValue(false)

    const res = await POST(postReq({ content: "after unfriend" }), ctx)

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: "accepted friendship required" })
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("returns 429 with Retry-After when the sender is rate limited", async () => {
    mockCheckMessageRateLimit.mockResolvedValue({ allowed: false, retryAfterSec: 7 })

    const res = await POST(postReq({ content: "hello" }), ctx)

    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("7")
    expect(mockCreateMessage).not.toHaveBeenCalled()
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })

  it("checks rate limit and channel access in parallel on web sends while preserving 429 precedence", async () => {
    let releaseRateLimit!: (value: { allowed: boolean; retryAfterSec?: number }) => void
    mockCheckMessageRateLimit.mockImplementationOnce(() => new Promise((resolve) => { releaseRateLimit = resolve }))
    mockGetChannelForMember.mockResolvedValueOnce(null)

    const pending = POST(postReq({ content: "hello" }), ctx)
    await vi.waitFor(() => expect(mockGetChannel).toHaveBeenCalledWith({}, "c1"))
    releaseRateLimit({ allowed: false, retryAfterSec: 9 })

    const res = await pending
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("9")
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("checks the rate limit for the sender's userId, scoped after channel-membership auth", async () => {
    const res = await POST(postReq({ content: "hello" }), ctx)
    expect(res.status).toBe(201)
    expect(mockCheckMessageRateLimit).toHaveBeenCalledWith(expect.anything(), "community:msgSend", "u1")
    // Membership check must run before rate limiting (auth first).
    expect(mockGetChannelForMember).toHaveBeenCalled()
  })

  it("returns canonical id, seq, and clientNonce for a fresh accepted send", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 12,
      authorId: "u1",
      authorName: "Alice",
      authorImage: null,
      authorEmail: "u1@t.com",
      content: "hello",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-06-30T00:00:00.000Z",
    })

    const res = await POST(postReq({ content: "hello", nonce: "n1" }), ctx)
    const body = await res.json() as { message: { id: string; seq: number; clientNonce?: string }; deduped?: boolean }

    expect(res.status).toBe(201)
    expect(body).toEqual({ relatedMessages: [], profiles: [{ id: "u1", name: "Author", discriminator: "0042", avatar: null, avatarVersion: 0 }],
      contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1", deduped: false,
      message: expect.objectContaining({ id: "m1", seq: 12, clientNonce: "n1" }),
    })
  })

  it.each([false, true])("keeps scoped reply presentation on POST with replay=%s", async (replay) => {
    const row = { id: "reply_message", seq: 8, clientNonce: "n1", channelId: "c1", authorId: "u1", authorName: "Alice",
      authorImage: null, authorAvatarVersion: 0, content: "@Bob reply", type: "default", mentionType: null,
      replyToId: "reply_target", embeds: null, createdAt: "2026-06-30T00:00:00.000Z" }
    mockGetMessage.mockResolvedValue(row)
    if (replay) mockGetMessageByAuthorAndNonce.mockResolvedValue(row)
    mockGetMessageInScope.mockResolvedValue({ seq: 1, createdAt: "2026-06-29T00:00:00.000Z", replyToId: null, clientNonce: null, type: "default", embeds: null, mentionType: null, authorImage: null, authorAvatarVersion: 0, id: "reply_target", channelId: "c1", authorId: "u2", authorName: "Bob", content: "prior" })
    mockGetMessagesByIdsInScope.mockResolvedValue([{ seq: 1, createdAt: "2026-06-29T00:00:00.000Z", replyToId: null, clientNonce: null, type: "default", embeds: null, mentionType: null, authorImage: null, authorAvatarVersion: 0, id: "reply_target", channelId: "c1", authorId: "u2", authorName: "Bob", content: "prior" }])
    const response = await POST(postReq({ content: "@Bob reply", nonce: "n1", replyToId: "reply_target" }), ctx)
    expect(response.status).toBe(replay ? 200 : 201)
    expect((await response.json()).message).toMatchObject({ id: row.id, replyToId: "reply_target",
      replyTo: { id: "reply_target", authorId: "u2", authorName: "Bob", } })
    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledWith(expect.anything(), ["reply_target"], { channelId: "c1" })
  })

  it("does not revive a deleted or out-of-scope reply in a deduplicated POST", async () => {
    mockGetMessageByAuthorAndNonce.mockResolvedValue({ id: "reply_message", seq: 8, clientNonce: "n1", channelId: "c1", authorId: "u1", authorName: "Alice",
      authorImage: null, authorAvatarVersion: 0, content: "reply", type: "default", mentionType: null,
      replyToId: "reply_target", embeds: null, createdAt: "2026-06-30T00:00:00.000Z" })
    mockGetMessagesByIdsInScope.mockResolvedValue([{ seq: 1, createdAt: "2026-06-29T00:00:00.000Z", replyToId: null, clientNonce: null, type: "default", embeds: null, mentionType: null, authorImage: null, authorAvatarVersion: 0, id: "reply_target", channelId: "other", authorId: "u2", authorName: "Secret", content: "private" }])
    const response = await POST(postReq({ content: "reply", nonce: "n1" }), ctx)
    expect(response.status).toBe(200)
    expect((await response.json()).message.replyTo).toEqual({ id: "reply_target", authorName: "Deleted user", deleted: true })
  })

  it("returns the original canonical contract for a same-nonce replay", async () => {
    mockGetMessageByAuthorAndNonce.mockResolvedValue({
      id: "m-existing",
      seq: 8,
      clientNonce: "n1",
      channelId: "c1",
      authorId: "u1",
      authorName: "Alice",
      authorImage: null,
      authorEmail: "u1@t.com",
      content: "hello",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-06-30T00:00:00.000Z",
    })

    const res = await POST(postReq({ content: "hello", nonce: "n1" }), ctx)
    const body = await res.json() as { message: { id: string; seq: number; clientNonce?: string }; deduped: boolean }

    expect(res.status).toBe(200)
    expect(body).toEqual({ relatedMessages: [], profiles: [{ id: "u1", name: "Author", discriminator: "0042", avatar: null, avatarVersion: 0 }],
      contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1",
      message: expect.objectContaining({ id: "m-existing", seq: 8, clientNonce: "n1" }),
      deduped: true,
    })
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("returns the full current message resource for human POST convergence", async () => {
    const row = {
      id: "m_full",
      clientNonce: "client-1",
      authorAvatarVersion: 0,
      authorId: "u1",
      authorName: "Canonical Author",
      authorImage: "https://avatar.test/u1.png",
      authorEmail: "u1@t.com",
      content: "canonical content",
      type: "default",
      mentionType: null,
      replyToId: null,
      channelId: "c1",
      embeds: [{ title: "Canonical embed" }],
      seq: 42,
      createdAt: "2026-08-07T10:00:00.000Z",
    }
    mockGetMessage.mockResolvedValue(row)

    const response = await POST(postReq({ content: "canonical content", nonce: "client-1" }), ctx)

    expect(response.status).toBe(201)
    expect(response.headers.get("x-alook-community-contract")).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(response.cookies.get("alook_ga_session")).toBeUndefined()
    expect(await response.json()).toEqual({ relatedMessages: [], profiles: [{ id: "u1", name: "Author", discriminator: "0042", avatar: null, avatarVersion: 0 }],
      contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1", deduped: false,
      message: {
        id: "m_full", channelId: "c1", seq: 42, clientNonce: "client-1",
        authorId: "u1", authorName: "Canonical Author", authorAvatar: "https://avatar.test/u1.png", authorAvatarVersion: 0,
        content: "canonical content", type: "chat", mentionType: null, replyToId: null,
        attachments: [], embeds: [{ title: "Canonical embed" }], createdAt: "2026-08-07T10:00:00.000Z",
      },
    })
  })

  it("rejects content longer than MAX_MESSAGE_CONTENT_LENGTH with 400", async () => {
    const tooLong = "a".repeat(MAX_MESSAGE_CONTENT_LENGTH + 1)
    const res = await POST(postReq({ content: tooLong }), ctx)
    expect(res.status).toBe(400)
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("rejects more than MAX_ATTACHMENTS_PER_MESSAGE attachments with 400", async () => {
    const attachmentIds = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, i) => `att_${i}`)
    const res = await POST(postReq({ content: "ok", attachments: attachmentIds }), ctx)
    expect(res.status).toBe(400)
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("passes reusable attachment IDs to the atomic message handler", async () => {
    mockCreateMessage.mockResolvedValue({ id: "m_new" })
    mockListByMessageIds.mockResolvedValue([])
    const res = await POST(postReq({ content: "pics", attachments: ["att_1", "att_2"] }), ctx)
    expect(res.status).toBe(201)
    expect(mockCreateMessage).toHaveBeenCalledWith({}, expect.objectContaining({
      attachmentIds: ["att_1", "att_2"], authorId: "u1", channelId: "c1",
    }))
  })

  it("an atomic missing-file conflict returns 400 without fanout", async () => {
    mockCreateMessage.mockRejectedValueOnce(new Error("NOT NULL constraint failed: community_message.content"))
    const res = await POST(postReq({ content: "file", attachments: ["att_existing", "att_missing"] }), ctx)
    expect(res.status).toBe(400)
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })

  it("fans out @everyone mention to every non-author member", async () => {
    // Content has no "@" — everyone/here broadcast should go through the
    // userId-only projection, not the name-projected listMembers path.
    mockListMemberUserIds.mockResolvedValue(["u1", "u2", "u3"])

    const res = await POST(postReq({ content: "hey team", mentionType: "everyone" }), ctx)

    expect(res.status).toBe(201)
    expect(mockListMemberUserIds).toHaveBeenCalledTimes(1)
    expect(mockListMembers).not.toHaveBeenCalled()
    expect(mockCreateMessage.mock.calls[0][1].mentions).toEqual([{ userId: "u2", kind: "mention" }, { userId: "u3", kind: "mention" }])

    // Delivery receives only the committed identity and pre-loaded facts. The
    // dispatcher reads the mention rows back from D1 and derives policy/audience itself.
    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith(
      {},
      "m1",
      {},
      {
        channel: { id: "c1", serverId: "s1", type: "text", parentChannelId: null },
        attachments: [],
        clientNonce: null,
      },
    )
  })

  it("resolves @Bob candidate via findServerMembersByHandles when content includes an @mention handle", async () => {
    mockFindServerMembersByHandles.mockResolvedValue([
      { userId: "u2", userName: "Bob", discriminator: "0002" },
    ])
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 12,
      authorAvatarVersion: 0,
      authorId: "u1",
      authorName: "Alice",
      authorImage: null,
      authorEmail: "u1@t.com",
      content: "hi @Bob#0002",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-06-30T00:00:00.000Z",
    })

    const res = await POST(postReq({ content: "hi @Bob#0002" }), ctx)

    expect(res.status).toBe(201)
    expect(mockFindServerMembersByHandles).toHaveBeenCalledTimes(1)
    expect(mockFindServerMembersByHandles).toHaveBeenCalledWith({}, "s1", [{ name: "Bob", discriminator: "0002" }])
    expect(mockListMembers).not.toHaveBeenCalled()
    expect(mockListMemberUserIds).not.toHaveBeenCalled()
    expect(mockCreateMessage.mock.calls[0][1].mentions).toEqual([{ userId: "u2", kind: "mention" }])
  })

  it("does not query members for a plain channel post with no '@' and no everyone/here", async () => {
    const res = await POST(postReq({ content: "just a note" }), ctx)
    expect(res.status).toBe(201)
    expect(mockListMembers).not.toHaveBeenCalled()
    expect(mockFindServerMembersByHandles).not.toHaveBeenCalled()
    expect(mockListMemberUserIds).not.toHaveBeenCalled()
  })

  it("hands a thread message to the D1-backed dispatcher without route-owned parent fanout", async () => {
    // A channel row with a non-null parentChannelId is a thread. Server-side
    // detection replaced the client-side branch: the client always POSTs to
    // /channels/{id}, and this route must recognize the thread and fan out
    // CHILD_CHANNEL_UPDATE so the parent's thread indicator ticks. Before the
    // consolidation, this fan-out lived only in /threads/{id}/messages, so a
    // fast user could beat the client's meta fetch and silently skip it.
    mockGetChannelForMember.mockResolvedValue({
      id: "c1",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c-parent",
    })
    mockGetChannel.mockResolvedValue({
      id: "c1",
      serverId: "s1",
      parentChannelId: "c-parent",
      messageCount: 7,
      lastMessageAt: "2026-06-30T01:00:00.000Z",
    })

    const res = await POST(postReq({ content: "in-thread" }), ctx)
    expect(res.status).toBe(201)

    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith(
      {},
      "m1",
      {},
      { attachments: [], clientNonce: null },
    )
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })

  it("does NOT fan CHILD_CHANNEL_UPDATE for a top-level channel (regression)", async () => {
    // Regression: parentChannelId=null must stay the plain-channel path. Only
    // MESSAGE_CREATE should fan out; CHILD_CHANNEL_UPDATE would misdirect the
    // parent-indicator UI for a channel with no parent.
    mockGetChannelForMember.mockResolvedValue({
      id: "c1",
      serverId: "s1",
      type: "text",
      parentChannelId: null,
    })

    const res = await POST(postReq({ content: "top-level" }), ctx)
    expect(res.status).toBe(201)

    const childUpdateCall = mockFanOutToChannel.mock.calls.find(
      (c) => c[1]?.type === WS_EVENTS.CHILD_CHANNEL_UPDATE,
    )
    expect(childUpdateCall).toBeUndefined()
    // (Under the door, getChannel IS called by the dispatch mask
    // (requireMessageSurfaceAccess) for every send — the old "getChannel only in
    // the thread branch" check no longer holds; the real regression guard is the
    // no-CHILD_CHANNEL_UPDATE assertion above.)
  })

  it("human full-command replay hydrates bound attachments before pending validation", async () => {
    const stored = { id: "a1", targetId: "c1", filename: "x.png", contentType: "image/png", size: 10, width: 1, height: 1 }
    mockListByMessageIds.mockResolvedValue([stored])
    mockGetMessageByAuthorAndNonce
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...await mockGetMessage(), clientNonce: "cmd:reply" })

    const first = await POST(postReq({ content: "reply", attachments: ["a1"], nonce: "cmd:reply" }), ctx)
    const replay = await POST(postReq({ content: "reply", attachments: ["a1"], nonce: "cmd:reply" }), ctx)

    expect(first.status).toBe(201)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(expect.objectContaining({ deduped: true }))
    expect(mockGetMessageByAuthorAndNonce).toHaveBeenCalledTimes(2)
    expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    expect(mockCreateMessage.mock.calls[0][1].attachmentIds).toEqual(["a1"])
  })

  it("auto-joins a first-touch thread before alignment, broadcasts once per resulting participant, and blocks on backlog", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "parent_1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetMessageByChannelAndSeq.mockResolvedValue({ id: "root_7" })
    mockGetThreadChannelByParentMessage.mockResolvedValue({ id: "thread_1" })
    mockGetChannel.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockGetChannelForMember.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockAddThreadParticipant.mockResolvedValue({ channelId: "thread_1", userId: "bot_1" })
    mockListThreadParticipantUserIds.mockResolvedValue(["bot_1", "u2", "u2"])
    mockGetLatestSeqForScope.mockResolvedValue(2)
    mockHasDeliverableUnreadForAgentScope.mockResolvedValue(true)

    const res = await POST(botPostReq({
      channel: "/demo#0042/general/#7",
      content: { text: "blind reply" },
    }), ctx)

    expect(await res.json()).toEqual({
      state: "blocked",
      reason: "unaligned",
      unreadCount: 2,
      latestSeq: 2,
    })
    expect(mockAddThreadParticipant).toHaveBeenCalledWith({}, {
      threadChannelId: "thread_1",
      userId: "bot_1",
      source: PARTICIPANT_SOURCE.ADDED,
    })
    expect(mockListThreadParticipantUserIds).toHaveBeenCalledWith({}, "thread_1")
    expect(mockFanOutToUsers).toHaveBeenCalledTimes(1)
    expect(mockFanOutToUsers).toHaveBeenCalledWith(["bot_1", "u2"], {
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE, relation: "notify", present: true,
      serverId: "s1",
      channelId: "thread_1",
      userId: "bot_1",
    })
    expect(mockAddThreadParticipant.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetLatestSeqForScope.mock.invocationCallOrder[0]!,
    )
    expect(mockFanOutToUsers.mock.invocationCallOrder[0]).toBeLessThan(
      mockHasDeliverableUnreadForAgentScope.mock.invocationCallOrder[0]!,
    )
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("auto-joins an empty first-touch thread and continues the existing send", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "parent_1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetMessageByChannelAndSeq.mockResolvedValue({ id: "root_7" })
    mockGetThreadChannelByParentMessage.mockResolvedValue({ id: "thread_1" })
    mockGetChannel.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockGetChannelForMember.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockAddThreadParticipant.mockResolvedValue({ channelId: "thread_1", userId: "bot_1" })
    mockListThreadParticipantUserIds.mockResolvedValue(["bot_1"])

    const res = await POST(botPostReq({
      channel: "/demo#0042/general/#7",
      content: { text: "first reply" },
    }), ctx)

    expect(await res.json()).toEqual(expect.objectContaining({ state: "sent" }))
    expect(mockAddThreadParticipant).toHaveBeenCalledTimes(1)
    expect(mockFanOutToUsers).toHaveBeenCalledTimes(1)
    expect(mockCreateMessage).toHaveBeenCalledTimes(1)
  })

  it("keeps an existing thread participant idempotent without a duplicate member event", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "parent_1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetMessageByChannelAndSeq.mockResolvedValue({ id: "root_7" })
    mockGetThreadChannelByParentMessage.mockResolvedValue({ id: "thread_1" })
    mockGetChannel.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockGetChannelForMember.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockAddThreadParticipant.mockResolvedValue(null)

    const res = await POST(botPostReq({
      channel: "/demo#0042/general/#7",
      content: { text: "next reply" },
    }), ctx)

    expect((await res.json()).state).toBe("sent")
    expect(mockAddThreadParticipant).toHaveBeenCalledTimes(1)
    expect(mockListThreadParticipantUserIds).not.toHaveBeenCalled()
    expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
    expect(mockCreateMessage).toHaveBeenCalledTimes(1)
  })

  it("rejects inaccessible threads before membership or message side effects", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "parent_1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetMessageByChannelAndSeq.mockResolvedValue({ id: "root_7" })
    mockGetThreadChannelByParentMessage.mockResolvedValue({ id: "thread_1" })
    mockGetChannel.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockGetChannelForMember.mockResolvedValue(null)

    const res = await POST(botPostReq({
      channel: "/demo#0042/general/#7",
      content: { text: "forbidden" },
    }), ctx)

    expect(res.status).toBe(403)
    expect(mockAddThreadParticipant).not.toHaveBeenCalled()
    expect(mockHasDeliverableUnreadForAgentScope).not.toHaveBeenCalled()
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("returns a committed thread nonce replay before membership side effects", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "parent_1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetMessageByChannelAndSeq.mockResolvedValue({ id: "root_7" })
    mockGetThreadChannelByParentMessage.mockResolvedValue({ id: "thread_1" })
    mockGetChannel.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockGetChannelForMember.mockResolvedValue({ id: "thread_1", serverId: "s1", type: "thread", parentChannelId: "parent_1" })
    mockGetMessageByAuthorAndNonce.mockResolvedValue({
      id: "m-existing",
      seq: 8,
      clientNonce: "thread-replay",
      channelId: "thread_1",
      authorId: "bot_1",
      authorName: "Bot",
      authorImage: null,
      authorEmail: "bot@t.com",
      content: "already sent",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-06-30T00:00:00.000Z",
    })

    const res = await POST(botPostReq({
      channel: "/demo#0042/general/#7",
      content: { text: "already sent" },
      nonce: "thread-replay",
    }), ctx)

    expect(await res.json()).toEqual(expect.objectContaining({ state: "sent", deduped: true }))
    expect(mockAddThreadParticipant).not.toHaveBeenCalled()
    expect(mockHasDeliverableUnreadForAgentScope).not.toHaveBeenCalled()
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("does not run thread participant preflight for text, DM, or forum-top-level sends", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "text_1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetChannel.mockResolvedValue({ id: "text_1", serverId: "s1", type: "text", parentChannelId: null })
    mockGetChannelForMember.mockResolvedValue({ id: "text_1", serverId: "s1", type: "text", parentChannelId: null })

    const textRes = await POST(botPostReq({
      channel: "/demo#0042/general",
      content: { text: "text" },
    }), ctx)

    mockGetUserByNameAndDiscriminator.mockResolvedValue({ id: "peer_1", discriminator: "0001" })
    mockGetUserInternal.mockResolvedValue({ isBot: false, deletedAt: null })
    mockIsBlocked.mockResolvedValue(false)
    mockCreateOrGetDM.mockResolvedValue({ id: "dm_1" })
    mockGetChannel.mockResolvedValue({ id: "dm_1", serverId: null, type: "dm", parentChannelId: null })
    mockGetDM.mockResolvedValue({ id: "dm_1", lastMessageAt: null, createdAt: "t" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_1" })

    const dmRes = await POST(botPostReq({
      channel: "/.dm/peer#0001",
      content: { text: "dm" },
    }), ctx)

    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "forum_1", serverId: "s1", type: "forum", parentChannelId: null }])
    mockGetChannel.mockResolvedValue({ id: "forum_1", serverId: "s1", type: "forum", parentChannelId: null })
    mockGetChannelForMember.mockResolvedValue({ id: "forum_1", serverId: "s1", type: "forum", parentChannelId: null })

    const forumRes = await POST(botPostReq({
      channel: "/demo#0042/ideas",
      content: { text: "forum opener" },
    }), ctx)

    expect(textRes.status).toBe(200)
    expect(dmRes.status).toBe(200)
    expect(forumRes.status).toBe(200)
    expect(mockAddThreadParticipant).not.toHaveBeenCalled()
  })

  it("denies a CLI bot DM send when the friendship is no longer accepted", async () => {
    mockGetUserByNameAndDiscriminator.mockResolvedValue({ id: "peer_1", discriminator: "0001" })
    mockGetDMBetween.mockResolvedValue({ id: "dm_1" })
    mockGetChannel.mockResolvedValue({ id: "dm_1", serverId: null, type: "dm", parentChannelId: null })
    mockGetDM.mockResolvedValue({ id: "dm_1", lastMessageAt: "t", createdAt: "t0" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_1" })
    mockIsBlocked.mockResolvedValue(false)
    mockAreFriends.mockResolvedValue(false)

    const res = await POST(botPostReq({
      channel: "/.dm/peer#0001",
      content: { text: "after unfriend" },
    }), ctx)

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: "accepted friendship required" })
    expect(mockCreateOrGetDM).not.toHaveBeenCalled()
    expect(mockCreateMessage).not.toHaveBeenCalled()
  })

  it("bot full-command replay bypasses alignment and pending checks after the first committed send", async () => {
    const stored = { id: "a1", targetId: "c1", filename: "x.png", contentType: "image/png", size: 10, width: 1, height: 1 }
    const row = { ...await mockGetMessage(), authorId: "bot_1", clientNonce: "cmd:reply" }
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "c1", serverId: "s1", type: "text", parentChannelId: null }])
    mockGetLatestSeqForScope.mockResolvedValue(1)
    mockListByMessageIds.mockResolvedValue([stored])
    mockGetMessageByAuthorAndNonce
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(row)

    const body = { channel: "/demo#0042/text", content: { text: "reply" }, attachments: ["a1"], nonce: "cmd:reply" }
    const first = await POST(botPostReq(body), ctx)
    const replay = await POST(botPostReq(body), ctx)

    expect(first.status).toBe(200)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(expect.objectContaining({ state: "sent", deduped: true }))
    expect(mockGetMessageByAuthorAndNonce).toHaveBeenCalledTimes(2)
    expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    expect(mockHasDeliverableUnreadForAgentScope).toHaveBeenCalledTimes(1)
  })

  it("bot send that loses the post-check seq race returns a fresh unaligned envelope", async () => {
    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([
      { id: "c1", serverId: "s1", type: "text", parentChannelId: null },
    ])
    mockGetLatestSeqForScope
      .mockResolvedValueOnce(19)
      .mockResolvedValueOnce(20)
    mockGetReadState.mockResolvedValue({ lastReadSeq: 19 })
    mockHasDeliverableUnreadForAgentScope.mockResolvedValue(false)
    mockCreateMessage.mockResolvedValue(null)

    const res = await POST(botPostReq({
      channel: "/demo#0042/text",
      content: { text: "reply" },
    }), ctx)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      state: "blocked",
      reason: "unaligned",
      unreadCount: 1,
      latestSeq: 20,
    })
    expect(mockCreateMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ expectedSeq: 19 }),
    )
    expect(mockDispatchCommittedMessage).not.toHaveBeenCalled()
  })
})

describe("GET /api/community/channels/[id]/messages", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
    // The door's single mask probes getChannel first (dual-actor GET dispatch).
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
    mockListChildChannels.mockResolvedValue([])
    mockListByMessageIds.mockResolvedValue([])
    mockListReactionsByMessageIds.mockResolvedValue([])
    // Every route branch calls `getLatestMessageSeq` — default to a small
    // sentinel so each test doesn't have to wire it individually.
    mockGetLatestMessageSeq.mockResolvedValue(0)
  })

  it("rejects a malformed V2 window before querying messages", async () => {
    const req = new NextRequest("http://localhost/api/community/channels/c1/messages?anchor=one&since=two", { headers: { "X-Alook-Community-Contract": "2" } })
    const res = await GET(req, ctx)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toEqual(expect.any(String))
    expect(mockListMessages).not.toHaveBeenCalled()
    expect(mockListMessagesAround).not.toHaveBeenCalled()
    expect(mockListMessagesSince).not.toHaveBeenCalled()
  })

  it("keeps the read path on the unconstrained replica-capable session", async () => {
    mockListMessages.mockResolvedValue([])

    const res = await GET(getReq(), ctx)

    expect(res.status).toBe(200)
    expect(mockGetDb).toHaveBeenCalledTimes(1)
    expect(mockGetPrimaryDb).not.toHaveBeenCalled()
  })

  it("resolves reply previews via one scoped getMessagesByIdsInScope call (never per-item getMessage)", async () => {
    // 5-message page. 3 have replyToId set:
    //   m-a → target r-in-scope (same channel) → resolves.
    //   m-b → target r-out-of-scope (a different channel) → the scoped query
    //         never returns it (filtered in SQL, not application code) → deleted.
    //   m-c → target r-missing → deleted.
    //   m-d → replies to r-in-scope again → resolves.
    //   m-e → no reply.
    mockListMessages.mockResolvedValue([
      { id: "m-a", seq: 1, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "hey", type: "default", mentionType: null, replyToId: "r-in-scope", channelId: "c1", embeds: null, createdAt: "t1" },
      { id: "m-b", seq: 2, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "leak?", type: "default", mentionType: null, replyToId: "r-out-of-scope", channelId: "c1", embeds: null, createdAt: "t2" },
      { id: "m-c", seq: 3, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "gone", type: "default", mentionType: null, replyToId: "r-missing", channelId: "c1", embeds: null, createdAt: "t3" },
      { id: "m-d", seq: 4, authorId: "u2", authorName: "B", authorEmail: "b@t.com", authorImage: null, authorAvatarVersion: 0, content: "again", type: "default", mentionType: null, replyToId: "r-in-scope", channelId: "c1", embeds: null, createdAt: "t4" },
      { id: "m-e", seq: 5, authorId: "u2", authorName: "B", authorEmail: "b@t.com", authorImage: null, authorAvatarVersion: 0, content: "no reply", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: null, createdAt: "t5" },
    ])
    // The (mocked) scoped query only ever returns in-scope rows — "r-out-of-scope"
    // and "r-missing" are absent, simulating the real WHERE-clause scoping.
    mockGetMessagesByIdsInScope.mockResolvedValue([
      { seq: 1, createdAt: "2026-06-29T00:00:00.000Z", replyToId: null, clientNonce: null, type: "default", embeds: null, mentionType: null, authorImage: null, authorAvatarVersion: 0, id: "r-in-scope", authorId: "zed", authorName: "Zed", content: "original", channelId: "c1", dmConversationId: null },
    ])

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { messages: Array<{ id: string; replyTo?: { id: string; authorName: string; text: string; deleted?: boolean } }> }
    const byId = new Map(body.messages.map((m) => [m.id, m]))

    expect(byId.get("m-a")?.replyTo).toEqual({ id: "r-in-scope", authorId: "zed", authorName: "Zed" })
    expect(byId.get("m-b")?.replyTo).toEqual({ id: "r-out-of-scope", authorName: "Deleted user", deleted: true })
    expect(byId.get("m-c")?.replyTo).toEqual({ id: "r-missing", authorName: "Deleted user", deleted: true })
    expect(byId.get("m-d")?.replyTo).toEqual({ id: "r-in-scope", authorId: "zed", authorName: "Zed" })
    expect(byId.get("m-e")?.replyTo).toBeUndefined()

    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledTimes(1)
    expect(mockGetMessage).not.toHaveBeenCalled()
    const [, , scope] = mockGetMessagesByIdsInScope.mock.calls[0]
    expect(scope).toEqual({ channelId: "c1" })
  })

  it("retries BUSY reply enrichment and preserves the paginated response", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    mockListMessages.mockResolvedValue([
      { id: "m1", seq: 1, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "reply", type: "default", mentionType: null, replyToId: "r1", channelId: "c1", embeds: null, createdAt: "t1" },
    ])
    mockGetMessagesByIdsInScope
      .mockRejectedValueOnce(new Error("D1_ERROR: database is locked"))
      .mockResolvedValueOnce([{ seq: 1, createdAt: "2026-06-29T00:00:00.000Z", replyToId: null, clientNonce: null, type: "default", embeds: null, mentionType: null, authorImage: null, authorAvatarVersion: 0, id: "r1", authorId: "reply-author", authorName: "B", content: "root", channelId: "c1", dmConversationId: null }])
    const res = await GET(getReq(), ctx)
    const body = await res.json()
    expect(body.messages).toHaveLength(1)
    expect(body.messages[0].replyTo).toEqual({ id: "r1", authorId: "reply-author", authorName: "B" })
    expect(body.page.hasMoreOlder).toBe(false)
    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledTimes(2)
    expect(mockListMessages).toHaveBeenCalledTimes(1)
  })

  it("rethrows a non-BUSY reply-enrichment failure without retrying", async () => {
    const error = new Error("bad projection")
    mockListMessages.mockResolvedValue([
      { id: "m1", seq: 1, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "reply", type: "default", mentionType: null, replyToId: "r1", channelId: "c1", embeds: null, createdAt: "t1" },
    ])
    mockGetMessagesByIdsInScope.mockRejectedValueOnce(error)
    await expect(GET(getReq(), ctx)).rejects.toBe(error)
    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledTimes(1)
  })

  it("returns author.name verbatim — no generated fallback sentinel or email leak", async () => {
    // Post-migration 0050 the shared query returns user.name as a non-empty
    // string. The route must drop the pre-migration cascade
    // (`authorName ?? authorEmail ?? fallback`) and pass the name through.
    mockListMessages.mockResolvedValue([
      {
        id: "m-1",
        seq: 1,
        authorAvatarVersion: 0,
        authorId: "u1",
        authorName: "Alice",
        authorEmail: "alice@example.com",
        authorImage: null,
        content: "hey",
        type: "default",
        mentionType: null,
        replyToId: null,
        channelId: "c1",
        embeds: null,
        createdAt: "t1",
      },
    ])
    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      messages: Array<{ authorName: string; authorAvatar: string | null; authorEmail?: string }>
    }
    expect(body.messages[0]?.authorName).toBe("Alice")
    expect(body.messages[0]?.authorName).not.toBe("Deleted user")
    expect(body.messages[0]?.authorName).not.toContain("@")
    expect(body.messages[0]?.authorAvatar).toBeNull()
    expect(body.messages[0]).not.toHaveProperty("authorEmail")
  })

  it("runs attachment, reaction, reply-target, child-channel, and latest-seq fetches in parallel", async () => {
    // The 5 follow-up fetches have no cross-dependency; they must run
    // concurrently (Promise.all), not sequentially. We prove concurrency by
    // observing the in-flight count of the mocked queries.
    mockListMessages.mockResolvedValue([
      { id: "m-1", seq: 1, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "hi", type: "default", mentionType: null, replyToId: "r-1", channelId: "c1", embeds: null, createdAt: "t1" },
    ])

    let inFlight = 0
    let maxInFlight = 0
    async function tracked<T>(value: T): Promise<T> {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 15))
      inFlight--
      return value
    }
    mockListByMessageIds.mockImplementation(() => tracked([]))
    mockListReactionsByMessageIds.mockImplementation(() => tracked([]))
    mockGetMessagesByIdsInScope.mockImplementation(() => tracked([]))
    mockListChildChannels.mockImplementation(() => tracked([]))
    mockGetLatestMessageSeq.mockImplementation(() => tracked(0))

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)

    // All 5 fetches must have been kicked off before any resolves.
    expect(maxInFlight).toBe(5)
    expect(mockListByMessageIds).toHaveBeenCalledTimes(1)
    expect(mockListReactionsByMessageIds).toHaveBeenCalledTimes(1)
    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledTimes(1)
    expect(mockListChildChannels).toHaveBeenCalledExactlyOnceWith(expect.anything(), "c1", ["m-1"], null)
    expect(mockGetLatestMessageSeq).toHaveBeenCalledTimes(1)
  })

  it("passes parsed embeds through to the response body verbatim", async () => {
    // listMessages already parses embeds at the query layer — the route just
    // forwards. Rows returning `undefined` render as absent embeds; rows with
    // a parsed array render as-is (no double-parse, no re-stringify).
    const parsed = [{ url: "https://x/y", title: "hi" }]
    mockListMessages.mockResolvedValue([
      { id: "m-1", seq: 1, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "with embed", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: parsed, createdAt: "t1" },
      { id: "m-2", seq: 2, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "no embed", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: undefined, createdAt: "t2" },
    ])
    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { messages: Array<{ id: string; embeds?: unknown }> }
    const byId = new Map(body.messages.map((m) => [m.id, m]))
    expect(byId.get("m-1")?.embeds).toEqual(parsed)
    expect(byId.get("m-2")?.embeds).toBeUndefined()
  })

  it("always includes latestSeq in the current page envelope", async () => {
    mockListMessages.mockResolvedValue([])
    mockGetLatestMessageSeq.mockResolvedValue(17)
    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { page: { latestSeq: number } }
    expect(body.page.latestSeq).toBe(17)
    expect(mockGetLatestMessageSeq).toHaveBeenCalledWith(expect.anything(), { channelId: "c1" })
  })

  it("passes a normalized tag into the channel-scoped message query before pagination", async () => {
    mockListMessages.mockResolvedValue([])
    const req = new NextRequest("http://localhost/api/community/channels/c1/messages?tag=%20Bug%20&cursor=2026-01-01T00%3A00%3A00.000Z%7Cm1", { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } })
    const res = await GET(req, ctx)
    expect(res.status).toBe(200)
    expect(mockListMessages).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      channelId: "c1",
      tag: "bug",
      cursor: { createdAt: "2026-01-01T00:00:00.000Z", id: "m1" },
    }))
  })

  it.each(["", "   "])("rejects an explicitly empty tag %j instead of widening to all messages", async (tag) => {
    const req = new NextRequest(`http://localhost/api/community/channels/c1/messages?tag=${encodeURIComponent(tag)}`, { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } })
    const res = await GET(req, ctx)
    expect(res.status).toBe(400)
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  it("rejects a tag longer than the public message-tag limit", async () => {
    const tag = "x".repeat(MAX_FORUM_TAG_LENGTH + 1)
    const req = new NextRequest(`http://localhost/api/community/channels/c1/messages?tag=${tag}`, { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } })
    const res = await GET(req, ctx)
    expect(res.status).toBe(400)
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  describe("?anchor mode", () => {
    it("returns a centered window with the anchor row present, plus latestSeq + cursors", async () => {
      mockGetMessageInScope.mockResolvedValue({
        id: "m_anchor",
        createdAt: "2026-06-30T00:00:03.000Z",
      })
      mockListMessagesAround.mockResolvedValue({
        older: [
          { id: "m_o1", seq: 2, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "o1", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: null, createdAt: "2026-06-30T00:00:02.000Z" },
        ],
        newer: [
          { id: "m_anchor", seq: 3, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "anchor", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: null, createdAt: "2026-06-30T00:00:03.000Z" },
          { id: "m_n1", seq: 4, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "n1", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: null, createdAt: "2026-06-30T00:00:04.000Z" },
        ],
        hasMoreOlder: true,
        hasMoreNewer: false,
      })
      mockGetLatestMessageSeq.mockResolvedValue(9)

      const url = "http://localhost/api/community/channels/c1/messages?anchor=m_anchor"
      const req = new NextRequest(url, { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } })
      const res = await GET(req, ctx)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        messages: Array<{ id: string }>
        page: {
          hasMoreOlder: boolean
          hasMoreNewer: boolean
          olderCursor: string | null
          newerCursor: string | null
          latestSeq: number
        }
      }
      // Order is chronological ASC: older-reversed then newer.
      expect(body.messages.map((m) => m.id)).toEqual(["m_o1", "m_anchor", "m_n1"])
      expect(body.page.hasMoreOlder).toBe(true)
      expect(body.page.hasMoreNewer).toBe(false)
      // olderCursor points at the oldest returned row; newerCursor only when hasMoreNewer.
      expect(body.page.olderCursor).toBe(`2026-06-30T00:00:02.000Z|m_o1`)
      expect(body.page.newerCursor).toBeNull()
      expect(body.page.latestSeq).toBe(9)
      // Scope-first resolve: anchor lookup passes the channel scope.
      expect(mockGetMessageInScope).toHaveBeenCalledWith(expect.anything(), "m_anchor", { channelId: "c1" })
    })

    it("returns 404 when the anchor is not visible in this channel", async () => {
      mockGetMessageInScope.mockResolvedValue(null)
      const req = new NextRequest("http://localhost/api/community/channels/c1/messages?anchor=m_missing", {
        method: "GET",
        headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) },
      })
      const res = await GET(req, ctx)
      expect(res.status).toBe(404)
      expect(mockListMessagesAround).not.toHaveBeenCalled()
    })

    it("applies tag to the same channel-scoped anchor window", async () => {
      mockGetMessageInScope.mockResolvedValue({ id: "m_anchor", createdAt: "2026-06-30T00:00:03.000Z" })
      mockListMessagesAround.mockResolvedValue({ older: [], newer: [], hasMoreOlder: false, hasMoreNewer: false })
      const req = new NextRequest("http://localhost/api/community/channels/c1/messages?anchor=m_anchor&tag=%20Bug%20", { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } })
      const res = await GET(req, ctx)
      expect(res.status).toBe(200)
      expect(mockListMessagesAround).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        channelId: "c1",
        anchor: { createdAt: "2026-06-30T00:00:03.000Z", id: "m_anchor" },
        tag: "bug",
      }))
    })
  })

  describe("?since mode", () => {
    it("returns rows strictly newer than the cursor with hasMoreNewer + newerCursor + latestSeq", async () => {
      mockListMessagesSince.mockResolvedValue([
        { id: "m_1", seq: 1, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "1", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: null, createdAt: "2026-06-30T00:00:01.000Z" },
        { id: "m_2", seq: 2, authorId: "u1", authorName: "A", authorEmail: "a@t.com", authorImage: null, authorAvatarVersion: 0, content: "2", type: "default", mentionType: null, replyToId: null, channelId: "c1", embeds: null, createdAt: "2026-06-30T00:00:02.000Z" },
      ])
      mockGetLatestMessageSeq.mockResolvedValue(2)

      const req = new NextRequest(
        "http://localhost/api/community/channels/c1/messages?since=2026-06-30T00:00:00.000Z%7Cm_0",
        { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } },
      )
      const res = await GET(req, ctx)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        messages: Array<{ id: string }>
        page: {
          hasMoreNewer: boolean
          newerCursor: string | null
          hasMoreOlder: boolean
          olderCursor: string | null
          latestSeq: number
        }
      }
      expect(body.messages.map((m) => m.id)).toEqual(["m_1", "m_2"])
      expect(body.page.hasMoreNewer).toBe(false)
      expect(body.page.latestSeq).toBe(2)
      // A since delta must carry an older-side signal so it can be paged back
      // through if it lands as the sole/oldest cache page (the DM-history bug).
      expect(body.page.hasMoreOlder).toBe(true)
      expect(body.page.olderCursor).toBe("2026-06-30T00:00:01.000Z|m_1")
      // Anchor-mode paths must not fire.
      expect(mockGetMessageInScope).not.toHaveBeenCalled()
      expect(mockListMessagesAround).not.toHaveBeenCalled()
    })

    it("applies tag to the same channel-scoped since delta", async () => {
      mockListMessagesSince.mockResolvedValue([])
      const req = new NextRequest(
        "http://localhost/api/community/channels/c1/messages?since=2026-06-30T00:00:00.000Z%7Cm_0&tag=%20Bug%20",
        { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } },
      )
      const res = await GET(req, ctx)
      expect(res.status).toBe(200)
      expect(mockListMessagesSince).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        channelId: "c1",
        since: { createdAt: "2026-06-30T00:00:00.000Z", id: "m_0" },
        tag: "bug",
      }))
    })
  })

  describe("bot arm (GET/read convergence — seq window + {items}, ref-via-query, no create)", () => {
    function botGetReq(query = "") {
      return new NextRequest(`http://localhost/api/community/channels/resolve/messages${query}`, {
        method: "GET",
        headers: { Authorization: "Bearer crk_abc" },
      })
    }
    const botCtx = { params: { id: "resolve" } } as any

    it("bot reads via ?ref= → seq window → {items} (agent-message projection), NOT {messages}", async () => {
      // ref resolves to a channel; the door's single mask passes it (bot scope),
      // then the bot arm pages by seq and projects to agent-message {items}.
      // ref /studio#0042/general resolves server→channel (both member-scoped), then
      // the door's mask probes getChannel.
      mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
      mockResolveChannelByNameForMember.mockResolvedValue([{ id: "c1" }])
      mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
      mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
      mockListMessagesBySeq.mockResolvedValue({ items: [{ id: "m1", seq: 1 }], hasMore: false, latestSeq: 1 })
      mockToAgentMessages.mockResolvedValue([{ seq: 1, text: "hi" }])

      const res = await GET(botGetReq("?ref=%2Fstudio%230042%2Fgeneral&after=0"), botCtx)
      expect(res.status).toBe(200)
      const body = await res.json() as { items?: unknown[]; messages?: unknown[] }
      expect(body.items).toEqual([{ seq: 1, text: "hi" }])
      expect(body.messages).toBeUndefined() // bot arm = {items}, never {messages}
      // Read went through the shared seq query, scoped to the resolved channel.
      expect(mockListMessagesBySeq).toHaveBeenCalledWith({}, { channelId: "c1" }, expect.objectContaining({ after: 0 }))
    })

    it("decodes an encoded ref carrying / and # (DM handle round-trip: %2F.dm%2Fgusye%231231 → /.dm/gusye#1231)", async () => {
      // Gener #263 / Melly #264: a DM ref has `/` AND `#` (fragment char) — the
      // CLI encodeURIComponent's it into the query; NextRequest.searchParams.get
      // auto-decodes, so resolveTargetForMember sees the real ref. This asserts
      // the door gets the DECODED ref (not truncated at #, not left percent-escaped).
      const peer = { id: "peer_1", discriminator: "1231" }
      mockGetUserByNameAndDiscriminator.mockResolvedValue(peer)
      mockGetDMBetween.mockResolvedValue({ id: "dm1" })
      mockGetChannel.mockResolvedValue({ id: "dm1", serverId: null, type: "dm", parentChannelId: null })
      mockGetDM.mockResolvedValue({ id: "dm1", lastMessageAt: null, createdAt: "t" })
      mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_1" })
      mockIsBlocked.mockResolvedValue(false)
      mockListMessagesBySeq.mockResolvedValue({ items: [{ id: "m1", seq: 1 }], hasMore: false, latestSeq: 1 })
      mockToAgentMessages.mockResolvedValue([{ seq: 1, text: "dm hi" }])

      const encoded = encodeURIComponent("/.dm/gusye#1231")
      const res = await GET(botGetReq(`?ref=${encoded}`), botCtx)
      expect(res.status).toBe(200)
      // The DM handle's #1231 was NOT lost as a URL fragment — the peer lookup
      // received the decoded name#disc, proving the round-trip.
      expect(mockGetUserByNameAndDiscriminator).toHaveBeenCalledWith({}, "gusye", "1231")
      const body = await res.json() as { items?: unknown[] }
      expect(body.items).toEqual([{ seq: 1, text: "dm hi" }])
    })

    it("loudly rejects read hydration for an orphan DM without leaking raw ids", async () => {
      mockGetUserByNameAndDiscriminator.mockResolvedValue({ id: "peer_internal", discriminator: "1231" })
      mockGetDMBetween.mockResolvedValue({ id: "dm_internal" })
      mockGetChannel.mockResolvedValue({ id: "dm_internal", serverId: null, type: "dm", parentChannelId: null })
      mockGetDM.mockResolvedValue({ id: "dm_internal", lastMessageAt: null, createdAt: "t" })
      mockGetDMPeer.mockResolvedValue({ otherUserId: "peer_internal" })
      mockIsBlocked.mockResolvedValue(false)
      mockListMessagesBySeq.mockResolvedValue({ items: [{ id: "message_internal", seq: 1 }], hasMore: false, latestSeq: 1 })
      mockToAgentMessages.mockRejectedValue(new Error("DM peer identity unavailable"))

      const read = GET(botGetReq(`?ref=${encodeURIComponent("/.dm/gusye#1231")}`), botCtx)
      await expect(read).rejects.toThrow("DM peer identity unavailable")
      await expect(read).rejects.not.toThrow(/peer_internal|dm_internal|message_internal/)
    })

    it("bot read of a ref to a nonexistent target → 404, NO create (read-create=false ⑤)", async () => {
      // resolveTargetForMember (real, through the mocked queries) returns
      // not-found for an unknown ref; the door surfaces 404 and never creates.
      mockResolveServerByNameForMember.mockResolvedValue([]) // server not found → resolve 404
      const res = await GET(botGetReq("?ref=%2Fnope%230042%2Fmissing"), botCtx)
      expect(res.status).toBe(404)
      // No create query fired — read is pure addressing (structurally the GET
      // descriptor carries no create-if-missing).
      expect(mockCreateMessage).not.toHaveBeenCalled()
    })

    it.each([
      ["after=NaN", "invalid after parameter"],
      ["after=", "invalid after parameter"],
      ["after=-1", "invalid after parameter"],
      ["after=1.5", "invalid after parameter"],
      ["after=Infinity", "invalid after parameter"],
      ["after=999999999999999999999", "invalid after parameter"],
      ["after=0x10", "invalid after parameter"],
      ["before=NaN", "invalid before parameter"],
      ["before=-5", "invalid before parameter"],
      ["around=abc", "invalid around parameter"],
      ["around=2.5", "invalid around parameter"],
      ["limit=0", "invalid limit parameter"],
      ["limit=-1", "invalid limit parameter"],
      ["limit=NaN", "invalid limit parameter"],
      ["limit=1.5", "invalid limit parameter"],
      ["limit=", "invalid limit parameter"],
    ])("rejects invalid bot seq/limit query param (%s) with 400 before querying D1", async (param, error) => {
      mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
      mockResolveChannelByNameForMember.mockResolvedValue([{ id: "c1" }])
      mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
      mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })

      const res = await GET(botGetReq(`?ref=%2Fstudio%230042%2Fgeneral&${param}`), botCtx)

      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error })
      expect(mockListMessagesBySeq).not.toHaveBeenCalled()
    })

    it("passes valid finite bot seq anchors and limit to listMessagesBySeq", async () => {
      mockResolveServerByNameForMember.mockResolvedValue([{ id: "s1" }])
      mockResolveChannelByNameForMember.mockResolvedValue([{ id: "c1" }])
      mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
      mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text", parentChannelId: null })
      mockListMessagesBySeq.mockResolvedValue({ items: [], hasMore: false, latestSeq: undefined })
      mockToAgentMessages.mockResolvedValue([])

      const res = await GET(botGetReq("?ref=%2Fstudio%230042%2Fgeneral&before=10&limit=25"), botCtx)

      expect(res.status).toBe(200)
      expect(mockListMessagesBySeq).toHaveBeenCalledWith({}, { channelId: "c1" }, {
        before: 10,
        after: undefined,
        around: undefined,
        limit: 25,
      })
    })
  })
})

describe("GET explicit conversation entry", () => {
  const channel = {
    id: "c1", type: "text", serverId: "s1", categoryId: null, name: "General", topic: "", position: 0,
    parentChannelId: null, parentMessageId: null, creatorId: "u1", messageCount: 0, archived: 0,
    createdAt: "2026-10-15T00:00:00.000Z", lastMessageAt: null,
  }
  const message = {
    id: "read", channelId: "c1", seq: 5, authorId: "u1", authorName: "Alice", authorImage: null, authorAvatarVersion: 0,
    content: "anchor", type: "default", mentionType: null, replyToId: null, clientNonce: null, embeds: [],
    createdAt: "2026-10-15T00:00:05.000Z",
  }
  const pointer = { lastReadMessageId: "read", lastReadAt: message.createdAt, lastReadSeq: 5 }
  const request = (search = "entry=1", contract = String(BUSINESS_SCHEMA_VERSION), bot = false) => new NextRequest(`http://localhost/api/community/channels/c1/messages?${search}`, {
    headers: { "x-alook-community-contract": contract, ...(bot ? { Authorization: "Bearer crk_entry_fixture" } : {}) },
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetChannel.mockResolvedValue(channel)
    mockGetChannelForMember.mockResolvedValue(channel)
    mockGetChannelReadStateSnapshot.mockResolvedValue({ revision: 0, readState: null })
    mockListMessages.mockResolvedValue([])
    mockListMessagesAround.mockResolvedValue({ older: [message], newer: [], hasMoreOlder: false, hasMoreNewer: false })
    mockListMessagesSince.mockResolvedValue([])
    mockGetMessageInScope.mockResolvedValue(message)
    mockListChildChannels.mockResolvedValue([])
    mockListByMessageIds.mockResolvedValue([])
    mockListReactionsByMessageIds.mockResolvedValue([])
    mockGetLatestMessageSeq.mockResolvedValue(0)
    mockGetDM.mockResolvedValue(null)
    mockGetDMPeer.mockResolvedValue(null)
    mockGetUserPublic.mockResolvedValue({ id: "peer", name: "Peer", discriminator: "0042", image: null, avatarVersion: 5, email: "private@example.test" })
    mockIsBlocked.mockResolvedValue(false)
    mockAreFriends.mockResolvedValue(false)
    mockListForumThreads.mockResolvedValue([])
    mockForumFirstMessages.mockResolvedValue([])
    mockForumTags.mockResolvedValue([])
    mockForumParticipants.mockResolvedValue([])
    mockGetMessagesByIdsInScope.mockResolvedValue([])
  })

  it("reads the actual forum first page and pointer without also loading the root message window", async () => {
    const forum = { ...channel, type: "forum" }
    mockGetChannel.mockResolvedValue(forum)
    mockGetChannelForMember.mockResolvedValue(forum)
    mockGetChannelReadStateSnapshot.mockResolvedValue({ revision: 5, readState: pointer })
    const child = { ...channel, id: "post", type: "thread", parentChannelId: "c1", parentMessageId: "read" }
    mockListForumThreads.mockResolvedValue([child])
    mockGetMessagesByIdsInScope.mockResolvedValue([message])
    const response = await GET(request(), ctx)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ channel: { type: "forum" }, readStateRevision: 5, readState: pointer, messages: [], selection: { reason: "tail" },
      forumFeed: { channelId: "c1", threads: [{ id: "post" }], included: { messages: [{ id: "read", channelId: "c1", content: "anchor" }] }, page: { hasMore: false } } })
    expect(mockListForumThreads).toHaveBeenCalledWith(expect.anything(), { parentChannelId: "c1", limit: 51 })
    expect(mockListMessages).not.toHaveBeenCalled()
    expect(mockListMessagesAround).not.toHaveBeenCalled()
    expect(mockGetChannelReadStateSnapshot).toHaveBeenCalledOnce()
  })

  it("includes the authorized parent identity and scoped opener with its actual sequence", async () => {
    const child = { ...channel, type: "thread", parentChannelId: "parent", parentMessageId: "opener" }
    const parent = { ...channel, id: "parent", name: "Parent" }
    mockGetChannel.mockResolvedValue(child)
    mockGetChannelForMember.mockImplementation((_db, id) => Promise.resolve(id === "parent" ? parent : child))
    mockGetMessagesByIdsInScope.mockResolvedValue([{ ...message, id: "opener", channelId: "parent" }])
    const response = await GET(request(), ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ channel: { id: "c1", type: "thread" }, parent: { id: "parent", serverId: "s1", name: "Parent" }, opener: { id: "opener", channelId: "parent", seq: 5, content: "anchor" } })
    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledWith(expect.anything(), ["opener"], { channelId: "parent" })
    expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "parent", "u1")
  })

  it("returns qualified identity, pointer and confirmed empty first window through the existing door", async () => {
    const response = await GET(request(), ctx)
    expect(response.status).toBe(200)
    expect(response.headers.get("x-alook-community-contract")).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(await response.json()).toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION, readStateRevision: 0, viewerId: "u1", channelId: "c1", channel: { id: "c1", type: "text", archived: false },
      access: { channelId: "c1", canRead: true, canSend: true, canCreateDiscussion: true },
      readState: { channelId: "c1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 },
      newBoundary: { afterSeq: 0, target: null },
      selection: { reason: "tail", anchorMessageId: null }, messages: [],
      page: { hasMoreOlder: false, hasMoreNewer: false, latestSeq: 0 },
    })
    expect(mockGetChannelReadStateSnapshot).toHaveBeenCalledWith(expect.anything(), { userId: "u1", channelId: "c1" })
    expect(mockGetChannelForMember).toHaveBeenCalledTimes(1)
    expect(mockCreateOrGetDM).not.toHaveBeenCalled()
    expect(mockCreateChannel).not.toHaveBeenCalled()
  })

  it("chooses the current read window after the server pointer settles, in this single GET", async () => {
    let release!: (value: { revision: number; readState: typeof pointer }) => void
    mockGetChannelReadStateSnapshot.mockReturnValue(new Promise(resolve => { release = resolve }))
    mockGetLatestMessageSeq.mockResolvedValue(5)
    const reading = GET(request(), ctx)
    await vi.waitFor(() => expect(mockGetChannelReadStateSnapshot).toHaveBeenCalledOnce())
    expect(mockListMessages).not.toHaveBeenCalled()
    expect(mockListMessagesAround).not.toHaveBeenCalled()
    release({ revision: 5, readState: pointer })
    const response = await reading
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ readState: pointer,
      selection: { reason: "read_pointer", anchorMessageId: "read" }, messages: [{ id: "read", seq: 5, channelId: "c1" }] })
    expect(mockListMessagesAround).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ channelId: "c1", anchor: { id: "read", createdAt: message.createdAt } }))
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  it("uses an explicit deep link instead of the entry read pointer", async () => {
    mockGetChannelReadStateSnapshot.mockResolvedValue({ revision: 5, readState: { ...pointer, lastReadMessageId: "older" } })
    mockGetLatestMessageSeq.mockResolvedValue(5)
    const response = await GET(request("entry=1&window=around&anchorMessageId=read"), ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ selection: { reason: "explicit_anchor", anchorMessageId: "read" }, messages: [{ id: "read" }] })
    expect(mockGetMessageInScope).toHaveBeenCalledExactlyOnceWith(expect.anything(), "read", { channelId: "c1" })
  })

  it("falls back to a tail only for a missing read pointer and keeps that pointer unchanged", async () => {
    mockGetChannelReadStateSnapshot.mockResolvedValue({ revision: 5, readState: pointer })
    mockGetMessageInScope.mockResolvedValue(null)
    const response = await GET(request(), ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ readState: pointer, selection: { reason: "read_pointer_missing", anchorMessageId: null }, messages: [] })
    expect(mockListMessages).toHaveBeenCalledOnce()
    expect(mockListMessagesAround).not.toHaveBeenCalled()
  })

  it("returns a missing explicit anchor without silently showing a tail", async () => {
    mockGetMessageInScope.mockResolvedValue(null)
    const response = await GET(request("entry=1&window=around&anchorMessageId=gone"), ctx)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "anchor not found", details: ["conversation_anchor_missing"] })
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  it("marks a missing ordinary window anchor separately from target access denial", async () => {
    mockGetMessageInScope.mockResolvedValue(null)
    const response = await GET(request("window=around&anchorMessageId=gone"), ctx)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "anchor not found", details: ["conversation_anchor_missing"] })
    expect(mockListMessages).not.toHaveBeenCalled()
    expect(mockListMessagesAround).not.toHaveBeenCalled()
  })

  it("honors an explicit newest window without discarding the entry pointer", async () => {
    mockGetChannelReadStateSnapshot.mockResolvedValue({ revision: 5, readState: pointer })
    const response = await GET(request("entry=1&window=tail"), ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ readState: pointer, selection: { reason: "tail", anchorMessageId: null } })
    expect(mockGetMessageInScope).not.toHaveBeenCalled()
    expect(mockListMessages).toHaveBeenCalledOnce()
  })

  it.each([
    ["entry=0", String(BUSINESS_SCHEMA_VERSION), false], ["entry=1", "2", false], ["entry=1", String(BUSINESS_SCHEMA_VERSION), true],
    ["entry=1&window=before&cursor=2026-10-15T00%3A00%3A00.000Z%7Cm1", String(BUSINESS_SCHEMA_VERSION), false],
  ])("rejects an unsupported entry before reading a pointer or messages: %s/%s/%s", async (search, contract, bot) => {
    const response = await GET(request(String(search), String(contract), Boolean(bot)), ctx)
    expect(response.status).toBe(400)
    expect(mockGetChannelReadStateSnapshot).not.toHaveBeenCalled()
    expect(mockListMessages).not.toHaveBeenCalled()
    expect(mockListMessagesAround).not.toHaveBeenCalled()
  })

  it("preserves DM history after unfriend while withholding send permission", async () => {
    mockGetChannel.mockResolvedValue({ ...channel, type: "dm", serverId: null, name: null })
    mockGetDM.mockResolvedValue({ id: "c1", lastMessageAt: null, createdAt: channel.createdAt })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer" })
    const response = await GET(request(), ctx)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ channel: { type: "dm", serverId: null }, access: { canRead: true, canSend: false, canCreateDiscussion: false }, peer: { id: "peer", name: "Peer", avatarVersion: 5 } })
    expect(body.peer).not.toHaveProperty("email")
    expect(queries.communityUserProfile.getResourceProfiles).toHaveBeenCalledWith(expect.anything(), ["peer"])
    expect(mockAreFriends).toHaveBeenCalledWith(expect.anything(), "u1", "peer")
    expect(mockGetChannelForMember).not.toHaveBeenCalled()
    expect(mockCreateOrGetDM).not.toHaveBeenCalled()
  })

  it("enriches DM entry peer with bot ownership only when owned by the viewer", async () => {
    mockGetChannel.mockResolvedValue({ ...channel, type: "dm", serverId: null, name: null })
    mockGetDM.mockResolvedValue({ id: "c1", lastMessageAt: null, createdAt: channel.createdAt })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer" })
    mockGetUserInternal.mockResolvedValueOnce({ id: "peer", isBot: true, ownerUserId: "u1" })
    const ownedRes = await GET(request(), ctx)
    expect(ownedRes.status).toBe(200)
    expect((await ownedRes.json()).peer).toMatchObject({
      id: "peer",
      kind: "bot",
      ownerUserId: "u1",
      ownedByViewer: true,
    })

    mockGetUserInternal.mockResolvedValueOnce({ id: "peer", isBot: true, ownerUserId: "u_other" })
    const foreignRes = await GET(request(), ctx)
    expect(foreignRes.status).toBe(200)
    const foreignPeer = (await foreignRes.json()).peer
    expect(foreignPeer).toMatchObject({ id: "peer", kind: "bot" })
    expect(foreignPeer).not.toHaveProperty("ownerUserId")
    expect(foreignPeer).not.toHaveProperty("ownedByViewer")
  })

  it("reuses each full profile across the DM peer and first page", async () => {
    mockGetChannel.mockResolvedValue({ ...channel, type: "dm", serverId: null, name: null })
    mockGetDM.mockResolvedValue({ id: "c1", lastMessageAt: null, createdAt: channel.createdAt })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "peer" })
    mockListMessages.mockResolvedValue([{ ...message, authorId: "peer", authorName: "Peer", authorAvatarVersion: 5 }])
    mockGetLatestMessageSeq.mockResolvedValue(5)
    const response = await GET(request(), ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ peer: { id: "peer" }, messages: [{ authorId: "peer" }], profiles: [{ id: "peer" }] })
    const requested = vi.mocked(queries.communityUserProfile.getResourceProfiles).mock.calls.flatMap(([, ids]) => ids)
    expect(requested.filter(id => id === "peer")).toHaveLength(1)
  })

  it("reuses each full profile across the thread page and authorized opener", async () => {
    const child = { ...channel, type: "thread", parentChannelId: "parent", parentMessageId: "opener" }
    mockGetChannel.mockResolvedValue(child)
    mockGetChannelForMember.mockImplementation((_db, id) => Promise.resolve(id === "parent" ? { ...channel, id: "parent" } : child))
    mockGetMessagesByIdsInScope.mockResolvedValue([{ ...message, id: "opener", channelId: "parent" }])
    mockListMessages.mockResolvedValue([message])
    mockGetLatestMessageSeq.mockResolvedValue(5)
    const response = await GET(request(), ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ opener: { id: "opener", authorId: "u1" }, messages: [{ authorId: "u1" }], profiles: [{ id: "u1" }] })
    const requested = vi.mocked(queries.communityUserProfile.getResourceProfiles).mock.calls.flatMap(([, ids]) => ids)
    expect(requested.filter(id => id === "u1")).toHaveLength(1)
  })

  it("does not read a pointer or history after the common gate denies access", async () => {
    mockGetChannelForMember.mockResolvedValue(null)
    const response = await GET(request(), ctx)
    expect(response.status).toBe(403)
    expect(mockGetChannelReadStateSnapshot).not.toHaveBeenCalled()
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  it("rejects an archived entry before reading its private payload", async () => {
    mockGetChannelForMember.mockResolvedValue({ ...channel, archived: 1 })
    const response = await GET(request(), ctx)
    expect(response.status).toBe(403)
    expect(mockGetChannelReadStateSnapshot).not.toHaveBeenCalled()
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  it("resolves anchorSeq in a single server-side lookup for conversation entry and human message windows", async () => {
    const anchored = { ...message, id: "m_seq_42", seq: 42 }
    mockGetMessageByChannelAndSeq.mockResolvedValueOnce(anchored)
    mockListMessagesAround.mockResolvedValueOnce({
      older: [],
      newer: [anchored],
      hasMoreOlder: false,
      hasMoreNewer: false,
    })
    mockGetLatestMessageSeq.mockResolvedValue(42)

    const entryRes = await GET(request("entry=1&anchorSeq=42"), ctx)
    expect(entryRes.status).toBe(200)
    const entryBody = await entryRes.json()
    expect(entryBody.selection).toEqual({ reason: "explicit_anchor", anchorMessageId: "m_seq_42" })
    expect(entryBody.messages.map((m: { id: string }) => m.id)).toEqual(["m_seq_42"])
    expect(mockGetMessageByChannelAndSeq).toHaveBeenCalledWith(expect.anything(), { channelId: "c1" }, 42)
    expect(mockGetMessageInScope).not.toHaveBeenCalled()

    // Nonexistent anchorSeq returns 404 anchor-missing without falling back to tail
    mockGetMessageByChannelAndSeq.mockResolvedValueOnce(null)
    const missingEntryRes = await GET(request("entry=1&anchorSeq=999"), ctx)
    expect(missingEntryRes.status).toBe(404)
    expect(await missingEntryRes.json()).toMatchObject({
      error: "anchor not found",
      details: ["conversation_anchor_missing"],
    })
    expect(mockListMessages).not.toHaveBeenCalled()

    // Direct non-entry human message window with anchorSeq
    mockGetMessageByChannelAndSeq.mockResolvedValueOnce(anchored)
    mockListMessagesAround.mockResolvedValueOnce({
      older: [],
      newer: [anchored],
      hasMoreOlder: false,
      hasMoreNewer: false,
    })
    const windowRes = await GET(request("anchorSeq=42&limit=11"), ctx)
    expect(windowRes.status).toBe(200)
    expect((await windowRes.json()).messages.map((m: { id: string }) => m.id)).toEqual(["m_seq_42"])
  })
})
