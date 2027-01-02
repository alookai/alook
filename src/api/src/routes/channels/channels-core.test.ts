import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeChannelSurfaceContext,
  makeHumanSession,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockResolveTargetForMember = vi.fn()
const mockCheckRateLimit = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db", select: vi.fn() })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db", select: vi.fn() })),
}))

vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

vi.mock("../../services/resolve-ref", async () => {
  const actual = await vi.importActual<typeof import("../../services/resolve-ref")>(
    "../../services/resolve-ref",
  )
  return {
    ...actual,
    resolveTargetForMember: (...args: unknown[]) => mockResolveTargetForMember(...args),
  }
})

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
  },
  automation: {
    authenticateSdkAccessCode: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
    getUsersByIds: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
  },
  communityServer: {
    getServer: vi.fn(),
    resolveServerByNameForMember: vi.fn(),
  },
  communityCategory: {
    getCategory: vi.fn(),
    listCategoriesByServer: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    getMembersByUserIds: vi.fn(),
    findServerMembersByHandles: vi.fn(),
    findRestrictedBotsForPrivateChannelAdd: vi.fn(),
    listMemberUserIds: vi.fn(),
    listMemberUserIdsPage: vi.fn(),
  },
  communityMembersResolver: {
    getServerPresenceRoster: vi.fn(),
    resolveChannelContentRecipientUserIds: vi.fn(),
  },
  communityDm: {
    getDMPeer: vi.fn(),
  },
  communityFriendship: {
    isBlocked: vi.fn(),
  },
  communityChannel: {
    createChannel: vi.fn(),
    createChannelMember: vi.fn(),
    createChannelMembers: vi.fn(),
    updateChannel: vi.fn(),
    getChannel: vi.fn(),
    getChannelType: vi.fn(),
    isChannelPrivate: vi.fn(),
    resolveChannelAccessContext: vi.fn(),
    countServerChannels: vi.fn(),
    getMessageSurfaceAccessContext: vi.fn(),
    getDirectChildThreadsByIds: vi.fn(),
    getThreadChannelByParentMessage: vi.fn(),
    canUserWriteChannel: vi.fn(async () => true),
    listChannelMemberIds: vi.fn(async () => []),
    filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
  },
  communityBotFollow: {
    listFollowingBotsForParentMessage: vi.fn(),
  },
  communityMessage: {
    getMessage: vi.fn(),
    getIssuedSeq: vi.fn(async () => 0),
    getMessageByAuthorAndNonce: vi.fn(async () => null),
  },
  communityReadState: {
    upsertReadState: vi.fn(),
    markReadToMessageWithRevision: vi.fn(),
    getReadStateRevision: vi.fn(),
  },
  communityThread: {
    listParticipantsForChannels: vi.fn(),
  },
  communityNotificationSetting: {
    advanceReadStateRevisionsForChannelDefaultNotificationChange: vi.fn(),
  },
  communityDeleteMedia: {
    deleteChannelWithMedia: vi.fn(),
  },
  reliability: {
    claimIdempotencyKey: vi.fn(),
    completeIdempotencyKey: vi.fn(),
  },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"
import { resolveBotServerCreateTarget } from "../../services/permissions"

const SECRET = "channels-core-test-secret"

function makeEnv(wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return makeApiEnv(SECRET, {
    wsFetch:
      wsFetch ??
      vi.fn(async (req: string | URL | Request) => {
        const url = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url)
        if (url.pathname === "/presence/server") return Response.json({ online: ["human_1", "human_2"] })
        if (url.pathname === "/presence/users") return Response.json({ online: ["human_1"], offline: ["human_2"] })
        return Response.json({ ok: true, sent: 1 })
      }),
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_ch_core", makeEnv: () => makeEnv() })

function makeWorkThreadSurface(creatorId: string, extra: Record<string, unknown> = {}) {
  return makeChannelSurfaceContext({
    ...extra,
    channel: { ...makeChannelSurfaceContext().channel, id: "wt_1", serverId: null, type: "work_thread", creatorId },
  })
}

function makeAccessCtx(
  channel: Record<string, unknown>,
  anchor: Record<string, unknown> = channel,
  extra: Record<string, unknown> = {},
) {
  return {
    channel,
    anchor,
    role: "member",
    isCreator: false,
    isPrivate: false,
    isChannelMember: false,
    permission: "write",
    ...extra,
  }
}

describe("community/channels core & presence routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.user.getUsersByIds.mockResolvedValue([
      { id: "owner_1", name: "Owner", discriminator: "0001" },
      { id: "bot_1", name: "Helper", discriminator: "0005" },
    ])
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.reliability.claimIdempotencyKey.mockResolvedValue({ state: "claimed" })
    q.reliability.completeIdempotencyKey.mockResolvedValue(undefined)
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    q.communityChannel.countServerChannels.mockResolvedValue(1)
    q.communityChannel.createChannelMembers.mockResolvedValue(undefined)
    q.communityChannel.isChannelPrivate.mockResolvedValue(false)
    q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange.mockResolvedValue([])
  })

  it(
    "rejects bad/oversized JSON and blocks bot DM/thread creation without spaceCreate rate limit",
    async () => {
    mockCheckRateLimit.mockResolvedValue({ allowed: false, retryAfterSec: 60 })
    const badJson = await req.bot("POST", "/api/community/channels", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{not-valid-json",
    })
    expect(badJson.status).toBe(400)

    const oversized = await req.bot("POST", "/api/community/channels", {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(256 * 1024 + 1),
      },
      rawBody: "{}",
    })
    expect(oversized.status).toBe(413)

    const dmRes = await req.bot("POST", "/api/community/channels", {
      body: { type: "dm", userId: "human_2" },
    })
    expect(dmRes.status).toBe(403)

    const threadRes = await req.bot("POST", "/api/community/channels", {
      body: { type: "thread", messageId: "msg_1", name: "Side" },
    })
    expect(threadRes.status).toBe(403)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it(
    "allows active writable server-member bots to create channels iff owner is owner/admin",
    async () => {
    const writeDataPoint = vi.fn()
    const env = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => Response.json({ ok: true, sent: 1 })),
      overrides: { ANALYTICS: { writeDataPoint } },
    })
    const mockMembers = (
      botMember: Record<string, unknown> | null,
      ownerMember: Record<string, unknown> | null,
    ) => {
      q.communityMember.getMember.mockImplementation(async (_db: unknown, _srvId: string, uid: string) => {
        if (uid === "bot_1") return botMember
        if (uid === "owner_1") return ownerMember
        return null
      })
    }

    // 1. Public text channel by server handle + category name (case-insensitive) + topic + policies
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([
      { id: "srv_1", name: "Lab", discriminator: "0001" },
    ])
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_owner", userId: "owner_1", role: "owner" },
    )
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([
      { id: "cat_eng", name: "Engineering", position: 0, private: 0 },
    ])
    q.communityServer.getServer.mockResolvedValue({
      id: "srv_1",
      name: "Lab",
      discriminator: "0001",
      ownerId: "owner_1",
      invitePolicy: "everyone",
      privateChannelCreatePolicy: "everyone",
      defaultNotificationLevel: "all",
    })
    q.communityChannel.createChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "ch_backend",
      serverId: "srv_1",
      categoryId: "cat_eng",
      name: "backend",
      type: "text",
      topic: "Backend work",
      creatorId: "owner_1",
      postingPolicy: "admins_only",
      botDefaultPermission: "read",
      defaultNotificationLevel: "mentions",
    })
    q.communityMember.listMemberUserIds.mockResolvedValue(["owner_1", "bot_1"])

    const pubRes = await req.bot("POST", "/api/community/channels", {
      env,
      body: {
        server: "Lab#0001",
        name: "backend",
        type: "text",
        category: "engineering",
        topic: "Backend work",
        postingPolicy: "admins_only",
        botDefaultPermission: "read",
        defaultNotificationLevel: "mentions",
      },
    })
    expect(pubRes.status).toBe(201)
    const pubJson = await pubRes.json()
    expect(pubJson).toMatchObject({
      ref: "/Lab#0001/backend",
      visibility: "public",
      category: "Engineering",
      channel: { id: "ch_backend", name: "backend", type: "text", creatorId: "owner_1" },
    })
    expect(pubJson).not.toHaveProperty("members")
    expect(q.communityChannel.createChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        serverId: "srv_1",
        categoryId: "cat_eng",
        name: "backend",
        creatorId: "owner_1",
      }),
    )
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: expect.arrayContaining(["feature", "channel.create", "owner_1", "bot_cli", "text_public"]),
      }),
    )

    // 2. Private forum channel with admin owner + member handles (owner + bot + members) & restricted-bot check
    // Proves ASCII-only case folding: distinct non-ASCII handles (Üser#0003 vs üser#0003) do NOT collide.
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_admin", userId: "owner_1", role: "admin" },
    )
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([
      { id: "cat_ops", name: "Ops", position: 1, private: 1 },
    ])
    q.communityMember.findServerMembersByHandles.mockResolvedValueOnce([
      { userId: "owner_1", userName: "Owner", discriminator: "0001" },
      { userId: "alice_1", userName: "Alice", discriminator: "0002" },
      { userId: "umlaut_upper", userName: "Üser", discriminator: "0003" },
      { userId: "umlaut_lower", userName: "üser", discriminator: "0003" },
    ])
    q.communityMember.findRestrictedBotsForPrivateChannelAdd.mockResolvedValueOnce(new Set())
    q.communityChannel.createChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "ch_oncall",
      serverId: "srv_1",
      categoryId: "cat_ops",
      name: "oncall",
      type: "forum",
      creatorId: "owner_1",
    })
    q.communityChannel.createChannelMember.mockResolvedValue({ id: "cm_1" })
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValueOnce([
      "owner_1",
      "bot_1",
      "alice_1",
      "umlaut_upper",
      "umlaut_lower",
    ])

    const privRes = await req.bot("POST", "/api/community/channels", {
      env,
      headers: { "Idempotency-Key": "idem-priv-ch-1" },
      body: {
        serverId: "srv_1",
        name: "oncall",
        type: "forum",
        category: "Ops",
        members: ["@Owner#0001", "alice#0002", "Üser#0003", "üser#0003"],
      },
    })
    expect(privRes.status).toBe(201)
    expect(q.reliability.claimIdempotencyKey).toHaveBeenCalledTimes(1)
    await expect(privRes.json()).resolves.toMatchObject({
      ref: "/Lab#0001/oncall",
      visibility: "private",
      category: "Ops",
      members: [
        "Alice#0002",
        "Helper#0005",
        "Owner#0001",
        "Üser#0003",
        "üser#0003",
      ].sort((a, b) => a.localeCompare(b)),
    })
    expect(q.communityMember.findRestrictedBotsForPrivateChannelAdd).toHaveBeenCalledWith(expect.anything(), {
      serverId: "srv_1",
      channelCreatorId: "owner_1",
      candidateUserIds: ["alice_1", "umlaut_upper", "umlaut_lower"],
      plannedMemberUserIds: ["owner_1", "bot_1", "alice_1", "umlaut_upper", "umlaut_lower"],
    })
    expect(q.communityChannel.createChannelMembers).toHaveBeenCalledTimes(1)
    expect(q.communityChannel.createChannelMembers).toHaveBeenCalledWith(expect.anything(), {
      channelId: "ch_oncall",
      userIds: ["owner_1", "bot_1", "alice_1", "umlaut_upper", "umlaut_lower"],
      addedBy: "owner_1",
    })

    // 3. Private channel blocks restricted foreign visible bot (Hide My Bots / allowBotInPrivateWithoutOwner)
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([
      { id: "cat_ops", name: "Ops", position: 1, private: 1 },
    ])
    q.communityMember.findServerMembersByHandles.mockResolvedValueOnce([
      { userId: "foreign_bot", userName: "ForeignBot", discriminator: "0009" },
    ])
    q.communityMember.findRestrictedBotsForPrivateChannelAdd.mockResolvedValueOnce(new Set(["foreign_bot"]))
    const restrictedRes = await req.bot("POST", "/api/community/channels", {
      body: { serverId: "srv_1", name: "secret", category: "Ops", members: ["ForeignBot#0009"] },
    })
    expect(restrictedRes.status).toBe(403)

    // 4. Negative: regular-member owner -> 403 for public & private (even if privateChannelCreatePolicy=everyone)
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_reg", userId: "owner_1", role: "member" },
    )
    expect(
      (await req.bot("POST", "/api/community/channels", { body: { serverId: "srv_1", name: "pub-deny" } })).status,
    ).toBe(403)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "priv-deny", categoryId: "cat_ops" },
        })
      ).status,
    ).toBe(403)

    // 5. Negative: owner IS owner, but bot itself is NOT a member -> 403 (serverId) / 404 (server handle)
    mockMembers(null, { id: "mem_owner", userId: "owner_1", role: "owner" })
    expect(
      (await req.bot("POST", "/api/community/channels", { body: { serverId: "srv_1", name: "nobot" } })).status,
    ).toBe(403)
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([])
    expect(
      (await req.bot("POST", "/api/community/channels", { body: { server: "Lab#0001", name: "nobot" } })).status,
    ).toBe(404)

    // 6. Negative: bot set to read_only -> 403
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_only" },
      { id: "mem_owner", userId: "owner_1", role: "owner" },
    )
    expect(
      (await req.bot("POST", "/api/community/channels", { body: { serverId: "srv_1", name: "ro-deny" } })).status,
    ).toBe(403)

    // 7. Validation & error cases: mutual exclusion, bad handles, missing/ambiguous category, members on public channel
    mockMembers(
      { id: "mem_bot", userId: "bot_1", role: "member", botAccessMode: "read_write" },
      { id: "mem_owner", userId: "owner_1", role: "owner" },
    )
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", server: "Lab#0001", name: "x" },
        })
      ).status,
    ).toBe(400)
    expect(
      (await req.bot("POST", "/api/community/channels", { body: { server: "   ", name: "x" } })).status,
    ).toBe(400)
    expect(
      (await req.bot("POST", "/api/community/channels", { body: { server: "bad", name: "x" } })).status,
    ).toBe(400)
    expect(
      (await req.bot("POST", "/api/community/channels", { body: { name: "x" } })).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", category: "   " },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", categoryId: "cat_1", category: "Ops" },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", memberIds: ["u1"], members: ["Alice#0002"] },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", members: "Alice#0002" },
        })
      ).status,
    ).toBe(400)
    q.communityCategory.getCategory.mockResolvedValueOnce(null)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", categoryId: "cat_missing" },
        })
      ).status,
    ).toBe(404)
    q.communityCategory.getCategory.mockResolvedValueOnce({
      id: "cat_ops",
      serverId: "srv_1",
      name: "Ops",
      private: 1,
    })
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([{ userId: "alice_1" }])
    q.communityMember.findRestrictedBotsForPrivateChannelAdd.mockResolvedValueOnce(new Set())
    q.communityChannel.createChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "ch_by_id",
      serverId: "srv_1",
      categoryId: "cat_ops",
      name: "by-id",
      type: "text",
      creatorId: "owner_1",
    })
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValueOnce([
      "owner_1",
      "bot_1",
      "alice_1",
    ])
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "by-id", categoryId: "cat_ops", memberIds: ["alice_1"] },
        })
      ).status,
    ).toBe(201)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", members: ["not-a-handle"] },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", members: ["Alice#0002"] },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", memberIds: ["alice_1"] },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: {
            serverId: "srv_1",
            name: "x",
            members: Array.from({ length: 101 }, (_, i) => `User${i}#${String(i).padStart(4, "0")}`),
          },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: {
            serverId: "srv_1",
            name: "x",
            memberIds: Array.from({ length: 101 }, (_, i) => `u_${i}`),
          },
        })
      ).status,
    ).toBe(400)
    q.reliability.claimIdempotencyKey.mockClear()
    q.communityServer.resolveServerByNameForMember.mockClear()
    q.communityMember.getMember.mockClear()
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 30 })
    const limitedChannelRes = await req.bot("POST", "/api/community/channels", {
      headers: { "Idempotency-Key": "idem-rate-limited-1" },
      body: { server: "probe#0001", name: "rate-limited" },
    })
    expect(limitedChannelRes.status).toBe(429)
    expect(limitedChannelRes.headers.get("Retry-After")).toBe("30")
    expect(q.reliability.claimIdempotencyKey).not.toHaveBeenCalled()
    expect(q.communityServer.resolveServerByNameForMember).not.toHaveBeenCalled()
    expect(q.communityMember.getMember).not.toHaveBeenCalled()

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 })
    const limitedHumanChannelRes = await req.human("POST", "/api/community/channels", {
      headers: { "Idempotency-Key": "idem-human-rl-1" },
      body: { serverId: "srv_1", name: "rate-limited-human" },
    })
    expect(limitedHumanChannelRes.status).toBe(429)
    expect(limitedHumanChannelRes.headers.get("Retry-After")).toBe("15")
    expect(q.reliability.claimIdempotencyKey).not.toHaveBeenCalled()
    expect(q.communityMember.getMember).not.toHaveBeenCalled()

    // Fail-closed: SDK human token returns 403 before community:spaceCreate rate limit or idempotency
    mockCheckRateLimit.mockClear()
    q.reliability.claimIdempotencyKey.mockClear()
    q.automation.authenticateSdkAccessCode.mockResolvedValueOnce({
      codeId: "sdk_1",
      userId: "human_1",
      scopes: ["sdk.read", "sdk.write"],
      canRead: true,
      canWrite: true,
      user: {
        id: "human_1",
        email: "h1@test.local",
        name: "Human",
        discriminator: "0001",
        isBot: false,
        deletedAt: null,
      },
    })
    const sdkChRes = await app.request(
      "https://alook.ai/api/community/channels",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer aac_${"a".repeat(64)}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "idem-sdk-blocked",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ type: "text", serverId: "srv_1", name: "sdk-denied" }),
      },
      makeEnv(),
    )
    expect(sdkChRes.status).toBe(403)
    expect(
      mockCheckRateLimit.mock.calls.some((call) => call[1] === "community:spaceCreate"),
    ).toBe(false)
    expect(q.reliability.claimIdempotencyKey).not.toHaveBeenCalled()

    // Fail-closed: bot without distinct ownerUserId returns 403 before rate limit / idempotency / D1
    mockCheckRateLimit.mockClear()
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(
      makeRunnerKeyAuth({ userId: "bot_1", agentId: "bot_1" }),
    )
    const selfOwnedChannelRes = await req.bot("POST", "/api/community/channels", {
      headers: { "Idempotency-Key": "idem-self-owned" },
      body: { server: "probe#0001", name: "self-owned" },
    })
    expect(selfOwnedChannelRes.status).toBe(403)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(q.reliability.claimIdempotencyKey).not.toHaveBeenCalled()
    expect(q.communityMember.getMember).not.toHaveBeenCalled()
    await expect(
      resolveBotServerCreateTarget({} as never, {
        serverId: "srv_1",
        botUserId: "bot_1",
        ownerUserId: "bot_1",
      }),
    ).resolves.toEqual({ ok: false, status: 403, error: "admin permission required" })
    q.communityChannel.countServerChannels.mockResolvedValueOnce(200)
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "over-cap" },
        })
      ).status,
    ).toBe(409)
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([])
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", category: "Missing" },
        })
      ).status,
    ).toBe(404)
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([
      { id: "c1", name: "Ops", position: 0, private: 1 },
      { id: "c2", name: "ops", position: 1, private: 1 },
    ])
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", category: "OPS" },
        })
      ).status,
    ).toBe(409)
    q.communityCategory.listCategoriesByServer.mockResolvedValueOnce([
      { id: "cat_ops", name: "Ops", position: 1, private: 1 },
    ])
    q.communityMember.findServerMembersByHandles.mockResolvedValueOnce([])
    expect(
      (
        await req.bot("POST", "/api/community/channels", {
          body: { serverId: "srv_1", name: "x", category: "Ops", members: ["Ghost#9999"] },
        })
      ).status,
    ).toBe(400)

    // 8. Negative: strictly additive — bot STILL cannot delete or rename a top-level channel
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { ...makeChannelSurfaceContext().channel, id: "ch_backend", serverId: "srv_1", parentChannelId: null },
        { ...makeChannelSurfaceContext().channel, id: "ch_backend", serverId: "srv_1", parentChannelId: null },
        { role: "member" },
      ),
    )
    expect((await req.bot("DELETE", "/api/community/channels/ch_backend")).status).toBe(403)
    expect(
      (
        await req.bot("PATCH", "/api/community/channels/ch_backend", {
          body: { name: "renamed" },
        })
      ).status,
    ).toBe(403)
  })

  it("creates a server channel on POST /api/community/channels with 201", async () => {
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "Lab", ownerId: "human_1", policy: {} })
    q.communityMember.getMember.mockResolvedValue({ userId: "human_1", role: "owner", serverId: "srv_1" })
    q.communityChannel.createChannel.mockResolvedValue({
      ...makeChannelSurfaceContext().channel,
      id: "ch_new",
      name: "announcements",
      position: 1,
    })
    q.communityMember.listMemberUserIds.mockResolvedValue(["human_1"])

    const res = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "Announcements" },
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { channel: { id: string; name: string } }
    expect(body.channel.id).toBe("ch_new")
  })

  it("emits BOT_FOLLOW_UPDATE following for bots already marking+following the parent message when creating a side thread", async () => {
    const wsPayloads: Array<Record<string, unknown>> = []
    const wsFetch = vi.fn(async (_reqInput: string | URL | Request, init?: RequestInit) => {
      if (init?.body) {
        wsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      }
      return Response.json({ ok: true, sent: 1 })
    })
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_root",
      channelId: "ch_1",
      authorId: "human_1",
      content: "Track this",
      deletedAt: null,
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce(null)
    q.communityChannel.createChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "thr_new",
      name: "Track this",
      type: "thread",
      parentChannelId: "ch_1",
      parentMessageId: "msg_root",
      creatorId: "human_1",
      archived: 0,
    })
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1"])
    q.communityBotFollow.listFollowingBotsForParentMessage.mockResolvedValueOnce([
      {
        id: "bot_1",
        ownerUserId: "human_1",
        name: "Helper",
        discriminator: "0001",
        image: null,
        avatarVersion: 0,
      },
    ])

    const res = await req.human("POST", "/api/community/channels", {
      env: makeEnv(wsFetch),
      body: { type: "thread", messageId: "msg_root", name: "Track this" },
    })
    expect(res.status).toBe(201)
    expect(q.communityBotFollow.listFollowingBotsForParentMessage).toHaveBeenCalledWith(expect.anything(), {
      messageId: "msg_root",
      threadChannelId: "thr_new",
    })
    await vi.waitFor(() => {
      const followBroadcasts = wsPayloads.flatMap((payload) => {
        const deliveries = Array.isArray(payload.deliveries) ? payload.deliveries : [payload]
        return deliveries.flatMap((d) => {
          const event = ((d as Record<string, unknown>).event ?? d) as Record<string, unknown>
          return event.type === "community:bot_follow.update" ? [event] : []
        })
      })
      expect(followBroadcasts).toEqual([
        expect.objectContaining({
          type: "community:bot_follow.update",
          channelId: "thr_new",
          serverId: "srv_1",
          botId: "bot_1",
          state: "following",
          bot: { name: "Helper", discriminator: "0001", avatar: null },
        }),
      ])
    })

    // When owner cannot read the thread (listFollowingBotsForParentMessage filters them out), emits zero BOT_FOLLOW_UPDATE.
    const emptyWsPayloads: Array<Record<string, unknown>> = []
    const emptyWsFetch = vi.fn(async (_reqInput: string | URL | Request, init?: RequestInit) => {
      if (init?.body) emptyWsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return Response.json({ ok: true, sent: 1 })
    })
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_priv",
      channelId: "ch_priv",
      authorId: "human_1",
      content: "Private root",
      deletedAt: null,
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext({
      channel: { ...makeChannelSurfaceContext().channel, id: "ch_priv", type: "text" },
    }))
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce(null)
    q.communityChannel.createChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "thr_priv",
      name: "Private root",
      type: "thread",
      parentChannelId: "ch_priv",
      parentMessageId: "msg_priv",
      creatorId: "human_1",
      archived: 0,
    })
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1"])
    q.communityBotFollow.listFollowingBotsForParentMessage.mockResolvedValueOnce([])
    const privRes = await req.human("POST", "/api/community/channels", {
      env: makeEnv(emptyWsFetch),
      body: { type: "thread", messageId: "msg_priv", name: "Private root" },
    })
    expect(privRes.status).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const privFollowBroadcasts = emptyWsPayloads.flatMap((payload) => {
      const deliveries = Array.isArray(payload.deliveries) ? payload.deliveries : [payload]
      return deliveries.flatMap((d) => {
        const event = ((d as Record<string, unknown>).event ?? d) as Record<string, unknown>
        return event.type === "community:bot_follow.update" ? [event] : []
      })
    })
    expect(privFollowBroadcasts).toEqual([])
  })

  it("enforces 404 before 400 invalid body on PUT /api/community/channels/:id/read", async () => {
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(null)
    q.communityMessage.getMessage.mockResolvedValue(null)

    const notFoundRes = await req.human("PUT", "/api/community/channels/ch_missing/read", {
      body: { wrongField: 123 },
    })
    expect(notFoundRes.status).toBe(404)

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    const invalidBodyRes = await req.human("PUT", "/api/community/channels/ch_1/read", { body: { extra: true } })
    expect(invalidBodyRes.status).toBe(400)

    q.communityMessage.getMessage.mockResolvedValue(null)
    const missingMsgRes = await req.human("PUT", "/api/community/channels/ch_1/read", {
      body: { lastReadMessageId: "msg_missing" },
    })
    expect(missingMsgRes.status).toBe(404)

    // work_thread non-owner gets opaque 404 before body validation
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeWorkThreadSurface("other_owner"))
    const nonOwnerWorkRead = await req.human("PUT", "/api/community/channels/wt_1/read", {
      body: { lastReadMessageId: "msg_wt_1" },
    })
    expect(nonOwnerWorkRead.status).toBe(404)

    // work_thread owner passes access check (reaches message lookup / 404 when message missing, not blocked by owner check)
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeWorkThreadSurface("human_1"))
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const ownerWorkReadMissingMsg = await req.human("PUT", "/api/community/channels/wt_1/read", {
      body: { lastReadMessageId: "msg_missing_wt" },
    })
    expect(ownerWorkReadMissingMsg.status).toBe(404)
    await expect(ownerWorkReadMissingMsg.json()).resolves.toMatchObject({
      error: { message: "message not found" },
    })
  })

  it("enqueues mobile-push-dismiss on PUT /api/community/channels/:id/read when changed", async () => {
    const sendBatch = vi.fn(async (_batch: Array<{ body: Record<string, unknown> }>) => undefined)
    const env = { ...makeEnv(), TASK_QUEUE: { send: vi.fn(), sendBatch } as unknown as Queue }
    const installationId = "123e4567-e89b-42d3-a456-426614174000"

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityMessage.getMessage.mockResolvedValue({
      id: "msg_42",
      channelId: "ch_1",
      createdAt: "2026-12-29T00:00:00.000Z",
      seq: 42,
    })
    q.communityReadState.markReadToMessageWithRevision.mockResolvedValueOnce({ changed: true, revision: 7 })

    const res = await req.human("PUT", "/api/community/channels/ch_1/read", {
      env,
      headers: { "X-Alook-Push-Installation-Id": installationId },
      body: { lastReadMessageId: "msg_42" },
    })
    expect(res.status).toBe(200)
    await new Promise((r) => setTimeout(r, 0))
    expect(sendBatch).toHaveBeenCalledTimes(1)
    expect(sendBatch.mock.calls[0]?.[0]?.[0]?.body).toMatchObject({
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "human_1",
      targetId: "ch_1",
      readThroughSeq: 42,
      excludeInstallationId: installationId,
    })

    q.communityReadState.markReadToMessageWithRevision.mockResolvedValueOnce({ changed: false, revision: 7 })
    const unchanged = await req.human("PUT", "/api/community/channels/ch_1/read", {
      env,
      body: { lastReadMessageId: "msg_42" },
    })
    expect(unchanged.status).toBe(200)
    await new Promise((r) => setTimeout(r, 0))
    expect(sendBatch).toHaveBeenCalledTimes(1)
  })

  it("serves GET /api/community/servers/:id/presence via single-DO /presence/server and returns 503 with Retry-After on D1 failure", async () => {
    const wsFetch = vi.fn(async (reqInput: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof reqInput === "string" ? reqInput : reqInput instanceof URL ? reqInput.href : reqInput.url)
      expect(url.pathname).toBe("/presence/server")
      const rawBody = typeof reqInput === "string" || reqInput instanceof URL ? String(init?.body ?? "") : await reqInput.text()
      expect(JSON.parse(rawBody)).toEqual({ serverId: "srv_1" })
      return Response.json({ onlineUserIds: ["human_1"] })
    })
    q.communityMembersResolver.getServerPresenceRoster.mockResolvedValue({
      humanUserIds: ["human_1", "human_2"],
      onlineBotUserIds: ["bot_online"],
      offlineBotUserIds: ["bot_offline"],
      truncated: false,
    })

    const okRes = await req.human("GET", "/api/community/servers/srv_1/presence", { env: makeEnv(wsFetch) })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({
      online: ["bot_online", "human_1"],
      offline: ["bot_offline", "human_2"],
      truncated: false,
    })

    q.communityMembersResolver.getServerPresenceRoster.mockRejectedValueOnce(new Error("D1_OVERLOADED"))
    const errRes = await req.human("GET", "/api/community/servers/srv_1/presence", { env: makeEnv(wsFetch) })
    expect(errRes.status).toBe(503)
    expect(errRes.headers.get("Retry-After")).toBe("1")
  })

  it("serves GET /api/community/channels/:id/presence and blocks DM presence when blocked", async () => {
    q.communityChannel.resolveChannelAccessContext.mockResolvedValue(
      makeAccessCtx(
        { id: "dm_1", serverId: null, name: null, type: "dm" },
        undefined,
        { isPrivate: true, isChannelMember: true },
      ),
    )
    q.communityDm.getDMPeer.mockResolvedValue({ otherUserId: "human_2" })
    q.communityFriendship.isBlocked.mockResolvedValue(true)

    const blockedRes = await req.human("GET", "/api/community/channels/dm_1/presence")
    expect(blockedRes.status).toBe(403)

    q.communityChannel.resolveChannelAccessContext.mockResolvedValue(
      makeAccessCtx(
        { id: "ch_1", serverId: "srv_1", name: "general", type: "text" },
        undefined,
        { isChannelMember: true },
      ),
    )
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValue(["human_1", "human_2"])

    const okRes = await req.human("GET", "/api/community/channels/ch_1/presence")
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({ online: ["human_1"], offline: ["human_2"] })
  })

  it("serves POST /api/community/channels/participants/batch as a pure read and validates payload", async () => {
    const badRes = await req.human("POST", "/api/community/channels/participants/batch", {
      body: { channelIds: ["thr_1"] },
    })
    expect(badRes.status).toBe(400)

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityChannel.getDirectChildThreadsByIds.mockResolvedValue([{ id: "thr_1", parentChannelId: "ch_1" }])
    const participant = {
      channelId: "thr_1",
      userId: "human_1",
      userName: "Alice",
      userImage: null,
      userAvatarVersion: 0,
      discriminator: "0001",
      addedAt: "2026-01-01T00:00:00.000Z",
    }
    q.communityThread.listParticipantsForChannels.mockResolvedValue([participant])

    const okRes = await req.human("POST", "/api/community/channels/participants/batch", {
      body: { parentChannelId: "ch_1", channelIds: ["thr_1"] },
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ participants: [participant] })
  })

  it("fails closed with 404 on direct message send, forward, and generic PATCH for retired work_thread rows", async () => {
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeWorkThreadSurface("other_user", { hasAnchorAccess: false }),
    )
    const nonOwnerSend = await req.human("POST", "/api/community/channels/wt_1/messages", {
      body: { content: "sneak" },
    })
    expect(nonOwnerSend.status).toBe(404)

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeWorkThreadSurface("human_1"))
    const directSend = await req.human("POST", "/api/community/channels/wt_1/messages", {
      body: { content: "hello" },
    })
    expect(directSend.status).toBe(404)

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    const reservedNonce = await req.human("POST", "/api/community/channels/ch_1/messages", {
      body: { content: "hello", nonce: "srv:fake" },
    })
    expect(reservedNonce.status).toBe(400)
    await expect(reservedNonce.json()).resolves.toMatchObject({
      error: { message: "invalid clientNonce" },
    })

    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "wt_1", serverId: null, name: "My thread", type: "work_thread", creatorId: "human_1", parentChannelId: null },
        { id: "wt_1", serverId: null, name: "My thread", type: "work_thread", creatorId: "human_1", categoryId: null },
        { role: "owner", isCreator: true, isPrivate: true, isChannelMember: true },
      ),
    )
    const patchWorkThread = await req.human("PATCH", "/api/community/channels/wt_1", { body: { name: "Renamed" } })
    expect(patchWorkThread.status).toBe(404)

    q.communityChannel.getMessageSurfaceAccessContext
      .mockResolvedValueOnce(makeChannelSurfaceContext())
      .mockResolvedValueOnce(makeWorkThreadSurface("human_1"))
    const forwardToWork = await req.human("POST", "/api/community/messages/forward", {
      body: { sourceChannelId: "ch_1", targetChannelId: "wt_1", messageIds: ["msg_1"] },
    })
    expect(forwardToWork.status).toBe(404)
  })

  it("allows bots to rename text and group_dm side threads with natural titles and broadcasts CHILD_CHANNEL_UPDATE", async () => {
    const wsFetch = vi.fn(async () => Response.json({ ok: true, sent: 1 }))
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_1" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_1", serverId: "srv_1", name: "Initial excerpt", type: "thread", parentChannelId: "ch_text", parentMessageId: "msg_10", creatorId: "bot_1", archived: 0 },
        { id: "ch_text", serverId: "srv_1", name: "general", type: "text", categoryId: null, creatorId: "human_1", archived: 0 },
      ),
    )
    q.communityChannel.updateChannel.mockResolvedValueOnce({
      id: "thr_1",
      serverId: "srv_1",
      name: "Auth timeout investigation",
      type: "thread",
      parentChannelId: "ch_text",
    })
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1", "bot_1"])

    const res = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%2310", {
      body: { name: "  Auth timeout investigation  " },
      env: makeEnv(wsFetch),
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ id: "thr_1", name: "Auth timeout investigation" })
    expect(q.communityChannel.updateChannel).toHaveBeenCalledWith(expect.anything(), "thr_1", { name: "Auth timeout investigation" })
    expect(wsFetch).toHaveBeenCalledTimes(1)

    // Group DM side thread
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_grp" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_grp", serverId: null, name: "Old group thread", type: "thread", parentChannelId: "grp_12345678", parentMessageId: "msg_5", creatorId: "human_1", archived: 0 },
        { id: "grp_12345678", serverId: null, name: "Team chat", type: "group_dm", categoryId: null, creatorId: "human_1", archived: 0 },
        { isPrivate: true, isChannelMember: true },
      ),
    )
    q.communityChannel.updateChannel.mockResolvedValueOnce({
      id: "thr_grp",
      serverId: null,
      name: "Release checklist",
      type: "thread",
      parentChannelId: "grp_12345678",
    })
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1", "bot_1"])

    const grpRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2F.group%2F12345678%2F%235", {
      body: { name: "Release checklist" },
    })
    expect(grpRes.status).toBe(200)
    await expect(grpRes.json()).resolves.toMatchObject({ name: "Release checklist" })
  })

  it("rejects forum posts, non-threads, read-only bots, archived threads, and extra fields on PATCH /api/community/channels/:id", async () => {
    const textAnchor = { id: "ch_text", serverId: "srv_1", name: "general", type: "text", archived: 0 }
    const forumChannel = { id: "post_1", serverId: "srv_1", name: "Original post title", type: "thread", parentChannelId: "ch_forum", parentMessageId: "msg_1", archived: 0 }
    const forumAnchor = { id: "ch_forum", serverId: "srv_1", name: "ideas", type: "forum", archived: 0 }

    // Direct channel ID (not `resolve`) is rejected for bots
    const directIdRes = await req.bot("PATCH", "/api/community/channels/thr_1", { body: { name: "Topic" } })
    expect(directIdRes.status).toBe(403)

    // Top-level channel, group root, DM, and message refs rejected before DB lookup
    for (const badRef of [
      "/demo#1234/general",
      "/.group/12345678",
      "/.dm/alice#0001",
      "/demo#1234/general/#10#2",
      "not-a-ref",
    ]) {
      const badRes = await req.bot("PATCH", `/api/community/channels/resolve?ref=${encodeURIComponent(badRef)}`, {
        body: { name: "Topic" },
      })
      expect(badRes.status, badRef).toBe(400)
    }

    // Forum post rejected for bot
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "post_1" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(makeAccessCtx(forumChannel, forumAnchor))
    const forumBotRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fideas%2F%231", {
      body: { name: "New title" },
    })
    expect(forumBotRes.status).toBe(400)
    await expect(forumBotRes.json()).resolves.toMatchObject({ error: "forum posts cannot be renamed" })

    // Forum post rename also rejected for human admin
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(makeAccessCtx(forumChannel, forumAnchor, { role: "admin" }))
    const forumHumanRes = await req.human("PATCH", "/api/community/channels/post_1", { body: { name: "New title" } })
    expect(forumHumanRes.status).toBe(400)

    // Read-only bot rejected with 403
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_ro" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_ro", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
        textAnchor,
        { permission: "read" },
      ),
    )
    const readOnlyRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%232", {
      body: { name: "Topic" },
    })
    expect(readOnlyRes.status).toBe(403)

    // Archived thread rejected with 403
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_arch" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_arch", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 1 },
        textAnchor,
      ),
    )
    const archivedRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%233", {
      body: { name: "Topic" },
    })
    expect(archivedRes.status).toBe(403)

    // Extra body fields rejected for bots
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_1" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
        textAnchor,
      ),
    )
    const extraFieldRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%2310", {
      body: { name: "Topic", topic: "sneak" },
    })
    expect(extraFieldRes.status).toBe(403)

    // Top-level server channel rename by human admin still slugifies and enforces 1-100 char cap
    const topLevel = { ...textAnchor, parentChannelId: null }
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(makeAccessCtx(topLevel, topLevel, { role: "admin" }))
    q.communityChannel.updateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "Release-Notes", type: "text" })
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["human_1"])
    const topLevelHumanRes = await req.human("PATCH", "/api/community/channels/ch_text", {
      body: { name: "Release Notes" },
    })
    expect(topLevelHumanRes.status).toBe(200)
    expect(q.communityChannel.updateChannel).toHaveBeenCalledWith(expect.anything(), "ch_text", { name: "Release-Notes" })

    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(topLevel, topLevel, { role: "admin" }),
    )
    const topLevelTooLongRes = await req.human("PATCH", "/api/community/channels/ch_text", {
      body: { name: "a".repeat(101) },
    })
    expect(topLevelTooLongRes.status).toBe(400)
    await expect(topLevelTooLongRes.json()).resolves.toMatchObject({
      error: { message: "name must be 1-100 characters" },
    })

    // Thread rename allows >100 up to 500 chars and rejects >500
    const longThreadName = "Thread ".repeat(25).trim()
    const resolveThreadUrl = "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%2310"
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_1" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
        textAnchor,
      ),
    )
    q.communityChannel.updateChannel.mockResolvedValueOnce({
      id: "thr_1", serverId: "srv_1", name: longThreadName, type: "thread", parentChannelId: "ch_text",
    })
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["human_1"])
    const longThreadRes = await req.bot("PATCH", resolveThreadUrl, {
      body: { name: longThreadName },
    })
    expect(longThreadRes.status).toBe(200)

    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_1" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
        textAnchor,
      ),
    )
    const tooLongThreadRes = await req.bot("PATCH", resolveThreadUrl, {
      body: { name: "x".repeat(501) },
    })
    expect(tooLongThreadRes.status).toBe(400)
    await expect(tooLongThreadRes.json()).resolves.toMatchObject({ error: "name must be 1-500 characters" })
  })

  it("PATCH /api/community/channels/:id validates, persists, advances read-state revisions, and broadcasts defaultNotificationLevel", async () => {
    const wsFetch = vi.fn(async () => Response.json({ ok: true, sent: 1 }))
    const env = makeEnv(wsFetch)
    const patchChannel = (id: string, body: unknown) => req.human("PATCH", `/api/community/channels/${id}`, { body, env })
    const topLevelCtx = (
      role: "admin" | "member" = "admin",
      defaultNotificationLevel: string | null = null,
      opts?: { isPrivate?: boolean; creatorId?: string | null; isCreator?: boolean; isChannelMember?: boolean },
    ) =>
      makeAccessCtx(
        {
          id: "ch_text",
          serverId: "srv_1",
          name: "general",
          type: "text",
          parentChannelId: null,
          archived: 0,
          postingPolicy: "everyone",
          botDefaultPermission: "write",
          defaultNotificationLevel,
          creatorId: opts?.creatorId ?? null,
        },
        { id: "ch_text", serverId: "srv_1", name: "general", type: "text", parentChannelId: null, archived: 0 },
        {
          role,
          isCreator: opts?.isCreator ?? false,
          isPrivate: opts?.isPrivate ?? false,
          isChannelMember: opts?.isChannelMember ?? false,
        },
      )

    // 1. Admin sets defaultNotificationLevel -> 200, updates channel, advances revisions, broadcasts READ_STATE_ADVANCED + CHANNEL_UPDATE
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    q.communityChannel.updateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: "mentions" })
    q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange.mockResolvedValueOnce([{ userId: "human_2", revision: 9 }])
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["human_1", "human_2"])

    const setRes = await patchChannel("ch_text", { defaultNotificationLevel: "mentions" })
    expect(setRes.status).toBe(200)
    expect(q.communityChannel.updateChannel).toHaveBeenCalledWith(expect.anything(), "ch_text", { defaultNotificationLevel: "mentions" })
    expect(q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange).toHaveBeenCalledWith(expect.anything(), "srv_1", "ch_text", {
      isPrivate: false,
      creatorId: null,
    })
    expect(wsFetch).toHaveBeenCalled()

    // 1b. Private channel passes isPrivate + creatorId so read-state advance stays scoped to private audience
    q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange.mockClear()
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
      topLevelCtx("admin", null, { isPrivate: true, creatorId: "creator_1", isChannelMember: true }),
    )
    q.communityChannel.updateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: "nothing" })
    q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange.mockResolvedValueOnce([{ userId: "creator_1", revision: 10 }])
    const privRes = await patchChannel("ch_text", { defaultNotificationLevel: "nothing" })
    expect(privRes.status).toBe(200)
    expect(q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange).toHaveBeenCalledWith(expect.anything(), "srv_1", "ch_text", {
      isPrivate: true,
      creatorId: "creator_1",
    })

    // 2. Admin clears back to null (inherit server default) -> 200
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", "mentions"))
    q.communityChannel.updateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: null })
    q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange.mockResolvedValueOnce([])
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["human_1"])

    const clearRes = await patchChannel("ch_text", { defaultNotificationLevel: null })
    expect(clearRes.status).toBe(200)
    expect(q.communityChannel.updateChannel).toHaveBeenLastCalledWith(expect.anything(), "ch_text", { defaultNotificationLevel: null })

    // 3. No-op update (null -> null) does NOT advance read-state revisions
    q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange.mockClear()
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    q.communityChannel.updateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: null })
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["human_1"])
    const noopRes = await patchChannel("ch_text", { defaultNotificationLevel: null })
    expect(noopRes.status).toBe(200)
    expect(q.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange).not.toHaveBeenCalled()

    // 4. Non-admin member -> 403
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("member", null))
    expect((await patchChannel("ch_text", { defaultNotificationLevel: "nothing" })).status).toBe(403)

    // 5. Invalid level -> 400
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    expect((await patchChannel("ch_text", { defaultNotificationLevel: "default" })).status).toBe(400)

    // 6. Thread / group_dm / dm -> 400; retired work_thread -> 404
    for (const unsupported of [
      { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0, expectedStatus: 400 },
      { id: "grp_1", serverId: null, name: "Group", type: "group_dm", parentChannelId: null, archived: 0, expectedStatus: 400 },
      { id: "dm_1", serverId: null, name: null, type: "dm", parentChannelId: null, archived: 0, expectedStatus: 400 },
      { id: "wt_1", serverId: null, name: "Work", type: "work_thread", parentChannelId: null, archived: 0, expectedStatus: 404 },
    ]) {
      q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(
        makeAccessCtx(unsupported, unsupported, { role: "admin", isCreator: true, isChannelMember: true }),
      )
      expect((await patchChannel(unsupported.id, { defaultNotificationLevel: "mentions" })).status).toBe(unsupported.expectedStatus)
    }
  })

  it("POST /api/community/channels accepts optional defaultNotificationLevel for admins and rejects invalid/non-admin values", async () => {
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "Lab", ownerId: "human_1", policy: {} })

    // Admin creating with defaultNotificationLevel: "mentions" -> 201
    q.communityMember.getMember.mockResolvedValueOnce({ userId: "human_1", role: "admin", serverId: "srv_1" })
    q.communityChannel.createChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "ch_alerts",
      name: "alerts",
      position: 1,
      defaultNotificationLevel: "mentions",
    })
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["human_1"])

    const okRes = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "alerts", defaultNotificationLevel: "mentions" },
    })
    expect(okRes.status).toBe(201)
    expect(q.communityChannel.createChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultNotificationLevel: "mentions" }),
    )
    const okBody = (await okRes.json()) as { channel: { defaultNotificationLevel?: string | null } }
    expect(okBody.channel.defaultNotificationLevel).toBe("mentions")

    // Non-admin member setting non-null defaultNotificationLevel -> 403
    q.communityMember.getMember.mockResolvedValueOnce({ userId: "human_1", role: "member", serverId: "srv_1" })
    const memberRes = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "alerts-2", defaultNotificationLevel: "nothing" },
    })
    expect(memberRes.status).toBe(403)

    // Invalid defaultNotificationLevel -> 400
    q.communityMember.getMember.mockResolvedValueOnce({ userId: "human_1", role: "admin", serverId: "srv_1" })
    const invalidRes = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "alerts-3", defaultNotificationLevel: "bogus" },
    })
    expect(invalidRes.status).toBe(400)
  })

  it("DELETE /api/community/channels/:id pushes sidechat:deleted to the bot machine for human-deleted owner DM threads and skips echo for bot actors", async () => {
    const dmThreadCtx = () => makeAccessCtx(
      { id: "thr_dm_1", serverId: null, name: "Audit sidechat", type: "thread", parentChannelId: "dm_owner_bot", archived: 0 },
      undefined,
      { isPrivate: true, isChannelMember: true },
    )
    q.communityChannel.getChannelType.mockResolvedValue("dm")
    q.communityFriendship.isBlocked.mockResolvedValue(false)
    q.communityDeleteMedia.deleteChannelWithMedia.mockResolvedValue({
      deleted: true,
      cleanupKeys: [],
      readStateRevisions: [],
      disabledSchedules: [{ ownerUserId: "human_1", eventId: "ev_thr_1" }],
    })

    // 1. Human owner deletes owner-bot DM sidechat -> pushes sidechat:deleted and syncs schedules
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityDm.getDMPeer.mockResolvedValueOnce({ otherUserId: "bot_1" })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", isActive: true, machineId: "cm_1" })
    const wsCalls: Array<{ url: string; body: unknown }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      wsCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      return Response.json({ sent: 1 })
    })
    const pendingWaitUntil: Promise<unknown>[] = []
    const humanRes = await req.human("DELETE", "/api/community/channels/thr_dm_1", {
      env: makeEnv(wsFetch),
      execCtx: {
        waitUntil: (p: Promise<unknown>) => { pendingWaitUntil.push(p) },
        passThroughOnException: () => undefined,
      } as unknown as ExecutionContext,
    })
    await Promise.all(pendingWaitUntil)
    expect(humanRes.status).toBe(204)
    expect(wsCalls).toContainEqual({
      url: expect.stringContaining("/owner-schedule/human_1/sync-alarm"),
      body: { ownerUserId: "human_1", eventId: "ev_thr_1", reason: "updated" },
    })
    expect(wsCalls).toContainEqual({
      url: expect.stringContaining("/community-machine/by-id/cm_1/push"),
      body: { type: "sidechat:deleted", botId: "bot_1", channelId: "thr_dm_1" },
    })

    // 2. Push failure is best-effort and still returns 204
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityDm.getDMPeer.mockResolvedValueOnce({ otherUserId: "bot_1" })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", isActive: true, machineId: "cm_1" })
    const failingPush = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("/community-machine/by-id/cm_1/push")) throw new Error("machine_do_unavailable")
      return Response.json({ sent: 1 })
    })
    const resilientRes = await req.human("DELETE", "/api/community/channels/thr_dm_1", { env: makeEnv(failingPush) })
    expect(resilientRes.status).toBe(204)

    // 3. Bot actor deleting its own DM sidechat does NOT echo sidechat:deleted back to the machine
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityDm.getDMPeer.mockResolvedValueOnce({ otherUserId: "human_1" })
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(
      makeRunnerKeyAuth({ userId: "human_1", agentId: "bot_1", machineId: "cm_1" }),
    )
    const botCalls: Array<{ url: string; body: unknown }> = []
    const botFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      botCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      return Response.json({ sent: 1 })
    })
    const botRes = await req.bot("DELETE", "/api/community/channels/thr_dm_1", { env: makeEnv(botFetch) })
    expect(botRes.status).toBe(204)
    expect(botCalls.some((c) => c.url.includes("/community-machine/by-id/"))).toBe(false)
  })

  it("PATCH /api/community/channels/:id pushes sidechat:renamed for human DM threads only", async () => {
    const dmThreadCtx = () => makeAccessCtx(
      {
        id: "thr_dm_1",
        serverId: null,
        name: "Old Title",
        type: "thread",
        parentChannelId: "dm_owner_bot",
        archived: 0,
      },
      { id: "dm_owner_bot", serverId: null, name: "DM", type: "dm", parentChannelId: null, archived: 0 },
      { isPrivate: true, isChannelMember: true, isCreator: true },
    )
    q.communityChannel.updateChannel.mockResolvedValue({
      id: "thr_dm_1",
      serverId: null,
      name: "New Title",
      type: "thread",
      parentChannelId: "dm_owner_bot",
    })

    // 1. Human owner renames owner-bot DM sidechat -> pushes sidechat:renamed to ownedBot.machineId
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityDm.getDMPeer.mockResolvedValueOnce({ otherUserId: "bot_1" })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", isActive: true, machineId: "cm_1" })
    const wsCalls: Array<{ url: string; body: unknown }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      wsCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      return Response.json({ sent: 1 })
    })
    const humanRes = await req.human("PATCH", "/api/community/channels/thr_dm_1", {
      body: { name: "New Title" },
      env: makeEnv(wsFetch),
    })
    expect(humanRes.status).toBe(200)
    expect(wsCalls).toContainEqual({
      url: expect.stringContaining("/community-machine/by-id/cm_1/push"),
      body: { type: "sidechat:renamed", botId: "bot_1", channelId: "thr_dm_1", name: "New Title" },
    })

    // 2. Human-to-human DM sidechat (no owned bot or missing dmPeer) does NOT push sidechat:renamed
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityDm.getDMPeer.mockResolvedValueOnce({ otherUserId: "human_2" })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    const humanDmCalls: Array<{ url: string }> = []
    const humanDmFetch = vi.fn(async (input: string | URL | Request) => {
      humanDmCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      })
      return Response.json({ sent: 1 })
    })
    const humanDmRes = await req.human("PATCH", "/api/community/channels/thr_dm_1", {
      body: { name: "New Title" },
      env: makeEnv(humanDmFetch),
    })
    expect(humanDmRes.status).toBe(200)
    expect(humanDmCalls.some((c) => c.url.includes("/community-machine/by-id/"))).toBe(false)

    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityDm.getDMPeer.mockResolvedValueOnce(null)
    const missingPeerRes = await req.human("PATCH", "/api/community/channels/thr_dm_1", {
      body: { name: "New Title" },
      env: makeEnv(humanDmFetch),
    })
    expect(missingPeerRes.status).toBe(200)
    expect(humanDmCalls.some((c) => c.url.includes("/community-machine/by-id/"))).toBe(false)

    // 3. Bot actor renaming its own DM sidechat does NOT echo sidechat:renamed back to machine
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_dm_1" })
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(
      makeRunnerKeyAuth({ userId: "human_1", agentId: "bot_1", machineId: "cm_1" }),
    )
    const botCalls: Array<{ url: string }> = []
    const botFetch = vi.fn(async (input: string | URL | Request) => {
      botCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      })
      return Response.json({ sent: 1 })
    })
    const botRes = await req.bot(
      "PATCH",
      "/api/community/channels/resolve?ref=%2F.dm%2Fhuman_1%230001%2F%231",
      {
        body: { name: "New Title" },
        env: makeEnv(botFetch),
      },
    )
    expect(botRes.status).toBe(200)
    expect(botCalls.some((c) => c.url.includes("/community-machine/by-id/"))).toBe(false)

    // 4. Transient D1 error on best-effort sidechat:renamed lookup never turns committed rename into 500
    q.communityChannel.resolveChannelAccessContext.mockResolvedValueOnce(dmThreadCtx())
    q.communityDm.getDMPeer.mockRejectedValueOnce(new Error("d1_dm_peer_transient"))
    const resilientRenameRes = await req.human("PATCH", "/api/community/channels/thr_dm_1", {
      body: { name: "New Title" },
      env: makeEnv(humanDmFetch),
    })
    expect(resilientRenameRes.status).toBe(200)
  })
})
