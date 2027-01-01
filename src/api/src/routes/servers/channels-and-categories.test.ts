import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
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
  communityServer: {
    resolveServerByNameForMember: vi.fn(),
  },
  communityCategory: {
    listServerCategoryRows: vi.fn(),
    countServerCategories: vi.fn(),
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
    q.communityCategory.countServerCategories.mockResolvedValue(0)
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

  it(
    "allows active server-member bots to create categories iff owner is owner/admin and writable",
    async () => {
    const writeDataPoint = vi.fn()
    const env = makeApiEnv(SECRET, { overrides: { ANALYTICS: { writeDataPoint } } })
    const mockMembers = (
      botMember: Record<string, unknown> | null,
      ownerMember: Record<string, unknown> | null,
    ) => {
      q.communityMember.getMember.mockImplementation(async (_db: unknown, _srvId: string, uid: string) => {
        if (uid === "bot_1") return botMember
        if (uid === "human_1") return ownerMember
        return null
      })
    }

    // 1. Owner role + bot is member -> 201 via resolve handle (public & private) + WAE + creatorId = owner
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([
      { id: "srv_1", name: "Lab", discriminator: "0001" },
    ])
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_owner", userId: "human_1", role: "owner" },
    )
    q.communityCategory.createCategory.mockResolvedValueOnce({
      id: "cat_eng",
      serverId: "srv_1",
      name: "Engineering",
      position: 2,
      private: 0,
      creatorId: "human_1",
    })
    const createdByHandle = await req.bot(
      "POST",
      "/api/community/servers/resolve/categories?server=Lab%230001",
      { env, body: { name: "Engineering", private: false } },
    )
    expect(createdByHandle.status).toBe(201)
    await expect(createdByHandle.json()).resolves.toEqual({
      server: "Lab#0001",
      category: {
        id: "cat_eng",
        serverId: "srv_1",
        name: "Engineering",
        position: 2,
        private: false,
        creatorId: "human_1",
      },
    })
    expect(q.communityCategory.createCategory).toHaveBeenCalledWith(expect.anything(), {
      serverId: "srv_1",
      name: "Engineering",
      private: false,
      creatorId: "human_1",
    })
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: expect.arrayContaining(["feature", "category.create", "human_1", "bot_cli", "public"]),
      }),
    )

    // 2. Admin owner + bot is member -> 201 via direct serverId (private category)
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_admin", userId: "human_1", role: "admin" },
    )
    q.communityCategory.createCategory.mockResolvedValueOnce({
      id: "cat_ops",
      serverId: "srv_1",
      name: "Ops",
      position: 3,
      private: 1,
      creatorId: "human_1",
    })
    const createdByAdminBot = await req.bot("POST", "/api/community/servers/srv_1/categories", {
      env,
      body: { name: "Ops", private: true },
    })
    expect(createdByAdminBot.status).toBe(201)

    // 3. Negative: owner is regular member -> 403
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_reg", userId: "human_1", role: "member" },
    )
    expect(
      (await req.bot("POST", "/api/community/servers/srv_1/categories", { body: { name: "Denied" } })).status,
    ).toBe(403)

    // 4. Negative: owner IS owner, but bot itself is NOT a member -> 403 (by id) / 404 (by handle)
    mockMembers(null, { id: "mem_owner", userId: "human_1", role: "owner" })
    expect(
      (await req.bot("POST", "/api/community/servers/srv_1/categories", { body: { name: "NoBot" } })).status,
    ).toBe(403)
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([])
    expect(
      (
        await req.bot("POST", "/api/community/servers/resolve/categories?server=Lab%230001", {
          body: { name: "NoBot" },
        })
      ).status,
    ).toBe(404)

    // 5. Negative: bot set to read_only -> 403 even when owner is owner
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_only" },
      { id: "mem_owner", userId: "human_1", role: "owner" },
    )
    const roRes = await req.bot("POST", "/api/community/servers/srv_1/categories", {
      body: { name: "ReadOnly" },
    })
    expect(roRes.status).toBe(403)
    await expect(roRes.json()).resolves.toMatchObject({ error: expect.stringContaining("read-only") })

    // 6. Validation errors: bad server handle, oversized/non-object JSON, bad private, cap, rate limit, duplicate
    expect(
      (await req.bot("POST", "/api/community/servers/resolve/categories", { body: { name: "X" } })).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/servers/resolve/categories?server=bad", {
          body: { name: "X" },
        })
      ).status,
    ).toBe(400)
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_owner", userId: "human_1", role: "owner" },
    )
    const oversizedCatRes = await req.bot("POST", "/api/community/servers/srv_1/categories", {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(64 * 1024 + 1),
      },
      rawBody: "{}",
    })
    expect(oversizedCatRes.status).toBe(413)
    for (const rawBody of ["{bad", "null", "[]", "123"]) {
      const badBodyRes = await req.bot("POST", "/api/community/servers/srv_1/categories", {
        headers: { "Content-Type": "application/json" },
        rawBody,
      })
      expect(badBodyRes.status).toBe(400)
      await expect(badBodyRes.json()).resolves.toEqual({
        error: "invalid request body",
        code: "invalid_request",
      })
    }
    expect(
      (
        await req.bot("POST", "/api/community/servers/srv_1/categories", {
          body: { name: "BadPriv", private: "yes" },
        })
      ).status,
    ).toBe(400)
    q.communityCategory.countServerCategories.mockResolvedValueOnce(50)
    expect(
      (
        await req.bot("POST", "/api/community/servers/srv_1/categories", {
          body: { name: "OverCap" },
        })
      ).status,
    ).toBe(409)
    const rateLimitedEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
        if (url.pathname === "/rate-limit/check") {
          return Response.json({ allowed: false, retryAfterSec: 42 })
        }
        return Response.json({ ok: true, sent: 1 })
      }),
    })
    q.communityServer.resolveServerByNameForMember.mockClear()
    q.communityMember.getMember.mockClear()
    q.communityCategory.countServerCategories.mockClear()
    const limitedProbeRes = await req.bot(
      "POST",
      "/api/community/servers/resolve/categories?server=probe%230001",
      {
        env: rateLimitedEnv,
        body: { name: "RateLimited" },
      },
    )
    expect(limitedProbeRes.status).toBe(429)
    expect(limitedProbeRes.headers.get("Retry-After")).toBe("42")
    expect(q.communityServer.resolveServerByNameForMember).not.toHaveBeenCalled()
    expect(q.communityMember.getMember).not.toHaveBeenCalled()
    expect(q.communityCategory.countServerCategories).not.toHaveBeenCalled()

    const limitedHumanRes = await req.human("POST", "/api/community/servers/srv_1/categories", {
      env: rateLimitedEnv,
      body: { name: "RateLimitedHuman" },
    })
    expect(limitedHumanRes.status).toBe(429)
    expect(limitedHumanRes.headers.get("Retry-After")).toBe("42")
    expect(q.communityMember.getMember).not.toHaveBeenCalled()

    // Fail-closed: bot without distinct ownerUserId returns 403 before rate limit or D1 lookups
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(
      makeRunnerKeyAuth({ userId: "bot_1", agentId: "bot_1" }),
    )
    const selfOwnedRes = await req.bot("POST", "/api/community/servers/srv_1/categories", {
      env: rateLimitedEnv,
      body: { name: "SelfOwned" },
    })
    expect(selfOwnedRes.status).toBe(403)
    expect(q.communityMember.getMember).not.toHaveBeenCalled()

    q.communityCategory.createCategory.mockRejectedValueOnce(new Error("UNIQUE constraint failed"))
    expect(
      (
        await req.bot("POST", "/api/community/servers/srv_1/categories", {
          body: { name: "Engineering" },
        })
      ).status,
    ).toBe(409)

    // 7. Negative: strictly additive — bot STILL blocked on category rename, delete, reorder, and channel reorder
    const contractHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
    expect(
      (
        await req.bot("PATCH", "/api/community/servers/srv_1/categories/cat_eng", {
          headers: contractHeaders,
          body: { name: "Renamed" },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await req.bot("DELETE", "/api/community/servers/srv_1/categories/cat_eng", {
          headers: contractHeaders,
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await req.bot("PATCH", "/api/community/servers/srv_1/categories/reorder", {
          headers: contractHeaders,
          body: { categoryIds: ["cat_eng"] },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await req.bot("PATCH", "/api/community/servers/srv_1/channels/reorder", {
          headers: contractHeaders,
          body: { channelIds: ["ch_1"] },
        })
      ).status,
    ).toBe(401)
  })
})
