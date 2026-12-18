import { AUTH_STATUS_PAGE_CSP } from "@alook/shared/auth-status-page"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mocks = vi.hoisted(() => ({
  getAuth: vi.fn(),
  claimStart: vi.fn(),
  getOpenedAttempt: vi.fn(),
  attachHandoff: vi.fn(),
  failOpenedAttempt: vi.fn(),
}))

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/better-auth", async () => {
  const actual = await vi.importActual<typeof import("../services/better-auth")>("../services/better-auth")
  return {
    ...actual,
    getAuth: (...args: unknown[]) => mocks.getAuth(...args),
  }
})

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      nativeOauth: {
        ...actual.queries.nativeOauth,
        claimStart: (...args: unknown[]) => mocks.claimStart(...args),
        getOpenedAttempt: (...args: unknown[]) => mocks.getOpenedAttempt(...args),
        attachHandoff: (...args: unknown[]) => mocks.attachHandoff(...args),
        failOpenedAttempt: (...args: unknown[]) => mocks.failOpenedAttempt(...args),
      },
    },
  }
})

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

  async function startNativeOauth(attemptId: string): Promise<{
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
      `https://alook.ai/auth/native/start?attempt=${attemptId}`,
      {},
      makeEnv(),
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
    ])
  })
})
