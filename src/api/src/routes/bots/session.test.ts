import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeRunnerKeyAuth,
} from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotWakeContext = vi.fn()
const mockGetMachineByIdForUser = vi.fn()
const mockCreateOrGetPendingDiagnosticReport = vi.fn()
const mockFailPendingDiagnosticReport = vi.fn()
const mockGetDiagnosticReportForOwner = vi.fn()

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
        getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        getBotWakeContext: (...args: unknown[]) => mockGetBotWakeContext(...args),
      },
      communityDiagnosticReport: {
        ...actual.queries.communityDiagnosticReport,
        createOrGetPendingDiagnosticReport: (...args: unknown[]) =>
          mockCreateOrGetPendingDiagnosticReport(...args),
        failPendingDiagnosticReport: (...args: unknown[]) =>
          mockFailPendingDiagnosticReport(...args),
        getDiagnosticReportForOwner: (...args: unknown[]) =>
          mockGetDiagnosticReportForOwner(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "bots-session-test-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_sess" })
const envWithWs = (payload: Record<string, unknown>) =>
  makeApiEnv(SECRET, { wsFetch: vi.fn(async () => Response.json(payload)) })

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
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({
        agentId: "bot-1",
        userId: "owner-1",
        machineId: "mach-1",
        binding: { machineId: "mach-1", isActive: true },
      }),
    )
    mockGetUserInternal.mockResolvedValue({ id: "bot-1", isBot: true, ownerUserId: "owner-1", deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ botUserId: "bot-1", machineId: "mach-1", isActive: true })
  })

  it("enforces bot-only 403 before JSON parse on POST /me/nap and dispatches agent:nap", async () => {
    const humanBlocked = await req.human("POST", "/api/community/bots/me/nap", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
    })
    expect(humanBlocked.status).toBe(403)

    mockGetBotWakeContext.mockResolvedValueOnce(READY_WAKE_CTX)
    const napped = await req.bot("POST", "/api/community/bots/me/nap", {
      bearer: "crk_runner",
      body: { handoff: "Done with step 1" },
      env: envWithWs({ sent: 1 }),
    })
    expect(napped.status).toBe(200)
    await expect(napped.json()).resolves.toEqual({ napped: true })
  })

  it("handles POST /:id/reset-session offline 409 and online 200", async () => {
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    mockGetBotWakeContext.mockResolvedValue(READY_WAKE_CTX)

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

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    mockGetMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })

    const dispatched = await req.human("POST", "/api/community/bots/bot-1/pii", {
      headers: { Origin: "https://alook.ai" },
      body: { requestId: "req-pii-1", operation: { action: "list" } },
      env: envWithWs({ sent: 1 }),
    })
    expect(dispatched.status).toBe(202)
    await expect(dispatched.json()).resolves.toEqual({ dispatched: true, requestId: "req-pii-1" })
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

    mockCreateOrGetPendingDiagnosticReport.mockResolvedValueOnce({ kind: "rate_limited", report: baseReport })
    expect(
      (await req.human("POST", "/api/community/bots/bot-1/diagnostics", { body: { clientNonce: "diag_nonce_000000001" } })).status,
    ).toBe(429)

    mockCreateOrGetPendingDiagnosticReport.mockResolvedValueOnce({ kind: "created", report: baseReport })
    const attempted = await req.human("POST", "/api/community/bots/bot-1/diagnostics", {
      body: { clientNonce: "diag_nonce_000000002" },
      env: envWithWs({ attempted: 1 }),
    })
    expect(attempted.status).toBe(202)
    expect(((await attempted.json()) as { delivery: string }).delivery).toBe("unknown")

    mockCreateOrGetPendingDiagnosticReport.mockResolvedValueOnce({ kind: "created", report: baseReport })
    mockFailPendingDiagnosticReport.mockResolvedValueOnce({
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
