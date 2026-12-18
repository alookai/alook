import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  WORK_THREAD_HEADER,
  WS_EVENTS,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockIsBotOnline = vi.fn()
const mockListBotsForOwner = vi.fn()
const mockGetBotDailyTokenUsageForOwner = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetMachineForOwner = vi.fn()
const mockCreateBot = vi.fn()
const mockUpdateBot = vi.fn()
const mockUpdateBotRuntimeConfig = vi.fn()
const mockSoftDeleteBot = vi.fn()
const mockListBotServerMemberships = vi.fn()
const mockListBotChannelFollowTargets = vi.fn()
const mockSetBotActive = vi.fn()
const mockGetBotWakeContext = vi.fn()
const mockResolveBotsMaxForUser = vi.fn()
const mockGetBotCapacitySummary = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetProfile = vi.fn()
const mockEnsureNewSiblingBotFriendships = vi.fn()
const mockCreateOrGetDM = vi.fn()
const mockGetCoMemberUserIds = vi.fn()
const mockGetFriendUserIds = vi.fn()
const mockListDmPeerUserIds = vi.fn()
const mockListGroupDmPeerUserIds = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockResolveChannelContentRecipientUserIds = vi.fn()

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
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
        isBotOnline: (...args: unknown[]) => mockIsBotOnline(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        listBotsForOwner: (...args: unknown[]) => mockListBotsForOwner(...args),
        getBotDailyTokenUsageForOwner: (...args: unknown[]) =>
          mockGetBotDailyTokenUsageForOwner(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        getMachineForOwner: (...args: unknown[]) => mockGetMachineForOwner(...args),
        createBot: (...args: unknown[]) => mockCreateBot(...args),
        updateBot: (...args: unknown[]) => mockUpdateBot(...args),
        updateBotRuntimeConfig: (...args: unknown[]) => mockUpdateBotRuntimeConfig(...args),
        softDeleteBot: (...args: unknown[]) => mockSoftDeleteBot(...args),
        listBotServerMemberships: (...args: unknown[]) => mockListBotServerMemberships(...args),
        listBotChannelFollowTargets: (...args: unknown[]) =>
          mockListBotChannelFollowTargets(...args),
        setBotActive: (...args: unknown[]) => mockSetBotActive(...args),
        getBotWakeContext: (...args: unknown[]) => mockGetBotWakeContext(...args),
      },
      productPlan: {
        ...actual.queries.productPlan,
        resolveBotsMaxForUser: (...args: unknown[]) => mockResolveBotsMaxForUser(...args),
        getBotCapacitySummary: (...args: unknown[]) => mockGetBotCapacitySummary(...args),
      },
      user: {
        ...actual.queries.user,
        getUserPublic: (...args: unknown[]) => mockGetUserPublic(...args),
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityUserProfile: {
        ...actual.queries.communityUserProfile,
        getProfile: (...args: unknown[]) => mockGetProfile(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        ensureNewSiblingBotFriendships: (...args: unknown[]) =>
          mockEnsureNewSiblingBotFriendships(...args),
        getFriendUserIds: (...args: unknown[]) => mockGetFriendUserIds(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        createOrGetDM: (...args: unknown[]) => mockCreateOrGetDM(...args),
        listDmPeerUserIds: (...args: unknown[]) => mockListDmPeerUserIds(...args),
        listGroupDmPeerUserIds: (...args: unknown[]) => mockListGroupDmPeerUserIds(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getCoMemberUserIds: (...args: unknown[]) => mockGetCoMemberUserIds(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
      },
      communityMembersResolver: {
        ...actual.queries.communityMembersResolver,
        resolveChannelContentRecipientUserIds: (...args: unknown[]) =>
          mockResolveChannelContentRecipientUserIds(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "bots-core-test-secret"

function makeCookie(token = "tok_core"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(
  wsFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = vi.fn(
    async () => Response.json({ sent: 1 }),
  ),
): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { delete: vi.fn(async () => undefined) } as unknown as R2Bucket,
    WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

function makeExecutionCtx() {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise)
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext,
    flush: async () => {
      await Promise.all(pending)
    },
  }
}

describe("community bots core routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "owner-1",
      email: "owner@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      agentId: "bot-1",
      userId: "owner-1",
      machineId: "mach-1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "mach-1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({
      id: "bot-1",
      isBot: true,
      ownerUserId: "owner-1",
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValue({
      botUserId: "bot-1",
      machineId: "mach-1",
      isActive: true,
    })
    mockGetCoMemberUserIds.mockResolvedValue(["peer-1"])
    mockGetFriendUserIds.mockResolvedValue([])
    mockListDmPeerUserIds.mockResolvedValue([])
    mockListGroupDmPeerUserIds.mockResolvedValue([])
    mockListMemberUserIds.mockResolvedValue(["owner-1"])
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["owner-1"])
  })

  it("serves GET /bots for human (with capacity) and bot actor (with handle/backendId)", async () => {
    mockListBotsForOwner.mockResolvedValue([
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
    mockResolveBotsMaxForUser.mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      value: 3,
    })

    const humanRes = await app.request(
      "https://alook.ai/api/community/bots",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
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

    const botRes = await app.request(
      "https://alook.ai/api/community/bots",
      {
        headers: { Authorization: "Bearer crk_test_runner" },
      },
      makeEnv(),
    )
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
    mockListBotsForOwner.mockResolvedValue([
      { ...base, id: "bot-main-clones", name: "MainClones", presence: "online", statusEmoji: "⚡", statusText: "Working" },
      { ...base, id: "bot-custom", name: "CustomStatus", presence: "online", statusEmoji: "🎧", statusText: "Vibing" },
      { ...base, id: "bot-stopping", name: "StoppingBot", presence: "online", statusEmoji: "🌙", statusText: "Wrapping up" },
      { ...base, id: "bot-idle", name: "IdleBot", presence: "online", statusEmoji: "💤", statusText: "Idle" },
      { ...base, id: "bot-offline", name: "OfflineBot", isActive: false, presence: "offline", statusEmoji: "⚡", statusText: "Working" },
    ])
    const fetchBots = async (fetchFn: (req: string | Request) => Promise<Response>) => {
      const res = await app.request(
        "https://alook.ai/api/community/bots",
        { headers: { Authorization: "Bearer crk_test_runner" } },
        { ...makeEnv(), WS_DO_WORKER: { fetch: vi.fn(fetchFn) } as unknown as Fetcher },
      )
      expect(res.status).toBe(200)
      return ((await res.json()) as { bots: Array<{ id: string; presence: string; status: string; parallelCount: number }> }).bots
    }

    const liveBots = await fetchBots(async (req) =>
      new URL(typeof req === "string" ? req : req.url).pathname === "/presence/owned-bot-runtime"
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
    mockListBotsForOwner.mockResolvedValue([
      { id: "bot-1", runtime: "claude", tokenUsageTimeZone: "UTC" },
    ])
    mockGetBotDailyTokenUsageForOwner.mockResolvedValue(new Map())

    const res = await app.request(
      "https://alook.ai/api/community/bots/usage",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { usageByBotId: Record<string, { days: unknown[] }> }
    expect(body.usageByBotId["bot-1"]?.days).toHaveLength(30)
  })

  it("handles POST /bots capacity 409 and successful 201 creation with bot:added + greet wake", async () => {
    mockGetBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "free", displayName: "Free" },
      limit: 1,
      ownedCount: 1,
      activeCount: 1,
    })

    const capped = await app.request(
      "https://alook.ai/api/community/bots",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          name: "Beta",
          machineId: "mach-1",
          runtime: "claude",
          model: "claude-sonnet-4-6",
        }),
      },
      makeEnv(),
    )
    expect(capped.status).toBe(409)

    mockGetBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 1,
      activeCount: 1,
    })
    mockGetMachineForOwner.mockResolvedValueOnce({
      id: "mach-1",
      status: "online",
      availableRuntimes: [
        { id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] },
      ],
    })
    mockCreateBot.mockResolvedValueOnce({
      botId: "bot-new",
      name: "Beta",
      discriminator: "5678",
      description: "New helper",
      image: null,
    })
    mockGetUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Alice", discriminator: "0001" })
    mockCreateOrGetDM.mockResolvedValueOnce({ id: "dm-1" })
    mockGetBotWakeContext.mockResolvedValueOnce({
      state: "ready",
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      name: "Beta",
      discriminator: "5678",
    })

    const wsFetch = vi.fn(async () => Response.json({ sent: 1 }))
    const created = await app.request(
      "https://alook.ai/api/community/bots",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          name: "Beta",
          description: "New helper",
          machineId: "mach-1",
          runtime: "claude",
          model: "claude-sonnet-4-6",
        }),
      },
      makeEnv(wsFetch),
    )
    expect(created.status).toBe(201)
    const body = (await created.json()) as { bot: { id: string }; dmId: string }
    expect(body.bot.id).toBe("bot-new")
    expect(body.dmId).toBe("dm-1")
    expect(wsFetch).toHaveBeenCalledTimes(2)
  })

  it("handles PATCH /bots/:id avatar cleanup fail-closed 500 and online model switch", async () => {
    mockGetBotOwnedBy.mockResolvedValue({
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
    const failClosed = await app.request(
      "https://alook.ai/api/community/bots/bot-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ image: null }),
      },
      makeEnv(),
    )
    expect(failClosed.status).toBe(500)
    expect(mockUpdateBot).not.toHaveBeenCalled()

    // Online model switch persists config and pushes agent:model_switch.
    mockIsBotOnline.mockResolvedValueOnce(true)
    mockGetMachineForOwner.mockResolvedValueOnce({
      id: "mach-1",
      availableRuntimes: [
        { id: "claude", status: "healthy", models: [{ id: "claude-opus-4-6" }] },
      ],
    })
    mockUpdateBot.mockResolvedValueOnce({
      id: "bot-1",
      name: "Alpha",
      discriminator: "1234",
      description: "Desc",
      image: "/api/community/bots/bot-1/avatar",
      avatarVersion: 2,
      previousAvatarObjectKey: "bot-avatar/bot-1/objects/old",
      previousImage: "/api/community/bots/bot-1/avatar",
    })
    mockUpdateBotRuntimeConfig.mockResolvedValueOnce({ runtimeConfigRevision: 2 })

    const wsFetch = vi.fn(async () => Response.json({ sent: 1 }))
    const { ctx, flush } = makeExecutionCtx()
    const switched = await app.request(
      "https://alook.ai/api/community/bots/bot-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ model: "claude-opus-4-6" }),
      },
      makeEnv(wsFetch),
      ctx,
    )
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

  it("handles DELETE /bots/:id fail-closed 500 without ctx and bounded fanout + 204 with ctx", async () => {
    mockGetBotOwnedBy.mockResolvedValue({
      id: "bot-1",
      ownerUserId: "owner-1",
      avatarObjectKey: "bot-avatar/bot-1/objects/a1",
      machineId: "mach-1",
    })
    mockListBotServerMemberships.mockResolvedValue(["srv-1", "srv-2", "srv-3"])
    mockListBotChannelFollowTargets.mockResolvedValue([
      { channelId: "ch-1", serverId: "srv-1" },
    ])
    mockSoftDeleteBot.mockResolvedValue(true)

    const noCtx = await app.request(
      "https://alook.ai/api/community/bots/bot-1",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(noCtx.status).toBe(500)
    expect(mockSoftDeleteBot).not.toHaveBeenCalled()

    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1 }),
    )
    const env = makeEnv(wsFetch)
    const { ctx, flush } = makeExecutionCtx()
    const deleted = await app.request(
      "https://alook.ai/api/community/bots/bot-1",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
      ctx,
    )
    await flush()
    expect(deleted.status).toBe(204)
    expect(env.COMMUNITY_MEDIA.delete).toHaveBeenCalledWith([
      "bot-avatar/bot-1/objects/a1",
      "bot-avatar/bot-1",
    ])
    expect(wsFetch).toHaveBeenCalled()
    const deleteBodies = wsFetch.mock.calls
      .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : null))
      .filter(Boolean)
    expect(deleteBodies).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [],
        removedBotIds: ["bot-1"],
      }),
    )
    expect(deleteBodies).toContainEqual({
      type: "bot:removed",
      botId: "bot-1",
      reason: "deleted",
    })
  })

  it("handles PATCH /bots/:id/active capacity 409 and deactivation presence push", async () => {
    mockSetBotActive.mockResolvedValueOnce({
      state: "capacity",
      capacity: {
        plan: { id: "free", displayName: "Free" },
        limit: 1,
        ownedCount: 2,
        activeCount: 1,
      },
    })
    const capped = await app.request(
      "https://alook.ai/api/community/bots/bot-1/active",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ active: true }),
      },
      makeEnv(),
    )
    expect(capped.status).toBe(409)

    mockSetBotActive.mockResolvedValueOnce({
      state: "updated",
      bot: {
        id: "bot-1",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        isActive: false,
      },
    })
    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1 }),
    )
    const deactivated = await app.request(
      "https://alook.ai/api/community/bots/bot-1/active",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ active: false }),
      },
      makeEnv(wsFetch),
    )
    expect(deactivated.status).toBe(200)
    await expect(deactivated.json()).resolves.toEqual({
      bot: { id: "bot-1", isActive: false },
      changed: true,
    })
    const bodies = wsFetch.mock.calls.map(([, init]) => String(init?.body ?? ""))
    expect(bodies.some((text) => text.includes(WS_EVENTS.PRESENCE_UPDATE))).toBe(true)
    const parsedBodies = wsFetch.mock.calls
      .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : null))
      .filter(Boolean)
    expect(parsedBodies).toContainEqual({
      type: "bot:removed",
      botId: "bot-1",
    })
    expect(parsedBodies).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [],
        removedBotIds: ["bot-1"],
      }),
    )
  })

  it("honors allowWorkThreadMachine on GET /api/community/bots and fails closed on POST /api/community/bots", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "owner-1",
      machineId: "mach-1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValue({
      channelId: "wt-1",
      ownerUserId: "owner-1",
      machineId: "mach-1",
    })
    mockListBotsForOwner.mockResolvedValueOnce([
      {
        id: "bot-1",
        name: "Coder",
        discriminator: "1234",
        machineId: "mach-1",
        runtime: "claude",
        modelName: "claude-sonnet-4-6",
        reasoningEffort: "medium",
        isActive: true,
        presence: "online",
      },
    ])

    const listRes = await app.request(
      "https://alook.ai/api/community/bots",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt-1",
        },
      },
      makeEnv(),
    )
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({
      bots: [
        {
          id: "bot-1",
          handle: "Coder#1234",
          name: "Coder",
          machineId: "mach-1",
          backendId: "claude",
          model: "claude-sonnet-4-6",
          reasoningEffort: "medium",
          isActive: true,
          presence: "online",
          status: "idle",
          parallelCount: 0,
        },
      ],
    })

    const createBlocked = await app.request(
      "https://alook.ai/api/community/bots",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_valid",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ name: "Nope" }),
      },
      makeEnv(),
    )
    expect(createBlocked.status).toBe(403)
  })

  it("prefers User DO runtime online SSOT over stale D1 presence in both directions on GET /bots", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({ userId: "owner-1", machineId: "mach-1" })
    mockGetWorkThreadByChannelId.mockResolvedValue({ channelId: "wt-1", ownerUserId: "owner-1", machineId: "mach-1" })
    mockListBotsForOwner.mockResolvedValueOnce([
      { id: "bot-came-online", name: "OnlineBot", discriminator: "0001", machineId: "mach-1", runtime: "claude", modelName: null, reasoningEffort: null, isActive: true, presence: "offline" },
      { id: "bot-went-offline", name: "OfflineBot", discriminator: "0002", machineId: "mach-1", runtime: "claude", modelName: null, reasoningEffort: null, isActive: true, presence: "online", statusEmoji: "⚡", statusText: "Thinking" },
    ])
    const wsFetch = vi.fn(async () => Response.json({
      bots: {
        "bot-came-online": { online: true, activityState: "running", workingClones: 1, totalClones: 1 },
        "bot-went-offline": { online: false, activityState: "idle", workingClones: 0, totalClones: 0 },
      },
    }))
    const res = await app.request(
      "https://alook.ai/api/community/bots",
      { headers: { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt-1" } },
      makeEnv(wsFetch),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      bots: [
        { id: "bot-came-online", presence: "online", status: "working", parallelCount: 2 },
        { id: "bot-went-offline", presence: "offline", status: "offline", parallelCount: 0 },
      ],
    })
  })
})
