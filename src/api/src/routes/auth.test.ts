import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockGetAuth = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockRegisterAttempt = vi.fn()
const mockCancelAttempt = vi.fn()
const mockClaimExchange = vi.fn()
const mockFailExchange = vi.fn()
const mockFinishExchange = vi.fn()
const mockGetAttemptStatus = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/better-auth", async () => {
  const actual = await vi.importActual<typeof import("../services/better-auth")>("../services/better-auth")
  return {
    ...actual,
    getAuth: (...args: unknown[]) => mockGetAuth(...args),
  }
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
      nativeOauth: {
        ...actual.queries.nativeOauth,
        registerAttempt: (...args: unknown[]) => mockRegisterAttempt(...args),
        cancelAttempt: (...args: unknown[]) => mockCancelAttempt(...args),
        claimExchange: (...args: unknown[]) => mockClaimExchange(...args),
        failExchange: (...args: unknown[]) => mockFailExchange(...args),
        finishExchange: (...args: unknown[]) => mockFinishExchange(...args),
        getAttemptStatus: (...args: unknown[]) => mockGetAttemptStatus(...args),
      },
    },
  }
})

import { app } from "../app"

const testEnv = {
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: "auth-route-test-secret",
  BETTER_AUTH_URL: "https://alook.ai",
  GITHUB_CLIENT_ID: "gh-client-id",
  GITHUB_CLIENT_SECRET: "gh-client-secret",
  DEV_WS_DO_URL: "http://127.0.0.1:8789",
} as ApiEnv

const validAttemptId = "a".repeat(22)
const validState = "s".repeat(43)
const validVerifier = "v".repeat(43)

describe("auth, native OAuth, and ws/token routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
  })

  it("blocks server-only Better Auth routes with 404 before invoking auth.handler", async () => {
    const handler = vi.fn()
    mockGetAuth.mockReturnValue({ handler })

    const ottRes = await app.request(
      "https://alook.ai/api/auth/one-time-token/generate",
      { method: "POST" },
      testEnv,
    )
    expect(ottRes.status).toBe(404)
    expect(ottRes.headers.get("Cache-Control")).toBe("no-store, max-age=0")
    expect(handler).not.toHaveBeenCalled()

    const otpCheckRes = await app.request(
      "https://alook.ai/api/auth/email-otp/check-verification-otp",
      { method: "POST" },
      testEnv,
    )
    expect(otpCheckRes.status).toBe(404)
    expect(handler).not.toHaveBeenCalled()
  })

  it("delegates GET/POST /api/auth/* to Better Auth without duplicating Set-Cookie headers", async () => {
    const handler = vi.fn(async () => {
      const headers = new Headers({ "Content-Type": "application/json" })
      headers.append("Set-Cookie", "better-auth.session_data=signed.payload; Path=/; HttpOnly; SameSite=Lax")
      return new Response(JSON.stringify({ session: { id: "s1" }, user: { id: "u1" } }), {
        status: 200,
        headers,
      })
    })
    mockGetAuth.mockReturnValue({ handler })

    const res = await app.request(
      "https://alook.ai/api/auth/get-session?disableCookieCache=true",
      { method: "GET" },
      testEnv,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("X-Request-ID")).toBeTruthy()
    expect(res.headers.getSetCookie()).toEqual([
      "better-auth.session_data=signed.payload; Path=/; HttpOnly; SameSite=Lax",
    ])
  })

  it("registers, cancels, checks status, and exchanges native OAuth attempts", async () => {
    mockRegisterAttempt.mockResolvedValue(undefined)
    const attemptRes = await app.request(
      "https://alook.ai/api/auth/native/attempt",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: validAttemptId,
          stateHash: "a".repeat(64),
          codeChallenge: "b".repeat(43),
          instanceKeyHash: "c".repeat(64),
          platform: "macos",
          provider: "github",
          redirectPath: "/c/me",
        }),
      },
      testEnv,
    )
    expect(attemptRes.status).toBe(200)
    await expect(attemptRes.json()).resolves.toEqual({
      startUrl: `https://alook.ai/auth/native/start?attempt=${encodeURIComponent(validAttemptId)}`,
    })

    mockCancelAttempt.mockResolvedValue({ id: validAttemptId })
    const cancelRes = await app.request(
      "https://alook.ai/api/auth/native/cancel",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: validAttemptId,
          state: validState,
          verifier: validVerifier,
        }),
      },
      testEnv,
    )
    expect(cancelRes.status).toBe(200)
    await expect(cancelRes.json()).resolves.toEqual({ status: "cancelled" })

    mockGetAttemptStatus.mockResolvedValue({
      status: "failed",
      failureCode: "provider_error",
      attemptExpiresAt: Date.now() + 60_000,
    })
    const statusRes = await app.request(
      "https://alook.ai/api/auth/native/status",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: validAttemptId,
          state: validState,
          verifier: validVerifier,
        }),
      },
      testEnv,
    )
    expect(statusRes.status).toBe(200)
    await expect(statusRes.json()).resolves.toEqual({
      status: "failed",
      failure: "provider_error",
    })

    const exchangeHeaders = new Headers()
    exchangeHeaders.append("Set-Cookie", "better-auth.session_token=tok.sig; Path=/; HttpOnly")
    mockClaimExchange.mockResolvedValue({ id: validAttemptId, provider: "github", isNewUser: false })
    mockFinishExchange.mockResolvedValue({
      authKind: "signin",
      provider: "github",
      redirectPath: "/c/me",
    })
    mockGetAuth.mockReturnValue({
      api: {
        verifyOneTimeToken: vi.fn(async () => ({ headers: exchangeHeaders })),
      },
    })
    const exchangeRes = await app.request(
      "https://alook.ai/api/auth/native/exchange",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          attemptId: validAttemptId,
          state: validState,
          verifier: validVerifier,
          code: "x".repeat(32),
        }),
      },
      testEnv,
    )
    expect(exchangeRes.status).toBe(200)
    await expect(exchangeRes.json()).resolves.toEqual({ redirectPath: "/c/me" })
    expect(exchangeRes.headers.getSetCookie().some((c) => c.startsWith("better-auth.session_token="))).toBe(true)
    expect(exchangeRes.headers.getSetCookie().some((c) => c.startsWith("is_sign_in=github"))).toBe(true)
  })

  it("issues ws/token for authenticated sessions and preserves Set-Cookie headers", async () => {
    const authHeaders = new Headers({ "Content-Type": "application/json" })
    authHeaders.append("Set-Cookie", "better-auth.session_data=refreshed; Path=/; HttpOnly")
    const getSession = vi.fn(async () =>
      new Response(
        JSON.stringify({
          user: { id: "u1" },
          session: { token: "ws-sess-tok" },
        }),
        { status: 200, headers: authHeaders },
      ),
    )
    mockGetAuth.mockReturnValue({ api: { getSession } })

    const res = await app.request("https://alook.ai/api/ws/token?refresh=1", undefined, testEnv)
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      userId: "u1",
      token: "ws-sess-tok",
      wsPort: 8789,
    })
    expect(res.headers.getSetCookie()).toEqual([
      "better-auth.session_data=refreshed; Path=/; HttpOnly",
    ])
    expect(getSession).toHaveBeenCalledWith(
      expect.objectContaining({
        asResponse: true,
        query: { disableCookieCache: true },
      }),
    )
    expect(res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(res.headers.get("Vary")).toBe("Cookie")

    // RedTeam #1: even without ?refresh=1, disableCookieCache is enforced and 401 carries private no-store + Vary: Cookie
    getSession.mockResolvedValueOnce(
      new Response("null", { status: 200, headers: { "Content-Type": "application/json" } }),
    )
    const unauthRes = await app.request("https://alook.ai/api/ws/token", undefined, testEnv)
    expect(unauthRes.status).toBe(401)
    expect(unauthRes.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(unauthRes.headers.get("Vary")).toBe("Cookie")
    expect(getSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        asResponse: true,
        query: { disableCookieCache: true },
      }),
    )
  })

  it("serves public GET /api/auth/config for prod, dev OTP, Apple flags, and fails closed on partial Apple config", async () => {
    const prodRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      { ...testEnv, NODE_ENV: "production" },
    )
    expect(prodRes.status).toBe(200)
    expect(prodRes.headers.get("Cache-Control")).toBe("public, max-age=300")
    await expect(prodRes.json()).resolves.toEqual({ isProd: true, appleEnabled: false })

    const devAppleRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      {
        ...testEnv,
        NODE_ENV: "development",
        APPLE_CLIENT_ID: "ai.alook.web",
        APPLE_TEAM_ID: "TEAM123456",
        APPLE_KEY_ID: "KEY1234567",
        APPLE_PRIVATE_KEY: "private-key-never-exposed",
      },
    )
    expect(devAppleRes.status).toBe(200)
    expect(devAppleRes.headers.get("Cache-Control")).toBe("no-store")
    const devAppleText = await devAppleRes.text()
    expect(JSON.parse(devAppleText)).toEqual({ isProd: false, appleEnabled: true })
    expect(devAppleText).not.toContain("private-key-never-exposed")

    const devOtpRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      { ...testEnv, NODE_ENV: "development", DEV_AUTH_OTP: "1" },
    )
    expect(devOtpRes.status).toBe(200)
    await expect(devOtpRes.json()).resolves.toEqual({ isProd: true, appleEnabled: false })

    const partialAppleRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      { ...testEnv, NODE_ENV: "production", APPLE_CLIENT_ID: "ai.alook.web" },
    )
    expect(partialAppleRes.status).toBe(500)
  })
})
