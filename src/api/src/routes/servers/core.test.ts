import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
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
  communityServer: {
    listUserServers: vi.fn(),
    listUnreadMentionSources: vi.fn(),
    createServer: vi.fn(),
    getServer: vi.fn(),
    updateServer: vi.fn(),
    resolveServerByNameForMember: vi.fn(),
    transferServerOwnership: vi.fn(),
  },
  communityChannel: {
    listVisibleTopLevelChannelsForUser: vi.fn(),
  },
  communityInbox: {
    listEligibleUnreadChannels: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    listMemberUserIds: vi.fn(),
    listOwnerBotsInServer: vi.fn(),
    removeMemberAndOwnerBots: vi.fn(),
  },
  communityDeleteMedia: {
    deleteServerWithMedia: vi.fn(),
  },
  communityNotificationSetting: {
    advanceReadStateRevisionsForServerDefaultNotificationChange: vi.fn(),
  },
  reliability: {
    claimIdempotencyKey: vi.fn(),
    completeIdempotencyKey: vi.fn(),
  },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "servers-core-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_core" })

describe("community/servers core routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "human_1" }))
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMember.listMemberUserIds.mockResolvedValue(["human_1"])
    q.communityMember.listOwnerBotsInServer.mockResolvedValue([])
  })

  it("lists servers with unread and mention sources for humans and lean list for bots", async () => {
    q.communityServer.listUserServers.mockResolvedValue([
      { id: "srv_1", name: "studio", discriminator: "0042", role: "owner", icon: "server-icon/srv_1/k1" },
    ])
    q.communityChannel.listVisibleTopLevelChannelsForUser.mockResolvedValue([{ id: "ch_1", serverId: "srv_1" }])
    q.communityServer.listUnreadMentionSources.mockResolvedValue([{ serverId: "srv_1", channelId: "ch_1", count: 2, lastSeq: 9 }])
    q.communityInbox.listEligibleUnreadChannels.mockResolvedValue([{ serverId: "srv_1", channelId: "ch_1", lastUnreadSeq: 9 }])

    const humanRes = await req.human("GET", "/api/community/servers")
    expect(humanRes.status).toBe(200)
    const humanJson = (await humanRes.json()) as { servers: Array<Record<string, unknown>> }
    expect(humanJson.servers[0]).toMatchObject({
      id: "srv_1",
      unread: true,
      unreadSources: [{ channelId: "ch_1", lastUnreadSeq: 9 }],
      mentionSources: [{ channelId: "ch_1", count: 2, lastSeq: 9 }],
    })

    const botRes = await req.bot("GET", "/api/community/servers")
    expect(botRes.status).toBe(200)
    const botJson = (await botRes.json()) as { servers: Array<Record<string, unknown>> }
    expect(botJson.servers[0]?.unread).toBeUndefined()
  })

  it("creates servers with idempotency, rejects bots, and updates server policies", async () => {
    const botDenied = await req.bot("POST", "/api/community/servers", { body: { name: "studio" } })
    expect(botDenied.status).toBe(403)

    q.reliability.claimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    q.communityServer.createServer.mockResolvedValueOnce({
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
    const createdRes = await req.human("POST", "/api/community/servers", {
      headers: { "Idempotency-Key": "create-srv-1" },
      body: { name: "Studio" },
    })
    expect(createdRes.status).toBe(201)
    expect(q.reliability.completeIdempotencyKey).toHaveBeenCalledOnce()

    const limitedRes = await req.human("POST", "/api/community/servers", {
      body: { name: "SpamServer" },
      env: makeApiEnv(SECRET, { wsFetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 180 })) }),
    })
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("180")
    expect(q.communityServer.createServer).toHaveBeenCalledOnce()

    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_new", ownerId: "human_1", defaultNotificationLevel: "all" })
    q.communityServer.updateServer.mockResolvedValueOnce({ id: "srv_new", defaultNotificationLevel: "mentions" })
    q.communityNotificationSetting.advanceReadStateRevisionsForServerDefaultNotificationChange.mockResolvedValueOnce([{ userId: "human_1", revision: 4 }])

    const patchRes = await req.human("PATCH", "/api/community/servers/srv_new", {
      body: { defaultNotificationLevel: "mentions" },
    })
    expect(patchRes.status).toBe(200)
    expect(q.communityNotificationSetting.advanceReadStateRevisionsForServerDefaultNotificationChange).toHaveBeenCalledOnce()
  })

  it("fails closed on DELETE without ExecutionContext and cleans up owned icon when ExecutionContext is present", async () => {
    q.communityMember.getMember.mockResolvedValue({ id: "mem_1", userId: "human_1", role: "owner" })

    const noCtxRes = await req.human("DELETE", "/api/community/servers/srv_1")
    expect(noCtxRes.status).toBe(500)
    expect(q.communityDeleteMedia.deleteServerWithMedia).not.toHaveBeenCalled()

    const r2Delete = vi.fn(async () => undefined)
    const waitUntil = vi.fn()
    q.communityDeleteMedia.deleteServerWithMedia.mockResolvedValueOnce({
      deleted: true,
      iconKey: "server-icon/srv_1/icon-1",
      readStateRevisions: [],
    })
    const okRes = await req.human("DELETE", "/api/community/servers/srv_1", {
      env: makeApiEnv(SECRET, { overrides: { COMMUNITY_MEDIA: { delete: r2Delete } as unknown as R2Bucket } }),
      execCtx: { waitUntil, passThroughOnException: () => undefined } as unknown as ExecutionContext,
    })
    expect(okRes.status).toBe(204)
    expect(waitUntil).toHaveBeenCalled()
    expect(r2Delete).toHaveBeenCalledWith(["server-icon/srv_1/icon-1"])
  })

  it("supports bot handle leave, owner leave denial, and ownership transfer", async () => {
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([{ id: "srv_1" }])
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_b", userId: "bot_1", role: "member" })
    q.communityMember.removeMemberAndOwnerBots.mockResolvedValueOnce({ removedBotFollows: [] })

    expect((await req.bot("POST", "/api/community/servers/resolve/leave?server=studio%230042")).status).toBe(204)

    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    expect((await req.human("POST", "/api/community/servers/srv_1/leave")).status).toBe(400)

    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "human_1" })
    q.communityServer.transferServerOwnership.mockResolvedValueOnce({
      ok: true,
      server: { id: "srv_1", ownerId: "human_2" },
      oldOwnerMember: { id: "mem_1", userId: "human_1", role: "admin" },
      newOwnerMember: { id: "mem_2", userId: "human_2", role: "owner" },
    })
    const transferRes = await req.human("POST", "/api/community/servers/srv_1/transfer-ownership", {
      body: { targetUserId: "human_2" },
    })
    expect(transferRes.status).toBe(200)
    await expect(transferRes.json()).resolves.toMatchObject({ server: { id: "srv_1", ownerId: "human_2" } })
  })
})
