import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
  fingerprintRuntimeModelCatalog,
  SELF_UPDATE_MIN_DAEMON_VERSION,
  WORK_THREAD_HEADER,
  WS_EVENTS,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockListMachinesForUser = vi.fn()
const mockResolveMachinesMaxForUser = vi.fn()
const mockListMachineBackendQuotasForUser = vi.fn()
const mockCreatePairingToken = vi.fn()
const mockCreateReconnectPairingToken = vi.fn()
const mockGetMachineByIdForUser = vi.fn()
const mockGetMachineForOwner = vi.fn()
const mockListBotsBoundToMachine = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockListBotServerMemberships = vi.fn()
const mockListBotChannelFollowTargets = vi.fn()
const mockSoftDeleteBot = vi.fn()
const mockRevokeCredentialsForMachine = vi.fn()
const mockRevokeRunnerKeysForMachine = vi.fn()
const mockDeleteMachineForUser = vi.fn()
const mockListBotsForMachine = vi.fn()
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
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      productPlan: {
        ...actual.queries.productPlan,
        resolveMachinesMaxForUser: (...args: unknown[]) => mockResolveMachinesMaxForUser(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
        listMachinesForUser: (...args: unknown[]) => mockListMachinesForUser(...args),
        listMachineBackendQuotasForUser: (...args: unknown[]) =>
          mockListMachineBackendQuotasForUser(...args),
        createPairingToken: (...args: unknown[]) => mockCreatePairingToken(...args),
        createReconnectPairingToken: (...args: unknown[]) =>
          mockCreateReconnectPairingToken(...args),
        getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args),
        revokeCredentialsForMachine: (...args: unknown[]) =>
          mockRevokeCredentialsForMachine(...args),
        revokeRunnerKeysForMachine: (...args: unknown[]) =>
          mockRevokeRunnerKeysForMachine(...args),
        deleteMachineForUser: (...args: unknown[]) => mockDeleteMachineForUser(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getMachineForOwner: (...args: unknown[]) => mockGetMachineForOwner(...args),
        listBotsBoundToMachine: (...args: unknown[]) => mockListBotsBoundToMachine(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        listBotServerMemberships: (...args: unknown[]) => mockListBotServerMemberships(...args),
        listBotChannelFollowTargets: (...args: unknown[]) =>
          mockListBotChannelFollowTargets(...args),
        softDeleteBot: (...args: unknown[]) => mockSoftDeleteBot(...args),
        listBotsForMachine: (...args: unknown[]) => mockListBotsForMachine(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
      },
      communityMembersResolver: {
        ...actual.queries.communityMembersResolver,
        resolveChannelContentRecipientUserIds: (...args: unknown[]) =>
          mockResolveChannelContentRecipientUserIds(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "machines-routes-secret"

function makeCookie(token = "tok_m"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

const HUMAN_HEADERS = {
  Cookie: makeCookie(),
  [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
}

function makeEnv(overrides: {
  wsFetch?: ReturnType<typeof vi.fn>
  mediaDelete?: ReturnType<typeof vi.fn>
} = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: {
      delete: overrides.mediaDelete ?? vi.fn(async () => undefined),
    } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch:
        overrides.wsFetch
        ?? vi.fn(async () => Response.json({ sent: 1, unsupported: 0 })),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/machines routes (10 routes, 11 handlers)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u_owner",
      email: "owner@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "u_owner",
      machineId: "m_source",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_source", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_source", isActive: true })
    mockListMemberUserIds.mockResolvedValue(["u_owner"])
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["u_owner"])
  })

  it("handles GET /machines for bot and human views, POST /pair, GET /:id, and GET /:id/models", async () => {
    const env = makeEnv()

    mockListMachinesForUser.mockResolvedValue([
      {
        id: "m_1",
        displayName: "Workstation",
        status: "online",
        daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION,
        availableRuntimes: [{ id: "codex-cli", status: "healthy" }],
      },
    ])
    mockResolveMachinesMaxForUser.mockResolvedValue({
      plan: { id: "pro", displayName: "Pro" },
      isFounder: false,
      value: 5,
    })
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map())

    const botList = await app.request(
      "https://alook.ai/api/community/machines",
      { headers: { Authorization: "Bearer crk_bot" } },
      env,
    )
    expect(botList.status).toBe(200)
    await expect(botList.json()).resolves.toEqual({
      machines: [
        {
          id: "m_1",
          name: "Workstation",
          status: "online",
          daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION,
        },
      ],
      requesterMachineId: "m_source",
    })

    const humanList = await app.request(
      "https://alook.ai/api/community/machines?view=list",
      { headers: HUMAN_HEADERS },
      env,
    )
    expect(humanList.status).toBe(200)
    await expect(humanList.json()).resolves.toMatchObject({ complete: true, machines: [{ id: "m_1" }] })

    const humanObs = await app.request(
      "https://alook.ai/api/community/machines?view=observations",
      { headers: HUMAN_HEADERS },
      env,
    )
    expect(humanObs.status).toBe(200)
    await expect(humanObs.json()).resolves.toMatchObject({
      machineCapacity: { limit: 5, ownedCount: 1, onlineCount: 1 },
      quotas: [{ machineId: "m_1" }],
    })

    mockCreatePairingToken.mockResolvedValueOnce({
      tokenId: "cmt_pair",
      expiresAt: "2099-01-01T00:00:00.000Z",
    })
    const pairOk = await app.request(
      "https://alook.ai/api/community/machines/pair",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(pairOk.status).toBe(200)
    await expect(pairOk.json()).resolves.toEqual({
      tokenId: "cmt_pair",
      expiresAt: "2099-01-01T00:00:00.000Z",
    })

    const pairBotDenied = await app.request(
      "https://alook.ai/api/community/machines/pair",
      {
        method: "POST",
        headers: { ...HUMAN_HEADERS, [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" },
      },
      env,
    )
    expect(pairBotDenied.status).toBe(403)

    mockGetMachineForOwner.mockResolvedValue({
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
    const getOne = await app.request(
      "https://alook.ai/api/community/machines/m_1",
      { headers: HUMAN_HEADERS },
      env,
    )
    expect(getOne.status).toBe(200)
    await expect(getOne.json()).resolves.toMatchObject({ machineId: "m_1", status: "online" })

    const getModels = await app.request(
      "https://alook.ai/api/community/machines/m_1/models?backend=codex-cli&model=provider%2Fmodel",
      { headers: HUMAN_HEADERS },
      env,
    )
    expect(getModels.status).toBe(200)
    await expect(getModels.json()).resolves.toMatchObject({
      inCatalog: true,
      model: { id: "provider/model" },
    })
  })

  it("handles DELETE /machines/:id cascade, fail-closed 500 without ExecutionContext, and 409 MACHINE_HAS_BOTS", async () => {
    const mediaDelete = vi.fn(async () => undefined)
    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1, unsupported: 0 }),
    )
    const waitUntil = vi.fn()
    const env = makeEnv({ mediaDelete, wsFetch })
    const execCtx = { waitUntil } as unknown as ExecutionContext

    mockGetMachineByIdForUser.mockResolvedValue({ id: "m_1", userId: "u_owner" })
    mockListBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    const hasBots = await app.request(
      "https://alook.ai/api/community/machines/m_1",
      { method: "DELETE", headers: HUMAN_HEADERS },
      env,
    )
    expect(hasBots.status).toBe(409)
    await expect(hasBots.json()).resolves.toEqual({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "idempotency_conflict",
        message: "MACHINE_HAS_BOTS",
        retryable: false,
      },
    })

    mockListBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    const noCtxFailClosed = await app.request(
      "https://alook.ai/api/community/machines/m_1",
      {
        method: "DELETE",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ cascade: true }),
      },
      env,
    )
    expect(noCtxFailClosed.status).toBe(500)
    expect(mockSoftDeleteBot).not.toHaveBeenCalled()

    mockListBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    mockGetBotOwnedBy.mockResolvedValueOnce({
      id: "b1",
      avatarObjectKey: "bot-avatar/b1/objects/obj1",
    })
    mockListBotServerMemberships.mockResolvedValueOnce(["s1"])
    mockListBotChannelFollowTargets.mockResolvedValueOnce([{ channelId: "ch1", serverId: "s1" }])
    mockSoftDeleteBot.mockResolvedValueOnce(true)
    mockRevokeCredentialsForMachine.mockResolvedValueOnce({ doNames: ["do_1"] })
    mockRevokeRunnerKeysForMachine.mockResolvedValueOnce(undefined)
    mockDeleteMachineForUser.mockResolvedValueOnce({ id: "m_1" })

    const cascadeOk = await app.fetch(
      new Request("https://alook.ai/api/community/machines/m_1", {
        method: "DELETE",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ cascade: true }),
      }),
      env,
      execCtx,
    )
    expect(cascadeOk.status).toBe(204)
    expect(waitUntil).toHaveBeenCalled()
    await Promise.all(waitUntil.mock.calls.map(([p]) => p))
    expect(mediaDelete).toHaveBeenCalledWith(["bot-avatar/b1/objects/obj1", "bot-avatar/b1"])
    const broadcastBodies = wsFetch.mock.calls
      .map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : null))
      .filter(Boolean)
    expect(broadcastBodies).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [],
        removedBotIds: ["b1"],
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
    const wsFetch = vi.fn(async (input: string) => {
      if (input.includes("/discover-models?wait=1&cache=1")) {
        return Response.json({
          sent: 0,
          unsupported: 0,
          cached: true,
          observedAt: "2026-10-29T00:00:00Z",
          catalogFingerprint: fingerprint,
        })
      }
      if (input.includes("/discover-models")) {
        return Response.json({ sent: 1, unsupported: 0 })
      }
      return Response.json({ sent: 1, unsupported: 0 })
    })
    const env = makeEnv({ wsFetch })

    mockGetMachineByIdForUser.mockResolvedValue({
      id: "m_1",
      status: "online",
      daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION,
      availableRuntimes: [{ id: "codex", status: "healthy", reasoning: catalog }],
    })

    const asyncDiscover = await app.request(
      "https://alook.ai/api/community/machines/m_1/discover-models",
      {
        method: "POST",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeId: "codex", requestId: "req_1" }),
      },
      env,
    )
    expect(asyncDiscover.status).toBe(202)

    const cachedBotDiscover = await app.request(
      "https://alook.ai/api/community/machines/m_1/discover-models?wait=1",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot", "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeId: "codex", requestId: "req_2" }),
      },
      env,
    )
    expect(cachedBotDiscover.status).toBe(200)
    await expect(cachedBotDiscover.json()).resolves.toMatchObject({
      source: "cached_report",
      requestId: "req_2",
    })

    const oversized = await app.request(
      "https://alook.ai/api/community/machines/m_1/discover-models",
      {
        method: "POST",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeId: "codex", requestId: "req_3", extra: "x".repeat(4096) }),
      },
      env,
    )
    expect(oversized.status).toBe(400)

    mockCreateReconnectPairingToken.mockResolvedValueOnce({
      tokenId: "cmt_reconn",
      expiresAt: "2099-01-01T00:00:00.000Z",
    })
    const reconnect = await app.request(
      "https://alook.ai/api/community/machines/m_1/reconnect",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(reconnect.status).toBe(200)

    const refresh = await app.request(
      "https://alook.ai/api/community/machines/m_1/refresh",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(refresh.status).toBe(200)
    await expect(refresh.json()).resolves.toEqual({ dispatched: true })

    mockListBotsForMachine.mockResolvedValueOnce([
      {
        id: "bot_1",
        name: "Helper",
        discriminator: "0001",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
    ])
    const resetAgents = await app.request(
      "https://alook.ai/api/community/machines/m_1/reset-agents",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(resetAgents.status).toBe(200)
    await expect(resetAgents.json()).resolves.toEqual({ dispatched: 1 })

    const stop = await app.request(
      "https://alook.ai/api/community/machines/m_1/stop",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(stop.status).toBe(200)

    const update = await app.request(
      "https://alook.ai/api/community/machines/m_1/update",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(update.status).toBe(200)
    await expect(update.json()).resolves.toEqual({ dispatched: true })

    mockGetMachineByIdForUser.mockResolvedValueOnce({
      id: "m_1",
      status: "online",
      daemonVersion: "0.0.1",
      availableRuntimes: [],
    })
    const tooOld = await app.request(
      "https://alook.ai/api/community/machines/m_1/update",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(tooOld.status).toBe(409)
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
    const wsFetch = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.includes("/force-close")) {
        forceCloseBodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : null)
        activeForceClose++
        maxActiveForceClose = Math.max(maxActiveForceClose, activeForceClose)
        await new Promise((resolve) => setTimeout(resolve, 10))
        activeForceClose--
        forceCloseDone++
        return Response.json({ ok: true })
      }
      if (input.includes("/forward-batch-reset")) {
        return Response.json({ sent: -3 })
      }
      if (forceCloseDone < doNames.length) {
        broadcastStartedBeforeForceCloseDone = true
      }
      activeBroadcast++
      maxActiveBroadcast = Math.max(maxActiveBroadcast, activeBroadcast)
      await new Promise((resolve) => setTimeout(resolve, 10))
      activeBroadcast--
      return Response.json({ ok: true })
    })
    const waitUntil = vi.fn()
    const execCtx = { waitUntil } as unknown as ExecutionContext
    const env = makeEnv({ wsFetch })

    mockGetMachineByIdForUser.mockResolvedValue({
      id: "m_1",
      userId: "u_owner",
      status: "online",
      daemonVersion: SELF_UPDATE_MIN_DAEMON_VERSION,
      availableRuntimes: [],
    })
    mockListBotsBoundToMachine.mockResolvedValueOnce([{ id: "b1", name: "Helper" }])
    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "b1", avatarObjectKey: null })
    mockListBotServerMemberships.mockResolvedValueOnce(["s1", "s2", "s3", "s4"])
    mockListBotChannelFollowTargets.mockResolvedValueOnce([
      { channelId: "ch1", serverId: "s1" },
      { channelId: "ch2", serverId: "s2" },
    ])
    mockSoftDeleteBot.mockResolvedValueOnce(true)
    mockRevokeCredentialsForMachine.mockResolvedValueOnce({ doNames })
    mockRevokeRunnerKeysForMachine.mockResolvedValueOnce(undefined)
    mockDeleteMachineForUser.mockResolvedValueOnce({ id: "m_1" })

    const delRes = await app.fetch(
      new Request("https://alook.ai/api/community/machines/m_1", {
        method: "DELETE",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ cascade: true }),
      }),
      env,
      execCtx,
    )
    expect(delRes.status).toBe(204)
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise))
    expect(maxActiveForceClose).toBeLessThanOrEqual(4)
    expect(maxActiveBroadcast).toBeLessThanOrEqual(2)
    expect(broadcastStartedBeforeForceCloseDone).toBe(false)
    expect(forceCloseBodies).toEqual(
      doNames.map(() => ({ reason: "machine_deleted", deletedBotIds: ["b1"] })),
    )

    mockListBotsForMachine.mockResolvedValueOnce([
      {
        id: "bot_1",
        name: "Helper",
        discriminator: "0001",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
    ])
    const malformedReset = await app.request(
      "https://alook.ai/api/community/machines/m_1/reset-agents",
      { method: "POST", headers: HUMAN_HEADERS },
      env,
    )
    expect(malformedReset.status).toBe(409)
    await expect(malformedReset.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "idempotency_conflict",
        message: "machine is offline — bring its daemon online before resetting",
      },
    })
  })

  it("allows work_thread_machine actors on platform machine read/model/discover routes and blocks control mutations", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "u_owner",
      machineId: "m_1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValue({
      channelId: "wt_mach_1",
      ownerUserId: "u_owner",
      machineId: "m_1",
    })
    const runtime = {
      id: "claude",
      name: "Claude Code",
      available: true,
      models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    }
    mockListMachinesForUser.mockResolvedValueOnce([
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
    mockGetMachineForOwner.mockResolvedValue({
      id: "m_1",
      status: "online",
      availableRuntimes: [runtime],
    })

    const wtHeaders = {
      Authorization: "Bearer cmk_valid",
      [WORK_THREAD_HEADER]: "wt_mach_1",
    }

    const listRes = await app.request(
      "https://alook.ai/api/community/machines",
      { headers: wtHeaders },
      makeEnv(),
    )
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({
      machines: [
        {
          id: "m_1",
          name: "Dev Box",
          status: "online",
          daemonVersion: "0.1.94",
        },
      ],
      requesterMachineId: "m_1",
    })

    const detailRes = await app.request(
      "https://alook.ai/api/community/machines/m_1",
      { headers: wtHeaders },
      makeEnv(),
    )
    expect(detailRes.status).toBe(200)
    await expect(detailRes.json()).resolves.toMatchObject({
      machineId: "m_1",
      status: "online",
    })

    const modelsRes = await app.request(
      "https://alook.ai/api/community/machines/m_1/models?backend=claude",
      { headers: wtHeaders },
      makeEnv(),
    )
    expect(modelsRes.status).toBe(200)
    await expect(modelsRes.json()).resolves.toMatchObject({
      machineId: "m_1",
      backendId: "claude",
    })

    const stopBlocked = await app.request(
      "https://alook.ai/api/community/machines/m_1/stop",
      {
        method: "POST",
        headers: { ...HUMAN_HEADERS, ...wtHeaders },
      },
      makeEnv(),
    )
    expect(stopBlocked.status).toBe(403)
  })
})
