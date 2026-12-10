import { describe, it, expect, vi, beforeEach } from "vitest"

import { channelResourceFixture } from "@/test/community-resource-fixtures"

const producerEnv = vi.hoisted(() => ({}))
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: producerEnv, ctx: {} }) }))

const mockCreateCommunityMessage = vi.fn()
const mockCreateChannel = vi.fn()
const mockGetThreadChannelByParentMessage = vi.fn()
const mockHardDeleteMessage = vi.fn()
const mockFanOutToChannel = vi.fn()
const mockBroadcastToUserSafe = vi.fn()
const mockDeleteChannel = vi.fn()
const mockListMessageAttachments = vi.fn()
const mockGetMessage = vi.fn()
const mockRequireChannelMember = vi.fn()
const mockRequireServerMember = vi.fn()
const mockGetCategory = vi.fn()
const mockGetServer = vi.fn()
const mockCreateChannelMember = vi.fn()
const mockFanOutToServerMembers = vi.fn()
const mockCanCommunicateInServerChannel = vi.fn()
const mockRequireBotChannelParticipation = vi.fn()

vi.mock("@/lib/community/server/message-handler.server", () => ({
  createCommunityMessage: (...a: unknown[]) => mockCreateCommunityMessage(...a),
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToServerMembers: (...a: unknown[]) => mockFanOutToServerMembers(...a),
  fanOutToChannel: (...a: unknown[]) => mockFanOutToChannel(...a),
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
}))

vi.mock("@/lib/community/server/permissions.server", () => ({
  requireServerMember: (...a: unknown[]) => mockRequireServerMember(...a),
  requireChannelMember: (...a: unknown[]) => mockRequireChannelMember(...a),
  canCommunicateInServerChannel: (...a: unknown[]) => mockCanCommunicateInServerChannel(...a),
  requireBotChannelParticipation: (...a: unknown[]) => mockRequireBotChannelParticipation(...a),
}))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityChannel: {
        ...actual.queries.communityChannel,
        createChannel: (...a: unknown[]) => mockCreateChannel(...a),
        getThreadChannelByParentMessage: (...a: unknown[]) => mockGetThreadChannelByParentMessage(...a),
        deleteChannel: (...a: unknown[]) => mockDeleteChannel(...a),
        createChannelMember: (...a: unknown[]) => mockCreateChannelMember(...a),
      },
      communityCategory: { ...actual.queries.communityCategory, getCategory: (...a: unknown[]) => mockGetCategory(...a) },
      communityServer: { ...actual.queries.communityServer, getServer: (...a: unknown[]) => mockGetServer(...a) },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessage: (...a: unknown[]) => mockGetMessage(...a),
        hardDeleteMessage: (...a: unknown[]) => mockHardDeleteMessage(...a),
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        listMessageAttachments: (...a: unknown[]) => mockListMessageAttachments(...a),
      },
    },
  }
})

import { createMessageWithThread, createThreadForUser, createServerChannelForUser } from "./create-channels.server"

describe("createServerChannelForUser producer contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireServerMember.mockResolvedValue({ ok: true, value: { role: "owner" } })
    mockGetServer.mockResolvedValue({
      id: "server",
      invitePolicy: "everyone",
      privateChannelCreatePolicy: "everyone",
      defaultNotificationLevel: "all",
    })
    mockCanCommunicateInServerChannel.mockResolvedValue(true)
    mockRequireBotChannelParticipation.mockResolvedValue({ ok: true, value: true })
  })
  it.each([false, true])("fans out the current full resource only to the private=%s audience", async (privateCategory) => {
    const row = { id: "channel", type: "text", serverId: "server", name: "channel", categoryId: "category", topic: "Topic",
      parentChannelId: null, parentMessageId: null, creatorId: "viewer", position: 4, archived: 0, createdAt: "now", lastMessageAt: null, messageCount: 0 }
    mockGetCategory.mockResolvedValue({ id: "category", serverId: "server", private: privateCategory })
    mockCreateChannel.mockResolvedValue(row)
    const result = await createServerChannelForUser({} as never, { serverId: "server", actorUserId: "viewer", name: "channel", type: "text", categoryId: "category", topic: "Topic" })
    const channel = { ...row, archived: false }
    expect(result).toEqual({ ok: true, value: channel })
    const event = { type: "community:channel.create", serverId: "server", channel }
    if (privateCategory) {
      expect(mockCreateChannelMember).toHaveBeenCalledWith(expect.anything(), { channelId: "channel", userId: "viewer", addedBy: "viewer" })
      expect(mockFanOutToChannel).toHaveBeenCalledExactlyOnceWith("channel", event)
      expect(mockFanOutToServerMembers).not.toHaveBeenCalled()
    } else {
      expect(mockFanOutToServerMembers).toHaveBeenCalledExactlyOnceWith("server", event)
      expect(mockFanOutToChannel).not.toHaveBeenCalled()
      expect(mockCreateChannelMember).not.toHaveBeenCalled()
    }
  })

  it("accepts botAccessPolicy on public server channels and rejects it on private channels", async () => {
    const row = {
      id: "channel-rest", type: "text", serverId: "server", name: "alerts", categoryId: "cat-pub", topic: "",
      parentChannelId: null, parentMessageId: null, creatorId: "viewer", position: 0, archived: 0,
      postingPolicy: "everyone", botAccessPolicy: "admins_only", createdAt: "now", lastMessageAt: null, messageCount: 0,
    }
    mockGetCategory.mockResolvedValueOnce({ id: "cat-pub", serverId: "server", private: false })
    mockCreateChannel.mockResolvedValueOnce(row)
    const okRes = await createServerChannelForUser({} as never, {
      serverId: "server", actorUserId: "viewer", name: "alerts", type: "text", categoryId: "cat-pub", botAccessPolicy: "admins_only",
    })
    expect(okRes).toMatchObject({ ok: true, value: { id: "channel-rest", botAccessPolicy: "admins_only" } })
    expect(mockCreateChannel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ botAccessPolicy: "admins_only" }))

    mockGetCategory.mockResolvedValueOnce({ id: "cat-priv", serverId: "server", private: true })
    const privRes = await createServerChannelForUser({} as never, {
      serverId: "server", actorUserId: "viewer", name: "secret", type: "text", categoryId: "cat-priv", botAccessPolicy: "admins_only",
    })
    expect(privRes).toEqual({ ok: false, status: 400, error: "botAccessPolicy is only supported on top-level public server channels" })
  })
})

describe("createThreadForUser", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetThreadChannelByParentMessage.mockResolvedValue(null)
    mockFanOutToChannel.mockResolvedValue(undefined)
    mockCanCommunicateInServerChannel.mockResolvedValue(true)
    mockRequireBotChannelParticipation.mockResolvedValue({ ok: true, value: true })
  })

  it("derives the CLI thread name and commits participants before the canonical child-create frame", async () => {
    const order: string[] = []
    mockGetMessage.mockResolvedValue({
      id: "m1",
      channelId: "parent_1",
      authorId: "source_author",
      content: `  ${"x".repeat(60)}  `,
    })
    mockRequireChannelMember
      .mockResolvedValueOnce({
        ok: true,
        value: { id: "parent_1", serverId: "s1", parentChannelId: null, type: "text" },
      })
      .mockResolvedValueOnce({ ok: true, value: {} })
    mockCreateChannel.mockImplementation(async () => {
      order.push("create")
      return { ...channelResourceFixture({ id: "thread_1", name: "x".repeat(40), createdAt: "t0", creatorId: "cli_author", type: "thread", serverId: "s1", parentChannelId: "parent_1", parentMessageId: "m1" }), archived: 0 }
    })
    mockFanOutToChannel.mockImplementation(async () => {
      order.push("fanout")
    })

    const result = await createThreadForUser({} as never, {
      messageId: "m1",
      actorUserId: "cli_author",
    })

    expect(result).toMatchObject({ ok: true, value: { id: "thread_1" } })
    expect(mockCreateChannel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      name: "x".repeat(40),
      parentChannelId: "parent_1",
      parentMessageId: "m1",
      creatorId: "cli_author",
    }))
    expect(mockCreateChannel).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ initialParticipants: [
      { userId: "cli_author", source: "spoke" },
      { userId: "source_author", source: "added" },
    ] }))
    expect(order).toEqual(["create", "fanout"])
  })

  it("treats a same-actor race re-select as non-fresh and skips duplicate side effects", async () => {
    mockGetMessage.mockResolvedValue({
      id: "m1",
      channelId: "parent_1",
      authorId: "same_actor",
      content: "root",
    })
    mockRequireChannelMember.mockResolvedValue({
      ok: true,
      value: { id: "parent_1", serverId: "s1", parentChannelId: null, type: "text" },
    })
    mockCreateChannel.mockRejectedValue(
      Object.assign(new Error("UNIQUE constraint failed"), { code: "SQLITE_CONSTRAINT" }),
    )
    mockGetThreadChannelByParentMessage
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "thread_winner",
        name: "root",
        createdAt: "t0",
        creatorId: "same_actor",
      })

    const result = await createThreadForUser({} as never, {
      messageId: "m1",
      actorUserId: "same_actor",
    })

    expect(result).toMatchObject({ ok: true, value: { id: "thread_winner" } })
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })
})

describe("createMessageWithThread — atomic message composition", () => {
  const input = {
    db: {} as never, authorId: "u1", authorKind: "bot" as const,
    parentChannelId: "forum_1", serverId: "s1", body: { content: "Title" },
  }
  const thread = { id: "th_1", name: "Title", creatorId: "u1", createdAt: "t0" }
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateCommunityMessage.mockReset().mockResolvedValue({
      ok: true, row: { id: "msg_1", content: "Title" }, attachments: [],
    })
    mockGetThreadChannelByParentMessage.mockReset().mockResolvedValue(thread)
  })

  it("passes structure and attachments to the same message write before broadcasting", async () => {
    const broadcast = vi.fn()
    mockCreateCommunityMessage.mockResolvedValue({ ok: true, row: { id: "msg_1" }, attachments: [], broadcast })
    const result = await createMessageWithThread({ ...input, expectedSeq: 8, attachmentIds: ["a"] })
    expect(mockCreateCommunityMessage).toHaveBeenCalledWith(expect.objectContaining({
      expectedSeq: 8, attachmentIds: ["a"],
      forumThread: { id: expect.any(String), name: "Title", serverId: "s1" },
    }))
    expect(result).toEqual({ ok: true, message: { id: "msg_1" }, attachments: [], thread })
    expect(broadcast).not.toHaveBeenCalled()
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
    expect(mockCreateChannel).not.toHaveBeenCalled()
  })

  it("bounds explicit and content-derived thread names", async () => {
    await createMessageWithThread({ ...input, threadName: "x".repeat(4000) })
    expect(mockCreateCommunityMessage.mock.calls[0][0].forumThread.name).toBe("x".repeat(100))
    await createMessageWithThread({ ...input, body: { content: "y".repeat(4000) } })
    expect(mockCreateCommunityMessage.mock.calls[1][0].forumThread.name).toBe("y".repeat(100))
  })

  it("returns complete nonce replay without mutating attachments or broadcasting", async () => {
    const attachments = [{ id: "a", thumbnailUrl: "/thumbnail" }]
    mockCreateCommunityMessage.mockResolvedValue({ ok: true, row: { id: "msg_1" }, attachments, deduped: true })
    const result = await createMessageWithThread({ ...input, clientNonce: "nonce", attachmentIds: ["a"] })
    expect(result).toEqual({ ok: true, message: { id: "msg_1" }, attachments, thread, deduped: true })
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })

  it("passes CAS and attachment rejection through without dispatch", async () => {
    for (const error of [{ ok: false, status: 409, error: "seq_conflict" }, { ok: false, status: 400, error: "attachment not found" }]) {
      mockCreateCommunityMessage.mockResolvedValue(error)
      expect(await createMessageWithThread(input)).toEqual(error)
    }
    expect(mockGetThreadChannelByParentMessage).not.toHaveBeenCalled()
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })

  it("failed atomic write never runs compensating deletes or fanout", async () => {
    mockCreateCommunityMessage.mockRejectedValue(new Error("injected thread write failure"))
    await expect(createMessageWithThread(input)).rejects.toThrow("injected thread write failure")
    expect(mockHardDeleteMessage).not.toHaveBeenCalled()
    expect(mockDeleteChannel).not.toHaveBeenCalled()
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })

  it("rejects a legacy incomplete forum replay instead of acknowledging success", async () => {
    mockCreateCommunityMessage.mockResolvedValue({ ok: true, row: { id: "msg_1" }, attachments: [], deduped: true })
    mockGetThreadChannelByParentMessage.mockResolvedValue(null)
    await expect(createMessageWithThread(input)).rejects.toThrow("committed forum opener is missing its thread")
    expect(mockFanOutToChannel).not.toHaveBeenCalled()
  })


})
