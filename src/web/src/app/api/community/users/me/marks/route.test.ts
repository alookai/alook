import { channelResourceFixture, messageResourceFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const mockListMarksForUser = vi.fn()
const mockOtherBotMarks = vi.fn()
const mockGetChannelsByIds = vi.fn()
const mockGetServersByIds = vi.fn()
const mockListAccessVisibleAnchorScope = vi.fn()
const mockToAgentMessages = vi.fn()
const mockListByMessageIds = vi.fn()
const mockGetMessageResources = vi.fn()

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })),
}))

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityMessageMark: {
        listOtherBotMarks: (...args: unknown[]) => mockOtherBotMarks(...args),
        listMarksForUser: (...args: unknown[]) => mockListMarksForUser(...args),
      },
      communityAgentInbox: {
        listAccessVisibleAnchorScopeForUser: (...args: unknown[]) => mockListAccessVisibleAnchorScope(...args),
        toAgentMessages: (...args: unknown[]) => mockToAgentMessages(...args),
      },
      communityMessage: { getMessagesByIdsInChannels: async (db: unknown, ids: string[], channels: string[]) => (await mockGetMessageResources(db, ids, channels)).filter((row: { id: string; channelId: string }) => ids.includes(row.id) && channels.includes(row.channelId)) },
      communityReaction: { listReactionsByMessageIds: vi.fn(async () => []) },
      communityUserProfile: { getResourceProfiles: vi.fn(async (_db: unknown, ids: string[]) => ids.map(id => ({ id, name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 }))), getProfilesByUserIds: vi.fn(async () => []) },
      user: { getUsersByIds: vi.fn(async (_db: unknown, ids: string[]) => ids.map(id => ({ id, name: id === "u-alice" ? "Alice" : "Viewer", discriminator: "0001", image: null, avatarVersion: 0 }))) },
      communityAttachment: {
        listByMessageIds: (...args: unknown[]) => mockListByMessageIds(...args),
      },
      communityChannel: {
        listReadableMessageChannelsForUser: vi.fn(async (_db: unknown, _viewer: string, ids: string[]) => ids.map(id => channelResourceFixture({ id, serverId: "s1", type: id === "c1" ? "thread" : "text", name: id === "c1" ? "general" : "Parent", parentChannelId: id === "c1" ? "parent1" : null, parentMessageId: id === "c1" ? "opener" : null }))),
        listChannelMembershipsForUserInChannels: vi.fn(async () => []),
        getChannelsByIds: (...args: unknown[]) => mockGetChannelsByIds(...args),
      },
      communityServer: {
        listUserServers: vi.fn(async () => [{ ...serverResourceFixture({ id: "s1", ownerId: "u1" }), role: "owner", memberId: "server-member" }]),
        getServersByIds: (...args: unknown[]) => mockGetServersByIds(...args),
      },
    },
  }
})

vi.mock("@/lib/community/permissions", () => ({ requireMessageSurfaceAccess: async (_db: unknown, id: string) => ({ ok: true, value: { channel: channelResourceFixture({ id, serverId: "s1", type: id === "c1" ? "thread" : "text", name: id === "c1" ? "general" : "Parent", parentChannelId: id === "c1" ? "parent1" : null, parentMessageId: id === "c1" ? "opener" : null }) } }) }))
vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: any) => {

    return ({ context: { env: { DB: {} }, userId: "u1", email: "u@t.com" } })
  } },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({ resolve: async (req: any) => {

    const bot = req.headers.get("x-test-actor") === "bot"
    return ({ context: {
      env: { DB: {} },
      actor: bot
        ? { kind: "bot", userId: "bot_1", ownerUserId: "u1", machineId: "machine_1" }
        : { kind: "human", userId: "u1", email: "u@t.com" },

    } })
  } }),
}))

vi.mock("@/lib/middleware/helpers", () => {
  const { NextResponse } = require("next/server")
  return {
    writeJSON: (data: unknown, status = 200) => NextResponse.json(data, { status }),
    writeError: (message: string, status: number) => NextResponse.json({ error: message }, { status }),
  }
})

import { GET } from "./route"

describe("GET /api/community/users/me/marks", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockOtherBotMarks.mockResolvedValue(new Map())
    mockGetChannelsByIds.mockResolvedValue([])
    mockGetServersByIds.mockResolvedValue([])
    mockListAccessVisibleAnchorScope.mockResolvedValue({
      topLevelServerChannels: [{ id: "c1", type: "text", serverId: "s1", parentChannelId: null, archived: 0 }],
      dmAndGroupChannels: [],
      anchorChannelIds: ["c1"],
    })
    mockListByMessageIds.mockResolvedValue([])
    mockGetMessageResources.mockResolvedValue([])
    mockToAgentMessages.mockResolvedValue([])
  })

  it("scopes the query to the viewer's visible channels (no leak of left private channels)", async () => {
    mockListMarksForUser.mockResolvedValue([])
    await GET(new NextRequest("http://localhost/api/community/users/me/marks"))
    const opts = mockListMarksForUser.mock.calls[0][2]
    expect(opts.visibleAnchorChannelIds).toEqual(["c1"])
    expect(mockOtherBotMarks).not.toHaveBeenCalled()
  })

  it("unions the viewer's DM channels into scope so marked DM messages are not filtered out", async () => {
    // DM channels carry server_id=NULL and are absent from
    // listVisibleChannelIdsForUser — without the union a marked DM message would
    // be silently dropped from the Marked tab (Gus /Gus/working #1025).
    mockListAccessVisibleAnchorScope.mockResolvedValue({
      topLevelServerChannels: [{ id: "c1", type: "text", serverId: "s1", parentChannelId: null, archived: 0 }],
      dmAndGroupChannels: [{ id: "dm1", type: "dm", serverId: null, parentChannelId: null }],
      anchorChannelIds: ["c1", "dm1"],
    })
    mockListMarksForUser.mockResolvedValue([])
    await GET(new NextRequest("http://localhost/api/community/users/me/marks"))
    const opts = mockListMarksForUser.mock.calls[0][2]
    expect(opts.visibleAnchorChannelIds).toEqual(["c1", "dm1"])
  })

  it("hydrates server + channel names and carries the seq jump key + snapshot", async () => {
    mockListMarksForUser.mockResolvedValue([
      {
        mark: { id: "mk1", channelId: "c1", createdAt: "2026-06-25T10:00:00Z" },
        message: { id: "m1", type: "system", seq: 42, content: "pinned thought", createdAt: "2026-06-25T09:00:00Z" },
        author: { id: "u-alice", name: "Alice", email: "alice@t.com", image: null },
      },
    ])
    mockGetMessageResources.mockResolvedValue([{ ...messageResourceFixture({ id: "m1", channelId: "c1", authorId: "u-alice", type: "system", seq: 42, content: "pinned thought", createdAt: "2026-06-25T09:00:00Z" }), authorName: "Alice", authorImage: null, authorAvatarVersion: 0 }])
    mockGetChannelsByIds.mockResolvedValue([{
      id: "c1",
      name: "general",
      serverId: "s1",
      parentChannelId: "parent1",
    }])
    mockGetServersByIds.mockResolvedValue([{ id: "s1", name: "Server 1" }])

    const res = await GET(new NextRequest("http://localhost/api/community/users/me/marks"))
    const body = await res.json()
    expect(body.marked).toHaveLength(1)
    expect(body.marked[0]).toMatchObject({
      id: "mk1",
      server: "Server 1",
      serverId: "s1",
      channel: "general",
      channelId: "c1",
      parentChannelId: "parent1",
      // serverId + channelId locate the channel, m.seq jumps to the message —
      // all three required for cross-channel navigation. seq lives inside `m`
      // to match the frontend `Marked` type (m: Msg).
      m: { id: "m1" },
    })
    expect(body.resources.messages[0]).toMatchObject({ id: "m1", channelId: "c1", type: "system", authorId: "u-alice", authorName: "Alice", content: "pinned thought", seq: 42 })
    expect(body.resources.messages[0]).not.toHaveProperty("authorEmail")
    expect(mockGetMessageResources).toHaveBeenCalledWith({}, ["m1"], ["c1", "parent1"])
  })

  it("normalizes an ordinary stored message to the canonical chat wire type", async () => {
    mockListMarksForUser.mockResolvedValue([{
      mark: { id: "mk-default", channelId: "c1" },
      message: {
        id: "m-default",
        type: "default",
        seq: 1,
        content: "hello",
        createdAt: "2026-06-25T09:00:00Z",
      },
      author: { id: "u-alice", name: "Alice", image: null, avatarVersion: 0 },
    }])
    mockGetMessageResources.mockResolvedValue([{ ...messageResourceFixture({ id: "m-default", channelId: "c1", authorId: "u-alice", content: "hello", createdAt: "2026-06-25T09:00:00Z" }), type: "default", authorName: "Alice", authorImage: null, authorAvatarVersion: 0 }])
    mockGetChannelsByIds.mockResolvedValue([{ id: "c1", name: "general", serverId: "s1" }])
    mockGetServersByIds.mockResolvedValue([{ id: "s1", name: "Server 1" }])

    const body = await (await GET(new NextRequest(
      "http://localhost/api/community/users/me/marks",
    ))).json()
    expect(body.marked[0].m).toEqual({ id: "m-default" })
    expect(body.resources.messages[0]).toMatchObject({ id: "m-default", type: "chat" })
  })

  it("returns empty marked array when none", async () => {
    mockListMarksForUser.mockResolvedValue([])
    const res = await GET(new NextRequest("http://localhost/api/community/users/me/marks"))
    expect((await res.json()).marked).toEqual([])
  })

  it("clamps over-cap limit and forwards it to the query", async () => {
    mockListMarksForUser.mockResolvedValue([])
    const res = await GET(new NextRequest("http://localhost/api/community/users/me/marks?limit=99999"))
    const body = await res.json()
    expect(body.limit).toBe(200) // MAX_INBOX_PAGE_SIZE
    expect(mockListMarksForUser).toHaveBeenCalledWith({}, "u1", { limit: 200, visibleAnchorChannelIds: ["c1"] })
  })

  it("bot list is self-scoped, unbounded, attachment-batched, and agent-projected", async () => {
    const message = {
      id: "m1", authorId: "u-alice", channelId: "c1", seq: 42,
      content: "task", createdAt: "2026-06-25T09:00:00Z", replyToId: "m0",
    }
    mockListMarksForUser.mockResolvedValue([{ mark: { id: "mk1", channelId: "c1", note: "QA pending" }, message, author: {} }])
    mockListByMessageIds.mockResolvedValue([{ id: "att1", messageId: "m1", filename: "proof.png", contentType: "image/png", size: 12 }])
    mockToAgentMessages.mockResolvedValue([{ seq: "#42", channel: "/s#0001/c", content: { text: "task" } }])

    const res = await GET(new NextRequest("http://localhost/api/community/users/me/marks?limit=1", {
      headers: { "x-test-actor": "bot" },
    }))
    expect(await res.json()).toEqual({
      marked: [{ seq: "#42", channel: "/s#0001/c", content: { text: "task" }, note: "QA pending", updatedAt: null, otherBotMarks: [] }],
    })
    expect(mockListMarksForUser).toHaveBeenCalledWith({}, "bot_1", {
      visibleAnchorChannelIds: ["c1"],
    })
    expect(mockListByMessageIds).toHaveBeenCalledOnce()
    expect(mockListByMessageIds).toHaveBeenCalledWith({}, ["m1"])
    expect(mockToAgentMessages).toHaveBeenCalledWith(
      {},
      [message],
      "bot_1",
      expect.any(Map),
    )
  })

  it("keeps each note with its message and includes null for an unannotated mark", async () => {
    const messages = [{ id: "m2", content: "second" }, { id: "m1", content: "first" }]
    mockListMarksForUser.mockResolvedValue(messages.map((message, index) => ({
      mark: { id: `mark${index}`, channelId: "c1", note: index === 0 ? "second progress" : null, updatedAt: index === 0 ? "2026-11-11T13:00:00.000Z" : null },
      message, author: {},
    })))
    mockToAgentMessages.mockResolvedValue(messages.map((message, index) => ({
      seq: `#${2 - index}`, channel: "/s#0001/c", content: { text: message.content },
    })))
    mockOtherBotMarks.mockResolvedValue(new Map([["m2", [{ handle: "@B#0002", note: "review", updatedAt: "2026-11-11T12:00:00.000Z" }]]]))
    const res = await GET(new NextRequest("http://localhost/api/community/users/me/marks", {
      headers: { "x-test-actor": "bot" },
    }))
    expect((await res.json()).marked).toEqual([
      { seq: "#2", channel: "/s#0001/c", content: { text: "second" }, note: "second progress", updatedAt: "2026-11-11T13:00:00.000Z", otherBotMarks: [{ handle: "@B#0002", note: "review", updatedAt: "2026-11-11T12:00:00.000Z" }] },
      { seq: "#1", channel: "/s#0001/c", content: { text: "first" }, note: null, updatedAt: null, otherBotMarks: [] },
    ])
  })

  it("bot list fails strictly when its marks query fails", async () => {
    mockListMarksForUser.mockRejectedValue(new Error("D1 hard failure"))
    const request = new NextRequest("http://localhost/api/community/users/me/marks", {
      headers: { "x-test-actor": "bot" },
    })
    await expect(GET(request)).rejects.toThrow("D1 hard failure")
  })
})
