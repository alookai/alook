import { beforeEach, describe, expect, it, vi } from "vitest"
import { mockSharedDbQueries } from "../routes/route-test-helpers"
import type { ApiBetterAuthEnv } from "./better-auth"

const mockProbeAvailableDiscriminator = vi.fn()
const mockGetUserByEmailInternal = vi.fn()
const mockGetUserInternal = vi.fn()
const mockRecordSignupBaseline = vi.fn()

vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries(
    {
      user: {
        probeAvailableDiscriminator: (...args: unknown[]) => mockProbeAvailableDiscriminator(...args),
        getUserByEmailInternal: (...args: unknown[]) => mockGetUserByEmailInternal(...args),
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      productAnalytics: {
        recordSignupBaseline: (...args: unknown[]) => mockRecordSignupBaseline(...args),
      },
    },
    { preserveD1Retry: true },
  ),
)

import { createAuth } from "./better-auth"

function makeEnv(overrides: Partial<ApiBetterAuthEnv> = {}): ApiBetterAuthEnv {
  return {
    DB: {} as D1Database,
    NODE_ENV: "production",
    BETTER_AUTH_URL: "https://alook.ai",
    BETTER_AUTH_SECRET: "better-auth-test-secret",
    WS_DO_WORKER: {
      fetch: vi.fn(async () => Response.json({ allowed: true })),
    } as unknown as Fetcher,
    EMAIL_WORKER: {
      fetch: vi.fn(async () => new Response("ok", { status: 200 })),
    } as unknown as Fetcher,
    ...overrides,
  }
}

function createOtpBeforeHook(
  envOverrides: Partial<ApiBetterAuthEnv>,
  deps: { checkRateLimit?: unknown; dohFetch?: unknown },
) {
  const capture = vi.fn((options: unknown) => options)
  createAuth(makeEnv({ NODE_ENV: "production", ...envOverrides }), {
    betterAuth: capture as never,
    getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
    ...deps,
  } as never)
  const { hooks } = capture.mock.calls[0]?.[0] as {
    hooks: { before: (ctx: { path: string; body: Record<string, unknown>; headers: Headers; request: Request }) => Promise<void> }
  }
  return (email: string, ip = "198.51.100.42") => {
    const request = new Request("https://alook.ai/api/auth/email-otp/send-verification-otp", {
      headers: { "CF-Connecting-IP": ip },
    })
    return hooks.before({
      path: "/email-otp/send-verification-otp",
      body: { email, type: "sign-in" },
      headers: request.headers,
      request,
    })
  }
}

describe("createAuth anti-abuse & forensic hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockProbeAvailableDiscriminator.mockResolvedValue("1234")
    mockGetUserByEmailInternal.mockResolvedValue(null)
  })

  it("configures advanced.ipAddress.ipAddressHeaders strictly to cf-connecting-ip in production and adds x-forwarded-for in dev", () => {
    const capture = vi.fn((options: unknown) => options)

    createAuth(makeEnv({ NODE_ENV: "production" }), {
      betterAuth: capture as never,
    })
    const prodOptions = capture.mock.calls[0]?.[0] as {
      advanced?: { ipAddress?: { ipAddressHeaders?: string[] } }
    }
    expect(prodOptions.advanced?.ipAddress?.ipAddressHeaders).toEqual(["cf-connecting-ip"])

    capture.mockClear()
    createAuth(makeEnv({ NODE_ENV: "development" }), {
      betterAuth: capture as never,
    })
    const devOptions = capture.mock.calls[0]?.[0] as {
      advanced?: { ipAddress?: { ipAddressHeaders?: string[] } }
    }
    expect(devOptions.advanced?.ipAddress?.ipAddressHeaders).toEqual([
      "cf-connecting-ip",
      "x-forwarded-for",
    ])
  })

  it("enforces non-major domain OTP rate limit while exempting major providers and folds Gmail/Googlemail aliases into one canonical auth:otpSend bucket", async () => {
    const rateCalls: Array<{ name: string; key: string }> = []
    const sendOtp = createOtpBeforeHook({}, {
      checkRateLimit: vi.fn(async (_env: unknown, name: string, key: string) => {
        rateCalls.push({ name, key })
        if (name === "auth:otpSendDomain" && rateCalls.filter((c) => c.name === "auth:otpSendDomain").length > 1) {
          return { allowed: false as const, retryAfterSec: 1800 }
        }
        return { allowed: true as const }
      }),
      dohFetch: vi.fn(async () =>
        Response.json({ Status: 0, Answer: [{ type: 15, data: "10 mx.custom-catchall.io." }] }),
      ),
    })

    await sendOtp("a.b+1@gmail.com")
    await sendOtp("AB@googlemail.com")

    const emailKeys = rateCalls.filter((c) => c.name === "auth:otpSend").map((c) => c.key)
    expect(emailKeys).toHaveLength(2)
    expect(emailKeys[0]).toBe(emailKeys[1])
    expect(rateCalls.filter((c) => c.name === "auth:otpSendDomain")).toHaveLength(0)

    await sendOtp("u1@custom-catchall.io")
    await expect(sendOtp("u2@custom-catchall.io")).rejects.toMatchObject({ statusCode: 429 })
    expect(rateCalls.filter((c) => c.name === "auth:otpSendDomain")).toHaveLength(2)

    // Existing registered user on a non-major custom domain bypasses auth:otpSendDomain
    // so an attacker flooding fake addresses on @acme.io cannot DoS existing users.
    const domainCallsBeforeExisting = rateCalls.filter((c) => c.name === "auth:otpSendDomain").length
    mockGetUserByEmailInternal.mockResolvedValueOnce({
      id: "u_existing_acme",
      email: "alice@acme.io",
      isBot: false,
      deletedAt: null,
    })
    await expect(sendOtp("alice@acme.io")).resolves.toBeUndefined()
    expect(rateCalls.filter((c) => c.name === "auth:otpSendDomain")).toHaveLength(
      domainCallsBeforeExisting,
    )

    // New unknown address on the same custom domain still consumes and hits auth:otpSendDomain.
    mockGetUserByEmailInternal.mockResolvedValueOnce(null)
    await expect(sendOtp("new@acme.io")).rejects.toMatchObject({ statusCode: 429 })
    expect(rateCalls.filter((c) => c.name === "auth:otpSendDomain")).toHaveLength(
      domainCallsBeforeExisting + 1,
    )
  })

  it("logs auth_user_created forensic telemetry without leaking raw email or IP", async () => {
    const capture = vi.fn((options: unknown) => options)
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)

    createAuth(makeEnv({ NODE_ENV: "production" }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
    })

    const options = capture.mock.calls[0]?.[0] as {
      databaseHooks: {
        user: {
          create: {
            after: (
              user: { id: string; email: string; name: string },
              ctx?: { request?: Request; setCookie: ReturnType<typeof vi.fn> },
            ) => Promise<void>
          }
        }
      }
    }

    const request = Object.assign(
      new Request("https://alook.ai/api/auth/sign-in/email-otp", {
        headers: {
          "CF-Connecting-IP": "198.51.100.88",
          "User-Agent": "Mozilla/5.0 " + "x".repeat(200),
        },
      }),
      { cf: { asn: 13335, country: "US" } },
    )
    const setCookie = vi.fn()
    await options.databaseHooks.user.create.after(
      { id: "u_new_1", email: "secret.local@gmail.com", name: "Alice" },
      { request, setCookie },
    )

    const createdLog = logSpy.mock.calls
      .map((call) => call[0])
      .find((entry) => entry && typeof entry === "object" && (entry as { msg?: string }).msg === "auth_user_created") as
      | Record<string, unknown>
      | undefined
    expect(createdLog).toMatchObject({
      msg: "auth_user_created",
      userId: "u_new_1",
      method: "email",
      emailDomain: "gmail.com",
      asn: 13335,
      country: "US",
    })
    expect(typeof createdLog?.ipHash).toBe("string")
    expect((createdLog?.ipHash as string).length).toBe(64)
    expect((createdLog?.userAgent as string).length).toBeLessThanOrEqual(160)
    expect(JSON.stringify(createdLog)).not.toContain("secret.local")
    expect(JSON.stringify(createdLog)).not.toContain("198.51.100.88")

    logSpy.mockRestore()
  })

  it("sets is_new_signup only on new signups and is_sign_in only on returning logins without cookie overlap", async () => {
    const capture = vi.fn((options: unknown) => options)
    createAuth(makeEnv({ NODE_ENV: "production" }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
    })

    type HookCtx = { request?: Request; setCookie: ReturnType<typeof vi.fn>; getCookie: ReturnType<typeof vi.fn> }
    const makeCtx = (url: string): HookCtx => ({ request: new Request(url), setCookie: vi.fn(), getCookie: vi.fn(() => undefined) })
    const { databaseHooks } = capture.mock.calls[0]?.[0] as {
      databaseHooks: {
        user: { create: { after: (u: { id: string; email: string; name: string }, ctx?: HookCtx) => Promise<void> } }
        session: { create: { after: (s: { userId: string }, ctx?: HookCtx) => Promise<void> } }
      }
    }

    const signupCtx = makeCtx("https://alook.ai/api/auth/callback/google")
    await databaseHooks.user.create.after({ id: "u_fresh_1", email: "fresh@gmail.com", name: "Fresh" }, signupCtx)
    await databaseHooks.session.create.after({ userId: "u_fresh_1" }, signupCtx)
    expect(signupCtx.setCookie.mock.calls.map(([name, value]) => [name, value])).toEqual([["is_new_signup", "google"]])
    expect(mockRecordSignupBaseline).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_fresh_1",
        signupMethod: "google",
      }),
    )

    const loginCtx = makeCtx("https://alook.ai/api/auth/sign-in/email-otp")
    await databaseHooks.session.create.after({ userId: "u_existing_1" }, loginCtx)
    expect(loginCtx.setCookie.mock.calls.map(([name, value]) => [name, value])).toEqual([["is_sign_in", "email_otp"]])
  })

  it("enables rateLimit in self-hosted mode, enforces avatar URL allowlist (including userinfo/port rejection), and fails closed on session.create DB errors", async () => {
    const capture = vi.fn((options: unknown) => options)
    createAuth(makeEnv({ NODE_ENV: "development", ALOOK_SELF_HOSTED: "1" }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
    })
    const opts = capture.mock.calls[0]?.[0] as {
      rateLimit: { enabled: boolean }
      databaseHooks: {
        user: {
          create: { before: (user: Record<string, unknown>) => Promise<{ data: Record<string, unknown> }> }
          update: { before: (data: Record<string, unknown>) => Promise<{ data: Record<string, unknown> } | undefined> }
        }
        session: { create: { before: (session: { userId: string }) => Promise<unknown> } }
      }
    }
    expect(opts.rateLimit.enabled).toBe(true)

    const createdBadImg = await opts.databaseHooks.user.create.before({
      id: "u_new",
      email: "new@example.com",
      name: "New",
      image: "https://tracker.example/x.png",
    })
    expect(createdBadImg.data.image).toBeNull()

    expect(await opts.databaseHooks.user.update.before({
      image: "https://lh5.googleusercontent.com/a/avatar123",
    })).toBeUndefined()

    expect(await opts.databaseHooks.user.update.before({
      image: "/api/community/users/u_1/avatar?v=2",
    })).toBeUndefined()

    for (const badImage of [
      "https://evil.example/beacon.png",
      "https://user:pass@avatars.githubusercontent.com/u/1",
      "https://avatars.githubusercontent.com:8443/u/1",
    ]) {
      const stripped = await opts.databaseHooks.user.update.before({ name: "Alice", image: badImage })
      expect(stripped?.data).not.toHaveProperty("image")
    }

    mockGetUserInternal.mockRejectedValueOnce(new Error("D1 unavailable"))
    expect(await opts.databaseHooks.session.create.before({ userId: "u_1" })).toBe(false)
  })

  it("clamps oversized and invalid AUTH_OTP*_WINDOW_SEC overrides before calling checkRateLimit", async () => {
    for (const [envOverrides, expectedEmail, expectedIp] of [
      [{ AUTH_OTP_RATE_LIMIT_WINDOW_SEC: "3600", AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC: "86400" }, { windowMs: 60_000, max: 5 }, { windowMs: 3_600_000, max: 20 }],
      [{ AUTH_OTP_RATE_LIMIT_WINDOW_SEC: "-5", AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC: "bad" }, { windowMs: 60_000, max: 5 }, { windowMs: 600_000, max: 20 }],
    ] as const) {
      const calls: Array<{ name: string; overrides?: unknown }> = []
      const sendOtp = createOtpBeforeHook(envOverrides, {
        checkRateLimit: async (_e: unknown, name: string, _k: string, overrides?: unknown) => {
          calls.push({ name, overrides })
          return { allowed: true as const }
        },
      })
      await sendOtp("alice@gmail.com", "198.51.100.55")
      expect(calls.find((c) => c.name === "auth:otpSend")?.overrides).toEqual(expectedEmail)
      expect(calls.find((c) => c.name === "auth:otpSendIp")?.overrides).toEqual(expectedIp)
    }
  })

  it("revokes user WS session best-effort in session.delete.after and tolerates 404 from older ws-do", async () => {
    const wsFetch = vi.fn(async () => new Response("Not Found", { status: 404 }))
    const capture = vi.fn((options: unknown) => options)
    createAuth(makeEnv({ WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
    })
    const opts = capture.mock.calls[0]?.[0] as {
      databaseHooks: {
        session: { delete: { after: (s: { id: string; userId: string }, ctx?: unknown) => Promise<void> } }
      }
    }
    await expect(opts.databaseHooks.session.delete.after({ id: "sess-1", userId: "u_1" }, undefined)).resolves.toBeUndefined()
    expect(wsFetch).toHaveBeenCalledOnce()
    const [urlOrReq, init] = wsFetch.mock.calls[0] as unknown as [string | Request, RequestInit | undefined]
    const url = typeof urlOrReq === "string" ? urlOrReq : urlOrReq.url
    const body = typeof urlOrReq === "string" ? JSON.parse(String(init?.body ?? "{}")) : await urlOrReq.json()
    expect(url).toContain("/user/u_1/revoke-session")
    expect(body).toEqual({ sessionId: "sess-1" })
  })

  it("hardens self-hosted trustedOrigins and keeps reserved bot email domains blocked while prod stays unchanged", async () => {
    const dohFetch = vi.fn(async () => Response.json({ Status: 3 }))
    const prodCapture = vi.fn((options: unknown) => options)
    createAuth(makeEnv({ NODE_ENV: "production" }), {
      betterAuth: prodCapture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
      dohFetch: dohFetch as never,
    })
    const prodOpts = prodCapture.mock.calls[0]?.[0] as {
      trustedOrigins: unknown
      databaseHooks: { user: { create: { before: (u: Record<string, unknown>) => Promise<unknown> } } }
    }
    expect(prodOpts.trustedOrigins).toEqual([])
    await expect(
      prodOpts.databaseHooks.user.create.before({ id: "u_bad", email: "user@local.alook", name: "User" }),
    ).rejects.toThrow(/cannot receive emails/i)
    expect(dohFetch).toHaveBeenCalledOnce()

    // Self-hosted WITH ALOOK_PUBLIC_URL: never reflect spoofed X-Forwarded-Host or Host headers
    dohFetch.mockClear()
    const publicCapture = vi.fn((options: unknown) => options)
    createAuth(
      makeEnv({
        NODE_ENV: "development",
        BETTER_AUTH_URL: "http://localhost:15210",
        ALOOK_SELF_HOSTED: "1",
        ALOOK_PUBLIC_URL: "https://alook.internal.example",
      }),
      {
        betterAuth: publicCapture as never,
        getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
        dohFetch: dohFetch as never,
      },
    )
    const publicOpts = publicCapture.mock.calls[0]?.[0] as {
      trustedOrigins: (request?: Request) => string[]
      databaseHooks: { user: { create: { before: (u: Record<string, unknown>) => Promise<{ data: Record<string, unknown> }> } } }
    }
    const created = await publicOpts.databaseHooks.user.create.before({
      id: "u_self",
      email: "owner@alook.local",
      name: "Owner",
    })
    expect(created.data.email).toBe("owner@alook.local")
    expect(dohFetch).not.toHaveBeenCalled()
    // Reserved bot email domain must remain blocked even in self-hosted mode
    await expect(
      publicOpts.databaseHooks.user.create.before({
        id: "u_bot_spoof",
        email: "impostor@bots.alook.local",
        name: "Impostor",
      }),
    ).rejects.toThrow(/invalid email/i)
    expect(
      publicOpts.trustedOrigins(
        new Request("http://attacker.example:15210/api/auth/sign-in/email", {
          headers: { "x-forwarded-host": "evil.example:15210", "x-forwarded-proto": "https" },
        }),
      ),
    ).toEqual(["https://alook.internal.example", "http://localhost:15210"])

    // Self-hosted WITHOUT ALOOK_PUBLIC_URL: allow loopback & private literal IPs, reject public hosts
    const lanCapture = vi.fn((options: unknown) => options)
    createAuth(
      makeEnv({
        NODE_ENV: "development",
        BETTER_AUTH_URL: "http://localhost:15210",
        ALOOK_SELF_HOSTED: "1",
      }),
      {
        betterAuth: lanCapture as never,
        getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
        dohFetch: dohFetch as never,
      },
    )
    const lanOpts = lanCapture.mock.calls[0]?.[0] as {
      trustedOrigins: (request?: Request) => string[]
    }
    expect(
      lanOpts.trustedOrigins(
        new Request("http://localhost:15214/api/auth/sign-in/email", {
          headers: { "x-forwarded-host": "192.168.1.50:15210", "x-forwarded-proto": "http" },
        }),
      ),
    ).toEqual(["http://localhost:15210", "http://192.168.1.50:15210"])
    expect(
      lanOpts.trustedOrigins(
        new Request("http://localhost:15214/api/auth/sign-in/email", {
          headers: { "x-forwarded-host": "100.80.1.2:15210", "x-forwarded-proto": "https" },
        }),
      ),
    ).toEqual(["http://localhost:15210", "https://100.80.1.2:15210"])
    expect(
      lanOpts.trustedOrigins(
        new Request("http://localhost:15214/api/auth/sign-in/email", {
          headers: { "x-forwarded-host": "[fd12:3456::1]:15210", "x-forwarded-proto": "http" },
        }),
      ),
    ).toEqual(["http://localhost:15210", "http://[fd12:3456::1]:15210"])
    expect(
      lanOpts.trustedOrigins(
        new Request("http://localhost:15214/api/auth/sign-in/email", {
          headers: { "x-forwarded-host": "attacker.example:15210", "x-forwarded-proto": "https" },
        }),
      ),
    ).toEqual(["http://localhost:15210"])
    expect(
      lanOpts.trustedOrigins(
        new Request("http://localhost:15214/api/auth/sign-in/email", {
          headers: { "x-forwarded-host": "8.8.8.8:15210", "x-forwarded-proto": "http" },
        }),
      ),
    ).toEqual(["http://localhost:15210"])
  })

  it("blocks server-only Better Auth paths inside hooks.before while preserving server-side one-time-token API calls", async () => {
    const capture = vi.fn((options: unknown) => options)
    createAuth(makeEnv({ NODE_ENV: "development" }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
    })
    const { hooks } = capture.mock.calls[0]?.[0] as {
      hooks: {
        before: (ctx: { path: string; body?: Record<string, unknown>; headers?: Headers; request?: Request }) => Promise<void>
      }
    }

    const req = new Request("https://alook.ai/api/auth/update-user", { method: "POST" })
    for (const path of [
      "/update-user",
      "/update-user/",
      "/email-otp/check-verification-otp",
      "/one-time-token",
      "/one-time-token/generate",
      "/one-time-token/verify",
    ]) {
      await expect(
        hooks.before({ path, headers: req.headers, request: req }),
        `expected hooks.before to block HTTP ${path}`,
      ).rejects.toMatchObject({ statusCode: 404 })
    }

    // Internal server-side auth.api.generateOneTimeToken / verifyOneTimeToken calls omit ctx.request
    await expect(hooks.before({ path: "/one-time-token/generate" })).resolves.toBeUndefined()
    await expect(hooks.before({ path: "/one-time-token/verify" })).resolves.toBeUndefined()
    // /update-user and /email-otp/check-verification-otp stay blocked even without ctx.request
    await expect(hooks.before({ path: "/update-user" })).rejects.toMatchObject({ statusCode: 404 })
    await expect(hooks.before({ path: "/email-otp/check-verification-otp" })).rejects.toMatchObject({ statusCode: 404 })
  })

  it("enforces OTP send and sign-up hooks.before guards on single trailing-slash paths", async () => {
    const capture = vi.fn((options: unknown) => options)
    const mockRateLimit = vi.fn(async () => ({ allowed: false, retryAfterSec: 45 }))
    createAuth(makeEnv({ NODE_ENV: "production" }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
      checkRateLimit: mockRateLimit as never,
    })
    const { hooks } = capture.mock.calls[0]?.[0] as {
      hooks: {
        before: (ctx: { path: string; body?: Record<string, unknown>; headers?: Headers; request?: Request }) => Promise<void>
      }
    }

    // 1. Prod forget-password block applies on /email-otp/send-verification-otp/
    await expect(
      hooks.before({
        path: "/email-otp/send-verification-otp/",
        body: { email: "alice@gmail.com", type: "forget-password" },
        headers: new Headers(),
      }),
    ).rejects.toMatchObject({ statusCode: 404 })

    // 2. Reserved bot domain block applies on /email-otp/send-verification-otp/
    const { COMMUNITY_BOT_EMAIL_DOMAIN } = await import("@alook/shared")
    await expect(
      hooks.before({
        path: "/email-otp/send-verification-otp/",
        body: { email: `sneaky@${COMMUNITY_BOT_EMAIL_DOMAIN}`, type: "sign-in" },
        headers: new Headers(),
      }),
    ).rejects.toMatchObject({ statusCode: 400 })

    // 3. OTP IP rate limit applies on /email-otp/send-verification-otp/
    await expect(
      hooks.before({
        path: "/email-otp/send-verification-otp/",
        body: { email: "alice@gmail.com", type: "sign-in" },
        headers: new Headers({ "cf-connecting-ip": "203.0.113.10" }),
      }),
    ).rejects.toMatchObject({ statusCode: 429 })
    expect(mockRateLimit).toHaveBeenCalled()

    // 4. Reserved bot domain block applies on /sign-up/email/
    await expect(
      hooks.before({
        path: "/sign-up/email/",
        body: { email: `bot@${COMMUNITY_BOT_EMAIL_DOMAIN}` },
        headers: new Headers(),
      }),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it("revokes Direct Reply tokens on remote session deletion while keeping mobile sign-out scoped", async () => {
    const { queries } = await import("@alook/shared/db")
    const disableSpy = vi.spyOn(queries.communityPushDevice, "disablePushDevice").mockResolvedValue(true)
    const clearSpy = vi.spyOn(queries.communityPushDevice, "clearUserDirectReplyTokenHashes").mockResolvedValue(1)
    try {
      const capture = vi.fn((options: unknown) => options)
      createAuth(makeEnv(), {
        betterAuth: capture as never,
        getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
      })
      const opts = capture.mock.calls[0]?.[0] as {
        databaseHooks: {
          session: {
            delete: { after: (s: { id: string; userId: string }, ctx?: { request?: Request }) => Promise<void> }
          }
        }
      }
      const after = opts.databaseHooks.session.delete.after

      // 1. Single-device mobile sign-out disables only that installation.
      await after(
        { id: "s1", userId: "u_1" },
        {
          request: new Request("https://alook.ai/api/auth/sign-out", {
            headers: { "X-Alook-Push-Installation-Id": "inst-android-self" },
          }),
        },
      )
      expect(disableSpy).toHaveBeenCalledWith(
        { kind: "primary-db" },
        expect.objectContaining({ userId: "u_1", installationId: "inst-android-self" }),
      )
      expect(clearSpy).not.toHaveBeenCalled()

      // 2. Web/Desktop /sign-out (no installation header) and passive /get-session expiry are no-ops.
      disableSpy.mockClear()
      clearSpy.mockClear()
      await after({ id: "s2a", userId: "u_1" }, { request: new Request("https://alook.ai/api/auth/sign-out") })
      await after({ id: "s2b", userId: "u_1" }, { request: new Request("https://alook.ai/api/auth/get-session") })
      await after(
        { id: "s2c", userId: "u_1" },
        {
          request: new Request("https://alook.ai/api/auth/get-session", {
            headers: { "X-Alook-Push-Installation-Id": "inst-android-self" },
          }),
        },
      )
      expect(disableSpy).not.toHaveBeenCalled()
      expect(clearSpy).not.toHaveBeenCalled()

      // 3. Mobile /change-password & /revoke-other-sessions clear other devices & dedupe per Request.
      const revokeOtherReq = new Request("https://alook.ai/api/auth/revoke-other-sessions", {
        headers: { "X-Alook-Push-Installation-Id": "inst-android-self" },
      })
      await after({ id: "s3a", userId: "u_1" }, { request: revokeOtherReq })
      await after({ id: "s3b", userId: "u_1" }, { request: revokeOtherReq })
      expect(disableSpy).not.toHaveBeenCalled()
      expect(clearSpy).toHaveBeenCalledTimes(1)
      expect(clearSpy).toHaveBeenCalledWith(
        { kind: "primary-db" },
        expect.objectContaining({ userId: "u_1", excludeInstallationId: "inst-android-self" }),
      )

      clearSpy.mockClear()
      await after(
        { id: "s3c", userId: "u_1" },
        {
          request: new Request("https://alook.ai/api/auth/change-password", {
            headers: { "X-Alook-Push-Installation-Id": "inst-android-self" },
          }),
        },
      )
      expect(disableSpy).not.toHaveBeenCalled()
      expect(clearSpy).toHaveBeenCalledWith(
        { kind: "primary-db" },
        expect.objectContaining({ userId: "u_1", excludeInstallationId: "inst-android-self" }),
      )

      // 4. /revoke-session, /revoke-sessions, and /delete-user fail-closed (clear all even with header).
      for (const path of ["/api/auth/revoke-session", "/api/auth/revoke-sessions", "/api/auth/delete-user"]) {
        clearSpy.mockClear()
        await after(
          { id: `s4-${path}`, userId: "u_1" },
          {
            request: new Request(`https://alook.ai${path}`, {
              headers: { "X-Alook-Push-Installation-Id": "inst-android-self" },
            }),
          },
        )
        expect(disableSpy).not.toHaveBeenCalled()
        expect(clearSpy).toHaveBeenCalledWith(
          { kind: "primary-db" },
          expect.objectContaining({ userId: "u_1" }),
        )
        expect(clearSpy.mock.calls[0]?.[1]).not.toHaveProperty("excludeInstallationId")
      }

      // 5. Dedup is per (request, userId) and rolls back on transient DB error so subsequent rows retry.
      clearSpy.mockClear()
      clearSpy.mockRejectedValueOnce(new Error("transient D1 error")).mockResolvedValue(1)
      const retryReq = new Request("https://alook.ai/api/auth/revoke-sessions")
      await after({ id: "s5a", userId: "u_1" }, { request: retryReq })
      await after({ id: "s5b", userId: "u_1" }, { request: retryReq })
      await after({ id: "s5c", userId: "u_2" }, { request: retryReq })
      expect(clearSpy).toHaveBeenCalledTimes(3)
      expect(clearSpy.mock.calls.map((c) => c[1].userId)).toEqual(["u_1", "u_1", "u_2"])
    } finally {
      disableSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })
})
