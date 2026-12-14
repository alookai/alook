import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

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

function makeCookie(token = "tok_sess"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(wsFetch = vi.fn(async () => Response.json({ sent: 1 }))): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community bots session, pii, and diagnostics routes", () => {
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
  })

  it("enforces bot-only 403 before JSON parse on POST /me/nap and dispatches agent:nap", async () => {
    const humanBlocked = await app.request(
      "https://alook.ai/api/community/bots/me/nap",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "{bad-json",
      },
      makeEnv(),
    )
    expect(humanBlocked.status).toBe(403)

    mockGetBotWakeContext.mockResolvedValueOnce({
      state: "ready",
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      name: "Alpha",
      discriminator: "1234",
    })
    const napped = await app.request(
      "https://alook.ai/api/community/bots/me/nap",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_runner",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ handoff: "Done with step 1" }),
      },
      makeEnv(vi.fn(async () => Response.json({ sent: 1 }))),
    )
    expect(napped.status).toBe(200)
    await expect(napped.json()).resolves.toEqual({ napped: true })
  })

  it("handles POST /:id/reset-session offline 409 and online 200", async () => {
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    mockGetBotWakeContext.mockResolvedValue({
      state: "ready",
      machineId: "mach-1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      name: "Alpha",
      discriminator: "1234",
    })

    const offline = await app.request(
      "https://alook.ai/api/community/bots/bot-1/reset-session",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(vi.fn(async () => Response.json({ sent: 0 }))),
    )
    expect(offline.status).toBe(409)

    const online = await app.request(
      "https://alook.ai/api/community/bots/bot-1/reset-session",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(vi.fn(async () => Response.json({ sent: 1 }))),
    )
    expect(online.status).toBe(200)
    await expect(online.json()).resolves.toEqual({ ok: true })
  })

  it("enforces cookie same-origin 403 before body parse on POST /:id/pii and dispatches 202", async () => {
    const crossOrigin = await app.request(
      "https://alook.ai/api/community/bots/bot-1/pii",
      {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "{bad",
      },
      makeEnv(),
    )
    expect(crossOrigin.status).toBe(403)

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", machineId: "mach-1" })
    mockGetMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })

    const dispatched = await app.request(
      "https://alook.ai/api/community/bots/bot-1/pii",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ requestId: "req-pii-1", operation: { action: "list" } }),
      },
      makeEnv(vi.fn(async () => Response.json({ sent: 1 }))),
    )
    expect(dispatched.status).toBe(202)
    await expect(dispatched.json()).resolves.toEqual({
      dispatched: true,
      requestId: "req-pii-1",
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

    mockCreateOrGetPendingDiagnosticReport.mockResolvedValueOnce({
      kind: "rate_limited",
      report: baseReport,
    })
    const limited = await app.request(
      "https://alook.ai/api/community/bots/bot-1/diagnostics",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ clientNonce: "diag_nonce_000000001" }),
      },
      makeEnv(),
    )
    expect(limited.status).toBe(429)

    mockCreateOrGetPendingDiagnosticReport.mockResolvedValueOnce({
      kind: "created",
      report: baseReport,
    })
    const attempted = await app.request(
      "https://alook.ai/api/community/bots/bot-1/diagnostics",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ clientNonce: "diag_nonce_000000002" }),
      },
      makeEnv(vi.fn(async () => Response.json({ attempted: 1 }))),
    )
    expect(attempted.status).toBe(202)
    const attemptedBody = (await attempted.json()) as { delivery: string }
    expect(attemptedBody.delivery).toBe("unknown")

    mockCreateOrGetPendingDiagnosticReport.mockResolvedValueOnce({
      kind: "created",
      report: baseReport,
    })
    mockFailPendingDiagnosticReport.mockResolvedValueOnce({
      ...baseReport,
      status: "failed",
      failureCode: "offline",
      completedAt: Date.now(),
    })
    const offline = await app.request(
      "https://alook.ai/api/community/bots/bot-1/diagnostics",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ clientNonce: "diag_nonce_000000003" }),
      },
      makeEnv(vi.fn(async () => Response.json({ attempted: 0 }))),
    )
    expect(offline.status).toBe(200)
    const offlineBody = (await offline.json()) as {
      delivery: string
      report: { status: string; failureCode: string }
    }
    expect(offlineBody.delivery).toBe("accepted")
    expect(offlineBody.report.status).toBe("failed")
    expect(offlineBody.report.failureCode).toBe("offline")
  })
})
