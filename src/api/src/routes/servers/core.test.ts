import {
  COMMUNITY_BOT_ACTOR_HEADER,
  MAX_SERVER_THEME_JSON_BYTES,
  WS_EVENTS,
  decodeCommunityBrowserEvent,
} from "@alook/shared"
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
  communityPartnerThemePack: {
    getPartnerThemePackById: vi.fn(),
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
    const pendingWaitUntil: Promise<unknown>[] = []
    const waitUntil = vi.fn((p: Promise<unknown>) => { pendingWaitUntil.push(p) })
    const wsCalls: Array<{ url: string; body: unknown }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      wsCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      return new Response(null, { status: 200 })
    })
    q.communityDeleteMedia.deleteServerWithMedia.mockResolvedValueOnce({
      deleted: true,
      iconKey: "server-icon/srv_1/icon-1",
      readStateRevisions: [],
      disabledSchedules: [{ ownerUserId: "human_1", eventId: "ev_srv_1" }],
    })
    const okRes = await req.human("DELETE", "/api/community/servers/srv_1", {
      env: makeApiEnv(SECRET, {
        wsFetch,
        overrides: { COMMUNITY_MEDIA: { delete: r2Delete } as unknown as R2Bucket },
      }),
      execCtx: { waitUntil, passThroughOnException: () => undefined } as unknown as ExecutionContext,
    })
    await Promise.all(pendingWaitUntil)
    expect(okRes.status).toBe(204)
    expect(waitUntil).toHaveBeenCalled()
    expect(r2Delete).toHaveBeenCalledWith(["server-icon/srv_1/icon-1"])
    expect(wsCalls).toContainEqual({
      url: expect.stringContaining("/owner-schedule/human_1/sync-alarm"),
      body: { ownerUserId: "human_1", eventId: "ev_srv_1", reason: "updated" },
    })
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

  it("updates server theme with structured JSON for admins, validates bad payloads, and blocks bots", async () => {
    const structuredTheme = JSON.stringify({
      v: 1,
      pack: "technostalgia",
      mode: "dark",
      preset: "terracotta",
      surface: { radiusScale: "sharp", fontPreset: "mono", texture: "grid" },
      customPalette: { accent: "#b85a3a", surfaceTint: "#f8f1eb", tintStrength: 35 },
    })
    const wsFetch = vi.fn(async () => new Response(null, { status: 200 }))
    const env = makeApiEnv(SECRET, { wsFetch })

    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "admin" })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", defaultNotificationLevel: "all" })
    q.communityServer.updateServer.mockResolvedValueOnce({ id: "srv_1", theme: structuredTheme })

    const okRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: structuredTheme },
      env,
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({ id: "srv_1", theme: structuredTheme })
    expect(q.communityServer.updateServer).toHaveBeenCalledWith(
      expect.anything(),
      "srv_1",
      { theme: structuredTheme },
    )
    expect(wsFetch).toHaveBeenCalled()
    const wsPayload = JSON.parse(String((wsFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      userIds: string[]
      message: unknown
    }
    const decoded = decodeCommunityBrowserEvent(wsPayload.message)
    expect(decoded.ok).toBe(true)
    expect(decoded.ok ? decoded.event : null).toMatchObject({
      type: WS_EVENTS.SERVER_UPDATE,
      serverId: "srv_1",
      changes: { theme: structuredTheme },
    })

    // Invalid payloads (> 2048 B, unknown key, invalid hex) return 400
    const invalidThemes = [
      JSON.stringify({ v: 1, pack: "technostalgia", unknownKey: true }),
      JSON.stringify({ v: 1, pack: "technostalgia", customPalette: { accent: "not-a-hex" } }),
      `${JSON.stringify({ v: 1, pack: "technostalgia" })}${" ".repeat(MAX_SERVER_THEME_JSON_BYTES)}`,
    ]
    for (const invalidTheme of invalidThemes) {
      q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
      q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "human_1", defaultNotificationLevel: "all" })
      const badRes = await req.human("PATCH", "/api/community/servers/srv_1", {
        body: { theme: invalidTheme },
      })
      expect(badRes.status).toBe(400)
    }
    expect(q.communityServer.updateServer).toHaveBeenCalledTimes(1)

    // Delegated bot actor and work-thread machine key are blocked with 403
    const delegatedBotRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" },
      body: { theme: structuredTheme },
    })
    expect(delegatedBotRes.status).toBe(403)

    const machineKeyBotRes = await req.bot("PATCH", "/api/community/servers/srv_1", {
      bearer: "cmk_bot_1",
      body: { theme: structuredTheme },
    })
    expect(machineKeyBotRes.status).toBe(403)

    // Non-admin human member is blocked with 403 by server.manage_theme capability
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_member", userId: "human_1", role: "member" })
    q.communityServer.getServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "owner_1", defaultNotificationLevel: "all" })
    const memberRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: structuredTheme },
    })
    expect(memberRes.status).toBe(403)
    expect(q.communityServer.updateServer).toHaveBeenCalledTimes(1)
  })

  it(
    "validates DB partner themes on PATCH /servers/:id with 0 extra reads for built-ins and archived preservation",
    async () => {
    const env = makeApiEnv(SECRET)

    // Built-in pack accepts immediately with 0 partner_theme_packs D1 reads
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
      theme: null,
    })
    q.communityServer.updateServer.mockResolvedValueOnce({ id: "srv_1", theme: "festive-lights" })
    const builtinRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: "festive-lights" },
      env,
    })
    expect(builtinRes.status).toBe(200)
    expect(q.communityPartnerThemePack.getPartnerThemePackById).not.toHaveBeenCalled()

    // Active DB partner pack (including migrated ai-agents-berlin) is validated via D1
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
      theme: null,
    })
    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce({
      id: "ai-agents-berlin",
      status: "active",
      eligibleServerIdsJson: null,
    })
    q.communityServer.updateServer.mockResolvedValueOnce({ id: "srv_1", theme: "ai-agents-berlin" })
    const activeRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: "ai-agents-berlin" },
      env,
    })
    expect(activeRes.status).toBe(200)
    expect(q.communityPartnerThemePack.getPartnerThemePackById).toHaveBeenCalledWith(
      expect.anything(),
      "ai-agents-berlin",
    )

    // Draft and unknown DB partner packs are rejected with 400
    for (const packRow of [null, { id: "partner-draft", status: "draft", eligibleServerIdsJson: null }]) {
      q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
      q.communityServer.getServer.mockResolvedValueOnce({
        id: "srv_1",
        ownerId: "human_1",
        defaultNotificationLevel: "all",
        theme: null,
      })
      q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce(packRow)
      const res = await req.human("PATCH", "/api/community/servers/srv_1", {
        body: { theme: "partner-draft" },
        env,
      })
      expect(res.status).toBe(400)
    }

    // Archived DB pack rejected for new assignment (400)
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
      theme: "technostalgia",
    })
    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce({
      id: "partner-legacy",
      status: "archived",
      eligibleServerIdsJson: null,
    })
    const archivedNewRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: "partner-legacy" },
      env,
    })
    expect(archivedNewRes.status).toBe(400)

    // Archived DB pack preserved when server already uses that pack (mode tweak allowed)
    const archivedModeUpdate = JSON.stringify({ v: 1, pack: "partner-legacy", mode: "dark" })
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
      theme: "partner-legacy",
    })
    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce({
      id: "partner-legacy",
      status: "archived",
      eligibleServerIdsJson: null,
    })
    q.communityServer.updateServer.mockResolvedValueOnce({ id: "srv_1", theme: archivedModeUpdate })
    const archivedKeepRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: archivedModeUpdate },
      env,
    })
    expect(archivedKeepRes.status).toBe(200)

    // Unrelated edits (name/description) never touch or reject an existing archived partner theme
    const callsBeforeUnrelated = q.communityPartnerThemePack.getPartnerThemePackById.mock.calls.length
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
      theme: "partner-legacy",
    })
    q.communityServer.updateServer.mockResolvedValueOnce({ id: "srv_1", description: "Updated bio" })
    const unrelatedRes = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { description: "Updated bio" },
      env,
    })
    expect(unrelatedRes.status).toBe(200)
    expect(q.communityPartnerThemePack.getPartnerThemePackById.mock.calls.length).toBe(callsBeforeUnrelated)

    // Private eligibleServerIds allowlist rejects non-member servers with generic 400 and allows listed server
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
      theme: null,
    })
    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce({
      id: "partner-vip",
      status: "active",
      eligibleServerIdsJson: '["srv_other"]',
    })
    const deniedAllowlist = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: "partner-vip" },
      env,
    })
    expect(deniedAllowlist.status).toBe(400)
    expect(await deniedAllowlist.json()).toMatchObject({
      error: { code: "invalid_input", message: "theme pack not available" },
    })

    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityServer.getServer.mockResolvedValueOnce({
      id: "srv_1",
      ownerId: "human_1",
      defaultNotificationLevel: "all",
      theme: null,
    })
    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce({
      id: "partner-vip",
      status: "active",
      eligibleServerIdsJson: '["srv_1","srv_other"]',
    })
    q.communityServer.updateServer.mockResolvedValueOnce({ id: "srv_1", theme: "partner-vip" })
    const allowedAllowlist = await req.human("PATCH", "/api/community/servers/srv_1", {
      body: { theme: "partner-vip" },
      env,
    })
    expect(allowedAllowlist.status).toBe(200)
  })
})
