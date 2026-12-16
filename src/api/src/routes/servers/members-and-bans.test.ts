import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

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

function makeCookie(token = "tok_mb"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: {
      fetch: vi.fn(async (input: string) =>
        input.includes("/presence/users")
          ? Response.json({ online: ["u_1"], offline: [] })
          : Response.json({ sent: 1 }),
      ),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/servers members and bans routes", () => {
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

    const listRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/members",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { members: Array<{ userId: string; isBot?: boolean }> }
    expect(listBody.members[0]?.isBot).toBe(true)
    expect(listBody.members[1]?.isBot).toBeUndefined()

    mockSearchMembers.mockResolvedValueOnce({
      members: [
        {
          id: "mem_2",
          userId: "u_2",
          role: "member",
          userName: "Bob",
          userImage: null,
          userAvatarVersion: 0,
          discriminator: "0002",
          statusEmoji: null,
          statusText: null,
        },
      ],
      hasMore: false,
    })
    const searchRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/members/search?q=bo",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(searchRes.status).toBe(200)

    mockGetUserInternal.mockResolvedValueOnce({ id: "bot_1", isBot: true, deletedAt: null })
    mockResolveServerByNameForMember.mockResolvedValueOnce([{ id: "srv_1" }])
    mockListMembersPaginated.mockResolvedValueOnce({
      members: [
        {
          id: "mem_1",
          userId: "u_1",
          role: "owner",
          userName: "Alice",
          discriminator: "0001",
          statusEmoji: null,
          statusText: null,
        },
      ],
      hasMore: false,
    })
    const botList = await app.request(
      "https://alook.ai/api/community/servers/resolve/members?server=studio%230042",
      { headers: { Authorization: "Bearer crk_bot" } },
      makeEnv(),
    )
    expect(botList.status).toBe(200)
    await expect(botList.json()).resolves.toMatchObject({
      members: [{ handle: "Alice#0001", role: "owner", online: true }],
    })

    mockGetBotOwnedBy.mockResolvedValueOnce({
      id: "bot_own",
      name: "MyBot",
      discriminator: "0001",
      image: null,
      avatarVersion: 0,
    })
    mockFindBannedUserIdInServer.mockResolvedValueOnce(null)
    mockAddMember.mockResolvedValueOnce({
      id: "mem_new",
      userId: "bot_own",
      role: "member",
      joinedAt: "2026-01-01T00:00:00.000Z",
    })
    mockIsBotOnline.mockResolvedValueOnce(true)
    const addRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/members",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: "bot_own" }),
      },
      makeEnv(),
    )
    expect(addRes.status).toBe(201)
  })

  it("handles member role update, member kick, and server ban lifecycle", async () => {
    mockGetMemberById.mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    mockUpdateRole.mockResolvedValueOnce({ id: "mem_2", role: "admin" })
    const roleRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/members/mem_2",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "admin" }),
      },
      makeEnv(),
    )
    expect(roleRes.status).toBe(200)

    mockGetMemberById.mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    mockRemoveMemberAndOwnerBots.mockResolvedValueOnce({ removedBotFollows: [] })
    const kickRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/members/mem_2",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(kickRes.status).toBe(204)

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
    const listBans = await app.request(
      "https://alook.ai/api/community/servers/srv_1/bans",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(listBans.status).toBe(200)

    mockGetMember
      .mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
      .mockResolvedValueOnce({ id: "mem_2", userId: "u_2", role: "member" })
    mockBanUserFromServer.mockResolvedValueOnce({
      wasMember: true,
      removedBotFollows: [],
      ban: {
        userId: "u_2",
        reason: "spam",
        bannedBy: "human_1",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    })
    const banRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/bans",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: "u_2", reason: "spam" }),
      },
      makeEnv(),
    )
    expect(banRes.status).toBe(201)

    mockUnbanUserFromServer.mockResolvedValueOnce({ userId: "u_2" })
    const unbanRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/bans/u_2",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(unbanRes.status).toBe(204)
  })
})
