import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })) }))
vi.mock("@/lib/db", () => ({
  getDb: vi.fn(() => ({})),
  getPrimaryDb: vi.fn(() => ({})),
}))

const mockResolveTargetForMember = vi.fn()
const mockRequireMessageSurfaceAccess = vi.fn()
const mockGetLatestSeqForScope = vi.fn()
const mockHasDeliverableUnreadForAgentScope = vi.fn()
const mockGetReadState = vi.fn()
const mockGetCommunityMessageReplay = vi.fn()
const mockCreateCommunityMessage = vi.fn()
const mockCreateMessageWithThread = vi.fn()
const mockFanOutToChannel = vi.fn(async () => {})
const mockHasBotChannelFollow = vi.fn()
const mockBuildSetBotChannelFollowStatement = vi.fn()
const mockBuildClearBotChannelFollowStatement = vi.fn()
const mockGetFollowingBotPublicProfile = vi.fn()

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        getLatestSeqForScope: (...args: unknown[]) => mockGetLatestSeqForScope(...args),
        hasDeliverableUnreadForAgentScope: (...args: unknown[]) => mockHasDeliverableUnreadForAgentScope(...args),
        toAgentMessage: vi.fn(async (_db, row) => ({
          seq: `#${row.seq ?? 1}`,
          channel: row.channelRef ?? "/Alook#5620/gus-infra",
          sender: "@Elwira#8700",
          content: { text: row.content ?? "" },
          time: "2026-12-04T06:00:00.000Z",
        })),
      },
      communityReadState: {
        ...actual.queries.communityReadState,
        getReadState: (...args: unknown[]) => mockGetReadState(...args),
      },
      communityBotFollow: {
        ...actual.queries.communityBotFollow,
        hasBotChannelFollow: (...args: unknown[]) => mockHasBotChannelFollow(...args),
        buildSetBotChannelFollowStatement: (...args: unknown[]) => mockBuildSetBotChannelFollowStatement(...args),
        buildClearBotChannelFollowStatement: (...args: unknown[]) => mockBuildClearBotChannelFollowStatement(...args),
        getFollowingBotPublicProfile: (...args: unknown[]) => mockGetFollowingBotPublicProfile(...args),
      },
    },
  }
})
vi.mock("@/lib/community/resolve-ref", () => ({ resolveTargetForMember: (...args: unknown[]) => mockResolveTargetForMember(...args) }))
vi.mock("@/lib/community/permissions", () => ({
  requireMessageSurfaceAccess: (...args: unknown[]) => mockRequireMessageSurfaceAccess(...args),
  requireMessageSurfaceCommunicationAccess: (...args: unknown[]) => mockRequireMessageSurfaceAccess(...args),
}))
vi.mock("@/lib/community/create-channels", () => ({ createMessageWithThread: (...args: unknown[]) => mockCreateMessageWithThread(...args) }))
vi.mock("@/lib/community/fanout", () => ({
  fanOutToChannel: (...args: unknown[]) => mockFanOutToChannel(...args),
  fanOutToUsers: vi.fn(async () => {}),
}))
vi.mock("@/lib/community/message-handler", () => ({
  createCommunityMessage: (...args: unknown[]) => mockCreateCommunityMessage(...args),
  getCommunityMessageReplay: (...args: unknown[]) => mockGetCommunityMessageReplay(...args),
}))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }))
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({
      context: { env: { DB: {} }, actor: { kind: "bot", userId: "bot_1", ownerUserId: "owner_1", machineId: "m_1" } },
    }),
  }),
}))

import { POST } from "./route"

const ctx = { params: { id: "resolve" } } as any
const post = (body: unknown) =>
  new NextRequest("http://localhost/api/community/channels/resolve/messages", {
    method: "POST",
    headers: { Authorization: "Bearer crk_abc", "content-type": "application/json" },
    body: JSON.stringify(body),
  })

describe("POST /api/community/channels/resolve/messages channel follow transitions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveTargetForMember.mockResolvedValue({ channelId: "ch_1" })
    mockRequireMessageSurfaceAccess.mockResolvedValue({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", serverId: "srv_1", type: "text", parentChannelId: null } },
    })
    mockGetLatestSeqForScope.mockResolvedValue(5)
    mockGetReadState.mockResolvedValue({ lastReadSeq: 5 })
    mockHasDeliverableUnreadForAgentScope.mockResolvedValue(false)
    mockGetCommunityMessageReplay.mockResolvedValue(null)
    mockHasBotChannelFollow.mockResolvedValue(false)
    mockGetFollowingBotPublicProfile.mockResolvedValue({
      id: "bot_1",
      name: "Elwira",
      discriminator: "8700",
      image: null,
      avatarVersion: 0,
      statusEmoji: "⚡",
      statusText: "Working on it",
    })
    mockBuildSetBotChannelFollowStatement.mockReturnValue({ kind: "set_follow_stmt" })
    mockBuildClearBotChannelFollowStatement.mockReturnValue({ kind: "clear_follow_stmt" })
    mockCreateCommunityMessage.mockResolvedValue({
      ok: true,
      row: { id: "msg_6", seq: 6, content: "claimed", channelRef: "/Alook#5620/gus-infra", createdAt: "2026-12-04T06:00:00.000Z" },
      attachments: [],
    })
  })

  it("commits --follow atomically in the message batch and returns follow metadata", async () => {
    const res = await POST(post({
      channel: "/Alook#5620/gus-infra",
      content: { text: "starting" },
      follow: "start",
      nonce: "n1",
    }), ctx)

    expect(res.status).toBe(200)
    expect(mockBuildSetBotChannelFollowStatement).toHaveBeenCalledWith(expect.anything(), {
      botId: "bot_1",
      channelId: "ch_1",
      serverId: "srv_1",
    })
    const createArg = mockCreateCommunityMessage.mock.calls[0]?.[0] as { extraStatementsForMessage?: (id: string) => unknown[] }
    expect(createArg.extraStatementsForMessage?.("msg_6")).toEqual([{ kind: "set_follow_stmt" }])
    expect(await res.json()).toMatchObject({
      state: "sent",
      follow: { state: "following", channelId: "ch_1", channel: "/Alook#5620/gus-infra" },
    })
    expect(mockFanOutToChannel).toHaveBeenCalledWith("ch_1", {
      type: "community:bot_follow.update",
      channelId: "ch_1",
      serverId: "srv_1",
      botId: "bot_1",
      state: "following",
      updatedAt: "2026-12-04T06:00:00.000Z",
      bot: {
        name: "Elwira",
        discriminator: "8700",
        avatar: null,
        running: true,
      },
    })
  })

  it("rejects repeated --follow with 409 already_following without sending a message", async () => {
    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    const res = await POST(post({
      channel: "/Alook#5620/gus-infra",
      content: { text: "duplicate start" },
      follow: "start",
      nonce: "n2",
    }), ctx)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "already_following" })
    expect(mockCreateCommunityMessage).not.toHaveBeenCalled()
  })

  it("rejects --unfollow on an unfollowed channel with 409 not_following without sending a message", async () => {
    mockHasBotChannelFollow.mockResolvedValueOnce(false)
    const res = await POST(post({
      channel: "/Alook#5620/gus-infra",
      content: { text: "ending unfollowed" },
      follow: "end",
      nonce: "n3",
    }), ctx)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "not_following" })
    expect(mockCreateCommunityMessage).not.toHaveBeenCalled()
  })

  it("commits --unfollow atomically when channel is currently followed", async () => {
    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    const res = await POST(post({
      channel: "/Alook#5620/gus-infra",
      content: { text: "done" },
      follow: "end",
      nonce: "n4",
    }), ctx)

    expect(res.status).toBe(200)
    expect(mockBuildClearBotChannelFollowStatement).toHaveBeenCalledWith(expect.anything(), {
      botId: "bot_1",
      channelId: "ch_1",
    })
    expect(await res.json()).toMatchObject({
      state: "sent",
      follow: { state: "unfollowed", channelId: "ch_1", channel: "/Alook#5620/gus-infra" },
    })
  })

  it("preserves same-nonce dedup replay even when follow row already exists", async () => {
    mockGetCommunityMessageReplay.mockResolvedValueOnce({
      row: { id: "msg_6", seq: 6, content: "starting", channelRef: "/Alook#5620/gus-infra" },
      attachments: [],
    })
    mockHasBotChannelFollow.mockResolvedValueOnce(true)

    const res = await POST(post({
      channel: "/Alook#5620/gus-infra",
      content: { text: "starting" },
      follow: "start",
      nonce: "n1",
    }), ctx)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      state: "sent",
      deduped: true,
      follow: { state: "following", channelId: "ch_1", channel: "/Alook#5620/gus-infra" },
    })
    expect(mockHasBotChannelFollow).not.toHaveBeenCalled()
  })

  it("does not mutate follow when send is blocked for unaligned unread messages", async () => {
    mockGetLatestSeqForScope.mockResolvedValueOnce(9)
    mockHasDeliverableUnreadForAgentScope.mockResolvedValueOnce(true)

    const res = await POST(post({
      channel: "/Alook#5620/gus-infra",
      content: { text: "unaligned" },
      follow: "start",
      nonce: "n5",
    }), ctx)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ state: "blocked", reason: "unaligned" })
    expect(mockHasBotChannelFollow).not.toHaveBeenCalled()
    expect(mockCreateCommunityMessage).not.toHaveBeenCalled()
  })

  it("follows the newly created post thread atomically in the forum batch, preserves same-nonce replay, and rejects --unfollow on forum", async () => {
    mockRequireMessageSurfaceAccess.mockResolvedValue({
      ok: true,
      value: { surface: "channel", channel: { id: "forum_1", serverId: "srv_1", type: "forum", parentChannelId: null } },
    })
    mockResolveTargetForMember.mockResolvedValue({ channelId: "forum_1" })
    mockCreateMessageWithThread.mockResolvedValueOnce({
      ok: true,
      message: { id: "msg_10", seq: 10, content: "Post title", channelRef: "/Alook#5620/gus-issues" },
      thread: { id: "thread_10" },
      deduped: false,
    })

    const startRes = await POST(post({
      channel: "/Alook#5620/gus-issues",
      content: { text: "Post title" },
      follow: "start",
      nonce: "n6",
    }), ctx)
    expect(startRes.status).toBe(200)
    const forumCreateArg = mockCreateMessageWithThread.mock.calls[0]?.[0] as {
      extraStatementsForThread?: (threadId: string) => unknown[]
    }
    expect(forumCreateArg.extraStatementsForThread?.("thread_10")).toEqual([{ kind: "set_follow_stmt" }])
    expect(mockBuildSetBotChannelFollowStatement).toHaveBeenCalledWith(expect.anything(), {
      botId: "bot_1",
      channelId: "thread_10",
      serverId: "srv_1",
    })
    expect(await startRes.json()).toMatchObject({
      state: "sent",
      follow: { state: "following", channelId: "thread_10", channel: "/Alook#5620/gus-issues/#10" },
    })

    // Same-nonce retry on a forum opener replays cleanly without re-inserting follow.
    mockBuildSetBotChannelFollowStatement.mockClear()
    mockGetCommunityMessageReplay.mockResolvedValueOnce({
      row: { id: "msg_10", seq: 10, content: "Post title", channelRef: "/Alook#5620/gus-issues" },
      attachments: [],
    })
    mockCreateMessageWithThread.mockResolvedValueOnce({
      ok: true,
      message: { id: "msg_10", seq: 10, content: "Post title", channelRef: "/Alook#5620/gus-issues" },
      thread: { id: "thread_10" },
      deduped: true,
    })
    const replayRes = await POST(post({
      channel: "/Alook#5620/gus-issues",
      content: { text: "Post title" },
      follow: "start",
      nonce: "n6",
    }), ctx)
    expect(replayRes.status).toBe(200)
    expect(await replayRes.json()).toMatchObject({
      state: "sent",
      deduped: true,
      follow: { state: "following", channelId: "thread_10", channel: "/Alook#5620/gus-issues/#10" },
    })
    expect(mockBuildSetBotChannelFollowStatement).not.toHaveBeenCalled()

    const endRes = await POST(post({
      channel: "/Alook#5620/gus-issues",
      content: { text: "Post title" },
      follow: "end",
      nonce: "n7",
    }), ctx)
    expect(endRes.status).toBe(409)
    expect(await endRes.json()).toMatchObject({ code: "not_following" })
  })
})
