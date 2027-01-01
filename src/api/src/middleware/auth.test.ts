import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { Hono } from "hono"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeMockDbServices, mockSharedDbQueries } from "../routes/route-test-helpers"
import {
  API_SESSION_ACCOUNT_HEADER,
  API_SESSION_ACCOUNT_MISMATCH_HEADER,
} from "../services/session-auth"
import type { ApiEnv, AppEnv } from "../types"

vi.mock("../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
    deleteSessionById: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    findActiveCredentialByBearer: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
  },
  automation: {
    authenticateSdkAccessCode: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import {
  optionalHumanAuth,
  requireAutomationManagementAuth,
  requireCommunityActor,
  requireCookieHumanAuth,
  requireHumanAuth,
} from "./auth"
import { communityResponseMiddleware } from "./community-contract"
import { requireBotActor } from "../routes/route-helpers"

const SECRET = "auth-middleware-test-secret"
const testEnv = {
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: SECRET,
} as ApiEnv

function cookieFor(token: string): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function buildApp() {
  return new Hono<AppEnv>()
    .basePath("/api")
    .use("/community/*", communityResponseMiddleware)
    .get("/community/human-only", requireHumanAuth(), (c) => c.json(c.get("humanAuth")!, 200))
    .post("/community/human-only", requireHumanAuth(), (c) => c.json(c.get("humanAuth")!, 200))
    .get("/community/dual", requireCommunityActor(), (c) => c.json(c.get("actor")!, 200))
    .post("/community/dual", requireCommunityActor(), (c) => c.json(c.get("actor")!, 200))
    .get("/community/channels/c1/messages", requireCommunityActor(), (c) => c.json(c.get("actor")!, 200))
    .post("/community/channels/c1/messages", requireCommunityActor(), (c) => c.json(c.get("actor")!, 200))
    .post("/community/messages/batch", requireHumanAuth(), (c) => c.json(c.get("humanAuth")!, 200))
    .post("/community/platform/user-feedback", requireCommunityActor(), (c) => c.json(c.get("actor")!, 200))
    .get(
      "/community/servers/channels",
      requireCommunityActor({ allowInactiveBot: true, allowDelegatedHuman: true }),
      (c) => c.json(c.get("actor")!, 200),
    )
    .get("/community/automation/access-codes", requireAutomationManagementAuth(), (c) =>
      c.json(c.get("humanAuth")!, 200),
    )
    .get(
      "/community/dual-inactive",
      requireCommunityActor({ allowInactiveBot: true }),
      (c) => c.json(c.get("actor")!, 200),
    )
    .get(
      "/community/dual-delegated",
      requireCommunityActor({ allowInactiveBot: true, allowDelegatedHuman: true }),
      (c) => c.json(c.get("actor")!, 200),
    )
    .post("/community/cookie-human", requireCookieHumanAuth(), (c) =>
      c.json(c.get("humanAuth")!, 200),
    )
    .get("/community/optional", optionalHumanAuth(), (c) =>
      c.json({ userId: c.get("humanAuth")?.userId ?? null }, 200),
    )
}

const VALID_CONTRACT = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

describe("Hono community auth middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "user_1",
      email: "alice@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "machine_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "machine_1", isActive: true },
    })
    q.communityMachine.findActiveCredentialByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "machine_1",
    })
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "machine_1", isActive: true })
  })

  it("enforces human-only auth, contract header, Bearer al_ rejection, bot-actor rejection, and account mismatch", async () => {
    const app = buildApp()

    const botHeader = await app.request(
      "https://alook.ai/api/community/human-only",
      { headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" } },
      testEnv,
    )
    expect(botHeader.status).toBe(403)
    expect(q.session.getSessionWithUserByToken).not.toHaveBeenCalled()

    const bearerAl = await app.request(
      "https://alook.ai/api/community/human-only",
      { headers: { Authorization: "Bearer al_legacy" } },
      testEnv,
    )
    expect(bearerAl.status).toBe(401)

    const missingContract = await app.request(
      "https://alook.ai/api/community/human-only",
      { headers: { Cookie: cookieFor("tok_1") } },
      testEnv,
    )
    expect(missingContract.status).toBe(400)
    await expect(missingContract.json()).resolves.toEqual({
      error: "unsupported community contract",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    })

    const mismatch = await app.request(
      "https://alook.ai/api/community/human-only",
      {
        headers: {
          ...VALID_CONTRACT,
          Cookie: cookieFor("tok_1"),
          [API_SESSION_ACCOUNT_HEADER]: "user_other",
        },
      },
      testEnv,
    )
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get(API_SESSION_ACCOUNT_MISMATCH_HEADER)).toBe("1")

    const ok = await app.request(
      "https://alook.ai/api/community/human-only",
      { headers: { ...VALID_CONTRACT, Cookie: cookieFor("tok_1") } },
      testEnv,
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(ok.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    await expect(ok.json()).resolves.toEqual({
      userId: "user_1",
      email: "alice@example.test",
      user: { isBot: false },
    })
  })

  it("clears cookies when an invalid bot or deleted session reaches human auth", async () => {
    const app = buildApp()
    q.session.getSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_del",
      userId: "user_del",
      email: "del@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: "2026-01-01T00:00:00.000Z",
    })

    const res = await app.request(
      "https://alook.ai/api/community/human-only",
      { headers: { ...VALID_CONTRACT, Cookie: cookieFor("tok_del") } },
      testEnv,
    )
    expect(res.status).toBe(401)
    expect(res.headers.getSetCookie().join(";")).toContain("better-auth.session_token=")
    expect(q.session.deleteSessionById).toHaveBeenCalledOnce()
  })

  it("admits Bearer crk_ bot actors without contract header, rejects wrong contract version and bot delegation, and preserves D1 503", async () => {
    const app = buildApp()

    const okNoContract = await app.request(
      "https://alook.ai/api/community/dual",
      { headers: { Authorization: "Bearer crk_valid" } },
      testEnv,
    )
    expect(okNoContract.status).toBe(200)
    await expect(okNoContract.json()).resolves.toEqual({
      kind: "bot",
      userId: "bot_1",
      ownerUserId: "owner_1",
      machineId: "machine_1",
      isActive: true,
    })

    const badContract = await app.request(
      "https://alook.ai/api/community/dual",
      {
        headers: {
          Authorization: "Bearer crk_valid",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1),
        },
      },
      testEnv,
    )
    expect(badContract.status).toBe(400)

    const crkWithBotHeader = await app.request(
      "https://alook.ai/api/community/dual",
      {
        headers: {
          Authorization: "Bearer crk_valid",
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot_2",
        },
      },
      testEnv,
    )
    expect(crkWithBotHeader.status).toBe(403)

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      q.communityMachine.findActiveAgentRunnerKeyByBearer.mockRejectedValueOnce(
        makeD1Error("internal_error", {
          query: 'select "id" from "agent_runner_key" where "key_hash" = ?',
          params: ["secret-runner-hash"],
          causeMessage: "d1 blip",
        }),
      )
      const transient503 = await app.request(
        "https://alook.ai/api/community/dual",
        { headers: { Authorization: "Bearer crk_valid" } },
        testEnv,
      )
      expect(transient503.status).toBe(503)
      expect(transient503.headers.get("Retry-After")).toBe("1")
      const botWarn = warnSpy.mock.calls[0]?.[0] as { err: { cause?: string } }
      expect(botWarn.err.cause).toBe("d1 blip")
      expect(JSON.stringify(botWarn)).not.toContain("secret-runner-hash")
    } finally {
      warnSpy.mockRestore()
    }

    q.session.getSessionWithUserByToken.mockRejectedValueOnce(new Error("session d1 blip"))
    const session503 = await app.request(
      "https://alook.ai/api/community/human-only",
      { headers: { Cookie: cookieFor("tok_503"), ...VALID_CONTRACT } },
      testEnv,
    )
    expect(session503.status).toBe(503)
    expect(session503.headers.get("Retry-After")).toBe("1")
  })

  it("resolves Bearer crk_ in strictly 1 D1 query without calling getUserInternal or getBotBinding and enforces joined failure cases", async () => {
    const app = buildApp()

    const ok = await app.request(
      "https://alook.ai/api/community/dual",
      { headers: { Authorization: "Bearer crk_valid" } },
      testEnv,
    )
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual({
      kind: "bot",
      userId: "bot_1",
      ownerUserId: "owner_1",
      machineId: "machine_1",
      isActive: true,
    })
    expect(q.communityMachine.findActiveAgentRunnerKeyByBearer).toHaveBeenCalledTimes(1)
    expect(q.user.getUserInternal).not.toHaveBeenCalled()
    expect(q.communityBot.getBotBinding).not.toHaveBeenCalled()

    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(null)
    const revoked = await app.request(
      "https://alook.ai/api/community/dual",
      { headers: { Authorization: "Bearer crk_revoked" } },
      testEnv,
    )
    expect(revoked.status).toBe(401)
    await expect(revoked.json()).resolves.toEqual({
      error: "runner key revoked or unrecognized",
      code: "runner_key_invalid",
    })

    for (const botUser of [null, { isBot: false, deletedAt: null }, { isBot: true, deletedAt: "2026-12-01T00:00:00.000Z" }]) {
      q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce({
        userId: "owner_1",
        machineId: "machine_1",
        agentId: "bot_1",
        botUser,
        binding: null,
      })
      const res = await app.request(
        "https://alook.ai/api/community/dual-inactive",
        { headers: { Authorization: "Bearer crk_bad_bot" } },
        testEnv,
      )
      expect(res.status).toBe(401)
      await expect(res.json()).resolves.toEqual({
        error: "bot not found or inactive",
        code: "bot_auth_inactive",
      })
    }

    for (const binding of [null, { machineId: "machine_other", isActive: true }]) {
      q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce({
        userId: "owner_1",
        machineId: "machine_1",
        agentId: "bot_1",
        botUser: { isBot: true, deletedAt: null },
        binding,
      })
      const res = await app.request(
        "https://alook.ai/api/community/dual-inactive",
        { headers: { Authorization: "Bearer crk_bad_binding" } },
        testEnv,
      )
      expect(res.status).toBe(401)
      await expect(res.json()).resolves.toEqual({
        error: "bot binding mismatch",
        code: "bot_binding_mismatch",
      })
    }

    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce({
      userId: "owner_1",
      machineId: "machine_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "machine_1", isActive: false },
    })
    const inactiveRejected = await app.request(
      "https://alook.ai/api/community/dual",
      { headers: { Authorization: "Bearer crk_inactive" } },
      testEnv,
    )
    expect(inactiveRejected.status).toBe(401)
    await expect(inactiveRejected.json()).resolves.toEqual({
      error: "bot binding mismatch",
      code: "bot_binding_mismatch",
    })

    expect(q.user.getUserInternal).not.toHaveBeenCalled()
    expect(q.communityBot.getBotBinding).not.toHaveBeenCalled()
  })

  it("supports inactive bot opt-in, defaults delegated X-Alook-Bot-Id to 403, and requires allowDelegatedHuman opt-in", async () => {
    const app = buildApp()
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "machine_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "machine_1", isActive: false },
    })

    const rejectedInactive = await app.request(
      "https://alook.ai/api/community/dual",
      { headers: { Authorization: "Bearer crk_valid" } },
      testEnv,
    )
    expect(rejectedInactive.status).toBe(401)

    const allowedInactive = await app.request(
      "https://alook.ai/api/community/dual-inactive",
      { headers: { Authorization: "Bearer crk_valid" } },
      testEnv,
    )
    expect(allowedInactive.status).toBe(200)
    await expect(allowedInactive.json()).resolves.toMatchObject({
      kind: "bot",
      userId: "bot_1",
      isActive: false,
    })

    for (const path of ["/api/community/dual", "/api/community/dual-inactive"]) {
      const deniedRaw = await app.request(
        `https://alook.ai${path}`,
        {
          headers: {
            Cookie: cookieFor("tok_1"),
            [COMMUNITY_BOT_ACTOR_HEADER]: "bot_owned",
          },
        },
        testEnv,
      )
      expect(deniedRaw.status).toBe(403)
      expect(deniedRaw.headers.get("Vary")).toContain(COMMUNITY_BOT_ACTOR_HEADER)
      await expect(deniedRaw.json()).resolves.toEqual({
        error: "delegated bot actor is not allowed on this route",
        code: "DELEGATED_BOT_FORBIDDEN",
      })

      const deniedDelegated = await app.request(
        `https://alook.ai${path}`,
        {
          headers: {
            ...VALID_CONTRACT,
            Cookie: cookieFor("tok_1"),
            [COMMUNITY_BOT_ACTOR_HEADER]: "bot_owned",
          },
        },
        testEnv,
      )
      expect(deniedDelegated.status).toBe(403)
      expect(deniedDelegated.headers.get("Vary")).toContain(COMMUNITY_BOT_ACTOR_HEADER)
      await expect(deniedDelegated.json()).resolves.toMatchObject({
        error: {
          code: "not_allowed",
          message: "delegated bot actor is not allowed on this route",
        },
      })
    }
    expect(q.communityBot.getBotOwnedBy).not.toHaveBeenCalled()

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({
      id: "bot_owned",
      machineId: "machine_1",
      isActive: false,
    })
    const delegated = await app.request(
      "https://alook.ai/api/community/dual-delegated",
      {
        headers: {
          ...VALID_CONTRACT,
          Cookie: cookieFor("tok_1"),
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot_owned",
        },
      },
      testEnv,
    )
    expect(delegated.status).toBe(200)
    const delegatedActor = (await delegated.json()) as {
      kind: "bot"
      userId: string
      ownerUserId: string
      machineId: string
      isActive: boolean
      delegatedByUserId: string
    }
    expect(delegatedActor).toEqual({
      kind: "bot",
      userId: "bot_owned",
      ownerUserId: "user_1",
      machineId: "machine_1",
      isActive: false,
      delegatedByUserId: "user_1",
    })

    const gate = requireBotActor(delegatedActor)
    expect(gate.ok).toBe(false)
    if (!gate.ok) {
      expect(gate.response.status).toBe(403)
    }
  })

  it("fails closed on Bearer cmk_ for default GET/POST routes and human-only routes even with a valid session cookie", async () => {
    const app = buildApp()

    const invalidWriteProbeWithCookie = await app.request(
      "https://alook.ai/api/community/dual",
      {
        method: "POST",
        headers: {
          ...VALID_CONTRACT,
          Authorization: "Bearer cmk_invalid_probe",
          Cookie: cookieFor("tok_1"),
        },
      },
      testEnv,
    )
    expect(invalidWriteProbeWithCookie.status).toBe(403)
    expect(q.session.getSessionWithUserByToken).not.toHaveBeenCalled()
    expect(q.communityMachine.findActiveCredentialByBearer).not.toHaveBeenCalled()

    const humanOnlyWithCmkAndCookie = await app.request(
      "https://alook.ai/api/community/human-only",
      {
        headers: {
          ...VALID_CONTRACT,
          Authorization: "Bearer cmk_valid",
          Cookie: cookieFor("tok_1"),
        },
      },
      testEnv,
    )
    expect(humanOnlyWithCmkAndCookie.status).toBe(403)
    expect(q.session.getSessionWithUserByToken).not.toHaveBeenCalled()

    const validCmkOnDefaultWrite = await app.request(
      "https://alook.ai/api/community/dual",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
        },
      },
      testEnv,
    )
    expect(validCmkOnDefaultWrite.status).toBe(403)

    const validCmkOnDefaultGet = await app.request(
      "https://alook.ai/api/community/dual",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
        },
      },
      testEnv,
    )
    expect(validCmkOnDefaultGet.status).toBe(403)
    expect(q.communityMachine.findActiveCredentialByBearer).not.toHaveBeenCalled()
  })

  it("unconditionally fails closed with 403 for Bearer cmk_ across requireHumanAuth and requireCommunityActor routes without querying DB", async () => {
    const app = buildApp()
    for (const [method, path, headers] of [
      ["GET", "/api/community/human-only", { Authorization: "Bearer cmk_valid" }],
      ["GET", "/api/community/dual", { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1" }],
      ["POST", "/api/community/dual", { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1" }],
      ["GET", "/api/community/dual-inactive", { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1", [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" }],
    ] as const) {
      const res = await app.request(`https://alook.ai${path}`, { method, headers }, testEnv)
      expect(res.status).toBe(403)
    }
    expect(q.communityMachine.findActiveCredentialByBearer).not.toHaveBeenCalled()
  })

  it("enforces requireCookieHumanAuth CSRF, no Authorization, live session, and invalid cookie clear", async () => {
    const app = buildApp()

    const crossOrigin = await app.request(
      "https://alook.ai/api/community/cookie-human",
      {
        method: "POST",
        headers: { Origin: "https://evil.example", Cookie: cookieFor("tok_1"), ...VALID_CONTRACT },
      },
      testEnv,
    )
    expect(crossOrigin.status).toBe(403)

    const withAuthHeader = await app.request(
      "https://alook.ai/api/community/cookie-human",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Authorization: "Bearer something",
          Cookie: cookieFor("tok_1"),
          ...VALID_CONTRACT,
        },
      },
      testEnv,
    )
    expect(withAuthHeader.status).toBe(401)

    const okRes = await app.request(
      "https://alook.ai/api/community/cookie-human",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: cookieFor("tok_1"),
          ...VALID_CONTRACT,
        },
      },
      testEnv,
    )
    expect(okRes.status).toBe(200)

    q.session.getSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_del",
      userId: "user_1",
      email: "alice@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: "2026-12-01T00:00:00.000Z",
    })
    const deletedRes = await app.request(
      "https://alook.ai/api/community/cookie-human",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: cookieFor("tok_1"),
          ...VALID_CONTRACT,
        },
      },
      testEnv,
    )
    expect(deletedRes.status).toBe(401)
    expect(deletedRes.headers.getSetCookie().length).toBeGreaterThanOrEqual(4)
  })

  it("allows anonymous and authenticated callers through optionalHumanAuth while clearing invalid sessions", async () => {
    const app = buildApp()

    const anon = await app.request(
      "https://alook.ai/api/community/optional",
      { headers: VALID_CONTRACT },
      testEnv,
    )
    expect(anon.status).toBe(200)
    await expect(anon.json()).resolves.toEqual({ userId: null })

    const signedIn = await app.request(
      "https://alook.ai/api/community/optional",
      { headers: { Cookie: cookieFor("tok_1"), ...VALID_CONTRACT } },
      testEnv,
    )
    expect(signedIn.status).toBe(200)
    await expect(signedIn.json()).resolves.toEqual({ userId: "user_1" })

    q.session.getSessionWithUserByToken.mockResolvedValueOnce({
      sessionId: "sess_bot",
      userId: "bot_1",
      email: "bot@bots.local",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: true,
      deletedAt: null,
    })
    const invalidDegraded = await app.request(
      "https://alook.ai/api/community/optional",
      { headers: { Cookie: cookieFor("tok_bot"), ...VALID_CONTRACT } },
      testEnv,
    )
    expect(invalidDegraded.status).toBe(200)
    await expect(invalidDegraded.json()).resolves.toEqual({ userId: null })
    expect(invalidDegraded.headers.getSetCookie().length).toBeGreaterThanOrEqual(4)
  })

  const VALID_SDK_CODE = `aac_${"a".repeat(64)}`
  const sdkAccess = (overrides: { codeId?: string; canRead?: boolean; canWrite?: boolean } = {}) => ({
    codeId: overrides.codeId ?? "code_ro",
    userId: "user_1",
    email: "alice@example.test",
    name: "Alice",
    discriminator: "0001",
    expiresAt: null,
    canRead: overrides.canRead ?? true,
    canWrite: overrides.canWrite ?? false,
  })
  const makeSdkEnv = (rateLimitMock = vi.fn(async () => Response.json({ allowed: true }))) => ({
    ...testEnv,
    WS_DO_WORKER: { fetch: rateLimitMock } as unknown as Fetcher,
  }) as ApiEnv

  it("rejects malformed/trailing/non-SDK Authorization without Cookie fallback and sets no-store/Vary on SDK errors", async () => {
    const app = buildApp()
    const rateLimitMock = vi.fn(async () => Response.json({ allowed: true }))
    const sdkEnv = makeSdkEnv(rateLimitMock)
    const authHeaders = { Authorization: `Bearer ${VALID_SDK_CODE}`, ...VALID_CONTRACT }
    const msgUrl = "https://alook.ai/api/community/channels/c1/messages"

    for (const badAuth of ["Bearer aac_short", `Bearer ${VALID_SDK_CODE} extra`, "Bearer AAC_uppercase", "Basic dXNlcjpwYXNz"]) {
      const res = await app.request(
        msgUrl,
        { headers: { Authorization: badAuth, Cookie: cookieFor("tok_1"), ...VALID_CONTRACT } },
        sdkEnv,
      )
      expect(res.status).toBe(401)
      expect(res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
      expect(res.headers.get("Vary")).toContain("Authorization")
    }
    expect(q.session.getSessionWithUserByToken).not.toHaveBeenCalled()

    q.automation.authenticateSdkAccessCode.mockResolvedValueOnce(null)
    const unknown = await app.request(msgUrl, { headers: authHeaders }, sdkEnv)
    expect(unknown.status).toBe(401)
    expect(unknown.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")

    q.automation.authenticateSdkAccessCode.mockRejectedValueOnce(makeD1Error())
    const dbErr = await app.request(msgUrl, { headers: authHeaders }, sdkEnv)
    expect(dbErr.status).toBe(503)
    expect(dbErr.headers.get("Retry-After")).toBe("1")

    q.automation.authenticateSdkAccessCode.mockResolvedValue(sdkAccess())
    const mismatch = await app.request(
      msgUrl,
      { headers: { ...authHeaders, [API_SESSION_ACCOUNT_HEADER]: "other_user" } },
      sdkEnv,
    )
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get(API_SESSION_ACCOUNT_MISMATCH_HEADER)).toBe("1")

    rateLimitMock.mockResolvedValueOnce(Response.json({ allowed: false, retryAfterSec: 17 }))
    const limited = await app.request(msgUrl, { headers: authHeaders }, sdkEnv)
    expect(limited.status).toBe(429)
    expect(limited.headers.get("Retry-After")).toBe("17")
  })

  it("enforces sdk.read (incl. read-only batch POST), sdk.write, fail-closed unlisted routes, and blocks X-Alook-Bot-Id", async () => {
    const app = buildApp()
    const sdkEnv = makeSdkEnv()
    const authHeaders = { Authorization: `Bearer ${VALID_SDK_CODE}`, ...VALID_CONTRACT }
    const call = (method: string, path: string, extra?: Record<string, string>) =>
      app.request(`https://alook.ai${path}`, { method, headers: { ...authHeaders, ...extra } }, sdkEnv)

    q.automation.authenticateSdkAccessCode.mockResolvedValue(sdkAccess({ codeId: "code_ro", canRead: true, canWrite: false }))
    const readOk = await call("GET", "/api/community/channels/c1/messages")
    expect(readOk.status).toBe(200)
    await expect(readOk.json()).resolves.toMatchObject({ kind: "human", userId: "user_1", isSdk: true })
    expect((await call("POST", "/api/community/messages/batch")).status).toBe(200)
    expect((await call("POST", "/api/community/channels/c1/messages")).status).toBe(403)

    q.automation.authenticateSdkAccessCode.mockResolvedValue(sdkAccess({ codeId: "code_rw", canRead: true, canWrite: true }))
    expect((await call("POST", "/api/community/channels/c1/messages")).status).toBe(200)
    expect((await call("POST", "/api/community/platform/user-feedback")).status).toBe(403)
    expect((await call("GET", "/api/community/human-only")).status).toBe(403)
    expect((await call("GET", "/api/community/servers/channels", { [COMMUNITY_BOT_ACTOR_HEADER]: "bot_owned" })).status).toBe(403)
    expect((await call("POST", "/api/community/cookie-human", { Origin: "https://alook.ai" })).status).toBe(401)
    expect((await call("GET", "/api/community/automation/access-codes")).status).toBe(401)

    const optBot = await app.request(
      "https://alook.ai/api/community/optional",
      { headers: { ...VALID_CONTRACT, [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" } },
      sdkEnv,
    )
    expect(optBot.status).toBe(403)
    await expect(optBot.json()).resolves.toMatchObject({ error: { domainCode: "bot_selection_unsupported" } })
  })
})
