import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../routes/route-test-helpers"
import { hashAutomationSecret, newAutomationSecret } from "../services/automation-crypto"
import type { ApiEnv, AppEnv } from "../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockAuthenticateAccessCode = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries(
    {
      session: { getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args) },
      communityMachine: { findActiveCredentialByBearer: (...args: unknown[]) => mockFindActiveCredentialByBearer(...args) },
      automation: { authenticateAccessCode: (...args: unknown[]) => mockAuthenticateAccessCode(...args) },
    },
    { preserveD1Retry: true },
  ),
)

import {
  requireAutomationAuth,
  requireAutomationExpiryAuth,
  requireAutomationManagementAuth,
  requireAutomationSetupAuth,
  requireDaemonAuth,
  requirePairingToken,
} from "./auth"
import { communityResponseMiddleware } from "./community-contract"
import { apiErrorHandler } from "./error-handler"

const SECRET = "daemon-automation-auth-secret"
const ACCESS_CODE = "aac_" + "a".repeat(64)
const cookieFor = (token = "tok_human") => makeSignedSessionCookie(SECRET, token)

function makeEnv(wsFetch = vi.fn(async () => Response.json({ allowed: true }))): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

function buildApp() {
  return new Hono<AppEnv>()
    .basePath("/api")
    .onError(apiErrorHandler)
    .use("/community/*", communityResponseMiddleware)
    .post("/community/test/pair", requirePairingToken(), (c) =>
      c.json({ tokenId: c.get("pairingToken")!.rawTokenId }, 200),
    )
    .get("/community/test/daemon", requireDaemonAuth(), (c) => c.json(c.get("daemonAuth")!, 200))
    .post("/community/test/manage", requireAutomationManagementAuth(), (c) =>
      c.json({ userId: c.get("humanAuth")!.userId }, 200),
    )
    .post("/community/test/auto", requireAutomationAuth("bot.create"), async (c) => {
      const auth = c.get("automationAuth")!
      const denied = await auth.beforeCreate()
      if (denied) return denied
      return c.json({ userId: auth.userId }, 201)
    })
    .post("/community/test/setup", requireAutomationSetupAuth(), async (c) => {
      const auth = c.get("automationSetupAuth")!
      for (const perm of ["server.create", "server.invite", "message.send"] as const) {
        const denied = await auth.beforeAction(perm)
        if (denied) return denied
      }
      return c.json({ userId: auth.userId }, 200)
    })
    .post("/community/test/expire", requireAutomationExpiryAuth(), (c) =>
      c.json({ secretHash: c.get("automationExpiryAuth")!.secretHash }, 200),
    )
}

describe("daemon, pairing, and automation auth middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "owner_1",
      email: "owner@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      credentialId: "cred_1",
    })
    mockAuthenticateAccessCode.mockImplementation(
      async (_db: unknown, _hash: string, permission: string) => ({
        codeId: "code_1",
        ownerId: "owner_1",
        permission,
        limit: 16,
        period: "hour",
      }),
    )
  })

  it("validates pairing token prefix and daemon credential revocation", async () => {
    const app = buildApp()
    const env = makeEnv()

    expect(
      (await app.request("https://alook.ai/api/community/test/pair", { method: "POST" }, env))
        .status,
    ).toBe(401)
    expect(
      (
        await app.request(
          "https://alook.ai/api/community/test/pair",
          { method: "POST", headers: { Authorization: "Bearer cmk_wrong" } },
          env,
        )
      ).status,
    ).toBe(401)
    const okPair = await app.request(
      "https://alook.ai/api/community/test/pair",
      { method: "POST", headers: { Authorization: "Bearer cmt_valid" } },
      env,
    )
    expect(okPair.status).toBe(200)
    await expect(okPair.json()).resolves.toEqual({ tokenId: "cmt_valid" })

    expect((await app.request("https://alook.ai/api/community/test/daemon", {}, env)).status).toBe(
      401,
    )
    expect(
      (
        await app.request(
          "https://alook.ai/api/community/test/daemon",
          { headers: { Authorization: "Bearer cmt_wrong" } },
          env,
        )
      ).status,
    ).toBe(401)

    mockFindActiveCredentialByBearer.mockResolvedValueOnce(null)
    expect(
      (
        await app.request(
          "https://alook.ai/api/community/test/daemon",
          { headers: { Authorization: "Bearer cmk_revoked" } },
          env,
        )
      ).status,
    ).toBe(401)

    const okDaemon = await app.request(
      "https://alook.ai/api/community/test/daemon",
      { headers: { Authorization: "Bearer cmk_live" } },
      env,
    )
    expect(okDaemon.status).toBe(200)
    await expect(okDaemon.json()).resolves.toEqual({
      userId: "owner_1",
      machineId: "m_1",
      credentialId: "cred_1",
    })
  })

  it("exhausts real withD1Retry in requireDaemonAuth to return 503 with Retry-After and keeps non-D1 errors as 500", async () => {
    const app = buildApp()
    const env = makeEnv()
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.useFakeTimers()

    try {
      const transientErr = makeD1Error("internal_error", {
        query: 'select "id" from "community_machine_credential" where "credential_hash" = ?',
        params: ["secret-cred-hash-999\nline2"],
        causeMessage: "internal error; reference = e_daemon_503",
      })
      mockFindActiveCredentialByBearer.mockRejectedValue(transientErr)
      const resPromise = app.request(
        "https://alook.ai/api/community/test/daemon",
        { headers: { Authorization: "Bearer cmk_live" } },
        env,
      )
      await vi.runAllTimersAsync()
      const transientRes = await resPromise

      expect(mockFindActiveCredentialByBearer).toHaveBeenCalledTimes(4)
      expect(transientRes.status).toBe(503)
      expect(transientRes.headers.get("Retry-After")).toBe("1")
      await expect(transientRes.json()).resolves.toEqual({
        error: "service temporarily unavailable",
      })
      const warnText = JSON.stringify(warnSpy.mock.calls.map((c) => c[0]))
      expect(warnText).toContain("d1_retry_exhausted")
      expect(warnText).toContain("transient api error")
      expect(warnText).toContain("internal error; reference = e_daemon_503")
      expect(warnText).not.toContain("params:")
      expect(warnText).not.toContain("secret-cred-hash-999")

      mockFindActiveCredentialByBearer.mockReset()
      mockFindActiveCredentialByBearer.mockRejectedValueOnce(new Error("unexpected bug"))
      const bugRes = await app.request(
        "https://alook.ai/api/community/test/daemon",
        { headers: { Authorization: "Bearer cmk_live" } },
        env,
      )
      expect(bugRes.status).toBe(500)
      expect(bugRes.headers.get("Retry-After")).toBeNull()
      expect(errorSpy).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("refuses any Authorization header on access-code management before bot-actor 403 or session lookup", async () => {
    const app = buildApp()
    const env = makeEnv()

    const withBearerAndBot = await app.request(
      "https://alook.ai/api/community/test/manage",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ACCESS_CODE}`,
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1",
          Cookie: cookieFor(),
        },
      },
      env,
    )
    expect(withBearerAndBot.status).toBe(401)
    await expect(withBearerAndBot.json()).resolves.toEqual({
      error: "Sign in to manage access codes",
      code: "session_required",
    })
    expect(mockGetSessionWithUserByToken).not.toHaveBeenCalled()

    const botHeaderOnly = await app.request(
      "https://alook.ai/api/community/test/manage",
      {
        method: "POST",
        headers: {
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1",
          Cookie: cookieFor(),
        },
      },
      env,
    )
    expect(botHeaderOnly.status).toBe(403)
    expect(mockGetSessionWithUserByToken).not.toHaveBeenCalled()

    const okManage = await app.request(
      "https://alook.ai/api/community/test/manage",
      {
        method: "POST",
        headers: {
          Cookie: cookieFor(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      env,
    )
    expect(okManage.status).toBe(200)
    await expect(okManage.json()).resolves.toEqual({ userId: "owner_1" })
  })

  it("enforces fail-closed automation permissions, rate limiting with Retry-After, setup grants, and expiry", async () => {
    const app = buildApp()
    const wsFetch = vi.fn(async () => Response.json({ allowed: true }))
    const env = makeEnv(wsFetch)

    for (const token of ["", "aac_bad", "crk_bot", "cmk_daemon", "al_old"]) {
      const res = await app.request(
        "https://alook.ai/api/community/test/auto",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, Cookie: cookieFor() },
        },
        env,
      )
      expect(res.status).toBe(401)
    }
    expect(mockAuthenticateAccessCode).not.toHaveBeenCalled()

    const okAuto = await app.request(
      "https://alook.ai/api/community/test/auto",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(okAuto.status).toBe(201)
    expect(mockAuthenticateAccessCode).toHaveBeenCalledWith(
      { kind: "primary-db" },
      await hashAutomationSecret(ACCESS_CODE),
      "bot.create",
    )

    wsFetch.mockResolvedValueOnce(Response.json({ allowed: false, retryAfterSec: 12.2 }))
    const limited = await app.request(
      "https://alook.ai/api/community/test/auto",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(limited.status).toBe(429)
    expect(limited.headers.get("Retry-After")).toBe("13")

    const cancelSpy = vi.fn()
    wsFetch.mockResolvedValueOnce({
      ok: false,
      status: 503,
      body: { cancel: cancelSpy },
    } as unknown as Response)
    const unavailable = await app.request(
      "https://alook.ai/api/community/test/auto",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(unavailable.status).toBe(503)
    expect(cancelSpy).toHaveBeenCalledOnce()

    mockAuthenticateAccessCode.mockRejectedValueOnce(new Error("d1 down"))
    const dbDownAuto = await app.request(
      "https://alook.ai/api/community/test/auto",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(dbDownAuto.status).toBe(503)
    expect(dbDownAuto.headers.get("Retry-After")).toBe("1")

    mockAuthenticateAccessCode.mockImplementationOnce(async () => ({
      codeId: "code_1",
      ownerId: "owner_1",
      limit: 65,
      period: "hour",
    }))
    const badPolicy = await app.request(
      "https://alook.ai/api/community/test/auto",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(badPolicy.status).toBe(503)

    const okSetup = await app.request(
      "https://alook.ai/api/community/test/setup",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(okSetup.status).toBe(200)

    mockAuthenticateAccessCode.mockImplementation(
      async (_db: unknown, _hash: string, permission: string) =>
        permission === "message.send"
          ? null
          : { codeId: "code_1", ownerId: "owner_1", permission, limit: 2, period: "hour" },
    )
    const missingGrant = await app.request(
      "https://alook.ai/api/community/test/setup",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(missingGrant.status).toBe(401)

    const generated = newAutomationSecret()
    expect(generated).toMatch(/^aac_[a-f0-9]{64}$/)
    const okExpire = await app.request(
      "https://alook.ai/api/community/test/expire",
      { method: "POST", headers: { Authorization: `Bearer ${generated}` } },
      env,
    )
    expect(okExpire.status).toBe(200)
    await expect(okExpire.json()).resolves.toEqual({
      secretHash: await hashAutomationSecret(generated),
    })
  })
})
