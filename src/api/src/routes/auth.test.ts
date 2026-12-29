import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, verifySdkWsTicket } from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockGetAuth = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockRegisterAttempt = vi.fn()
const mockCancelAttempt = vi.fn()
const mockClaimExchange = vi.fn()
const mockFailExchange = vi.fn()
const mockFinishExchange = vi.fn()
const mockGetAttemptStatus = vi.fn()
const mockEnrichUserAttribution = vi.fn()
const mockAuthenticateSdkAccessCode = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/better-auth", async () => {
  const actual = await vi.importActual<typeof import("../services/better-auth")>("../services/better-auth")
  return { ...actual, getAuth: (...args: unknown[]) => mockGetAuth(...args) }
})
vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    nativeOauth: {
      registerAttempt: (...args: unknown[]) => mockRegisterAttempt(...args),
      cancelAttempt: (...args: unknown[]) => mockCancelAttempt(...args),
      claimExchange: (...args: unknown[]) => mockClaimExchange(...args),
      failExchange: (...args: unknown[]) => mockFailExchange(...args),
      finishExchange: (...args: unknown[]) => mockFinishExchange(...args),
      getAttemptStatus: (...args: unknown[]) => mockGetAttemptStatus(...args),
    },
    productAnalytics: {
      enrichUserAttribution: (...args: unknown[]) => mockEnrichUserAttribution(...args),
    },
    automation: {
      authenticateSdkAccessCode: (...args: unknown[]) => mockAuthenticateSdkAccessCode(...args),
    },
  }),
)

import { app } from "../app"
import { resolveSdkRouteAccess } from "../middleware/auth"

const testEnv = {
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: "auth-route-test-secret",
  BETTER_AUTH_URL: "https://alook.ai",
  GITHUB_CLIENT_ID: "gh-client-id",
  GITHUB_CLIENT_SECRET: "gh-client-secret",
  DEV_WS_DO_URL: "http://127.0.0.1:8789",
} as ApiEnv

const prodEnv: ApiEnv = { ...testEnv, NODE_ENV: "production" }
const validAttemptId = "a".repeat(22)
const validState = "s".repeat(43)
const validVerifier = "v".repeat(43)

const defaultAttemptPayload = {
  attemptId: validAttemptId,
  stateHash: "a".repeat(64),
  codeChallenge: "b".repeat(43),
  instanceKeyHash: "c".repeat(64),
  platform: "macos",
  provider: "github",
  redirectPath: "/c/me",
}

const defaultNativeProof = {
  attemptId: validAttemptId,
  state: validState,
  verifier: validVerifier,
}

const defaultAuthConfig = {
  isProd: true,
  appleEnabled: false,
  githubEnabled: true,
  googleEnabled: false,
  turnstileSiteKey: null as string | null,
  localPasswordRequired: false,
  selfHosted: false,
  billingEnabled: true,
}

const postJson = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  env: ApiEnv = testEnv,
) =>
  app.request(
    `https://alook.ai${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    env,
  )

const postNativeAuth = (action: string, body: unknown, env: ApiEnv = testEnv) =>
  postJson(`/api/auth/native/${action}`, body, { Origin: "https://alook.ai" }, env)

const postOtpSend = (
  body: unknown,
  headers: Record<string, string> = {},
  env: ApiEnv = prodEnv,
) => postJson("/api/auth/email-otp/send-verification-otp", body, headers, env)

describe("auth, native OAuth, and ws/token routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
  })

  it("blocks server-only Better Auth routes with 404 before invoking auth.handler", async () => {
    const handler = vi.fn()
    mockGetAuth.mockReturnValue({ handler })

    const ottRes = await app.request("https://alook.ai/api/auth/one-time-token/generate", { method: "POST" }, testEnv)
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

    const res = await app.request("https://alook.ai/api/auth/get-session?disableCookieCache=true", { method: "GET" }, testEnv)
    expect(res.status).toBe(200)
    expect(res.headers.get("X-Request-ID")).toBeTruthy()
    expect(res.headers.getSetCookie()).toEqual([
      "better-auth.session_data=signed.payload; Path=/; HttpOnly; SameSite=Lax",
    ])
  })

  it("registers, cancels, checks status, and exchanges native OAuth attempts", async () => {
    mockRegisterAttempt.mockResolvedValue(undefined)
    const attemptRes = await postNativeAuth("attempt", defaultAttemptPayload)
    expect(attemptRes.status).toBe(200)
    await expect(attemptRes.json()).resolves.toEqual({
      startUrl: `https://alook.ai/auth/native/start?attempt=${encodeURIComponent(validAttemptId)}`,
    })

    mockCancelAttempt.mockResolvedValue({ id: validAttemptId })
    const cancelRes = await postNativeAuth("cancel", defaultNativeProof)
    expect(cancelRes.status).toBe(200)
    await expect(cancelRes.json()).resolves.toEqual({ status: "cancelled" })

    mockGetAttemptStatus.mockResolvedValue({
      status: "failed",
      failureCode: "provider_error",
      attemptExpiresAt: Date.now() + 60_000,
    })
    const statusRes = await postNativeAuth("status", defaultNativeProof)
    expect(statusRes.status).toBe(200)
    await expect(statusRes.json()).resolves.toEqual({ status: "failed", failure: "provider_error" })

    const exchangeHeaders = new Headers()
    exchangeHeaders.append("Set-Cookie", "better-auth.session_token=tok.sig; Path=/; HttpOnly")
    mockClaimExchange.mockResolvedValue({ id: validAttemptId, provider: "github", isNewUser: false })
    mockFinishExchange.mockResolvedValue({ authKind: "signin", provider: "github", redirectPath: "/c/me" })
    mockGetAuth.mockReturnValue({
      api: { verifyOneTimeToken: vi.fn(async () => ({ headers: exchangeHeaders })) },
    })
    const exchangeRes = await postNativeAuth("exchange", { ...defaultNativeProof, code: "x".repeat(32) })
    expect(exchangeRes.status).toBe(200)
    await expect(exchangeRes.json()).resolves.toEqual({ redirectPath: "/c/me" })
    expect(exchangeRes.headers.getSetCookie().some((c) => c.startsWith("better-auth.session_token="))).toBe(true)
    expect(exchangeRes.headers.getSetCookie().some((c) => c.startsWith("is_sign_in=github"))).toBe(true)
    expect(mockEnrichUserAttribution).not.toHaveBeenCalled()

    mockRegisterAttempt.mockClear()
    const taintedAttemptRes = await postNativeAuth("attempt", {
      ...defaultAttemptPayload,
      redirectPath: "/c?__alook_schema_update=26%3Ab1&__alook_update_budget=1",
    })
    expect(taintedAttemptRes.status).toBe(200)
    expect(mockRegisterAttempt).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ redirectPath: "/c" }),
    )

    mockClaimExchange.mockResolvedValueOnce({ id: validAttemptId, provider: "github", isNewUser: false })
    mockFinishExchange.mockResolvedValueOnce({
      authKind: "signin",
      provider: "github",
      redirectPath: "/c/me?tab=bots&__alook_schema_update=26%3Ab1&__alook_update_budget=2",
    })
    mockGetAuth.mockReturnValueOnce({
      api: { verifyOneTimeToken: vi.fn(async () => ({ headers: exchangeHeaders })) },
    })
    const taintedExchangeRes = await postNativeAuth("exchange", {
      ...defaultNativeProof,
      code: "w".repeat(32),
    })
    expect(taintedExchangeRes.status).toBe(200)
    await expect(taintedExchangeRes.json()).resolves.toEqual({ redirectPath: "/c/me?tab=bots" })

    for (const signupCase of [
      { provider: "google", platform: "macos", userId: "u_desktop_1", entrySource: "desktop", codeChar: "y" },
      { provider: "apple", platform: "ios", userId: "u_mobile_1", entrySource: "mobile", codeChar: "z" },
    ] as const) {
      mockClaimExchange.mockResolvedValueOnce({ id: validAttemptId, provider: signupCase.provider, isNewUser: true })
      mockFinishExchange.mockResolvedValueOnce({
        authKind: "signup",
        platform: signupCase.platform,
        provider: signupCase.provider,
        redirectPath: "/c/me",
      })
      mockGetAuth.mockReturnValueOnce({
        api: {
          verifyOneTimeToken: vi.fn(async () => ({
            headers: exchangeHeaders,
            response: { user: { id: signupCase.userId } },
          })),
        },
      })
      const signupRes = await postNativeAuth("exchange", {
        ...defaultNativeProof,
        code: signupCase.codeChar.repeat(32),
      })
      expect(signupRes.status).toBe(200)
      expect(mockEnrichUserAttribution).toHaveBeenLastCalledWith(
        { kind: "primary-db" },
        expect.objectContaining({
          userId: signupCase.userId,
          entrySource: signupCase.entrySource,
          clientType: signupCase.entrySource,
          signupMethod: signupCase.provider,
        }),
      )
    }

    // Fresh mobile signin retry (<= 30m) enriches mobile attribution without flipping is_sign_in cookie
    mockEnrichUserAttribution.mockClear()
    mockClaimExchange.mockResolvedValueOnce({ id: validAttemptId, provider: "google", isNewUser: false })
    mockFinishExchange.mockResolvedValueOnce({
      authKind: "signin",
      platform: "android",
      provider: "google",
      redirectPath: "/c/me",
    })
    mockGetAuth.mockReturnValueOnce({
      api: {
        verifyOneTimeToken: vi.fn(async () => ({
          headers: exchangeHeaders,
          response: {
            user: {
              id: "u_mobile_retry",
              createdAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
            },
          },
        })),
      },
    })
    const mobileRetryRes = await postNativeAuth("exchange", {
      ...defaultNativeProof,
      code: "m".repeat(32),
    })
    expect(mobileRetryRes.status).toBe(200)
    expect(mobileRetryRes.headers.getSetCookie().some((c) => c.startsWith("is_sign_in=google"))).toBe(true)
    expect(mobileRetryRes.headers.getSetCookie().some((c) => c.startsWith("is_new_signup="))).toBe(false)
    expect(mockEnrichUserAttribution).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_mobile_retry",
        entrySource: "mobile",
        clientType: "mobile",
        signupMethod: "google",
        maxAccountAgeMs: 30 * 60 * 1000,
      }),
    )

    // Returning mobile signin (> 30m old) short-circuits before touching attribution
    mockEnrichUserAttribution.mockClear()
    mockClaimExchange.mockResolvedValueOnce({ id: validAttemptId, provider: "apple", isNewUser: false })
    mockFinishExchange.mockResolvedValueOnce({
      authKind: "signin",
      platform: "ios",
      provider: "apple",
      redirectPath: "/c/me",
    })
    mockGetAuth.mockReturnValueOnce({
      api: {
        verifyOneTimeToken: vi.fn(async () => ({
          headers: exchangeHeaders,
          response: {
            user: {
              id: "u_mobile_old",
              createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
            },
          },
        })),
      },
    })
    const oldMobileRes = await postNativeAuth("exchange", {
      ...defaultNativeProof,
      code: "o".repeat(32),
    })
    expect(oldMobileRes.status).toBe(200)
    expect(mockEnrichUserAttribution).not.toHaveBeenCalled()

    // Desktop signin with user.id does not enrich attribution
    mockEnrichUserAttribution.mockClear()
    mockClaimExchange.mockResolvedValueOnce({ id: validAttemptId, provider: "github", isNewUser: false })
    mockFinishExchange.mockResolvedValueOnce({
      authKind: "signin",
      platform: "macos",
      provider: "github",
      redirectPath: "/c/me",
    })
    mockGetAuth.mockReturnValueOnce({
      api: {
        verifyOneTimeToken: vi.fn(async () => ({
          headers: exchangeHeaders,
          response: {
            user: {
              id: "u_desktop_signin",
              createdAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
            },
          },
        })),
      },
    })
    const desktopSigninRes = await postNativeAuth("exchange", {
      ...defaultNativeProof,
      code: "d".repeat(32),
    })
    expect(desktopSigninRes.status).toBe(200)
    expect(mockEnrichUserAttribution).not.toHaveBeenCalled()
  })

  it("issues ws/token for authenticated sessions and preserves Set-Cookie headers", async () => {
    const authHeaders = new Headers({ "Content-Type": "application/json" })
    authHeaders.append("Set-Cookie", "better-auth.session_data=refreshed; Path=/; HttpOnly")
    const getSession = vi.fn(async () =>
      new Response(JSON.stringify({ user: { id: "u1" }, session: { token: "ws-sess-tok" } }), {
        status: 200,
        headers: authHeaders,
      }),
    )
    mockGetAuth.mockReturnValue({ api: { getSession } })

    const res = await app.request("https://alook.ai/api/ws/token?refresh=1", undefined, testEnv)
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ userId: "u1", token: "ws-sess-tok", wsPort: 8789 })
    expect(res.headers.getSetCookie()).toEqual(["better-auth.session_data=refreshed; Path=/; HttpOnly"])
    expect(getSession).toHaveBeenCalledWith(expect.objectContaining({ asResponse: true, query: { disableCookieCache: true } }))
    expect(res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(res.headers.get("Vary")).toBe("Cookie, Authorization")

    // RedTeam #1: even without ?refresh=1, disableCookieCache is enforced and 401 carries private no-store + Vary: Cookie
    getSession.mockResolvedValueOnce(new Response("null", { status: 200, headers: { "Content-Type": "application/json" } }))
    const unauthRes = await app.request("https://alook.ai/api/ws/token", undefined, testEnv)
    expect(unauthRes.status).toBe(401)

    const withCookieRes = await app.request(
      "https://alook.ai/api/ws/token",
      { headers: { Cookie: makeSignedSessionCookie(testEnv.BETTER_AUTH_SECRET!, "ws-sess-tok") } },
      testEnv,
    )
    expect(withCookieRes.status).toBe(200)
    expect(withCookieRes.headers.getSetCookie().some((c) => c.startsWith("__Secure-alook_analytics_uid=v1.u1."))).toBe(true)

    const signOutHandler = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 }))
    mockGetAuth.mockReturnValue({ handler: signOutHandler })
    const signOutRes = await app.request("https://alook.ai/api/auth/sign-out", { method: "POST" }, testEnv)
    expect(signOutRes.status).toBe(200)
    expect(signOutRes.headers.getSetCookie().some((c) => c.startsWith("__Secure-alook_analytics_uid=; Max-Age=0"))).toBe(true)
    expect(signOutRes.headers.getSetCookie()).toContain(
      "__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure",
    )
    const httpDevSignOut = await app.request(
      "http://localhost:3000/api/auth/sign-out",
      { method: "POST" },
      { ...testEnv, NODE_ENV: "development" },
    )
    expect(httpDevSignOut.headers.getSetCookie()).toContain(
      "alook_ft=; Path=/; Max-Age=0; SameSite=Lax",
    )
    const httpProdSignOut = await app.request(
      "http://localhost:3000/api/auth/sign-out",
      { method: "POST" },
      prodEnv,
    )
    expect(httpProdSignOut.headers.getSetCookie()).toContain(
      "__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure",
    )
    expect(unauthRes.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    expect(unauthRes.headers.get("Vary")).toBe("Cookie, Authorization")
    expect(getSession).toHaveBeenLastCalledWith(expect.objectContaining({ asResponse: true, query: { disableCookieCache: true } }))
  })

  it("maps Better Auth 5xx and thrown D1 overload on GET /api/ws/token to 503 with Retry-After while preserving 4xx", async () => {
    const cancel = vi.fn(async () => undefined)
    const getSession = vi.fn(async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"code":"INTERNAL_SERVER_ERROR"}'))
          },
          cancel,
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      ),
    )
    mockGetAuth.mockReturnValue({ api: { getSession } })

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const ba500Res = await app.request("https://alook.ai/api/ws/token", undefined, testEnv)
      expect(ba500Res.status).toBe(503)
      expect(ba500Res.headers.get("Retry-After")).toBe("1")
      expect(ba500Res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
      expect(ba500Res.headers.get("Vary")).toBe("Cookie, Authorization")
      await expect(ba500Res.json()).resolves.toEqual({ error: "session validation failed" })
      expect(cancel).toHaveBeenCalledOnce()
      expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
        level: "warn",
        service: "api-ws-token",
        msg: "ws_token_session_upstream_5xx",
        status: 500,
      }))

      getSession.mockResolvedValueOnce(
        new Response("busy", { status: 503, headers: { "Retry-After": " 5 " } }),
      )
      const ba503Res = await app.request("https://alook.ai/api/ws/token", undefined, testEnv)
      expect(ba503Res.status).toBe(503)
      expect(ba503Res.headers.get("Retry-After")).toBe("5")

      getSession.mockResolvedValueOnce(
        new Response("busy", { status: 503, headers: { "Retry-After": "   " } }),
      )
      const baWhitespaceRes = await app.request("https://alook.ai/api/ws/token", undefined, testEnv)
      expect(baWhitespaceRes.status).toBe(503)
      expect(baWhitespaceRes.headers.get("Retry-After")).toBe("1")

      getSession.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "rate limited" }), { status: 429 }),
      )
      const ba429Res = await app.request("https://alook.ai/api/ws/token", undefined, testEnv)
      expect(ba429Res.status).toBe(429)
      expect(ba429Res.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
      expect(ba429Res.headers.get("Vary")).toBe("Cookie, Authorization")

      warnSpy.mockClear()
      getSession.mockRejectedValueOnce(makeD1Error("d1_overloaded"))
      const thrownRes = await app.request("https://alook.ai/api/ws/token", undefined, testEnv)
      expect(thrownRes.status).toBe(503)
      expect(thrownRes.headers.get("Retry-After")).toBe("2")
      expect(warnSpy).toHaveBeenCalledOnce()
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("serves public GET /api/auth/config for prod, dev OTP, Apple flags, and fails closed on partial Apple config", async () => {
    const getConfig = (envOverride: Partial<ApiEnv>) =>
      app.request("https://alook.ai/api/auth/config", undefined, { ...testEnv, ...envOverride })

    const prodRes = await getConfig({ NODE_ENV: "production" })
    expect(prodRes.status).toBe(200)
    expect(prodRes.headers.get("Cache-Control")).toBe("public, max-age=300")
    await expect(prodRes.json()).resolves.toEqual(defaultAuthConfig)

    const prodOauthRes = await getConfig({
      NODE_ENV: "production",
      GITHUB_CLIENT_ID: "gh_id",
      GITHUB_CLIENT_SECRET: "gh_secret",
      GOOGLE_CLIENT_ID: "google_id",
      GOOGLE_CLIENT_SECRET: "google_secret",
    })
    expect(prodOauthRes.status).toBe(200)
    await expect(prodOauthRes.json()).resolves.toEqual({ ...defaultAuthConfig, googleEnabled: true })

    const devAppleRes = await getConfig({
      NODE_ENV: "development",
      APPLE_CLIENT_ID: "ai.alook.web",
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_KEY_ID: "KEY1234567",
      APPLE_PRIVATE_KEY: "private-key-never-exposed",
    })
    expect(devAppleRes.status).toBe(200)
    expect(devAppleRes.headers.get("Cache-Control")).toBe("no-store")
    const devAppleText = await devAppleRes.text()
    expect(JSON.parse(devAppleText)).toEqual({ ...defaultAuthConfig, isProd: false, appleEnabled: true })
    expect(devAppleText).not.toContain("private-key-never-exposed")

    const devOtpRes = await getConfig({ NODE_ENV: "development", DEV_AUTH_OTP: "1" })
    expect(devOtpRes.status).toBe(200)
    await expect(devOtpRes.json()).resolves.toEqual(defaultAuthConfig)

    // Turnstile site key is exposed ONLY when BOTH site key and secret key are set, and secret is never exposed.
    const bothTurnstileRes = await getConfig({
      NODE_ENV: "production",
      TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
      TURNSTILE_SECRET_KEY: "turnstile-secret-never-exposed",
    })
    expect(bothTurnstileRes.status).toBe(200)
    const bothTurnstileText = await bothTurnstileRes.text()
    expect(JSON.parse(bothTurnstileText)).toEqual({
      ...defaultAuthConfig,
      turnstileSiteKey: "1x00000000000000000000AA",
    })
    expect(bothTurnstileText).not.toContain("turnstile-secret-never-exposed")

    for (const partialTurnstileEnv of [
      { NODE_ENV: "production", TURNSTILE_SITE_KEY: "1x00000000000000000000AA" },
      { NODE_ENV: "production", TURNSTILE_SECRET_KEY: "turnstile-secret-only" },
    ]) {
      const partialRes = await getConfig(partialTurnstileEnv)
      expect(partialRes.status).toBe(200)
      await expect(partialRes.json()).resolves.toEqual(defaultAuthConfig)
    }

    const partialAppleRes = await getConfig({ NODE_ENV: "production", APPLE_CLIENT_ID: "ai.alook.web" })
    expect(partialAppleRes.status).toBe(500)
  })

  it("rate limits POST /api/auth/sign-in/email-otp per IP (trusting CF-Connecting-IP in prod) before auth.handler", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }))
    mockGetAuth.mockReturnValue({ handler })
    const postOtpVerify = (headers: Record<string, string>, otp = "000000") =>
      postJson("/api/auth/sign-in/email-otp", { email: "alice@gmail.com", otp }, headers, prodEnv)
    const verifyIpKeys = () =>
      mockCheckRateLimit.mock.calls.filter((call) => call[1] === "auth:otpVerifyIp").map((call) => call[2])

    await postOtpVerify({ "CF-Connecting-IP": "198.51.100.77", "X-Forwarded-For": "1.1.1.1" }, "000000")
    await postOtpVerify({ "CF-Connecting-IP": "198.51.100.77", "X-Forwarded-For": "2.2.2.2" }, "111111")
    expect(verifyIpKeys()).toHaveLength(2)
    expect(verifyIpKeys()[0]).toBe(verifyIpKeys()[1])

    // IPv6 /64 prefix and IPv4-mapped IPv6 normalize into the same bucket key.
    for (const pair of [
      ["2001:db8:1:2::1", "2001:db8:1:2::beef"],
      ["::ffff:198.51.100.1", "198.51.100.1"],
    ]) {
      mockCheckRateLimit.mockClear()
      for (const ip of pair) await postOtpVerify({ "CF-Connecting-IP": ip })
      const keys = verifyIpKeys()
      expect(keys).toHaveLength(2)
      expect(keys[0]).toBe(keys[1])
    }

    handler.mockClear()
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 300 })

    const res = await postOtpVerify({ "CF-Connecting-IP": "198.51.100.77" })
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("300")
    await expect(res.json()).resolves.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    expect(mockCheckRateLimit).toHaveBeenCalledWith(expect.anything(), "auth:otpVerifyIp", expect.any(String))
    expect(handler).not.toHaveBeenCalled()
  })

  it("enforces Cloudflare Turnstile fail-closed on OTP send when TURNSTILE_SECRET_KEY is configured, exempts APP_REVIEW_EMAIL and native OAuth, and skips when unconfigured", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }))
    mockGetAuth.mockReturnValue({ handler })
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    try {
      const turnstileEnv: ApiEnv = {
        ...prodEnv,
        TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        TURNSTILE_SECRET_KEY: "test-turnstile-secret-never-logged",
        APP_REVIEW_EMAIL: "review@alook.ai",
      }
      const aliceSignIn = { email: "alice@gmail.com", type: "sign-in" }

      // 1) Configured + missing token -> 400 TURNSTILE_REQUIRED, zero fetch / zero auth.handler
      const missingRes = await postOtpSend(aliceSignIn, { "CF-Connecting-IP": "198.51.100.21" }, turnstileEnv)
      expect(missingRes.status).toBe(400)
      await expect(missingRes.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()

      // 2) Configured + valid token + matching hostname -> siteverify called with form body -> passes to auth.handler
      fetchSpy.mockResolvedValueOnce(Response.json({ success: true, hostname: "alook.ai" }))
      const passRes = await postOtpSend(
        aliceSignIn,
        { "CF-Connecting-IP": "198.51.100.22", "X-Turnstile-Token": "tok-valid-123" },
        turnstileEnv,
      )
      expect(passRes.status).toBe(200)
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("response=tok-valid-123"),
        }),
      )
      expect(String(fetchSpy.mock.calls[0]?.[1]?.body)).toContain("remoteip=198.51.100.22")
      expect(handler).toHaveBeenCalledTimes(1)

      // 2b) Token > 2048 chars -> rejected locally with 403 TURNSTILE_FAILED and 0 outbound fetch
      fetchSpy.mockClear()
      const oversizedTokenRes = await postOtpSend(
        aliceSignIn,
        { "CF-Connecting-IP": "198.51.100.22", "X-Turnstile-Token": "a".repeat(2049) },
        turnstileEnv,
      )
      expect(oversizedTokenRes.status).toBe(403)
      await expect(oversizedTokenRes.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(1)

      // 2c-4) Hostname mismatch, JSON null payload, invalid token, and network timeout -> fail-closed 403 TURNSTILE_FAILED
      const failCases: Array<{
        ip: string
        token: string
        stub: () => void
      }> = [
        { ip: "198.51.100.22", token: "tok-wrong-host", stub: () => { fetchSpy.mockResolvedValueOnce(Response.json({ success: true, hostname: "evil.example" })) } },
        { ip: "198.51.100.22", token: "tok-null-json", stub: () => { fetchSpy.mockResolvedValueOnce(new Response("null", { status: 200, headers: { "Content-Type": "application/json" } })) } },
        { ip: "198.51.100.23", token: "tok-bad", stub: () => { fetchSpy.mockResolvedValueOnce(Response.json({ success: false, "error-codes": ["invalid-input-response"] })) } },
        { ip: "198.51.100.24", token: "tok-timeout", stub: () => { fetchSpy.mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" })) } },
      ]
      for (const c of failCases) {
        c.stub()
        const failRes = await postOtpSend(
          aliceSignIn,
          { "CF-Connecting-IP": c.ip, "X-Turnstile-Token": c.token },
          turnstileEnv,
        )
        expect(failRes.status).toBe(403)
        await expect(failRes.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
        expect(handler).toHaveBeenCalledTimes(1)
      }

      // 5) Configured + APP_REVIEW_EMAIL -> exempt ONLY for type="sign-in", NOT for email-verification
      fetchSpy.mockClear()
      const reviewRes = await postOtpSend({ email: "review@alook.ai", type: "sign-in" }, {}, turnstileEnv)
      expect(reviewRes.status).toBe(200)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(2)

      const reviewVerifyRes = await postOtpSend({ email: "review@alook.ai", type: "email-verification" }, {}, turnstileEnv)
      expect(reviewVerifyRes.status).toBe(400)
      await expect(reviewVerifyRes.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })
      expect(handler).toHaveBeenCalledTimes(2)

      // 5b) Unused password-reset OTP routes & send-verification-otp type="forget-password" -> 404 in prod, allowed in dev
      for (const path of [
        "/api/auth/email-otp/request-password-reset",
        "/api/auth/forget-password/email-otp",
      ]) {
        const prodBlocked = await postJson(path, { email: "alice@gmail.com" }, {}, turnstileEnv)
        expect(prodBlocked.status, path).toBe(404)

        const devGated = await postJson(path, { email: "alice@gmail.com" }, {}, { ...turnstileEnv, NODE_ENV: "development" })
        expect(devGated.status, path).toBe(400)
        await expect(devGated.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })
      }

      const prodForgetSend = await postOtpSend({ email: "alice@gmail.com", type: "forget-password" }, {}, prodEnv)
      expect(prodForgetSend.status).toBe(404)

      for (const formBody of [
        "email=victim%40gmail.com&type=forget-password",
        "email=victim%40gmail.com&type=sign-in&type=forget-password",
      ]) {
        const formRes = await app.request(
          "https://alook.ai/api/auth/email-otp/send-verification-otp",
          { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: formBody },
          prodEnv,
        )
        expect(formRes.status).toBe(404)
      }

      // Oversized chunked form-urlencoded body without Content-Length is rejected with 413 via bounded stream reader
      const oversizedFormStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`email=a@gmail.com&pad=${"x".repeat(5000)}`))
          controller.close()
        },
      })
      const oversizedFormRes = await app.request(
        new Request("https://alook.ai/api/auth/email-otp/send-verification-otp", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: oversizedFormStream,
          duplex: "half",
        } as RequestInit),
        undefined,
        prodEnv,
      )
      expect(oversizedFormRes.status).toBe(413)

      const devForgetSend = await postOtpSend(
        { email: "review@alook.ai", type: "forget-password" },
        {},
        { ...turnstileEnv, NODE_ENV: "development" },
      )
      expect(devForgetSend.status).toBe(400)
      await expect(devForgetSend.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })

      const resetPayload = { email: "alice@gmail.com", otp: "123456", password: "new-password-123" }
      expect((await postJson("/api/auth/email-otp/reset-password", resetPayload, {}, prodEnv)).status).toBe(404)
      expect((await postJson("/api/auth/email-otp/reset-password", resetPayload, {}, { ...testEnv, NODE_ENV: "development" })).status).toBe(200)
      expect(handler).toHaveBeenCalledTimes(3)

      // 6) Configured + native OAuth route -> NOT gated by Turnstile
      mockRegisterAttempt.mockResolvedValueOnce(undefined)
      const nativeRes = await postNativeAuth("attempt", defaultAttemptPayload, turnstileEnv)
      expect(nativeRes.status).toBe(200)
      expect(fetchSpy).not.toHaveBeenCalled()

      // 7) Unconfigured or partially configured (only site key OR only secret key) -> skips Turnstile cleanly
      for (const partialEnv of [
        prodEnv,
        { ...prodEnv, TURNSTILE_SECRET_KEY: "secret-only" },
        { ...prodEnv, TURNSTILE_SITE_KEY: "1x00000000000000000000AA" },
      ]) {
        const unconfiguredRes = await postOtpSend(aliceSignIn, { "CF-Connecting-IP": "198.51.100.25" }, partialEnv)
        expect(unconfiguredRes.status).toBe(200)
      }
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(6)

      // 8) Oversized OTP body (> 4096 bytes) rejected with 413 EVEN when Turnstile is unconfigured
      const oversizedBodyRes = await postOtpSend({ email: "alice@gmail.com", pad: "x".repeat(5000) }, {}, prodEnv)
      expect(oversizedBodyRes.status).toBe(413)
      await expect(oversizedBodyRes.json()).resolves.toMatchObject({ code: "PAYLOAD_TOO_LARGE" })
      expect(handler).toHaveBeenCalledTimes(6)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("enforces Turnstile action allowlist for OTP send while tolerating missing/empty action during rollout", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }))
    mockGetAuth.mockReturnValue({ handler })
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    try {
      const turnstileEnv: ApiEnv = {
        ...prodEnv,
        TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        TURNSTILE_SECRET_KEY: "test-turnstile-secret-never-logged",
      }

      for (const allowedAction of ["email-otp-send", "email-otp-resend", "", undefined]) {
        fetchSpy.mockResolvedValueOnce(
          Response.json({
            success: true,
            hostname: "alook.ai",
            ...(allowedAction !== undefined ? { action: allowedAction } : {}),
          }),
        )
        const res = await postOtpSend(
          { email: "alice@gmail.com", type: "sign-in" },
          { "CF-Connecting-IP": "198.51.100.22", "X-Turnstile-Token": `tok-action-${allowedAction ?? "missing"}` },
          turnstileEnv,
        )
        expect(res.status, `allowedAction=${String(allowedAction)}`).toBe(200)
      }
      expect(handler).toHaveBeenCalledTimes(4)

      for (const badAction of ["other-form", 123]) {
        fetchSpy.mockResolvedValueOnce(Response.json({ success: true, hostname: "alook.ai", action: badAction }))
        const res = await postOtpSend(
          { email: "alice@gmail.com", type: "sign-in" },
          { "CF-Connecting-IP": "198.51.100.22", "X-Turnstile-Token": `tok-bad-action-${String(badAction)}` },
          turnstileEnv,
        )
        expect(res.status, `badAction=${String(badAction)}`).toBe(403)
        await expect(res.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
      }
      expect(handler).toHaveBeenCalledTimes(4)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("blocks /api/auth/update-user, exposes localPasswordRequired on /api/auth/config, and rejects bot/deleted WS tokens", async () => {
    const updateRes = await postJson("/api/auth/update-user", { image: "https://tracker.example/pixel.png" }, {}, prodEnv)
    expect(updateRes.status).toBe(404)

    for (const [envPatch, expected] of [
      [
        { NODE_ENV: "development", ALOOK_SELF_HOSTED: "1", GITHUB_CLIENT_ID: "", GITHUB_CLIENT_SECRET: "" },
        { isProd: false, localPasswordRequired: true, selfHosted: true, billingEnabled: false, githubEnabled: false, googleEnabled: false },
      ],
      [
        { NODE_ENV: "production" },
        { isProd: true, localPasswordRequired: false, selfHosted: false, billingEnabled: true, githubEnabled: true, googleEnabled: false },
      ],
      [
        { NODE_ENV: "development" },
        { isProd: false, localPasswordRequired: false, selfHosted: false, billingEnabled: true },
      ],
    ] as const) {
      const cfg = await app.request("https://alook.ai/api/auth/config", {}, { ...testEnv, ...envPatch })
      await expect(cfg.json()).resolves.toMatchObject(expected)
    }

    for (const badUser of [
      { id: "bot_1", isBot: true, deletedAt: null },
      { id: "u_del", isBot: false, deletedAt: "2026-01-01T00:00:00Z" },
    ]) {
      mockGetAuth.mockReturnValueOnce({
        api: { getSession: vi.fn(async () => Response.json({ session: { token: "tok_bad" }, user: badUser })) },
      })
      const wsTokRes = await app.request("https://alook.ai/api/ws/token", {}, prodEnv)
      expect(wsTokRes.status).toBe(401)
    }
  })

  it("rejects non-canonical /api/auth/* paths with 404 before auth.handler while preserving OAuth callbacks and query params", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }, { status: 200 }))
    mockGetAuth.mockReturnValue({ handler })

    const nonCanonicalCases: Array<{ method: "GET" | "POST"; url: string }> = [
      { method: "POST", url: "https://alook.ai/api/auth//update-user" },
      { method: "POST", url: "https://alook.ai/api/auth/%75pdate-user" },
      { method: "POST", url: "https://alook.ai/api/auth/UPDATE-USER" },
      { method: "POST", url: "https://alook.ai/api/auth/./update-user" },
      { method: "POST", url: "https://alook.ai/api/auth/foo/../update-user" },
      { method: "POST", url: "https://alook.ai/api/auth/update-user%2f" },
      { method: "GET", url: "https://alook.ai/api/auth//one-time-token/generate" },
      { method: "POST", url: "https://alook.ai/api/auth/one-time-token/%76erify" },
      { method: "POST", url: "https://alook.ai/api/auth/%65mail-otp/check-verification-otp" },
      { method: "POST", url: "https://alook.ai/api/auth//email-otp/send-verification-otp" },
      { method: "POST", url: "https://alook.ai/api/auth/EMAIL-OTP/send-verification-otp" },
      { method: "POST", url: "https://alook.ai/api/auth/email-otp/send-verification-otp/" },
      { method: "POST", url: "https://alook.ai/api/auth/sign-up/email/" },
      { method: "POST", url: "https://alook.ai/api/auth/update-user/" },
      { method: "GET", url: "https://alook.ai/api/auth/get-session/" },
      { method: "GET", url: "https://alook.ai/api/auth/" },
      { method: "GET", url: "https://alook.ai/api/auth/Get-Session" },
    ]
    for (const { method, url } of nonCanonicalCases) {
      const res = await app.request(
        url,
        {
          method,
          ...(method === "POST"
            ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) }
            : {}),
        },
        prodEnv,
      )
      expect(res.status, `expected 404 for ${method} ${url}`).toBe(404)
    }

    // Raw backslash / dot-segment request URLs (as preserved by edge proxies before WHATWG URL normalization)
    for (const rawUrl of [
      "https://alook.ai/api/auth/\\update-user",
      "https://alook.ai/api/auth/./get-session",
      "https://alook.ai/api/auth/a/../get-session",
    ]) {
      const fakeReq = new Request("https://alook.ai/api/auth/get-session", { method: "GET" })
      Object.defineProperty(fakeReq, "url", { value: rawUrl })
      const res = await app.fetch(fakeReq, prodEnv)
      expect(res.status, `expected 404 for raw ${rawUrl}`).toBe(404)
    }

    expect(handler).not.toHaveBeenCalled()

    // Legitimate OAuth callbacks with uppercase and percent-encoded query params still succeed
    const googleCb = await app.request(
      "https://alook.ai/api/auth/callback/google?code=4%2F0AbCDeFg&state=XyZ123%3D%3D",
      { method: "GET" },
      prodEnv,
    )
    expect(googleCb.status).toBe(200)
    const appleCb = await app.request(
      "https://alook.ai/api/auth/callback/apple",
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "code=ABC&state=XYZ" },
      prodEnv,
    )
    expect(appleCb.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(2)
  })

  const sdkRecord = (overrides: { codeId?: string; canRead?: boolean; canWrite?: boolean } = {}) => ({
    codeId: overrides.codeId ?? "code_rw",
    userId: "user_1",
    email: "alice@example.test",
    name: "Alice",
    discriminator: "0001",
    expiresAt: null,
    canRead: overrides.canRead ?? true,
    canWrite: overrides.canWrite ?? true,
  })
  const sdkHeaders = {
    Authorization: `Bearer aac_${"b".repeat(64)}`,
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
  }

  it("mints signed wst1. WS tickets for Bearer aac_* and fails closed without secret, scope, or valid bearer", async () => {
    const validCode = `aac_${"a".repeat(64)}`
    const sdkEnv: ApiEnv = { ...testEnv, ALOOK_INTERNAL_TOKEN: "ws-ticket-secret" }
    const reqToken = (auth: string, env: ApiEnv = sdkEnv) =>
      app.request("https://alook.ai/api/ws/token", { headers: { Authorization: auth } }, env)

    mockAuthenticateSdkAccessCode.mockResolvedValueOnce(sdkRecord())
    const okRes = await reqToken(`Bearer ${validCode}`)
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Vary")).toBe("Cookie, Authorization")
    const okBody = (await okRes.json()) as { userId: string; token: string }
    expect(okBody.userId).toBe("user_1")
    expect(await verifySdkWsTicket(okBody.token, "ws-ticket-secret")).toMatchObject({
      userId: "user_1",
      codeId: "code_rw",
      canWrite: true,
    })

    mockAuthenticateSdkAccessCode.mockResolvedValueOnce(sdkRecord())
    expect((await reqToken(`Bearer ${validCode}`, { ...sdkEnv, ALOOK_INTERNAL_TOKEN: undefined })).status).toBe(503)
    expect((await reqToken("Bearer crk_invalid")).status).toBe(401)
    mockAuthenticateSdkAccessCode.mockResolvedValueOnce(sdkRecord({ codeId: "code_wo", canRead: false }))
    expect((await reqToken(`Bearer ${validCode}`)).status).toBe(403)
  })

  it("enforces fail-closed SDK route boundary across registered app.routes and rejects encoding/traversal bypasses", () => {
    const isForbiddenForSdk = (m: string, p: string) =>
      ((p.startsWith("/api/community/machines")
        || p.startsWith("/api/community/bots")
        || p.startsWith("/api/community/servers")
        || p.startsWith("/api/community/schedule")) && m !== "GET" && m !== "HEAD")
      || /^\/api\/community\/bots\/[^/]+\/(?:audit-log|webhooks\/[^/]+\/(?:im-qr|deliveries))/.test(p)
      || /^\/api\/community\/(?:automation|billing|analytics|diagnostics|notifications|invites)(?:\/|$)/.test(p)
      || p.startsWith("/api/community/users/me/account-deletion")
      || /^\/api\/community\/servers\/[^/]+\/invites(?:\/|$)/.test(p)
      || /^\/api\/community\/channels\/[^/]+\/attachments\/[^/]+\/preview-token(?:\/|$)/.test(p)
      || /^\/api\/community\/pages\/[^/]+\/(?:share|viewer-token|send)(?:\/|$)/.test(p)
      || p.endsWith("/owner-decision")
      || ((m === "DELETE" || m === "PATCH") && /^\/api\/community\/channels\/[^/]+$/.test(p))
      || (
        m !== "GET"
        && m !== "HEAD"
        && /^\/api\/community\/channels\/[^/]+\/(?:permissions|posters|members|participants)(?:\/|$)/.test(p)
      )
    const seen = new Set<string>()
    for (const route of app.routes) {
      if (route.method === "ALL" || !route.path.startsWith("/api/community/")) continue
      const samplePath = route.path.replace(/:[^/]+/g, "sample-id")
      if (isForbiddenForSdk(route.method, samplePath)) {
        seen.add(`${route.method} ${route.path}`)
        expect(resolveSdkRouteAccess(route.method, samplePath), `${route.method} ${route.path}`).toBeNull()
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(55)

    for (const [method, path] of [
      ["POST", "/api/community/servers/s1/%74ransfer-ownership"],
      ["POST", "/api/community/servers/s1/transfer-ownership/"],
      ["POST", "/api/community/channels/%2e%2e/machines/pair"],
      ["POST", "/api/community/channels/../machines/pair"],
      ["GET", "/api/community/./users"],
      ["POST", "/api/community/channels//c1/messages"],
      ["GET", "/api/community/channels/%ZZ"],
      ["GET", "/api/other/path"],
    ] as const) {
      expect(resolveSdkRouteAccess(method, path), `${method} ${path}`).toBeNull()
    }
    for (const batchPath of [
      "/api/community/messages/batch",
      "/api/community/messages/tags/batch",
      "/api/community/channels/participants/batch",
    ]) {
      expect(resolveSdkRouteAccess("POST", batchPath)).toBe("sdk.read")
    }
  })

  it("blocks high-privilege escalation, channel ACL, and secret endpoints with 403 over live HTTP", async () => {
    for (const [method, path] of [
      ["POST", "/api/community/machines/pair"],
      ["POST", "/api/community/machines/m1/reconnect"],
      ["PATCH", "/api/community/bots/b1"],
      ["GET", "/api/community/bots/b1/audit-log"],
      ["GET", "/api/community/bots/b1/webhooks/w1/im-qr"],
      ["PATCH", "/api/community/servers/s1"],
      ["POST", "/api/community/servers/s1/onboard"],
      ["GET", "/api/community/servers/s1/invites"],
      ["DELETE", "/api/community/invites/tok1"],
      ["PATCH", "/api/community/channels/c1"],
      ["DELETE", "/api/community/channels/c1"],
      ["POST", "/api/community/channels/c1/members"],
      ["PUT", "/api/community/channels/c1/permissions/u2"],
      ["POST", "/api/community/channels/c1/posters"],
      ["POST", "/api/community/channels/c1/participants"],
      ["POST", "/api/community/channels/c1/attachments/a1/preview-token"],
      ["GET", "/api/community/pages/p1/share"],
      ["PATCH", "/api/community/pages/p1/share"],
      ["POST", "/api/community/pages/p1/viewer-token"],
      ["POST", "/api/community/pages/p1/send"],
    ] as const) {
      const res = await app.request(`https://alook.ai${path}`, { method, headers: sdkHeaders }, testEnv)
      expect(res.status, `${method} ${path}`).toBe(403)
    }
    expect(mockAuthenticateSdkAccessCode).not.toHaveBeenCalled()
  })

  it("rejects server channel creation (text, forum, default) for sdk.write over live HTTP", async () => {
    mockAuthenticateSdkAccessCode.mockResolvedValue(sdkRecord())
    for (const body of [
      { serverId: "s1", name: "priv", type: "text" },
      { serverId: "s1", name: "f", type: "forum" },
      { serverId: "s1", name: "x" },
    ]) {
      const res = await app.request(
        "https://alook.ai/api/community/channels",
        { method: "POST", headers: { ...sdkHeaders, "Content-Type": "application/json" }, body: JSON.stringify(body) },
        testEnv,
      )
      expect(res.status).toBe(403)
    }
  })
})
