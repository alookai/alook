import { createHash } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeMockDbServices, mockSharedDbQueries } from "../route-test-helpers"
import type { ApiEnv } from "../../types"

const mockDispatchOneUnreadWake = vi.fn()
const mockResyncBotPrivateInboxForBots = vi.fn()

const q = vi.hoisted(() => {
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
    communityMachine: {
      findActiveCredentialByBearer: vi.fn(),
      getMachineByIdForUser: vi.fn(),
      clearBotActivityPresetsOnDisconnect: vi.fn<() => Promise<unknown[]>>(async () => []),
      listMachinesForUser: vi.fn(async () => [{ id: "m_1" }, { id: "m_peer_2" }]),
      mintAgentRunnerKey: vi.fn(),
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
      transitionMachineSessionEpoch: vi.fn(),
      MachineSessionRotationError: MockRotationError,
    },
    communityBot: {
      listBotsForMachine: vi.fn<() => Promise<unknown[]>>(async () => []),
      listAllowedRemoteBotIdsForMachine: vi.fn(async () => ["bot_remote_1"]),
      getBotBinding: vi.fn(),
      getBotOwnedBy: vi.fn(),
    },
    communityMember: {
      getVisibleBotCoMemberUserIds: vi.fn<() => Promise<string[]>>(async () => []),
      listServerIdsForUser: vi.fn<() => Promise<string[]>>(async () => []),
      listServerIdsForUsers: vi.fn<() => Promise<Map<string, string[]>>>(async () => new Map()),
    },
    communityFriendship: {
      getFriendUserIds: vi.fn<() => Promise<string[]>>(async () => []),
      listDirectPresencePeersForUsers: vi.fn<
        () => Promise<Map<string, { allPeerIds: string[] }>>
      >(async () => new Map()),
    },
    communitySchedule: {
      getEarliestNextRunMs: vi.fn(async (): Promise<number | null> => null),
    },
    user: { getUserInternal: vi.fn() },
    communityBotFollow: {
      listBotChannelFollowsForMachine: vi.fn(),
      clearBotChannelFollowsForMachine: vi.fn(),
    },
    communityBotWebhook: {
      getBotWebhookById: vi.fn(),
      createBotWebhookDelivery: vi.fn(),
      listDaemonPollImTriggersForBots: vi.fn(),
    },
    communityBotAuditLog: { insertBotAuditWakeTrigger: vi.fn() },
    communityDiagnosticReport: {
      timeoutPendingDiagnosticReportsForMachine: vi.fn(),
      listPendingDiagnosticReportsForMachine: vi.fn(),
      getPendingDiagnosticReportForMachine: vi.fn(),
      getDiagnosticReportForMachine: vi.fn(),
      finalizeDiagnosticReportUpload: vi.fn(),
      failPendingDiagnosticReport: vi.fn(),
      timeoutPendingDiagnosticReport: vi.fn(),
    },
    communityAgentInbox: {
      listAccessVisibleAnchorScopeForUser: vi.fn(),
      getLatestUnreadMessageForAgent: vi.fn(),
    },
    communityMessageMark: { countMarksForUser: vi.fn(), listUserIdsWithAnyMarks: undefined },
    communityNotificationEligibility: { loadNotificationSettingLookupsForUsers: undefined },
    communityMembersResolver: { resolveChannelContentRecipientUserIds: vi.fn() },
  }
})

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))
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

import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "../../services/db"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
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
    q.communityMachine.findActiveCredentialByBearer.mockResolvedValue({
      userId: "u_owner",
      machineId: "m_1",
      credentialId: "cred_1",
    })
    q.communityMembersResolver.resolveChannelContentRecipientUserIds.mockResolvedValue(["u_owner"])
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

    q.communityMachineSession.transitionMachineSessionEpoch.mockResolvedValueOnce({
      credential: "cmk_new",
      machineId: "m_new",
      userId: "u_owner",
      revokedDoNames: ["old-do-1", "old-do-2"],
    })
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({
      id: "m_new",
      hostname: "box",
      status: "offline",
      lastSeenAt: null,
    })
    q.communityMachine.clearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
      { botUserId: "bot_1", statusEmoji: null, statusText: null },
    ])
    q.communityBot.listBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }])
    q.communityMember.listServerIdsForUsers.mockResolvedValueOnce(
      new Map([["bot_1", ["srv_1"]], ["bot_2", ["srv_1", "srv_2"]]]),
    )
    q.communityFriendship.listDirectPresencePeersForUsers.mockResolvedValueOnce(
      new Map([["bot_1", { allPeerIds: ["u_peer"] }]]),
    )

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
    // Cleanup already completed BEFORE HTTP 200 resolved (even before awaiting waitUntil)!
    const preWaitCalls = (wsFetch.mock.calls as unknown as [string | URL | Request, RequestInit | undefined][])
      .map(([input, init]) => ({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      }))
    expect(preWaitCalls).toContainEqual({
      url: expect.stringContaining("/presence/owned-bot-runtime"),
      body: { ownerUserId: "u_owner", mutation: { op: "offline_machine", machineId: "m_new" } },
    })
    await Promise.all(waitUntil.mock.calls.map(([p]) => p))
    const wsCalls = (wsFetch.mock.calls as unknown as [string | URL | Request, RequestInit | undefined][])
      .map(([input, init]) => ({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      }))
    expect(wsCalls.filter((call) => call.url.includes("/force-close"))).toEqual([
      { url: expect.stringContaining("/community-machine/old-do-1/force-close"), body: null },
      { url: expect.stringContaining("/community-machine/old-do-2/force-close"), body: null },
    ])
    expect(q.communityMachine.clearBotActivityPresetsOnDisconnect).toHaveBeenCalledWith(
      expect.anything(),
      "m_new",
    )
    expect(q.communityFriendship.listDirectPresencePeersForUsers).toHaveBeenCalledWith(
      expect.anything(),
      ["bot_1", "bot_2"],
    )
    expect(q.communityMember.listServerIdsForUsers).toHaveBeenCalledWith(
      expect.anything(),
      ["bot_1", "bot_2"],
    )
    expect(wsCalls).toContainEqual({
      url: expect.stringContaining("/presence/room-change"),
      body: { serverIds: ["srv_1"], userIds: ["bot_1", "bot_2"], online: false },
    })
    expect(wsCalls).toContainEqual({
      url: expect.stringContaining("/presence/room-change"),
      body: { serverIds: ["srv_2"], userId: "bot_2", online: false },
    })
    expect(wsCalls).toContainEqual(expect.objectContaining({
      body: expect.objectContaining({
        type: WS_EVENTS.MACHINE_STATUS,
        machineId: "m_new",
        status: "offline",
      }),
    }))
    expect(wsCalls).toContainEqual(expect.objectContaining({
      body: expect.objectContaining({
        message: expect.objectContaining({
          type: WS_EVENTS.STATUS_UPDATE,
          userId: "bot_1",
          statusEmoji: null,
          statusText: null,
        }),
      }),
    }))
    expect(wsCalls).toContainEqual(expect.objectContaining({
      url: expect.stringContaining("/broadcast/community/deliveries"),
      body: expect.objectContaining({
        deliveries: expect.arrayContaining([
          expect.objectContaining({
            userId: "u_peer",
            event: expect.objectContaining({
              type: WS_EVENTS.PRESENCE_UPDATE,
              userId: "bot_1",
              online: false,
            }),
          }),
          expect.objectContaining({
            userId: "u_owner",
            event: expect.objectContaining({
              type: WS_EVENTS.PRESENCE_UPDATE,
              userId: "bot_2",
              online: false,
            }),
          }),
        ]),
      }),
    }))

    // (a) When revokedDoNames.length > 1 and DO #0 force-close fails, DO #1 still closes
    // and full offline cleanup still executes cleanly.
    wsFetch.mockClear()
    waitUntil.mockClear()
    q.communityMachine.clearBotActivityPresetsOnDisconnect.mockClear()
    wsFetch.mockImplementationOnce(async () => { throw new Error("do_0_down") })
    q.communityMachineSession.transitionMachineSessionEpoch.mockResolvedValueOnce({
      credential: "cmk_fail0",
      machineId: "m_fail0",
      userId: "u_owner",
      revokedDoNames: ["old-do-err", "old-do-ok"],
    })
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({
      id: "m_fail0",
      hostname: "box",
      status: "offline",
      lastSeenAt: null,
    })
    q.communityMachine.clearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([])
    q.communityBot.listBotsForMachine.mockResolvedValueOnce([])
    const fail0 = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: { Authorization: "Bearer cmt_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "box", platform: "darwin", arch: "arm64" }),
      }),
      env,
      execCtx,
    )
    expect(fail0.status).toBe(200)
    await Promise.all(waitUntil.mock.calls.map(([p]) => p))
    const fail0Calls = (wsFetch.mock.calls as unknown as [string | URL | Request, RequestInit | undefined][])
      .map(([input, init]) => ({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      }))
    expect(fail0Calls.some((c) => c.url.includes("/community-machine/old-do-ok/force-close"))).toBe(true)
    expect(fail0Calls).toContainEqual({
      url: expect.stringContaining("/presence/owned-bot-runtime"),
      body: { ownerUserId: "u_owner", mutation: { op: "offline_machine", machineId: "m_fail0" } },
    })

    // (a2) If revoked cleanup stalls past 2s, HTTP 200 still returns { credential } on timeout
    // while waitUntil finishes cleanup in background without leaking timers.
    vi.useFakeTimers()
    try {
      wsFetch.mockClear()
      waitUntil.mockClear()
      let releaseStalledClose!: () => void
      wsFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => {
        releaseStalledClose = () => resolve(Response.json({ ok: true }))
      }))
      q.communityMachineSession.transitionMachineSessionEpoch.mockResolvedValueOnce({
        credential: "cmk_stall",
        machineId: "m_stall",
        userId: "u_owner",
        revokedDoNames: ["old-do-stall"],
      })
      q.communityMachine.getMachineByIdForUser.mockResolvedValue({
        id: "m_stall",
        hostname: "box",
        status: "offline",
        lastSeenAt: null,
      })
      q.communityMachine.clearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([])
      q.communityBot.listBotsForMachine.mockResolvedValueOnce([])
      const stalledReq = app.fetch(
        new Request("https://alook.ai/api/community/daemon/activate", {
          method: "POST",
          headers: { Authorization: "Bearer cmt_tok", "Content-Type": "application/json" },
          body: JSON.stringify({ hostname: "box", platform: "darwin", arch: "arm64" }),
        }),
        env,
        execCtx,
      )
      await vi.advanceTimersByTimeAsync(2_000)
      const stalledRes = await stalledReq
      expect(stalledRes.status).toBe(200)
      await expect(stalledRes.json()).resolves.toMatchObject({
        credential: "cmk_stall",
        sessionOutcome: "committed",
      })
      releaseStalledClose()
      await Promise.all(waitUntil.mock.calls.map(([p]) => p))
    } finally {
      vi.useRealTimers()
    }

    // (b) Concurrent New DO ready (status: "online" or lastSeenAt !== null) fences offline cleanup
    // before preset clear AND between preset clear and fanout so New DO is never clobbered.
    for (const stage of ["before-clear", "after-clear"] as const) {
      wsFetch.mockClear()
      waitUntil.mockClear()
      q.communityMachine.clearBotActivityPresetsOnDisconnect.mockClear()
      q.communityMachineSession.transitionMachineSessionEpoch.mockResolvedValueOnce({
        credential: "cmk_race",
        machineId: "m_race",
        userId: "u_owner",
        revokedDoNames: ["old-do-race"],
      })
      if (stage === "before-clear") {
        q.communityMachine.getMachineByIdForUser.mockResolvedValue({
          id: "m_race",
          hostname: "box",
          status: "online",
          lastSeenAt: "2026-12-28T11:00:00.000Z",
        })
      } else {
        let checks = 0
        q.communityMachine.getMachineByIdForUser.mockImplementation(async () => {
          checks += 1
          return checks <= 2
            ? { id: "m_race", hostname: "box", status: "offline", lastSeenAt: null }
            : { id: "m_race", hostname: "box", status: "online", lastSeenAt: "2026-12-28T11:00:01.000Z" }
        })
        q.communityMachine.clearBotActivityPresetsOnDisconnect.mockResolvedValueOnce([
          { botUserId: "bot_1", statusEmoji: null, statusText: null },
        ])
        q.communityBot.listBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }])
      }
      const raceRes = await app.fetch(
        new Request("https://alook.ai/api/community/daemon/activate", {
          method: "POST",
          headers: { Authorization: "Bearer cmt_tok", "Content-Type": "application/json" },
          body: JSON.stringify({ hostname: "box", platform: "darwin", arch: "arm64" }),
        }),
        env,
        execCtx,
      )
      expect(raceRes.status).toBe(200)
      await Promise.all(waitUntil.mock.calls.map(([p]) => p))
      const raceCalls = (wsFetch.mock.calls as unknown as [string | URL | Request, RequestInit | undefined][])
        .map(([input, init]) => ({
          url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        }))
      expect(raceCalls.some((c) => c.url.includes("/presence/owned-bot-runtime"))).toBe(false)
      expect(raceCalls.some((c) => c.url.includes("/presence/room-change"))).toBe(false)
      expect(raceCalls.some((c) => c.body?.type === WS_EVENTS.MACHINE_STATUS)).toBe(false)
      if (stage === "before-clear") {
        expect(q.communityMachine.clearBotActivityPresetsOnDisconnect).not.toHaveBeenCalled()
      }
    }

    // Fresh activation with revokedDoNames: [] skips /force-close completely.
    wsFetch.mockClear()
    waitUntil.mockClear()
    q.communityMachineSession.transitionMachineSessionEpoch.mockResolvedValueOnce({
      credential: "cmk_fresh",
      machineId: "m_fresh",
      userId: "u_owner",
      revokedDoNames: [],
    })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "m_fresh", hostname: "box2" })
    const fresh = await app.fetch(
      new Request("https://alook.ai/api/community/daemon/activate", {
        method: "POST",
        headers: { Authorization: "Bearer cmt_tok", "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "box2", platform: "darwin", arch: "arm64" }),
      }),
      env,
      execCtx,
    )
    expect(fresh.status).toBe(200)
    await Promise.all(waitUntil.mock.calls.map(([p]) => p))
    expect(
      (wsFetch.mock.calls as unknown as [string | URL | Request][]).some(([input]) =>
        (typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
          .includes("/force-close")),
    ).toBe(false)

    const { queries } = await import("@alook/shared/db")
    const RotErr = queries.communityMachineSession.MachineSessionRotationError as unknown as new (
      kind: string,
      message: string,
      outcome: "not_committed" | "unknown",
    ) => Error
    q.communityMachineSession.transitionMachineSessionEpoch.mockRejectedValueOnce(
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

    q.communityBot.listBotsForMachine.mockResolvedValue([{ id: "bot_1", name: "Helper" }])
    q.communitySchedule.getEarliestNextRunMs.mockResolvedValueOnce(null)
    const normalBots = await app.request(
      "https://alook.ai/api/community/daemon/bots",
      { headers: authHeaders },
      env,
    )
    expect(normalBots.status).toBe(200)
    await expect(normalBots.json()).resolves.toMatchObject({
      allowedRemoteBotIds: ["bot_remote_1"],
      allowedPeerMachineIds: ["m_peer_2"],
      hasActiveSchedules: false,
    })
    expect(q.communityBot.listBotsForMachine).toHaveBeenLastCalledWith(
      { kind: "read-db" },
      "m_1",
      { includeInactive: false },
    )
    expect(q.communitySchedule.getEarliestNextRunMs).toHaveBeenLastCalledWith(
      { kind: "read-db" },
      "u_owner",
    )

    q.communitySchedule.getEarliestNextRunMs.mockResolvedValueOnce(Date.now() + 86_400_000 * 14)
    const inactiveBots = await app.request(
      "https://alook.ai/api/community/daemon/bots?includeInactive=true",
      { headers: authHeaders },
      env,
    )
    expect(inactiveBots.status).toBe(200)
    await expect(inactiveBots.json()).resolves.toMatchObject({
      hasActiveSchedules: true,
    })
    expect(q.communityBot.listBotsForMachine).toHaveBeenLastCalledWith(
      { kind: "primary-db" },
      "m_1",
      { includeInactive: true },
    )

    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_1",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
    })
    q.communityBot.getBotBinding.mockResolvedValueOnce({ machineId: "m_1", isActive: true })
    q.communityMachine.mintAgentRunnerKey.mockResolvedValueOnce({ runnerKey: "crk_minted" })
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

    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_other",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
    })
    q.communityBot.getBotBinding.mockResolvedValueOnce({ machineId: "m_other", isActive: true })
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

    q.communityBotFollow.listBotChannelFollowsForMachine.mockResolvedValueOnce({ bot_1: [] })
    const getFollow = await app.request(
      "https://alook.ai/api/community/daemon/follow?botId=bot_1",
      { headers: authHeaders },
      env,
    )
    expect(getFollow.status).toBe(200)
    expect(q.communityBotFollow.listBotChannelFollowsForMachine).toHaveBeenCalledWith(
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

    q.communityBotFollow.clearBotChannelFollowsForMachine.mockResolvedValueOnce({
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
        if (Array.isArray(payload.deliveries)) {
          return (payload.deliveries as Array<{ event?: Record<string, unknown> }>)
            .map((d) => d.event)
            .filter((e): e is Record<string, unknown> => e?.type === "community:bot_follow.update")
        }
        const event = (payload.event ?? payload) as Record<string, unknown>
        return event.type === "community:bot_follow.update" ? [event] : []
      })
      expect(followEvents.map((e) => `${e.channelId}:${e.state}`).sort()).toEqual([
        "ch_1:unfollowed",
        "thr_proj_1:unfollowed",
      ])
    })

    q.communityBotFollow.clearBotChannelFollowsForMachine.mockResolvedValueOnce({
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

    q.communityDiagnosticReport.failPendingDiagnosticReport.mockResolvedValueOnce({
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
    q.communityDiagnosticReport.getPendingDiagnosticReportForMachine.mockResolvedValueOnce({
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
    q.communityDiagnosticReport.finalizeDiagnosticReportUpload.mockResolvedValueOnce({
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

    q.communityDiagnosticReport.listPendingDiagnosticReportsForMachine.mockResolvedValueOnce([
      { id: REPORT_ID, agentId: "bot_1", fromMs: 1000, deadlineAt: 2000 },
    ])
    const resyncDiag = await app.request(
      "https://alook.ai/api/community/daemon/resync-diagnostics",
      { method: "POST", headers: authHeaders },
      env,
    )
    expect(resyncDiag.status).toBe(200)
    await expect(resyncDiag.json()).resolves.toEqual({ pending: 1, attempted: 1, ambiguous: 0 })

    q.communityBot.listBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }])
    q.communityBotWebhook.listDaemonPollImTriggersForBots.mockResolvedValueOnce([
      {
        id: "trg_1",
        botUserId: "bot_1",
        provider: "wechat",
        category: "im",
        name: "WeChat",
        enabled: true,
        config: { accessPolicy: "allowlist", allowedSenders: ["wx_1"] },
        instruction: "Reply politely",
      },
      {
        id: "trg_gm_1",
        botUserId: "bot_1",
        provider: "gmail",
        category: "email",
        name: "Work Gmail",
        enabled: true,
        config: {
          accessPolicy: "allowlist",
          allowedSenders: ["owner@gmail.com"],
          accountEmail: "owner@gmail.com",
          folderOrLabel: "Work",
          outboundPolicy: "auto_send",
          readScope: "folder",
        },
        instruction: "Triage work inbox",
      },
      {
        id: "trg_gm_default",
        botUserId: "bot_1",
        provider: "gmail",
        category: "email",
        name: "Default Gmail",
        enabled: true,
        config: { accessPolicy: "allowlist", allowedSenders: [] },
        instruction: "",
      },
      {
        id: "trg_2",
        botUserId: "bot_1",
        provider: "telegram",
        category: "im",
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
        {
          triggerId: "trg_gm_1",
          botId: "bot_1",
          provider: "gmail",
          name: "Work Gmail",
          enabled: true,
          accessPolicy: "allowlist",
          allowedSenders: ["owner@gmail.com"],
          instruction: "Triage work inbox",
          accountEmail: "owner@gmail.com",
          folderOrLabel: "Work",
          outboundPolicy: "auto_send",
          readScope: "folder",
        },
        {
          triggerId: "trg_gm_default",
          botId: "bot_1",
          provider: "gmail",
          name: "Default Gmail",
          enabled: true,
          accessPolicy: "allowlist",
          allowedSenders: [],
          instruction: "",
          accountEmail: null,
          folderOrLabel: "INBOX",
          outboundPolicy: "approval_required",
          readScope: "allowed_senders",
        },
      ],
    })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", machineId: "m_1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
      id: "trg_1",
      transport: "daemon_poll",
      provider: "wechat",
      name: "WeChat",
      config: {},
    })
    q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce({
      inserted: true,
      delivery: { id: "del_1" },
    })
    q.communityBotAuditLog.insertBotAuditWakeTrigger.mockResolvedValueOnce({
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

    q.communityBot.listBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }])
    mockResyncBotPrivateInboxForBots.mockResolvedValueOnce({
      attempted: 0,
      dispatched: 0,
      blocked: 0,
      dispatchedBotIds: [],
    })
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValue({
      anchorChannelIds: ["ch_1"],
    })
    q.communityAgentInbox.getLatestUnreadMessageForAgent
      .mockResolvedValueOnce({ messageId: "msg_1", extraMessageIds: ["msg_1b"] })
      .mockResolvedValueOnce(null)
    mockDispatchOneUnreadWake
      .mockResolvedValueOnce({ outcome: "attempted" })
      .mockResolvedValueOnce({ outcome: "attempted" })
    q.communityMessageMark.countMarksForUser.mockResolvedValueOnce(2)

    const wakesRes = await app.request(
      "https://alook.ai/api/community/daemon/resync-wakes",
      { method: "POST", headers: authHeaders },
      env,
    )
    expect(wakesRes.status).toBe(200)
    await expect(wakesRes.json()).resolves.toEqual({ attempted: 2, markedBotIds: ["bot_2"] })
    expect(q.communityMessageMark.countMarksForUser).toHaveBeenCalledWith(
      expect.anything(),
      "bot_2",
      { visibleAnchorChannelIds: ["ch_1"], actionableOnly: true },
    )
    expect(WS_EVENTS.BOT_AUDIT_EVENT).toBe("community:bot.audit_event")
  })

  it("resync-wakes passes actionableOnly: true to both mark prefilter and batched visible-mark query", async () => {
    const env = makeEnv()
    const realDb = { select: vi.fn() }
    const origGetPrimaryDb = vi.mocked(getPrimaryDb).getMockImplementation()
    vi.mocked(getPrimaryDb).mockImplementation(() => realDb as never)
    const listUserIdsWithAnyMarks = vi.fn().mockResolvedValueOnce(new Set(["bot_2"]))
    const listAccessVisibleAnchorScopesForUsers = vi.fn().mockResolvedValueOnce(
      new Map([
        ["bot_1", { anchorChannelIds: ["ch_1"] }],
        ["bot_2", { anchorChannelIds: ["ch_1"] }],
      ]),
    )
    const getLatestUnreadMessagesForAgents = vi.fn().mockResolvedValueOnce(new Map())
    const listMarkedBotIdsWithVisibleMarks = vi.fn().mockResolvedValueOnce(new Set(["bot_2"]))
    const loadNotificationSettingLookupsForUsers = vi.fn().mockResolvedValueOnce(new Map())

    const mutableQueries = queries as unknown as Record<string, Record<string, unknown>>
    const origPrefilter = mutableQueries.communityMessageMark!.listUserIdsWithAnyMarks
    const origBatchResync = mutableQueries.communityBatchResync
    const origNotif = mutableQueries.communityNotificationEligibility
    mutableQueries.communityMessageMark!.listUserIdsWithAnyMarks = listUserIdsWithAnyMarks
    mutableQueries.communityBatchResync = {
      listAccessVisibleAnchorScopesForUsers,
      getLatestUnreadMessagesForAgents,
      listMarkedBotIdsWithVisibleMarks,
    }
    mutableQueries.communityNotificationEligibility = {
      loadNotificationSettingLookupsForUsers,
    }
    try {
      q.communityBot.listBotsForMachine.mockResolvedValueOnce([{ id: "bot_1" }, { id: "bot_2" }])
      mockResyncBotPrivateInboxForBots.mockResolvedValueOnce({
        attempted: 0,
        dispatched: 0,
        blocked: 0,
        dispatchedBotIds: [],
      })
      const res = await app.request(
        "https://alook.ai/api/community/daemon/resync-wakes",
        { method: "POST", headers: { Authorization: "Bearer cmk_token" } },
        env,
      )
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ attempted: 0, markedBotIds: ["bot_2"] })
      expect(listUserIdsWithAnyMarks).toHaveBeenCalledWith(realDb, ["bot_1", "bot_2"], {
        actionableOnly: true,
      })
      expect(listMarkedBotIdsWithVisibleMarks).toHaveBeenCalledWith(
        realDb,
        [{ botId: "bot_2", anchorChannelIds: ["ch_1"] }],
        { actionableOnly: true },
      )
    } finally {
      if (origGetPrimaryDb) vi.mocked(getPrimaryDb).mockImplementation(origGetPrimaryDb)
      mutableQueries.communityMessageMark!.listUserIdsWithAnyMarks = origPrefilter
      mutableQueries.communityBatchResync = origBatchResync!
      mutableQueries.communityNotificationEligibility = origNotif!
    }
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

    q.communityMachineSession.transitionMachineSessionEpoch.mockRejectedValueOnce(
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

    q.communityDiagnosticReport.getPendingDiagnosticReportForMachine.mockResolvedValueOnce(null)
    q.communityDiagnosticReport.getDiagnosticReportForMachine.mockResolvedValueOnce({ id: REPORT_ID, status: "uploaded" })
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
    q.communityDiagnosticReport.getPendingDiagnosticReportForMachine.mockResolvedValueOnce(null)
    q.communityDiagnosticReport.getDiagnosticReportForMachine.mockResolvedValueOnce(null)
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
    q.communityBotFollow.clearBotChannelFollowsForMachine.mockResolvedValueOnce({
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
    expect(wsFetch).toHaveBeenCalledTimes(1)
    const [batchUrl, batchInit] = wsFetch.mock.calls[0] as unknown as [string, RequestInit | undefined]
    expect(String(batchUrl)).toContain("/broadcast/community/deliveries")
    const batchBody = JSON.parse(String(batchInit?.body ?? "{}")) as {
      deliveries: Array<{ userId: string; event: { channelId: string; state: string } }>
    }
    expect(batchBody.deliveries).toHaveLength(channels.length)
    expect(batchBody.deliveries.map((d) => d.event.channelId)).toEqual(channels)

    let activeWakes = 0
    let maxActiveWakes = 0
    const sixBots = Array.from({ length: 6 }, (_, i) => ({ id: `bot_${i + 1}` }))
    q.communityBot.listBotsForMachine.mockResolvedValueOnce(sixBots)
    mockResyncBotPrivateInboxForBots.mockResolvedValueOnce({
      attempted: 0,
      dispatched: 0,
      blocked: 0,
      dispatchedBotIds: [],
    })
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValue({
      anchorChannelIds: ["ch_1"],
    })
    q.communityAgentInbox.getLatestUnreadMessageForAgent.mockResolvedValue({ messageId: "msg_1" })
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

  it("hides internal error details on POST /api/community/daemon/activate and returns 503 on retryable D1 failures", async () => {
    const activateReq = () =>
      app.request(
        "https://alook.ai/api/community/daemon/activate",
        {
          method: "POST",
          headers: { Authorization: "Bearer cmt_pairing_token_1234567890", "Content-Type": "application/json" },
          body: JSON.stringify({ hostname: "mac", platform: "darwin", arch: "arm64", deviceFingerprint: "a".repeat(64) }),
        },
        makeEnv(),
      )

    q.communityMachineSession.transitionMachineSessionEpoch.mockRejectedValueOnce(new Error("SQLITE_CONSTRAINT: secret table internal_tokens"))
    const res = await activateReq()
    expect(res.status).toBe(500)
    await expect(res.json()).resolves.toEqual({ error: "activate failed" })
    expect(res.headers.get("cache-control")).toBe("private, no-store")

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      q.communityMachineSession.transitionMachineSessionEpoch.mockRejectedValueOnce(
        makeD1Error("internal_error", {
          query: 'update "community_machine_session" set "epoch" = ? where "token" = ?',
          params: ["secret-pairing-token"],
          causeMessage: "internal error; reference = e_activate_503",
        }),
      )
      const transientRes = await activateReq()
      expect(transientRes.status).toBe(503)
      expect(transientRes.headers.get("Retry-After")).toBe("1")
      const warnText = JSON.stringify(warnSpy.mock.calls[0]?.[0])
      expect(warnText).toContain("internal error; reference = e_activate_503")
      expect(warnText).not.toContain("secret-pairing-token")
    } finally {
      warnSpy.mockRestore()
    }
  })
})
