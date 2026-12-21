import { createHash } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockFindActiveCredentialByBearer = vi.fn()
const mockTransitionMachineSessionEpoch = vi.fn()
const mockGetMachineByIdForUser = vi.fn()
const mockListBotsForMachine = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockMintAgentRunnerKey = vi.fn()
const mockListBotChannelFollowsForMachine = vi.fn()
const mockClearBotChannelFollowsForMachine = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockCreateBotWebhookDelivery = vi.fn()
const mockInsertBotAuditWakeTrigger = vi.fn()
const mockListDaemonPollImTriggersForBots = vi.fn()
const mockTimeoutPendingReports = vi.fn()
const mockListPendingReports = vi.fn()
const mockGetPendingReport = vi.fn()
const mockGetReport = vi.fn()
const mockFinalizeReport = vi.fn()
const mockFailReport = vi.fn()
const mockTimeoutReport = vi.fn()
const mockListAccessVisibleAnchorScopeForUser = vi.fn()
const mockGetLatestUnreadMessageForAgent = vi.fn()
const mockCountMarksForUser = vi.fn()
const mockDispatchOneUnreadWake = vi.fn()
const mockResyncBotPrivateInboxForBots = vi.fn()
const mockResolveChannelContentRecipientUserIds = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  class MockRotationError extends Error {
    constructor(
      public readonly kind: "unknown" | "expired" | "revoked" | "already_active",
      message: string,
      public readonly sessionOutcome: "not_committed" | "unknown",
    ) {
      super(message)
      this.name = "MachineSessionRotationError"
    }
  }
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
        getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args),
        mintAgentRunnerKey: (...args: unknown[]) => mockMintAgentRunnerKey(...args),
        toSummary: (row: { id: string; hostname?: string; displayName?: string }) => ({
          id: row.id,
          hostname: row.hostname ?? "host",
          displayName: row.displayName ?? "host",
          platform: "darwin",
          arch: "arm64",
          osRelease: "",
          daemonVersion: "0.1.94",
          lastSeenAt: null,
          status: "offline" as const,
          availableRuntimes: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      },
      communityMachineSession: {
        ...actual.queries.communityMachineSession,
        transitionMachineSessionEpoch: (...args: unknown[]) =>
          mockTransitionMachineSessionEpoch(...args),
        MachineSessionRotationError: MockRotationError,
      },
      communityBot: {
        ...actual.queries.communityBot,
        listBotsForMachine: (...args: unknown[]) => mockListBotsForMachine(...args),
        listAllowedRemoteBotIdsForMachine: vi.fn(async () => ["bot_remote_1"]),
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBotFollow: {
        ...actual.queries.communityBotFollow,
        listBotChannelFollowsForMachine: (...args: unknown[]) =>
          mockListBotChannelFollowsForMachine(...args),
        clearBotChannelFollowsForMachine: (...args: unknown[]) =>
          mockClearBotChannelFollowsForMachine(...args),
      },
      communityBotWebhook: {
        ...actual.queries.communityBotWebhook,
        getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args),
        createBotWebhookDelivery: (...args: unknown[]) => mockCreateBotWebhookDelivery(...args),
        listDaemonPollImTriggersForBots: (...args: unknown[]) =>
          mockListDaemonPollImTriggersForBots(...args),
      },
      communityBotAuditLog: {
        ...actual.queries.communityBotAuditLog,
        insertBotAuditWakeTrigger: (...args: unknown[]) => mockInsertBotAuditWakeTrigger(...args),
      },
      communityDiagnosticReport: {
        ...actual.queries.communityDiagnosticReport,
        timeoutPendingDiagnosticReportsForMachine: (...args: unknown[]) =>
          mockTimeoutPendingReports(...args),
        listPendingDiagnosticReportsForMachine: (...args: unknown[]) =>
          mockListPendingReports(...args),
        getPendingDiagnosticReportForMachine: (...args: unknown[]) => mockGetPendingReport(...args),
        getDiagnosticReportForMachine: (...args: unknown[]) => mockGetReport(...args),
        finalizeDiagnosticReportUpload: (...args: unknown[]) => mockFinalizeReport(...args),
        failPendingDiagnosticReport: (...args: unknown[]) => mockFailReport(...args),
        timeoutPendingDiagnosticReport: (...args: unknown[]) => mockTimeoutReport(...args),
      },
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        listAccessVisibleAnchorScopeForUser: (...args: unknown[]) =>
          mockListAccessVisibleAnchorScopeForUser(...args),
        getLatestUnreadMessageForAgent: (...args: unknown[]) =>
          mockGetLatestUnreadMessageForAgent(...args),
      },
      communityMessageMark: {
        ...actual.queries.communityMessageMark,
        countMarksForUser: (...args: unknown[]) => mockCountMarksForUser(...args),
        listUserIdsWithAnyMarks: undefined,
      },
      communityNotificationEligibility: {
        ...actual.queries.communityNotificationEligibility,
        loadNotificationSettingLookupsForUsers: undefined,
      },
      communityMembersResolver: {
        ...actual.queries.communityMembersResolver,
        resolveChannelContentRecipientUserIds: (...args: unknown[]) =>
          mockResolveChannelContentRecipientUserIds(...args),
      },
    },
  }
})
vi.mock("@alook/shared/wake-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/wake-dispatch")>("@alook/shared/wake-dispatch")
  return {
    ...actual,
    dispatchOneUnreadWake: (...args: unknown[]) => mockDispatchOneUnreadWake(...args),
  }
})
vi.mock("@alook/shared/bot-private-inbox-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/bot-private-inbox-dispatch")>("@alook/shared/bot-private-inbox-dispatch")
  return {
    ...actual,
    resyncBotPrivateInboxForBots: (...args: unknown[]) => mockResyncBotPrivateInboxForBots(...args),
  }
})

import { app } from "../../app"

const REPORT_ID = "dbr_0123456789abcdef"

function makeEnv(overrides: {
  wsFetch?: ReturnType<typeof vi.fn>
  bugReports?: Partial<R2Bucket>
} = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    BUG_REPORTS: {
      put: vi.fn(async () => ({ key: "ok" })),
      head: vi.fn(async () => null),
      delete: vi.fn(async () => undefined),
      ...overrides.bugReports,
    } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch:
        overrides.wsFetch
        ?? vi.fn(async (input: string) =>
          input.includes("forward-diagnostics-collect")
            ? Response.json({ attempted: 1 })
            : Response.json({ ok: true, sent: 1 }),
        ),
    } as unknown as Fetcher,
  } as ApiEnv
}

describe("community/daemon routes (11 routes, 12 handlers)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "u_owner",
      machineId: "m_1",
      credentialId: "cred_1",
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["u_owner"])
  })

  it("handles POST /activate with 401 before body parse, flattened errors, domain errors, and non-blocking waitUntil", async () => {
    const waitUntil = vi.fn()
    const wsFetch = vi.fn(async () => Response.json({ ok: true }))
    const env = makeEnv({ wsFetch })
    const execCtx = { waitUntil } as unknown as ExecutionContext

    const noAuth = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        body: "{bad-json",
      }),
      env,
      execCtx,
    )
    expect(noAuth.status).toBe(401)

    const badJson = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: { Authorization: "Bearer cmt_tok" },
        body: "{bad-json",
      }),
      env,
      execCtx,
    )
    expect(badJson.status).toBe(400)
    await expect(badJson.json()).resolves.toEqual({
      error: "invalid JSON body",
      sessionOutcome: "not_committed",
    })

    const badPayload = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: { Authorization: "Bearer cmt_tok", "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      env,
      execCtx,
    )
    expect(badPayload.status).toBe(400)
    await expect(badPayload.json()).resolves.toMatchObject({
      error: "invalid payload",
      sessionOutcome: "not_committed",
      details: { formErrors: [], fieldErrors: expect.any(Object) },
    })

    mockTransitionMachineSessionEpoch.mockResolvedValueOnce({
      credential: "cmk_new",
      machineId: "m_new",
      userId: "u_owner",
      revokedDoNames: ["old-do"],
    })
    mockGetMachineByIdForUser.mockResolvedValueOnce({ id: "m_new", hostname: "box" })

    const writeDataPoint = vi.fn()
    const ok = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: { Authorization: "Bearer cmt_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "box", platform: "darwin", arch: "arm64" }),
      }),
      { ...env, ANALYTICS: { writeDataPoint } } as unknown as ApiEnv,
      execCtx,
    )
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual({
      credential: "cmk_new",
      machineId: "m_new",
      ownerUserId: "u_owner",
      expiresAt: null,
      sessionOutcome: "committed",
    })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      indexes: ["operation:runtime.connect:daemon"],
      blobs: expect.arrayContaining(["operation", "runtime.connect", "u_owner", "daemon", "macos", "ok"]),
    }))
    expect(waitUntil).toHaveBeenCalledTimes(2)
    await Promise.all(waitUntil.mock.calls.map(([p]) => p))
    expect(wsFetch).toHaveBeenCalled()

    const { queries } = await import("@alook/shared/db")
    const RotErr = queries.communityMachineSession.MachineSessionRotationError as unknown as new (
      kind: string,
      message: string,
      outcome: "not_committed" | "unknown",
    ) => Error
    mockTransitionMachineSessionEpoch.mockRejectedValueOnce(
      new RotErr("expired", "expired", "not_committed"),
    )
    const expired = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: { Authorization: "Bearer cmt_old", "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "box", platform: "darwin", arch: "arm64" }),
      }),
      env,
      execCtx,
    )
    expect(expired.status).toBe(410)
    await expect(expired.json()).resolves.toEqual({
      error: "expired",
      sessionOutcome: "not_committed",
    })
  })

  it("handles GET /identity, GET /bots (read vs primary includeInactive), POST /enroll-agent, and GET/DELETE /follow", async () => {
    const env = makeEnv()
    const authHeaders = { Authorization: "Bearer cmk_live" }

    const idRes = await app.request(
      "https://alook.ai/api/community/daemon/identity",
      { headers: authHeaders },
      env,
    )
    expect(idRes.status).toBe(200)
    await expect(idRes.json()).resolves.toEqual({ machineId: "m_1", ownerUserId: "u_owner" })

    mockListBotsForMachine.mockResolvedValue([{ id: "bot_1", name: "Helper" }])
    const normalBots = await app.request(
      "https://alook.ai/api/community/daemon/bots",
      { headers: authHeaders },
      env,
    )
    expect(normalBots.status).toBe(200)
    await expect(normalBots.json()).resolves.toMatchObject({ allowedRemoteBotIds: ["bot_remote_1"] })
    expect(mockListBotsForMachine).toHaveBeenLastCalledWith(
      { kind: "read-db" },
      "m_1",
      { includeInactive: false },
    )

    const inactiveBots = await app.request(
      "https://alook.ai/api/community/daemon/bots?includeInactive=true",
      { headers: authHeaders },
      env,
    )
    expect(inactiveBots.status).toBe(200)
    expect(mockListBotsForMachine).toHaveBeenLastCalledWith(
      { kind: "primary-db" },
      "m_1",
      { includeInactive: true },
    )

    mockGetUserInternal.mockResolvedValueOnce({
      id: "bot_1",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValueOnce({ machineId: "m_1", isActive: true })
    mockMintAgentRunnerKey.mockResolvedValueOnce({ runnerKey: "crk_minted" })
    const enrollOk = await app.request(
      "https://alook.ai/api/community/daemon/enroll-agent",
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "bot_1" }),
      },
      env,
    )
    expect(enrollOk.status).toBe(200)
    await expect(enrollOk.json()).resolves.toEqual({ runnerKey: "crk_minted", expiresAt: null })

    mockGetUserInternal.mockResolvedValueOnce({
      id: "bot_other",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValueOnce({ machineId: "m_other", isActive: true })
    const enrollForeign = await app.request(
      "https://alook.ai/api/community/daemon/enroll-agent",
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "bot_other" }),
      },
      env,
    )
    expect(enrollForeign.status).toBe(404)

    mockListBotChannelFollowsForMachine.mockResolvedValueOnce({ bot_1: [] })
    const getFollow = await app.request(
      "https://alook.ai/api/community/daemon/follow?botId=bot_1",
      { headers: authHeaders },
      env,
    )
    expect(getFollow.status).toBe(200)
    expect(mockListBotChannelFollowsForMachine).toHaveBeenCalledWith(
      { kind: "primary-db" },
      "m_1",
      { botId: "bot_1" },
    )

    const badFollowQuery = await app.request(
      "https://alook.ai/api/community/daemon/follow?botId=%20",
      { headers: authHeaders },
      env,
    )
    expect(badFollowQuery.status).toBe(400)

    mockClearBotChannelFollowsForMachine.mockResolvedValueOnce({
      authorized: true,
      clearedChannelIds: ["ch_1", "thr_retained"],
      serverIdByChannelId: new Map([
        ["ch_1", "srv_1"],
        ["thr_retained", "srv_1"],
      ]),
      unfollowedProjectedThreads: [{ channelId: "thr_proj_1", serverId: "srv_1" }],
      retainedProjectedChannelIds: ["thr_retained"],
    })
    const followWsPayloads: Array<Record<string, unknown>> = []
    const followWsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.body) {
        followWsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      }
      return Response.json({ ok: true, sent: 1 })
    })
    const delFollow = await app.request(
      "https://alook.ai/api/community/daemon/follow",
      {
        method: "DELETE",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_1", channelIds: ["ch_1", "ch_1", "thr_retained"] }),
      },
      makeEnv({ wsFetch: followWsFetch }),
    )
    expect(delFollow.status).toBe(200)
    await expect(delFollow.json()).resolves.toEqual({ ok: true, cleared: ["ch_1", "thr_retained"] })
    await vi.waitFor(() => {
      const followEvents = followWsPayloads.flatMap((payload) => {
        const event = (payload.event ?? payload) as Record<string, unknown>
        return event.type === "community:bot_follow.update" ? [event] : []
      })
      expect(followEvents.map((e) => `${e.channelId}:${e.state}`).sort()).toEqual([
        "ch_1:unfollowed",
        "thr_proj_1:unfollowed",
      ])
    })

    mockClearBotChannelFollowsForMachine.mockResolvedValueOnce({
      authorized: false,
      clearedChannelIds: [],
      serverIdByChannelId: new Map(),
    })
    const delDenied = await app.request(
      "https://alook.ai/api/community/daemon/follow",
      {
        method: "DELETE",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_2", channelIds: ["ch_1"] }),
      },
      env,
    )
    expect(delDenied.status).toBe(403)
  })

  it("handles diagnostics PATCH/PUT/resync-diagnostics, im-triggers, im-deliveries, and resync-wakes", async () => {
    const wsFetch = vi.fn(async (input: string) =>
      input.includes("forward-diagnostics-collect")
        ? Response.json({ attempted: 1 })
        : Response.json({ ok: true, sent: 1 }),
    )
    const env = makeEnv({ wsFetch })
    const authHeaders = { Authorization: "Bearer cmk_live" }

    mockFailReport.mockResolvedValueOnce({
      id: REPORT_ID,
      ownerUserId: "u_owner",
      machineId: "m_1",
      status: "failed",
      deadlineAt: Date.now() + 60_000,
      failureCode: "collector_busy",
      r2Key: null,
      sha256: null,
      sizeBytes: null,
    })
    const patchDiag = await app.request(
      `https://alook.ai/api/community/daemon/diagnostics/${REPORT_ID}`,
      {
        method: "PATCH",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "failed", failureCode: "collector_busy" }),
      },
      env,
    )
    expect(patchDiag.status).toBe(200)
    await expect(patchDiag.json()).resolves.toEqual({ kind: "terminal", status: "failed" })

    const payloadBytes = new TextEncoder().encode("gzip-bytes")
    const sha256 = createHash("sha256").update(payloadBytes).digest("hex")
    mockGetPendingReport.mockResolvedValueOnce({
      id: REPORT_ID,
      ownerUserId: "u_owner",
      machineId: "m_1",
      status: "pending",
      deadlineAt: Date.now() + 60_000,
      failureCode: null,
      r2Key: null,
      sha256: null,
      sizeBytes: null,
    })
    mockFinalizeReport.mockResolvedValueOnce({
      id: REPORT_ID,
      ownerUserId: "u_owner",
      machineId: "m_1",
      status: "uploaded",
      deadlineAt: Date.now() + 60_000,
      failureCode: null,
      r2Key: `bug-reports/u_owner/${REPORT_ID}.ndjson.gz`,
      sha256,
      sizeBytes: payloadBytes.byteLength,
    })
    const putBundle = await app.request(
      `https://alook.ai/api/community/daemon/diagnostics/${REPORT_ID}/bundle`,
      {
        method: "PUT",
        headers: {
          ...authHeaders,
          "content-type": "application/x-ndjson",
          "content-encoding": "gzip",
          "content-length": String(payloadBytes.byteLength),
          "x-alook-content-sha256": sha256,
        },
        body: payloadBytes,
      },
      env,
    )
    expect(putBundle.status).toBe(200)
    await expect(putBundle.json()).resolves.toEqual({ kind: "terminal", status: "uploaded" })

    mockListPendingReports.mockResolvedValueOnce([
      { id: REPORT_ID, agentId: "bot_1", fromMs: 1000, deadlineAt: 2000 },
    ])
    const resyncDiag = await app.request(
      "https://alook.ai/api/community/daemon/resync-diagnostics",
      { method: "POST", headers: authHeaders },
      env,
    )
    expect(resyncDiag.status).toBe(200)
    await expect(resyncDiag.json()).resolves.toEqual({ pending: 1, attempted: 1, ambiguous: 0 })

    mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }])
    mockListDaemonPollImTriggersForBots.mockResolvedValueOnce([
      {
        id: "trg_1",
        botUserId: "bot_1",
        provider: "wechat",
        name: "WeChat",
        enabled: true,
        config: { accessPolicy: "allowlist", allowedSenders: ["wx_1"] },
        instruction: "Reply politely",
      },
      {
        id: "trg_2",
        botUserId: "bot_1",
        provider: "telegram",
        name: "Ignored",
        enabled: true,
        config: { accessPolicy: "open", allowedSenders: [] },
        instruction: null,
      },
    ])
    const triggers = await app.request(
      "https://alook.ai/api/community/daemon/im-triggers",
      { headers: authHeaders },
      env,
    )
    expect(triggers.status).toBe(200)
    await expect(triggers.json()).resolves.toEqual({
      triggers: [
        {
          triggerId: "trg_1",
          botId: "bot_1",
          provider: "wechat",
          name: "WeChat",
          enabled: true,
          accessPolicy: "allowlist",
          allowedSenders: ["wx_1"],
          instruction: "Reply politely",
        },
      ],
    })

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", machineId: "m_1" })
    mockGetBotWebhookById.mockResolvedValueOnce({
      id: "trg_1",
      transport: "daemon_poll",
      provider: "wechat",
      name: "WeChat",
      config: {},
    })
    mockCreateBotWebhookDelivery.mockResolvedValueOnce({
      inserted: true,
      delivery: { id: "del_1" },
    })
    mockInsertBotAuditWakeTrigger.mockResolvedValueOnce({
      id: "aud_1",
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    const deliveryRes = await app.request(
      "https://alook.ai/api/community/daemon/im-deliveries",
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          botId: "bot_1",
          triggerId: "trg_1",
          direction: "inbound",
          eventType: "message",
          summary: "Hello from WeChat",
          status: "dispatched",
          recordAuditWake: true,
        }),
      },
      env,
    )
    expect(deliveryRes.status).toBe(200)
    await expect(deliveryRes.json()).resolves.toEqual({
      ok: true,
      deliveryId: "del_1",
      inserted: true,
    })
    expect(
      wsFetch.mock.calls.some(([url]) => String(url).includes("/internal/broadcast-bot-audit-event")),
    ).toBe(true)

    mockListBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }])
    mockResyncBotPrivateInboxForBots.mockResolvedValueOnce({
      attempted: 0,
      dispatched: 0,
      blocked: 0,
      dispatchedBotIds: [],
    })
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue({
      anchorChannelIds: ["ch_1"],
    })
    mockGetLatestUnreadMessageForAgent
      .mockResolvedValueOnce({ messageId: "msg_1" })
      .mockResolvedValueOnce(null)
    mockDispatchOneUnreadWake.mockResolvedValueOnce({ outcome: "attempted" })
    mockCountMarksForUser.mockResolvedValueOnce(2)

    const wakesRes = await app.request(
      "https://alook.ai/api/community/daemon/resync-wakes",
      { method: "POST", headers: authHeaders },
      env,
    )
    expect(wakesRes.status).toBe(200)
    await expect(wakesRes.json()).resolves.toEqual({ attempted: 1, markedBotIds: ["bot_2"] })
    expect(WS_EVENTS.BOT_AUDIT_EVENT).toBe("community:bot.audit_event")
  })

  it("preserves structured daemon error fields and headers when X-Alook-Community-Contract is sent", async () => {
    const env = makeEnv()
    const contractHeader = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

    const badActivateJson = await app.request(
      "https://alook.ai/api/community/daemon/activate",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmt_token",
          "Content-Type": "application/json",
          ...contractHeader,
        },
        body: "{bad-json",
      },
      env,
    )
    expect(badActivateJson.status).toBe(400)
    expect(badActivateJson.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    expect(badActivateJson.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(badActivateJson.json()).resolves.toEqual({
      error: "invalid JSON body",
      sessionOutcome: "not_committed",
    })

    const badActivatePayload = await app.request(
      "https://alook.ai/api/community/daemon/activate",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmt_token",
          "Content-Type": "application/json",
          ...contractHeader,
        },
        body: JSON.stringify({ hostname: "" }),
      },
      env,
    )
    expect(badActivatePayload.status).toBe(400)
    await expect(badActivatePayload.json()).resolves.toMatchObject({
      error: "invalid payload",
      sessionOutcome: "not_committed",
      details: expect.objectContaining({ fieldErrors: expect.any(Object) }),
    })

    mockTransitionMachineSessionEpoch.mockRejectedValueOnce(
      new queries.productPlan.MachineLimitReachedError({
        isFounder: false,
        plan: { id: "free", displayName: "Free" },
        limit: 1,
        ownedCount: 1,
        onlineCount: 1,
      }),
    )
    const machineLimit = await app.request(
      "https://alook.ai/api/community/daemon/activate",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmt_token",
          "Content-Type": "application/json",
          ...contractHeader,
        },
        body: JSON.stringify({ hostname: "mac", platform: "darwin", arch: "arm64" }),
      },
      env,
    )
    expect(machineLimit.status).toBe(409)
    await expect(machineLimit.json()).resolves.toMatchObject({
      error: "MACHINE_LIMIT_REACHED",
      sessionOutcome: "not_committed",
      machineCapacity: {
        plan: { id: "free", displayName: "Free" },
        limit: 1,
        ownedCount: 1,
      },
    })

    const badEnroll = await app.request(
      "https://alook.ai/api/community/daemon/enroll-agent",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_valid",
          "Content-Type": "application/json",
          ...contractHeader,
        },
        body: JSON.stringify({ agentId: "" }),
      },
      env,
    )
    expect(badEnroll.status).toBe(400)
    await expect(badEnroll.json()).resolves.toMatchObject({
      error: "invalid payload",
      details: expect.objectContaining({ fieldErrors: expect.any(Object) }),
    })

    mockGetPendingReport.mockResolvedValueOnce(null)
    mockGetReport.mockResolvedValueOnce({ id: REPORT_ID, status: "uploaded" })
    const failConflict = await app.request(
      `https://alook.ai/api/community/daemon/diagnostics/${REPORT_ID}`,
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cmk_valid",
          "Content-Type": "application/json",
          ...contractHeader,
        },
        body: JSON.stringify({ status: "failed", failureCode: "collection_failed" }),
      },
      env,
    )
    expect(failConflict.status).toBe(409)
    await expect(failConflict.json()).resolves.toEqual({ kind: "rejected", status: 409 })

    const gzBytes = new Uint8Array([0x1f, 0x8b, 0x08])
    const gzHash = createHash("sha256").update(gzBytes).digest("hex")
    mockGetPendingReport.mockResolvedValueOnce(null)
    mockGetReport.mockResolvedValueOnce(null)
    const uploadMissing = await app.request(
      `https://alook.ai/api/community/daemon/diagnostics/${REPORT_ID}/bundle`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer cmk_valid",
          "content-type": "application/x-ndjson",
          "content-encoding": "gzip",
          "content-length": String(gzBytes.byteLength),
          "x-alook-content-sha256": gzHash,
          ...contractHeader,
        },
        body: gzBytes,
      },
      env,
    )
    expect(uploadMissing.status).toBe(404)
    await expect(uploadMissing.json()).resolves.toEqual({ kind: "rejected", status: 404 })
  })

  it("handles JSON null in DELETE /follow and bounds concurrent DO fanout and wake resyncs", async () => {
    const authHeaders = {
      Authorization: "Bearer cmk_valid",
      "Content-Type": "application/json",
    }

    const nullBodyRes = await app.request(
      "https://alook.ai/api/community/daemon/follow",
      {
        method: "DELETE",
        headers: authHeaders,
        body: "null",
      },
      makeEnv(),
    )
    expect(nullBodyRes.status).toBe(400)
    await expect(nullBodyRes.json()).resolves.toEqual({ error: "botId is required" })

    let activeFetches = 0
    let maxActiveFetches = 0
    const wsFetch = vi.fn(async () => {
      activeFetches++
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches)
      await new Promise((resolve) => setTimeout(resolve, 10))
      activeFetches--
      return Response.json({ ok: true })
    })
    const waitUntil = vi.fn()
    const execCtx = { waitUntil } as unknown as ExecutionContext
    const env = makeEnv({ wsFetch })
    const channels = ["ch_1", "ch_2", "ch_3", "ch_4", "ch_5", "ch_6"]
    mockClearBotChannelFollowsForMachine.mockResolvedValueOnce({
      authorized: true,
      clearedChannelIds: channels,
      serverIdByChannelId: new Map(channels.map((id) => [id, "s_1"])),
    })

    const followDel = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/follow", {
        method: "DELETE",
        headers: authHeaders,
        body: JSON.stringify({ botId: "bot_1", channelIds: channels }),
      }),
      env,
      execCtx,
    )
    expect(followDel.status).toBe(200)
    expect(waitUntil).toHaveBeenCalledTimes(1)
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise))
    expect(maxActiveFetches).toBeLessThanOrEqual(2)
    expect(wsFetch).toHaveBeenCalledTimes(channels.length)

    let activeWakes = 0
    let maxActiveWakes = 0
    const sixBots = Array.from({ length: 6 }, (_, i) => ({ id: `bot_${i + 1}` }))
    mockListBotsForMachine.mockResolvedValueOnce(sixBots)
    mockResyncBotPrivateInboxForBots.mockResolvedValueOnce({
      attempted: 0,
      dispatched: 0,
      blocked: 0,
      dispatchedBotIds: [],
    })
    mockListAccessVisibleAnchorScopeForUser.mockResolvedValue({
      anchorChannelIds: ["ch_1"],
    })
    mockGetLatestUnreadMessageForAgent.mockResolvedValue({ messageId: "msg_1" })
    mockDispatchOneUnreadWake.mockImplementation(async () => {
      activeWakes++
      maxActiveWakes = Math.max(maxActiveWakes, activeWakes)
      await new Promise((resolve) => setTimeout(resolve, 10))
      activeWakes--
      return { outcome: "attempted" }
    })

    const resyncRes = await app.request(
      "https://alook.ai/api/community/daemon/resync-wakes",
      { method: "POST", headers: { Authorization: "Bearer cmk_valid" } },
      env,
    )
    expect(resyncRes.status).toBe(200)
    await expect(resyncRes.json()).resolves.toEqual({ attempted: 6, markedBotIds: [] })
    expect(maxActiveWakes).toBeLessThanOrEqual(3)
  })

  it("verifies machine-bound work threads on GET /api/community/daemon/work-threads/:channelId and fails closed on foreign or fabricated ids", async () => {
    const env = makeEnv()
    mockFindActiveCredentialByBearer.mockResolvedValue({
      machineId: "m_1",
      userId: "u_1",
    })

    mockGetWorkThreadByChannelId.mockResolvedValueOnce({
      channelId: "wt_owned_1",
      ownerUserId: "u_1",
      machineId: "m_1",
      cwd: "/Users/alice/project",
    })
    const okRes = await app.request(
      "https://alook.ai/api/community/daemon/work-threads/wt_owned_1",
      { headers: { Authorization: "Bearer cmk_valid" } },
      env,
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({
      authorized: true,
      channelId: "wt_owned_1",
      cwd: "/Users/alice/project",
    })

    // Fabricated channelId -> 404
    mockGetWorkThreadByChannelId.mockResolvedValueOnce(null)
    const missingRes = await app.request(
      "https://alook.ai/api/community/daemon/work-threads/wt_fabricated_999",
      { headers: { Authorization: "Bearer cmk_valid" } },
      env,
    )
    expect(missingRes.status).toBe(404)

    // Bound to a different machine -> 404
    mockGetWorkThreadByChannelId.mockResolvedValueOnce({
      channelId: "wt_other_machine",
      ownerUserId: "u_1",
      machineId: "m_2",
      cwd: "/Users/alice/other",
    })
    const otherMachineRes = await app.request(
      "https://alook.ai/api/community/daemon/work-threads/wt_other_machine",
      { headers: { Authorization: "Bearer cmk_valid" } },
      env,
    )
    expect(otherMachineRes.status).toBe(404)

    // Owned by a different user -> 404
    mockGetWorkThreadByChannelId.mockResolvedValueOnce({
      channelId: "wt_other_owner",
      ownerUserId: "u_2",
      machineId: "m_1",
      cwd: "/Users/bob/other",
    })
    const otherOwnerRes = await app.request(
      "https://alook.ai/api/community/daemon/work-threads/wt_other_owner",
      { headers: { Authorization: "Bearer cmk_valid" } },
      env,
    )
    expect(otherOwnerRes.status).toBe(404)

    // Missing auth -> 401
    const unauthRes = await app.request(
      "https://alook.ai/api/community/daemon/work-threads/wt_owned_1",
      {},
      env,
    )
    expect(unauthRes.status).toBe(401)
  })

  it("hides internal error details on POST /api/community/daemon/activate", async () => {
    mockTransitionMachineSessionEpoch.mockRejectedValueOnce(new Error("SQLITE_CONSTRAINT: secret table internal_tokens"))
    const res = await app.request(
      "https://alook.ai/api/community/daemon/activate",
      {
        method: "POST",
        headers: { Authorization: "Bearer cmt_pairing_token_1234567890", "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "mac", platform: "darwin", arch: "arm64", deviceFingerprint: "a".repeat(64) }),
      },
      makeEnv(),
    )
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({ error: "activate failed" })
    expect(res.headers.get("cache-control")).toBe("private, no-store")
  })
})
