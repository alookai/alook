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
    isBotOnline: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    getMemberById: vi.fn(),
    updateRole: vi.fn(),
    listMembersPaginated: vi.fn(),
    countMembers: vi.fn(),
    searchMembers: vi.fn(),
    addMember: vi.fn(),
    listMemberUserIds: vi.fn(),
    listOwnerBotsInServer: vi.fn(),
    removeMemberAndOwnerBots: vi.fn(),
  },
  communityServer: {
    resolveServerByNameForMember: vi.fn(),
  },
  communityBan: {
    findBannedUserIdInServer: vi.fn(),
    listServerBans: vi.fn(),
    banUserFromServer: vi.fn(),
    unbanUserFromServer: vi.fn(),
  },
  communityUserProfile: {
    resolveHiddenBotIds: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "servers-mb-secret"
const wsFetchSpy = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  return url.includes("/presence/users")
    ? Response.json({ online: ["u_1"], offline: [] })
    : Response.json({ sent: 1 })
})
const req = createRouteRequester(app, SECRET, {
  token: "tok_mb",
  makeEnv: () => makeApiEnv(SECRET, { wsFetch: wsFetchSpy }),
})

describe("community/servers members and bans routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "human_1" }))
    q.user.getUserInternal.mockResolvedValue({
      id: "u_2",
      name: "Bob",
      discriminator: "0002",
      image: null,
      avatarVersion: 0,
      isBot: false,
      deletedAt: null,
    })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMember.getMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityMember.listMemberUserIds.mockResolvedValue(["human_1"])
    q.communityMember.listOwnerBotsInServer.mockResolvedValue([])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set())
  })

  it("serves human member pagination with owner-scoped bot gating, search, bot list, and add-bot", async () => {
    q.communityMember.listMembersPaginated.mockResolvedValueOnce({
      members: [
        {
          id: "mem_b1",
          userId: "bot_own",
          role: "member",
          userName: "MyBot",
          userImage: null,
          userAvatarVersion: 0,
          discriminator: "0001",
          statusEmoji: null,
          statusText: null,
          userIsBot: true,
          userOwnerUserId: "human_1",
          ownerHideMyBots: false,
          joinedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "mem_b2",
          userId: "bot_other",
          role: "member",
          userName: "OtherBot",
          userImage: null,
          userAvatarVersion: 0,
          discriminator: "0002",
          statusEmoji: null,
          statusText: null,
          userIsBot: true,
          userOwnerUserId: "human_9",
          ownerHideMyBots: false,
          joinedAt: "2026-01-01T00:00:01.000Z",
        },
      ],
      hasMore: false,
    })
    q.communityMember.countMembers.mockResolvedValueOnce(2)

    const listRes = await req.human("GET", "/api/community/servers/srv_1/members")
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { members: Array<{ userId: string; isBot?: boolean }> }
    expect(listBody.members[0]?.isBot).toBe(true)
    expect(listBody.members[1]?.isBot).toBeUndefined()

    q.communityMember.searchMembers.mockResolvedValueOnce({
      members: [
        { id: "mem_2", userId: "u_2", role: "member", userName: "Bob", userImage: null, userAvatarVersion: 0, discriminator: "0002", statusEmoji: null, statusText: null },
      ],
      hasMore: false,
    })
    expect((await req.human("GET", "/api/community/servers/srv_1/members/search?q=bo")).status).toBe(200)

    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([{ id: "srv_1" }])
    q.communityMember.listMembersPaginated.mockResolvedValueOnce({
      members: [{ id: "mem_1", userId: "u_1", role: "owner", userName: "Alice", discriminator: "0001", statusEmoji: null, statusText: null }],
      hasMore: false,
    })
    const botList = await req.bot("GET", "/api/community/servers/resolve/members?server=studio%230042")
    expect(botList.status).toBe(200)
    await expect(botList.json()).resolves.toMatchObject({
      members: [{ handle: "Alice#0001", role: "owner", online: true }],
    })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_own", name: "MyBot", discriminator: "0001", image: null, avatarVersion: 0 })
    q.communityBan.findBannedUserIdInServer.mockResolvedValueOnce(null)
    q.communityMember.addMember.mockResolvedValueOnce({ id: "mem_new", userId: "bot_own", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" })
    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    expect((await req.human("POST", "/api/community/servers/srv_1/members", { body: { userId: "bot_own" } })).status).toBe(201)
  })

  it("handles member role update, member kick, and server ban lifecycle", async () => {
    wsFetchSpy.mockClear()
    q.communityMember.getMemberById.mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    q.communityMember.updateRole.mockResolvedValueOnce({ id: "mem_2", role: "admin" })
    const roleRes = await req.human("PATCH", "/api/community/servers/srv_1/members/mem_2", {
      body: { role: "admin" },
    })
    expect(roleRes.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const broadcastPayloads = wsFetchSpy.mock.calls
      .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : null))
      .filter(Boolean)
    expect(broadcastPayloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({
            type: "community:member.update",
            serverId: "srv_1",
            memberId: "mem_2",
            userId: "u_2",
            changes: { role: "admin" },
          }),
        }),
      ]),
    )

    q.communityMember.getMemberById.mockResolvedValueOnce({ id: "mem_bot", userId: "bot_1", role: "member" })
    q.user.getUserInternal.mockResolvedValueOnce({ id: "bot_1", isBot: true, ownerUserId: "human_1", deletedAt: null })
    const botPromoteRes = await req.human("PATCH", "/api/community/servers/srv_1/members/mem_bot", {
      body: { role: "admin" },
    })
    expect(botPromoteRes.status).toBe(400)
    await expect(botPromoteRes.json()).resolves.toMatchObject({
      error: { message: "cannot promote a bot to admin" },
    })

    q.communityMember.getMemberById.mockResolvedValueOnce({ id: "mem_hbot", userId: "bot_hidden", role: "member" })
    q.user.getUserInternal.mockResolvedValueOnce({ id: "bot_hidden", isBot: true, ownerUserId: "human_9", deletedAt: null })
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden"]))
    const hiddenPromoteRes = await req.human("PATCH", "/api/community/servers/srv_1/members/mem_hbot", {
      body: { role: "admin" },
    })
    expect(hiddenPromoteRes.status).toBe(400)
    await expect(hiddenPromoteRes.json()).resolves.toMatchObject({
      error: { message: "cannot promote this member to admin" },
    })

    q.communityMember.getMemberById.mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    q.communityMember.removeMemberAndOwnerBots.mockResolvedValueOnce({ removedBotFollows: [] })
    expect((await req.human("DELETE", "/api/community/servers/srv_1/members/mem_2")).status).toBe(204)

    q.communityBan.listServerBans.mockResolvedValueOnce([
      {
        userId: "u_2",
        userName: "Bob",
        userDiscriminator: "0002",
        userImage: null,
        userAvatarVersion: 0,
        userIsBot: false,
        reason: "spam",
        bannedBy: "human_1",
        bannedByName: "Alice",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ])
    expect((await req.human("GET", "/api/community/servers/srv_1/bans")).status).toBe(200)

    q.communityMember.getMember
      .mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
      .mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    q.communityBan.banUserFromServer.mockResolvedValueOnce({
      wasMember: true,
      removedBotFollows: [],
      ban: { userId: "u_2", reason: "spam", bannedBy: "human_1", createdAt: "2026-01-01T00:00:00.000Z" },
    })
    expect((await req.human("POST", "/api/community/servers/srv_1/bans", { body: { userId: "u_2", reason: "spam" } })).status).toBe(201)

    q.communityBan.unbanUserFromServer.mockResolvedValueOnce({ userId: "u_2" })
    expect((await req.human("DELETE", "/api/community/servers/srv_1/bans/u_2")).status).toBe(204)
  })
})
