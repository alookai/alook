import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockListUserServers = vi.fn()
const mockListVisibleTopLevelChannelsForUser = vi.fn()
const mockListUnreadMentionSources = vi.fn()
const mockListEligibleUnreadChannels = vi.fn()
const mockCreateServer = vi.fn()
const mockGetServer = vi.fn()
const mockUpdateServer = vi.fn()
const mockGetMember = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockDeleteServerWithMedia = vi.fn()
const mockAdvanceReadStateRevisions = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockListOwnerBotsInServer = vi.fn()
const mockRemoveMemberAndOwnerBots = vi.fn()
const mockTransferServerOwnership = vi.fn()
const mockClaimIdempotencyKey = vi.fn()
const mockCompleteIdempotencyKey = vi.fn()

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
      communityServer: {
        ...actual.queries.communityServer,
        listUserServers: (...args: unknown[]) => mockListUserServers(...args),
        listUnreadMentionSources: (...args: unknown[]) => mockListUnreadMentionSources(...args),
        createServer: (...args: unknown[]) => mockCreateServer(...args),
        getServer: (...args: unknown[]) => mockGetServer(...args),
        updateServer: (...args: unknown[]) => mockUpdateServer(...args),
        resolveServerByNameForMember: (...args: unknown[]) =>
          mockResolveServerByNameForMember(...args),
        transferServerOwnership: (...args: unknown[]) => mockTransferServerOwnership(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listVisibleTopLevelChannelsForUser: (...args: unknown[]) =>
          mockListVisibleTopLevelChannelsForUser(...args),
      },
      communityInbox: {
        ...actual.queries.communityInbox,
        listEligibleUnreadChannels: (...args: unknown[]) => mockListEligibleUnreadChannels(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
        listOwnerBotsInServer: (...args: unknown[]) => mockListOwnerBotsInServer(...args),
        removeMemberAndOwnerBots: (...args: unknown[]) => mockRemoveMemberAndOwnerBots(...args),
      },
      communityDeleteMedia: {
        ...actual.queries.communityDeleteMedia,
        deleteServerWithMedia: (...args: unknown[]) => mockDeleteServerWithMedia(...args),
      },
      communityNotificationSetting: {
        ...actual.queries.communityNotificationSetting,
        advanceReadStateRevisionsForServerDefaultNotificationChange: (...args: unknown[]) =>
          mockAdvanceReadStateRevisions(...args),
      },
      reliability: {
        ...actual.queries.reliability,
        claimIdempotencyKey: (...args: unknown[]) => mockClaimIdempotencyKey(...args),
        completeIdempotencyKey: (...args: unknown[]) => mockCompleteIdempotencyKey(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "servers-core-secret"

function makeCookie(token = "tok_core"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { delete: vi.fn(async () => undefined) } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch: vi.fn(async (url: string) =>
        url.includes("/rate-limit/check")
          ? Response.json({ allowed: true })
          : Response.json({ sent: 1 }),
      ),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
    ...overrides,
  } as ApiEnv
}

describe("community/servers core routes", () => {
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
    mockListMemberUserIds.mockResolvedValue(["human_1"])
    mockListOwnerBotsInServer.mockResolvedValue([])
  })

  it("lists servers with unread and mention sources for humans and lean list for bots", async () => {
    mockListUserServers.mockResolvedValue([
      { id: "srv_1", name: "studio", discriminator: "0042", role: "owner", icon: "server-icon/srv_1/k1" },
    ])
    mockListVisibleTopLevelChannelsForUser.mockResolvedValue([{ id: "ch_1", serverId: "srv_1" }])
    mockListUnreadMentionSources.mockResolvedValue([
      { serverId: "srv_1", channelId: "ch_1", count: 2, lastSeq: 9 },
    ])
    mockListEligibleUnreadChannels.mockResolvedValue([
      { serverId: "srv_1", channelId: "ch_1", lastUnreadSeq: 9 },
    ])

    const humanRes = await app.request(
      "https://alook.ai/api/community/servers",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(humanRes.status).toBe(200)
    const humanJson = (await humanRes.json()) as { servers: Array<Record<string, unknown>> }
    expect(humanJson.servers[0]).toMatchObject({
      id: "srv_1",
      unread: true,
      unreadSources: [{ channelId: "ch_1", lastUnreadSeq: 9 }],
      mentionSources: [{ channelId: "ch_1", count: 2, lastSeq: 9 }],
    })

    const botRes = await app.request(
      "https://alook.ai/api/community/servers",
      { headers: { Authorization: "Bearer crk_bot" } },
      makeEnv(),
    )
    expect(botRes.status).toBe(200)
    const botJson = (await botRes.json()) as { servers: Array<Record<string, unknown>> }
    expect(botJson.servers[0]?.unread).toBeUndefined()
  })

  it("creates servers with idempotency, rejects bots, and updates server policies", async () => {
    const botDenied = await app.request(
      "https://alook.ai/api/community/servers",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "studio" }),
      },
      makeEnv(),
    )
    expect(botDenied.status).toBe(403)

    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    mockCreateServer.mockResolvedValueOnce({
      server: { id: "srv_new", name: "studio", discriminator: "0042" },
      ownerMember: {
        id: "mem_1",
        userId: "human_1",
        userName: "Alice",
        userDiscriminator: "0001",
        userImage: null,
        userAvatarVersion: 0,
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    })
    const createdRes = await app.request(
      "https://alook.ai/api/community/servers",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
          "Idempotency-Key": "create-srv-1",
        },
        body: JSON.stringify({ name: "Studio" }),
      },
      makeEnv(),
    )
    expect(createdRes.status).toBe(201)
    expect(mockCompleteIdempotencyKey).toHaveBeenCalledOnce()

    const limitedRes = await app.request(
      "https://alook.ai/api/community/servers",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "SpamServer" }),
      },
      makeEnv({
        WS_DO_WORKER: {
          fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 180 })),
        } as unknown as Fetcher,
      }),
    )
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("180")
    expect(mockCreateServer).toHaveBeenCalledOnce()

    mockGetMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    mockGetServer.mockResolvedValueOnce({
      id: "srv_new",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
    })
    mockUpdateServer.mockResolvedValueOnce({
      id: "srv_new",
      defaultNotificationLevel: "mentions",
    })
    mockAdvanceReadStateRevisions.mockResolvedValueOnce([{ userId: "human_1", revision: 4 }])

    const patchRes = await app.request(
      "https://alook.ai/api/community/servers/srv_new",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ defaultNotificationLevel: "mentions" }),
      },
      makeEnv(),
    )
    expect(patchRes.status).toBe(200)
    expect(mockAdvanceReadStateRevisions).toHaveBeenCalledOnce()
  })

  it("fails closed on DELETE without ExecutionContext and cleans up owned icon when ExecutionContext is present", async () => {
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })

    const noCtxRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(noCtxRes.status).toBe(500)
    expect(mockDeleteServerWithMedia).not.toHaveBeenCalled()

    const r2Delete = vi.fn(async () => undefined)
    const waitUntil = vi.fn()
    mockDeleteServerWithMedia.mockResolvedValueOnce({
      deleted: true,
      iconKey: "server-icon/srv_1/icon-1",
      readStateRevisions: [],
    })
    const okRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv({ COMMUNITY_MEDIA: { delete: r2Delete } as unknown as R2Bucket }),
      { waitUntil, passThroughOnException: () => undefined } as unknown as ExecutionContext,
    )
    expect(okRes.status).toBe(204)
    expect(waitUntil).toHaveBeenCalled()
    expect(r2Delete).toHaveBeenCalledWith(["server-icon/srv_1/icon-1"])
  })

  it("supports bot handle leave, owner leave denial, and ownership transfer", async () => {
    mockResolveServerByNameForMember.mockResolvedValueOnce([{ id: "srv_1" }])
    mockGetMember.mockResolvedValueOnce({ id: "mem_b", userId: "bot_1", role: "member" })
    mockRemoveMemberAndOwnerBots.mockResolvedValueOnce({ removedBotFollows: [] })

    const botLeave = await app.request(
      "https://alook.ai/api/community/servers/resolve/leave?server=studio%230042",
      { method: "POST", headers: { Authorization: "Bearer crk_bot" } },
      makeEnv(),
    )
    expect(botLeave.status).toBe(204)

    mockGetMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    const ownerLeave = await app.request(
      "https://alook.ai/api/community/servers/srv_1/leave",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(ownerLeave.status).toBe(400)

    mockGetMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    mockGetServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "human_1" })
    mockTransferServerOwnership.mockResolvedValueOnce({
      ok: true,
      server: { id: "srv_1", ownerId: "human_2" },
      oldOwnerMember: { id: "mem_1", userId: "human_1", role: "admin" },
      newOwnerMember: { id: "mem_2", userId: "human_2", role: "owner" },
    })
    const transferRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/transfer-ownership",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ targetUserId: "human_2" }),
      },
      makeEnv(),
    )
    expect(transferRes.status).toBe(200)
    await expect(transferRes.json()).resolves.toMatchObject({
      server: { id: "srv_1", ownerId: "human_2" },
    })
  })
})
