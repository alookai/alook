import { WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeExecutionCtx,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  makeSampleOwnerAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
const BOTS_PATH = "/api/community/bots"

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    findActiveCredentialByBearer: vi.fn(),
    getBotPresenceStates: vi.fn(),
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
  communityUserProfile: { getProfile: vi.fn() },
  communityFriendship: {
    ensureNewSiblingBotFriendships: vi.fn(),
    getFriendUserIds: vi.fn(),
    listDirectPresencePeersForUsers: vi.fn(),
    listActiveFriendshipsForBot: vi.fn(),
    buildCancelledCardBroadcastsForFriendships: vi.fn(),
  },
  communityGroupDm: { listGroupDmChannelIdsForUser: vi.fn() },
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
  communityMembersResolver: { resolveChannelContentRecipientUserIds: vi.fn() },
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "bots-core-test-secret"
const makeEnv = (wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  makeApiEnv(SECRET, { wsFetch })
const req = createRouteRequester(app, SECRET, { token: "tok_core", makeEnv })

type WsCall = { url: string; body: Record<string, unknown> | null }
type HumanOpts = Parameters<typeof req.human>[2]

const postBot = (body: unknown, opts: Omit<NonNullable<HumanOpts>, "body"> = {}) =>
  req.human("POST", BOTS_PATH, { body, ...opts })

const patchBot = (id: string, body: unknown, opts: Omit<NonNullable<HumanOpts>, "body"> = {}) =>
  req.human("PATCH", `${BOTS_PATH}/${id}`, { body, ...opts })

const setBotActive = (id: string, active: boolean, env?: ReturnType<typeof makeEnv>) =>
  req.human("PATCH", `${BOTS_PATH}/${id}/active`, { body: { active }, ...(env ? { env } : {}) })

function extractUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url
}

function makeWsRecorder() {
  const calls: WsCall[] = []
  const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === "string"
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : null
    calls.push({ url: extractUrl(input), body })
    return Response.json({ sent: 1 })
  })
  return {
    wsFetch,
    env: makeEnv(wsFetch),
    calls,
    bodies: () => calls.map((c) => c.body).filter((b): b is Record<string, unknown> => b !== null),
    clear: () => {
      calls.length = 0
    },
  }
}

const BASE_BOT = {
  id: "bot-1",
  ownerUserId: "owner-1",
  name: "Alpha",
  discriminator: "1234",
  description: "",
  image: null as string | null,
  machineId: "mach-1",
  runtime: "claude",
  modelName: "claude-sonnet-4-6" as string | null,
  reasoningEffort: null as string | null,
  runtimeConfigRevision: 1,
  isActive: true,
}

const makeCapacity = (overrides: Record<string, unknown> = {}) => ({
  plan: { id: "pro", displayName: "Pro" },
  limit: 5,
  ownedCount: 0,
  activeCount: 0,
  ...overrides,
})

const makeMachine = (overrides: Record<string, unknown> = {}) => ({
  id: "mach-1",
  status: "online",
  availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-sonnet-4-6" }] }],
  ...overrides,
})

function makeReasoningMachine(
  runtimeId: string,
  modelId: string,
  efforts: Array<string | { value: string; label?: string }>,
  opts: { updateMode?: string; defaultModelId?: string; defaultReasoningEffort?: string; withModels?: boolean } = {},
) {
  const supportedReasoningEfforts = efforts.map((e) => (typeof e === "string" ? { value: e } : e))
  return makeMachine({
    availableRuntimes: [
      {
        id: runtimeId,
        status: "healthy",
        ...(opts.withModels ? { models: [{ id: modelId }] } : {}),
        reasoning: {
          ...(opts.updateMode ? { updateMode: opts.updateMode } : {}),
          ...(opts.defaultModelId ? { defaultModelId: opts.defaultModelId } : {}),
          models: [
            {
              id: modelId,
              ...(opts.defaultReasoningEffort ? { defaultReasoningEffort: opts.defaultReasoningEffort } : {}),
              supportedReasoningEfforts,
            },
          ],
        },
      },
    ],
  })
}

const makeListedBot = (overrides: Record<string, unknown> = {}) => ({
  ...BASE_BOT,
  avatarVersion: 1,
  presence: "online",
  tokenUsageTimeZone: "UTC",
  ...overrides,
})

const makeOwnedBot = (overrides: Record<string, unknown> = {}) => ({
  ...BASE_BOT,
  avatarVersion: 0,
  avatarObjectKey: null,
  allowRemoteMachines: true,
  ...overrides,
})

const makeUpdatedBot = (overrides: Record<string, unknown> = {}) => ({
  id: "bot-1",
  name: "Alpha",
  discriminator: "1234",
  description: "",
  image: null,
  avatarVersion: 0,
  previousImage: null,
  previousAvatarObjectKey: null,
  ...overrides,
})

const makeActiveResult = (botOverrides: Record<string, unknown> = {}) => ({
  state: "updated",
  bot: { id: "bot-1", ownerUserId: "owner-1", machineId: "mach-1", isActive: false, ...botOverrides },
})

function setupCreateBotMocks(opts: {
  botId: string
  name: string
  discriminator: string
  description?: string
  dmId?: string
  capacity?: Record<string, unknown>
  machine?: Record<string, unknown>
  once?: boolean
}) {
  const m = opts.once ? "mockResolvedValueOnce" : "mockResolvedValue"
  q.productPlan.getBotCapacitySummary[m](makeCapacity(opts.capacity))
  q.communityBot.getMachineForOwner[m](opts.machine ?? makeMachine())
  q.communityBot.createBot[m]({
    botId: opts.botId,
    name: opts.name,
    discriminator: opts.discriminator,
    description: opts.description ?? "",
    image: null,
  })
  q.user.getUserPublic[m]({ id: "owner-1", name: "Alice", discriminator: "0001" })
  const machineOnline = (opts.machine?.status ?? "online") === "online"
  q.communityMachine.getBotPresenceStates.mockResolvedValue({
    botUserIds: new Set([opts.botId]),
    onlineBotUserIds: machineOnline ? new Set([opts.botId]) : new Set<string>(),
    botStatuses: [],
  })
  if (opts.dmId) q.communityDm.createOrGetDM[m]({ id: opts.dmId })
}

const makeFollowDelivery = (
  channelId: string,
  serverId: string | null,
  state: "following" | "unfollowed",
  bot?: Record<string, unknown>,
) => ({
  userId: "owner-1",
  event: expect.objectContaining({
    type: WS_EVENTS.BOT_FOLLOW_UPDATE,
    channelId,
    serverId,
    botId: "bot-1",
    state,
    ...(bot ? { bot } : {}),
  }),
})

function expectWsMessage(bodies: Array<Record<string, unknown>>, matcher: Record<string, unknown>) {
  expect(bodies).toContainEqual(expect.objectContaining({ message: expect.objectContaining(matcher) }))
}

function extractBroadcastEvents(bodies: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = []
  for (const body of bodies) {
    if (Array.isArray(body.deliveries)) {
      for (const item of body.deliveries as Array<{ event?: Record<string, unknown> }>) {
        if (item?.event) events.push(item.event)
      }
    } else if (body.message && typeof body.message === "object") {
      events.push(body.message as Record<string, unknown>)
    } else {
      events.push(body)
    }
  }
  return events
}

function expectOnlinePresenceAndRuntime(
  bodies: Array<Record<string, unknown>>,
  botId: string,
  machineId = "mach-1",
) {
  const events = extractBroadcastEvents(bodies)
  expect(events).toContainEqual(
    expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: botId, online: true }),
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId, machineId, online: true, state: "idle", clones: [] }],
    }),
  )
}

function expectDeactivateEvents(
  ws: ReturnType<typeof makeWsRecorder>,
  opts: { expectStatusClear: boolean },
) {
  const bodies = ws.bodies()
  expect(bodies).toContainEqual({ type: "bot:removed", botId: "bot-1" })
  if (opts.expectStatusClear) {
    expectWsMessage(bodies, {
      type: WS_EVENTS.STATUS_UPDATE,
      userId: "bot-1",
      statusEmoji: null,
      statusText: null,
    })
  } else {
    expect(bodies).not.toContainEqual(
      expect.objectContaining({ message: expect.objectContaining({ type: WS_EVENTS.STATUS_UPDATE }) }),
    )
  }
  expect(ws.calls).toContainEqual(
    expect.objectContaining({
      url: expect.stringContaining("/presence/room-change"),
      body: { serverIds: ["srv-1"], userId: "bot-1", online: false },
    }),
  )
  expect(bodies).toContainEqual(
    expect.objectContaining({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [],
      removedBotIds: ["bot-1"],
    }),
  )
}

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
    q.communityFriendship.listActiveFriendshipsForBot.mockResolvedValue([])
    q.communityFriendship.buildCancelledCardBroadcastsForFriendships.mockResolvedValue([])
    q.communityGroupDm.listGroupDmChannelIdsForUser.mockResolvedValue([])
    q.communityBot.listBotScheduleEventIds.mockResolvedValue([])
    q.communityDm.listDmPeerUserIds.mockResolvedValue([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValue([])
    q.communityMember.listMemberUserIds.mockResolvedValue(["owner-1"])
    q.communityMember.listServerIdsForUsers.mockResolvedValue(new Map([["bot-1", ["srv-1"]]]))
    q.communityMachine.listMachinesForUser.mockResolvedValue([])
    q.communityMachine.getBotPresenceStates.mockResolvedValue({
      botUserIds: new Set<string>(),
      onlineBotUserIds: new Set<string>(),
      botStatuses: [],
    })
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValue([])
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValue(["owner-1"])
  })

  it("serves GET /bots for human (with capacity) and bot actor (with handle/backendId)", async () => {
    q.communityBot.listBotsForOwner.mockResolvedValue([
      makeListedBot({
        description: "Helper",
        image: "/api/community/bots/bot-1/avatar",
        avatarVersion: 2,
        reasoningEffort: "medium",
      }),
    ])
    q.productPlan.resolveBotsMaxForUser.mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      value: 3,
    })

    const humanRes = await req.human("GET", BOTS_PATH)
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

    const botRes = await req.bot("GET", BOTS_PATH, { bearer: "crk_test_runner" })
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

  it(
    "computes live status and parallelCount for agent GET /bots "
      + "(working, custom-status, clones, idle, offline, and WS-DO fallback)",
    async () => {
      q.communityBot.listBotsForOwner.mockResolvedValue([
        makeListedBot({ id: "bot-main-clones", name: "MainClones", statusEmoji: "⚡", statusText: "Working" }),
        makeListedBot({ id: "bot-custom", name: "CustomStatus", statusEmoji: "🎧", statusText: "Vibing" }),
        makeListedBot({ id: "bot-stopping", name: "StoppingBot", statusEmoji: "🌙", statusText: "Wrapping up" }),
        makeListedBot({ id: "bot-idle", name: "IdleBot", statusEmoji: "💤", statusText: "Idle" }),
        makeListedBot({
          id: "bot-offline",
          name: "OfflineBot",
          isActive: false,
          presence: "offline",
          statusEmoji: "⚡",
          statusText: "Working",
        }),
      ])
      const fetchBots = async (fetchFn: (input: string | URL | Request) => Promise<Response>) => {
        const res = await req.bot("GET", BOTS_PATH, { bearer: "crk_test_runner", env: makeEnv(vi.fn(fetchFn)) })
        expect(res.status).toBe(200)
        type BotItem = { id: string; presence: string; status: string; parallelCount: number }
        return ((await res.json()) as { bots: BotItem[] }).bots
      }

      const liveBots = await fetchBots(async (input) =>
        new URL(extractUrl(input)).pathname === "/presence/owned-bot-runtime"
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
      expect(
        liveBots.map(({ id, presence, status, parallelCount }) => ({ id, presence, status, parallelCount })),
      ).toEqual([
        { id: "bot-main-clones", presence: "online", status: "working", parallelCount: 3 },
        { id: "bot-custom", presence: "online", status: "working", parallelCount: 1 },
        { id: "bot-stopping", presence: "online", status: "working", parallelCount: 1 },
        { id: "bot-idle", presence: "online", status: "idle", parallelCount: 0 },
        { id: "bot-offline", presence: "offline", status: "offline", parallelCount: 0 },
      ])

      const fallbackBots = await fetchBots(async () => {
        throw new Error("ws-do unavailable")
      })
      expect(fallbackBots.map(({ id, status, parallelCount }) => ({ id, status, parallelCount }))).toEqual([
        { id: "bot-main-clones", status: "working", parallelCount: 1 },
        { id: "bot-custom", status: "idle", parallelCount: 0 },
        { id: "bot-stopping", status: "working", parallelCount: 1 },
        { id: "bot-idle", status: "idle", parallelCount: 0 },
        { id: "bot-offline", status: "offline", parallelCount: 0 },
      ])
    },
  )

  it("serves GET /bots/usage with 30-day window per bot timezone", async () => {
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { id: "bot-1", runtime: "claude", tokenUsageTimeZone: "UTC" },
    ])
    q.communityBot.getBotDailyTokenUsageForOwner.mockResolvedValue(new Map())

    const res = await req.human("GET", `${BOTS_PATH}/usage`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { usageByBotId: Record<string, { days: unknown[] }> }
    expect(body.usageByBotId["bot-1"]?.days).toHaveLength(30)
  })

  it("handles POST /bots capacity 409 and successful 201 creation with bot:added + greet wake", async () => {
    q.productPlan.getBotCapacitySummary.mockResolvedValueOnce(
      makeCapacity({ plan: { id: "free", displayName: "Free" }, limit: 1, ownedCount: 1, activeCount: 1 }),
    )
    const capped = await postBot({
      name: "Beta",
      machineId: "mach-1",
      runtime: "claude",
      model: "claude-sonnet-4-6",
    })
    expect(capped.status).toBe(409)

    setupCreateBotMocks({
      botId: "bot-new",
      name: "Beta",
      discriminator: "5678",
      description: "New helper",
      dmId: "dm-1",
      capacity: { ownedCount: 1, activeCount: 1 },
      once: true,
    })

    const ws = makeWsRecorder()
    const created = await postBot(
      {
        name: "Beta",
        description: "New helper",
        machineId: "mach-1",
        runtime: "claude",
        model: "claude-sonnet-4-6",
      },
      { env: ws.env },
    )
    expect(created.status).toBe(201)
    const body = (await created.json()) as { bot: { id: string; presence: string }; dmId: string }
    expect(body.bot.id).toBe("bot-new")
    expect(body.bot.presence).toBe("online")
    expect(body.dmId).toBe("dm-1")
    const pushedBodies = ws.bodies()
    expect(pushedBodies).toContainEqual(expect.objectContaining({ type: "bot:added", botId: "bot-new" }))
    expect(pushedBodies).toContainEqual(expect.objectContaining({ type: "agent:event", agentId: "bot-new" }))
    expect(q.communityBot.getBotWakeContext).not.toHaveBeenCalled()
    expectOnlinePresenceAndRuntime(pushedBodies, "bot-new")

    // R2-P1-1: reserved/invalid botId fails 400; colliding pre-supplied botId maps BotIdConflictError -> 409
    const badBotId = await postBot({
      name: "Beta",
      machineId: "mach-1",
      runtime: "claude",
      botId: "work_threads",
    })
    expect(badBotId.status).toBe(400)

    setupCreateBotMocks({
      botId: "bot_1234567890abcdef",
      name: "Beta",
      discriminator: "5678",
      description: "Dup",
      dmId: "dm-1",
      capacity: { ownedCount: 1, activeCount: 1 },
      once: true,
    })
    const conflictErr = Object.assign(new Error("Bot ID already exists: bot_1234567890abcdef"), {
      name: "BotIdConflictError",
      code: "BOT_ID_CONFLICT",
    })
    q.communityBot.createBot.mockReset()
    q.communityBot.createBot.mockRejectedValueOnce(conflictErr)
    const dupRes = await postBot({
      name: "Beta",
      machineId: "mach-1",
      runtime: "claude",
      botId: "bot_1234567890abcdef",
    })
    expect(dupRes.status).toBe(409)
    await expect(dupRes.json()).resolves.toMatchObject({
      error: { message: "Bot ID already exists" },
    })
  })

  it("handles PATCH /bots/:id avatar cleanup fail-closed 500 and online model switch", async () => {
    const avatarUrl = "/api/community/bots/bot-1/avatar"
    q.communityBot.getBotOwnedBy.mockResolvedValue(
      makeOwnedBot({
        description: "Desc",
        image: avatarUrl,
        avatarObjectKey: "bot-avatar/bot-1/objects/old",
        avatarVersion: 2,
      }),
    )

    // Without ExecutionContext, avatar clear must fail closed 500 before updateBot.
    const failClosed = await patchBot("bot-1", { image: null })
    expect(failClosed.status).toBe(500)
    expect(q.communityBot.updateBot).not.toHaveBeenCalled()

    // Online model switch persists config and pushes agent:model_switch.
    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    q.communityBot.getMachineForOwner.mockResolvedValueOnce(
      makeMachine({
        availableRuntimes: [{ id: "claude", status: "healthy", models: [{ id: "claude-opus-4-6" }] }],
      }),
    )
    q.communityBot.updateBot.mockResolvedValueOnce(
      makeUpdatedBot({
        description: "Desc",
        image: avatarUrl,
        avatarVersion: 2,
        previousAvatarObjectKey: "bot-avatar/bot-1/objects/old",
        previousImage: avatarUrl,
      }),
    )
    q.communityBot.updateBotRuntimeConfig.mockResolvedValueOnce({ runtimeConfigRevision: 2 })

    const ws = makeWsRecorder()
    const { ctx, flush } = makeExecutionCtx()
    const switched = await patchBot("bot-1", { model: "claude-opus-4-6" }, { env: ws.env, execCtx: ctx })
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
    q.communityBot.getBotOwnedBy.mockResolvedValue(
      makeOwnedBot({
        id: "bot-oc",
        name: "OpenCodeBot",
        runtime: "opencode",
        modelName: "anthropic/claude-sonnet-4-5",
      }),
    )
    q.communityMachine.isBotOnline.mockResolvedValue(true)
    q.communityBot.getMachineForOwner.mockResolvedValue(
      makeReasoningMachine("opencode", "anthropic/claude-sonnet-4-5", [], { updateMode: "live_next_turn" }),
    )

    const expectModelError = async (id: string, model: string, fragment: string) => {
      const res = await patchBot(id, { model }, { env: makeEnv() })
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({
        error: expect.objectContaining({ message: expect.stringContaining(fragment) }),
      })
    }

    await expectModelError("bot-oc", "claude-sonnet-4-5", "company and model name")

    q.communityBot.updateBot.mockResolvedValueOnce(makeUpdatedBot({ id: "bot-oc", name: "RenamedBot" }))
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Owner", discriminator: "0001" })
    q.communityUserProfile.getProfile.mockResolvedValueOnce(null)
    const renamed = await patchBot("bot-oc", { name: "RenamedBot" }, { env: makeEnv() })
    expect(renamed.status).toBe(200)

    // Universal safe-char rejection on free-form runtimes and provider/model enforcement on pi/pi-durable.
    for (const [runtimeId, badModel, expectedFragment] of [
      ["claude", "--bad-flag", "Use only letters, numbers"],
      ["pi", "claude-sonnet-4-5", "company and model name"],
      ["pi-durable", "gpt-5", "company and model name"],
    ] as const) {
      q.communityBot.getBotOwnedBy.mockResolvedValueOnce(
        makeOwnedBot({ id: `bot-${runtimeId}`, name: "TestBot", runtime: runtimeId, modelName: null }),
      )
      q.communityBot.getMachineForOwner.mockResolvedValueOnce(
        makeMachine({ availableRuntimes: [{ id: runtimeId, status: "healthy" }] }),
      )
      await expectModelError(`bot-${runtimeId}`, badModel, expectedFragment)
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
    q.communityBot.listBotChannelFollowTargets.mockResolvedValue([{ channelId: "ch-1", serverId: "srv-1" }])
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

    const noCtx = await req.human("DELETE", `${BOTS_PATH}/bot-1`)
    expect(noCtx.status).toBe(500)
    expect(q.communityBot.softDeleteBot).not.toHaveBeenCalled()

    const ws = makeWsRecorder()
    const { ctx, flush } = makeExecutionCtx()
    const deleted = await req.human("DELETE", `${BOTS_PATH}/bot-1`, { env: ws.env, execCtx: ctx })
    await flush()
    expect(deleted.status).toBe(204)
    expect(ws.env.COMMUNITY_MEDIA.delete).toHaveBeenCalledWith([
      "bot-avatar/bot-1/objects/a1",
      "bot-avatar/bot-1",
    ])
    const syncAlarmCalls = ws.calls.filter((e) => e.url.includes("/owner-schedule/owner-1/sync-alarm"))
    expect(syncAlarmCalls).toHaveLength(1)
    expect(syncAlarmCalls[0]?.body).toEqual({
      ownerUserId: "owner-1",
      eventId: "sch-1",
      eventIds: ["sch-1", "sch-2"],
      reason: "deleted",
    })
    const callsByMsgType = (type: string) =>
      ws.calls.filter((e) => (e.body?.message as { type?: string } | undefined)?.type === type)
    const presenceCalls = callsByMsgType(WS_EVENTS.PRESENCE_UPDATE)
    expect(presenceCalls).toHaveLength(1)
    expect(presenceCalls[0]?.body).toMatchObject({
      userIds: expect.arrayContaining(["peer-1", "peer-2", "owner-1"]),
      message: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot-1", online: false }),
    })
    const groupLeaveCalls = callsByMsgType(WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE)
    expect(groupLeaveCalls).toHaveLength(1)
    expect(groupLeaveCalls[0]?.body?.message).toMatchObject({
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      channelId: "gdm-1",
      serverId: null,
      userId: "bot-1",
      relation: "access",
      present: false,
    })
    const deliveriesCalls = ws.calls.filter((e) => e.url.endsWith("/broadcast/community/deliveries"))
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
        makeFollowDelivery("ch-1", "srv-1", "unfollowed"),
      ],
    })
    expect(ws.calls).toContainEqual({
      url: expect.stringContaining("/community-machine/by-id/mach-1/push"),
      body: { type: "bot:removed", botId: "bot-1", reason: "deleted" },
    })
  })

  it("handles PATCH /bots/:id/active capacity 409 and deactivation presence push", async () => {
    q.communityBot.setBotActive.mockResolvedValueOnce({
      state: "capacity",
      capacity: makeCapacity({ plan: { id: "free", displayName: "Free" }, limit: 1, ownedCount: 2, activeCount: 1 }),
    })
    expect((await setBotActive("bot-1", true)).status).toBe(409)

    const ws = makeWsRecorder()
    const runDeactivate = async (stillInactive = true) => {
      ws.clear()
      q.communityBot.setBotActive.mockResolvedValueOnce(makeActiveResult())
      q.communityBot.getBotOwnedBy.mockResolvedValue(makeOwnedBot({ isActive: !stillInactive }))
      return setBotActive("bot-1", false, ws.env)
    }

    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([
      { botUserId: "bot-1", statusEmoji: null, statusText: null },
    ])
    const deactivated = await runDeactivate()
    expect(deactivated.status).toBe(200)
    await expect(deactivated.json()).resolves.toEqual({ bot: { id: "bot-1", isActive: false }, changed: true })
    expect(
      ws.calls.some((call) => JSON.stringify(call.body ?? "").includes(WS_EVENTS.PRESENCE_UPDATE)),
    ).toBe(true)
    expectDeactivateEvents(ws, { expectStatusClear: true })

    // Deactivation preserving custom owner status skips STATUS_UPDATE(null, null)
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockResolvedValueOnce([])
    expect((await runDeactivate()).status).toBe(200)
    expect(
      ws.calls.some((call) => JSON.stringify(call.body ?? "").includes(WS_EVENTS.STATUS_UPDATE)),
    ).toBe(false)

    // Transient D1 error during preset clear fails open: HTTP 200 + full teardown still runs
    q.communityMachine.clearBotActivityPresetOnDeactivate.mockRejectedValueOnce(new Error("d1_preset_clear_transient"))
    expect((await runDeactivate()).status).toBe(200)
    expectDeactivateEvents(ws, { expectStatusClear: false })

    // Mid-flight reactivation suppresses stale offline fanout via isStillInactive race guard
    expect((await runDeactivate(false)).status).toBe(200)
    expect(ws.bodies().some((b) => b.type === WS_EVENTS.BOT_RUNTIME_UPDATE)).toBe(false)
    expect(ws.calls.some((c) => c.url.includes("/presence/room-change"))).toBe(false)

    // Re-activation on an online machine emits bot:added, online PRESENCE_UPDATE, and BOT_RUNTIME_UPDATE upsert
    ws.clear()
    q.communityBot.setBotActive.mockResolvedValueOnce(
      makeActiveResult({ name: "Alpha", discriminator: "1234", description: "Helper", isActive: true }),
    )
    q.user.getUserPublic.mockResolvedValueOnce({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityMachine.getBotPresenceStates.mockResolvedValue({
      botUserIds: new Set(["bot-1"]),
      onlineBotUserIds: new Set(["bot-1"]),
      botStatuses: [],
    })
    expect((await setBotActive("bot-1", true, ws.env)).status).toBe(200)
    const reactivatedBodies = ws.bodies()
    expect(reactivatedBodies).toContainEqual(expect.objectContaining({ type: "bot:added", botId: "bot-1" }))
    expectOnlinePresenceAndRuntime(reactivatedBodies, "bot-1")
  })

  it("fails closed with 403 for machine credentials on GET and POST /api/community/bots", async () => {
    const listBlocked = await req.bot("GET", BOTS_PATH, {
      bearer: "cmk_valid",
      headers: { [WORK_THREAD_HEADER]: "wt-1" },
    })
    expect(listBlocked.status).toBe(403)

    const createBlocked = await postBot({ name: "Nope" }, { headers: { Authorization: "Bearer cmk_valid" } })
    expect(createBlocked.status).toBe(403)
  })

  it("prefers User DO runtime online SSOT over stale D1 presence in both directions on GET /bots", async () => {
    q.communityBot.listBotsForOwner.mockResolvedValueOnce([
      makeListedBot({
        id: "bot-came-online",
        name: "OnlineBot",
        discriminator: "0001",
        modelName: null,
        presence: "offline",
      }),
      makeListedBot({
        id: "bot-went-offline",
        name: "OfflineBot",
        discriminator: "0002",
        modelName: null,
        presence: "online",
        statusEmoji: "⚡",
        statusText: "Thinking",
      }),
    ])
    const wsFetch = vi.fn(async () =>
      Response.json({
        bots: {
          "bot-came-online": { online: true, activityState: "running", workingClones: 1, totalClones: 1 },
          "bot-went-offline": { online: false, activityState: "idle", workingClones: 0, totalClones: 0 },
        },
      }),
    )
    const res = await req.bot("GET", BOTS_PATH, { bearer: "crk_valid", env: makeEnv(wsFetch) })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      bots: [
        { id: "bot-came-online", presence: "online", status: "working", parallelCount: 2 },
        { id: "bot-went-offline", presence: "offline", status: "offline", parallelCount: 0 },
      ],
    })
  })

  it(
    "persists allowRemoteMachines on create/patch and fans out local_clones:teardown_remote on disable and delete",
    async () => {
      setupCreateBotMocks({
        botId: "bot-rem",
        name: "Rem",
        discriminator: "1001",
        capacity: { isFounder: false },
        machine: makeMachine({
          id: "cm_A",
          displayName: "A",
          availableRuntimes: [{ id: "claude", status: "healthy" }],
        }),
      })
      q.communityBot.getBotWakeContext.mockResolvedValue({ state: "bot_inactive" })
      const createRes = await postBot({
        name: "Rem",
        machineId: "cm_A",
        runtime: "claude",
        allowRemoteMachines: false,
        greet: false,
      })
      expect(createRes.status).toBe(201)
      expect(q.communityBot.createBot).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ allowRemoteMachines: false }),
      )
      expect(await createRes.json()).toMatchObject({ bot: { id: "bot-rem", allowRemoteMachines: false } })

      const ws = makeWsRecorder()
      q.communityBot.getBotOwnedBy.mockResolvedValue(
        makeOwnedBot({
          id: "bot-rem",
          name: "Rem",
          discriminator: "1001",
          machineId: "cm_A",
          modelName: null,
          runtimeConfigRevision: 0,
        }),
      )
      q.communityBot.updateBot.mockResolvedValue(
        makeUpdatedBot({ botId: "bot-rem", id: "bot-rem", name: "Rem", discriminator: "1001" }),
      )
      q.communityBot.updateBotAllowRemoteMachines.mockResolvedValue(true)
      q.communityMachine.listMachinesForUser.mockResolvedValue([
        { id: "cm_A", status: "online" },
        { id: "cm_B", status: "online" },
        { id: "cm_C", status: "offline" },
      ])

      const patchRes = await patchBot("bot-rem", { allowRemoteMachines: false }, { env: ws.env })
      expect(patchRes.status).toBe(200)
      expect(await patchRes.json()).toMatchObject({ bot: { id: "bot-rem", allowRemoteMachines: false } })
      expect(q.communityBot.updateBotAllowRemoteMachines).toHaveBeenCalledWith(
        expect.anything(),
        "bot-rem",
        "owner-1",
        false,
      )
      const teardowns = () => ws.calls.filter((p) => p.body?.type === "local_clones:teardown_remote")
      const expectSingleCmBTeardown = () => {
        const list = teardowns()
        expect(list).toHaveLength(1)
        expect(list[0]!.url).toContain("/community-machine/by-id/cm_B/push")
        return list[0]!
      }
      expect(teardowns().map((p) => p.url).sort()).toEqual([
        expect.stringContaining("/community-machine/by-id/cm_A/push"),
        expect.stringContaining("/community-machine/by-id/cm_B/push"),
      ])

      ws.clear()
      q.communityBot.listBotServerMemberships.mockResolvedValue([])
      q.communityBot.listBotChannelFollowTargets.mockResolvedValue([])
      q.communityBot.softDeleteBot.mockResolvedValue(true)
      const { ctx, flush } = makeExecutionCtx()
      const delRes = await req.human("DELETE", `${BOTS_PATH}/bot-rem`, { env: ws.env, execCtx: ctx })
      await flush()
      expect(delRes.status).toBe(204)
      expect(ws.calls.some((p) => p.url.includes("/cm_A/push") && p.body?.type === "bot:removed")).toBe(true)
      expectSingleCmBTeardown()

      ws.clear()
      const inactiveBotRem = makeOwnedBot({
        id: "bot-rem",
        name: "Rem",
        discriminator: "1001",
        machineId: "cm_A",
        modelName: null,
        runtimeConfigRevision: 0,
        isActive: false,
      })
      q.communityBot.setBotActive.mockResolvedValue(makeActiveResult(inactiveBotRem))
      q.communityBot.getBotOwnedBy.mockResolvedValue(inactiveBotRem)
      expect((await setBotActive("bot-rem", false, ws.env)).status).toBe(200)
      expect(expectSingleCmBTeardown().body?.issuedAt).toBeTypeOf("number")
    },
  )

  it(
    "defaults allowRemoteMachines to true, persists canonical reasoningEffort, "
      + "creates owner DM, and skips greet wake when greet is false",
    async () => {
      setupCreateBotMocks({
        botId: "bot-onboard",
        name: "Butler",
        discriminator: "4242",
        description: "Primary household assistant",
        dmId: "dm-onboard",
        machine: makeReasoningMachine(
          "claude",
          "claude-sonnet-4-6",
          [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
          ],
          { defaultModelId: "claude-sonnet-4-6", defaultReasoningEffort: "medium", withModels: true },
        ),
        once: true,
      })

      const ws = makeWsRecorder()
      const created = await postBot(
        {
          name: "Butler",
          description: "Primary household assistant",
          machineId: "mach-1",
          runtime: "claude",
          model: "claude-sonnet-4-6",
          reasoningEffort: "high",
          greet: false,
        },
        { env: ws.env },
      )

      expect(created.status).toBe(201)
      expect(q.communityBot.createBot).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ allowRemoteMachines: true, reasoningEffort: "high" }),
      )
      expect(await created.json()).toMatchObject({
        bot: { id: "bot-onboard", allowRemoteMachines: true, reasoningEffort: "high", presence: "online" },
        dmId: "dm-onboard",
      })
      expect(ws.calls).toContainEqual({
        url: expect.stringContaining("/community-machine/by-id/mach-1/push"),
        body: expect.objectContaining({ type: "bot:added", botId: "bot-onboard" }),
      })
      expectOnlinePresenceAndRuntime(ws.bodies(), "bot-onboard")
      expect(ws.bodies()).not.toContainEqual(expect.objectContaining({ type: "agent:event" }))
      expect(q.communityBot.getBotWakeContext).not.toHaveBeenCalled()

      // Greet wake failure still emits online presence + owned-bot-runtime upsert and returns 201
      ws.clear()
      setupCreateBotMocks({
        botId: "bot-greet-err",
        name: "ResilientBot",
        discriminator: "0009",
        dmId: "dm-resilient",
        capacity: { ownedCount: 1, activeCount: 1 },
        once: true,
      })
      const baseWsFetch = ws.wsFetch.getMockImplementation()!
      ws.wsFetch.mockImplementation(async (input, init) => {
        if (typeof init?.body === "string" && init.body.includes("\"agent:event\"")) {
          throw new Error("greet_push_failed")
        }
        return baseWsFetch(input, init)
      })

      const greetErrRes = await postBot(
        { name: "ResilientBot", machineId: "mach-1", runtime: "claude", model: "claude-sonnet-4-6", greet: true },
        { env: ws.env },
      )
      expect(greetErrRes.status).toBe(201)
      expect(await greetErrRes.json()).toMatchObject({ bot: { id: "bot-greet-err", presence: "online" } })
      expectOnlinePresenceAndRuntime(ws.bodies(), "bot-greet-err")
    },
  )

  it("accepts Claude --effort on Default and custom explicit model IDs via adapter_suggestions", async () => {
    const claudeRuntime = {
      id: "claude",
      status: "healthy",
      reasoning: {
        catalogOrigin: "adapter_suggestions",
        updateMode: "context_preserving_restart",
        models: ["opus", "sonnet", "haiku"].map((id) => ({
          id,
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value })),
        })),
      },
    }
    setupCreateBotMocks({
      botId: "bot-claude-effort",
      name: "ClaudeBot",
      discriminator: "1234",
      description: "Claude helper",
      dmId: "dm-claude",
      machine: makeMachine({ availableRuntimes: [claudeRuntime] }),
    })
    const ws = makeWsRecorder()
    const baseBody = {
      name: "ClaudeBot",
      description: "Claude helper",
      machineId: "mach-1",
      runtime: "claude",
      greet: false,
    }

    expect((await postBot({ ...baseBody, model: null, reasoningEffort: "xhigh" }, { env: ws.env })).status).toBe(201)
    expect(
      (await postBot({ ...baseBody, model: "claude-opus-5-6", reasoningEffort: "max" }, { env: ws.env })).status,
    ).toBe(201)
    expect(
      (await postBot({ ...baseBody, model: "claude-opus-5-6", reasoningEffort: "minimal" }, { env: ws.env })).status,
    ).toBe(400)
  })

  it("emits BOT_FOLLOW_UPDATE on PATCH /bots/:id/active deactivate and activate", async () => {
    const botRow = {
      name: "Alpha",
      discriminator: "1234",
      description: "Helper",
      image: "/api/community/bots/bot-1/avatar",
      avatarVersion: 2,
      runtime: "claude",
    }
    q.user.getUserPublic.mockResolvedValue({ id: "owner-1", name: "Alice", discriminator: "0001" })
    q.communityMachine.getBotPresenceStates.mockResolvedValue({
      botUserIds: new Set(["bot-1"]),
      onlineBotUserIds: new Set(["bot-1"]),
      botStatuses: [],
    })
    q.communityBot.listBotChannelFollowTargets.mockResolvedValue([
      { channelId: "ch-1", serverId: "srv-1" },
      { channelId: "dm-1", serverId: null },
    ])

    const ws = makeWsRecorder()
    const deliveries = () => ws.bodies().flatMap((b) => (Array.isArray(b.deliveries) ? b.deliveries : []))
    const toggleActive = async (isActive: boolean) => {
      ws.clear()
      q.communityBot.setBotActive.mockResolvedValueOnce(makeActiveResult({ ...botRow, isActive }))
      q.communityBot.getBotOwnedBy.mockResolvedValue(makeOwnedBot({ ...botRow, isActive }))
      expect((await setBotActive("bot-1", isActive, ws.env)).status).toBe(200)
    }

    await toggleActive(false)
    expect(deliveries()).toEqual([
      makeFollowDelivery("ch-1", "srv-1", "unfollowed"),
      makeFollowDelivery("dm-1", null, "unfollowed"),
    ])

    await toggleActive(true)
    expect(deliveries()).toEqual([
      makeFollowDelivery("ch-1", "srv-1", "following", {
        name: "Alpha",
        discriminator: "1234",
        avatar: "/api/community/users/bot-1/avatar?v=2",
      }),
      makeFollowDelivery("dm-1", null, "following"),
    ])

    // Post-commit D1 read error in follow fan-out never fails PATCH /bots/:id/active with HTTP 500
    q.communityBot.listBotChannelFollowTargets.mockRejectedValueOnce(new Error("d1 transient"))
    await toggleActive(false)
  })

  it(
    "broadcasts BOT_MODEL_CHANGED when PATCH /bots/:id changes only reasoningEffort or allowRemoteMachines",
    async () => {
      q.communityBot.getBotOwnedBy.mockResolvedValue(
        makeOwnedBot({
          description: "Helper",
          modelName: "claude-opus-4-6",
          reasoningEffort: "medium",
          runtimeConfigRevision: 3,
        }),
      )
      q.communityBot.updateBot.mockResolvedValue(makeUpdatedBot({ description: "Helper" }))
      q.communityBot.getMachineForOwner.mockResolvedValue(
        makeReasoningMachine("claude", "claude-opus-4-6", ["medium", "high"], { updateMode: "restart" }),
      )
      q.communityBot.updateBotRuntimeConfig.mockResolvedValue({ runtimeConfigRevision: 4 })
      q.communityBot.updateBotAllowRemoteMachines.mockResolvedValue(true)

      const ws = makeWsRecorder()
      const expectModelChanged = (runtimeConfigRevision: number) =>
        expect(ws.bodies()).toContainEqual(
          expect.objectContaining({ type: WS_EVENTS.BOT_MODEL_CHANGED, botId: "bot-1", runtimeConfigRevision }),
        )

      // 1. reasoningEffort-only change while bot is offline
      q.communityMachine.isBotOnline.mockResolvedValueOnce(false)
      expect((await patchBot("bot-1", { reasoningEffort: "high" }, { env: ws.env })).status).toBe(200)
      expectModelChanged(4)

      // 2. allowRemoteMachines-only change
      ws.clear()
      expect((await patchBot("bot-1", { allowRemoteMachines: false }, { env: ws.env })).status).toBe(200)
      expectModelChanged(3)
    },
  )

  it("formats PATCH thinking effort errors with Extra high and plain thinking effort copy", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue(
      makeOwnedBot({ id: "bot-eff", name: "EffortBot", reasoningEffort: "medium" }),
    )
    q.communityBot.getMachineForOwner.mockResolvedValue(
      makeReasoningMachine("claude", "claude-sonnet-4-6", ["low", "medium", "high"], {
        updateMode: "live_next_turn",
      }),
    )

    const badRes = await patchBot("bot-eff", { reasoningEffort: "xhigh" }, { env: makeEnv() })
    expect(badRes.status).toBe(400)
    const badJson = (await badRes.json()) as { error: { message: string } }
    expect(badJson.error.message).toContain('Thinking effort "Extra high"')
    expect(badJson.error.message).not.toContain("xhigh")
    expect(badJson.error.message).not.toContain("Reasoning effort")

    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    q.communityBot.updateBotRuntimeConfig.mockRejectedValueOnce(new Error("D1 unavailable"))
    const failRes = await patchBot("bot-eff", { reasoningEffort: "high" }, { env: makeEnv() })
    expect(failRes.status).toBe(500)
    const failJson = (await failRes.json()) as { error: { message: string } }
    expect(failJson.error.message).toBe("Couldn't save thinking effort settings. Try again.")
  })

  it("emits description: '' on bot:updated when PATCH sends explicit empty description", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(
      makeOwnedBot({ id: "bot-1", name: "OldName", description: null }),
    )
    q.communityBot.updateBot.mockResolvedValueOnce(
      makeUpdatedBot({ id: "bot-1", name: "NewName", description: "" }),
    )
    const ws = makeWsRecorder()
    const { ctx, flush } = makeExecutionCtx()
    const res = await patchBot("bot-1", { name: "NewName", description: "" }, { env: ws.env, execCtx: ctx })
    await flush()
    expect(res.status).toBe(200)
    expect(ws.bodies()).toContainEqual(
      expect.objectContaining({ type: "bot:updated", botId: "bot-1", name: "NewName", description: "" }),
    )
  })

  it("skips remote teardown when allowRemoteMachines is false and never forwards bot:delete auth", async () => {
    const deleteAuth = makeSampleOwnerAuth({ keyId: "A".repeat(22), pubKey: "B".repeat(43), scope: "bot:delete" })
    q.communityBot.listBotServerMemberships.mockResolvedValue([])
    q.communityBot.listBotChannelFollowTargets.mockResolvedValue([])
    q.communityBot.listBotScheduleEventIds.mockResolvedValue([])
    q.communityGroupDm.listGroupDmChannelIdsForUser.mockResolvedValue([])
    q.communityBot.softDeleteBot.mockResolvedValue(true)
    q.communityMachine.listMachinesForUser.mockResolvedValue([
      { id: "mach-1", status: "online" },
      { id: "mach-2", status: "online" },
    ])

    const runDelete = async (allowRemoteMachines: boolean) => {
      q.communityBot.getBotOwnedBy.mockResolvedValueOnce(
        makeOwnedBot({ id: "bot-1", machineId: "mach-1", allowRemoteMachines }),
      )
      const ws = makeWsRecorder()
      const exec = makeExecutionCtx()
      const res = await req.human("DELETE", `${BOTS_PATH}/bot-1`, {
        body: { ownerAuth: deleteAuth }, env: ws.env, execCtx: exec.ctx,
      })
      await exec.flush()
      expect(res.status).toBe(204)
      return ws.bodies().filter((b) => b.type === "local_clones:teardown_remote")
    }

    expect(await runDelete(false)).toEqual([])
    const teardownFrames = await runDelete(true)
    expect(teardownFrames).toHaveLength(1)
    expect(teardownFrames[0]?.ownerAuth).toBeUndefined()
  })

  it("emits canonical lower_snake_case error codes on PATCH validation & config failures", async () => {
    const owned = makeOwnedBot({ id: "bot-1", machineId: "mach-1", runtime: "claude", modelName: "opus" })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(owned)
    const codexRes = await patchBot("bot-1", { runtime: "codex" })
    expect(codexRes.status).toBe(400)
    await expect(codexRes.json()).resolves.toMatchObject({
      error: { domainCode: "bot_codex_variant_required" },
    })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(owned)
    const noModelRes = await patchBot("bot-1", { runtime: "opencode" })
    expect(noModelRes.status).toBe(400)
    await expect(noModelRes.json()).resolves.toMatchObject({
      error: { domainCode: "bot_model_required" },
    })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(makeOwnedBot({ id: "bot-1", machineId: null }))
    const unboundRes = await patchBot("bot-1", { model: "sonnet" })
    expect(unboundRes.status).toBe(409)
    await expect(unboundRes.json()).resolves.toMatchObject({ error: { domainCode: "bot_not_bound" } })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(owned)
    q.communityMachine.isBotOnline.mockResolvedValueOnce(false)
    const offlineRes = await patchBot("bot-1", { model: "sonnet" })
    expect(offlineRes.status).toBe(409)
    await expect(offlineRes.json()).resolves.toMatchObject({ error: { domainCode: "bot_offline" } })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(owned)
    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    q.communityBot.getMachineForOwner.mockResolvedValueOnce(
      makeMachine({ id: "mach-1", availableRuntimes: [{ id: "agy", status: "healthy" }] }),
    )
    const missingRtRes = await patchBot("bot-1", { model: "sonnet" })
    expect(missingRtRes.status).toBe(400)
    await expect(missingRtRes.json()).resolves.toMatchObject({
      error: { domainCode: "bot_runtime_unavailable" },
    })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(owned)
    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    q.communityBot.getMachineForOwner.mockResolvedValueOnce(
      makeMachine({ id: "mach-1", availableRuntimes: [{ id: "claude", status: "unhealthy" }] }),
    )
    const unhealthyRtRes = await patchBot("bot-1", { model: "sonnet" })
    expect(unhealthyRtRes.status).toBe(400)
    await expect(unhealthyRtRes.json()).resolves.toMatchObject({
      error: { domainCode: "bot_runtime_unhealthy" },
    })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(owned)
    q.communityMachine.isBotOnline.mockResolvedValueOnce(true)
    q.communityBot.getMachineForOwner.mockResolvedValueOnce(
      makeMachine({ id: "mach-1", availableRuntimes: [{ id: "claude", status: "healthy" }] }),
    )
    q.communityBot.updateBot.mockResolvedValueOnce(makeUpdatedBot({ id: "bot-1" }))
    q.communityBot.updateBotRuntimeConfig.mockResolvedValueOnce(null)
    const conflictRes = await patchBot("bot-1", { model: "sonnet" })
    expect(conflictRes.status).toBe(409)
    await expect(conflictRes.json()).resolves.toMatchObject({
      error: { domainCode: "bot_runtime_config_conflict" },
    })

    const createNoModel = await postBot({ name: "B", machineId: "mach-1", runtime: "opencode" })
    expect(createNoModel.status).toBe(400)
    await expect(createNoModel.json()).resolves.toMatchObject({
      error: { domainCode: "bot_model_required" },
    })
  })
})
