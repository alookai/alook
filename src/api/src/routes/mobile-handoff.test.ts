import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_BOT_ACTOR_HEADER } from "@alook/shared"
import { queries } from "@alook/shared/db"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  buildOwnerSigningInput,
  bytesToBase64Url,
  computeOwnerKeyId,
  type OwnerCertAllowedScopes,
  type OwnerDeviceCert,
} from "@alook/shared/owner-auth"
import { createBudgetedD1 } from "../../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "../types"
import { pkceChallenge } from "../services/native-oauth"
import { makeHumanSession, makeSignedSessionCookie } from "./route-test-helpers"

const migrationSql = readFileSync(
  resolve(import.meta.dirname, "../../../web/migrations/0182_mobile_signin_handoff.sql"),
  "utf8",
)

const mockGetAuth = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockGetSessionWithUserByToken = vi.fn()

vi.mock("../services/better-auth", async () => {
  const actual = await vi.importActual<typeof import("../services/better-auth")>(
    "../services/better-auth",
  )
  return { ...actual, getAuth: (...args: unknown[]) => mockGetAuth(...args) }
})
vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
    },
  }
})

import { app } from "../app"

const SECRET = "mobile-handoff-integration-secret-0123456789"
const BASE_URL = "https://alook.ai"
const VERIFIER = "v".repeat(43)
const WRONG_VERIFIER = "w".repeat(43)

let activeSqlite: DatabaseSync
let testEnv: ApiEnv

function desktopHeaders(token = "desktop_tok", extra: Record<string, string> = {}) {
  return {
    "Content-Type": "application/json",
    Origin: BASE_URL,
    Cookie: makeSignedSessionCookie(SECRET, token),
    ...extra,
  }
}

function sameOriginHeaders(extra: Record<string, string> = {}) {
  return {
    "Content-Type": "application/json",
    Origin: BASE_URL,
    ...extra,
  }
}

async function postHandoff(
  path: string,
  body?: unknown,
  headers: Record<string, string> = sameOriginHeaders(),
  env: ApiEnv = testEnv,
) {
  return app.request(
    `${BASE_URL}/api/auth/mobile-handoff/${path}`,
    {
      method: "POST",
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    env,
  )
}

function assertNoStoreHeaders(res: Response) {
  expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0")
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer")
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
}

describe("POST /api/auth/mobile-handoff/* routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    activeSqlite = new DatabaseSync(":memory:")
    activeSqlite.exec(migrationSql)
    const { d1 } = createBudgetedD1(activeSqlite)
    testEnv = {
      DB: d1,
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: BASE_URL,
    } as ApiEnv
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "human_1" }))
  })

  afterEach(() => {
    vi.useRealTimers()
    activeSqlite.close()
  })

  it("completes QR happy path with +30s confirm grace, zero plaintext in D1, and single-use replay block", async () => {
    vi.useFakeTimers()
    const start = 1_790_000_000_000
    vi.setSystemTime(start)

    const ottSecret = "ott_real_single_use_secret_token_0123456789"
    const verifyHeaders = new Headers()
    verifyHeaders.append(
      "Set-Cookie",
      "__Secure-better-auth.session_token=mobile_sess.sig; Path=/; HttpOnly; Secure; SameSite=Lax",
    )
    mockGetAuth.mockReturnValue({
      api: {
        generateOneTimeToken: vi.fn(async () => ({
          response: { token: ottSecret },
          headers: new Headers(),
        })),
        verifyOneTimeToken: vi.fn(async () => ({
          response: { user: { id: "human_1" } },
          headers: verifyHeaders,
        })),
      },
    })

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const createRes = await postHandoff("create", undefined, desktopHeaders())
      expect(createRes.status).toBe(200)
      assertNoStoreHeaders(createRes)
      const created = (await createRes.json()) as {
        sessionId: string
        qrUrl: string
        code: string
        expiresAt: number
        ttlMs: number
      }
      expect(created.ttlMs).toBe(60_000)
      expect(created.code).toMatch(/^\d{6}$/)
      expect(created.qrUrl).toMatch(/^https:\/\/alook\.ai\/sign-in\/mobile#t=[A-Za-z0-9_-]{43}$/)
      const qrToken = created.qrUrl.split("#t=")[1]!

      const rowAfterCreate = activeSqlite
        .prepare("SELECT * FROM mobile_signin_handoff WHERE id = ?")
        .get(created.sessionId) as Record<string, unknown>
      expect(JSON.stringify(rowAfterCreate)).not.toContain(qrToken)
      expect(JSON.stringify(rowAfterCreate)).not.toContain(created.code)

      vi.setSystemTime(start + 55_000)
      const challenge = await pkceChallenge(VERIFIER)
      const claimRes = await postHandoff(
        "claim",
        { qrToken, claimChallenge: challenge },
        sameOriginHeaders({
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15",
          "cf-connecting-ip": "203.0.113.55",
        }),
      )
      expect(claimRes.status).toBe(200)
      assertNoStoreHeaders(claimRes)
      const claimed = (await claimRes.json()) as { claimId: string; status: string; expiresAt: number }
      expect(claimed).toEqual({
        claimId: created.sessionId,
        status: "scanned",
        expiresAt: start + 85_000,
      })

      const statusRes = await postHandoff("status", { sessionId: created.sessionId }, desktopHeaders())
      expect(statusRes.status).toBe(200)
      assertNoStoreHeaders(statusRes)
      await expect(statusRes.json()).resolves.toEqual({
        status: "scanned",
        deviceHint: "iPhone",
        expiresAt: start + 60_000,
        confirmExpiresAt: start + 85_000,
      })

      const waitRes = await postHandoff("exchange", {
        claimId: claimed.claimId,
        claimVerifier: VERIFIER,
      })
      expect(waitRes.status).toBe(200)
      await expect(waitRes.json()).resolves.toEqual({
        status: "waiting_approval",
        expiresAt: start + 85_000,
      })

      vi.setSystemTime(start + 70_000)
      const approveRes = await postHandoff(
        "decision",
        { sessionId: created.sessionId, action: "approve" },
        desktopHeaders(),
      )
      expect(approveRes.status).toBe(200)
      assertNoStoreHeaders(approveRes)

      const rowApproved = activeSqlite
        .prepare("SELECT ott_ciphertext, ott_hash FROM mobile_signin_handoff WHERE id = ?")
        .get(created.sessionId) as { ott_ciphertext: string; ott_hash: string }
      expect(rowApproved.ott_ciphertext).toMatch(/^v1\./)
      expect(rowApproved.ott_ciphertext).not.toContain(ottSecret)
      expect(rowApproved.ott_hash).toMatch(/^[0-9a-f]{64}$/)

      const exchangeRes = await postHandoff("exchange", {
        claimId: claimed.claimId,
        claimVerifier: VERIFIER,
      })
      expect(exchangeRes.status).toBe(200)
      assertNoStoreHeaders(exchangeRes)
      expect(exchangeRes.headers.getSetCookie()).toEqual([
        "__Secure-better-auth.session_token=mobile_sess.sig; Path=/; HttpOnly; Secure; SameSite=Lax",
      ])
      await expect(exchangeRes.json()).resolves.toEqual({
        status: "authenticated",
        redirectPath: "/c/me",
        userId: "human_1",
      })

      const rowConsumed = activeSqlite
        .prepare("SELECT status, ott_ciphertext FROM mobile_signin_handoff WHERE id = ?")
        .get(created.sessionId) as { status: string; ott_ciphertext: string | null }
      expect(rowConsumed).toEqual({ status: "consumed", ott_ciphertext: null })

      const replayRes = await postHandoff("exchange", {
        claimId: claimed.claimId,
        claimVerifier: VERIFIER,
      })
      expect(replayRes.status).toBe(400)

      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ].join(" ")
      expect(allLogs).not.toContain(qrToken)
      expect(allLogs).not.toContain(created.code)
      expect(allLogs).not.toContain(ottSecret)
      expect(allLogs).not.toContain(VERIFIER)
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it("completes 6-digit code happy path and rejects expired 60s scan and expired confirm", async () => {
    vi.useFakeTimers()
    const start = 1_790_000_000_000
    vi.setSystemTime(start)
    const challenge = await pkceChallenge(VERIFIER)

    const c1 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      code: string
    }
    const claimByCode = await postHandoff(
      "claim",
      { code: c1.code, claimChallenge: challenge },
      sameOriginHeaders({
        "User-Agent": "Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari/537.36",
      }),
    )
    expect(claimByCode.status).toBe(200)
    await expect(claimByCode.json()).resolves.toMatchObject({
      claimId: c1.sessionId,
      status: "scanned",
    })

    vi.setSystemTime(start + 95_000)
    const lateApprove = await postHandoff(
      "decision",
      { sessionId: c1.sessionId, action: "approve" },
      desktopHeaders(),
    )
    expect(lateApprove.status).toBe(409)
    const lateExchange = await postHandoff("exchange", {
      claimId: c1.sessionId,
      claimVerifier: VERIFIER,
    })
    expect(lateExchange.status).toBe(200)
    await expect(lateExchange.json()).resolves.toEqual({ status: "expired" })

    const c2 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      code: string
    }
    vi.setSystemTime(start + 95_000 + 60_000)
    const expiredClaim = await postHandoff("claim", {
      code: c2.code,
      claimChallenge: challenge,
    })
    expect(expiredClaim.status).toBe(400)
    await expect(expiredClaim.json()).resolves.toEqual({ error: "invalid_or_expired" })
  })

  it("handles desktop reject, wrong PKCE verifier, and >=5 bad guesses auto-revoke", async () => {
    const challenge = await pkceChallenge(VERIFIER)
    const c1 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      qrUrl: string
    }
    const qr1 = c1.qrUrl.split("#t=")[1]!
    await postHandoff("claim", { qrToken: qr1, claimChallenge: challenge })

    const rejectRes = await postHandoff(
      "decision",
      { sessionId: c1.sessionId, action: "reject" },
      desktopHeaders(),
    )
    expect(rejectRes.status).toBe(200)
    await expect(rejectRes.json()).resolves.toEqual({ status: "rejected" })

    const afterReject = await postHandoff("exchange", {
      claimId: c1.sessionId,
      claimVerifier: VERIFIER,
    })
    expect(afterReject.status).toBe(200)
    await expect(afterReject.json()).resolves.toEqual({ status: "rejected" })

    const c2 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      code: string
    }
    const badCode = c2.code === "000000" ? "999999" : "000000"
    for (let i = 0; i < 5; i += 1) {
      const bad = await postHandoff("claim", {
        sessionId: c2.sessionId,
        code: badCode,
        claimChallenge: challenge,
      })
      expect(bad.status).toBe(400)
    }
    const afterRevoke = await postHandoff("claim", {
      code: c2.code,
      claimChallenge: challenge,
    })
    expect(afterRevoke.status).toBe(400)

    const c3 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      qrUrl: string
    }
    await postHandoff("claim", { qrToken: c3.qrUrl.split("#t=")[1]!, claimChallenge: challenge })
    mockGetAuth.mockReturnValue({
      api: {
        generateOneTimeToken: vi.fn(async () => ({
          response: { token: "ott_token_to_wipe_0123456789012345" },
          headers: new Headers(),
        })),
      },
    })
    await postHandoff("decision", { sessionId: c3.sessionId, action: "approve" }, desktopHeaders())
    for (let i = 0; i < 5; i += 1) {
      const wrong = await postHandoff("exchange", {
        claimId: c3.sessionId,
        claimVerifier: WRONG_VERIFIER,
      })
      expect(wrong.status).toBe(400)
    }
    const rowRevoked = activeSqlite
      .prepare("SELECT status, failed_attempts, ott_ciphertext FROM mobile_signin_handoff WHERE id = ?")
      .get(c3.sessionId) as { status: string; failed_attempts: number; ott_ciphertext: string | null }
    expect(rowRevoked).toEqual({ status: "failed", failed_attempts: 5, ott_ciphertext: null })
  })

  it("enforces owner-only, cookie-human auth, CSRF, bot/Bearer rejection, and 429 rate limits", async () => {
    const noOrigin = await postHandoff("create", undefined, {
      Cookie: makeSignedSessionCookie(SECRET, "desktop_tok"),
    })
    expect(noOrigin.status).toBe(403)

    const bearer = await postHandoff("create", undefined, {
      Origin: BASE_URL,
      Authorization: "Bearer aac_" + "a".repeat(64),
    })
    expect(bearer.status).toBe(401)

    const botHeader = await postHandoff("create", undefined, desktopHeaders("desktop_tok", {
      [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1",
    }))
    expect(botHeader.status).toBe(403)

    const c1 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      qrUrl: string
    }
    await postHandoff("claim", {
      qrToken: c1.qrUrl.split("#t=")[1]!,
      claimChallenge: await pkceChallenge(VERIFIER),
    })
    mockGetSessionWithUserByToken.mockResolvedValueOnce(makeHumanSession({ userId: "human_2" }))
    const otherStatus = await postHandoff("status", { sessionId: c1.sessionId }, desktopHeaders("other_tok"))
    expect(otherStatus.status).toBe(404)

    mockGetSessionWithUserByToken.mockResolvedValueOnce(makeHumanSession({ userId: "human_2" }))
    const otherApprove = await postHandoff(
      "decision",
      { sessionId: c1.sessionId, action: "approve" },
      desktopHeaders("other_tok"),
    )
    expect(otherApprove.status).toBe(409)

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const rlCreate = await postHandoff("create", undefined, desktopHeaders())
    expect(rlCreate.status).toBe(429)
    expect(rlCreate.headers.get("Retry-After")).toBe("42")

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 })
    const rlStatus = await postHandoff("status", { sessionId: c1.sessionId }, desktopHeaders())
    expect(rlStatus.status).toBe(429)

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 })
    const rlDecision = await postHandoff(
      "decision",
      { sessionId: c1.sessionId, action: "reject" },
      desktopHeaders(),
    )
    expect(rlDecision.status).toBe(429)

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 30 })
    const rlClaim = await postHandoff("claim", {
      code: "123456",
      claimChallenge: await pkceChallenge(VERIFIER),
    })
    expect(rlClaim.status).toBe(429)

    mockCheckRateLimit
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false, retryAfterSec: 600 })
    const rlCode = await postHandoff("claim", {
      code: "123456",
      claimChallenge: await pkceChallenge(VERIFIER),
    })
    expect(rlCode.status).toBe(429)
    expect(rlCode.headers.get("Retry-After")).toBe("600")

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 12 })
    const rlExchange = await postHandoff("exchange", {
      claimId: c1.sessionId,
      claimVerifier: VERIFIER,
    })
    expect(rlExchange.status).toBe(429)
  })

  it("blocks login CSRF and non-JSON posts on all routes without burning IP quota", async () => {
    const challenge = await pkceChallenge(VERIFIER)
    const claimBody = JSON.stringify({ code: "123456", claimChallenge: challenge })
    const exchangeBody = JSON.stringify({ claimId: "a".repeat(22), claimVerifier: VERIFIER })

    mockCheckRateLimit.mockClear()
    const claimNoOrigin = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/claim`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: claimBody },
      testEnv,
    )
    expect(claimNoOrigin.status).toBe(403)
    assertNoStoreHeaders(claimNoOrigin)

    const claimForeignOrigin = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/claim`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: claimBody,
      },
      testEnv,
    )
    expect(claimForeignOrigin.status).toBe(403)

    const claimTextPlain = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/claim`,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain", Origin: BASE_URL },
        body: claimBody,
      },
      testEnv,
    )
    expect(claimTextPlain.status).toBe(415)
    assertNoStoreHeaders(claimTextPlain)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()

    const exchangeNoOrigin = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/exchange`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: exchangeBody },
      testEnv,
    )
    expect(exchangeNoOrigin.status).toBe(403)
    assertNoStoreHeaders(exchangeNoOrigin)

    const exchangeForeignOrigin = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/exchange`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: exchangeBody,
      },
      testEnv,
    )
    expect(exchangeForeignOrigin.status).toBe(403)

    const exchangeTextPlain = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/exchange`,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain", Origin: BASE_URL },
        body: exchangeBody,
      },
      testEnv,
    )
    expect(exchangeTextPlain.status).toBe(415)
    assertNoStoreHeaders(exchangeTextPlain)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()

    const createTextPlain = await postHandoff(
      "create",
      undefined,
      desktopHeaders("desktop_tok", { "Content-Type": "text/plain" }),
    )
    expect(createTextPlain.status).toBe(415)

    const statusTextPlain = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/status`,
      {
        method: "POST",
        headers: desktopHeaders("desktop_tok", { "Content-Type": "text/plain" }),
        body: JSON.stringify({ sessionId: "a".repeat(22) }),
      },
      testEnv,
    )
    expect(statusTextPlain.status).toBe(415)

    const decisionTextPlain = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/decision`,
      {
        method: "POST",
        headers: desktopHeaders("desktop_tok", { "Content-Type": "text/plain" }),
        body: JSON.stringify({ sessionId: "a".repeat(22), action: "reject" }),
      },
      testEnv,
    )
    expect(decisionTextPlain.status).toBe(415)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it("handles invalid payloads, oversized bodies, OTT verify failures, and missing secrets cleanly", async () => {
    const badJson = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/claim`,
      { method: "POST", headers: sameOriginHeaders(), body: "{not-json" },
      testEnv,
    )
    expect(badJson.status).toBe(400)

    const tooLarge = await app.request(
      `${BASE_URL}/api/auth/mobile-handoff/claim`,
      {
        method: "POST",
        headers: sameOriginHeaders(),
        body: JSON.stringify({ code: "123456", pad: "x".repeat(5000) }),
      },
      testEnv,
    )
    expect(tooLarge.status).toBe(413)

    const badSchema = await postHandoff("claim", { code: "abc", claimChallenge: "short" })
    expect(badSchema.status).toBe(400)

    const missingSecret = await postHandoff(
      "claim",
      { code: "123456", claimChallenge: await pkceChallenge(VERIFIER) },
      sameOriginHeaders(),
      { ...testEnv, BETTER_AUTH_SECRET: "" },
    )
    expect(missingSecret.status).toBe(503)

    const missingBaseUrl = await postHandoff(
      "create",
      undefined,
      desktopHeaders(),
      { ...testEnv, BETTER_AUTH_URL: "" },
    )
    expect(missingBaseUrl.status).toBe(503)

    const missingSecretStatus = await postHandoff(
      "status",
      { sessionId: "a".repeat(22) },
      desktopHeaders(),
      { ...testEnv, BETTER_AUTH_URL: "" },
    )
    expect(missingSecretStatus.status).toBe(503)

    const missingSecretDecision = await postHandoff(
      "decision",
      { sessionId: "a".repeat(22), action: "reject" },
      desktopHeaders(),
      { ...testEnv, BETTER_AUTH_SECRET: "" },
    )
    expect(missingSecretDecision.status).toBe(503)

    const missingSecretExchange = await postHandoff(
      "exchange",
      { claimId: "a".repeat(22), claimVerifier: VERIFIER },
      sameOriginHeaders(),
      { ...testEnv, BETTER_AUTH_SECRET: "" },
    )
    expect(missingSecretExchange.status).toBe(503)

    const unknownExchange = await postHandoff("exchange", {
      claimId: "z".repeat(22),
      claimVerifier: VERIFIER,
    })
    expect(unknownExchange.status).toBe(400)

    const c1 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      qrUrl: string
    }
    await postHandoff("claim", {
      qrToken: c1.qrUrl.split("#t=")[1]!,
      claimChallenge: await pkceChallenge(VERIFIER),
    })

    mockGetAuth.mockReturnValueOnce({
      api: { generateOneTimeToken: vi.fn(async () => { throw new Error("ott down") }) },
    })
    const genFail = await postHandoff(
      "decision",
      { sessionId: c1.sessionId, action: "approve" },
      desktopHeaders(),
    )
    expect(genFail.status).toBe(503)

    mockGetAuth.mockReturnValue({
      api: {
        generateOneTimeToken: vi.fn(async () => ({
          response: { token: "ott_token_verify_fail_01234567890123" },
          headers: new Headers(),
        })),
        verifyOneTimeToken: vi.fn(async () => { throw new Error("expired ott") }),
      },
    })
    const okApprove = await postHandoff(
      "decision",
      { sessionId: c1.sessionId, action: "approve" },
      desktopHeaders(),
    )
    expect(okApprove.status).toBe(200)

    const verifyFail = await postHandoff("exchange", {
      claimId: c1.sessionId,
      claimVerifier: VERIFIER,
    })
    expect(verifyFail.status).toBe(400)
    const rowAfterFail = activeSqlite
      .prepare("SELECT status, ott_ciphertext FROM mobile_signin_handoff WHERE id = ?")
      .get(c1.sessionId) as { status: string; ott_ciphertext: string | null }
    expect(rowAfterFail).toEqual({ status: "failed", ott_ciphertext: null })

    // Rejecting an already-failed session returns 409; missing secret on approve returns 503.
    const rejectFailed = await postHandoff(
      "decision",
      { sessionId: c1.sessionId, action: "reject" },
      desktopHeaders(),
    )
    expect(rejectFailed.status).toBe(409)

    // Tampered ott_ciphertext in D1 fails closed on exchange and wipes ciphertext.
    const c2 = (await (await postHandoff("create", undefined, desktopHeaders())).json()) as {
      sessionId: string
      qrUrl: string
    }
    await postHandoff("claim", {
      qrToken: c2.qrUrl.split("#t=")[1]!,
      claimChallenge: await pkceChallenge(VERIFIER),
    })
    await postHandoff("decision", { sessionId: c2.sessionId, action: "approve" }, desktopHeaders())
    activeSqlite
      .prepare("UPDATE mobile_signin_handoff SET ott_ciphertext = ? WHERE id = ?")
      .run(`v1.${"a".repeat(16)}.${"b".repeat(40)}`, c2.sessionId)
    const tamperedExchange = await postHandoff("exchange", {
      claimId: c2.sessionId,
      claimVerifier: VERIFIER,
    })
    expect(tamperedExchange.status).toBe(400)
    const rowAfterTamper = activeSqlite
      .prepare("SELECT status, ott_ciphertext FROM mobile_signin_handoff WHERE id = ?")
      .get(c2.sessionId) as { status: string; ott_ciphertext: string | null }
    expect(rowAfterTamper).toEqual({ status: "failed", ott_ciphertext: null })

    // Failing D1 stub returns 503 cleanly via runDbQuery and createHandoffWithRetry.
    const brokenD1 = {
      withSession: () => brokenD1,
      prepare: () => ({
        bind: () => ({
          all: async () => { throw new Error("d1 down") },
          first: async () => { throw new Error("d1 down") },
          run: async () => { throw new Error("d1 down") },
          raw: async () => { throw new Error("d1 down") },
        }),
      }),
      batch: async () => { throw new Error("d1 down") },
    } as unknown as D1Database
    const brokenEnv = { ...testEnv, DB: brokenD1 } as ApiEnv
    expect((await postHandoff("create", undefined, desktopHeaders(), brokenEnv)).status).toBe(503)
    expect((await postHandoff("status", { sessionId: c2.sessionId }, desktopHeaders(), brokenEnv)).status).toBe(503)
    expect(
      (
        await postHandoff(
          "claim",
          { sessionId: c2.sessionId, code: "123456", claimChallenge: await pkceChallenge(VERIFIER) },
          sameOriginHeaders(),
          brokenEnv,
        )
      ).status,
    ).toBe(503)
    const brokenDecision = await postHandoff(
      "decision",
      { sessionId: c2.sessionId, action: "reject" },
      desktopHeaders(),
      brokenEnv,
    )
    expect(brokenDecision.status).toBe(503)
    expect(
      (
        await postHandoff(
          "exchange",
          { claimId: c2.sessionId, claimVerifier: VERIFIER },
          sameOriginHeaders(),
          brokenEnv,
        )
      ).status,
    ).toBe(503)
  })

  it("enforces global 6-digit code breaker without blocking QR claims", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...testEnv, ANALYTICS: { writeDataPoint } } as unknown as ApiEnv
    const createRes = await postHandoff("create", undefined, desktopHeaders(), analyticsEnv)
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as { sessionId: string; code: string; qrUrl: string }
    const qrToken = created.qrUrl.split("#t=")[1]!
    const challenge = await pkceChallenge(VERIFIER)

    // CodeIp runs before CodeGlobal so one noisy IP cannot burn the shared global budget.
    mockCheckRateLimit.mockClear()
    writeDataPoint.mockClear()
    mockCheckRateLimit.mockImplementation(async (_env: unknown, policy: string) =>
      policy === "auth:mobileHandoffCodeIp"
        ? { allowed: false, retryAfterSec: 17 }
        : { allowed: true },
    )
    const ipBlocked = await postHandoff(
      "claim",
      { code: created.code, claimChallenge: challenge },
      sameOriginHeaders({ "CF-Connecting-IP": "198.51.100.76" }),
      analyticsEnv,
    )
    expect(ipBlocked.status).toBe(429)
    expect(ipBlocked.headers.get("Retry-After")).toBe("17")
    expect(mockCheckRateLimit.mock.calls.map((call) => call[1])).toEqual([
      "auth:mobileHandoffClaimIp",
      "auth:mobileHandoffCodeIp",
    ])
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: expect.arrayContaining([
          "qr_auth.scan",
          "mobile_handoff_code",
          "forward_claim",
          "rate_limited",
        ]),
      }),
    )

    mockCheckRateLimit.mockClear()
    writeDataPoint.mockClear()
    mockCheckRateLimit.mockImplementation(async (_env: unknown, policy: string) =>
      policy === "auth:mobileHandoffCodeGlobal"
        ? { allowed: false, retryAfterSec: 42 }
        : { allowed: true },
    )
    const blockedCode = await postHandoff(
      "claim",
      { code: created.code, claimChallenge: challenge },
      sameOriginHeaders({ "CF-Connecting-IP": "198.51.100.77" }),
      analyticsEnv,
    )
    expect(blockedCode.status).toBe(429)
    expect(blockedCode.headers.get("Retry-After")).toBe("42")
    expect(mockCheckRateLimit.mock.calls.map((call) => call[1])).toEqual([
      "auth:mobileHandoffClaimIp",
      "auth:mobileHandoffCodeIp",
      "auth:mobileHandoffCodeGlobal",
    ])
    expect(mockCheckRateLimit).toHaveBeenCalledWith(expect.anything(), "auth:mobileHandoffCodeGlobal", "global")
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: expect.arrayContaining([
          "qr_auth.scan",
          "mobile_handoff_code",
          "forward_claim",
          "rate_limited",
        ]),
      }),
    )

    // High-entropy QR token claim bypasses the 6-digit global code breaker and succeeds.
    const qrClaim = await postHandoff(
      "claim",
      { qrToken, claimChallenge: challenge },
      sameOriginHeaders({ "CF-Connecting-IP": "198.51.100.78" }),
      analyticsEnv,
    )
    expect(qrClaim.status).toBe(200)
  })

  it("emits 0-PII WAE telemetry for all mobile-handoff error and cancel branches", async () => {
    vi.useFakeTimers()
    const start = 1_790_000_000_000
    vi.setSystemTime(start)
    const points: Array<{ indexes: string[]; blobs: string[]; doubles: number[] }> = []
    const envWithWae = {
      ...testEnv,
      ANALYTICS: {
        writeDataPoint: (dp: { indexes: string[]; blobs: string[]; doubles: number[] }) => {
          points.push(dp)
        },
      },
    } as unknown as ApiEnv
    const brokenD1 = {
      withSession: () => brokenD1,
      prepare: () => ({
        bind: () => ({
          all: async () => { throw new Error("d1 down") },
          first: async () => { throw new Error("d1 down") },
          run: async () => { throw new Error("d1 down") },
          raw: async () => { throw new Error("d1 down") },
        }),
      }),
      batch: async () => { throw new Error("d1 down") },
    } as unknown as D1Database
    const brokenWaeEnv = { ...envWithWae, DB: brokenD1 } as ApiEnv
    const challenge = await pkceChallenge(VERIFIER)
    const expectPoint = (name: string, surface: string, outcome: string, errorCode = "") => {
      expect(points).toContainEqual(
        expect.objectContaining({
          blobs: expect.arrayContaining([name, surface, outcome, errorCode]),
        }),
      )
    }
    const statusOf = async (
      path: string,
      body?: unknown,
      headers: Record<string, string> = sameOriginHeaders(),
      env: ApiEnv = envWithWae,
    ) => (await postHandoff(path, body, headers, env)).status
    const createHandoffSession = async () =>
      (await (await postHandoff("create", undefined, desktopHeaders(), envWithWae)).json()) as {
        sessionId: string
        code: string
        qrUrl: string
      }

    // 1. /create, /status, /claim, /decision, /exchange config_missing (!cfg -> 503)
    const noUrlEnv = { ...envWithWae, BETTER_AUTH_URL: "" }
    expect(await statusOf("create", undefined, desktopHeaders(), noUrlEnv)).toBe(503)
    expectPoint("qr_auth.create", "mobile_handoff", "error", "config_missing")

    const created = await createHandoffSession()
    const qrToken = created.qrUrl.split("#t=")[1]!

    expect(
      await statusOf("status", { sessionId: created.sessionId }, desktopHeaders(), noUrlEnv),
    ).toBe(503)
    expectPoint("qr_auth.status", "mobile_handoff_status", "error", "config_missing")
    expect(
      await statusOf("claim", { qrToken, claimChallenge: challenge }, sameOriginHeaders(), noUrlEnv),
    ).toBe(503)
    expectPoint("qr_auth.scan", "mobile_handoff", "error", "config_missing")
    expect(
      await statusOf(
        "decision",
        { sessionId: created.sessionId, action: "approve" },
        desktopHeaders(),
        noUrlEnv,
      ),
    ).toBe(503)
    expectPoint("qr_auth.decision", "mobile_handoff", "error", "config_missing")
    expect(
      await statusOf(
        "exchange",
        { claimId: created.sessionId, claimVerifier: VERIFIER },
        sameOriginHeaders(),
        noUrlEnv,
      ),
    ).toBe(503)
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "config_missing")

    // 2. /status rate_limited + db_unavailable
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 10 })
    expect(
      await statusOf("status", { sessionId: created.sessionId }, desktopHeaders()),
    ).toBe(429)
    expectPoint("qr_auth.status", "mobile_handoff_status", "error", "rate_limited")
    expect(
      await statusOf("status", { sessionId: created.sessionId }, desktopHeaders(), brokenWaeEnv),
    ).toBe(503)
    expectPoint("qr_auth.status", "mobile_handoff_status", "error", "db_unavailable")

    // 3. /claim IP rate_limited + db_unavailable
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 12 })
    expect(await statusOf("claim", { qrToken, claimChallenge: challenge })).toBe(429)
    expectPoint("qr_auth.scan", "mobile_handoff_qr", "error", "rate_limited")
    expect(
      await statusOf("claim", { qrToken, claimChallenge: challenge }, sameOriginHeaders(), brokenWaeEnv),
    ).toBe(503)
    expectPoint("qr_auth.scan", "mobile_handoff_qr", "error", "db_unavailable")

    // 4. /decision rate_limited, reject db/cancelled/invalid_state, approve db/invalid_state/confirm_expired
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 })
    expect(
      await statusOf("decision", { sessionId: created.sessionId, action: "approve" }, desktopHeaders()),
    ).toBe(429)
    expectPoint("qr_auth.decision", "mobile_handoff_approve", "error", "rate_limited")

    expect(
      await statusOf(
        "decision",
        { sessionId: created.sessionId, action: "reject" },
        desktopHeaders(),
        brokenWaeEnv,
      ),
    ).toBe(503)
    expectPoint("qr_auth.decision", "mobile_handoff_reject", "error", "db_unavailable")
    expect(
      await statusOf("decision", { sessionId: created.sessionId, action: "reject" }, desktopHeaders()),
    ).toBe(200)
    expectPoint("qr_auth.decision", "mobile_handoff_reject", "cancelled", "")
    expect(
      await statusOf("decision", { sessionId: created.sessionId, action: "reject" }, desktopHeaders()),
    ).toBe(409)
    expectPoint("qr_auth.decision", "mobile_handoff_reject", "error", "invalid_state")

    expect(
      await statusOf(
        "decision",
        { sessionId: created.sessionId, action: "approve" },
        desktopHeaders(),
        brokenWaeEnv,
      ),
    ).toBe(503)
    expectPoint("qr_auth.decision", "mobile_handoff_approve", "error", "db_unavailable")
    expect(
      await statusOf("decision", { sessionId: created.sessionId, action: "approve" }, desktopHeaders()),
    ).toBe(409)
    expectPoint("qr_auth.decision", "mobile_handoff_approve", "error", "invalid_state")

    // Expired scanned handoff -> confirm_expired
    const expCreated = await createHandoffSession()
    await postHandoff(
      "claim",
      { qrToken: expCreated.qrUrl.split("#t=")[1]!, claimChallenge: challenge },
      sameOriginHeaders(),
      envWithWae,
    )
    vi.setSystemTime(start + 100_000)
    expect(
      await statusOf("decision", { sessionId: expCreated.sessionId, action: "approve" }, desktopHeaders()),
    ).toBe(409)
    expectPoint("qr_auth.decision", "mobile_handoff_approve", "error", "confirm_expired")

    // Approve DB write error + race-null invalid_state
    const ottVerifyHeaders = new Headers()
    ottVerifyHeaders.append(
      "Set-Cookie",
      "__Secure-better-auth.session_token=mob.sig; Path=/; HttpOnly; Secure",
    )
    mockGetAuth.mockReturnValue({
      api: {
        generateOneTimeToken: vi.fn(async () => ({
          response: { token: "ott_mh_secret_0123456789" },
          headers: new Headers(),
        })),
        verifyOneTimeToken: vi.fn(async () => ({
          response: { user: { id: "human_1" } },
          headers: ottVerifyHeaders,
        })),
      },
    })
    const apCreated = await createHandoffSession()
    await postHandoff(
      "claim",
      { qrToken: apCreated.qrUrl.split("#t=")[1]!, claimChallenge: challenge },
      sameOriginHeaders(),
      envWithWae,
    )
    const approveErrSpy = vi
      .spyOn(queries.mobileHandoff, "approveHandoff")
      .mockRejectedValueOnce(new Error("d1 down"))
    expect(
      await statusOf("decision", { sessionId: apCreated.sessionId, action: "approve" }, desktopHeaders()),
    ).toBe(503)
    approveErrSpy.mockRestore()
    const approveNullSpy = vi
      .spyOn(queries.mobileHandoff, "approveHandoff")
      .mockResolvedValueOnce(null)
    expect(
      await statusOf("decision", { sessionId: apCreated.sessionId, action: "approve" }, desktopHeaders()),
    ).toBe(409)
    approveNullSpy.mockRestore()

    // 5. /exchange rate_limited, db_unavailable, invalid_handoff, pkce_mismatch, invalid_state,
    //    claimExchange db/null, ott_decrypt_failed, ott_hash_mismatch, finalizeExchange db/null
    expect(
      await statusOf("decision", { sessionId: apCreated.sessionId, action: "approve" }, desktopHeaders()),
    ).toBe(200)
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 9 })
    expect(
      await statusOf("exchange", { claimId: apCreated.sessionId, claimVerifier: VERIFIER }),
    ).toBe(429)
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "rate_limited")

    expect(
      await statusOf(
        "exchange",
        { claimId: apCreated.sessionId, claimVerifier: VERIFIER },
        sameOriginHeaders(),
        brokenWaeEnv,
      ),
    ).toBe(503)
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "db_unavailable")

    expect(
      await statusOf("exchange", { claimId: "z".repeat(22), claimVerifier: VERIFIER }),
    ).toBe(400)
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "invalid_handoff")

    expect(
      await statusOf("exchange", { claimId: apCreated.sessionId, claimVerifier: WRONG_VERIFIER }),
    ).toBe(400)
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "pkce_mismatch")

    const claimErrSpy = vi
      .spyOn(queries.mobileHandoff, "claimExchange")
      .mockRejectedValueOnce(new Error("d1 down"))
    expect(
      await statusOf("exchange", { claimId: apCreated.sessionId, claimVerifier: VERIFIER }),
    ).toBe(503)
    claimErrSpy.mockRestore()

    const claimNullSpy = vi
      .spyOn(queries.mobileHandoff, "claimExchange")
      .mockResolvedValueOnce(null)
    expect(
      await statusOf("exchange", { claimId: apCreated.sessionId, claimVerifier: VERIFIER }),
    ).toBe(400)
    claimNullSpy.mockRestore()
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "invalid_state")

    // Finalize DB error + finalize null (409) + already-consumed invalid_state (400)
    const finErrSpy = vi
      .spyOn(queries.mobileHandoff, "finalizeExchange")
      .mockRejectedValueOnce(new Error("d1 down"))
    expect(
      await statusOf("exchange", { claimId: apCreated.sessionId, claimVerifier: VERIFIER }),
    ).toBe(503)
    finErrSpy.mockRestore()

    activeSqlite
      .prepare("UPDATE mobile_signin_handoff SET status = 'approved' WHERE id = ?")
      .run(apCreated.sessionId)
    const finNullSpy = vi
      .spyOn(queries.mobileHandoff, "finalizeExchange")
      .mockResolvedValueOnce(null)
    expect(
      await statusOf("exchange", { claimId: apCreated.sessionId, claimVerifier: VERIFIER }),
    ).toBe(409)
    finNullSpy.mockRestore()

    activeSqlite
      .prepare(
        "UPDATE mobile_signin_handoff SET status = 'consumed', ott_ciphertext = NULL, consumed_at = ? WHERE id = ?",
      )
      .run(Date.now(), apCreated.sessionId)
    expect(
      await statusOf("exchange", { claimId: apCreated.sessionId, claimVerifier: VERIFIER }),
    ).toBe(400)

    // OTT decrypt failure + OTT hash mismatch
    const cDec = await createHandoffSession()
    await postHandoff(
      "claim",
      { qrToken: cDec.qrUrl.split("#t=")[1]!, claimChallenge: challenge },
      sameOriginHeaders(),
      envWithWae,
    )
    await postHandoff(
      "decision",
      { sessionId: cDec.sessionId, action: "approve" },
      desktopHeaders(),
      envWithWae,
    )
    activeSqlite
      .prepare("UPDATE mobile_signin_handoff SET ott_ciphertext = ? WHERE id = ?")
      .run(`v1.${"a".repeat(16)}.${"b".repeat(40)}`, cDec.sessionId)
    expect(
      await statusOf("exchange", { claimId: cDec.sessionId, claimVerifier: VERIFIER }),
    ).toBe(400)
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "ott_decrypt_failed")

    const cHash = await createHandoffSession()
    await postHandoff(
      "claim",
      { qrToken: cHash.qrUrl.split("#t=")[1]!, claimChallenge: challenge },
      sameOriginHeaders(),
      envWithWae,
    )
    await postHandoff(
      "decision",
      { sessionId: cHash.sessionId, action: "approve" },
      desktopHeaders(),
      envWithWae,
    )
    activeSqlite
      .prepare("UPDATE mobile_signin_handoff SET ott_hash = ? WHERE id = ?")
      .run("0".repeat(64), cHash.sessionId)
    expect(
      await statusOf("exchange", { claimId: cHash.sessionId, claimVerifier: VERIFIER }),
    ).toBe(400)
    expectPoint("qr_auth.exchange", "mobile_handoff", "error", "ott_hash_mismatch")

    // Strictly 0-PII across every emitted qr_auth.* WAE point
    const qrPoints = points.filter((p) => p.blobs[1]?.startsWith("qr_auth."))
    expect(qrPoints.length).toBeGreaterThanOrEqual(20)
    const serialized = JSON.stringify(qrPoints)
    const secrets = [
      "human_1",
      "alice@example.com",
      VERIFIER,
      WRONG_VERIFIER,
      qrToken,
      created.code,
      "ott_mh_secret_0123456789",
    ]
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret)
    }
  })

  it("piggybacks real Ed25519 OwnerDeviceCert via UserRelayDO, fails open on bad cert, and cleans up", async () => {
    const doState = new Map<string, { request?: unknown; bundle?: unknown }>()
    let pinnedRootPubKey: string | null = null
    let forceDoFailure: false | "503" | "throw" | "non_obj" = false
    const fakeWsDo = {
      fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (forceDoFailure === "503") return new Response("boom", { status: 503 })
        if (forceDoFailure === "throw") throw new Error("do_net_err")
        if (forceDoFailure === "non_obj") return Response.json(["not-an-object"])
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        if (!url.includes("/owner-security/qr-cert")) return new Response("not found", { status: 404 })
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        const key = String(body.sessionId)
        if (body.op === "put_req") {
          doState.set(key, { request: body.req })
          return Response.json({ ok: true })
        }
        if (body.op === "get_req") {
          return Response.json({ req: doState.get(key)?.request ?? null })
        }
        if (body.op === "put_bundle") {
          const bundle = body.bundle as { ownerRootPubKey: string; cert: { devicePubKey: string } }
          if (pinnedRootPubKey && bundle.ownerRootPubKey !== pinnedRootPubKey) {
            return Response.json({ ok: false, errorCode: "cert_root_mismatch" })
          }
          const req = doState.get(key)?.request as { devicePubKey?: string } | undefined
          if (!req || req.devicePubKey !== bundle.cert.devicePubKey) {
            return Response.json({ ok: false, errorCode: "cert_pubkey_mismatch" })
          }
          doState.set(key, { bundle })
          return Response.json({ ok: true })
        }
        if (body.op === "consume_bundle") {
          const bundle = doState.get(key)?.bundle ?? null
          doState.delete(key)
          return Response.json({ bundle })
        }
        if (body.op === "clear") {
          doState.delete(key)
          return Response.json({ ok: true })
        }
        return Response.json({ ok: false }, { status: 400 })
      }),
    } as unknown as Fetcher
    const points: Array<{ blobs: string[]; doubles: number[] }> = []
    const envWithDo: ApiEnv = {
      ...testEnv,
      WS_DO_WORKER: fakeWsDo,
      ALOOK_INTERNAL_TOKEN: "internal-test-secret",
      ANALYTICS: {
        writeDataPoint: (pt: { blobs: string[]; doubles: number[] }) => { points.push(pt) },
      } as unknown as AnalyticsEngineDataset,
    }

    const genEd25519 = async () => {
      const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair
      const rawPub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer)
      return { kp, pubKey: bytesToBase64Url(rawPub), keyId: await computeOwnerKeyId(rawPub) }
    }
    const signCert = async (
      root: Awaited<ReturnType<typeof genEd25519>>,
      device: Awaited<ReturnType<typeof genEd25519>>,
      overrides: Partial<Omit<OwnerDeviceCert, "issuerSig">> & { allowedScopes?: OwnerCertAllowedScopes } = {},
    ): Promise<OwnerDeviceCert> => {
      const now = Date.now()
      const base = {
        v: 1 as const,
        ownerUserId: "human_1",
        deviceKeyId: device.keyId,
        devicePubKey: device.pubKey,
        deviceLabel: "Safari on iPhone",
        allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES as OwnerCertAllowedScopes,
        issuedAt: now,
        expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
        enrolledAt: now,
        maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
        issuerKeyId: root.keyId,
        ...overrides,
      }
      const sig = bytesToBase64Url(
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            root.kp.privateKey,
            new TextEncoder().encode(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, base)),
          ),
        ),
      )
      return { ...base, issuerSig: sig }
    }

    const root = await genEd25519()
    const otherRoot = await genEd25519()
    const device = await genEd25519()
    const otherDevice = await genEd25519()
    pinnedRootPubKey = root.pubKey
    const reqMac = "M".repeat(43)
    const respMac = "R".repeat(43)
    const challenge = await pkceChallenge(VERIFIER)
    const verifyHeaders = new Headers()
    verifyHeaders.append("Set-Cookie", "__Secure-better-auth.session_token=s.sig; Path=/; HttpOnly")
    mockGetAuth.mockReturnValue({
      api: {
        generateOneTimeToken: vi.fn(async () => ({
          response: { token: "ott_cert_handoff_0123456789" },
          headers: new Headers(),
        })),
        verifyOneTimeToken: vi.fn(async () => ({
          response: { user: { id: "human_1" } },
          headers: verifyHeaders,
        })),
      },
    })

    // 1. Happy path: qrToken claim with (devicePubKey, deviceLabel, reqMac) -> status -> approve -> exchange.
    const createRes = await postHandoff("create", undefined, desktopHeaders(), envWithDo)
    const created = (await createRes.json()) as { sessionId: string; qrUrl: string }
    const qrToken = created.qrUrl.split("#t=")[1]!
    const claimRes = await postHandoff(
      "claim",
      { qrToken, claimChallenge: challenge, devicePubKey: device.pubKey, deviceLabel: "Safari on iPhone", reqMac },
      sameOriginHeaders(),
      envWithDo,
    )
    expect(claimRes.status).toBe(200)
    const statusRes = await postHandoff("status", { sessionId: created.sessionId }, desktopHeaders(), envWithDo)
    expect(await statusRes.json()).toMatchObject({
      status: "scanned",
      deviceCertRequest: { devicePubKey: device.pubKey, deviceLabel: "Safari on iPhone", reqMac },
    })

    const validCert = await signCert(root, device)
    const approveRes = await postHandoff(
      "decision",
      {
        sessionId: created.sessionId,
        action: "approve",
        deviceCertBundle: { cert: validCert, ownerRootPubKey: root.pubKey, minRevocationRev: 3, respMac },
      },
      desktopHeaders(),
      envWithDo,
    )
    expect(approveRes.status).toBe(200)

    const exchRes = await postHandoff(
      "exchange",
      { claimId: created.sessionId, claimVerifier: VERIFIER },
      sameOriginHeaders(),
      envWithDo,
    )
    expect(exchRes.status).toBe(200)
    expect(await exchRes.json()).toEqual({
      status: "authenticated",
      redirectPath: "/c/me",
      userId: "human_1",
      deviceCertBundle: { cert: validCert, ownerRootPubKey: root.pubKey, minRevocationRev: 3, respMac },
    })
    expect(doState.has(created.sessionId)).toBe(false)
    expect(points.some((p) => p.blobs[1] === "qr_auth.device_cert_attach" && p.blobs[8] === "ok")).toBe(true)
    expect(points.some((p) => p.blobs[1] === "qr_auth.device_cert_deliver" && p.blobs[8] === "ok")).toBe(true)

    // 2. Fail-open on /decision (P1-1): bad cert / root mismatch / pubkey mismatch / DO error NEVER returns 400!
    // Sign-in still returns 200 OK without attaching a cert and emits error telemetry (never false-positive ok).
    const badCases: Array<{
      label: string
      bundle: Record<string, unknown>
      expectedErr: string
      failDo?: "503" | "throw" | "non_obj"
    }> = [
      {
        label: "wrong owner",
        bundle: {
          cert: await signCert(root, device, { ownerUserId: "human_other" }),
          ownerRootPubKey: root.pubKey,
          respMac,
        },
        expectedErr: "cert_owner_mismatch",
      },
      {
        label: "bot:message scope",
        bundle: {
          cert: await signCert(root, device, { allowedScopes: ["bot:message"] }),
          ownerRootPubKey: root.pubKey,
          respMac,
        },
        expectedErr: "cert_scope_invalid",
      },
      {
        label: "invalid sig",
        bundle: { cert: validCert, ownerRootPubKey: otherDevice.pubKey, respMac },
        expectedErr: "cert_sig_invalid",
      },
      {
        label: "root mismatch",
        bundle: { cert: await signCert(otherRoot, device), ownerRootPubKey: otherRoot.pubKey, respMac },
        expectedErr: "cert_root_mismatch",
      },
      {
        label: "pubkey mismatch",
        bundle: { cert: await signCert(root, otherDevice), ownerRootPubKey: root.pubKey, respMac },
        expectedErr: "cert_pubkey_mismatch",
      },
      {
        label: "DO unavailable",
        bundle: { cert: validCert, ownerRootPubKey: root.pubKey, respMac },
        expectedErr: "do_unavailable",
        failDo: "503",
      },
      {
        label: "DO throws",
        bundle: { cert: validCert, ownerRootPubKey: root.pubKey, respMac },
        expectedErr: "do_unavailable",
        failDo: "throw",
      },
      {
        label: "DO non-object JSON",
        bundle: { cert: validCert, ownerRootPubKey: root.pubKey, respMac },
        expectedErr: "do_unavailable",
        failDo: "non_obj",
      },
    ]
    for (const tc of badCases) {
      points.length = 0
      const c = (await (await postHandoff("create", undefined, desktopHeaders(), envWithDo)).json()) as {
        sessionId: string; qrUrl: string
      }
      await postHandoff(
        "claim",
        {
          qrToken: c.qrUrl.split("#t=")[1]!,
          claimChallenge: challenge,
          devicePubKey: device.pubKey,
          deviceLabel: "Safari on iPhone",
          reqMac,
        },
        sameOriginHeaders(),
        envWithDo,
      )
      forceDoFailure = tc.failDo ?? false
      const dec = await postHandoff(
        "decision",
        { sessionId: c.sessionId, action: "approve", deviceCertBundle: tc.bundle },
        desktopHeaders(),
        envWithDo,
      )
      forceDoFailure = false
      expect(dec.status, tc.label).toBe(200)
      expect(
        points.some((p) => p.blobs[1] === "qr_auth.device_cert_attach" && p.blobs[8] === "ok"),
        `${tc.label} must not emit false-positive ok`,
      ).toBe(false)
      expect(
        points.some((p) => p.blobs[1] === "qr_auth.device_cert_attach" && p.blobs[9] === tc.expectedErr),
        `${tc.label} expected ${tc.expectedErr}`,
      ).toBe(true)
      const ex = await postHandoff(
        "exchange",
        { claimId: c.sessionId, claimVerifier: VERIFIER },
        sameOriginHeaders(),
        envWithDo,
      )
      expect(await ex.json(), tc.label).toEqual({ status: "authenticated", redirectPath: "/c/me", userId: "human_1" })
    }

    // 3. Manual 6-digit code forbids cert fields (400 schema); legacy QR client without devicePubKey succeeds cleanly.
    const c2 = (await (await postHandoff("create", undefined, desktopHeaders(), envWithDo)).json()) as {
      sessionId: string; code: string; qrUrl: string
    }
    expect(
      (await postHandoff(
        "claim",
        { code: c2.code, claimChallenge: challenge, devicePubKey: device.pubKey, deviceLabel: "iPhone", reqMac },
        sameOriginHeaders(),
        envWithDo,
      )).status,
    ).toBe(400)
    await postHandoff(
      "claim",
      { qrToken: c2.qrUrl.split("#t=")[1]!, claimChallenge: challenge },
      sameOriginHeaders(),
      envWithDo,
    )
    expect(
      (
        await postHandoff("decision", { sessionId: c2.sessionId, action: "approve" }, desktopHeaders(), envWithDo)
      ).status,
    ).toBe(200)
    const legacyExch = await postHandoff(
      "exchange",
      { claimId: c2.sessionId, claimVerifier: VERIFIER },
      sameOriginHeaders(),
      envWithDo,
    )
    expect(await legacyExch.json()).toEqual({ status: "authenticated", redirectPath: "/c/me", userId: "human_1" })

    // 4. Reject and finalizeExchange failure both clear DO handoff state (P2-1c).
    const c3 = (await (await postHandoff("create", undefined, desktopHeaders(), envWithDo)).json()) as {
      sessionId: string; qrUrl: string
    }
    await postHandoff(
      "claim",
      {
        qrToken: c3.qrUrl.split("#t=")[1]!,
        claimChallenge: challenge,
        devicePubKey: device.pubKey,
        deviceLabel: "iPhone",
        reqMac,
      },
      sameOriginHeaders(),
      envWithDo,
    )
    expect(doState.has(c3.sessionId)).toBe(true)
    await postHandoff("decision", { sessionId: c3.sessionId, action: "reject" }, desktopHeaders(), envWithDo)
    expect(doState.has(c3.sessionId)).toBe(false)

    const c4 = (await (await postHandoff("create", undefined, desktopHeaders(), envWithDo)).json()) as {
      sessionId: string; qrUrl: string
    }
    await postHandoff(
      "claim",
      {
        qrToken: c4.qrUrl.split("#t=")[1]!,
        claimChallenge: challenge,
        devicePubKey: device.pubKey,
        deviceLabel: "iPhone",
        reqMac,
      },
      sameOriginHeaders(),
      envWithDo,
    )
    await postHandoff(
      "decision",
      {
        sessionId: c4.sessionId,
        action: "approve",
        deviceCertBundle: { cert: validCert, ownerRootPubKey: root.pubKey, respMac },
      },
      desktopHeaders(),
      envWithDo,
    )
    expect(doState.has(c4.sessionId)).toBe(true)
    activeSqlite.prepare("UPDATE mobile_signin_handoff SET ott_hash = ? WHERE id = ?").run("0".repeat(64), c4.sessionId)
    expect(
      (
        await postHandoff(
          "exchange",
          { claimId: c4.sessionId, claimVerifier: VERIFIER },
          sameOriginHeaders(),
          envWithDo,
        )
      ).status,
    ).toBe(400)
    expect(doState.has(c4.sessionId)).toBe(false)
  })
})
