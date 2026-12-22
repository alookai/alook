import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
  MACHINE_ACCOUNTS_REQUEST_MAX_BYTES,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockCheckRateLimit = vi.hoisted(() => vi.fn())
const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    getMachineByIdForUser: vi.fn(),
  },
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"
import { machineControlRoutes } from "./control"

const SECRET = "machine-accounts-route-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_owner" })
const directReq = createRouteRequester(machineControlRoutes, SECRET, { token: "tok_owner" })
const ORIGIN = { Origin: "https://alook.ai" }

function envWithWs(wsFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return makeApiEnv(SECRET, { wsFetch })
}

describe("POST /api/community/machines/:id/accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "u_owner", email: "owner@example.com" }),
    )
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({
      id: "m_1",
      userId: "u_owner",
      status: "online",
    })
  })

  it("enforces owner cookie same-origin auth and sets Cache-Control: no-store on all auth rejections", async () => {
    const crossOrigin = await directReq.human("POST", "/m_1/accounts", {
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      rawBody: "{bad",
    })
    expect(crossOrigin.status).toBe(403)
    expect(crossOrigin.headers.get("Cache-Control")).toContain("no-store")

    const missingOrigin = await directReq.human("POST", "/m_1/accounts", {
      body: { requestId: "r1", operation: { type: "list" } },
    })
    expect(missingOrigin.status).toBe(403)
    expect(missingOrigin.headers.get("Cache-Control")).toContain("no-store")

    for (const auth of ["Bearer cmk_machine_key", "Bearer crk_runner_key", "Bearer al_token"]) {
      const bearerRes = await req.human("POST", "/api/community/machines/m_1/accounts", {
        headers: { ...ORIGIN, Authorization: auth },
        body: { requestId: "r1", operation: { type: "list" } },
      })
      expect(bearerRes.status).toBe(401)
      expect(bearerRes.headers.get("Cache-Control")).toContain("no-store")
    }

    const botHeader = await directReq.human("POST", "/m_1/accounts", {
      headers: { ...ORIGIN, [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" },
      body: { requestId: "r1", operation: { type: "list" } },
    })
    expect(botHeader.status).toBe(403)
    expect(botHeader.headers.get("Cache-Control")).toBe("no-store")

    const unauthed = await req.raw("POST", "/api/community/machines/m_1/accounts", {
      headers: {
        ...ORIGIN,
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        "Content-Type": "application/json",
      },
      body: { requestId: "r1", operation: { type: "list" } },
    })
    expect(unauthed.status).toBe(401)
    expect(unauthed.headers.get("Cache-Control")).toContain("no-store")

    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(q.communityMachine.getMachineByIdForUser).not.toHaveBeenCalled()
  })

  it("enforces community:machine_accounts rate limit with 429, Retry-After, RATE_LIMITED, and no-store", async () => {
    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1, unsupported: 0 }),
    )
    const env = envWithWs(wsFetch)
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })

    const res = await req.human("POST", "/api/community/machines/m_1/accounts", {
      headers: ORIGIN,
      body: { requestId: "r_rl", operation: { type: "list" } },
      env,
    })
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("42")
    expect(res.headers.get("Cache-Control")).toContain("no-store")
    await expect(res.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: { code: "rate_limited", message: "RATE_LIMITED", retryable: true },
    })
    expect(mockCheckRateLimit).toHaveBeenCalledWith(env, "community:machine_accounts", "u_owner")
    expect(wsFetch).not.toHaveBeenCalled()
  })

  it("validates request body, rejects > 8 KiB payloads, and enforces ownership (400 / 404 + no-store)", async () => {
    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1, unsupported: 0 }),
    )
    const env = envWithWs(wsFetch)

    for (const badBody of [
      { requestId: "", operation: { type: "list" } },
      { requestId: "r1", operation: { type: "reorder", poolId: "claude", accountIds: ["a", "a"], expectedRevision: 0 } },
      { requestId: "r1", operation: { type: "login_start", poolId: "claude", accountId: "CON" } },
      { requestId: "r1", operation: { type: "login_start", poolId: "claude", mode: "device" } },
      { requestId: "r1", operation: { type: "list" }, token: "leak" },
    ]) {
      const res = await directReq.human("POST", "/m_1/accounts", {
        headers: ORIGIN,
        body: badBody,
        env,
      })
      expect(res.status).toBe(400)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      await expect(res.json()).resolves.toEqual({ error: "INVALID_REQUEST", code: "INVALID_REQUEST" })
    }

    const oversized = await req.human("POST", "/api/community/machines/m_1/accounts", {
      headers: { ...ORIGIN, "Content-Type": "application/json" },
      rawBody: JSON.stringify({
        requestId: "r_big",
        operation: { type: "list" },
        pad: "x".repeat(MACHINE_ACCOUNTS_REQUEST_MAX_BYTES + 64),
      }),
      env,
    })
    expect(oversized.status).toBe(400)
    expect(oversized.headers.get("Cache-Control")).toContain("no-store")
    await expect(oversized.json()).resolves.toMatchObject({
      error: { message: "INVALID_REQUEST" },
    })

    const badJson = await req.human("POST", "/api/community/machines/m_1/accounts", {
      headers: { ...ORIGIN, "Content-Type": "application/json" },
      rawBody: "{not-json",
      env,
    })
    expect(badJson.status).toBe(400)
    expect(badJson.headers.get("Cache-Control")).toContain("no-store")

    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(null)
    const foreign = await req.human("POST", "/api/community/machines/m_foreign/accounts", {
      headers: ORIGIN,
      body: { requestId: "r1", operation: { type: "list" } },
      env,
    })
    expect(foreign.status).toBe(404)
    expect(foreign.headers.get("Cache-Control")).toContain("no-store")
    expect(q.communityMachine.getMachineByIdForUser).toHaveBeenCalledWith(expect.anything(), "u_owner", "m_foreign")
    expect(wsFetch).not.toHaveBeenCalled()
  })

  it("returns machine-readable 409 MACHINE_OFFLINE, 409 DAEMON_UPDATE_REQUIRED, and 503 ACCOUNTS_UNAVAILABLE with no-store", async () => {
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "m_1", status: "offline" })
    const dbOffline = await directReq.human("POST", "/m_1/accounts", {
      headers: ORIGIN,
      body: { requestId: "r1", operation: { type: "list" } },
    })
    expect(dbOffline.status).toBe(409)
    expect(dbOffline.headers.get("Cache-Control")).toBe("no-store")
    await expect(dbOffline.json()).resolves.toEqual({ error: "MACHINE_OFFLINE", code: "MACHINE_OFFLINE" })

    const wsOffline = await directReq.human("POST", "/m_1/accounts", {
      headers: ORIGIN,
      body: { requestId: "r2", operation: { type: "list" } },
      env: envWithWs(async () => Response.json({ sent: 0, unsupported: 0 })),
    })
    expect(wsOffline.status).toBe(409)
    expect(wsOffline.headers.get("Cache-Control")).toBe("no-store")
    await expect(wsOffline.json()).resolves.toEqual({ error: "MACHINE_OFFLINE", code: "MACHINE_OFFLINE" })

    const legacyDaemon = await directReq.human("POST", "/m_1/accounts", {
      headers: ORIGIN,
      body: { requestId: "r3", operation: { type: "list" } },
      env: envWithWs(async () => Response.json({ sent: 0, unsupported: 1 })),
    })
    expect(legacyDaemon.status).toBe(409)
    expect(legacyDaemon.headers.get("Cache-Control")).toBe("no-store")
    await expect(legacyDaemon.json()).resolves.toEqual({
      error: "DAEMON_UPDATE_REQUIRED",
      code: "DAEMON_UPDATE_REQUIRED",
    })

    const appLegacy = await req.human("POST", "/api/community/machines/m_1/accounts", {
      headers: ORIGIN,
      body: { requestId: "r3b", operation: { type: "list" } },
      env: envWithWs(async () => Response.json({ sent: 0, unsupported: 1 })),
    })
    expect(appLegacy.status).toBe(409)
    expect(appLegacy.headers.get("Cache-Control")).toContain("no-store")
    await expect(appLegacy.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: { code: "idempotency_conflict", message: "DAEMON_UPDATE_REQUIRED" },
    })

    for (const wsFetch of [
      async () => new Response("err", { status: 503 }),
      async () => Response.json({ sent: "1", unsupported: 0 }),
      async () => { throw new Error("network down") },
    ]) {
      const res = await req.human("POST", "/api/community/machines/m_1/accounts", {
        headers: ORIGIN,
        body: { requestId: "r4", operation: { type: "list" } },
        env: envWithWs(wsFetch),
      })
      expect(res.status).toBe(503)
      expect(res.headers.get("Cache-Control")).toContain("no-store")
      await expect(res.json()).resolves.toMatchObject({
        error: { message: "ACCOUNTS_UNAVAILABLE" },
      })
    }
  })

  it("dispatches all 9 operations (incl. login_start re-auth and login_submit_code) with 202, no-store, and zero code logging", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const wsFetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ sent: 1, unsupported: 0 }),
    )
    const env = envWithWs(wsFetch)

    const operations = [
      { type: "list", refreshQuota: true },
      { type: "switch", poolId: "claude", accountId: "acct_1", expectedRevision: 1 },
      { type: "set_policy", poolId: "codex", autoSwitchEnabled: true, switchThresholdPercent: 20, expectedRevision: 1 },
      { type: "reorder", poolId: "agy", accountIds: ["a1", "a2"], expectedRevision: 2 },
      { type: "rename", poolId: "claude", accountId: "acct_1", label: "Work", expectedRevision: 2 },
      { type: "remove", poolId: "claude", accountId: "acct_2", expectedRevision: 3 },
      { type: "login_start", poolId: "claude", accountId: "acct_1", label: "Backup" },
      { type: "login_submit_code", poolId: "claude", flowId: "flow_1", code: "SENSITIVE_OAUTH_CODE_9876" },
      { type: "login_cancel", poolId: "claude", flowId: "flow_1" },
      { type: "login_start", poolId: "devin", label: "Devin Work" },
      { type: "login_submit_code", poolId: "opencode", flowId: "flow_oc", code: "SENSITIVE_OAUTH_CODE_9876" },
    ] as const

    try {
      for (const [index, operation] of operations.entries()) {
        const requestId = `req_${index}`
        const res = await req.human("POST", "/api/community/machines/m_1/accounts", {
          headers: ORIGIN,
          body: { requestId, operation },
          env,
        })
        expect(res.status).toBe(202)
        expect(res.headers.get("Cache-Control")).toContain("no-store")
        await expect(res.json()).resolves.toEqual({ dispatched: true, requestId })

        const [urlArg, initArg] = wsFetch.mock.calls.at(-1)!
        const targetUrl = typeof urlArg === "string" ? urlArg : urlArg instanceof URL ? urlArg.toString() : urlArg.url
        expect(new URL(targetUrl).pathname).toBe("/community-machine/by-id/m_1/accounts")
        expect(JSON.parse(String(initArg?.body))).toEqual({
          type: "accounts:manage",
          requestId,
          operation,
        })
      }

      const allLogs = JSON.stringify([logSpy.mock.calls, warnSpy.mock.calls, errSpy.mock.calls])
      expect(allLogs).not.toContain("SENSITIVE_OAUTH_CODE_9876")
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
