import { createHmac } from "node:crypto"
import { formatFirstTouchSetCookie } from "@alook/shared/attribution-validation"
import { AUTH_STATUS_PAGE_CSP } from "@alook/shared/auth-status-page"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import { makeHumanSession, makeMockDbServices, mockSharedDbQueries } from "./route-test-helpers"

const mocks = vi.hoisted(() => ({
  getAuth: vi.fn(),
  claimStart: vi.fn(),
  getOpenedAttempt: vi.fn(),
  attachHandoff: vi.fn(),
  failOpenedAttempt: vi.fn(),
  getSessionWithUserByToken: vi.fn(),
  enrichUserAttribution: vi.fn(),
}))

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/better-auth", async () => {
  const actual = await vi.importActual<typeof import("../services/better-auth")>("../services/better-auth")
  return { ...actual, getAuth: (...args: unknown[]) => mocks.getAuth(...args) }
})
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    nativeOauth: {
      claimStart: (...args: unknown[]) => mocks.claimStart(...args),
      getOpenedAttempt: (...args: unknown[]) => mocks.getOpenedAttempt(...args),
      attachHandoff: (...args: unknown[]) => mocks.attachHandoff(...args),
      failOpenedAttempt: (...args: unknown[]) => mocks.failOpenedAttempt(...args),
    },
    session: {
      getSessionWithUserByToken: (...args: unknown[]) => mocks.getSessionWithUserByToken(...args),
    },
    productAnalytics: {
      enrichUserAttribution: (...args: unknown[]) => mocks.enrichUserAttribution(...args),
    },
  }),
)

import { app } from "../app"

const validAttemptId = "native_" + "a".repeat(24)

function makeEnv(over: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    BETTER_AUTH_URL: "https://alook.ai",
    BETTER_AUTH_SECRET: "secret-key",
    ...over,
  } as ApiEnv
}

describe("GET /auth/native/start and /auth/native/callback", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("isolates native OAuth callback URLs from browser /sign-in errorCallbackURL (PR #2097) and forwards Set-Cookie", async () => {
    const signInSocial = vi.fn(async (_input: {
      body: { callbackURL: string; newUserCallbackURL: string; errorCallbackURL: string }
    }) => {
      const headers = new Headers()
      headers.append("Set-Cookie", "__Secure-better-auth.state=s1; Path=/; HttpOnly; Secure")
      return {
        response: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=s1" },
        headers,
      }
    })
    mocks.getAuth.mockReturnValue({ api: { signInSocial } })
    mocks.claimStart.mockResolvedValue({
      id: validAttemptId,
      provider: "google",
      platform: "ios",
    })

    const res = await app.request(
      `https://alook.ai/auth/native/start?attempt=${validAttemptId}`,
      {},
      makeEnv(),
    )

    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe("https://accounts.google.com/o/oauth2/v2/auth?state=s1")
    expect(res.headers.get("cache-control")).toBe("no-store, max-age=0")
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    expect(res.headers.get("x-alook-community-contract")).toBeNull()
    expect(res.headers.getSetCookie()).toEqual([
      "__Secure-better-auth.state=s1; Path=/; HttpOnly; Secure",
      expect.stringMatching(/^alook_native_oauth_bind=[0-9a-f]{32}\.[0-9a-f]{64}; Max-Age=600; Path=\/auth\/native\/callback; HttpOnly; SameSite=Lax; Secure$/),
    ])
    expect(signInSocial).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          provider: "google",
          disableRedirect: true,
          callbackURL: expect.stringMatching(new RegExp(`^https://alook\\.ai/auth/native/callback\\?attempt=${validAttemptId}&kind=signin&cb=[0-9a-f]{64}$`)),
          newUserCallbackURL: expect.stringMatching(new RegExp(`^https://alook\\.ai/auth/native/callback\\?attempt=${validAttemptId}&kind=signup&cb=[0-9a-f]{64}$`)),
          errorCallbackURL: expect.stringMatching(new RegExp(`^https://alook\\.ai/auth/native/callback\\?attempt=${validAttemptId}&kind=error&cb=[0-9a-f]{64}$`)),
        },
      }),
    )
    const issuedBody = signInSocial.mock.calls[0]?.[0]?.body as {
      callbackURL: string
      newUserCallbackURL: string
      errorCallbackURL: string
    }
    const issuedCbs = [
      new URL(issuedBody.callbackURL).searchParams.get("cb"),
      new URL(issuedBody.newUserCallbackURL).searchParams.get("cb"),
      new URL(issuedBody.errorCallbackURL).searchParams.get("cb"),
    ]
    expect(new Set(issuedCbs).size).toBe(3)
    for (const cb of issuedCbs) {
      expect(res.headers.get("location")).not.toContain(cb!)
      expect(res.headers.getSetCookie().join("\n")).not.toContain(cb!)
    }
  })

  async function startNativeOauth(
    attemptId: string,
    baseUrl = "https://alook.ai",
  ): Promise<{
    bindCookie: string
    urls: { signin: string; signup: string; error: string }
  }> {
    let captured: { callbackURL: string; newUserCallbackURL: string; errorCallbackURL: string } | undefined
    mocks.getAuth.mockReturnValueOnce({
      api: {
        signInSocial: vi.fn(async (input: { body: { callbackURL: string; newUserCallbackURL: string; errorCallbackURL: string } }) => {
          captured = input.body
          return {
            response: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=s1" },
            headers: new Headers(),
          }
        }),
      },
    })
    mocks.claimStart.mockResolvedValueOnce({
      id: attemptId,
      provider: "google",
      platform: "ios",
    })
    const startRes = await app.request(
      `${baseUrl}/auth/native/start?attempt=${attemptId}`,
      {},
      makeEnv({ BETTER_AUTH_URL: baseUrl }),
    )
    expect(startRes.status).toBe(302)
    const setCookie = startRes.headers.getSetCookie().find((c) => c.startsWith("alook_native_oauth_bind="))
    expect(setCookie).toBeTruthy()
    expect(captured).toBeTruthy()
    return {
      bindCookie: setCookie!.split(";", 1)[0]!,
      urls: {
        signin: captured!.callbackURL,
        signup: captured!.newUserCallbackURL,
        error: captured!.errorCallbackURL,
      },
    }
  }

  it("rejects cross-browser / missing or mismatched binding cookie on /auth/native/callback with 403 (RedTeam P2-D)", async () => {
    const otherAttemptId = "native_" + "b".repeat(24)
    const { bindCookie: wrongCookie } = await startNativeOauth(otherAttemptId)
    const { urls } = await startNativeOauth(validAttemptId)

    mocks.getOpenedAttempt.mockResolvedValue({
      id: validAttemptId,
      platform: "android",
    })

    const noCookie = await app.request(
      urls.signin,
      {},
      makeEnv(),
    )
    expect(noCookie.status).toBe(403)
    expect(noCookie.headers.getSetCookie()).toEqual([])

    const mismatched = await app.request(
      urls.signin,
      { headers: { Cookie: wrongCookie } },
      makeEnv(),
    )
    expect(mismatched.status).toBe(403)
    expect(mismatched.headers.getSetCookie()).toEqual([])
    expect(mocks.attachHandoff).not.toHaveBeenCalled()
    expect(mocks.failOpenedAttempt).not.toHaveBeenCalled()
  })

  it("rejects direct /auth/native/callback calls without valid per-kind cb proof with 403 and never mints OTT (RedTeam P1-1)", async () => {
    const { bindCookie, urls } = await startNativeOauth(validAttemptId)
    const errorCb = new URL(urls.error).searchParams.get("cb")!
    const generateOneTimeToken = vi.fn(async () => ({
      response: { token: "t".repeat(48) },
      headers: new Headers(),
    }))
    mocks.getAuth.mockReturnValue({ api: { generateOneTimeToken } })
    mocks.getOpenedAttempt.mockResolvedValue({
      id: validAttemptId,
      platform: "ios",
    })

    const forgedUrls = [
      `https://alook.ai/auth/native/callback?attempt=${validAttemptId}&kind=signin`,
      `https://alook.ai/auth/native/callback?attempt=${validAttemptId}&kind=signin&cb=${"0".repeat(64)}`,
      `https://alook.ai/auth/native/callback?attempt=${validAttemptId}&kind=signin&cb=${errorCb}`,
    ]
    for (const url of forgedUrls) {
      const res = await app.request(url, { headers: { Cookie: bindCookie } }, makeEnv())
      expect(res.status).toBe(403)
      expect(res.headers.getSetCookie()).toEqual([])
    }
    expect(generateOneTimeToken).not.toHaveBeenCalled()
    expect(mocks.attachHandoff).not.toHaveBeenCalled()
    expect(mocks.failOpenedAttempt).not.toHaveBeenCalled()
  })

  it("returns status-page HTML with AUTH_STATUS_PAGE_CSP for invalid host/attempt (400), expired attempt (410), and provider failures (502)", async () => {
    const badHost = await app.request(
      `https://evil.example/auth/native/start?attempt=${validAttemptId}`,
      {},
      makeEnv(),
    )
    expect(badHost.status).toBe(400)
    expect(badHost.headers.get("content-security-policy")).toBe(AUTH_STATUS_PAGE_CSP)

    mocks.claimStart.mockResolvedValueOnce(null)
    const gone = await app.request(
      `https://alook.ai/auth/native/start?attempt=${validAttemptId}`,
      {},
      makeEnv(),
    )
    expect(gone.status).toBe(410)
    expect(gone.headers.get("content-security-policy")).toBe(AUTH_STATUS_PAGE_CSP)

    mocks.claimStart.mockResolvedValueOnce({
      id: validAttemptId,
      provider: "github",
      platform: "macos",
    })
    mocks.getAuth.mockReturnValue({
      api: { signInSocial: vi.fn(async () => { throw new Error("provider down") }) },
    })
    const failed = await app.request(
      `https://alook.ai/auth/native/start?attempt=${validAttemptId}`,
      {},
      makeEnv(),
    )
    expect(failed.status).toBe(502)
    expect(mocks.failOpenedAttempt).toHaveBeenCalledWith(expect.anything(), validAttemptId, "start_failed")
  })

  it("redirects native callback errors to native return URL (never /sign-in) with sanitized failure codes", async () => {
    const { bindCookie, urls } = await startNativeOauth(validAttemptId)
    mocks.getOpenedAttempt.mockResolvedValueOnce({
      id: validAttemptId,
      platform: "ios",
    })

    const iosErr = await app.request(
      `${urls.error}&error=access_denied`,
      { headers: { Cookie: bindCookie } },
      makeEnv(),
    )
    expect(iosErr.status).toBe(302)
    expect(iosErr.headers.get("location")).toBe(
      `https://auth.alook.ai/auth/native/return?attempt=${validAttemptId}&status=access_denied`,
    )
    expect(iosErr.headers.getSetCookie()).toContain(
      "alook_native_oauth_bind=; Max-Age=0; Path=/auth/native/callback; HttpOnly; SameSite=Lax; Secure",
    )
    expect(mocks.failOpenedAttempt).toHaveBeenCalledWith(expect.anything(), validAttemptId, "access_denied")

    mocks.getOpenedAttempt.mockResolvedValueOnce({
      id: validAttemptId,
      platform: "macos",
    })
    const desktopErr = await app.request(
      `${urls.error}&error=unrecognized_detail`,
      { headers: { Cookie: bindCookie } },
      makeEnv(),
    )
    expect(desktopErr.status).toBe(302)
    expect(desktopErr.headers.get("location")).toBe(
      `ai.alook.desktop://auth/native/return?attempt=${validAttemptId}&status=oauth_callback_failed`,
    )
  })

  it("mints OTT handoff on callback signin/signup, expires browser analytics cookies, and redirects to native return URL", async () => {
    const { bindCookie, urls } = await startNativeOauth(validAttemptId)
    const token = "t".repeat(48)
    mocks.getOpenedAttempt.mockResolvedValue({
      id: validAttemptId,
      platform: "android",
    })
    mocks.attachHandoff.mockResolvedValue(true)
    mocks.getAuth.mockReturnValue({
      api: {
        generateOneTimeToken: vi.fn(async () => ({
          response: { token },
          headers: new Headers(),
        })),
      },
    })

    const res = await app.request(
      urls.signup,
      { headers: { Cookie: bindCookie } },
      makeEnv(),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get("location")).toBe(
      `https://auth.alook.ai/auth/native/return?attempt=${validAttemptId}&code=${token}`,
    )
    expect(res.headers.get("cache-control")).toBe("no-store, max-age=0")
    expect(res.headers.getSetCookie()).toEqual([
      "alook_native_oauth_bind=; Max-Age=0; Path=/auth/native/callback; HttpOnly; SameSite=Lax; Secure",
      "is_new_signup=; Max-Age=0; Path=/; SameSite=Lax; Secure",
      "is_sign_in=; Max-Age=0; Path=/; SameSite=Lax; Secure",
      "__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure",
    ])
  })

  it(
    "enriches first-touch on signup only, guards consent/tossed/duplicate cookies, "
      + "supports HTTP fallback, and fails open on DB error",
    async () => {
    const token = "u".repeat(48)
    const nowIso = new Date().toISOString()
    const ftRecord = {
      firstLandingPage: "/blog/openclaw",
      firstReferrerHost: "chatgpt.com",
      utmSource: "chatgpt",
      utmMedium: "referral",
      utmCampaign: "launch",
      utmContent: null,
      utmTerm: null,
      firstTouchAt: nowIso,
    }
    const validFtPair = formatFirstTouchSetCookie(ftRecord, true)!.split(";", 1)[0]!
    const httpFtPair = formatFirstTouchSetCookie(ftRecord, false)!.split(";", 1)[0]!
    const sig = createHmac("sha256", "secret-key").update("tok_signup").digest("base64")
    const sessionPair = `__Secure-better-auth.session_token=${encodeURIComponent(`tok_signup.${sig}`)}`
    const httpSessionPair = `better-auth.session_token=${encodeURIComponent(`tok_signup.${sig}`)}`
    const clearHttpsFt = "__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure"
    const setupCallback = async (baseUrl = "https://alook.ai") => {
      const started = await startNativeOauth(validAttemptId, baseUrl)
      mocks.getOpenedAttempt.mockResolvedValueOnce({
        id: validAttemptId,
        platform: "macos",
        provider: "google",
      })
      mocks.attachHandoff.mockResolvedValueOnce(true)
      mocks.getAuth.mockReturnValueOnce({
        api: {
          generateOneTimeToken: vi.fn(async () => ({
            response: { token },
            headers: new Headers(),
          })),
        },
      })
      return started
    }

    // 1) signup + valid __Host-alook_ft + authenticated session -> writes attribution and clears __Host-alook_ft
    const s1 = await setupCallback()
    mocks.getSessionWithUserByToken.mockResolvedValueOnce(
      makeHumanSession({ userId: "u_desktop_new", email: "new@alook.ai" }),
    )
    mocks.enrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const signupOk = await app.request(
      s1.urls.signup,
      { headers: { Cookie: `${s1.bindCookie}; ${sessionPair}; ${validFtPair}` } },
      makeEnv(),
    )
    expect(signupOk.status).toBe(302)
    expect(signupOk.headers.get("location")).toBe(
      `ai.alook.desktop://auth/native/return?attempt=${validAttemptId}&code=${token}`,
    )
    expect(signupOk.headers.getSetCookie()).toContain(clearHttpsFt)
    expect(mocks.enrichUserAttribution).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_desktop_new",
        entrySource: "desktop",
        clientType: "desktop",
        signupMethod: "google",
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "chatgpt.com",
        utmSource: "chatgpt",
        utmMedium: "referral",
        utmCampaign: "launch",
        firstTouchAt: nowIso,
      }),
    )

    // 2) signin -> NEVER writes attribution, still clears __Host-alook_ft
    mocks.enrichUserAttribution.mockClear()
    mocks.getSessionWithUserByToken.mockClear()
    const s2 = await setupCallback()
    const signinRes = await app.request(
      s2.urls.signin,
      { headers: { Cookie: `${s2.bindCookie}; ${sessionPair}; ${validFtPair}` } },
      makeEnv(),
    )
    expect(signinRes.status).toBe(302)
    expect(signinRes.headers.getSetCookie()).toContain(clearHttpsFt)
    expect(mocks.enrichUserAttribution).not.toHaveBeenCalled()
    expect(mocks.getSessionWithUserByToken).not.toHaveBeenCalled()

    // 3) consent=denied (including duplicate/malformed shadowing cookies) -> skips write, still clears __Host-alook_ft
    for (const deniedConsent of [
      "alook_analytics_consent=v1.denied",
      "alook_analytics_consent=v1.denied; alook_analytics_consent=v1.granted",
      "alook_analytics_consent=v1.granted; alook_analytics_consent=v1.denied",
      "alook_analytics_consent=v1.denied; alook_analytics_consent=%E0%A4%A",
      "alook_analytics_consent=%E0%A4%A; alook_analytics_consent=v1.denied",
    ]) {
      const s3 = await setupCallback()
      const deniedRes = await app.request(
        s3.urls.signup,
        {
          headers: {
            Cookie: `${s3.bindCookie}; ${sessionPair}; ${deniedConsent}; ${validFtPair}`,
          },
        },
        makeEnv(),
      )
      expect(deniedRes.status).toBe(302)
      expect(deniedRes.headers.getSetCookie()).toContain(clearHttpsFt)
    }
    expect(mocks.enrichUserAttribution).not.toHaveBeenCalled()

    // 4) tossed non-__Host- cookie, duplicate __Host- cookies, and malformed/oversized/invalid-path cookies -> ignored
    const badCookies = [
      httpFtPair,
      `${validFtPair}; ${validFtPair}`,
      "__Host-alook_ft=%E0%A4%A",
      `__Host-alook_ft=${"a".repeat(2060)}`,
      `__Host-alook_ft=${encodeURIComponent(JSON.stringify({ firstLandingPage: "/c/me", firstTouchAt: nowIso }))}`,
      `__Host-alook_ft=${encodeURIComponent(
        JSON.stringify({ firstLandingPage: "/c/invite/secret", firstTouchAt: nowIso }),
      )}`,
      "__Host-alook_ft=%7Bnot-json",
    ]
    for (const badFt of badCookies) {
      const sb = await setupCallback()
      const res = await app.request(
        sb.urls.signup,
        { headers: { Cookie: `${sb.bindCookie}; ${sessionPair}; ${badFt}` } },
        makeEnv(),
      )
      expect(res.status).toBe(302)
      expect(res.headers.getSetCookie()).toContain(clearHttpsFt)
    }
    expect(mocks.enrichUserAttribution).not.toHaveBeenCalled()

    // 5) non-HTTPS (http://localhost) fallback reads alook_ft, clears alook_ft, and rejects duplicate alook_ft
    const localBase = "http://localhost:3000"
    const sHttp = await setupCallback(localBase)
    mocks.getSessionWithUserByToken.mockResolvedValueOnce(
      makeHumanSession({ userId: "u_desktop_http", email: "http@alook.ai" }),
    )
    mocks.enrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const httpOk = await app.request(
      sHttp.urls.signup,
      { headers: { Cookie: `${sHttp.bindCookie}; ${httpSessionPair}; ${httpFtPair}` } },
      makeEnv({ BETTER_AUTH_URL: localBase }),
    )
    expect(httpOk.status).toBe(302)
    expect(httpOk.headers.getSetCookie()).toContain("alook_ft=; Path=/; Max-Age=0; SameSite=Lax")
    expect(mocks.enrichUserAttribution).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({ userId: "u_desktop_http", firstLandingPage: "/blog/openclaw" }),
    )
    mocks.enrichUserAttribution.mockClear()
    const sHttpDup = await setupCallback(localBase)
    const httpDup = await app.request(
      sHttpDup.urls.signup,
      { headers: { Cookie: `${sHttpDup.bindCookie}; ${httpSessionPair}; ${httpFtPair}; ${httpFtPair}` } },
      makeEnv({ BETTER_AUTH_URL: localBase }),
    )
    expect(httpDup.status).toBe(302)
    expect(mocks.enrichUserAttribution).not.toHaveBeenCalled()

    // 6) missing session -> skips write cleanly without failing callback
    const s5 = await setupCallback()
    const noSessionRes = await app.request(
      s5.urls.signup,
      { headers: { Cookie: `${s5.bindCookie}; ${validFtPair}` } },
      makeEnv(),
    )
    expect(noSessionRes.status).toBe(302)
    expect(mocks.enrichUserAttribution).not.toHaveBeenCalled()

    // 7) DB error in enrichUserAttribution -> fails open without breaking callback
    const s6 = await setupCallback()
    mocks.getSessionWithUserByToken.mockResolvedValueOnce(
      makeHumanSession({ userId: "u_desktop_err", email: "err@alook.ai" }),
    )
    mocks.enrichUserAttribution.mockRejectedValueOnce(new Error("D1_ERROR: busy"))
    const dbErrRes = await app.request(
      s6.urls.signup,
      { headers: { Cookie: `${s6.bindCookie}; ${sessionPair}; ${validFtPair}` } },
      makeEnv(),
    )
    expect(dbErrRes.status).toBe(302)
    expect(dbErrRes.headers.get("location")).toBe(
      `ai.alook.desktop://auth/native/return?attempt=${validAttemptId}&code=${token}`,
    )
    expect(dbErrRes.headers.getSetCookie()).toContain(clearHttpsFt)
  })
})
