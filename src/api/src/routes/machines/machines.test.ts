import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  fingerprintRuntimeModelCatalog,
  SELF_UPDATE_MIN_DAEMON_VERSION,
  WORK_THREAD_HEADER,
  WS_EVENTS,
} from "@alook/shared"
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
  getWorkThreadByChannelId: vi.fn(),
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
      softDeleteBot: m.softDeleteBot,
      listBotsForMachine: m.listBotsForMachine,
    },
    communityMember: { listMemberUserIds: m.listMemberUserIds },
    communityMembersResolver: {
      resolveChannelContentRecipientUserIds: m.resolveChannelContentRecipientUserIds,
    },
    communityWorkThread: { getWorkThreadByChannelId: m.getWorkThreadByChannelId },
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
      error: { code: "idempotency_conflict", message: "MACHINE_HAS_BOTS", retryable: false },
    })

    m.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    const noCtxFailClosed = await req.human("DELETE", "/api/community/machines/m_1", { body: { cascade: true }, env })
    expect(noCtxFailClosed.status).toBe(500)
    expect(m.softDeleteBot).not.toHaveBeenCalled()

    m.listBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    m.getBotOwnedBy.mockResolvedValueOnce({ id: "b1", avatarObjectKey: "bot-avatar/b1/objects/obj1" })
    m.listBotServerMemberships.mockResolvedValueOnce(["s1"])
    m.listBotChannelFollowTargets.mockResolvedValueOnce([{ channelId: "ch1", serverId: "s1" }])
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
    const broadcastBodies = wsFetch.mock.calls
      .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : null))
      .filter(Boolean)
    expect(broadcastBodies).toContainEqual(
      expect.objectContaining({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [], removedBotIds: ["b1"] }),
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

    // work_thread_machine bound to m_1 MUST get 403 MACHINE_MISMATCH on another machine's discover-models
    m.findActiveCredentialByBearer.mockResolvedValueOnce({ userId: "u_1", machineId: "m_1" })
    m.getWorkThreadByChannelId.mockResolvedValueOnce({ channelId: "wt_1", ownerUserId: "u_1", machineId: "m_1" })
    const crossMachineWtDiscover = await req.raw("POST", "/api/community/machines/m_other/discover-models", {
      headers: { Authorization: "Bearer cmk_wt_1", [WORK_THREAD_HEADER]: "wt_1" },
      body: { runtimeId: "codex", requestId: "req_x" },
      env,
    })
    expect(crossMachineWtDiscover.status).toBe(403)
    await expect(crossMachineWtDiscover.json()).resolves.toMatchObject({ code: "MACHINE_MISMATCH" })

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

  it("allows work_thread_machine actors on platform machine read/model/discover routes and blocks control mutations", async () => {
    m.findActiveCredentialByBearer.mockResolvedValue({ userId: "u_owner", machineId: "m_1" })
    m.getWorkThreadByChannelId.mockResolvedValue({ channelId: "wt_mach_1", ownerUserId: "u_owner", machineId: "m_1" })
    const runtime = {
      id: "claude",
      name: "Claude Code",
      available: true,
      models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    }
    m.listMachinesForUser.mockResolvedValueOnce([
      {
        id: "m_1",
        hostname: "devbox.local",
        displayName: "Dev Box",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24.0",
        daemonVersion: "0.1.94",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        status: "online",
        availableRuntimes: [runtime],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ])
    m.getMachineForOwner.mockResolvedValue({ id: "m_1", status: "online", availableRuntimes: [runtime] })

    const wtHeaders = { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_mach_1" }

    const listRes = await req.raw("GET", "/api/community/machines", { headers: wtHeaders })
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({
      machines: [{ id: "m_1", name: "Dev Box", status: "online", daemonVersion: "0.1.94" }],
      requesterMachineId: "m_1",
    })

    const detailRes = await req.raw("GET", "/api/community/machines/m_1", { headers: wtHeaders })
    expect(detailRes.status).toBe(200)
    await expect(detailRes.json()).resolves.toMatchObject({ machineId: "m_1", status: "online" })

    const modelsRes = await req.raw("GET", "/api/community/machines/m_1/models?backend=claude", { headers: wtHeaders })
    expect(modelsRes.status).toBe(200)
    await expect(modelsRes.json()).resolves.toMatchObject({ machineId: "m_1", backendId: "claude" })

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
})
