import {
  WS_EVENTS,
} from "@alook/shared"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeExecutionCtx,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    findActiveCredentialByBearer: vi.fn(),
    isBotOnline: vi.fn(),
    listMachinesForUser: vi.fn(),
    clearBotActivityPresetOnDeactivate: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    listBotsForOwner: vi.fn(),
    getBotDailyTokenUsageForOwner: vi.fn(),
    getBotOwnedBy: vi.fn(),
    getMachineForOwner: vi.fn(),
    createBot: vi.fn(),
    updateBot: vi.fn(),
    updateBotRuntimeConfig: vi.fn(),
    updateBotAllowRemoteMachines: vi.fn(),
    softDeleteBot: vi.fn(),
    listBotServerMemberships: vi.fn(),
    listBotChannelFollowTargets: vi.fn(),
    listBotScheduleEventIds: vi.fn(),
    setBotActive: vi.fn(),
    getBotWakeContext: vi.fn(),
  },
  productPlan: {
    resolveBotsMaxForUser: vi.fn(),
    getBotCapacitySummary: vi.fn(),
  },
  user: {
    getUserPublic: vi.fn(),
    getUserInternal: vi.fn(),
  },
  communityUserProfile: {
    getProfile: vi.fn(),
  },
  communityFriendship: {
    ensureNewSiblingBotFriendships: vi.fn(),
    getFriendUserIds: vi.fn(),
    listDirectPresencePeersForUsers: vi.fn(),
  },
  communityGroupDm: {
    listGroupDmChannelIdsForUser: vi.fn(),
  },
  communityDm: {
    createOrGetDM: vi.fn(),
    listDmPeerUserIds: vi.fn(),
    listGroupDmPeerUserIds: vi.fn(),
  },
  communityMember: {
    getCoMemberUserIds: vi.fn(),
    getVisibleBotCoMemberUserIds: vi.fn(),
    listMemberUserIds: vi.fn(),
    listServerIdsForUsers: vi.fn(),
  },
  communityMembersResolver: {
    resolveChannelContentRecipientUserIds: vi.fn(),
  },
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "bots-core-test-secret"
const makeEnv = (wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  makeApiEnv(SECRET, { wsFetch })
const req = createRouteRequester(app, SECRET, { token: "tok_core", makeEnv })

describe("community bots core routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ agentId: "bot-1", userId: "owner-1", machineId: "mach-1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "bot-1", isBot: true, ownerUserId: "owner-1", deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ botUserId: "bot-1", machineId: "mach-1", isActive: true })
    q.communityMember.getCoMemberUserIds.mockResolvedValue(["peer-1"])
    q.communityMember.getVisibleBotCoMemberUserIds.mockResolvedValue(["peer-1"])
    q.communityFriendship.getFriendUserIds.mockResolvedValue([])
    q.communityFriendship.listDirectPresencePeersForUsers.mockResolvedValue(new Map())
    q.communityGroupDm.listGroupDmChannelIdsForUser.mockResolvedValue([])
    q.communityBot.listBotScheduleEventIds.mockResolvedValue([])
    q.communityDm.listDmPeerUserIds.mockResolvedValue([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValue([])
    q.communityMember.listMemberUserIds.mockResolvedValue(["owner-1"])
    q.communityMember.listServerIdsForUsers.mockResolvedValue(new Map([["bot-1", ["srv-1"]]]))
    q.communityMachine.listMachinesForUser.mockResolvedValue([])
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValue([])
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValue(["owner-1"])
  })

  it("serves GET /bots for human (with capacity) and bot actor (with handle/backendId)", async () => {
    q.communityBot.listBotsForOwner.mockResolvedValue([
      {
        id: "bot-1",
        name: "Alpha",
        discriminator: "1234",
        description: "Helper",
        image: "/api/community/bots/bot-1/avatar",
        avatarVersion: 2,
        machineId: "mach-1",
        runtime: "claude",
        modelName: "claude-sonnet-4-6",
        reasoningEffort: "medium",
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
        ownerUserId: "owner-1",
        tokenUsageTimeZone: "UTC",
      },
    ])
    q.productPlan.resolveBotsMaxForUser.mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      value: 3,
    })

    const humanRes = await req.human("GET", "/api/community/bots")
    expect(humanRes.status).toBe(200)
    const humanBody = (await humanRes.json()) as {
      bots: Array<{ id: string; image: string; tokenUsageTimeZone?: string }>
      limit: number
      ownedCount: number
      activeCount: number
    }
    expect(humanBody.limit).toBe(3)
    expect(humanBody.ownedCount).toBe(1)
    expect(humanBody.activeCount).toBe(1)
    expect(humanBody.bots[0]?.image).toBe("/api/community/users/bot-1/avatar?v=2")
    expect(humanBody.bots[0]?.tokenUsageTimeZone).toBeUndefined()

    const botRes = await req.bot("GET", "/api/community/bots", { bearer: "crk_test_runner" })
    expect(botRes.status).toBe(200)
    const botBody = (await botRes.json()) as {
      bots: Array<{ handle: string; backendId: string; status: string; parallelCount: number }>
    }
    expect(botBody.bots[0]).toMatchObject({
      handle: "Alpha#1234",
      backendId: "claude",
      status: "idle",
      parallelCount: 0,
    })
  })

  it("computes live status and parallelCount for agent GET /bots (working, custom-status, clones, idle, offline, and WS-DO fallback)", async () => {
    const base = {
      discriminator: "1234", description: "", image: null, avatarVersion: 1, machineId: "mach-1",
      runtime: "claude", modelName: "claude-sonnet-4-6", reasoningEffort: null, runtimeConfigRevision: 1,
      isActive: true, ownerUserId: "owner-1", tokenUsageTimeZone: "UTC",
    }
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { ...base, id: "bot-main-clones", name: "MainClones", presence: "online", statusEmoji: "⚡", statusText: "Working" },
      { ...base, id: "bot-custom", name: "CustomStatus", presence: "online", statusEmoji: "🎧", statusText: "Vibing" },
      { ...base, id: "bot-stopping", name: "StoppingBot", presence: "online", statusEmoji: "🌙", statusText: "Wrapping up" },
      { ...base, id: "bot-idle", name: "IdleBot", presence: "online", statusEmoji: "💤", statusText: "Idle" },
      { ...base, id: "bot-offline", name: "OfflineBot", isActive: false, presence: "offline", statusEmoji: "⚡", statusText: "Working" },
    ])
    const fetchBots = async (fetchFn: (input: string | URL | Request) => Promise<Response>) => {
      const res = await req.bot("GET", "/api/community/bots", {
        bearer: "crk_test_runner",
        env: makeEnv(vi.fn(fetchFn)),
      })
      expect(res.status).toBe(200)
      return ((await res.json()) as { bots: Array<{ id: string; presence: string; status: string; parallelCount: number }> }).bots
    }

    const liveBots = await fetchBots(async (input) =>
      new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname === "/presence/owned-bot-runtime"
        ? Response.json({
            bots: {
              "bot-main-clones": { activityState: "running", workingClones: 2, totalClones: 3 },
              "bot-custom": { activityState: "running", workingClones: 0, totalClones: 0 },
              "bot-stopping": { activityState: "stopping", workingClones: 0, totalClones: 0 },
              "bot-idle": { activityState: "idle", workingClones: 0, totalClones: 1 },
              "bot-offline": { activityState: "running", workingClones: 2, totalClones: 2 },
            },
          })
        : Response.json({ ok: true }),
    )
    expect(liveBots.map(({ id, presence, status, parallelCount }) => ({ id, presence, status, parallelCount }))).toEqual([
      { id: "bot-main-clones", presence: "online", status: "working", parallelCount: 3 },
      { id: "bot-custom", presence: "online", status: "working", parallelCount: 1 },
      { id: "bot-stopping", presence: "online", status: "working", parallelCount: 1 },
      { id: "bot-idle", presence: "online", status: "idle", parallelCount: 0 },
      { id: "bot-offline", presence: "offline", status: "offline", parallelCount: 0 },
    ])

    const fallbackBots = await fetchBots(async () => { throw new Error("ws-do unavailable") })
    expect(fallbackBots.map(({ id, status, parallelCount }) => ({ id, status, parallelCount }))).toEqual([
      { id: "bot-main-clones", status: "working", parallelCount: 1 },
      { id: "bot-custom", status: "idle", parallelCount: 0 },
      { id: "bot-stopping", status: "working", parallelCount: 1 },
      { id: "bot-idle", status: "idle", parallelCount: 0 },
      { id: "bot-offline", status: "offline", parallelCount: 0 },
    ])
  })

  it("serves GET /bots/usage with 30-day window per bot timezone", async () => {
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { id: "bot-1", runtime: "claude", tokenUsageTimeZone: "UTC" },
    ])
    q.communityBot.getBotDailyTokenUsageForOwner.mockResolvedValue(new Map())

    const res = await req.human("GET", "/api/community/bots/usage")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { usageByBotId: Record<string, { days: unknown[] }> }
    expect(body.usageByBotId["bot-1"]?.days).toHaveLength(30)
  })

  it("handles POST /bots capacity 409 and successful 201 creation with bot:added + greet wake", async () => {
    q.productPlan.getBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "free", displayName: "Free" },
      limit: 1,
      ownedCount: 1,
      activeCount: 1,
    })

    const capped = await req.human("POST", "/api/community/bots", {
      body: { name: "Beta", machineId: "mach-1", runtime: "claude", model: "claude-sonnet-4-6" },
    })
    expect(capped.status).toBe(409)

    q.productPlan.getBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 1,
      activeCount: 1,
    })
    q.communityBot.getMachineForOwner.mockResolvedValueOnce({
      id: "mach-1",
      status: "online",
      availableRuntimes: [
        { id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] },
      ],
    })
    q.communityBot.createBot.mockResolvedValueOnce({
      botId: "bot-new",
      name: "Beta",
      discriminator: "5678",
      description: "New helper",
      image: null,
    })
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityDm.createOrGetDM.mockResolvedValueOnce({ id: "dm-1" })
    q.communityBot.getBotWakeContext.mockResolvedValueOnce({
      state: "ready",
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      name: "Beta",
      discriminator: "5678",
    })

    const wsCalls: Array<{ url: string; body: Record<string, unknown> | null }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      wsCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      return Response.json({ sent: 1 })
    })
    const created = await req.human("POST", "/api/community/bots", {
      body: {
        name: "Beta",
        description: "New helper",
        machineId: "mach-1",
        runtime: "claude",
        model: "claude-sonnet-4-6",
      },
      env: makeEnv(wsFetch),
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as { bot: { id: string; presence: string }; dmId: string }
    expect(body.bot.id).toBe("bot-new")
    expect(body.bot.presence).toBe("online")
    expect(body.dmId).toBe("dm-1")
    const pushedBodies = wsCalls.map((call) => call.body)
    expect(pushedBodies).toContainEqual(expect.objectContaining({ type: "bot:added", botId: "bot-new" }))
    expect(pushedBodies).toContainEqual(expect.objectContaining({ type: "agent:event", agentId: "bot-new" }))
    expect(pushedBodies).toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: "bot-new",
        online: true,
      }),
    }))
    expect(pushedBodies).toContainEqual(expect.objectContaining({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot-new", machineId: "mach-1", online: true, state: "idle", clones: [] }],
    }))
  })

  it("handles PATCH /bots/:id avatar cleanup fail-closed 500 and online model switch", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot-1",
      ownerUserId: "owner-1",
      name: "Alpha",
      discriminator: "1234",
      description: "Desc",
      image: "/api/community/bots/bot-1/avatar",
      avatarObjectKey: "bot-avatar/bot-1/objects/old",
      avatarVersion: 2,
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      isActive: true,
    })

    // Without ExecutionContext, avatar clear must fail closed 500 before updateBot.
    const failClosed = await req.human("PATCH", "/api/community/bots/bot-1", {
      body: { image: null },
    })
    expect(failClosed.status).toBe(500)
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()

    // Online model switch persists config and pushes agent:model_switch.
    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    q.communityBot.getMachineForOwner.mockResolvedValueOnce({
      id: "mach-1",
      availableRuntimes: [
        { id: "claude", status: "healthy", models: [{ id: "claude-opus-4-6" }] },
      ],
    })
    q.communityBot.updateBot.mockResolvedValueOnce({
      id: "bot-1",
      name: "Alpha",
      discriminator: "1234",
      description: "Desc",
      image: "/api/community/bots/bot-1/avatar",
      avatarVersion: 2,
      previousAvatarObjectKey: "bot-avatar/bot-1/objects/old",
      previousImage: "/api/community/bots/bot-1/avatar",
    })
    q.communityBot.updateBotRuntimeConfig.mockResolvedValueOnce({ runtimeConfigRevision: 2 })

    const wsFetch = vi.fn(async () => Response.json({ sent: 1 }))
    const { ctx, flush } = makeExecutionCtx()
    const switched = await req.human("PATCH", "/api/community/bots/bot-1", {
      body: { model: "claude-opus-4-6" },
      env: makeEnv(wsFetch),
      execCtx: ctx,
    })
    await flush()
    expect(switched.status).toBe(200)
    const switchBody = (await switched.json()) as {
      bot: { modelName: string; runtimeConfigRevision: number }
      applied: boolean
      application: string
    }
    expect(switchBody.bot.modelName).toBe("claude-opus-4-6")
    expect(switchBody.bot.runtimeConfigRevision).toBe(2)
    expect(switchBody.applied).toBe(true)
    expect(switchBody.application).toBe("next_turn")
  })

  it("validates OpenCode custom provider/model format on PATCH without blocking unrelated edits", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot-oc",
      name: "OpenCodeBot",
      discriminator: "1234",
      description: "",
      image: null,
      avatarVersion: 0,
      avatarObjectKey: null,
      ownerUserId: "owner-1",
      machineId: "mach-1",
      runtime: "opencode",
      modelName: "anthropic/claude-sonnet-4-5",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      isActive: true,
      allowRemoteMachines: true,
    })
    q.communityMachine.isBotOnline.mockResolvedValue(true)
    q.communityBot.getMachineForOwner.mockResolvedValue({
      id: "mach-1",
      availableRuntimes: [
        {
          id: "opencode",
          status: "healthy",
          reasoning: {
            updateMode: "live_next_turn",
            models: [{ id: "anthropic/claude-sonnet-4-5", supportedReasoningEfforts: [] }],
          },
        },
      ],
    })

    const bad = await req.human("PATCH", "/api/community/bots/bot-oc", {
      body: { model: "claude-sonnet-4-5" },
      env: makeEnv(),
    })
    expect(bad.status).toBe(400)
    await expect(bad.json()).resolves.toMatchObject({
      error: expect.objectContaining({
        message: expect.stringContaining("company and model name"),
      }),
    })

    q.communityBot.updateBot.mockResolvedValueOnce({
      id: "bot-oc",
      name: "RenamedBot",
      discriminator: "1234",
      description: "",
      image: null,
      avatarVersion: 0,
      previousAvatarObjectKey: null,
      previousImage: null,
    })
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Owner", discriminator: "0001" })
    q.communityUserProfile.getProfile.mockResolvedValueOnce(null)
    const renamed = await req.human("PATCH", "/api/community/bots/bot-oc", {
      body: { name: "RenamedBot" },
      env: makeEnv(),
    })
    expect(renamed.status).toBe(200)

    // Universal safe-char rejection on free-form runtimes and provider/model enforcement on pi/pi-durable.
    for (const [runtimeId, badModel, expectedFragment] of [
      ["claude", "--bad-flag", "Use only letters, numbers"],
      ["pi", "claude-sonnet-4-5", "company and model name"],
      ["pi-durable", "gpt-5", "company and model name"],
    ] as const) {
      q.communityBot.getBotOwnedBy.mockResolvedValueOnce({
        id: `bot-${runtimeId}`,
        name: "TestBot",
        discriminator: "1234",
        description: "",
        image: null,
        avatarVersion: 0,
        avatarObjectKey: null,
        ownerUserId: "owner-1",
        machineId: "mach-1",
        runtime: runtimeId,
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        allowRemoteMachines: true,
      })
      q.communityBot.getMachineForOwner.mockResolvedValueOnce({
        id: "mach-1",
        availableRuntimes: [{ id: runtimeId, status: "healthy" }],
      })
      const invalid = await req.human("PATCH", `/api/community/bots/bot-${runtimeId}`, {
        body: { model: badModel },
        env: makeEnv(),
      })
      expect(invalid.status).toBe(400)
      await expect(invalid.json()).resolves.toMatchObject({
        error: expect.objectContaining({
          message: expect.stringContaining(expectedFragment),
        }),
      })
    }
  })

  it("handles DELETE /bots/:id fail-closed 500 without ctx and bounded fanout + 204 with ctx", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot-1",
      ownerUserId: "owner-1",
      avatarObjectKey: "bot-avatar/bot-1/objects/a1",
      machineId: "mach-1",
    })
    q.communityBot.listBotServerMemberships.mockResolvedValue(["srv-1", "srv-2", "srv-3"])
    q.communityBot.listBotChannelFollowTargets.mockResolvedValue([
      { channelId: "ch-1", serverId: "srv-1" },
    ])
    q.communityBot.listBotScheduleEventIds.mockResolvedValue(["sch-1", "sch-2"])
    q.communityGroupDm.listGroupDmChannelIdsForUser.mockResolvedValue(["gdm-1"])
    q.communityFriendship.listDirectPresencePeersForUsers.mockResolvedValue(
      new Map([
        [
          "bot-1",
          {
            friendIds: ["peer-1"],
            dmPeerIds: [],
            groupDmPeerIds: ["peer-2"],
            allPeerIds: ["peer-1", "peer-2"],
          },
        ],
      ]),
    )
    q.communityBot.softDeleteBot.mockResolvedValue(true)

    const noCtx = await req.human("DELETE", "/api/community/bots/bot-1")
    expect(noCtx.status).toBe(500)
    expect(q.communityBot.softDeleteBot).not.toHaveBeenCalled()

    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1 }),
    )
    const env = makeEnv(wsFetch)
    const { ctx, flush } = makeExecutionCtx()
    const deleted = await req.human("DELETE", "/api/community/bots/bot-1", { env, execCtx: ctx })
    await flush()
    expect(deleted.status).toBe(204)
    expect(env.COMMUNITY_MEDIA.delete).toHaveBeenCalledWith([
      "bot-avatar/bot-1/objects/a1",
      "bot-avatar/bot-1",
    ])
    const wsRequests = wsFetch.mock.calls.map(([input, init]) => ({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    }))
    const syncAlarmCalls = wsRequests.filter((entry) => entry.url.includes("/owner-schedule/owner-1/sync-alarm"))
    expect(syncAlarmCalls).toHaveLength(1)
    expect(syncAlarmCalls[0]?.body).toEqual({
      ownerUserId: "owner-1",
      eventId: "sch-1",
      eventIds: ["sch-1", "sch-2"],
      reason: "deleted",
    })
    const presenceCalls = wsRequests.filter(
      (entry) => entry.body?.message?.type === WS_EVENTS.PRESENCE_UPDATE,
    )
    expect(presenceCalls).toHaveLength(1)
    expect(presenceCalls[0]?.body).toMatchObject({
      userIds: expect.arrayContaining(["peer-1", "peer-2", "owner-1"]),
      message: expect.objectContaining({
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: "bot-1",
        online: false,
      }),
    })
    const groupLeaveCalls = wsRequests.filter(
      (entry) => entry.body?.message?.type === WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    )
    expect(groupLeaveCalls).toHaveLength(1)
    expect(groupLeaveCalls[0]?.body?.message).toMatchObject({
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      channelId: "gdm-1",
      serverId: null,
      userId: "bot-1",
      relation: "access",
      present: false,
    })
    const deliveriesCalls = wsRequests.filter((entry) => entry.url.endsWith("/broadcast/community/deliveries"))
    expect(deliveriesCalls).toHaveLength(1)
    expect(deliveriesCalls[0]?.body).toEqual({
      deliveries: [
        {
          userId: "owner-1",
          event: expect.objectContaining({
            type: WS_EVENTS.BOT_RUNTIME_UPDATE,
            bots: [],
            removedBotIds: ["bot-1"],
          }),
        },
        {
          userId: "owner-1",
          event: expect.objectContaining({
            type: WS_EVENTS.BOT_FOLLOW_UPDATE,
            channelId: "ch-1",
            serverId: "srv-1",
            botId: "bot-1",
            state: "unfollowed",
          }),
        },
      ],
    })
    expect(wsRequests).toContainEqual({
      url: expect.stringContaining("/community-machine/by-id/mach-1/push"),
      body: {
        type: "bot:removed",
        botId: "bot-1",
        reason: "deleted",
      },
    })
  })

  it("handles PATCH /bots/:id/active capacity 409 and deactivation presence push", async () => {
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "capacity",
      capacity: {
        plan: { id: "free", displayName: "Free" },
        limit: 1,
        ownedCount: 2,
        activeCount: 1,
      },
    })
    const capped = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: true },
    })
    expect(capped.status).toBe(409)

    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: {
        id: "bot-1",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        isActive: false,
      },
    })
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([
      { botUserId: "bot-1", statusEmoji: null, statusText: null },
    ])
    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1 }),
    )
    const deactivated = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: false },
      env: makeEnv(wsFetch),
    })
    expect(deactivated.status).toBe(200)
    await expect(deactivated.json()).resolves.toEqual({
      bot: { id: "bot-1", isActive: false },
      changed: true,
    })
    const bodies = wsFetch.mock.calls.map(([, init]) => String(init?.body ?? ""))
    expect(bodies.some((text) => text.includes(WS_EVENTS.PRESENCE_UPDATE))).toBe(true)
    const parsedCalls = wsFetch.mock.calls.map(([input, init]) => ({
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    }))
    const parsedBodies = parsedCalls.map((call) => call.body).filter(Boolean)
    expect(parsedBodies).toContainEqual({
      type: "bot:removed",
      botId: "bot-1",
    })
    expect(parsedBodies).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          type: WS_EVENTS.STATUS_UPDATE,
          userId: "bot-1",
          statusEmoji: null,
          statusText: null,
        }),
      }),
    )
    expect(parsedCalls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/presence/room-change"),
        body: { serverIds: ["srv-1"], userId: "bot-1", online: false },
      }),
    )
    expect(parsedBodies).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [],
        removedBotIds: ["bot-1"],
      }),
    )

    // Deactivation preserving custom owner status skips STATUS_UPDATE(null, null)
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: {
        id: "bot-1",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        isActive: false,
      },
    })
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([])
    const customStatusFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1 }),
    )
    const customDeactivated = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: false },
      env: makeEnv(customStatusFetch),
    })
    expect(customDeactivated.status).toBe(200)
    expect(
      customStatusFetch.mock.calls.some(([, init]) =>
        String(init?.body ?? "").includes(WS_EVENTS.STATUS_UPDATE)),
    ).toBe(false)

    // Transient D1 error during preset clear fails open: HTTP 200 + full teardown still runs
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: {
        id: "bot-1",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        isActive: false,
      },
    })
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockRejectedValueOnce(
      new Error("d1_preset_clear_transient"),
    )
    const errPresetFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1 }),
    )
    const errPresetDeactivated = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: false },
      env: makeEnv(errPresetFetch),
    })
    expect(errPresetDeactivated.status).toBe(200)
    const errPresetCalls = errPresetFetch.mock.calls.map(([input, init]) => ({
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    }))
    const errPresetBodies = errPresetCalls.map((call) => call.body).filter(Boolean)
    expect(errPresetBodies).toContainEqual({ type: "bot:removed", botId: "bot-1" })
    expect(errPresetBodies).not.toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ type: WS_EVENTS.STATUS_UPDATE }),
      }),
    )
    expect(errPresetCalls).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/presence/room-change"),
        body: { serverIds: ["srv-1"], userId: "bot-1", online: false },
      }),
    )
    expect(errPresetBodies).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [],
        removedBotIds: ["bot-1"],
      }),
    )

    // Re-activation on an online machine emits bot:added, online PRESENCE_UPDATE, and BOT_RUNTIME_UPDATE upsert
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: {
        id: "bot-1",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        name: "Alpha",
        discriminator: "1234",
        description: "Helper",
        isActive: true,
      },
    })
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    const reactivateFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1 }),
    )
    const reactivated = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: true },
      env: makeEnv(reactivateFetch),
    })
    expect(reactivated.status).toBe(200)
    const reactivatedBodies = reactivateFetch.mock.calls
      .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : null))
      .filter(Boolean)
    expect(reactivatedBodies).toContainEqual(expect.objectContaining({ type: "bot:added", botId: "bot-1" }))
    expect(reactivatedBodies).toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: "bot-1",
        online: true,
      }),
    }))
    expect(reactivatedBodies).toContainEqual(expect.objectContaining({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot-1", machineId: "mach-1", online: true, state: "idle", clones: [] }],
    }))
  })

  it("fails closed with 403 for machine credentials on GET and POST /api/community/bots", async () => {
    const listBlocked = await req.bot("GET", "/api/community/bots", {
      bearer: "cmk_valid",
      headers: { [WORK_THREAD_HEADER]: "wt-1" },
    })
    expect(listBlocked.status).toBe(403)

    const createBlocked = await req.human("POST", "/api/community/bots", {
      headers: { Authorization: "Bearer cmk_valid" },
      body: { name: "Nope" },
    })
    expect(createBlocked.status).toBe(403)
  })

  it("prefers User DO runtime online SSOT over stale D1 presence in both directions on GET /bots", async () => {
    q.communityBot.listBotsForOwner.mockResolvedValueOnce([
      { id: "bot-came-online", name: "OnlineBot", discriminator: "0001", machineId: "mach-1", runtime: "claude", modelName: null, reasoningEffort: null, isActive: true, presence: "offline" },
      { id: "bot-went-offline", name: "OfflineBot", discriminator: "0002", machineId: "mach-1", runtime: "claude", modelName: null, reasoningEffort: null, isActive: true, presence: "online", statusEmoji: "⚡", statusText: "Thinking" },
    ])
    const wsFetch = vi.fn(async () => Response.json({
      bots: {
        "bot-came-online": { online: true, activityState: "running", workingClones: 1, totalClones: 1 },
        "bot-went-offline": { online: false, activityState: "idle", workingClones: 0, totalClones: 0 },
      },
    }))
    const res = await req.bot("GET", "/api/community/bots", {
      bearer: "crk_valid",
      env: makeEnv(wsFetch),
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      bots: [
        { id: "bot-came-online", presence: "online", status: "working", parallelCount: 2 },
        { id: "bot-went-offline", presence: "offline", status: "offline", parallelCount: 0 },
      ],
    })
  })

  it("persists allowRemoteMachines on create/patch and fans out local_clones:teardown_remote on disable and delete", async () => {
    q.productPlan.getBotCapacitySummary.mockResolvedValue({ ownedCount: 0, activeCount: 0, limit: 5, plan: { id: "pro", displayName: "Pro" }, isFounder: false })
    q.communityBot.getMachineForOwner.mockResolvedValue({ id: "cm_A", displayName: "A", status: "online", availableRuntimes: [{ id: "claude", status: "healthy" }] })
    q.communityBot.createBot.mockResolvedValue({ botId: "bot-rem", name: "Rem", discriminator: "1001", description: "", image: null })
    q.user.getUserPublic.mockResolvedValue({ id: "owner-1", name: "gus", discriminator: "1813" })
    q.communityBot.getBotWakeContext.mockResolvedValue({ state: "bot_inactive" })
    const createRes = await req.human("POST", "/api/community/bots", {
      body: { name: "Rem", machineId: "cm_A", runtime: "claude", allowRemoteMachines: false, greet: false },
    })
    expect(createRes.status).toBe(201)
    expect(q.communityBot.createBot).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allowRemoteMachines: false }))
    expect(await createRes.json()).toMatchObject({ bot: { id: "bot-rem", allowRemoteMachines: false } })

    const pushed: Array<{ url: string; body: unknown }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      pushed.push({ url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, body: init?.body ? JSON.parse(String(init.body)) : null })
      return Response.json({ sent: 1 })
    })
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-rem", name: "Rem", discriminator: "1001", description: "", image: null, avatarVersion: 0, avatarObjectKey: null, ownerUserId: "owner-1", machineId: "cm_A", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true, allowRemoteMachines: true })
    q.communityBot.updateBot.mockResolvedValue({ botId: "bot-rem", name: "Rem", discriminator: "1001", description: "", image: null, avatarVersion: 0, previousImage: null, previousAvatarObjectKey: null })
    q.communityBot.updateBotAllowRemoteMachines.mockResolvedValue(true)
    q.communityMachine.listMachinesForUser.mockResolvedValue([
      { id: "cm_A", status: "online" },
      { id: "cm_B", status: "online" },
      { id: "cm_C", status: "offline" },
    ])

    const patchRes = await req.human("PATCH", "/api/community/bots/bot-rem", {
      body: { allowRemoteMachines: false }, env: makeEnv(wsFetch),
    })
    expect(patchRes.status).toBe(200)
    expect(await patchRes.json()).toMatchObject({ bot: { id: "bot-rem", allowRemoteMachines: false } })
    expect(q.communityBot.updateBotAllowRemoteMachines).toHaveBeenCalledWith(expect.anything(), "bot-rem", "owner-1", false)
    const patchTeardowns = pushed.filter((p) => (p.body as { type?: string })?.type === "local_clones:teardown_remote")
    expect(patchTeardowns.map((p) => p.url).sort()).toEqual([
      expect.stringContaining("/community-machine/by-id/cm_A/push"),
      expect.stringContaining("/community-machine/by-id/cm_B/push"),
    ])

    pushed.length = 0
    q.communityBot.listBotServerMemberships.mockResolvedValue([])
    q.communityBot.listBotChannelFollowTargets.mockResolvedValue([])
    q.communityBot.softDeleteBot.mockResolvedValue(true)
    const { ctx } = makeExecutionCtx()
    const delRes = await req.human("DELETE", "/api/community/bots/bot-rem", {
      env: makeEnv(wsFetch), execCtx: ctx,
    })
    expect(delRes.status).toBe(204)
    expect(pushed.some((p) => p.url.includes("/cm_A/push") && (p.body as { type?: string })?.type === "bot:removed")).toBe(true)
    const delTeardowns = pushed.filter((p) => (p.body as { type?: string })?.type === "local_clones:teardown_remote")
    expect(delTeardowns).toHaveLength(1)
    expect(delTeardowns[0]!.url).toContain("/community-machine/by-id/cm_B/push")

    pushed.length = 0
    q.communityBot.setBotActive.mockResolvedValue({
      state: "updated",
      bot: { id: "bot-rem", name: "Rem", discriminator: "1001", description: "", image: null, ownerUserId: "owner-1", machineId: "cm_A", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: false, allowRemoteMachines: true },
    })
    const deactRes = await req.human("PATCH", "/api/community/bots/bot-rem/active", {
      body: { active: false }, env: makeEnv(wsFetch),
    })
    expect(deactRes.status).toBe(200)
    const deactTeardowns = pushed.filter((p) => (p.body as { type?: string })?.type === "local_clones:teardown_remote")
    expect(deactTeardowns).toHaveLength(1)
    expect(deactTeardowns[0]!.url).toContain("/community-machine/by-id/cm_B/push")
    expect((deactTeardowns[0]!.body as { issuedAt?: number }).issuedAt).toBeTypeOf("number")
  })

  it("defaults allowRemoteMachines to true, persists canonical reasoningEffort, creates owner DM, and skips greet wake when greet is false", async () => {
    q.productPlan.getBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 0,
      activeCount: 0,
    })
    q.communityBot.getMachineForOwner.mockResolvedValueOnce({
      id: "mach-1",
      status: "online",
      availableRuntimes: [
        {
          id: "claude",
          status: "healthy",
          models: [{ id: "claude-sonnet-4-6" }],
          reasoning: {
            defaultModelId: "claude-sonnet-4-6",
            models: [
              {
                id: "claude-sonnet-4-6",
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: [
                  { value: "low", label: "Low" },
                  { value: "medium", label: "Medium" },
                  { value: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
    })
    q.communityBot.createBot.mockResolvedValueOnce({
      botId: "bot-onboard",
      name: "Butler",
      discriminator: "4242",
      description: "Primary household assistant",
      image: null,
    })
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityDm.createOrGetDM.mockResolvedValueOnce({ id: "dm-onboard" })

    const wsCalls: Array<{ url: string; body: unknown }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      wsCalls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      return Response.json({ sent: 1 })
    })

    const created = await req.human("POST", "/api/community/bots", {
      body: {
        name: "Butler",
        description: "Primary household assistant",
        machineId: "mach-1",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
        greet: false,
      },
      env: makeEnv(wsFetch),
    })

    expect(created.status).toBe(201)
    expect(q.communityBot.createBot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        allowRemoteMachines: true,
        reasoningEffort: "high",
      }),
    )
    expect(await created.json()).toMatchObject({
      bot: {
        id: "bot-onboard",
        allowRemoteMachines: true,
        reasoningEffort: "high",
        presence: "online",
      },
      dmId: "dm-onboard",
    })
    expect(wsCalls).toContainEqual({
      url: expect.stringContaining("/community-machine/by-id/mach-1/push"),
      body: expect.objectContaining({
        type: "bot:added",
        botId: "bot-onboard",
      }),
    })
    expect(wsCalls.map((c) => c.body)).toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: "bot-onboard",
        online: true,
      }),
    }))
    expect(wsCalls.map((c) => c.body)).toContainEqual(expect.objectContaining({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot-onboard", machineId: "mach-1", online: true, state: "idle", clones: [] }],
    }))
    expect(wsCalls.map((c) => c.body)).not.toContainEqual(expect.objectContaining({ type: "agent:event" }))
    expect(q.communityBot.getBotWakeContext).not.toHaveBeenCalled()

    // Greet wake failure still emits online presence + owned-bot-runtime upsert and returns 201 with presence: "online"
    q.productPlan.getBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 1,
      activeCount: 1,
    })
    q.communityBot.getMachineForOwner.mockResolvedValueOnce({
      id: "mach-1",
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
    })
    q.communityBot.createBot.mockResolvedValueOnce({
      botId: "bot-greet-err",
      name: "ResilientBot",
      discriminator: "0009",
      description: "",
      image: null,
    })
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityDm.createOrGetDM.mockResolvedValueOnce({ id: "dm-resilient" })
    q.communityBot.getBotWakeContext.mockRejectedValueOnce(new Error("greet_lookup_failed"))
    const greetErrCalls: unknown[] = []
    const greetErrFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string") greetErrCalls.push(JSON.parse(init.body))
      return Response.json({ sent: 1 })
    })
    const greetErrRes = await req.human("POST", "/api/community/bots", {
      body: { name: "ResilientBot", machineId: "mach-1", runtime: "claude", model: "claude-sonnet-4-6", greet: true },
      env: makeEnv(greetErrFetch),
    })
    expect(greetErrRes.status).toBe(201)
    expect(await greetErrRes.json()).toMatchObject({ bot: { id: "bot-greet-err", presence: "online" } })
    expect(greetErrCalls).toContainEqual(expect.objectContaining({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot-greet-err", machineId: "mach-1", online: true, state: "idle", clones: [] }],
    }))
    expect(greetErrCalls).toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: "bot-greet-err",
        online: true,
      }),
    }))
  })

  it("accepts Claude --effort on Default and custom explicit model IDs via adapter_suggestions", async () => {
    const claudeRuntime = {
      id: "claude",
      status: "healthy",
      reasoning: {
        catalogOrigin: "adapter_suggestions",
        updateMode: "context_preserving_restart",
        models: ["opus", "sonnet", "haiku"].map((id) => ({
          id,
          supportedReasoningEfforts: [
            { value: "low" },
            { value: "medium" },
            { value: "high" },
            { value: "xhigh" },
            { value: "max" },
          ],
        })),
      },
    }
    q.productPlan.getBotCapacitySummary.mockResolvedValue({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 0,
      activeCount: 0,
    })
    q.communityBot.getMachineForOwner.mockResolvedValue({
      id: "mach-1",
      status: "online",
      availableRuntimes: [claudeRuntime],
    })
    q.communityBot.createBot.mockResolvedValue({
      botId: "bot-claude-effort",
      name: "ClaudeBot",
      discriminator: "1234",
      description: "Claude helper",
      image: null,
    })
    q.user.getUserPublic.mockResolvedValue({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityDm.createOrGetDM.mockResolvedValue({ id: "dm-claude" })
    const wsFetch = vi.fn(async () => Response.json({ sent: 1 }))

    const defaultModelRes = await req.human("POST", "/api/community/bots", {
      body: {
        name: "ClaudeBot",
        description: "Claude helper",
        machineId: "mach-1",
        runtime: "claude",
        model: null,
        reasoningEffort: "xhigh",
        greet: false,
      },
      env: makeEnv(wsFetch),
    })
    expect(defaultModelRes.status).toBe(201)

    const customModelRes = await req.human("POST", "/api/community/bots", {
      body: {
        name: "ClaudeBot",
        description: "Claude helper",
        machineId: "mach-1",
        runtime: "claude",
        model: "claude-opus-5-6",
        reasoningEffort: "max",
        greet: false,
      },
      env: makeEnv(wsFetch),
    })
    expect(customModelRes.status).toBe(201)

    const unsupportedEffortRes = await req.human("POST", "/api/community/bots", {
      body: {
        name: "ClaudeBot",
        description: "Claude helper",
        machineId: "mach-1",
        runtime: "claude",
        model: "claude-opus-5-6",
        reasoningEffort: "minimal",
        greet: false,
      },
      env: makeEnv(wsFetch),
    })
    expect(unsupportedEffortRes.status).toBe(400)
  })

  it("emits BOT_FOLLOW_UPDATE on PATCH /bots/:id/active deactivate and activate", async () => {
    const botRow = {
      id: "bot-1",
      ownerUserId: "owner-1",
      name: "Alpha",
      discriminator: "1234",
      description: "Helper",
      image: "/api/community/bots/bot-1/avatar",
      avatarVersion: 2,
      machineId: "mach-1",
      runtime: "claude",
    }
    q.user.getUserPublic.mockResolvedValue({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityMachine.isBotOnline.mockResolvedValue(true)
    q.communityBot.listBotChannelFollowTargets.mockResolvedValue([
      { channelId: "ch-1", serverId: "srv-1" },
      { channelId: "dm-1", serverId: null },
    ])

    const captured: Array<Record<string, unknown>> = []
    const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string") captured.push(JSON.parse(init.body) as Record<string, unknown>)
      return Response.json({ sent: 1 })
    })

    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: { ...botRow, isActive: false },
    })
    const offRes = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: false },
      env: makeEnv(wsFetch),
    })
    expect(offRes.status).toBe(200)
    const offDeliveries = captured.flatMap((b) => (Array.isArray(b.deliveries) ? b.deliveries : []))
    expect(offDeliveries).toEqual([
      {
        userId: "owner-1",
        event: expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "ch-1",
          serverId: "srv-1",
          botId: "bot-1",
          state: "unfollowed",
        }),
      },
      {
        userId: "owner-1",
        event: expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "dm-1",
          serverId: null,
          botId: "bot-1",
          state: "unfollowed",
        }),
      },
    ])

    captured.length = 0
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: { ...botRow, isActive: true },
    })
    const onRes = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: true },
      env: makeEnv(wsFetch),
    })
    expect(onRes.status).toBe(200)
    const onDeliveries = captured.flatMap((b) => (Array.isArray(b.deliveries) ? b.deliveries : []))
    expect(onDeliveries).toEqual([
      {
        userId: "owner-1",
        event: expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "ch-1",
          serverId: "srv-1",
          botId: "bot-1",
          state: "following",
          bot: {
            name: "Alpha",
            discriminator: "1234",
            avatar: "/api/community/users/bot-1/avatar?v=2",
          },
        }),
      },
      {
        userId: "owner-1",
        event: expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "dm-1",
          serverId: null,
          botId: "bot-1",
          state: "following",
        }),
      },
    ])

    // Post-commit D1 read error in follow fan-out never fails PATCH /bots/:id/active with HTTP 500
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: { ...botRow, isActive: false },
    })
    q.communityBot.listBotChannelFollowTargets.mockRejectedValueOnce(new Error("d1 transient"))
    const resilientOff = await req.human("PATCH", "/api/community/bots/bot-1/active", {
      body: { active: false },
      env: makeEnv(wsFetch),
    })
    expect(resilientOff.status).toBe(200)
  })

  it(
    "broadcasts BOT_MODEL_CHANGED when PATCH /bots/:id changes only reasoningEffort or allowRemoteMachines",
    async () => {
    const baseBot = {
      id: "bot-1",
      ownerUserId: "owner-1",
      name: "Alpha",
      discriminator: "1234",
      description: "Helper",
      image: null,
      avatarVersion: 0,
      avatarObjectKey: null,
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-opus-4-6",
      reasoningEffort: "medium",
      runtimeConfigRevision: 3,
      isActive: true,
      allowRemoteMachines: true,
    }
    q.communityBot.getBotOwnedBy.mockResolvedValue(baseBot)
    q.communityBot.updateBot.mockResolvedValue({
      name: "Alpha",
      discriminator: "1234",
      description: "Helper",
      image: null,
      avatarVersion: 0,
      previousImage: null,
      previousAvatarObjectKey: null,
    })
    q.communityBot.getMachineForOwner.mockResolvedValue({
      id: "mach-1",
      availableRuntimes: [
        {
          id: "claude",
          status: "healthy",
          reasoning: {
            updateMode: "restart",
            models: [
              {
                id: "claude-opus-4-6",
                supportedReasoningEfforts: [{ value: "medium" }, { value: "high" }],
              },
            ],
          },
        },
      ],
    })
    q.communityBot.updateBotRuntimeConfig.mockResolvedValue({ runtimeConfigRevision: 4 })
    q.communityBot.updateBotAllowRemoteMachines.mockResolvedValue(true)

    const events: Array<Record<string, unknown>> = []
    const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string") events.push(JSON.parse(init.body) as Record<string, unknown>)
      return Response.json({ sent: 1 })
    })

    // 1. reasoningEffort-only change while bot is offline
    q.communityMachine.isBotOnline.mockResolvedValueOnce(false)
    const effortOfflineRes = await req.human("PATCH", "/api/community/bots/bot-1", {
      body: { reasoningEffort: "high" },
      env: makeEnv(wsFetch),
    })
    expect(effortOfflineRes.status).toBe(200)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.BOT_MODEL_CHANGED,
        botId: "bot-1",
        runtimeConfigRevision: 4,
      }),
    )

    // 2. allowRemoteMachines-only change
    events.length = 0
    const remoteRes = await req.human("PATCH", "/api/community/bots/bot-1", {
      body: { allowRemoteMachines: false },
      env: makeEnv(wsFetch),
    })
    expect(remoteRes.status).toBe(200)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.BOT_MODEL_CHANGED,
        botId: "bot-1",
        runtimeConfigRevision: 3,
      }),
    )
  })

  it("formats PATCH thinking effort errors with Extra high and plain thinking effort copy", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot-eff",
      name: "EffortBot",
      discriminator: "1234",
      description: "",
      image: null,
      ownerUserId: "owner-1",
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: "medium",
      runtimeConfigRevision: 1,
      isActive: true,
      allowRemoteMachines: true,
    })
    q.communityBot.getMachineForOwner.mockResolvedValue({
      id: "mach-1",
      status: "online",
      availableRuntimes: [
        {
          id: "claude",
          status: "healthy",
          reasoning: {
            updateMode: "live_next_turn",
            models: [
              {
                id: "claude-sonnet-4-6",
                supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }],
              },
            ],
          },
        },
      ],
    })

    const badRes = await req.human("PATCH", "/api/community/bots/bot-eff", {
      body: { reasoningEffort: "xhigh" },
      env: makeEnv(),
    })
    expect(badRes.status).toBe(400)
    const badJson = (await badRes.json()) as { error: { message: string } }
    expect(badJson.error.message).toContain('Thinking effort "Extra high"')
    expect(badJson.error.message).not.toContain("xhigh")
    expect(badJson.error.message).not.toContain("Reasoning effort")

    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    q.communityBot.updateBotRuntimeConfig.mockRejectedValueOnce(new Error("D1 unavailable"))
    const failRes = await req.human("PATCH", "/api/community/bots/bot-eff", {
      body: { reasoningEffort: "high" },
      env: makeEnv(),
    })
    expect(failRes.status).toBe(500)
    const failJson = (await failRes.json()) as { error: { message: string } }
    expect(failJson.error.message).toBe("Couldn't save thinking effort settings. Try again.")
  })
})
