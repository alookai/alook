import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  makeSampleOwnerAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(async (..._args: unknown[]) => ({ allowed: true, retryAfterSec: 0 })),
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mocks.checkRateLimit(...args),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    getMachineByIdForUser: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
    getBotWakeContext: vi.fn(),
  },
  communityDiagnosticReport: {
    createOrGetPendingDiagnosticReport: vi.fn(),
    failPendingDiagnosticReport: vi.fn(),
    getDiagnosticReportForOwner: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "bots-session-test-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_sess" })
const envWithWs = (payload: Record<string, unknown>, status = 200) =>
  makeApiEnv(SECRET, { wsFetch: vi.fn(async () => Response.json(payload, { status })) })

const READY_WAKE_CTX = {
  state: "ready",
  machineId: "mach-1",
  runtime: "claude",
  modelName: "claude-sonnet-4-6",
  reasoningEffort: null,
  runtimeConfigRevision: 1,
  name: "Alpha",
  discriminator: "1234",
}

describe("community bots session, pii, and diagnostics routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.checkRateLimit.mockResolvedValue({ allowed: true, retryAfterSec: 0 })
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({
        agentId: "bot-1",
        userId: "owner-1",
        machineId: "mach-1",
        binding: { machineId: "mach-1", isActive: true },
      }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "bot-1", isBot: true, ownerUserId: "owner-1", deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ botUserId: "bot-1", machineId: "mach-1", isActive: true })
  })

  it("enforces bot-only 403 before JSON parse on POST /me/nap and dispatches agent:nap", async () => {
    const humanBlocked = await req.human("POST", "/api/community/bots/me/nap", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
    })
    expect(humanBlocked.status).toBe(403)

    q.communityBot.getBotWakeContext.mockResolvedValueOnce(READY_WAKE_CTX)
    const napped = await req.bot("POST", "/api/community/bots/me/nap", {
      bearer: "crk_runner",
      body: { handoff: "Done with step 1" },
      env: envWithWs({ sent: 1 }),
    })
    expect(napped.status).toBe(200)
    await expect(napped.json()).resolves.toEqual({ napped: true })
  })

  it("handles POST /:id/reset-session offline 409 and online 200", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    q.communityBot.getBotWakeContext.mockResolvedValue(READY_WAKE_CTX)

    expect(
      (await req.human("POST", "/api/community/bots/bot-1/reset-session", { env: envWithWs({ sent: 0 }) })).status,
    ).toBe(409)

    const online = await req.human("POST", "/api/community/bots/bot-1/reset-session", { env: envWithWs({ sent: 1 }) })
    expect(online.status).toBe(200)
    await expect(online.json()).resolves.toEqual({ ok: true })
  })

  it("enforces cookie same-origin 403 before body parse on POST /:id/pii and dispatches 202", async () => {
    const crossOrigin = await req.human("POST", "/api/community/bots/bot-1/pii", {
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(crossOrigin.status).toBe(403)

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })

    const dispatched = await req.human("POST", "/api/community/bots/bot-1/pii", {
      headers: { Origin: "https://alook.ai" },
      body: { requestId: "req-pii-1", operation: { action: "list" } },
      env: envWithWs({ sent: 1 }),
    })
    expect(dispatched.status).toBe(202)
    await expect(dispatched.json()).resolves.toEqual({ dispatched: true, requestId: "req-pii-1" })
  })

  it("handles POST /:id/local-triggers auth, validation, machine states, errors, and live 200 snapshots", async () => {
    const postLt = (
      operation: Record<string, unknown> = { action: "list" },
      extra: { env?: ReturnType<typeof makeApiEnv>; headers?: Record<string, string>; rawBody?: string } = {},
    ) =>
      req.human("POST", "/api/community/bots/bot-1/local-triggers", {
        headers: extra.headers ?? { Origin: "https://alook.ai" },
        ...(extra.rawBody !== undefined ? { rawBody: extra.rawBody } : { body: { operation } }),
        ...(extra.env ? { env: extra.env } : {}),
      })
    const resultFrame = (requestId: string, result: Record<string, unknown>) =>
      envWithWs({ ok: true, frame: { type: "local_triggers_result", botId: "bot-1", requestId, result } })

    const crossOrigin = await postLt(undefined, {
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(crossOrigin.status).toBe(403)
    expect((await postLt({ action: "delete", triggerId: "bad" })).status).toBe(400)

    mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const rateLimited = await postLt()
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.headers.get("Retry-After")).toBe("42")
    await expect(rateLimited.json()).resolves.toMatchObject({
      error: { code: "rate_limited", domainCode: "rate_limited" },
    })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    expect((await postLt()).status).toBe(404)

    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1", isActive: true })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "offline" })
    const offlineDb = await postLt()
    expect(offlineDb.status).toBe(409)
    await expect(offlineDb.json()).resolves.toMatchObject({ error: { domainCode: "machine_offline" } })

    q.communityMachine.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    const unsupported = await postLt(undefined, { env: envWithWs({ ok: false, code: "unsupported" }, 409) })
    expect(unsupported.status).toBe(409)
    await expect(unsupported.json()).resolves.toMatchObject({
      error: { domainCode: "upgrade_required" },
    })

    const timedOut = await postLt(undefined, { env: envWithWs({ ok: false, code: "timeout" }, 504) })
    expect(timedOut.status).toBe(504)
    await expect(timedOut.json()).resolves.toMatchObject({ error: { message: "LOCAL_TRIGGERS_TIMEOUT" } })

    expect((await postLt(undefined, { env: envWithWs({ ok: false, code: "machine_offline" }, 409) })).status).toBe(409)

    const badFrame = await postLt(undefined, { env: envWithWs({ ok: true, frame: { invalid: true } }) })
    expect(badFrame.status).toBe(503)
    await expect(badFrame.json()).resolves.toMatchObject({ error: { message: "LOCAL_TRIGGERS_UNAVAILABLE" } })

    const wsThrows = await postLt(undefined, {
      env: makeApiEnv(SECRET, { wsFetch: vi.fn(async () => { throw new Error("ws down") }) }),
    })
    expect(wsThrows.status).toBe(503)

    expect(
      (await postLt(undefined, { env: resultFrame("lt_inv", { status: "error", code: "INVALID_REQUEST" }) })).status,
    ).toBe(400)
    expect(
      (await postLt(undefined, { env: resultFrame("lt_unavail", { status: "error", code: "TRIGGER_UNAVAILABLE" }) }))
        .status,
    ).toBe(503)

    const notFound = await postLt(
      { action: "delete", triggerId: "lt_abcdef" },
      { env: resultFrame("lt_1", { status: "error", code: "TRIGGER_NOT_FOUND", triggers: [] }) },
    )
    expect(notFound.status).toBe(404)
    await expect(notFound.json()).resolves.toMatchObject({ error: { message: "TRIGGER_NOT_FOUND" } })

    const ok = await postLt(undefined, { env: resultFrame("lt_2", { status: "complete", triggers: [] }) })
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Cache-Control")).toContain("no-store")
    await expect(ok.json()).resolves.toEqual({ triggers: [] })

    const daemonInactive = await postLt(
      { action: "runNow", triggerId: "lt_abcdef" },
      { env: resultFrame("lt_inact", { status: "error", code: "BOT_INACTIVE" }) },
    )
    expect(daemonInactive.status).toBe(409)
    await expect(daemonInactive.json()).resolves.toMatchObject({ error: { message: "BOT_INACTIVE" } })
  })

  it(
    "rejects setEnabled(true) and runNow with 409 BOT_INACTIVE on inactive bots while allowing list/delete/disable",
    async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1", isActive: false })
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })
    const wsFetch = vi.fn(async () =>
      Response.json({
        ok: true,
        frame: {
          type: "local_triggers_result",
          botId: "bot-1",
          requestId: "lt_ok",
          result: { status: "complete", triggers: [] },
        },
      }),
    )
    const env = makeApiEnv(SECRET, { wsFetch })
    const postLt = (operation: Record<string, unknown>) =>
      req.human("POST", "/api/community/bots/bot-1/local-triggers", {
        headers: { Origin: "https://alook.ai" },
        body: { operation },
        env,
      })

    const enableRes = await postLt({ action: "setEnabled", triggerId: "lt_abcdef", enabled: true })
    expect(enableRes.status).toBe(409)
    await expect(enableRes.json()).resolves.toMatchObject({ error: { domainCode: "bot_inactive" } })

    const runNowRes = await postLt({ action: "runNow", triggerId: "lt_abcdef" })
    expect(runNowRes.status).toBe(409)
    await expect(runNowRes.json()).resolves.toMatchObject({ error: { domainCode: "bot_inactive" } })
    expect(wsFetch).not.toHaveBeenCalled()

    for (const op of [
      { action: "list" },
      { action: "setEnabled", triggerId: "lt_abcdef", enabled: false },
      { action: "delete", triggerId: "lt_abcdef" },
    ]) {
      const res = await postLt(op)
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ triggers: [] })
    }
    expect(wsFetch).toHaveBeenCalledTimes(3)

    // Forwards optional ownerAuth into WS-DO local_triggers:manage command
    const sampleOwnerAuth = makeSampleOwnerAuth({
      ownerUserId: "human-1", machineId: "cm-1", scope: "local_triggers:manage",
    })
    const signedRes = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "delete", triggerId: "lt_abcdef" }, ownerAuth: sampleOwnerAuth },
      env,
    })
    expect(signedRes.status).toBe(200)
    const lastInit = (wsFetch.mock.calls.at(-1) as unknown as [unknown, RequestInit])[1]
    expect(JSON.parse(String(lastInit.body))).toMatchObject({
      type: "local_triggers:manage",
      ownerAuth: sampleOwnerAuth,
    })
  })

  it("handles POST /:id/diagnostics rate limit 429, attempted 202, and offline auto-fail 200", async () => {
    const baseReport = {
      id: "dbr_0001",
      agentId: "bot-1",
      machineId: "mach-1",
      fromMs: 1_000,
      deadlineAt: Date.now() + 60_000,
      status: "pending" as const,
      failureCode: null,
      completedAt: null,
      objectExpiresAt: null,
    }

    q.communityDiagnosticReport.createOrGetPendingDiagnosticReport.mockResolvedValueOnce({ kind: "rate_limited", report: baseReport })
    expect(
      (await req.human("POST", "/api/community/bots/bot-1/diagnostics", { body: { clientNonce: "diag_nonce_000000001" } })).status,
    ).toBe(429)

    q.communityDiagnosticReport.createOrGetPendingDiagnosticReport.mockResolvedValueOnce({ kind: "created", report: baseReport })
    const kvPut = vi.fn(async () => undefined)
    const diagOwnerAuth = makeSampleOwnerAuth({
      ownerUserId: "owner-1",
      machineId: "mach-1",
      scope: "diagnostics:collect",
      pubKey: "P".repeat(43),
    })
    const attempted = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_000000002", ownerAuth: diagOwnerAuth },
      env: { ...envWithWs({ attempted: 1 }), CACHE_KV: { put: kvPut } as unknown as KVNamespace },
    })
    expect(attempted.status).toBe(202)
    expect(((await attempted.json()) as { delivery: string }).delivery).toBe("unknown")
    expect(kvPut).toHaveBeenCalledWith(
      "diag:owner_auth:dbr_0001",
      JSON.stringify(diagOwnerAuth),
      expect.objectContaining({ expirationTtl: expect.any(Number) }),
    )

    // KV put failure is best-effort: route still pushes WS diagnostics:collect and returns 202
    q.communityDiagnosticReport.createOrGetPendingDiagnosticReport.mockResolvedValueOnce({
      kind: "created",
      report: baseReport,
    })
    const kvPutFail = vi.fn(async () => {
      throw new Error("kv down")
    })
    const attemptedKvFail = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_000000004", ownerAuth: diagOwnerAuth },
      env: { ...envWithWs({ attempted: 1 }), CACHE_KV: { put: kvPutFail } as unknown as KVNamespace },
    })
    expect(attemptedKvFail.status).toBe(202)
    expect(kvPutFail).toHaveBeenCalledTimes(1)

    q.communityDiagnosticReport.createOrGetPendingDiagnosticReport.mockResolvedValueOnce({ kind: "created", report: baseReport })
    q.communityDiagnosticReport.failPendingDiagnosticReport.mockResolvedValueOnce({
      ...baseReport,
      status: "failed",
      failureCode: "offline",
      completedAt: Date.now(),
    })
    const offline = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_000000003" },
      env: envWithWs({ attempted: 0 }),
    })
    expect(offline.status).toBe(200)
    await expect(offline.json()).resolves.toMatchObject({
      delivery: "accepted",
      report: { status: "failed", failureCode: "offline" },
    })
  })

  it("emits canonical domain codes on nap, pii, and diagnostics 4xx failures", async () => {
    const envWithWs = (body: unknown, status = 200) =>
      makeApiEnv(SECRET, { wsFetch: vi.fn(async () => Response.json(body, { status })) })

    const badNapJson = await req.bot("POST", "/api/community/bots/me/nap", {
      bearer: "crk_valid",
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(badNapJson.status).toBe(400)
    await expect(badNapJson.json()).resolves.toMatchObject({ code: "invalid_json_body" })

    q.communityBot.getBotWakeContext.mockResolvedValueOnce({ state: "bot_inactive" })
    const notReadyNap = await req.bot("POST", "/api/community/bots/me/nap", {
      bearer: "crk_valid",
      body: { handoff: "bye" },
    })
    expect(notReadyNap.status).toBe(409)
    await expect(notReadyNap.json()).resolves.toMatchObject({ code: "bot_not_ready" })

    q.communityBot.getBotWakeContext.mockResolvedValueOnce({
      state: "ready",
      runtime: "claude",
      modelName: "opus",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      name: "Bot",
      discriminator: "0001",
    })
    const offlineNap = await req.bot("POST", "/api/community/bots/me/nap", {
      bearer: "crk_valid",
      body: { handoff: "bye" },
      env: envWithWs({ sent: 0 }),
    })
    expect(offlineNap.status).toBe(409)
    await expect(offlineNap.json()).resolves.toMatchObject({ code: "machine_offline" })

    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1", isActive: true })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "offline" })
    const piiDbOffline = await req.human("POST", "/api/community/bots/bot-1/pii", {
      headers: { Origin: "https://alook.ai" },
      body: { requestId: "r_1", operation: { action: "list" } },
    })
    expect(piiDbOffline.status).toBe(409)
    await expect(piiDbOffline.json()).resolves.toMatchObject({ error: { domainCode: "machine_offline" } })

    q.communityMachine.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })
    const piiUpgrade = await req.human("POST", "/api/community/bots/bot-1/pii", {
      headers: { Origin: "https://alook.ai" },
      body: { requestId: "r_2", operation: { action: "list" } },
      env: envWithWs({ sent: 0, unsupported: 1 }),
    })
    expect(piiUpgrade.status).toBe(409)
    await expect(piiUpgrade.json()).resolves.toMatchObject({ error: { domainCode: "upgrade_required" } })

    const piiWsOffline = await req.human("POST", "/api/community/bots/bot-1/pii", {
      headers: { Origin: "https://alook.ai" },
      body: { requestId: "r_3", operation: { action: "list" } },
      env: envWithWs({ sent: 0, unsupported: 0 }),
    })
    expect(piiWsOffline.status).toBe(409)
    await expect(piiWsOffline.json()).resolves.toMatchObject({ error: { domainCode: "machine_offline" } })

    const { DiagnosticReportTargetUnavailableError } = await import("@alook/shared/db").then(
      (mod) => mod.queries.communityDiagnosticReport,
    )
    q.communityDiagnosticReport.createOrGetPendingDiagnosticReport.mockRejectedValueOnce(
      new DiagnosticReportTargetUnavailableError(),
    )
    const diagUnavailable = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_unavail_01" },
    })
    expect(diagUnavailable.status).toBe(404)
    await expect(diagUnavailable.json()).resolves.toMatchObject({
      error: { domainCode: "diagnostic_target_unavailable" },
    })

    const baseReport = {
      id: "dbr_0002",
      agentId: "bot-other",
      machineId: "mach-1",
      status: "pending",
      fromMs: 0,
      deadlineAt: Date.now() + 60_000,
      completedAt: null,
      failureCode: null,
      objectKey: null,
    }
    q.communityDiagnosticReport.createOrGetPendingDiagnosticReport.mockResolvedValueOnce({
      kind: "same_nonce",
      report: baseReport,
    })
    const diagConflict = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_conflict_01" },
    })
    expect(diagConflict.status).toBe(409)
    await expect(diagConflict.json()).resolves.toMatchObject({
      error: { domainCode: "diagnostic_nonce_conflict" },
    })

    q.communityDiagnosticReport.createOrGetPendingDiagnosticReport.mockResolvedValueOnce({
      kind: "created",
      report: { ...baseReport, agentId: "bot-1" },
    })
    q.communityDiagnosticReport.failPendingDiagnosticReport.mockResolvedValueOnce(null)
    q.communityDiagnosticReport.getDiagnosticReportForOwner.mockResolvedValueOnce(null)
    const diagMissing = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_missing_01" },
      env: envWithWs({ attempted: 0 }),
    })
    expect(diagMissing.status).toBe(404)
    await expect(diagMissing.json()).resolves.toMatchObject({
      error: { domainCode: "diagnostic_report_not_found" },
    })
  })
})
