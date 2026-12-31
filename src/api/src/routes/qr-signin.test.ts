import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_BOT_ACTOR_HEADER } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { createBudgetedD1 } from "../../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "../types"
import { pkceChallenge } from "../services/native-oauth"
import { makeHumanSession, makeSignedSessionCookie } from "./route-test-helpers"

const migrationSql = [
  readFileSync(resolve(import.meta.dirname, "../../../web/migrations/0189_qr_signin_session.sql"), "utf8"),
  readFileSync(
    resolve(import.meta.dirname, "../../../web/migrations/0190_qr_signin_timeout_reported_at.sql"),
    "utf8",
  ),
].join("\n")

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

const SECRET = "qr-signin-integration-secret-0123456789012"
const BASE_URL = "https://alook.ai"
const VERIFIER = "v".repeat(43)
const WRONG_VERIFIER = "w".repeat(43)
const SAME_CF = { country: "US", city: "Seattle", asn: 100 }

let activeSqlite: DatabaseSync
let testEnv: ApiEnv
let analyticsPoints: Array<{ indexes: string[]; blobs: string[]; doubles: number[] }>

const sameOrigin = (extra: Record<string, string> = {}) => ({
  "Content-Type": "application/json",
  Origin: BASE_URL,
  ...extra,
})
const mobileCookie = (token = "mobile_tok", extra: Record<string, string> = {}) => ({
  ...sameOrigin(extra),
  Cookie: makeSignedSessionCookie(SECRET, token),
})

const statusOf = async (
  path: string,
  body?: unknown,
  opts?: { headers?: Record<string, string>; cf?: Record<string, unknown>; env?: ApiEnv },
) => (await postQr(path, body, opts)).status

async function postQr(
  path: string,
  body?: unknown,
  opts?: { headers?: Record<string, string>; cf?: Record<string, unknown>; env?: ApiEnv },
) {
  const req = new Request(`${BASE_URL}/api/auth/qr-signin/${path}`, {
    method: "POST",
    headers: opts?.headers ?? sameOrigin(),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (opts?.cf) Object.defineProperty(req, "cf", { value: opts.cf, configurable: true })
  return app.request(req, undefined, opts?.env ?? testEnv)
}

function assertNoStoreHeaders(res: Response) {
  expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0")
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer")
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
}

function mockOttSuccess(ottSecret: string) {
  const verifyHeaders = new Headers()
  verifyHeaders.append(
    "Set-Cookie",
    "__Secure-better-auth.session_token=desktop_sess.sig; Path=/; HttpOnly; Secure; SameSite=Lax",
  )
  mockGetAuth.mockReturnValue({
    api: {
      generateOneTimeToken: vi.fn(async () => ({ response: { token: ottSecret }, headers: new Headers() })),
      verifyOneTimeToken: vi.fn(async () => ({ response: { user: { id: "human_1" } }, headers: verifyHeaders })),
    },
  })
}

async function createAndScan(opts?: {
  clientType?: "desktop" | "web"
  scannerClientType?: "mobile_app" | "mobile_web"
  createCf?: Record<string, unknown>
  scanCf?: Record<string, unknown>
}) {
  const challenge = await pkceChallenge(VERIFIER)
  const createRes = await postQr(
    "create",
    { pkceChallenge: challenge, clientType: opts?.clientType ?? "desktop" },
    { cf: opts?.createCf },
  )
  const created = (await createRes.json()) as { sessionId: string; qrUrl: string; expiresAt: number }
  const qrToken = created.qrUrl.split("#t=")[1]!
  const scanRes = await postQr(
    "scan",
    { qrToken, scannerClientType: opts?.scannerClientType ?? "mobile_app" },
    { headers: mobileCookie(), cf: opts?.scanCf },
  )
  return { created, qrToken, scanRes }
}

describe("POST /api/auth/qr-signin/* routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    analyticsPoints = []
    activeSqlite = new DatabaseSync(":memory:")
    activeSqlite.exec(migrationSql)
    const { d1 } = createBudgetedD1(activeSqlite)
    testEnv = {
      DB: d1,
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: BASE_URL,
      NODE_ENV: "production",
      ANALYTICS: {
        writeDataPoint: (dp: { indexes: string[]; blobs: string[]; doubles: number[] }) => {
          analyticsPoints.push(dp)
        },
      },
    } as unknown as ApiEnv
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "human_1", email: "alice@example.com" }),
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    activeSqlite.close()
  })

  it("completes 1-tap same-city flow with 0 scanner PII, Set-Cookie, OTT wipe, and 0-PII WAE", async () => {
    vi.useFakeTimers()
    const start = 1_790_000_000_000
    vi.setSystemTime(start)
    const ottSecret = "ott_qr_signin_1tap_secret_0123456789abcdef"
    mockOttSuccess(ottSecret)

    const challenge = await pkceChallenge(VERIFIER)
    const createRes = await postQr(
      "create",
      { pkceChallenge: challenge, clientType: "desktop", redirectPath: "/c/me" },
      {
        headers: sameOrigin({
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)",
          "cf-connecting-ip": "203.0.113.10",
        }),
        cf: { country: "US", city: "San Francisco", asn: 13335 },
      },
    )
    expect(createRes.status).toBe(200)
    assertNoStoreHeaders(createRes)
    const created = (await createRes.json()) as {
      sessionId: string; qrUrl: string; expiresAt: number; ttlMs: number
    }
    expect(created.ttlMs).toBe(90_000)
    expect(created.qrUrl).toMatch(/^https:\/\/alook\.ai\/sign-in\/mobile#t=d_[A-Za-z0-9_-]{43}$/)
    const qrToken = created.qrUrl.split("#t=")[1]!

    await expect(
      (await postQr("poll", { sessionId: created.sessionId, pkceVerifier: VERIFIER })).json(),
    ).resolves.toEqual({ status: "pending", expiresAt: start + 90_000 })

    // Scan at +80s from same city (different ASN, e.g. 5G vs Wi-Fi) -> 1-tap confirm, +30s grace.
    vi.setSystemTime(start + 80_000)
    const scanRes = await postQr(
      "scan",
      { qrToken, scannerClientType: "mobile_app" },
      { headers: mobileCookie(), cf: { country: "US", city: "San Francisco", asn: 7018 } },
    )
    expect(scanRes.status).toBe(200)
    assertNoStoreHeaders(scanRes)
    await expect(scanRes.json()).resolves.toEqual({
      sessionId: created.sessionId,
      clientType: "desktop",
      deviceHint: "Alook Desktop (macOS)",
      locationHint: "San Francisco, US",
      expiresAt: start + 110_000,
      requireNumberMatch: false,
    })

    // Scanned poll exposes zero scanner PII and omits challengeCode on 1-tap.
    const pollScanned = (await (
      await postQr("poll", { sessionId: created.sessionId, pkceVerifier: VERIFIER })
    ).json()) as Record<string, unknown>
    expect(pollScanned).toEqual({
      status: "scanned",
      expiresAt: start + 110_000,
      requireNumberMatch: false,
    })
    expect(JSON.stringify(pollScanned)).not.toContain("human_1")
    expect(JSON.stringify(pollScanned)).not.toContain("alice@example.com")

    vi.setSystemTime(start + 95_000)
    const approveRes = await postQr(
      "decision",
      { sessionId: created.sessionId, action: "approve" },
      { headers: mobileCookie() },
    )
    expect(approveRes.status).toBe(200)

    const pollAuth = await postQr("poll", { sessionId: created.sessionId, pkceVerifier: VERIFIER })
    expect(pollAuth.status).toBe(200)
    assertNoStoreHeaders(pollAuth)
    expect(pollAuth.headers.getSetCookie()).toEqual([
      "__Secure-better-auth.session_token=desktop_sess.sig; Path=/; HttpOnly; Secure; SameSite=Lax",
    ])
    await expect(pollAuth.json()).resolves.toEqual({ status: "authenticated", redirectPath: "/c/me" })

    const consumedRow = activeSqlite
      .prepare("SELECT status, ott_ciphertext FROM qr_signin_session WHERE id = ?")
      .get(created.sessionId) as { status: string; ott_ciphertext: string | null }
    expect(consumedRow).toEqual({ status: "consumed", ott_ciphertext: null })
    expect((await postQr("poll", { sessionId: created.sessionId, pkceVerifier: VERIFIER })).status).toBe(400)

    // Verify 0-PII WAE events (no userId, email, city, IP, tokens, verifier).
    const qrPoints = analyticsPoints.filter((p) => p.blobs[1]?.startsWith("qr_auth."))
    expect(qrPoints.map((p) => p.blobs[1])).toEqual([
      "qr_auth.create", "qr_auth.scan", "qr_auth.decision", "qr_auth.exchange",
    ])
    const serialized = JSON.stringify(qrPoints)
    const secrets = [
      "human_1",
      "alice@example.com",
      "San Francisco",
      "203.0.113.10",
      qrToken,
      ottSecret,
      VERIFIER,
    ]
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret)
    }
  })

  it("enforces 2-digit 3-choice step-up, prod geo_unavailable fail-closed, and 1-strike kill", async () => {
    mockOttSuccess("ott_2digit_match_secret_0123456789abcdef")

    // Country mismatch -> 2-digit 3-choice happy path.
    const a = await createAndScan({
      clientType: "web",
      scannerClientType: "mobile_web",
      createCf: { country: "US", city: "New York", asn: 100 },
      scanCf: { country: "JP", city: "Tokyo", asn: 200 },
    })
    const scanA = (await a.scanRes.json()) as { requireNumberMatch: boolean; numberChoices: string[] }
    expect(scanA.requireNumberMatch).toBe(true)
    expect(new Set(scanA.numberChoices).size).toBe(3)
    const pollA = (await (
      await postQr("poll", { sessionId: a.created.sessionId, pkceVerifier: VERIFIER })
    ).json()) as { status: string; requireNumberMatch: boolean; challengeCode: string }
    expect(scanA.numberChoices).toContain(pollA.challengeCode)
    expect(
      (
        await postQr(
          "decision",
          { sessionId: a.created.sessionId, action: "approve", challengeCode: pollA.challengeCode },
          { headers: mobileCookie() },
        )
      ).status,
    ).toBe(200)

    // Missing cf.city + diff cf.asn -> steps up; 1 wrong tap kills session immediately.
    const b = await createAndScan({
      createCf: { country: "US", asn: 111 },
      scanCf: { country: "US", asn: 222 },
    })
    const scanB = (await b.scanRes.json()) as { requireNumberMatch: boolean; numberChoices: string[] }
    expect(scanB.requireNumberMatch).toBe(true)
    const pollB = (await (
      await postQr("poll", { sessionId: b.created.sessionId, pkceVerifier: VERIFIER })
    ).json()) as { challengeCode: string }
    const wrong = scanB.numberChoices.find((c) => c !== pollB.challengeCode)!
    const wrongRes = await postQr(
      "decision",
      { sessionId: b.created.sessionId, action: "approve", challengeCode: wrong },
      { headers: mobileCookie() },
    )
    expect(wrongRes.status).toBe(400)
    await expect(wrongRes.json()).resolves.toEqual({ status: "failed", reason: "number_mismatch" })
    expect(
      (
        await postQr(
          "decision",
          { sessionId: b.created.sessionId, action: "approve", challengeCode: pollB.challengeCode },
          { headers: mobileCookie() },
        )
      ).status,
    ).toBe(409)
    await expect(
      (await postQr("poll", { sessionId: b.created.sessionId, pkceVerifier: VERIFIER })).json(),
    ).resolves.toEqual({ status: "failed" })

    // Prod geo_unavailable fails closed.
    const c = await createAndScan({ clientType: "web" })
    const scanC = (await c.scanRes.json()) as { requireNumberMatch: boolean; numberChoices: string[] }
    expect(scanC.requireNumberMatch).toBe(true)
    expect(scanC.numberChoices).toHaveLength(3)
  })

  it("handles concurrent /poll exchanging race, cancel, reject, expiry, and 5-attempt cap", async () => {
    vi.useFakeTimers()
    const start = 1_790_000_000_000
    vi.setSystemTime(start)
    mockOttSuccess("ott_concurrent_secret_0123456789abcdef")

    // Direct exchanging observation AND atomic claimQrSigninExchange race-loser fallback both return 200 scanned.
    const r1 = await createAndScan({ createCf: SAME_CF, scanCf: SAME_CF })
    await postQr("decision", { sessionId: r1.created.sessionId, action: "approve" }, { headers: mobileCookie() })
    const claimSpy = vi.spyOn(queries.crossDeviceQrAuth, "claimQrSigninExchange").mockImplementationOnce(async () => {
      activeSqlite.prepare("UPDATE qr_signin_session SET status = 'exchanging' WHERE id = ?").run(r1.created.sessionId)
      return null
    })
    const raceLoser = await postQr("poll", { sessionId: r1.created.sessionId, pkceVerifier: VERIFIER })
    claimSpy.mockRestore()
    expect(raceLoser.status).toBe(200)
    await expect(raceLoser.json()).resolves.toEqual({
      status: "scanned",
      expiresAt: start + 90_000,
      requireNumberMatch: false,
    })
    const directExchanging = await postQr("poll", { sessionId: r1.created.sessionId, pkceVerifier: VERIFIER })
    expect(directExchanging.status).toBe(200)
    await expect(directExchanging.json()).resolves.toMatchObject({ status: "scanned" })

    // Reject & requester cancel.
    const r2 = await createAndScan({ clientType: "web", scannerClientType: "mobile_web" })
    expect(
      await statusOf("decision", { sessionId: r2.created.sessionId, action: "reject" }, { headers: mobileCookie() }),
    ).toBe(200)
    await expect(
      (await postQr("poll", { sessionId: r2.created.sessionId, pkceVerifier: VERIFIER })).json(),
    ).resolves.toEqual({ status: "rejected" })

    const r3 = await createAndScan({ clientType: "web" })
    expect((await postQr("cancel", { sessionId: r3.created.sessionId, pkceVerifier: WRONG_VERIFIER })).status).toBe(400)
    await expect(
      (await postQr("cancel", { sessionId: r3.created.sessionId, pkceVerifier: VERIFIER })).json(),
    ).resolves.toEqual({ status: "cancelled" })
    await expect(
      (await postQr("cancel", { sessionId: r3.created.sessionId, pkceVerifier: VERIFIER })).json(),
    ).resolves.toEqual({ status: "unchanged" })

    // 5 wrong PKCE verifier attempts kill approved session; 6th stays safe (400, no CHECK throw).
    const r4 = await createAndScan({ createCf: SAME_CF, scanCf: SAME_CF })
    await postQr("decision", { sessionId: r4.created.sessionId, action: "approve" }, { headers: mobileCookie() })
    for (let i = 0; i < 6; i += 1) {
      expect((await postQr("poll", { sessionId: r4.created.sessionId, pkceVerifier: WRONG_VERIFIER })).status).toBe(400)
    }
    const revoked = activeSqlite
      .prepare("SELECT status, failed_attempts, ott_ciphertext FROM qr_signin_session WHERE id = ?")
      .get(r4.created.sessionId) as { status: string; failed_attempts: number; ott_ciphertext: string | null }
    expect(revoked).toEqual({ status: "failed", failed_attempts: 5, ott_ciphertext: null })

    // 90s expiry blocks /scan and returns expired on /poll.
    const c5 = (await (
      await postQr("create", { pkceChallenge: await pkceChallenge(VERIFIER), clientType: "web" })
    ).json()) as { sessionId: string; qrUrl: string }
    vi.setSystemTime(start + 90_000)
    expect(
      (
        await postQr(
          "scan",
          { qrToken: c5.qrUrl.split("#t=")[1]!, scannerClientType: "mobile_app" },
          { headers: mobileCookie() },
        )
      ).status,
    ).toBe(400)
    await expect(
      (await postQr("poll", { sessionId: c5.sessionId, pkceVerifier: VERIFIER })).json(),
    ).resolves.toEqual({ status: "expired" })
  })

  it("blocks CSRF, cross-site fetch, open redirects, bots, deleted users, rate limits, and errors", async () => {
    const challenge = await pkceChallenge(VERIFIER)
    const sampleTok = `d_${"a".repeat(43)}`
    for (const redirectPath of ["https://evil.example/x", "//evil.example", "/c/preview/1", "/p/abc", "/api/x"]) {
      expect(await statusOf("create", { pkceChallenge: challenge, clientType: "web", redirectPath })).toBe(400)
    }

    mockCheckRateLimit.mockClear()
    expect(
      await statusOf("create", { pkceChallenge: challenge, clientType: "web" }, {
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      }),
    ).toBe(403)
    expect(
      await statusOf("create", { pkceChallenge: challenge, clientType: "web" }, {
        headers: { "Content-Type": "text/plain", Origin: BASE_URL },
      }),
    ).toBe(415)
    expect(mockCheckRateLimit).not.toHaveBeenCalled()

    // Sec-Fetch-Site: cross-site, bot actor header, and Bearer rejected.
    expect(
      await statusOf("scan", { qrToken: sampleTok, scannerClientType: "mobile_app" }, {
        headers: mobileCookie("mobile_tok", { "Sec-Fetch-Site": "cross-site" }),
      }),
    ).toBe(403)
    expect(
      await statusOf("decision", { sessionId: "a".repeat(22), action: "reject" }, {
        headers: mobileCookie("mobile_tok", { "Sec-Fetch-Site": "cross-site" }),
      }),
    ).toBe(403)
    expect(
      await statusOf("scan", { qrToken: sampleTok, scannerClientType: "mobile_app" }, {
        headers: mobileCookie("mobile_tok", { [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" }),
      }),
    ).toBe(403)
    expect(
      await statusOf("scan", { qrToken: sampleTok, scannerClientType: "mobile_app" }, {
        headers: { Origin: BASE_URL, Authorization: `Bearer aac_${"a".repeat(64)}` },
      }),
    ).toBe(401)

    // All 4 rate limits return 429 + Retry-After.
    const endpoints = [
      ["create", { pkceChallenge: challenge, clientType: "web" }, sameOrigin()],
      ["scan", { qrToken: sampleTok, scannerClientType: "mobile_app" }, mobileCookie()],
      ["decision", { sessionId: "a".repeat(22), action: "reject" }, mobileCookie()],
      ["poll", { sessionId: "a".repeat(22), pkceVerifier: VERIFIER }, sameOrigin()],
    ] as const
    for (const [route, payload, headers] of endpoints) {
      mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 25 })
      const rl = await postQr(route, payload, { headers })
      expect(rl.status).toBe(429)
      expect(rl.headers.get("Retry-After")).toBe("25")
    }

    // OTT generate failure, ACCOUNT_DELETED verify failure, and tampered ciphertext wipe.
    const r = await createAndScan({ createCf: SAME_CF, scanCf: SAME_CF })
    expect(
      await statusOf("scan", { qrToken: r.qrToken, scannerClientType: "mobile_web" }, { headers: mobileCookie() }),
    ).toBe(400)
    mockGetAuth.mockReturnValueOnce({
      api: { generateOneTimeToken: vi.fn(async () => { throw new Error("ott down") }) },
    })
    expect(
      await statusOf("decision", { sessionId: r.created.sessionId, action: "approve" }, { headers: mobileCookie() }),
    ).toBe(503)

    mockGetAuth.mockReturnValue({
      api: {
        generateOneTimeToken: vi.fn(async () => ({
          response: { token: "ott_deleted_user_secret_0123456789" },
          headers: new Headers(),
        })),
        verifyOneTimeToken: vi.fn(async () => {
          throw Object.assign(new Error("Account deleted"), { code: "ACCOUNT_DELETED" })
        }),
      },
    })
    await postQr("decision", { sessionId: r.created.sessionId, action: "approve" }, { headers: mobileCookie() })
    analyticsPoints = []
    expect(await statusOf("poll", { sessionId: r.created.sessionId, pkceVerifier: VERIFIER })).toBe(400)
    expect(analyticsPoints.some((p) => p.blobs[9] === "account_deleted_or_bot")).toBe(true)

    const rTamper = await createAndScan({ createCf: SAME_CF, scanCf: SAME_CF })
    await postQr("decision", { sessionId: rTamper.created.sessionId, action: "approve" }, { headers: mobileCookie() })
    activeSqlite
      .prepare("UPDATE qr_signin_session SET ott_ciphertext = ? WHERE id = ?")
      .run(`v1.${"a".repeat(16)}.${"b".repeat(40)}`, rTamper.created.sessionId)
    expect(await statusOf("poll", { sessionId: rTamper.created.sessionId, pkceVerifier: VERIFIER })).toBe(400)

    // Unknown IDs / missing config / broken D1 fail closed cleanly.
    const zId = "z".repeat(22)
    expect(
      await statusOf("scan", { qrToken: `d_${"z".repeat(43)}`, scannerClientType: "mobile_app" }, {
        headers: mobileCookie(),
      }),
    ).toBe(400)
    expect(await statusOf("poll", { sessionId: zId, pkceVerifier: VERIFIER })).toBe(400)
    expect(await statusOf("cancel", { sessionId: zId, pkceVerifier: VERIFIER })).toBe(400)
    expect(await statusOf("decision", { sessionId: zId, action: "approve" }, { headers: mobileCookie() })).toBe(409)
    expect(await statusOf("decision", { sessionId: zId, action: "reject" }, { headers: mobileCookie() })).toBe(409)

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
    const allRoutes = [
      ...endpoints,
      ["cancel", { sessionId: r.created.sessionId, pkceVerifier: VERIFIER }, sameOrigin()],
    ] as const
    for (const [route, payload, headers] of allRoutes) {
      expect(await statusOf(route, payload, { headers, env: { ...testEnv, BETTER_AUTH_SECRET: "" } })).toBe(503)
      expect(await statusOf(route, payload, { headers, env: { ...testEnv, DB: brokenD1 } })).toBe(503)
    }
  })

  it("emits qr_auth.exchange timeout at most once across sequential, concurrent, and race-expired /poll calls", async () => {
    vi.useFakeTimers()
    const start = 1_790_000_000_000
    vi.setSystemTime(start)
    mockOttSuccess("ott_timeout_dedupe_secret_0123456789")

    // 1. Sequential repeated /poll calls on expired pending session -> 200 expired every time, exactly 1 timeout WAE event.
    const c1 = (await (
      await postQr("create", { pkceChallenge: await pkceChallenge(VERIFIER), clientType: "web" })
    ).json()) as { sessionId: string }
    vi.setSystemTime(start + 90_000)
    analyticsPoints = []
    const claimSpy = vi.spyOn(queries.crossDeviceQrAuth, "claimQrSigninExpiredTimeout")
    for (let i = 0; i < 3; i += 1) {
      const res = await postQr("poll", { sessionId: c1.sessionId, pkceVerifier: VERIFIER })
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ status: "expired" })
    }
    // Repeat polls short-circuit on timeoutReportedAt !== null (0 extra D1 writes).
    expect(claimSpy).toHaveBeenCalledTimes(1)
    claimSpy.mockRestore()
    const pendingTimeouts = analyticsPoints.filter(
      (p) => p.blobs[1] === "qr_auth.exchange" && p.blobs[8] === "timeout",
    )
    expect(pendingTimeouts).toHaveLength(1)
    expect(pendingTimeouts[0]?.blobs[9]).toBe("session_expired_before_scan")
    expect(JSON.stringify(pendingTimeouts)).not.toContain(VERIFIER)
    expect(JSON.stringify(pendingTimeouts)).not.toContain(c1.sessionId)

    // 2. Concurrent Promise.all /poll calls on expired scanned session -> all 200 expired, exactly 1 timeout WAE event.
    const r2 = await createAndScan({ createCf: SAME_CF, scanCf: SAME_CF })
    vi.setSystemTime(start + 90_000 + 120_000)
    analyticsPoints = []
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => postQr("poll", { sessionId: r2.created.sessionId, pkceVerifier: VERIFIER })),
    )
    for (const res of concurrent) {
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ status: "expired" })
    }
    const scannedTimeouts = analyticsPoints.filter(
      (p) => p.blobs[1] === "qr_auth.exchange" && p.blobs[8] === "timeout",
    )
    expect(scannedTimeouts).toHaveLength(1)
    expect(scannedTimeouts[0]?.blobs[9]).toBe("session_expired_before_confirm")
    expect(JSON.stringify(scannedTimeouts)).not.toContain("human_1")
    expect(JSON.stringify(scannedTimeouts)).not.toContain("alice@example.com")

    // 3. Exchange race-loser observing expiry emits timeout once; subsequent poll emits 0 more.
    const r3 = await createAndScan({ createCf: SAME_CF, scanCf: SAME_CF })
    await postQr("decision", { sessionId: r3.created.sessionId, action: "approve" }, { headers: mobileCookie() })
    analyticsPoints = []
    const raceClaimSpy = vi
      .spyOn(queries.crossDeviceQrAuth, "claimQrSigninExchange")
      .mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 120_000)
        return null
      })
    const raceExpired = await postQr("poll", { sessionId: r3.created.sessionId, pkceVerifier: VERIFIER })
    raceClaimSpy.mockRestore()
    expect(raceExpired.status).toBe(200)
    await expect(raceExpired.json()).resolves.toEqual({ status: "expired" })
    const afterRace = await postQr("poll", { sessionId: r3.created.sessionId, pkceVerifier: VERIFIER })
    expect(afterRace.status).toBe(200)
    await expect(afterRace.json()).resolves.toEqual({ status: "expired" })
    expect(
      analyticsPoints.filter((p) => p.blobs[1] === "qr_auth.exchange" && p.blobs[8] === "timeout"),
    ).toHaveLength(1)

    // 4. DB failure during claim fails closed on metric emission while preserving 200 expired.
    const c4 = (await (
      await postQr("create", { pkceChallenge: await pkceChallenge(VERIFIER), clientType: "desktop" })
    ).json()) as { sessionId: string }
    vi.setSystemTime(Date.now() + 90_000)
    analyticsPoints = []
    const failLatchSpy = vi
      .spyOn(queries.crossDeviceQrAuth, "claimQrSigninExpiredTimeout")
      .mockRejectedValueOnce(new Error("d1 write hiccup"))
    const errRes = await postQr("poll", { sessionId: c4.sessionId, pkceVerifier: VERIFIER })
    failLatchSpy.mockRestore()
    expect(errRes.status).toBe(200)
    await expect(errRes.json()).resolves.toEqual({ status: "expired" })
    expect(
      analyticsPoints.filter((p) => p.blobs[1] === "qr_auth.exchange" && p.blobs[8] === "timeout"),
    ).toHaveLength(0)
  })
})
