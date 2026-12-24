import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
  WORK_THREAD_HEADER,
} from "@alook/shared"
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
  communityWorkThread: {
    getWorkThreadByChannelId: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import {
  optionalHumanAuth,
  requireCommunityActor,
  requireCookieHumanAuth,
  requireHumanAuth,
} from "./auth"
import { communityResponseMiddleware } from "./community-contract"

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
    .get("/community/dual", requireCommunityActor(), (c) => c.json(c.get("actor")!, 200))
    .post("/community/dual", requireCommunityActor(), (c) => c.json(c.get("actor")!, 200))
    .get(
      "/community/dual-inactive",
      requireCommunityActor({ allowInactiveBot: true }),
      (c) => c.json(c.get("actor")!, 200),
    )
    .get(
      "/community/work-thread-allowed",
      requireCommunityActor({ allowWorkThreadMachine: true }),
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
    q.communityWorkThread.getWorkThreadByChannelId.mockResolvedValue({
      channelId: "wt_1",
      ownerUserId: "owner_1",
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
    await expect(revoked.json()).resolves.toEqual({ error: "runner key revoked or unrecognized" })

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
      await expect(res.json()).resolves.toEqual({ error: "bot not found or inactive" })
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
      await expect(res.json()).resolves.toEqual({ error: "bot binding mismatch" })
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
    await expect(inactiveRejected.json()).resolves.toEqual({ error: "bot binding mismatch" })

    expect(q.user.getUserInternal).not.toHaveBeenCalled()
    expect(q.communityBot.getBotBinding).not.toHaveBeenCalled()
  })

  it("supports inactive bot opt-in and human X-Alook-Bot-Actor delegation", async () => {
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

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({
      id: "bot_owned",
      machineId: "machine_1",
      isActive: false,
    })
    const delegated = await app.request(
      "https://alook.ai/api/community/dual-inactive",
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
    await expect(delegated.json()).resolves.toEqual({
      kind: "bot",
      userId: "bot_owned",
      ownerUserId: "user_1",
      machineId: "machine_1",
      isActive: false,
      delegatedByUserId: "user_1",
    })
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

  it("admits valid Bearer cmk_ on allowWorkThreadMachine routes and enforces scope, headers, contract, and D1 503", async () => {
    const app = buildApp()

    const withBotHeader = await app.request(
      "https://alook.ai/api/community/work-thread-allowed",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1",
        },
      },
      testEnv,
    )
    expect(withBotHeader.status).toBe(403)

    const missingThread = await app.request(
      "https://alook.ai/api/community/work-thread-allowed",
      { headers: { Authorization: "Bearer cmk_valid" } },
      testEnv,
    )
    expect(missingThread.status).toBe(400)

    q.communityMachine.findActiveCredentialByBearer.mockResolvedValueOnce(null)
    const invalidKey = await app.request(
      "https://alook.ai/api/community/work-thread-allowed",
      {
        headers: {
          Authorization: "Bearer cmk_revoked",
          [WORK_THREAD_HEADER]: "wt_1",
        },
      },
      testEnv,
    )
    expect(invalidKey.status).toBe(401)

    q.communityWorkThread.getWorkThreadByChannelId.mockResolvedValueOnce({
      channelId: "wt_1",
      ownerUserId: "owner_1",
      machineId: "machine_other",
    })
    const wrongMachine = await app.request(
      "https://alook.ai/api/community/work-thread-allowed",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
        },
      },
      testEnv,
    )
    expect(wrongMachine.status).toBe(404)

    const badContract = await app.request(
      "https://alook.ai/api/community/work-thread-allowed",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1),
        },
      },
      testEnv,
    )
    expect(badContract.status).toBe(400)

    q.communityMachine.findActiveCredentialByBearer.mockRejectedValueOnce(new Error("d1 blip"))
    const transient503 = await app.request(
      "https://alook.ai/api/community/work-thread-allowed",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
        },
      },
      testEnv,
    )
    expect(transient503.status).toBe(503)
    expect(transient503.headers.get("Retry-After")).toBe("1")

    const ok = await app.request(
      "https://alook.ai/api/community/work-thread-allowed",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
        },
      },
      testEnv,
    )
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toEqual({
      kind: "work_thread_machine",
      userId: "owner_1",
      ownerUserId: "owner_1",
      machineId: "machine_1",
      workThreadId: "wt_1",
    })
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
})
