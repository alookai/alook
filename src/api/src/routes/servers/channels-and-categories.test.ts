import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetMember = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockListServerCategoryRows = vi.fn()
const mockCreateCategory = vi.fn()
const mockGetCategory = vi.fn()
const mockUpdateCategory = vi.fn()
const mockHasChannels = vi.fn()
const mockDeleteCategory = vi.fn()
const mockGetCategoriesByIds = vi.fn()
const mockReorderCategories = vi.fn()
const mockListCategoriesByServer = vi.fn()
const mockListServerChannelsForViewer = vi.fn()
const mockListServerChannelDirectoryForAdmin = vi.fn()
const mockGetServerRootChannelsByIds = vi.fn()
const mockReorderChannels = vi.fn()
const mockListFollowingBotsForServer = vi.fn()
const mockCountUnarchivedForumPosts = vi.fn()
const mockListGroupDMs = vi.fn()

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
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
      },
      communityCategory: {
        ...actual.queries.communityCategory,
        listServerCategoryRows: (...args: unknown[]) => mockListServerCategoryRows(...args),
        createCategory: (...args: unknown[]) => mockCreateCategory(...args),
        getCategory: (...args: unknown[]) => mockGetCategory(...args),
        updateCategory: (...args: unknown[]) => mockUpdateCategory(...args),
        hasChannels: (...args: unknown[]) => mockHasChannels(...args),
        deleteCategory: (...args: unknown[]) => mockDeleteCategory(...args),
        getCategoriesByIds: (...args: unknown[]) => mockGetCategoriesByIds(...args),
        reorderCategories: (...args: unknown[]) => mockReorderCategories(...args),
        listCategoriesByServer: (...args: unknown[]) => mockListCategoriesByServer(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listServerChannelsForViewer: (...args: unknown[]) =>
          mockListServerChannelsForViewer(...args),
        listServerChannelDirectoryForAdmin: (...args: unknown[]) =>
          mockListServerChannelDirectoryForAdmin(...args),
        getServerRootChannelsByIds: (...args: unknown[]) => mockGetServerRootChannelsByIds(...args),
        reorderChannels: (...args: unknown[]) => mockReorderChannels(...args),
      },
      communityBotFollow: {
        ...actual.queries.communityBotFollow,
        listFollowingBotsForServer: (...args: unknown[]) => mockListFollowingBotsForServer(...args),
      },
      communityThread: {
        ...actual.queries.communityThread,
        countUnarchivedForumPosts: (...args: unknown[]) => mockCountUnarchivedForumPosts(...args),
      },
      communityGroupDm: {
        ...actual.queries.communityGroupDm,
        listGroupDMs: (...args: unknown[]) => mockListGroupDMs(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "servers-cc-secret"

function makeCookie(token = "tok_cc"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ sent: 1 })) } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/servers categories and channels routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "human_1",
      email: "human@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "human_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })
    mockListMemberUserIds.mockResolvedValue(["human_1"])
  })

  it("handles category list, create, static reorder precedence, update, and non-empty delete guard", async () => {
    mockListServerCategoryRows.mockResolvedValueOnce([
      { id: "cat_1", serverId: "srv_1", name: "General", position: 0, private: 0, creatorId: null },
    ])
    const listRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/categories",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({
      categories: [
        { id: "cat_1", serverId: "srv_1", name: "General", position: 0, private: false, creatorId: null },
      ],
    })

    mockCreateCategory.mockResolvedValueOnce({
      id: "cat_2",
      serverId: "srv_1",
      name: "Ops",
      position: 1,
      private: 1,
      creatorId: "human_1",
    })
    const createRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/categories",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Ops", private: true }),
      },
      makeEnv(),
    )
    expect(createRes.status).toBe(201)

    mockGetCategoriesByIds.mockResolvedValueOnce([
      { id: "cat_2", serverId: "srv_1" },
      { id: "cat_1", serverId: "srv_1" },
    ])
    mockReorderCategories.mockResolvedValueOnce([
      { id: "cat_2", position: 0 },
      { id: "cat_1", position: 1 },
    ])
    const reorderRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/categories/reorder",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ categoryIds: ["cat_2", "cat_1"] }),
      },
      makeEnv(),
    )
    expect(reorderRes.status).toBe(200)

    mockGetCategory.mockResolvedValueOnce({ id: "cat_2", serverId: "srv_1" })
    mockUpdateCategory.mockResolvedValueOnce({ id: "cat_2", name: "Operations" })
    const patchRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/categories/cat_2",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Operations" }),
      },
      makeEnv(),
    )
    expect(patchRes.status).toBe(200)

    mockGetCategory.mockResolvedValueOnce({ id: "cat_2", serverId: "srv_1" })
    mockHasChannels.mockResolvedValueOnce(true)
    const blockedDelete = await app.request(
      "https://alook.ai/api/community/servers/srv_1/categories/cat_2",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(blockedDelete.status).toBe(409)

    mockGetCategory.mockResolvedValueOnce({ id: "cat_2", serverId: "srv_1" })
    mockHasChannels.mockResolvedValueOnce(false)
    mockDeleteCategory.mockResolvedValueOnce({ id: "cat_2" })
    const okDelete = await app.request(
      "https://alook.ai/api/community/servers/srv_1/categories/cat_2",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(okDelete.status).toBe(204)
  })

  it("serves channels, admin directory, channel reorder boundary check, following-bots, and forum-counts", async () => {
    mockListServerChannelsForViewer.mockResolvedValue([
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
    const chRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/channels",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(chRes.status).toBe(200)

    mockListGroupDMs.mockResolvedValueOnce([])
    const botGroupRes = await app.request(
      "https://alook.ai/api/community/servers/resolve/channels?server=.group",
      { headers: { Authorization: "Bearer crk_bot" } },
      makeEnv(),
    )
    expect(botGroupRes.status).toBe(200)

    const botAdminDenied = await app.request(
      "https://alook.ai/api/community/servers/srv_1/channels/admin",
      { headers: { Authorization: "Bearer crk_bot" } },
      makeEnv(),
    )
    expect(botAdminDenied.status).toBe(403)

    mockListServerChannelDirectoryForAdmin.mockResolvedValueOnce([{ id: "ch_1" }])
    const adminRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/channels/admin",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(adminRes.status).toBe(200)

    mockGetServerRootChannelsByIds.mockResolvedValueOnce([{ id: "ch_1", categoryId: "cat_pub" }])
    mockListCategoriesByServer.mockResolvedValueOnce([
      { id: "cat_pub", private: 0 },
      { id: "cat_priv", private: 1 },
    ])
    const crossBoundary = await app.request(
      "https://alook.ai/api/community/servers/srv_1/channels/reorder",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          channelIds: ["ch_1"],
          move: { channelId: "ch_1", categoryId: "cat_priv" },
        }),
      },
      makeEnv(),
    )
    expect(crossBoundary.status).toBe(400)

    mockListFollowingBotsForServer.mockResolvedValueOnce([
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
    const botsRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/following-bots",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(botsRes.status).toBe(200)
    expect(mockListFollowingBotsForServer).toHaveBeenCalledWith(
      { kind: "read-db" },
      "srv_1",
      "human_1",
    )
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

    mockCountUnarchivedForumPosts.mockResolvedValueOnce({ ch_1: 3 })
    const countsRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/forum-counts",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(countsRes.status).toBe(200)
    await expect(countsRes.json()).resolves.toEqual({ serverId: "srv_1", counts: { ch_1: 3 } })
  })
})
