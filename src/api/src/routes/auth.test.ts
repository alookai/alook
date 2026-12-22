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
  }),
)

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
    expect(mockEnrichUserAttribution).not.toHaveBeenCalled()

    mockClaimExchange.mockResolvedValueOnce({ id: validAttemptId, provider: "google", isNewUser: true })
    mockFinishExchange.mockResolvedValueOnce({
      authKind: "signup",
      platform: "macos",
      provider: "google",
      redirectPath: "/c/me",
    })
    mockGetAuth.mockReturnValueOnce({
      api: {
        verifyOneTimeToken: vi.fn(async () => ({
          headers: exchangeHeaders,
          response: { user: { id: "u_desktop_1" } },
        })),
      },
    })
    const signupExchangeRes = await app.request(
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
          code: "y".repeat(32),
        }),
      },
      testEnv,
    )
    expect(signupExchangeRes.status).toBe(200)
    expect(mockEnrichUserAttribution).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_desktop_1",
        entrySource: "desktop",
        clientType: "desktop",
        signupMethod: "google",
      }),
    )

    mockClaimExchange.mockResolvedValueOnce({ id: validAttemptId, provider: "apple", isNewUser: true })
    mockFinishExchange.mockResolvedValueOnce({
      authKind: "signup",
      platform: "ios",
      provider: "apple",
      redirectPath: "/c/me",
    })
    mockGetAuth.mockReturnValueOnce({
      api: {
        verifyOneTimeToken: vi.fn(async () => ({
          headers: exchangeHeaders,
          response: { user: { id: "u_mobile_1" } },
        })),
      },
    })
    const mobileSignupRes = await app.request(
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
          code: "z".repeat(32),
        }),
      },
      testEnv,
    )
    expect(mobileSignupRes.status).toBe(200)
    expect(mockEnrichUserAttribution).toHaveBeenLastCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_mobile_1",
        entrySource: "mobile",
        clientType: "mobile",
        signupMethod: "apple",
      }),
    )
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

    const withCookieRes = await app.request(
      "https://alook.ai/api/ws/token",
      { headers: { Cookie: makeSignedSessionCookie(testEnv.BETTER_AUTH_SECRET!, "ws-sess-tok") } },
      testEnv,
    )
    expect(withCookieRes.status).toBe(200)
    expect(
      withCookieRes.headers.getSetCookie().some((c) => c.startsWith("__Secure-alook_analytics_uid=v1.u1.")),
    ).toBe(true)

    const signOutHandler = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 }))
    mockGetAuth.mockReturnValue({ handler: signOutHandler })
    const signOutRes = await app.request(
      "https://alook.ai/api/auth/sign-out",
      { method: "POST" },
      testEnv,
    )
    expect(signOutRes.status).toBe(200)
    expect(
      signOutRes.headers.getSetCookie().some((c) => c.startsWith("__Secure-alook_analytics_uid=; Max-Age=0")),
    ).toBe(true)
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
    await expect(prodRes.json()).resolves.toEqual({
      isProd: true,
      appleEnabled: false,
      githubEnabled: true,
      googleEnabled: false,
      turnstileSiteKey: null,
      localPasswordRequired: false,
      selfHosted: false,
      billingEnabled: true,
    })

    const prodOauthRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      {
        ...testEnv,
        NODE_ENV: "production",
        GITHUB_CLIENT_ID: "gh_id",
        GITHUB_CLIENT_SECRET: "gh_secret",
        GOOGLE_CLIENT_ID: "google_id",
        GOOGLE_CLIENT_SECRET: "google_secret",
      },
    )
    expect(prodOauthRes.status).toBe(200)
    await expect(prodOauthRes.json()).resolves.toEqual({
      isProd: true,
      appleEnabled: false,
      githubEnabled: true,
      googleEnabled: true,
      turnstileSiteKey: null,
      localPasswordRequired: false,
      selfHosted: false,
      billingEnabled: true,
    })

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
    expect(JSON.parse(devAppleText)).toEqual({
      isProd: false,
      appleEnabled: true,
      githubEnabled: true,
      googleEnabled: false,
      turnstileSiteKey: null,
      localPasswordRequired: false,
      selfHosted: false,
      billingEnabled: true,
    })
    expect(devAppleText).not.toContain("private-key-never-exposed")

    const devOtpRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      { ...testEnv, NODE_ENV: "development", DEV_AUTH_OTP: "1" },
    )
    expect(devOtpRes.status).toBe(200)
    await expect(devOtpRes.json()).resolves.toEqual({
      isProd: true,
      appleEnabled: false,
      githubEnabled: true,
      googleEnabled: false,
      turnstileSiteKey: null,
      localPasswordRequired: false,
      selfHosted: false,
      billingEnabled: true,
    })

    // Turnstile site key is exposed ONLY when BOTH site key and secret key are set, and secret is never exposed.
    const bothTurnstileRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      {
        ...testEnv,
        NODE_ENV: "production",
        TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        TURNSTILE_SECRET_KEY: "turnstile-secret-never-exposed",
      },
    )
    expect(bothTurnstileRes.status).toBe(200)
    const bothTurnstileText = await bothTurnstileRes.text()
    expect(JSON.parse(bothTurnstileText)).toEqual({
      isProd: true,
      appleEnabled: false,
      githubEnabled: true,
      googleEnabled: false,
      turnstileSiteKey: "1x00000000000000000000AA",
      localPasswordRequired: false,
      selfHosted: false,
      billingEnabled: true,
    })
    expect(bothTurnstileText).not.toContain("turnstile-secret-never-exposed")

    for (const partialTurnstileEnv of [
      { ...testEnv, NODE_ENV: "production", TURNSTILE_SITE_KEY: "1x00000000000000000000AA" },
      { ...testEnv, NODE_ENV: "production", TURNSTILE_SECRET_KEY: "turnstile-secret-only" },
    ]) {
      const partialRes = await app.request(
        "https://alook.ai/api/auth/config",
        undefined,
        partialTurnstileEnv,
      )
      expect(partialRes.status).toBe(200)
      await expect(partialRes.json()).resolves.toEqual({
        isProd: true,
        appleEnabled: false,
        githubEnabled: true,
        googleEnabled: false,
        turnstileSiteKey: null,
        localPasswordRequired: false,
        selfHosted: false,
        billingEnabled: true,
      })
    }

    const partialAppleRes = await app.request(
      "https://alook.ai/api/auth/config",
      undefined,
      { ...testEnv, NODE_ENV: "production", APPLE_CLIENT_ID: "ai.alook.web" },
    )
    expect(partialAppleRes.status).toBe(500)
  })

  it("rate limits POST /api/auth/sign-in/email-otp per IP (trusting CF-Connecting-IP in prod) before auth.handler", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }))
    mockGetAuth.mockReturnValue({ handler })

    await app.request(
      "https://alook.ai/api/auth/sign-in/email-otp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.77",
          "X-Forwarded-For": "1.1.1.1",
        },
        body: JSON.stringify({ email: "alice@gmail.com", otp: "000000" }),
      },
      { ...testEnv, NODE_ENV: "production" },
    )
    await app.request(
      "https://alook.ai/api/auth/sign-in/email-otp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.77",
          "X-Forwarded-For": "2.2.2.2",
        },
        body: JSON.stringify({ email: "alice@gmail.com", otp: "111111" }),
      },
      { ...testEnv, NODE_ENV: "production" },
    )
    const verifyIpKeys = mockCheckRateLimit.mock.calls
      .filter((call) => call[1] === "auth:otpVerifyIp")
      .map((call) => call[2])
    expect(verifyIpKeys).toHaveLength(2)
    expect(verifyIpKeys[0]).toBe(verifyIpKeys[1])

    // IPv6 /64 prefix and IPv4-mapped IPv6 normalize into the same bucket key.
    mockCheckRateLimit.mockClear()
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2::beef"]) {
      await app.request(
        "https://alook.ai/api/auth/sign-in/email-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
          body: JSON.stringify({ email: "alice@gmail.com", otp: "000000" }),
        },
        { ...testEnv, NODE_ENV: "production" },
      )
    }
    const ipv6Keys = mockCheckRateLimit.mock.calls
      .filter((call) => call[1] === "auth:otpVerifyIp")
      .map((call) => call[2])
    expect(ipv6Keys).toHaveLength(2)
    expect(ipv6Keys[0]).toBe(ipv6Keys[1])

    mockCheckRateLimit.mockClear()
    for (const ip of ["::ffff:198.51.100.1", "198.51.100.1"]) {
      await app.request(
        "https://alook.ai/api/auth/sign-in/email-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
          body: JSON.stringify({ email: "alice@gmail.com", otp: "000000" }),
        },
        { ...testEnv, NODE_ENV: "production" },
      )
    }
    const mappedKeys = mockCheckRateLimit.mock.calls
      .filter((call) => call[1] === "auth:otpVerifyIp")
      .map((call) => call[2])
    expect(mappedKeys).toHaveLength(2)
    expect(mappedKeys[0]).toBe(mappedKeys[1])

    handler.mockClear()
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 300 })

    const res = await app.request(
      "https://alook.ai/api/auth/sign-in/email-otp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.77",
        },
        body: JSON.stringify({ email: "alice@gmail.com", otp: "000000" }),
      },
      { ...testEnv, NODE_ENV: "production" },
    )
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("300")
    await expect(res.json()).resolves.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    })
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      "auth:otpVerifyIp",
      expect.any(String),
    )
    expect(handler).not.toHaveBeenCalled()
  })

  it("enforces Cloudflare Turnstile fail-closed on OTP send when TURNSTILE_SECRET_KEY is configured, exempts APP_REVIEW_EMAIL and native OAuth, and skips when unconfigured", async () => {
    const handler = vi.fn(async () => Response.json({ ok: true }))
    mockGetAuth.mockReturnValue({ handler })
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    try {
      const turnstileEnv: ApiEnv = {
        ...testEnv,
        NODE_ENV: "production",
        TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        TURNSTILE_SECRET_KEY: "test-turnstile-secret-never-logged",
        APP_REVIEW_EMAIL: "review@alook.ai",
      }

      // 1) Configured + missing token -> 400 TURNSTILE_REQUIRED, zero fetch / zero auth.handler
      const missingRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.21",
          },
          body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
        },
        turnstileEnv,
      )
      expect(missingRes.status).toBe(400)
      await expect(missingRes.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()

      // 2) Configured + valid token + matching hostname -> siteverify called with form body -> passes to auth.handler
      fetchSpy.mockResolvedValueOnce(Response.json({ success: true, hostname: "alook.ai" }))
      const passRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.22",
            "X-Turnstile-Token": "tok-valid-123",
          },
          body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
        },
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
      const oversizedTokenRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.22",
            "X-Turnstile-Token": "a".repeat(2049),
          },
          body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
        },
        turnstileEnv,
      )
      expect(oversizedTokenRes.status).toBe(403)
      await expect(oversizedTokenRes.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(1)

      // 2c) Mismatched hostname in prod -> fail-closed 403 TURNSTILE_FAILED
      fetchSpy.mockResolvedValueOnce(Response.json({ success: true, hostname: "evil.example" }))
      const hostMismatchRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.22",
            "X-Turnstile-Token": "tok-wrong-host",
          },
          body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
        },
        turnstileEnv,
      )
      expect(hostMismatchRes.status).toBe(403)
      await expect(hostMismatchRes.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
      expect(handler).toHaveBeenCalledTimes(1)

      // 2d) JSON null response from siteverify -> fail-closed 403 TURNSTILE_FAILED (invalid_response)
      fetchSpy.mockResolvedValueOnce(
        new Response("null", { status: 200, headers: { "Content-Type": "application/json" } }),
      )
      const nullPayloadRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.22",
            "X-Turnstile-Token": "tok-null-json",
          },
          body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
        },
        turnstileEnv,
      )
      expect(nullPayloadRes.status).toBe(403)
      await expect(nullPayloadRes.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
      expect(handler).toHaveBeenCalledTimes(1)

      // 3) Configured + invalid token -> 403 TURNSTILE_FAILED
      fetchSpy.mockResolvedValueOnce(
        Response.json({ success: false, "error-codes": ["invalid-input-response"] }),
      )
      const invalidRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.23",
            "X-Turnstile-Token": "tok-bad",
          },
          body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
        },
        turnstileEnv,
      )
      expect(invalidRes.status).toBe(403)
      await expect(invalidRes.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
      expect(handler).toHaveBeenCalledTimes(1)

      // 4) Configured + network timeout -> fail-closed 403 TURNSTILE_FAILED
      fetchSpy.mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" }))
      const timeoutRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.24",
            "X-Turnstile-Token": "tok-timeout",
          },
          body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
        },
        turnstileEnv,
      )
      expect(timeoutRes.status).toBe(403)
      await expect(timeoutRes.json()).resolves.toMatchObject({ code: "TURNSTILE_FAILED" })
      expect(handler).toHaveBeenCalledTimes(1)

      // 5) Configured + APP_REVIEW_EMAIL -> exempt ONLY for type="sign-in", NOT for email-verification
      fetchSpy.mockClear()
      const reviewRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "review@alook.ai", type: "sign-in" }),
        },
        turnstileEnv,
      )
      expect(reviewRes.status).toBe(200)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(2)

      const reviewVerifyRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "review@alook.ai", type: "email-verification" }),
        },
        turnstileEnv,
      )
      expect(reviewVerifyRes.status).toBe(400)
      await expect(reviewVerifyRes.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })
      expect(handler).toHaveBeenCalledTimes(2)

      // 5b) Unused password-reset OTP routes & send-verification-otp type="forget-password" -> 404 in prod, allowed in dev
      for (const path of [
        "/api/auth/email-otp/request-password-reset",
        "/api/auth/forget-password/email-otp",
      ]) {
        const prodBlocked = await app.request(
          `https://alook.ai${path}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "alice@gmail.com" }),
          },
          turnstileEnv,
        )
        expect(prodBlocked.status, path).toBe(404)

        const devGated = await app.request(
          `https://alook.ai${path}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "alice@gmail.com" }),
          },
          { ...turnstileEnv, NODE_ENV: "development" },
        )
        expect(devGated.status, path).toBe(400)
        await expect(devGated.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })
      }

      const prodForgetSend = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "alice@gmail.com", type: "forget-password" }),
        },
        { ...testEnv, NODE_ENV: "production" },
      )
      expect(prodForgetSend.status).toBe(404)

      const prodForgetFormSend = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "email=victim%40gmail.com&type=forget-password",
        },
        { ...testEnv, NODE_ENV: "production" },
      )
      expect(prodForgetFormSend.status).toBe(404)

      const prodForgetDupFormSend = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "email=victim%40gmail.com&type=sign-in&type=forget-password",
        },
        { ...testEnv, NODE_ENV: "production" },
      )
      expect(prodForgetDupFormSend.status).toBe(404)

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
        { ...testEnv, NODE_ENV: "production" },
      )
      expect(oversizedFormRes.status).toBe(413)

      const devForgetSend = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "review@alook.ai", type: "forget-password" }),
        },
        { ...turnstileEnv, NODE_ENV: "development" },
      )
      expect(devForgetSend.status).toBe(400)
      await expect(devForgetSend.json()).resolves.toMatchObject({ code: "TURNSTILE_REQUIRED" })

      const prodResetOtp = await app.request(
        "https://alook.ai/api/auth/email-otp/reset-password",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "alice@gmail.com", otp: "123456", password: "new-password-123" }),
        },
        { ...testEnv, NODE_ENV: "production" },
      )
      expect(prodResetOtp.status).toBe(404)

      const devResetOtp = await app.request(
        "https://alook.ai/api/auth/email-otp/reset-password",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "alice@gmail.com", otp: "123456", password: "new-password-123" }),
        },
        { ...testEnv, NODE_ENV: "development" },
      )
      expect(devResetOtp.status).toBe(200)
      expect(handler).toHaveBeenCalledTimes(3)

      // 6) Configured + native OAuth route -> NOT gated by Turnstile
      mockRegisterAttempt.mockResolvedValueOnce(undefined)
      const nativeRes = await app.request(
        "https://alook.ai/api/auth/native/attempt",
        {
          method: "POST",
          headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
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
        turnstileEnv,
      )
      expect(nativeRes.status).toBe(200)
      expect(fetchSpy).not.toHaveBeenCalled()

      // 7) Unconfigured or partially configured (only site key OR only secret key) -> skips Turnstile cleanly
      for (const partialEnv of [
        { ...testEnv, NODE_ENV: "production" },
        { ...testEnv, NODE_ENV: "production", TURNSTILE_SECRET_KEY: "secret-only" },
        { ...testEnv, NODE_ENV: "production", TURNSTILE_SITE_KEY: "1x00000000000000000000AA" },
      ]) {
        const unconfiguredRes = await app.request(
          "https://alook.ai/api/auth/email-otp/send-verification-otp",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "CF-Connecting-IP": "198.51.100.25",
            },
            body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
          },
          partialEnv,
        )
        expect(unconfiguredRes.status).toBe(200)
      }
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(handler).toHaveBeenCalledTimes(6)

      // 8) Oversized OTP body (> 4096 bytes) rejected with 413 EVEN when Turnstile is unconfigured
      const oversizedBodyRes = await app.request(
        "https://alook.ai/api/auth/email-otp/send-verification-otp",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "alice@gmail.com", pad: "x".repeat(5000) }),
        },
        { ...testEnv, NODE_ENV: "production" },
      )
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
        ...testEnv,
        NODE_ENV: "production",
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
        const res = await app.request(
          "https://alook.ai/api/auth/email-otp/send-verification-otp",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "CF-Connecting-IP": "198.51.100.22",
              "X-Turnstile-Token": `tok-action-${allowedAction ?? "missing"}`,
            },
            body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
          },
          turnstileEnv,
        )
        expect(res.status, `allowedAction=${String(allowedAction)}`).toBe(200)
      }
      expect(handler).toHaveBeenCalledTimes(4)

      for (const badAction of ["other-form", 123]) {
        fetchSpy.mockResolvedValueOnce(
          Response.json({ success: true, hostname: "alook.ai", action: badAction }),
        )
        const res = await app.request(
          "https://alook.ai/api/auth/email-otp/send-verification-otp",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "CF-Connecting-IP": "198.51.100.22",
              "X-Turnstile-Token": `tok-bad-action-${String(badAction)}`,
            },
            body: JSON.stringify({ email: "alice@gmail.com", type: "sign-in" }),
          },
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
    const updateRes = await app.request(
      "https://alook.ai/api/auth/update-user",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image: "https://tracker.example/pixel.png" }) },
      { ...testEnv, NODE_ENV: "production" },
    )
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
      const wsTokRes = await app.request("https://alook.ai/api/ws/token", {}, { ...testEnv, NODE_ENV: "production" })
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
        { ...testEnv, NODE_ENV: "production" },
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
      const res = await app.fetch(fakeReq, { ...testEnv, NODE_ENV: "production" })
      expect(res.status, `expected 404 for raw ${rawUrl}`).toBe(404)
    }

    expect(handler).not.toHaveBeenCalled()

    // Legitimate OAuth callbacks with uppercase and percent-encoded query params still succeed
    const googleCb = await app.request(
      "https://alook.ai/api/auth/callback/google?code=4%2F0AbCDeFg&state=XyZ123%3D%3D",
      { method: "GET" },
      { ...testEnv, NODE_ENV: "production" },
    )
    expect(googleCb.status).toBe(200)
    const appleCb = await app.request(
      "https://alook.ai/api/auth/callback/apple",
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "code=ABC&state=XYZ" },
      { ...testEnv, NODE_ENV: "production" },
    )
    expect(appleCb.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(2)
  })
})
