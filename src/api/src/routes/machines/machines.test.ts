import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  fingerprintRuntimeModelCatalog,
  SELF_UPDATE_MIN_DAEMON_VERSION,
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

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  findActiveAgentRunnerKeyByBearer: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
  getUserInternal: vi.fn(),
  getBotBinding: vi.fn(),
  listMachinesForUser: vi.fn(),
  resolveMachinesMaxForUser: vi.fn(),
  listMachineBackendQuotasForUser: vi.fn(),
  createPairingToken: vi.fn(),
  createReconnectPairingToken: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  getMachineForOwner: vi.fn(),
  listBotsBoundToMachine: vi.fn(),
  getBotOwnedBy: vi.fn(),
  listBotServerMemberships: vi.fn(),
  listBotChannelFollowTargets: vi.fn(),
  listBotScheduleEventIds: vi.fn(),
  listGroupDmChannelIdsForUser: vi.fn(),
  listDirectPresencePeersForUsers: vi.fn(),
  listActiveFriendshipsForBot: vi.fn(),
  buildCancelledCardBroadcastsForFriendships: vi.fn(),
  softDeleteBot: vi.fn(),
  revokeCredentialsForMachine: vi.fn(),
  revokeRunnerKeysForMachine: vi.fn(),
  deleteMachineForUser: vi.fn(),
  listBotsForMachine: vi.fn(),
  listMemberUserIds: vi.fn(),
  resolveChannelContentRecipientUserIds: vi.fn(),
}))

vi.mock("../../services/db", () => makeMockDbServices())

vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: m.getSessionWithUserByToken },
    user: { getUserInternal: m.getUserInternal },
    productPlan: { resolveMachinesMaxForUser: m.resolveMachinesMaxForUser },
    communityMachine: {
      findActiveAgentRunnerKeyByBearer: m.findActiveAgentRunnerKeyByBearer,
      findActiveCredentialByBearer: m.findActiveCredentialByBearer,
      listMachinesForUser: m.listMachinesForUser,
      listMachineBackendQuotasForUser: m.listMachineBackendQuotasForUser,
      createPairingToken: m.createPairingToken,
      createReconnectPairingToken: m.createReconnectPairingToken,
      getMachineByIdForUser: m.getMachineByIdForUser,
      revokeCredentialsForMachine: m.revokeCredentialsForMachine,
      revokeRunnerKeysForMachine: m.revokeRunnerKeysForMachine,
      deleteMachineForUser: m.deleteMachineForUser,
    },
    communityBot: {
      getBotBinding: m.getBotBinding,
      getMachineForOwner: m.getMachineForOwner,
      listBotsBoundToMachine: m.listBotsBoundToMachine,
      getBotOwnedBy: m.getBotOwnedBy,
      listBotServerMemberships: m.listBotServerMemberships,
      listBotChannelFollowTargets: m.listBotChannelFollowTargets,
      listBotScheduleEventIds: m.listBotScheduleEventIds,
      softDeleteBot: m.softDeleteBot,
      listBotsForMachine: m.listBotsForMachine,
    },
    communityGroupDm: {
      listGroupDmChannelIdsForUser: m.listGroupDmChannelIdsForUser,
    },
    communityFriendship: {
      listDirectPresencePeersForUsers: m.listDirectPresencePeersForUsers,
      listActiveFriendshipsForBot: m.listActiveFriendshipsForBot,
      buildCancelledCardBroadcastsForFriendships: m.buildCancelledCardBroadcastsForFriendships,
    },
    communityMember: { listMemberUserIds: m.listMemberUserIds },
    communityMembersResolver: {
      resolveChannelContentRecipientUserIds: m.resolveChannelContentRecipientUserIds,
    },
  }),
)

import { queries } from "@alook/shared/db"
import { app } from "../../app"

const SECRET = "machines-routes-secret"
const makeEnv = (overrides?: { wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; mediaDelete?: ReturnType<typeof vi.fn> }) =>
  makeApiEnv(SECRET, {
    wsFetch: overrides?.wsFetch ?? (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      return url.includes("/rate-limit/check")
        ? Response.json({ allowed: true })
        : Response.json({ sent: 1, unsupported: 0 })
    }),
    ...(overrides?.mediaDelete
      ? { overrides: { COMMUNITY_MEDIA: { delete: overrides.mediaDelete } as unknown as R2Bucket } }
      : {}),
  })
const req = createRouteRequester(app, SECRET, { token: "tok_m", makeEnv })

const sampleBotRow = {
  id: "bot_1",
  name: "Helper",
  discriminator: "0001",
  runtime: "claude",
  modelName: null,
  reasoningEffort: null,
  runtimeConfigRevision: 1,
}

describe("community/machines routes (10 routes, 11 handlers)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "u_owner", email: "owner@example.test" }))
    m.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "u_owner", machineId: "m_source", agentId: "bot_1" }))
    m.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    m.getBotBinding.mockResolvedValue({ machineId: "m_source", isActive: true })
    m.listMemberUserIds.mockResolvedValue(["u_owner"])
    m.resolveChannelContentRecipientUserIds.mockResolvedValue(["u_owner"])
    m.listActiveFriendshipsForBot.mockResolvedValue([])
    m.buildCancelledCardBroadcastsForFriendships.mockResolvedValue([])
  })

  it("handles GET /machines for bot and human views, POST /pair, GET /:id, and GET /:id/models", async () => {
    const env = makeEnv()

    m.listMachinesForUser.mockResolvedValue([
      {
        id: "m_1",
        displayName: "Workstation",
        status: "online",
        daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION,
        availableRuntimes: [{ id: "codex-cli", status: "healthy" }],
      },
    ])
    m.resolveMachinesMaxForUser.mockResolvedValue({ plan: { id: "pro", displayName: "Pro" }, isFounder: false, value: 5 })
    m.listMachineBackendQuotasForUser.mockResolvedValue(new Map())

    const botList = await req.raw("GET", "/api/community/machines", { headers: { Authorization: "Bearer crk_bot" }, env })
    expect(botList.status).toBe(200)
    await expect(botList.json()).resolves.toEqual({
      machines: [{ id: "m_1", name: "Workstation", status: "online", daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION }],
      requesterMachineId: "m_source",
    })

    const humanList = await req.human("GET", "/api/community/machines?view=list", { env })
    expect(humanList.status).toBe(200)
    await expect(humanList.json()).resolves.toMatchObject({ complete: true, machines: [{ id: "m_1" }] })

    const humanObs = await req.human("GET", "/api/community/machines?view=observations", { env })
    expect(humanObs.status).toBe(200)
    await expect(humanObs.json()).resolves.toMatchObject({
      machineCapacity: { limit: 5, ownedCount: 1, onlineCount: 1 },
      quotas: [{ machineId: "m_1" }],
    })

    m.createPairingToken.mockResolvedValueOnce({ tokenId: "cmt_pair", expiresAt: "2099-01-01T00:00:00.000Z" })
    const pairOk = await req.human("POST", "/api/community/machines/pair", { env })
    expect(pairOk.status).toBe(200)
    await expect(pairOk.json()).resolves.toEqual({ tokenId: "cmt_pair", expiresAt: "2099-01-01T00:00:00.000Z" })

    m.createPairingToken.mockResolvedValueOnce({ tokenId: "cmt_self", expiresAt: "2099-01-01T00:00:00.000Z" })
    const pairSelfHosted = await req.human("POST", "/api/community/machines/pair", {
      env: { ...env, ALOOK_SELF_HOSTED: "1", DEV_WS_DO_URL: "http://localhost:15212" },
    })
    expect(pairSelfHosted.status).toBe(200)
    await expect(pairSelfHosted.json()).resolves.toEqual({
      tokenId: "cmt_self",
      expiresAt: "2099-01-01T00:00:00.000Z",
      wsPort: 15212,
      selfHosted: true,
    })

    const pairBotDenied = await req.human("POST", "/api/community/machines/pair", {
      headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" },
      env,
    })
    expect(pairBotDenied.status).toBe(403)

    m.getMachineForOwner.mockResolvedValue({
      id: "m_1",
      status: "online",
      availableRuntimes: [
        {
          id: "codex-cli",
          status: "healthy",
          reasoning: {
            catalogOrigin: "native_report",
            models: [{ id: "provider/model", supportedReasoningEfforts: [{ value: "high" }] }],
          },
        },
      ],
    })
    const getOne = await req.human("GET", "/api/community/machines/m_1", { env })
    expect(getOne.status).toBe(200)
    await expect(getOne.json()).resolves.toMatchObject({ machineId: "m_1", status: "online" })

    const getModels = await req.human("GET", "/api/community/machines/m_1/models?backend=codex-cli&model=provider%2Fmodel", { env })
    expect(getModels.status).toBe(200)
    await expect(getModels.json()).resolves.toMatchObject({ inCatalog: true, model: { id: "provider/model" } })
  })

  it("handles DELETE /machines/:id cascade, fail-closed 500 without ExecutionContext, and 409 MACHINE_HAS_BOTS", async () => {
    const mediaDelete = vi.fn(async () => undefined)
    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1, unsupported: 0 }),
    )
    const exec = makeExecutionCtx()
    const env = makeEnv({ mediaDelete, wsFetch })

    m.getMachineByIdForUser.mockResolvedValue({ id: "m_1", userId: "u_owner" })
    m.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    const hasBots = await req.human("DELETE", "/api/community/machines/m_1", { env })
    expect(hasBots.status).toBe(409)
    await expect(hasBots.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "idempotency_conflict",
        domainCode: "machine_has_bots",
        message: "Machine still has bots bound to it.",
        retryable: false,
      },
    })

    m.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    const noCtxFailClosed = await req.human("DELETE", "/api/community/machines/m_1", { body: { cascade: true }, env })
    expect(noCtxFailClosed.status).toBe(500)
    expect(m.softDeleteBot).not.toHaveBeenCalled()

    m.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    m.getBotOwnedBy.mockResolvedValueOnce({ id: "b1", avatarObjectKey: "bot-avatar/b1/objects/obj1" })
    m.listBotServerMemberships.mockResolvedValueOnce(["s1"])
    m.listBotChannelFollowTargets.mockResolvedValueOnce([{ channelId: "ch1", serverId: "s1" }])
    m.listBotScheduleEventIds.mockResolvedValueOnce(["sch_m1"])
    m.listGroupDmChannelIdsForUser.mockResolvedValueOnce(["gdm_m1"])
    m.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([["b1", { friendIds: ["u_peer"], dmPeerIds: [], groupDmPeerIds: [], allPeerIds: ["u_peer"] }]]),
    )
    m.softDeleteBot.mockResolvedValueOnce(true)
    m.revokeCredentialsForMachine.mockResolvedValueOnce({ doNames: ["do_1"] })
    m.revokeRunnerKeysForMachine.mockResolvedValueOnce(undefined)
    m.deleteMachineForUser.mockResolvedValueOnce({ id: "m_1" })

    const waitUntilSpy = vi.spyOn(exec.ctx, "waitUntil")
    const cascadeOk = await req.human("DELETE", "/api/community/machines/m_1", {
      body: { cascade: true },
      env,
      execCtx: exec.ctx,
    })
    expect(cascadeOk.status).toBe(204)
    expect(waitUntilSpy).toHaveBeenCalled()
    await exec.flush()
    expect(mediaDelete).toHaveBeenCalledWith(["bot-avatar/b1/objects/obj1", "bot-avatar/b1"])
    const wsRequests = wsFetch.mock.calls.map(([input, init]) => ({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    }))
    const deliveryEvents = wsRequests
      .flatMap((entry) => (Array.isArray(entry.body?.deliveries) ? entry.body.deliveries : []))
      .map((d: { event?: unknown }) => d.event)
    expect(deliveryEvents).toContainEqual(
      expect.objectContaining({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [], removedBotIds: ["b1"] }),
    )
    expect(wsRequests).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining("/owner-schedule/u_owner/sync-alarm"),
        body: { ownerUserId: "u_owner", eventId: "sch_m1", reason: "deleted" },
      }),
    )
    expect(wsRequests.map((entry) => entry.body)).toContainEqual(
      expect.objectContaining({
        userIds: expect.arrayContaining(["u_peer", "u_owner"]),
        message: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "b1", online: false }),
      }),
    )
    expect(wsRequests.map((entry) => entry.body?.message)).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
        channelId: "gdm_m1",
        serverId: null,
        userId: "b1",
        relation: "access",
        present: false,
      }),
    )
  })

  it("handles discover-models (async 202 + sync wait/cache + 4096-byte bound) and control routes (reconnect, refresh, reset-agents, stop, update)", async () => {
    const catalog = {
      updateMode: "unsupported" as const,
      catalogOrigin: "native_report" as const,
      defaultModelId: "provider/model",
      models: [{ id: "provider/model", supportedReasoningEfforts: [{ value: "high" }] }],
    }
    const fingerprint = await fingerprintRuntimeModelCatalog(catalog)
    const wsFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.includes("/rate-limit/check")) {
        return Response.json({ allowed: true })
      }
      if (url.includes("/discover-models?wait=1&cache=1")) {
        return Response.json({
          sent: 0,
          unsupported: 0,
          cached: true,
          observedAt: "2026-10-29T00:00:00Z",
          catalogFingerprint: fingerprint,
        })
      }
      return Response.json({ sent: 1, unsupported: 0 })
    })
    const env = makeEnv({ wsFetch })

    m.getMachineByIdForUser.mockResolvedValue({
      id: "m_1",
      status: "online",
      daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION,
      availableRuntimes: [{ id: "codex", status: "healthy", reasoning: catalog }],
    })

    expect((await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "codex", requestId: "req_1" },
      env,
    })).status).toBe(202)

    const cachedBotDiscover = await req.raw("POST", "/api/community/machines/m_1/discover-models?wait=1", {
      headers: { Authorization: "Bearer crk_bot" },
      body: { runtimeId: "codex", requestId: "req_2" },
      env,
    })
    expect(cachedBotDiscover.status).toBe(200)
    await expect(cachedBotDiscover.json()).resolves.toMatchObject({ source: "cached_report", requestId: "req_2" })

    // Machine credentials fail closed with 403 on discover-models
    const crossMachineWtDiscover = await req.raw("POST", "/api/community/machines/m_other/discover-models", {
      headers: { Authorization: "Bearer cmk_wt_1", [WORK_THREAD_HEADER]: "wt_1" },
      body: { runtimeId: "codex", requestId: "req_x" },
      env,
    })
    expect(crossMachineWtDiscover.status).toBe(403)

    expect((await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "codex", requestId: "req_3", extra: "x".repeat(4096) },
      env,
    })).status).toBe(400)

    m.createReconnectPairingToken.mockResolvedValueOnce({ tokenId: "cmt_reconn", expiresAt: "2099-01-01T00:00:00.000Z" })
    expect((await req.human("POST", "/api/community/machines/m_1/reconnect", { env })).status).toBe(200)

    const refresh = await req.human("POST", "/api/community/machines/m_1/refresh", { env })
    expect(refresh.status).toBe(200)
    await expect(refresh.json()).resolves.toEqual({ dispatched: true })

    m.getMachineByIdForUser.mockResolvedValueOnce({ id: "m_1", status: "offline", daemonVersion: "0.1.24", availableRuntimes: [] })
    const offlineRefresh = await req.human("POST", "/api/community/machines/m_1/refresh", { env })
    expect(offlineRefresh.status).toBe(409)
    await expect(offlineRefresh.json()).resolves.toMatchObject({
      error: { message: "This machine is offline." },
    })

    m.listBotsForMachine.mockResolvedValueOnce([sampleBotRow])
    const resetAgents = await req.human("POST", "/api/community/machines/m_1/reset-agents", { env })
    expect(resetAgents.status).toBe(200)
    await expect(resetAgents.json()).resolves.toEqual({ dispatched: 1 })

    expect((await req.human("POST", "/api/community/machines/m_1/stop", { env })).status).toBe(200)

    const update = await req.human("POST", "/api/community/machines/m_1/update", { env })
    expect(update.status).toBe(200)
    await expect(update.json()).resolves.toEqual({ dispatched: true })

    m.getMachineByIdForUser.mockResolvedValueOnce({ id: "m_1", status: "online", daemonVersion: "0.0.1", availableRuntimes: [] })
    expect((await req.human("POST", "/api/community/machines/m_1/update", { env })).status).toBe(409)
  })

  it("bounds concurrent DO force-close and cascade fanout fetches and validates batch reset counts", async () => {
    let activeForceClose = 0
    let maxActiveForceClose = 0
    let activeBroadcast = 0
    let maxActiveBroadcast = 0
    let forceCloseDone = 0
    let broadcastStartedBeforeForceCloseDone = false

    const doNames = ["do_1", "do_2", "do_3", "do_4", "do_5", "do_6"]
    const forceCloseBodies: unknown[] = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.includes("/force-close")) {
        forceCloseBodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : null)
        activeForceClose++
        maxActiveForceClose = Math.max(maxActiveForceClose, activeForceClose)
        await new Promise((resolve) => setTimeout(resolve, 10))
        activeForceClose--
        forceCloseDone++
        return Response.json({ ok: true })
      }
      if (url.includes("/forward-batch-reset")) return Response.json({ sent: -3 })
      if (url.includes("/owner-security/inventory")) {
        return Response.json({ inventory: { revocationRev: 0, trustedDevices: [] }, revocationList: null })
      }
      if (forceCloseDone < doNames.length) broadcastStartedBeforeForceCloseDone = true
      activeBroadcast++
      maxActiveBroadcast = Math.max(maxActiveBroadcast, activeBroadcast)
      await new Promise((resolve) => setTimeout(resolve, 10))
      activeBroadcast--
      return Response.json({ ok: true })
    })
    const exec = makeExecutionCtx()
    const env = makeEnv({ wsFetch })

    m.getMachineByIdForUser.mockResolvedValue({
      id: "m_1",
      userId: "u_owner",
      status: "online",
      daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION,
      availableRuntimes: [],
    })
    m.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    m.getBotOwnedBy.mockResolvedValueOnce({ id: "b1", avatarObjectKey: null })
    m.listBotServerMemberships.mockResolvedValueOnce(["s1", "s2", "s3", "s4"])
    m.listBotChannelFollowTargets.mockResolvedValueOnce([
      { channelId: "ch1", serverId: "s1" },
      { channelId: "ch2", serverId: "s2" },
    ])
    m.listBotScheduleEventIds.mockResolvedValueOnce([])
    m.listGroupDmChannelIdsForUser.mockResolvedValueOnce([])
    m.listDirectPresencePeersForUsers.mockResolvedValueOnce(new Map())
    m.softDeleteBot.mockResolvedValueOnce(true)
    m.revokeCredentialsForMachine.mockResolvedValueOnce({ doNames })
    m.revokeRunnerKeysForMachine.mockResolvedValueOnce(undefined)
    m.deleteMachineForUser.mockResolvedValueOnce({ id: "m_1" })

    const delRes = await req.human("DELETE", "/api/community/machines/m_1", {
      body: { cascade: true },
      env,
      execCtx: exec.ctx,
    })
    expect(delRes.status).toBe(204)
    await exec.flush()
    expect(maxActiveForceClose).toBeLessThanOrEqual(4)
    expect(maxActiveBroadcast).toBeLessThanOrEqual(2)
    expect(broadcastStartedBeforeForceCloseDone).toBe(false)
    expect(forceCloseBodies).toEqual(doNames.map(() => ({ reason: "machine_deleted", deletedBotIds: ["b1"] })))

    m.listBotsForMachine.mockResolvedValueOnce([sampleBotRow])
    const malformedReset = await req.human("POST", "/api/community/machines/m_1/reset-agents", { env })
    expect(malformedReset.status).toBe(409)
    await expect(malformedReset.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: { code: "idempotency_conflict", message: "This machine is offline — reconnect it before resetting bots." },
    })
  })

  it("rejects machine credentials fail-closed with 403 on platform machine read, model, and control routes", async () => {
    const wtHeaders = { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_mach_1" }

    expect((await req.raw("GET", "/api/community/machines", { headers: wtHeaders })).status).toBe(403)
    expect((await req.raw("GET", "/api/community/machines/m_1", { headers: wtHeaders })).status).toBe(403)
    expect((await req.raw("GET", "/api/community/machines/m_1/models?backend=claude", { headers: wtHeaders })).status).toBe(403)
    expect((await req.human("POST", "/api/community/machines/m_1/stop", { headers: wtHeaders })).status).toBe(403)
  })

  it("emits machine.enroll paywall telemetry on MACHINE_LIMIT_REACHED for pair and reconnect", async () => {
    const writeDataPoint = vi.fn()
    const env = makeApiEnv(SECRET, { overrides: { ANALYTICS: { writeDataPoint } } })
    const limitErr = new queries.productPlan.MachineLimitReachedError({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      limit: 1,
      ownedCount: 1,
      onlineCount: 1,
    })
    m.createPairingToken.mockRejectedValueOnce(limitErr)
    m.createReconnectPairingToken.mockRejectedValueOnce(limitErr)

    const pairRes = await req.human("POST", "/api/community/machines/pair", { env })
    expect(pairRes.status).toBe(409)
    const reconnectRes = await req.human("POST", "/api/community/machines/m_1/reconnect", { env })
    expect(reconnectRes.status).toBe(409)

    const enrollCalls = writeDataPoint.mock.calls.filter(
      (call) => Array.isArray(call[0]?.blobs) && call[0].blobs[1] === "machine.enroll",
    )
    expect(enrollCalls).toHaveLength(2)
    for (const call of enrollCalls) {
      expect(call[0]).toMatchObject({
        blobs: expect.arrayContaining(["operation", "machine.enroll", "u_owner", "api", "server", "paywall", "free", "error", "machine_limit_reached"]),
      })
    }

    writeDataPoint.mockClear()
    m.createPairingToken.mockResolvedValueOnce({ tokenId: "tok_pair", expiresAt: "2026-12-25T00:00:00.000Z" })
    m.createReconnectPairingToken.mockResolvedValueOnce({ tokenId: "tok_rec", expiresAt: "2026-12-25T00:00:00.000Z" })
    expect((await req.human("POST", "/api/community/machines/pair", { env })).status).toBe(200)
    expect((await req.human("POST", "/api/community/machines/m_1/reconnect", { env })).status).toBe(200)
    const okEnroll = writeDataPoint.mock.calls
      .map((call) => call[0].blobs)
      .filter((blobs) => blobs[1] === "machine.enroll")
    expect(okEnroll).toEqual([
      ["operation", "machine.enroll", "u_owner", "api", "server", expect.any(String), "pair", "", "ok", "", ""],
      ["operation", "machine.enroll", "u_owner", "api", "server", expect.any(String), "reconnect", "", "ok", "", ""],
    ])
  })

  it("rate-limits POST /machines/pair and POST /machines/:id/discover-models with 429 + Retry-After before DB or WS-DO work", async () => {
    const wsFetch = vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 37 }))
    const env = makeEnv({ wsFetch })

    const pairRes = await req.human("POST", "/api/community/machines/pair", { env })
    expect(pairRes.status).toBe(429)
    expect(pairRes.headers.get("Retry-After")).toBe("37")
    expect(m.createPairingToken).not.toHaveBeenCalled()

    const discoverHumanRes = await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "codex", requestId: "req_rl" },
      env,
    })
    expect(discoverHumanRes.status).toBe(429)
    expect(discoverHumanRes.headers.get("Retry-After")).toBe("37")

    const discoverBotRes = await req.raw("POST", "/api/community/machines/m_1/discover-models", {
      headers: { Authorization: "Bearer crk_bot" },
      body: { runtimeId: "codex", requestId: "req_rl_bot" },
      env,
    })
    expect(discoverBotRes.status).toBe(429)
    expect(discoverBotRes.headers.get("Retry-After")).toBe("37")
    expect(m.getMachineByIdForUser).not.toHaveBeenCalled()
    expect(wsFetch).toHaveBeenCalledTimes(3)
  })

  it("emits canonical domain codes across reconnect, machine get/models, and human model discovery", async () => {
    const env = makeEnv()

    m.createReconnectPairingToken.mockRejectedValueOnce(
      new queries.productPlan.ProductEntitlementUnavailableError("machine_limit", "plan_unavailable"),
    )
    const recUnavail = await req.human("POST", "/api/community/machines/m_1/reconnect", { env })
    expect(recUnavail.status).toBe(503)
    await expect(recUnavail.json()).resolves.toMatchObject({
      error: { domainCode: "machine_limit_unavailable" },
    })

    m.createReconnectPairingToken.mockRejectedValueOnce(new Error("machine not owned by user"))
    const recMissing = await req.human("POST", "/api/community/machines/m_1/reconnect", { env })
    expect(recMissing.status).toBe(404)
    await expect(recMissing.json()).resolves.toMatchObject({
      error: { domainCode: "machine_not_found" },
    })

    m.getMachineForOwner.mockResolvedValueOnce(null)
    const getMissing = await req.human("GET", "/api/community/machines/m_missing", { env })
    expect(getMissing.status).toBe(404)
    await expect(getMissing.json()).resolves.toMatchObject({
      error: { domainCode: "machine_not_found" },
    })

    m.getMachineForOwner.mockResolvedValueOnce(null)
    const modelsMissing = await req.human("GET", "/api/community/machines/m_missing/models?backend=claude", {
      env,
    })
    expect(modelsMissing.status).toBe(404)
    await expect(modelsMissing.json()).resolves.toMatchObject({
      error: { domainCode: "machine_not_found" },
    })

    const wsAllow = (resp: unknown, status = 200) =>
      makeEnv({
        wsFetch: async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          if (url.includes("/rate-limit/check")) return Response.json({ allowed: true })
          return Response.json(resp, { status })
        },
      })

    m.getMachineByIdForUser.mockResolvedValueOnce(null)
    const discMissing = await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "claude", requestId: "req_1" },
      env: wsAllow({ sent: 1 }),
    })
    expect(discMissing.status).toBe(404)
    await expect(discMissing.json()).resolves.toMatchObject({
      error: { domainCode: "machine_not_found" },
    })

    m.getMachineByIdForUser.mockResolvedValueOnce({ id: "m_1", status: "offline", availableRuntimes: [] })
    const discOffline = await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "claude", requestId: "req_2" },
      env: wsAllow({ sent: 1 }),
    })
    expect(discOffline.status).toBe(409)
    await expect(discOffline.json()).resolves.toMatchObject({
      error: { domainCode: "machine_offline" },
    })

    m.getMachineByIdForUser.mockResolvedValue({
      id: "m_1",
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy" }],
    })
    const discInvalid = await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "" },
      env: wsAllow({ sent: 1 }),
    })
    expect(discInvalid.status).toBe(400)
    await expect(discInvalid.json()).resolves.toMatchObject({
      error: { domainCode: "invalid_discovery_request" },
    })

    const discNoRt = await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "codex-cli", requestId: "req_3" },
      env: wsAllow({ sent: 1 }),
    })
    expect(discNoRt.status).toBe(400)
    await expect(discNoRt.json()).resolves.toMatchObject({
      error: { domainCode: "runtime_not_found" },
    })

    const discUpgrade = await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "claude", requestId: "req_4" },
      env: wsAllow({ sent: 0, unsupported: 1 }),
    })
    expect(discUpgrade.status).toBe(409)
    await expect(discUpgrade.json()).resolves.toMatchObject({
      error: { domainCode: "upgrade_required" },
    })

    const discUnavail = await req.human("POST", "/api/community/machines/m_1/discover-models", {
      body: { runtimeId: "claude", requestId: "req_5" },
      env: wsAllow({ error: "down" }, 503),
    })
    expect(discUnavail.status).toBe(503)
    await expect(discUnavail.json()).resolves.toMatchObject({
      error: { domainCode: "discovery_unavailable" },
    })
  })
})
