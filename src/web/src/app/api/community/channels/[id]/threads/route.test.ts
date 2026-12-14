import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })),
}))

const mockGetChannel = vi.fn()
const mockGetMember = vi.fn()
const mockResolveChannelAccessContext = vi.fn()
const mockListChildChannels = vi.fn()
const mockGetMessagesByIds = vi.fn()
const mockGetUsersByIds = vi.fn()
const mockGetFirstMessageByChannelIds = vi.fn()
const mockGetMessage = vi.fn()
const mockGetUser = vi.fn()
const mockListMessages = vi.fn()
const mockFilterMessageIdsByTag = vi.fn()
const mockListTagsForMessages = vi.fn()
const mockListForumThreadsByCreatedAt = vi.fn()
const mockListParticipantsForChannels = vi.fn()
const mockListPinnedThreadsInParent = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  const shared = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityUserProfile: { getResourceProfiles: async (_db: unknown, ids: string[]) => ids.map(id => ({ id, name: "User", discriminator: "0042", avatar: null, avatarVersion: 0 })) },
      communityChannel: {
        getChannelForMember: async () => {
          const scope = await mockResolveChannelAccessContext()
          return scope && (!scope.isPrivate || shared.canSeePrivateChannel(scope)) ? scope.channel : null
        },
        getChannel: (...a: unknown[]) => mockGetChannel(...a),
        listChildChannels: (...a: unknown[]) => mockListChildChannels(...a),
        resolveChannelAccessContext: (...a: unknown[]) => mockResolveChannelAccessContext(...a),
      },
      communityMember: {
        getMember: (...a: unknown[]) => mockGetMember(...a),
      },
      communityThreadPin: {
        listPinnedThreadsInParent: (...a: unknown[]) => mockListPinnedThreadsInParent(...a),
      },
      communityMessage: {
        getMessage: (...a: unknown[]) => mockGetMessage(...a),
        getMessagesByIdsInScope: (...a: unknown[]) => mockGetMessagesByIds(...a),
        getMessagesByIdsInChannels: vi.fn(async () => []),
        getFirstMessageResourcesByChannelIds: (...a: unknown[]) => mockGetFirstMessageByChannelIds(...a),
        listMessages: (...a: unknown[]) => mockListMessages(...a),
      },
      communityAttachment: { listByMessageIds: vi.fn(async () => []) },
      communityReaction: { listReactionsByMessageIds: vi.fn(async () => []) },
      communityMessageTag: {
        filterMessageIdsByTag: (...a: unknown[]) => mockFilterMessageIdsByTag(...a),
        listTagsForMessages: (...a: unknown[]) => mockListTagsForMessages(...a),
      },
      communityThread: {
        listForumThreadsByCreatedAt: (...a: unknown[]) => mockListForumThreadsByCreatedAt(...a),
        listParticipantsForChannels: (...a: unknown[]) => mockListParticipantsForChannels(...a),
      },
      user: {
        getUser: (...a: unknown[]) => mockGetUser(...a),
        getUsersByIds: (...a: unknown[]) => mockGetUsersByIds(...a),
      },
    },
  }
})

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: any) => {

    return ({ context: { env: { DB: {} }, userId: "u1", email: "u@t.com" } })
  } },
}))


import { GET } from "./route"

function req(url = "http://localhost/api/community/channels/c1/threads") {
  return new NextRequest(url, { method: "GET", headers: { "x-alook-community-contract": String(BUSINESS_SCHEMA_VERSION) } })
}

function parentRow(fields: Record<string, unknown>) {
  return channelResourceFixture({ id: "c1", serverId: "s1", type: "forum", creatorId: null, ...fields })
}
function childRow(fields: Record<string, unknown>) {
  const { activityAt, ...core } = fields
  return { ...channelResourceFixture({ id: String(core.id), serverId: "s1", type: "thread", parentChannelId: "c1", ...core }), ...(activityAt === undefined ? {} : { activityAt }) }
}
function messageRow(fields: Record<string, unknown>) {
  return { id: fields.id ?? "first-" + fields.channelId, channelId: "c1", seq: 1, authorId: "u1", authorName: "User", authorImage: null, authorAvatarVersion: 0,
    content: "Body", type: "default", mentionType: null, replyToId: null, clientNonce: null, embeds: null, createdAt: "2026-10-01T00:00:00.000Z", ...fields }
}
function participantRow(fields: Record<string, unknown>) {
  return { userName: "User", discriminator: "0042", userImage: null, userAvatarVersion: 0, ...fields }
}

const ctx = { params: { id: "c1" } } as any

describe("GET /api/community/channels/[id]/threads", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetMessagesByIds.mockResolvedValue([])
    mockGetFirstMessageByChannelIds.mockResolvedValue([])
    mockListTagsForMessages.mockResolvedValue([])
    mockListParticipantsForChannels.mockResolvedValue([])
    mockListPinnedThreadsInParent.mockResolvedValue([])
    mockFilterMessageIdsByTag.mockResolvedValue([])
    mockGetChannel.mockResolvedValue(parentRow({ id: "c1", serverId: "s1" }))
    mockGetMember.mockResolvedValue({ id: "m1", userId: "u1", serverId: "s1" })
    // requireChannelAccess resolves through resolveChannelAccessContext — a
    // public channel the caller is a member of.
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: parentRow({ id: "c1", serverId: "s1", parentChannelId: null, creatorId: null, type: "forum" }),
      anchor: parentRow({ id: "c1", serverId: "s1", parentChannelId: null, creatorId: null, type: "forum" }),
      role: "member",
      isPrivate: false,
      isChannelMember: false,
    })
  })

  it("returns plain child-thread rows without a view-specific hydration facade", async () => {
    // Fixture: 3 threads.
    //   thread-A: parent message (parentMessageId set)
    //   thread-B: creator only, has a first message
    //   thread-C: creator only, no first message
    mockListChildChannels.mockResolvedValue([
      childRow({
        id: "t-A",
        name: "A",
        type: "thread",
        messageCount: 3,
        lastMessageAt: "2026-06-30T01:00:00.000Z",
        createdAt: "2026-06-30T00:00:00.000Z",
        parentMessageId: "msg-p",
        creatorId: null,
      }),
      childRow({
        id: "t-B",
        name: "B",
        type: "thread",
        messageCount: 2,
        lastMessageAt: null,
        createdAt: "2026-06-30T00:00:00.000Z",
        parentMessageId: null,
        creatorId: "u-b",
      }),
      childRow({
        id: "t-C",
        name: "C",
        type: "thread",
        messageCount: 1,
        lastMessageAt: null,
        createdAt: "2026-06-30T00:00:00.000Z",
        parentMessageId: null,
        creatorId: "u-c",
      }),
    ])
    const res = await GET(req(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { threads: Array<{ id: string; parentMessageId: string | null }> }

    expect((body as typeof body & { channel: { type: string } }).channel.type).toBe("forum")
    expect((body as typeof body & { channel: { serverId: string } }).channel.serverId).toBe("s1")

    expect(body.threads).toEqual([
      childRow({ id: "t-A", name: "A", type: "thread", messageCount: 3, lastMessageAt: "2026-06-30T01:00:00.000Z", createdAt: "2026-06-30T00:00:00.000Z", parentMessageId: "msg-p", creatorId: null }),
      childRow({ id: "t-B", name: "B", type: "thread", messageCount: 2, lastMessageAt: null, createdAt: "2026-06-30T00:00:00.000Z", parentMessageId: null, creatorId: "u-b" }),
      childRow({ id: "t-C", name: "C", type: "thread", messageCount: 1, lastMessageAt: null, createdAt: "2026-06-30T00:00:00.000Z", parentMessageId: null, creatorId: "u-c" }),
    ])
    expect(mockGetMessagesByIds).not.toHaveBeenCalled()
    expect(mockGetUsersByIds).not.toHaveBeenCalled()
    expect(mockGetFirstMessageByChannelIds).not.toHaveBeenCalled()

    // Ensure the deprecated per-item fetches never fire.
    expect(mockGetMessage).not.toHaveBeenCalled()
    expect(mockGetUser).not.toHaveBeenCalled()
    expect(mockListMessages).not.toHaveBeenCalled()
  })

  it("loads requested included resources for the regular child collection through the same scoped batches", async () => {
    mockListChildChannels.mockResolvedValue([childRow({ id: "t1", parentMessageId: "opener1" })])
    mockGetMessagesByIds.mockResolvedValue([messageRow({ id: "opener1", channelId: "c1" })])
    mockGetFirstMessageByChannelIds.mockResolvedValue([messageRow({ channelId: "t1", content: "first" })])
    mockListTagsForMessages.mockResolvedValue([{ messageId: "opener1", tag: "bug" }])
    mockListParticipantsForChannels.mockResolvedValue([participantRow({ channelId: "t1", userId: "u1" })])
    const response = await GET(req("http://localhost/api/community/channels/c1/threads?include=parentMessage,firstMessage,tags,participants"), ctx)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ threads: [{ id: "t1" }], page: { hasMore: false }, included: {
      messages: [{ id: "opener1", channelId: "c1" }, { channelId: "t1", content: "first" }],
      tags: [{ messageId: "opener1", tag: "bug" }], members: [{ channelId: "t1", userId: "u1" }],
    } })
    expect(mockGetMessagesByIds).toHaveBeenCalledWith(expect.anything(), ["opener1"], { channelId: "c1" })
    expect(mockListParticipantsForChannels).toHaveBeenCalledWith(expect.anything(), ["t1"], 5)
  })

  it("keeps non-forum child collections unchanged without querying archive tags", async () => {
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: parentRow({ id: "c1", serverId: "s1", parentChannelId: null, creatorId: null, type: "text" }),
      anchor: parentRow({ id: "c1", serverId: "s1", parentChannelId: null, creatorId: null, type: "text" }),
      role: "member",
      isPrivate: false,
      isChannelMember: false,
    })
    mockListChildChannels.mockResolvedValue([
      childRow({ id: "thread_1", parentMessageId: "opener_1" }),
      childRow({ id: "thread_2", parentMessageId: null }),
    ])

    const res = await GET(req(), ctx)

    expect(res.status).toBe(200)
    expect((await res.json()).threads).toEqual([
      childRow({ id: "thread_1", parentMessageId: "opener_1" }),
      childRow({ id: "thread_2", parentMessageId: null }),
    ])
    expect(mockFilterMessageIdsByTag).not.toHaveBeenCalled()
  })

  it("filters only the scoped child opener candidates for a normalized tag", async () => {
    mockListChildChannels.mockResolvedValue([
      childRow({ id: "post_1", parentMessageId: "opener_1" }),
      childRow({ id: "post_2", parentMessageId: "opener_2" }),
      childRow({ id: "plain_thread", parentMessageId: null }),
    ])
    mockFilterMessageIdsByTag
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(["opener_2"])

    const res = await GET(req("http://localhost/api/community/channels/c1/threads?tag=%20BUG%20"), ctx)
    expect(res.status).toBe(200)
    expect(mockFilterMessageIdsByTag).toHaveBeenNthCalledWith(1, expect.anything(), ["opener_1", "opener_2"], "archived")
    expect(mockFilterMessageIdsByTag).toHaveBeenNthCalledWith(2, expect.anything(), ["opener_1", "opener_2"], "bug")
    expect((await res.json()).threads).toEqual([childRow({ id: "post_2", parentMessageId: "opener_2" })])
  })

  it("reuses the archive opener set for the Archived tag filter", async () => {
    mockListChildChannels.mockResolvedValue([
      childRow({ id: "post_1", parentMessageId: "opener_1" }),
      childRow({ id: "post_2", parentMessageId: "opener_2" }),
      childRow({ id: "plain_thread", parentMessageId: null }),
    ])
    mockFilterMessageIdsByTag.mockResolvedValueOnce(["opener_1"])

    const res = await GET(req(
      "http://localhost/api/community/channels/c1/threads?tag=%20ARCHIVED%20",
    ), ctx)

    expect(res.status).toBe(200)
    expect(mockFilterMessageIdsByTag).toHaveBeenCalledTimes(1)
    expect(mockFilterMessageIdsByTag).toHaveBeenCalledWith(
      expect.anything(),
      ["opener_1", "opener_2"],
      "archived",
    )
    expect((await res.json()).threads).toEqual([childRow({ id: "post_1", parentMessageId: "opener_1" })])
  })

  it("rejects an empty tag before querying message_tags", async () => {
    mockListChildChannels.mockResolvedValue([])
    const res = await GET(req("http://localhost/api/community/channels/c1/threads?tag=%20%20"), ctx)
    expect(res.status).toBe(400)
    expect(mockFilterMessageIdsByTag).not.toHaveBeenCalled()
  })

  it.each(["activity", "newest", "createdat"])("rejects unsupported order=%s instead of falling through", async (order) => {
    const res = await GET(req(`http://localhost/api/community/channels/c1/threads?order=${order}`), ctx)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "invalid order" })
    expect(mockListChildChannels).not.toHaveBeenCalled()
    expect(mockListForumThreadsByCreatedAt).not.toHaveBeenCalled()
  })

  it("returns a created-order page with scoped included resources and an opaque next cursor", async () => {
    mockListForumThreadsByCreatedAt.mockResolvedValue([
      childRow({ id: "t3", parentMessageId: "m3", createdAt: "2026-08-08T03:00:00.000Z", activityAt: "2026-08-10T03:00:00.000Z" }),
      childRow({ id: "t2", parentMessageId: "m2", createdAt: "2026-08-08T02:00:00.000Z", activityAt: "2026-08-11T02:00:00.000Z" }),
      childRow({ id: "t1", parentMessageId: "m1", createdAt: "2026-08-08T01:00:00.000Z", activityAt: "2026-08-12T01:00:00.000Z" }),
    ])
    mockGetMessagesByIds.mockResolvedValue([messageRow({ id: "m3" }), messageRow({ id: "m2" })])
    mockGetFirstMessageByChannelIds.mockResolvedValue([messageRow({ channelId: "t3", content: "preview" })])
    mockListTagsForMessages.mockResolvedValue([{ messageId: "m3", tag: "bug" }])
    mockListParticipantsForChannels.mockResolvedValue([participantRow({ channelId: "t3", userId: "u1" })])

    const res = await GET(req(
      "http://localhost/api/community/channels/c1/threads?order=createdAt&limit=2&include=parentMessage,firstMessage,tags,participants",
    ), ctx)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.threads.map((thread: { id: string }) => thread.id)).toEqual(["t3", "t2"])
    expect(body).toMatchObject({
      channel: { type: "forum", serverId: "s1" },
      page: { hasMore: true },
      included: {
        messages: [{ id: "m3" }, { id: "m2" }, { channelId: "t3", content: "preview" }],
        tags: [{ messageId: "m3", tag: "bug" }],
        members: [{ channelId: "t3", userId: "u1" }],
      },
    })
    expect(body.page.nextCursor).toEqual(expect.any(String))
    expect(mockListForumThreadsByCreatedAt).toHaveBeenCalledWith(expect.anything(), {
      parentChannelId: "c1",
      limit: 8,
    })
    expect(mockGetMessagesByIds).toHaveBeenCalledWith(expect.anything(), ["m3", "m2"], { channelId: "c1" })
    expect(mockGetFirstMessageByChannelIds).toHaveBeenCalledWith(expect.anything(), ["t3", "t2"])
    expect(mockListParticipantsForChannels).toHaveBeenCalledWith(expect.anything(), ["t3", "t2"], 5)

    mockListForumThreadsByCreatedAt.mockResolvedValue([])
    const next = await GET(req(
      `http://localhost/api/community/channels/c1/threads?order=createdAt&limit=2&cursor=${encodeURIComponent(body.page.nextCursor)}`,
    ), ctx)
    expect(next.status).toBe(200)
    expect(mockListForumThreadsByCreatedAt).toHaveBeenLastCalledWith(expect.anything(), {
      parentChannelId: "c1",
      cursor: { createdAt: "2026-08-08T02:00:00.000Z", id: "t2" },
      limit: 8,
    })
  })

  it("applies a normalized tag before created-order pagination", async () => {
    mockListForumThreadsByCreatedAt.mockResolvedValue([])
    const res = await GET(req(
      "http://localhost/api/community/channels/c1/threads?order=createdAt&tag=%20BUG%20&limit=5",
    ), ctx)
    expect(res.status).toBe(200)
    expect(mockListForumThreadsByCreatedAt).toHaveBeenCalledWith(expect.anything(), {
      parentChannelId: "c1",
      tag: "bug",
      limit: 11,
    })
    expect(mockListChildChannels).not.toHaveBeenCalled()
    expect(mockFilterMessageIdsByTag).not.toHaveBeenCalled()
  })

  it("passes the archive system tag through the created-order query scope", async () => {
    mockListForumThreadsByCreatedAt.mockResolvedValue([])
    const res = await GET(req(
      "http://localhost/api/community/channels/c1/threads?order=createdAt&tag=%20ARCHIVED%20&limit=5",
    ), ctx)
    expect(res.status).toBe(200)
    expect(mockListForumThreadsByCreatedAt).toHaveBeenCalledWith(expect.anything(), {
      parentChannelId: "c1",
      tag: "archived",
      limit: 6,
    })
  })

  it("rejects malformed and cross-forum created-order cursors without querying children", async () => {
    const malformed = await GET(req(
      "http://localhost/api/community/channels/c1/threads?order=createdAt&cursor=not-a-cursor",
    ), ctx)
    expect(malformed.status).toBe(400)

    const foreignPayload = btoa(encodeURIComponent(JSON.stringify({
      parentChannelId: "another-forum",
      createdAt: "2026-08-08T02:00:00.000Z",
      id: "t2",
      tag: null,
    }))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
    const foreign = await GET(req(
      `http://localhost/api/community/channels/c1/threads?order=createdAt&cursor=${foreignPayload}`,
    ), ctx)
    expect(foreign.status).toBe(400)
    expect(mockListForumThreadsByCreatedAt).not.toHaveBeenCalled()
  })

  it("rejects unknown included resources before querying children", async () => {
    const res = await GET(req(
      "http://localhost/api/community/channels/c1/threads?order=createdAt&include=parentMessage,secrets",
    ), ctx)
    expect(res.status).toBe(400)
    expect(mockListForumThreadsByCreatedAt).not.toHaveBeenCalled()
  })

  it("does not query created-order children when the forum access gate rejects the viewer", async () => {
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: parentRow({ id: "c1", serverId: "s1", type: "forum" }),
      anchor: parentRow({ id: "c1", serverId: "s1", type: "forum" }),
      role: "member",
      isPrivate: true,
      isCreator: false,
      isChannelMember: false,
    })
    const res = await GET(req(
      "http://localhost/api/community/channels/c1/threads?order=createdAt",
    ), ctx)
    expect(res.status).toBe(403)
    expect(mockListForumThreadsByCreatedAt).not.toHaveBeenCalled()
    expect(mockGetMessagesByIds).not.toHaveBeenCalled()
  })

  it("paginates default-ordered child threads with limit and cursor and rejects malformed cursors", async () => {
    mockListChildChannels.mockResolvedValue([
      childRow({ id: "t3", lastMessageAt: "2026-08-10T03:00:00.000Z", createdAt: "2026-08-08T03:00:00.000Z" }),
      childRow({ id: "t2", lastMessageAt: "2026-08-10T02:00:00.000Z", createdAt: "2026-08-08T02:00:00.000Z" }),
      childRow({ id: "t1", lastMessageAt: "2026-08-10T01:00:00.000Z", createdAt: "2026-08-08T01:00:00.000Z" }),
    ])
    const res = await GET(req("http://localhost/api/community/channels/c1/threads?limit=2"), ctx)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.threads.map((t: { id: string }) => t.id)).toEqual(["t3", "t2"])
    expect(body.page).toEqual({ hasMore: true, nextCursor: "2026-08-10T02:00:00.000Z|t2" })

    const bad = await GET(req("http://localhost/api/community/channels/c1/threads?cursor=badcursor"), ctx)
    expect(bad.status).toBe(400)
  })
})
