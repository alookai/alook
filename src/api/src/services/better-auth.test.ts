import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiBetterAuthEnv } from "./better-auth"

const mockProbeAvailableDiscriminator = vi.fn()
const mockGetUserByEmailInternal = vi.fn()
const mockGetUserInternal = vi.fn()

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      user: {
        ...actual.queries.user,
        probeAvailableDiscriminator: (...args: unknown[]) =>
          mockProbeAvailableDiscriminator(...args),
        getUserByEmailInternal: (...args: unknown[]) =>
          mockGetUserByEmailInternal(...args),
        getUserInternal: (...args: unknown[]) =>
          mockGetUserInternal(...args),
      },
    },
  }
})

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
    const capture = vi.fn((options: unknown) => options)
    const rateCalls: Array<{ name: string; key: string }> = []
    const mockRate = vi.fn(async (_env: unknown, name: string, key: string) => {
      rateCalls.push({ name, key })
      if (name === "auth:otpSendDomain" && rateCalls.filter((c) => c.name === "auth:otpSendDomain").length > 1) {
        return { allowed: false as const, retryAfterSec: 1800 }
      }
      return { allowed: true as const }
    })
    const mockDoh = vi.fn(async () =>
      Response.json({ Status: 0, Answer: [{ type: 15, data: "10 mx.custom-catchall.io." }] }),
    )

    createAuth(makeEnv({ NODE_ENV: "production" }), {
      betterAuth: capture as never,
      getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
      checkRateLimit: mockRate as never,
      dohFetch: mockDoh as never,
    })

    const options = capture.mock.calls[0]?.[0] as {
      hooks: {
        before: (ctx: {
          path: string
          body: Record<string, unknown>
          headers: Headers
          request: Request
        }) => Promise<void>
      }
    }

    const req = new Request("https://alook.ai/api/auth/email-otp/send-verification-otp", {
      headers: { "CF-Connecting-IP": "198.51.100.42" },
    })

    await options.hooks.before({
      path: "/email-otp/send-verification-otp",
      body: { email: "a.b+1@gmail.com", type: "sign-in" },
      headers: req.headers,
      request: req,
    })
    await options.hooks.before({
      path: "/email-otp/send-verification-otp",
      body: { email: "AB@googlemail.com", type: "sign-in" },
      headers: req.headers,
      request: req,
    })

    const emailKeys = rateCalls.filter((c) => c.name === "auth:otpSend").map((c) => c.key)
    expect(emailKeys).toHaveLength(2)
    expect(emailKeys[0]).toBe(emailKeys[1])
    expect(rateCalls.filter((c) => c.name === "auth:otpSendDomain")).toHaveLength(0)

    await options.hooks.before({
      path: "/email-otp/send-verification-otp",
      body: { email: "u1@custom-catchall.io", type: "sign-in" },
      headers: req.headers,
      request: req,
    })
    await expect(
      options.hooks.before({
        path: "/email-otp/send-verification-otp",
        body: { email: "u2@custom-catchall.io", type: "sign-in" },
        headers: req.headers,
        request: req,
      }),
    ).rejects.toMatchObject({ statusCode: 429 })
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
    await expect(
      options.hooks.before({
        path: "/email-otp/send-verification-otp",
        body: { email: "alice@acme.io", type: "sign-in" },
        headers: req.headers,
        request: req,
      }),
    ).resolves.toBeUndefined()
    expect(rateCalls.filter((c) => c.name === "auth:otpSendDomain")).toHaveLength(
      domainCallsBeforeExisting,
    )

    // New unknown address on the same custom domain still consumes and hits auth:otpSendDomain.
    mockGetUserByEmailInternal.mockResolvedValueOnce(null)
    await expect(
      options.hooks.before({
        path: "/email-otp/send-verification-otp",
        body: { email: "new@acme.io", type: "sign-in" },
        headers: req.headers,
        request: req,
      }),
    ).rejects.toMatchObject({ statusCode: 429 })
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

  it("clamps oversized or invalid AUTH_OTP_RATE_LIMIT_WINDOW_SEC and AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC overrides before calling checkRateLimit", async () => {
    const capture = vi.fn((options: unknown) => options)
    const calls: Array<{ name: string; overrides?: { windowMs?: number; max?: number } }> = []
    const mockRate = vi.fn(async (_env: unknown, name: string, _key: string, overrides?: { windowMs?: number; max?: number }) => {
      calls.push({ name, overrides })
      return { allowed: true as const }
    })

    createAuth(
      makeEnv({
        NODE_ENV: "production",
        AUTH_OTP_RATE_LIMIT_WINDOW_SEC: "3600",
        AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC: "86400",
      }),
      {
        betterAuth: capture as never,
        getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })) as never,
        checkRateLimit: mockRate as never,
      },
    )

    const options = capture.mock.calls[0]?.[0] as {
      hooks: {
        before: (ctx: { path: string; body: Record<string, unknown>; headers: Headers; request: Request }) => Promise<void>
      }
    }
    const req = new Request("https://alook.ai/api/auth/email-otp/send-verification-otp", {
      headers: { "CF-Connecting-IP": "198.51.100.55" },
    })
    await options.hooks.before({
      path: "/email-otp/send-verification-otp",
      body: { email: "alice@gmail.com", type: "sign-in" },
      headers: req.headers,
      request: req,
    })

    expect(calls.find((c) => c.name === "auth:otpSend")?.overrides).toEqual({ windowMs: 60_000, max: 5 })
    expect(calls.find((c) => c.name === "auth:otpSendIp")?.overrides).toEqual({ windowMs: 3_600_000, max: 20 })
  })
})
