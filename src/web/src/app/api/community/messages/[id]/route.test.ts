import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, CommunityMessageReadSchema } from "@alook/shared"

const cloudflareMocks = vi.hoisted(() => ({
  mediaDelete: vi.fn(),
  waitUntil: vi.fn<(promise: Promise<unknown>) => void>(),
}))
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({
    env: {
      DB: {},
      COMMUNITY_MEDIA: { delete: (...args: unknown[]) => cloudflareMocks.mediaDelete(...args) },
    },
    ctx: { waitUntil: (promise: Promise<unknown>) => cloudflareMocks.waitUntil(promise) },
  })),
}))

const mockGetMessage = vi.fn()
const mockGetMessagesByIdsInScope = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockGetChannelType = vi.fn()
const mockGetChannel = vi.fn()
const mockGetThreadChannelByParentMessage = vi.fn()
const mockDeleteForumPost = vi.fn()
const mockSoftDeleteMessage = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetMember = vi.fn()
const mockIsChannelPrivate = vi.fn()
const mockGetPrivateChannelAudienceUserIds = vi.fn()
const mockIsChannelMember = vi.fn()
const mockEnqueuePendingMediaCleanupKeys = vi.fn()
const mockGetDM = vi.fn()
const mockGetDMPeer = vi.fn()
const mockIsBlocked = vi.fn()
const mockListByMessageIds = vi.fn()
const mockListReactionsByMessageIds = vi.fn()
const mockGetMessageByChannelAndSeq = vi.fn()
const mockToAgentMessage = vi.fn()
const mockResolveTargetForMember = vi.fn()
const mockFanOutToServerMembers = vi.fn()
const mockFanOutToChannel = vi.fn()
const mockFanOutToUsers = vi.fn()
const mockBroadcastToUserSafe = vi.fn()
const mockBroadcastDeliveriesSafe = vi.fn()

const replicaDb = { __db: "replica" }
const primaryDb = { __db: "primary" }
const mockGetDb = vi.fn(() => replicaDb)
const mockGetPrimaryDb = vi.fn(() => primaryDb)
vi.mock("@/lib/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))

vi.mock("@/lib/community/server/resolve-ref.server", () => ({
  resolveTargetForMember: (...a: unknown[]) => mockResolveTargetForMember(...a),
}))
vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToServerMembers: (...a: unknown[]) => mockFanOutToServerMembers(...a),
  fanOutToChannel: (...a: unknown[]) => mockFanOutToChannel(...a),
  fanOutToUsers: (...a: unknown[]) => mockFanOutToUsers(...a),
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
  broadcastDeliveriesSafe: (...a: unknown[]) => mockBroadcastDeliveriesSafe(...a),
}))

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  user: { getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a) },
  communityUserProfile: { getResourceProfiles: async (_db: unknown, ids: string[]) => ids.map(id => ({ id, name: "Alice", discriminator: "0042", avatar: null, avatarVersion: 0 })) },
  communityChannel: { getChannelForMember: (...a: unknown[]) => mockGetChannelForMember(...a), getChannelType: (...a: unknown[]) => mockGetChannelType(...a), getChannel: (...a: unknown[]) => mockGetChannel(...a), getThreadChannelByParentMessage: (...a: unknown[]) => mockGetThreadChannelByParentMessage(...a), isChannelPrivate: (...a: unknown[]) => mockIsChannelPrivate(...a), isChannelMember: (...a: unknown[]) => mockIsChannelMember(...a), getPrivateChannelAudienceUserIds: (...a: unknown[]) => mockGetPrivateChannelAudienceUserIds(...a) },
  communityMessage: { getMessage: (...a: unknown[]) => mockGetMessage(...a), getMessagesByIdsInScope: (...a: unknown[]) => mockGetMessagesByIdsInScope(...a), getMessageByChannelAndSeq: (...a: unknown[]) => mockGetMessageByChannelAndSeq(...a) },
  communityAgentInbox: { toAgentMessage: (...a: unknown[]) => mockToAgentMessage(...a) },
  communityAttachment: { listByMessageIds: (...a: unknown[]) => mockListByMessageIds(...a) },
  communityReaction: { listReactionsByMessageIds: (...a: unknown[]) => mockListReactionsByMessageIds(...a) },
  communityMember: { getMember: (...a: unknown[]) => mockGetMember(...a) },
  communityForumPostDelete: { deleteForumPost: (...a: unknown[]) => mockDeleteForumPost(...a) },
  communityMessageDelete: { softDeleteMessage: (...a: unknown[]) => mockSoftDeleteMessage(...a) },
  communityDm: { getDM: (...a: unknown[]) => mockGetDM(...a), getDMPeer: (...a: unknown[]) => mockGetDMPeer(...a) },
  communityFriendship: { isBlocked: (...a: unknown[]) => mockIsBlocked(...a) },
  reliability: { enqueuePendingMediaCleanupKeys: (...a: unknown[]) => mockEnqueuePendingMediaCleanupKeys(...a) },
}, { replace: true }))

// Dual-actor: crk_ bearer → bot (folded resolve), else human. Human arm carries
// messageId in the path; bot arm carries ref+seq on the query.
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({ resolve: async (req: any) => {

    const authz = req?.headers?.get?.("Authorization") ?? ""
    const actor = authz.startsWith("Bearer crk_")
      ? { kind: "bot", userId: "bot_1", ownerUserId: "o_1", machineId: "m_1" }
      : { kind: "human", userId: "u1", email: "u@t.com" }
    return ({ context: {
      env: {
        DB: {},
        COMMUNITY_MEDIA: { delete: (...a: unknown[]) => cloudflareMocks.mediaDelete(...a) },
      },
      actor,

    } })
  } }),
}))

import { DELETE, GET } from "./route"

function req() {
  return new NextRequest("http://localhost/api/community/messages/m1", { method: "GET" })
}

describe("GET /api/community/messages/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListByMessageIds.mockResolvedValue([])
    mockListReactionsByMessageIds.mockResolvedValue([])
    mockGetMessagesByIdsInScope.mockResolvedValue([])
    // Default: a normal (non-DM) channel → server-scoped member gate.
    mockGetChannelType.mockResolvedValue("text")
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "text" })
  })

  it("returns the hydrated payload for a channel message when caller is a server member", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 7,
      clientNonce: null,
      authorAvatarVersion: 0,
      authorId: "u-author",
      authorName: "Alice",
      authorImage: null,
      content: "hello",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-07-03T00:00:00.000Z",
      channelId: "c1",
      dmConversationId: null,
    })
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1" })
    mockGetThreadChannelByParentMessage.mockResolvedValue(null)
    mockListByMessageIds.mockResolvedValue([
      { id: "att_1", messageId: "m1", targetId: "c1", filename: "photo.png", r2Key: "channel/c1/uuid/photo.png", contentType: "image/png", size: 12345 },
    ])
    mockListReactionsByMessageIds.mockResolvedValue([
      { messageId: "m1", emoji: "👍", userId: "u1" },
    ])

    const res = await GET(req(), { params: { id: "m1" } } as any)
    expect(res.status).toBe(200)
    expect(res.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    const envelope = CommunityMessageReadSchema.parse(await res.json())
    const body = envelope.message
    expect(body.id).toBe("m1")
    expect(body.channelId).toBe("c1")
    expect(body.content).toBe("hello")
    expect(body.authorName).toBe("Alice")
    // Attachments came through the mapper (grouped shape) — url is now the
    // id-addressed render URL (attachments fold), served by the canonical
    // channels/{targetId}/attachments/{attachmentId} door.
    expect(body.attachments).toEqual([
      { id: "att_1", name: "photo.png", url: "/api/community/channels/c1/attachments/att_1", thumbnailUrl: null, contentType: "image/png", sizeBytes: 12345, width: null, height: null },
    ])
    // Reactions came through with `me: true` since userId matches.
    expect(body.reactions).toEqual([
      { emoji: "👍", count: 1, me: true, userIds: ["u1"] },
    ])
    // GET convention: ordinary messages map to type: "chat" now (#12's
    // exhaustive discriminator) — was `undefined` before.
    expect(body.type).toBe("chat")
  })

  it("hydrates reply preview when replyToId is set + target is in the same channel", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 7,
      clientNonce: null,
      authorAvatarVersion: 0,
      authorId: "u-author",
      authorName: "Alice",
      authorImage: null,
      content: "yes",
      type: "default",
      mentionType: null,
      replyToId: "m0",
      embeds: null,
      createdAt: "2026-07-03T00:00:00.000Z",
      channelId: "c1",
      dmConversationId: null,
    })
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1" })
    mockGetMessagesByIdsInScope.mockResolvedValue([
      { seq: 1, createdAt: "2026-06-29T00:00:00.000Z", replyToId: null, clientNonce: null, type: "default", embeds: null, mentionType: null, authorImage: null, authorAvatarVersion: 0, id: "m0", authorId: "bob", authorName: "Bob", content: "question?", channelId: "c1" },
    ])

    const res = await GET(req(), { params: { id: "m1" } } as any)
    expect(res.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    const envelope = CommunityMessageReadSchema.parse(await res.json())
    const body = envelope.message
    expect(body.replyTo).toEqual({ id: "m0", authorId: "bob", authorName: "Bob" })
    const [, , scope] = mockGetMessagesByIdsInScope.mock.calls[0]
    expect(scope).toEqual({ channelId: "c1" })
  })

  it("omits reply preview when target is in a different channel (scope guard)", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 7,
      clientNonce: null,
      authorAvatarVersion: 0,
      authorId: "u-author",
      authorName: "Alice",
      authorImage: null,
      content: "yes",
      type: "default",
      mentionType: null,
      replyToId: "m0",
      embeds: null,
      createdAt: "2026-07-03T00:00:00.000Z",
      channelId: "c1",
      dmConversationId: null,
    })
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1" })
    // The scoped query never returns a message from a different channel — no
    // application-level `.filter()` involved anymore.
    mockGetMessagesByIdsInScope.mockResolvedValue([])

    const res = await GET(req(), { params: { id: "m1" } } as any)
    expect(res.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    const envelope = CommunityMessageReadSchema.parse(await res.json())
    const body = envelope.message
    // Target not found in scope — mapper returns the `deleted` sentinel.
    expect(body.replyTo).toEqual({ id: "m0", authorName: "Deleted user", deleted: true })
  })

  it("returns 404 when the message doesn't exist", async () => {
    mockGetMessage.mockResolvedValue(null)
    const res = await GET(req(), { params: { id: "m1" } } as any)
    expect(res.status).toBe(404)
    expect(mockGetChannelForMember).not.toHaveBeenCalled()
  })

  it("returns 403 when the caller isn't a member of the channel's server", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 7,
      clientNonce: null,
      authorAvatarVersion: 0,
      authorId: "u-author",
      authorName: "Alice",
      authorImage: null,
      content: "hello",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-07-03T00:00:00.000Z",
      channelId: "c1",
      dmConversationId: null,
    })
    mockGetChannelForMember.mockResolvedValue(null)
    const res = await GET(req(), { params: { id: "m1" } } as any)
    expect(res.status).toBe(403)
  })

  it("returns the payload for a DM message when caller participates", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 7,
      clientNonce: null,
      authorAvatarVersion: 0,
      authorId: "u1",
      authorName: "Alice",
      authorImage: null,
      content: "hi dm",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-07-03T00:00:00.000Z",
      channelId: "dm-1",
    })
    mockGetChannelType.mockResolvedValue("dm")
    mockGetDM.mockResolvedValue({
      id: "dm-1",
      lastMessageAt: null,
      createdAt: "2026-07-01T00:00:00.000Z",
    })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "u2" })
    mockIsBlocked.mockResolvedValue(false)

    const res = await GET(req(), { params: { id: "m1" } } as any)
    expect(res.status).toBe(200)
    expect(res.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    const envelope = CommunityMessageReadSchema.parse(await res.json())
    const body = envelope.message
    expect(body.content).toBe("hi dm")
    // Never touched the channel-permission path.
    expect(mockGetChannelForMember).not.toHaveBeenCalled()
  })

  it("returns 404 when the caller doesn't participate in the DM (no access-member row)", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      seq: 7,
      clientNonce: null,
      authorAvatarVersion: 0,
      authorId: "u-other",
      authorName: "Someone",
      authorImage: null,
      content: "secret",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-07-03T00:00:00.000Z",
      channelId: "dm-1",
    })
    mockGetChannelType.mockResolvedValue("dm")
    mockGetDM.mockResolvedValue({
      id: "dm-1",
      lastMessageAt: null,
      createdAt: "2026-07-01T00:00:00.000Z",
    })
    // Caller is not a participant → no access-member row → 404 from requireDMAccess.
    mockGetDMPeer.mockResolvedValue(null)

    const res = await GET(req(), { params: { id: "m1" } } as any)
    expect(res.status).toBe(404)
  })

  it("returns 400 when the id param is missing", async () => {
    const res = await GET(req(), { params: {} } as any)
    expect(res.status).toBe(400)
    expect(mockGetMessage).not.toHaveBeenCalled()
  })

  // ── bot arm (folded `resolve` verb): ref+seq → member-scoped 404, {message}
  //    agent-shape projection. ──

  function botReq(ref?: string, seq?: string) {
    const q = new URLSearchParams()
    if (ref !== undefined) q.set("ref", ref)
    if (seq !== undefined) q.set("seq", seq)
    return new NextRequest(`http://localhost/api/community/messages/resolve?${q.toString()}`, {
      method: "GET",
      headers: { Authorization: "Bearer crk_abc" },
    })
  }
  const ctxResolve = { params: { id: "resolve" } } as any

  it("bot resolves ref+seq via resolveTargetForMember → {message} agent shape", async () => {
    mockResolveTargetForMember.mockResolvedValue({ kind: "channel", channelId: "c1" })
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text" })
    mockGetMessageByChannelAndSeq.mockResolvedValue({ id: "m42", channelId: "c1" })
    mockListByMessageIds.mockResolvedValue([])
    mockToAgentMessage.mockResolvedValue({ seq: "#42", channel: "/s/general", sender: "@a", content: { text: "hi" }, time: "" })
    const res = await GET(botReq("/s/general", "42"), ctxResolve)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ message: expect.objectContaining({ seq: "#42" }) })
    expect(mockResolveTargetForMember).toHaveBeenCalledWith(replicaDb, "bot_1", "/s/general", {
      createDmIfMissing: false,
      createThreadIfMissing: false,
      callerKind: "bot",
    })
    expect(mockGetMessageByChannelAndSeq).toHaveBeenCalledWith(replicaDb, { channelId: "c1" }, 42)
  })

  it("①-C: bot ref to an UNREACHABLE channel → 404 (member-scoped resolve, not a 403 leak)", async () => {
    mockResolveTargetForMember.mockResolvedValue({ error: 404, message: "channel not found: general" })
    const res = await GET(botReq("/s/general", "42"), ctxResolve)
    expect(res.status).toBe(404)
    // never reaches the seq lookup or the message hydrate.
    expect(mockGetMessageByChannelAndSeq).not.toHaveBeenCalled()
    expect(mockGetMessage).not.toHaveBeenCalled()
  })

  it("bot ref resolves but seq absent in the channel → 404", async () => {
    mockResolveTargetForMember.mockResolvedValue({ kind: "channel", channelId: "c1" })
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text" })
    mockGetMessageByChannelAndSeq.mockResolvedValue(null)
    const res = await GET(botReq("/s/general", "999"), ctxResolve)
    expect(res.status).toBe(404)
  })

  it("bot ref resolves to a soft-deleted message → 404", async () => {
    mockResolveTargetForMember.mockResolvedValue({ kind: "channel", channelId: "c1" })
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text" })
    mockGetMessageByChannelAndSeq.mockResolvedValue({ id: "m42", channelId: "c1", deletedAt: "2026-07-03T01:00:00.000Z" })
    const res = await GET(botReq("/s/general", "42"), ctxResolve)
    expect(res.status).toBe(404)
  })

  it("bot seq 0 → 404 (legacy pre-migration sentinel, never a real message)", async () => {
    const res = await GET(botReq("/s/general", "0"), ctxResolve)
    expect(res.status).toBe(404)
    expect(mockResolveTargetForMember).not.toHaveBeenCalled()
  })

  it("bot missing ref → 400", async () => {
    const res = await GET(botReq(undefined, "42"), ctxResolve)
    expect(res.status).toBe(400)
    expect(mockResolveTargetForMember).not.toHaveBeenCalled()
  })

  it.each(["abc", "NaN", "", " ", "-1", "1.5", "0x5", "1e25", "999999999999999999999"])("bot invalid seq (%s) → 400", async (badSeq) => {
    const res = await GET(botReq("/s/general", badSeq), ctxResolve)
    expect(res.status).toBe(400)
    expect(mockResolveTargetForMember).not.toHaveBeenCalled()
  })
})

describe("DELETE /api/community/messages/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    cloudflareMocks.mediaDelete.mockResolvedValue(undefined)
    mockGetMessage.mockResolvedValue({
      id: "opener_1",
      channelId: "forum_1",
      authorId: "u1",
      seq: 3,
    })
    mockGetChannel.mockResolvedValue({ id: "forum_1", serverId: "server_1", type: "forum" })
    mockGetChannelForMember.mockResolvedValue({ id: "forum_1", serverId: "server_1", type: "forum" })
    mockGetThreadChannelByParentMessage.mockResolvedValue({
      id: "child_1",
      serverId: "server_1",
      type: "thread",
      parentChannelId: "forum_1",
      parentMessageId: "opener_1",
    })
    mockGetMember.mockResolvedValue({ userId: "u1", serverId: "server_1", role: "member" })
    mockIsChannelPrivate.mockResolvedValue(false)
    mockIsChannelMember.mockResolvedValue(true)
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue([])
    mockDeleteForumPost.mockResolvedValue({
      deleted: true,
      readStateRevisions: [],
    })
    mockSoftDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-07-03T01:00:00.000Z",
      lastMessageAt: "2026-07-03T00:00:00.000Z",
      wasPinned: false,
      deletedThreadId: null,
      orphanedR2Keys: [],
      readStateRevisions: [],
    })
    mockGetUserInternal.mockResolvedValue({ id: "u2", isBot: false, ownerUserId: null })
    mockEnqueuePendingMediaCleanupKeys.mockResolvedValue(undefined)
    mockFanOutToServerMembers.mockResolvedValue(undefined)
    mockFanOutToChannel.mockResolvedValue(undefined)
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
  })

  function deleteReq(bot = false) {
    return new NextRequest("http://localhost/api/community/messages/opener_1", {
      method: "DELETE",
      headers: bot ? { Authorization: "Bearer crk_x" } : undefined,
    })
  }

  it("lets the author delete the canonical opener, preserves reusable media and broadcasts the post unit", async () => {
    const res = await DELETE(deleteReq(), { params: { id: "opener_1" } } as any)

    expect(res.status).toBe(204)
    expect(mockDeleteForumPost).toHaveBeenCalledWith(expect.anything(), {
      openerId: "opener_1",
      openerSeq: 3,
      forumChannelId: "forum_1",
      childChannelId: "child_1",
    })
    expect(cloudflareMocks.waitUntil).not.toHaveBeenCalled()
    expect(cloudflareMocks.mediaDelete).not.toHaveBeenCalled()
    expect(mockFanOutToServerMembers).toHaveBeenCalledWith("server_1", {
      type: "community:channel.delete",
      serverId: "server_1",
      channelId: "child_1",
      parentChannelId: "forum_1",
      parentMessageId: "opener_1",
    })
  })

  it("lets an accessible owner/admin delete another author's post", async () => {
    mockGetMessage.mockResolvedValue({ id: "opener_1", channelId: "forum_1", authorId: "u2", seq: 3 })
    mockGetMember.mockResolvedValue({ userId: "u1", serverId: "server_1", role: "admin" })

    const res = await DELETE(deleteReq(), { params: { id: "opener_1" } } as any)

    expect(res.status).toBe(204)
    expect(mockDeleteForumPost).toHaveBeenCalledTimes(1)
  })

  it("rejects an ordinary member deleting another author's post before D1/R2", async () => {
    mockGetMessage.mockResolvedValue({ id: "opener_1", channelId: "forum_1", authorId: "u2", seq: 3 })

    const res = await DELETE(deleteReq(), { params: { id: "opener_1" } } as any)

    expect(res.status).toBe(403)
    expect(mockDeleteForumPost).not.toHaveBeenCalled()
    expect(cloudflareMocks.waitUntil).not.toHaveBeenCalled()
  })

  it.each([
    ["ordinary text message", { id: "text_1", serverId: "server_1", type: "text" }],
    ["thread reply message", { id: "child_1", serverId: "server_1", type: "thread" }],
  ])("soft-deletes an author's accessible %s and fans out community:message.delete", async (_label, channel) => {
    mockGetMessage.mockResolvedValue({ id: "msg_1", channelId: channel.id, authorId: "u1", seq: 3, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue(channel)
    mockGetChannelForMember.mockResolvedValue(channel)
    mockSoftDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-07-03T01:00:00.000Z",
      lastMessageAt: "2026-07-03T00:00:00.000Z",
      wasPinned: true,
      deletedThreadId: null,
      orphanedR2Keys: ["channel/text_1/orphan.png"],
      readStateRevisions: [{ userId: "u2", revision: 9 }],
    })

    const res = await DELETE(deleteReq(), { params: { id: "msg_1" } } as any)

    expect(res.status).toBe(204)
    expect(mockDeleteForumPost).not.toHaveBeenCalled()
    expect(mockSoftDeleteMessage).toHaveBeenCalledWith(primaryDb, {
      messageId: "msg_1",
      channelId: channel.id,
    })
    expect(cloudflareMocks.waitUntil).toHaveBeenCalledTimes(1)
    await cloudflareMocks.waitUntil.mock.calls[0]![0]
    expect(cloudflareMocks.mediaDelete).toHaveBeenCalledWith(["channel/text_1/orphan.png"])
    expect(mockBroadcastDeliveriesSafe).toHaveBeenCalledWith([
      {
        userId: "u2",
        event: {
          type: "community:read_state.advanced",
          revision: 9,
          inboxChanged: true,
        },
      },
    ])
    expect(mockFanOutToChannel).toHaveBeenCalledTimes(1)
    expect(mockFanOutToChannel).toHaveBeenCalledWith(channel.id, {
      type: "community:message.delete",
      channelId: channel.id,
      serverId: "server_1",
      messageId: "msg_1",
      seq: 3,
      deletedAt: "2026-07-03T01:00:00.000Z",
      lastMessageAt: "2026-07-03T00:00:00.000Z",
      wasPinned: true,
    })
  })

  it("fans out community:channel.delete alongside community:message.delete when a text-channel root message cascades a side thread", async () => {
    const channel = { id: "text_1", serverId: "server_1", type: "text" }
    mockGetMessage.mockResolvedValue({ id: "msg_root", channelId: channel.id, authorId: "u1", seq: 4, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue(channel)
    mockGetChannelForMember.mockResolvedValue(channel)
    mockSoftDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-07-03T01:05:00.000Z",
      lastMessageAt: "2026-07-03T00:00:00.000Z",
      wasPinned: false,
      deletedThreadId: "th_side_1",
      orphanedR2Keys: ["channel/th_side_1/orphan.png"],
      readStateRevisions: [{ userId: "u2", revision: 12 }],
    })

    const res = await DELETE(deleteReq(), { params: { id: "msg_root" } } as any)

    expect(res.status).toBe(204)
    expect(cloudflareMocks.waitUntil).toHaveBeenCalledTimes(1)
    await cloudflareMocks.waitUntil.mock.calls[0]![0]
    expect(cloudflareMocks.mediaDelete).toHaveBeenCalledWith(["channel/th_side_1/orphan.png"])
    expect(mockBroadcastDeliveriesSafe).toHaveBeenCalledWith([
      {
        userId: "u2",
        event: {
          type: "community:read_state.advanced",
          revision: 12,
          inboxChanged: true,
        },
      },
    ])
    expect(mockFanOutToChannel).toHaveBeenNthCalledWith(1, "text_1", {
      type: "community:message.delete",
      channelId: "text_1",
      serverId: "server_1",
      messageId: "msg_root",
      seq: 4,
      deletedAt: "2026-07-03T01:05:00.000Z",
      lastMessageAt: "2026-07-03T00:00:00.000Z",
      wasPinned: false,
    })
    expect(mockFanOutToChannel).toHaveBeenNthCalledWith(2, "text_1", {
      type: "community:channel.delete",
      serverId: "server_1",
      channelId: "th_side_1",
      parentChannelId: "text_1",
    })
  })

  it("returns 204 without waiting on a pending side-thread cascade fanOutToChannel promise", async () => {
    const channel = { id: "text_1", serverId: "server_1", type: "text" }
    mockGetMessage.mockResolvedValue({ id: "msg_root_async", channelId: channel.id, authorId: "u1", seq: 4, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue(channel)
    mockGetChannelForMember.mockResolvedValue(channel)
    mockSoftDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-07-03T01:05:00.000Z",
      lastMessageAt: "2026-07-03T00:00:00.000Z",
      wasPinned: false,
      deletedThreadId: "th_side_async",
      orphanedR2Keys: [],
      readStateRevisions: [],
    })

    let releaseCascade!: () => void
    mockFanOutToChannel
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () => new Promise<void>((resolve) => {
          releaseCascade = resolve
        }),
      )

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const settled = await Promise.race([
        DELETE(deleteReq(), { params: { id: "msg_root_async" } } as any).then((res) => ({
          kind: "response" as const,
          res,
        })),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), 100)
        }),
      ])

      expect(settled.kind).toBe("response")
      if (settled.kind === "response") {
        expect(settled.res.status).toBe(204)
      }
      expect(mockFanOutToChannel).toHaveBeenCalledTimes(2)
      expect(mockFanOutToChannel).toHaveBeenNthCalledWith(2, "text_1", {
        type: "community:channel.delete",
        serverId: "server_1",
        channelId: "th_side_async",
        parentChannelId: "text_1",
      })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      releaseCascade?.()
    }
  })

  it("enqueues orphaned R2 keys into pending cleanup when scheduled R2 deletion transiently fails", async () => {
    const channel = { id: "text_1", serverId: "server_1", type: "text" }
    mockGetMessage.mockResolvedValue({ id: "msg_r2_fail", channelId: channel.id, authorId: "u1", seq: 5, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue(channel)
    mockGetChannelForMember.mockResolvedValue(channel)
    mockSoftDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-07-03T01:07:00.000Z",
      lastMessageAt: "2026-07-03T00:00:00.000Z",
      wasPinned: false,
      deletedThreadId: "th_r2_fail",
      orphanedR2Keys: ["attachments/sha256/key1", "attachments/sha256/key2"],
      readStateRevisions: [],
    })
    cloudflareMocks.mediaDelete.mockRejectedValueOnce(new Error("r2 transient error"))

    const res = await DELETE(deleteReq(), { params: { id: "msg_r2_fail" } } as any)

    expect(res.status).toBe(204)
    expect(cloudflareMocks.waitUntil).toHaveBeenCalledTimes(1)
    await cloudflareMocks.waitUntil.mock.calls[0]![0]
    expect(cloudflareMocks.mediaDelete).toHaveBeenCalledWith([
      "attachments/sha256/key1",
      "attachments/sha256/key2",
    ])
    expect(mockEnqueuePendingMediaCleanupKeys).toHaveBeenCalledWith(
      primaryDb,
      ["attachments/sha256/key1", "attachments/sha256/key2"],
      { lastError: "Error" },
    )
  })

  it("fans out community:channel.delete with serverId=null when a group_dm root message cascades a side thread", async () => {
    const groupChannel = { id: "gdm_1", serverId: null, type: "group_dm" }
    mockGetMessage.mockResolvedValue({ id: "msg_gdm", channelId: "gdm_1", authorId: "u1", seq: 2, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue(groupChannel)
    mockGetChannelForMember.mockResolvedValue(groupChannel)
    mockSoftDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-07-03T01:06:00.000Z",
      lastMessageAt: null,
      wasPinned: false,
      deletedThreadId: "th_gdm_1",
      orphanedR2Keys: [],
      readStateRevisions: [],
    })

    const res = await DELETE(deleteReq(), { params: { id: "msg_gdm" } } as any)

    expect(res.status).toBe(204)
    expect(mockFanOutToChannel).toHaveBeenNthCalledWith(1, "gdm_1", {
      type: "community:message.delete",
      channelId: "gdm_1",
      serverId: null,
      messageId: "msg_gdm",
      seq: 2,
      deletedAt: "2026-07-03T01:06:00.000Z",
      lastMessageAt: null,
      wasPinned: false,
    })
    expect(mockFanOutToChannel).toHaveBeenNthCalledWith(2, "gdm_1", {
      type: "community:channel.delete",
      serverId: null,
      channelId: "th_gdm_1",
      parentChannelId: "gdm_1",
    })
  })

  it("lets a bot owner delete a message authored by their own bot even in a DM or private channel", async () => {
    mockGetMessage.mockResolvedValue({ id: "msg_bot", channelId: "priv_1", authorId: "bot_owned", seq: 4, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue({ id: "priv_1", serverId: "server_1", type: "text" })
    mockGetChannelForMember.mockResolvedValue({ id: "priv_1", serverId: "server_1", type: "text" })
    mockIsChannelPrivate.mockResolvedValue(true)
    mockGetUserInternal.mockResolvedValue({ id: "bot_owned", isBot: true, ownerUserId: "u1" })

    const res = await DELETE(deleteReq(), { params: { id: "msg_bot" } } as any)

    expect(res.status).toBe(204)
    expect(mockSoftDeleteMessage).toHaveBeenCalledWith(primaryDb, { messageId: "msg_bot", channelId: "priv_1" })
  })

  it("lets a server admin delete another user's message in a public channel or public thread", async () => {
    mockGetMessage.mockResolvedValue({ id: "msg_other", channelId: "thread_pub", authorId: "u2", seq: 5, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue({ id: "thread_pub", serverId: "server_1", type: "thread", parentChannelId: "text_pub" })
    mockGetChannelForMember.mockResolvedValue({ id: "thread_pub", serverId: "server_1", type: "thread", parentChannelId: "text_pub" })
    mockIsChannelPrivate.mockResolvedValue(false)
    mockIsChannelMember.mockResolvedValue(true)
    mockGetMember.mockResolvedValue({ userId: "u1", serverId: "server_1", role: "admin" })

    const res = await DELETE(deleteReq(), { params: { id: "msg_other" } } as any)

    expect(res.status).toBe(204)
    expect(mockIsChannelPrivate).toHaveBeenCalledWith(primaryDb, "text_pub")
    expect(mockSoftDeleteMessage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["private channel", { id: "priv_1", serverId: "server_1", type: "text" }, "priv_1"],
    ["private thread", { id: "thread_priv", serverId: "server_1", type: "thread", parentChannelId: "priv_1" }, "priv_1"],
  ])("forbids a server admin from deleting another user's message in a %s (zero admin bypass)", async (_label, channel, privacyAnchorId) => {
    mockGetMessage.mockResolvedValue({ id: "msg_priv", channelId: channel.id, authorId: "u2", seq: 5, type: "default", deletedAt: null })
    mockGetChannel.mockResolvedValue(channel)
    mockGetChannelForMember.mockResolvedValue(channel)
    mockIsChannelPrivate.mockResolvedValue(true)
    mockGetMember.mockResolvedValue({ userId: "u1", serverId: "server_1", role: "owner" })

    const res = await DELETE(deleteReq(), { params: { id: "msg_priv" } } as any)

    expect(res.status).toBe(403)
    expect(mockIsChannelPrivate).toHaveBeenCalledWith(primaryDb, privacyAnchorId)
    expect(mockSoftDeleteMessage).not.toHaveBeenCalled()
  })

  it("lets a DM participant delete their own message and rejects deleting peer's message", async () => {
    mockGetChannel.mockResolvedValue({ id: "dm_1", serverId: null, type: "dm" })
    mockGetDM.mockResolvedValue({ id: "dm_1", lastMessageAt: null, createdAt: "2026-07-01T00:00:00.000Z" })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "u2" })
    mockIsBlocked.mockResolvedValue(false)

    mockGetMessage.mockResolvedValueOnce({ id: "msg_own", channelId: "dm_1", authorId: "u1", seq: 1, type: "default", deletedAt: null })
    expect((await DELETE(deleteReq(), { params: { id: "msg_own" } } as any)).status).toBe(204)
    expect(mockSoftDeleteMessage).toHaveBeenCalledTimes(1)

    mockGetMessage.mockResolvedValueOnce({ id: "msg_peer", channelId: "dm_1", authorId: "u2", seq: 2, type: "default", deletedAt: null })
    expect((await DELETE(deleteReq(), { params: { id: "msg_peer" } } as any)).status).toBe(403)
    expect(mockSoftDeleteMessage).toHaveBeenCalledTimes(1)
  })

  it("returns 409 for system messages and 204 idempotently for already soft-deleted messages", async () => {
    mockGetChannel.mockResolvedValue({ id: "text_1", serverId: "server_1", type: "text" })
    mockGetChannelForMember.mockResolvedValue({ id: "text_1", serverId: "server_1", type: "text" })

    mockGetMessage.mockResolvedValueOnce({ id: "msg_sys", channelId: "text_1", authorId: "u1", seq: 2, type: "system", deletedAt: null })
    expect((await DELETE(deleteReq(), { params: { id: "msg_sys" } } as any)).status).toBe(409)
    expect(mockSoftDeleteMessage).not.toHaveBeenCalled()

    mockGetMessage.mockResolvedValueOnce({ id: "msg_gone", channelId: "text_1", authorId: "u1", seq: 3, type: "default", deletedAt: "2026-07-03T01:00:00.000Z" })
    expect((await DELETE(deleteReq(), { params: { id: "msg_gone" } } as any)).status).toBe(204)
    expect(mockSoftDeleteMessage).not.toHaveBeenCalled()
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })

  it("rejects bot credentials before resolving the message", async () => {
    const res = await DELETE(deleteReq(true), { params: { id: "opener_1" } } as any)

    expect(res.status).toBe(401)
    expect(mockGetMessage).not.toHaveBeenCalled()
  })

  it("fans a private forum delete only to the captured pre-delete audience", async () => {
    mockIsChannelPrivate.mockResolvedValue(true)
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue(["u1", "u2"])

    const res = await DELETE(deleteReq(), { params: { id: "opener_1" } } as any)

    expect(res.status).toBe(204)
    expect(mockFanOutToUsers).toHaveBeenCalledTimes(1)
    expect(mockFanOutToUsers).toHaveBeenCalledWith(["u1", "u2"], expect.objectContaining({
      channelId: "child_1",
      parentChannelId: "forum_1",
      parentMessageId: "opener_1",
    }))
    expect(mockFanOutToServerMembers).not.toHaveBeenCalled()
  })

  it("treats a concurrently-resolved losing batch as idempotent without duplicate side effects", async () => {
    mockDeleteForumPost.mockResolvedValue({ deleted: false, readStateRevisions: [] })

    const res = await DELETE(deleteReq(), { params: { id: "opener_1" } } as any)

    expect(res.status).toBe(204)
    expect(cloudflareMocks.waitUntil).not.toHaveBeenCalled()
    expect(mockFanOutToServerMembers).not.toHaveBeenCalled()
    expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
  })

  it.each(["parent statement", "child statement"])(
    "emits no read-state or channel hint when the %s fails and the D1 batch rolls back",
    async (failureScope) => {
      mockDeleteForumPost.mockRejectedValue(new Error(`forced ${failureScope} failure`))

      await expect(DELETE(deleteReq(), { params: { id: "opener_1" } } as any))
        .rejects.toThrow(`forced ${failureScope} failure`)

      expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
      expect(mockFanOutToServerMembers).not.toHaveBeenCalled()
      expect(cloudflareMocks.waitUntil).not.toHaveBeenCalled()
      expect(cloudflareMocks.mediaDelete).not.toHaveBeenCalled()
    },
  )

  it("returns 404 for a missing opener and 409 for a forum message without a unique child", async () => {
    mockGetMessage.mockResolvedValueOnce(null)
    expect((await DELETE(deleteReq(), { params: { id: "missing" } } as any)).status).toBe(404)

    mockGetMessage.mockResolvedValue({ id: "opener_1", channelId: "forum_1", authorId: "u1", seq: 3 })
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce(null)
    expect((await DELETE(deleteReq(), { params: { id: "opener_1" } } as any)).status).toBe(409)
    expect(mockDeleteForumPost).not.toHaveBeenCalled()
  })
})
