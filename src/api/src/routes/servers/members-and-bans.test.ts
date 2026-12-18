import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeRunnerKeyAuth,
} from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetMember = vi.fn()
const mockGetMemberById = vi.fn()
const mockUpdateRole = vi.fn()
const mockListMembersPaginated = vi.fn()
const mockCountMembers = vi.fn()
const mockSearchMembers = vi.fn()
const mockAddMember = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockListOwnerBotsInServer = vi.fn()
const mockRemoveMemberAndOwnerBots = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockIsBotOnline = vi.fn()
const mockFindBannedUserIdInServer = vi.fn()
const mockListServerBans = vi.fn()
const mockBanUserFromServer = vi.fn()
const mockUnbanUserFromServer = vi.fn()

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
        isBotOnline: (...args: unknown[]) => mockIsBotOnline(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        getMemberById: (...args: unknown[]) => mockGetMemberById(...args),
        updateRole: (...args: unknown[]) => mockUpdateRole(...args),
        listMembersPaginated: (...args: unknown[]) => mockListMembersPaginated(...args),
        countMembers: (...args: unknown[]) => mockCountMembers(...args),
        searchMembers: (...args: unknown[]) => mockSearchMembers(...args),
        addMember: (...args: unknown[]) => mockAddMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
        listOwnerBotsInServer: (...args: unknown[]) => mockListOwnerBotsInServer(...args),
        removeMemberAndOwnerBots: (...args: unknown[]) => mockRemoveMemberAndOwnerBots(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        resolveServerByNameForMember: (...args: unknown[]) =>
          mockResolveServerByNameForMember(...args),
      },
      communityBan: {
        ...actual.queries.communityBan,
        findBannedUserIdInServer: (...args: unknown[]) => mockFindBannedUserIdInServer(...args),
        listServerBans: (...args: unknown[]) => mockListServerBans(...args),
        banUserFromServer: (...args: unknown[]) => mockBanUserFromServer(...args),
        unbanUserFromServer: (...args: unknown[]) => mockUnbanUserFromServer(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "servers-mb-secret"
const req = createRouteRequester(app, SECRET, {
  token: "tok_mb",
  makeEnv: () =>
    makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        return url.includes("/presence/users")
          ? Response.json({ online: ["u_1"], offline: [] })
          : Response.json({ sent: 1 })
      }),
    }),
})

describe("community/servers members and bans routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "human_1" }))
    mockGetUserInternal.mockResolvedValue({
      id: "u_2",
      name: "Bob",
      discriminator: "0002",
      image: null,
      avatarVersion: 0,
      isBot: false,
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })
    mockListMemberUserIds.mockResolvedValue(["human_1"])
    mockListOwnerBotsInServer.mockResolvedValue([])
  })

  it("serves human member pagination with owner-scoped bot gating, search, bot list, and add-bot", async () => {
    mockListMembersPaginated.mockResolvedValueOnce({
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
    mockCountMembers.mockResolvedValueOnce(2)

    const listRes = await req.human("GET", "/api/community/servers/srv_1/members")
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { members: Array<{ userId: string; isBot?: boolean }> }
    expect(listBody.members[0]?.isBot).toBe(true)
    expect(listBody.members[1]?.isBot).toBeUndefined()

    mockSearchMembers.mockResolvedValueOnce({
      members: [
        { id: "mem_2", userId: "u_2", role: "member", userName: "Bob", userImage: null, userAvatarVersion: 0, discriminator: "0002", statusEmoji: null, statusText: null },
      ],
      hasMore: false,
    })
    expect((await req.human("GET", "/api/community/servers/srv_1/members/search?q=bo")).status).toBe(200)

    mockGetUserInternal.mockResolvedValueOnce({ id: "bot_1", isBot: true, deletedAt: null })
    mockResolveServerByNameForMember.mockResolvedValueOnce([{ id: "srv_1" }])
    mockListMembersPaginated.mockResolvedValueOnce({
      members: [{ id: "mem_1", userId: "u_1", role: "owner", userName: "Alice", discriminator: "0001", statusEmoji: null, statusText: null }],
      hasMore: false,
    })
    const botList = await req.bot("GET", "/api/community/servers/resolve/members?server=studio%230042")
    expect(botList.status).toBe(200)
    await expect(botList.json()).resolves.toMatchObject({
      members: [{ handle: "Alice#0001", role: "owner", online: true }],
    })

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_own", name: "MyBot", discriminator: "0001", image: null, avatarVersion: 0 })
    mockFindBannedUserIdInServer.mockResolvedValueOnce(null)
    mockAddMember.mockResolvedValueOnce({ id: "mem_new", userId: "bot_own", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" })
    mockIsBotOnline.mockResolvedValueOnce(true)
    expect((await req.human("POST", "/api/community/servers/srv_1/members", { body: { userId: "bot_own" } })).status).toBe(201)
  })

  it("handles member role update, member kick, and server ban lifecycle", async () => {
    mockGetMemberById.mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    mockUpdateRole.mockResolvedValueOnce({ id: "mem_2", role: "admin" })
    expect((await req.human("PATCH", "/api/community/servers/srv_1/members/mem_2", { body: { role: "admin" } })).status).toBe(200)

    mockGetMemberById.mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    mockRemoveMemberAndOwnerBots.mockResolvedValueOnce({ removedBotFollows: [] })
    expect((await req.human("DELETE", "/api/community/servers/srv_1/members/mem_2")).status).toBe(204)

    mockListServerBans.mockResolvedValueOnce([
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

    mockGetMember
      .mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
      .mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    mockBanUserFromServer.mockResolvedValueOnce({
      wasMember: true,
      removedBotFollows: [],
      ban: { userId: "u_2", reason: "spam", bannedBy: "human_1", createdAt: "2026-01-01T00:00:00.000Z" },
    })
    expect((await req.human("POST", "/api/community/servers/srv_1/bans", { body: { userId: "u_2", reason: "spam" } })).status).toBe(201)

    mockUnbanUserFromServer.mockResolvedValueOnce({ userId: "u_2" })
    expect((await req.human("DELETE", "/api/community/servers/srv_1/bans/u_2")).status).toBe(204)
  })
})
