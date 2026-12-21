import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    listMemberUserIds: vi.fn(),
  },
  communityCategory: {
    listServerCategoryRows: vi.fn(),
    createCategory: vi.fn(),
    getCategory: vi.fn(),
    updateCategory: vi.fn(),
    hasChannels: vi.fn(),
    deleteCategory: vi.fn(),
    getCategoriesByIds: vi.fn(),
    reorderCategories: vi.fn(),
    listCategoriesByServer: vi.fn(),
  },
  communityChannel: {
    listServerChannelsForViewer: vi.fn(),
    listServerChannelDirectoryForAdmin: vi.fn(),
    getServerRootChannelsByIds: vi.fn(),
    reorderChannels: vi.fn(),
  },
  communityBotFollow: {
    listFollowingBotsForServer: vi.fn(),
  },
  communityThread: {
    countUnarchivedForumPosts: vi.fn(),
  },
  communityGroupDm: {
    listGroupDMs: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "servers-cc-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_cc" })

describe("community/servers categories and channels routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "human_1" }))
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMember.getMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityMember.listMemberUserIds.mockResolvedValue(["human_1"])
  })

  it("handles category list, create, static reorder precedence, update, and non-empty delete guard", async () => {
    q.communityCategory.listServerCategoryRows.mockResolvedValueOnce([
      { id: "cat_1", serverId: "srv_1", name: "General", position: 0, private: 0, creatorId: null },
    ])
    const listRes = await req.human("GET", "/api/community/servers/srv_1/categories")
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({
      categories: [
        { id: "cat_1", serverId: "srv_1", name: "General", position: 0, private: false, creatorId: null },
      ],
    })

    q.communityCategory.createCategory.mockResolvedValueOnce({
      id: "cat_2",
      serverId: "srv_1",
      name: "Ops",
      position: 1,
      private: 1,
      creatorId: "human_1",
    })
    expect((await req.human("POST", "/api/community/servers/srv_1/categories", { body: { name: "Ops", private: true } })).status).toBe(201)

    q.communityCategory.getCategoriesByIds.mockResolvedValueOnce([
      { id: "cat_2", serverId: "srv_1" },
      { id: "cat_1", serverId: "srv_1" },
    ])
    q.communityCategory.reorderCategories.mockResolvedValueOnce([
      { id: "cat_2", position: 0 },
      { id: "cat_1", position: 1 },
    ])
    expect(
      (await req.human("PATCH", "/api/community/servers/srv_1/categories/reorder", { body: { categoryIds: ["cat_2", "cat_1"] } })).status,
    ).toBe(200)

    q.communityCategory.getCategory.mockResolvedValueOnce({ id: "cat_2", serverId: "srv_1" })
    q.communityCategory.updateCategory.mockResolvedValueOnce({ id: "cat_2", name: "Operations" })
    expect(
      (await req.human("PATCH", "/api/community/servers/srv_1/categories/cat_2", { body: { name: "Operations" } })).status,
    ).toBe(200)

    q.communityCategory.getCategory.mockResolvedValueOnce({ id: "cat_2", serverId: "srv_1" })
    q.communityCategory.hasChannels.mockResolvedValueOnce(true)
    expect((await req.human("DELETE", "/api/community/servers/srv_1/categories/cat_2")).status).toBe(409)

    q.communityCategory.getCategory.mockResolvedValueOnce({ id: "cat_2", serverId: "srv_1" })
    q.communityCategory.hasChannels.mockResolvedValueOnce(false)
    q.communityCategory.deleteCategory.mockResolvedValueOnce({ id: "cat_2" })
    expect((await req.human("DELETE", "/api/community/servers/srv_1/categories/cat_2")).status).toBe(204)
  })

  it("serves channels, admin directory, channel reorder boundary check, following-bots, and forum-counts", async () => {
    q.communityChannel.listServerChannelsForViewer.mockResolvedValue([
      {
        id: "ch_1",
        serverId: "srv_1",
        categoryId: null,
        name: "tasks",
        type: "forum",
        topic: "",
        position: 0,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: null,
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        archived: 0,
        lastMessageAt: null,
        messageCount: 0,
        tags: "[]",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ])
    expect((await req.human("GET", "/api/community/servers/srv_1/channels")).status).toBe(200)

    q.communityGroupDm.listGroupDMs.mockResolvedValueOnce([])
    expect((await req.bot("GET", "/api/community/servers/resolve/channels?server=.group")).status).toBe(200)
    expect((await req.bot("GET", "/api/community/servers/srv_1/channels/admin")).status).toBe(403)

    q.communityChannel.listServerChannelDirectoryForAdmin.mockResolvedValueOnce([{ id: "ch_1" }])
    expect((await req.human("GET", "/api/community/servers/srv_1/channels/admin")).status).toBe(200)

    q.communityChannel.getServerRootChannelsByIds.mockResolvedValueOnce([{ id: "ch_1", categoryId: "cat_pub" }])
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([
      { id: "cat_pub", private: 0 },
      { id: "cat_priv", private: 1 },
    ])
    const crossBoundary = await req.human("PATCH", "/api/community/servers/srv_1/channels/reorder", {
      body: { channelIds: ["ch_1"], move: { channelId: "ch_1", categoryId: "cat_priv" } },
    })
    expect(crossBoundary.status).toBe(400)

    q.communityBotFollow.listFollowingBotsForServer.mockResolvedValueOnce([
      {
        channelId: "ch_1",
        id: "bot_1",
        name: "Helper",
        discriminator: "0001",
        image: null,
        avatarVersion: 0,
        followUpdatedAt: "2026-01-01T00:00:00.000Z",
      },
    ])
    const botsRes = await req.human("GET", "/api/community/servers/srv_1/following-bots")
    expect(botsRes.status).toBe(200)
    expect(q.communityBotFollow.listFollowingBotsForServer).toHaveBeenCalledWith({ kind: "read-db" }, "srv_1", "human_1")
    await expect(botsRes.json()).resolves.toEqual({
      channels: {
        ch_1: [
          {
            id: "bot_1",
            name: "Helper",
            discriminator: "0001",
            avatar: null,
            lastActivityAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    })

    q.communityThread.countUnarchivedForumPosts.mockResolvedValueOnce({ ch_1: 3 })
    const countsRes = await req.human("GET", "/api/community/servers/srv_1/forum-counts")
    expect(countsRes.status).toBe(200)
    await expect(countsRes.json()).resolves.toEqual({ serverId: "srv_1", counts: { ch_1: 3 } })
  })
})
