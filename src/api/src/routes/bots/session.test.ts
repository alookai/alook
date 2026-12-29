import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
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
    const crossOrigin = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(crossOrigin.status).toBe(403)

    const badBody = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "delete", triggerId: "bad" } },
    })
    expect(badBody.status).toBe(400)

    mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const rateLimited = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
    })
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.headers.get("Retry-After")).toBe("42")
    await expect(rateLimited.json()).resolves.toMatchObject({ error: { message: "RATE_LIMITED" } })

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    const missingBot = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
    })
    expect(missingBot.status).toBe(404)

    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "offline" })
    const offlineDb = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
    })
    expect(offlineDb.status).toBe(409)
    await expect(offlineDb.json()).resolves.toMatchObject({ error: { message: "MACHINE_OFFLINE" } })

    q.communityMachine.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    const unsupported = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: envWithWs({ ok: false, code: "unsupported" }, 409),
    })
    expect(unsupported.status).toBe(409)
    await expect(unsupported.json()).resolves.toMatchObject({ error: { message: "UPGRADE_REQUIRED" } })

    const timedOut = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: envWithWs({ ok: false, code: "timeout" }, 504),
    })
    expect(timedOut.status).toBe(504)
    await expect(timedOut.json()).resolves.toMatchObject({
      error: { message: "LOCAL_TRIGGERS_TIMEOUT" },
    })

    const offlineWs = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: envWithWs({ ok: false, code: "machine_offline" }, 409),
    })
    expect(offlineWs.status).toBe(409)

    const badFrame = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: envWithWs({ ok: true, frame: { invalid: true } }),
    })
    expect(badFrame.status).toBe(503)
    await expect(badFrame.json()).resolves.toMatchObject({
      error: { message: "LOCAL_TRIGGERS_UNAVAILABLE" },
    })

    const wsThrows = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: makeApiEnv(SECRET, {
        wsFetch: vi.fn(async () => {
          throw new Error("ws down")
        }),
      }),
    })
    expect(wsThrows.status).toBe(503)

    const invalidDaemon = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: envWithWs({
        ok: true,
        frame: {
          type: "local_triggers_result",
          botId: "bot-1",
          requestId: "lt_inv",
          result: { status: "error", code: "INVALID_REQUEST" },
        },
      }),
    })
    expect(invalidDaemon.status).toBe(400)

    const unavailableDaemon = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: envWithWs({
        ok: true,
        frame: {
          type: "local_triggers_result",
          botId: "bot-1",
          requestId: "lt_unavail",
          result: { status: "error", code: "TRIGGER_UNAVAILABLE" },
        },
      }),
    })
    expect(unavailableDaemon.status).toBe(503)

    const notFound = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "delete", triggerId: "lt_abcdef" } },
      env: envWithWs({
        ok: true,
        frame: {
          type: "local_triggers_result",
          botId: "bot-1",
          requestId: "lt_1",
          result: { status: "error", code: "TRIGGER_NOT_FOUND", triggers: [] },
        },
      }),
    })
    expect(notFound.status).toBe(404)
    await expect(notFound.json()).resolves.toMatchObject({ error: { message: "TRIGGER_NOT_FOUND" } })

    const ok = await req.human("POST", "/api/community/bots/bot-1/local-triggers", {
      headers: { Origin: "https://alook.ai" },
      body: { operation: { action: "list" } },
      env: envWithWs({
        ok: true,
        frame: {
          type: "local_triggers_result",
          botId: "bot-1",
          requestId: "lt_2",
          result: { status: "complete", triggers: [] },
        },
      }),
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Cache-Control")).toContain("no-store")
    await expect(ok.json()).resolves.toEqual({ triggers: [] })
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
    const attempted = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_000000002" },
      env: envWithWs({ attempted: 1 }),
    })
    expect(attempted.status).toBe(202)
    expect(((await attempted.json()) as { delivery: string }).delivery).toBe("unknown")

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
})
