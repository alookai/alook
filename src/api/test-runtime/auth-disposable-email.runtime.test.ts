/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_BOT_EMAIL_DOMAIN, type RateLimitName } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { createAuth, type ApiAuthRuntimeDeps, type ApiBetterAuthEnv } from "../src/services/better-auth"
import { getPrimaryDb } from "../src/services/db"

const runtimeEnv = env as unknown as ApiBetterAuthEnv & { DB: D1Database }
const createdEmails: string[] = []

function otpVerificationIdentifiers(email: string): [string, string, string] {
  const normalized = email.trim().toLowerCase()
  return [
    `sign-in-otp-${normalized}`,
    `forget-password-otp-${normalized}`,
    `email-verification-otp-${normalized}`,
  ]
}

afterEach(async () => {
  for (const email of createdEmails.splice(0)) {
    const normalized = email.trim().toLowerCase()
    const row = await queries.user.getUserByEmailInternal(getPrimaryDb(runtimeEnv.DB), normalized)
    if (row) {
      await runtimeEnv.DB.prepare('DELETE FROM "session" WHERE userId = ?').bind(row.id).run()
      await runtimeEnv.DB.prepare('DELETE FROM "account" WHERE userId = ?').bind(row.id).run()
      await runtimeEnv.DB.prepare('DELETE FROM "user" WHERE id = ?').bind(row.id).run()
    }
    const [signInId, resetId, verifyId] = otpVerificationIdentifiers(normalized)
    await runtimeEnv.DB.prepare(
      'DELETE FROM "verification" WHERE identifier IN (?, ?, ?)',
    ).bind(signInId, resetId, verifyId).run()
  }
})

async function countVerificationsForEmail(email: string): Promise<number> {
  const [signInId, resetId, verifyId] = otpVerificationIdentifiers(email)
  const row = await runtimeEnv.DB.prepare(
    'SELECT COUNT(*) AS count FROM "verification" WHERE identifier IN (?, ?, ?)',
  ).bind(signInId, resetId, verifyId).first<{ count: number }>()
  return Number(row?.count ?? 0)
}

function makeDohFetch(mxByDomain: Record<string, unknown>) {
  return vi.fn<typeof fetch>(async (input) => {
    const domain = new URL(String(input)).searchParams.get("name") ?? ""
    const payload = mxByDomain[domain] ?? {
      Status: 0,
      Answer: [{ type: 15, data: "10 aspmx.l.google.com." }],
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/dns-json" },
    })
  })
}

function makeAuthHarness(options: {
  mode?: "production" | "development"
  envOverrides?: Partial<ApiBetterAuthEnv>
  mxByDomain?: Record<string, unknown>
  ipLimitMax?: number
  emailLimitMax?: number
} = {}) {
  const emailWorkerFetches: Array<{ url: string; body: string }> = []
  const dohFetch = makeDohFetch(options.mxByDomain ?? {})
  const rateCounts = new Map<string, number>()
  const rateLimitCalls: Array<{ name: RateLimitName; key: string; max?: number; windowMs?: number }> = []

  const checkRateLimit: NonNullable<ApiAuthRuntimeDeps["checkRateLimit"]> = async (
    _env,
    name,
    key,
    overrides,
  ) => {
    rateLimitCalls.push({ name, key, max: overrides?.max, windowMs: overrides?.windowMs })
    const limit =
      name === "auth:otpSendIp"
        ? (options.ipLimitMax ?? overrides?.max ?? 20)
        : (options.emailLimitMax ?? overrides?.max ?? 5)
    const bucketKey = `${name}:${key}`
    const next = (rateCounts.get(bucketKey) ?? 0) + 1
    rateCounts.set(bucketKey, next)
    if (next > limit) {
      return { allowed: false, retryAfterSec: name === "auth:otpSendIp" ? 120 : 45 }
    }
    return { allowed: true }
  }

  const authEnv: ApiBetterAuthEnv = {
    ...runtimeEnv,
    NODE_ENV: options.mode ?? "production",
    BETTER_AUTH_URL: "https://alook.ai",
    BETTER_AUTH_SECRET: "runtime-disposable-email-test-secret-0123456789",
    EMAIL_WORKER: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        emailWorkerFetches.push({
          url: String(input),
          body: typeof init?.body === "string" ? init.body : "",
        })
        return Response.json({ ok: true })
      },
    } as unknown as Fetcher,
    ...options.envOverrides,
  }

  const auth = createAuth(authEnv, {
    checkRateLimit,
    dohFetch,
    syncResendSignupContact: async () => undefined,
  })

  return { auth, authEnv, emailWorkerFetches, dohFetch, rateLimitCalls }
}

async function postAuth(
  auth: ReturnType<typeof createAuth>,
  path: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return auth.handler(
    new Request(`https://alook.ai/api/auth${path}`, {
      method: "POST",
      headers: {
        Origin: "https://alook.ai",
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    }),
  )
}

async function seedUser(input: {
  email: string
  deletedAt?: string | null
  isBot?: boolean
}) {
  const normalized = input.email.trim().toLowerCase()
  createdEmails.push(normalized)
  const id = `u_${crypto.randomUUID()}`
  const now = new Date().toISOString()
  await runtimeEnv.DB.prepare(
    'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, isBot, deletedAt, discriminator) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
  ).bind(
    id,
    "SeedUser",
    normalized,
    now,
    now,
    input.isBot ? 1 : 0,
    input.deletedAt ?? null,
    String(Math.floor(1000 + Math.random() * 8999)),
  ).run()
  return { id, email: normalized }
}

describe("Better Auth 3-layer disposable email defense and pre-OTP soft-delete guard (workerd + D1)", () => {
  it("blocks Layer 1 disposable domains and subdomains on OTP send with 0 verification rows, 0 DoH, and 0 emails", async () => {
    const { auth, emailWorkerFetches, dohFetch } = makeAuthHarness()
    const email = `throwaway-${crypto.randomUUID()}@sub.mailinator.com`
    createdEmails.push(email)

    const res = await postAuth(auth, "/email-otp/send-verification-otp", {
      email,
      type: "sign-in",
    })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      code: "DISPOSABLE_EMAIL_NOT_ALLOWED",
    })
    expect(await countVerificationsForEmail(email)).toBe(0)
    expect(emailWorkerFetches).toHaveLength(0)
    expect(dohFetch).not.toHaveBeenCalled()
  })

  it("blocks Layer 2 rotated disposable MX (mx.smtp.is) and no-MX domains with distinct 400 codes and 0 OTP writes", async () => {
    const { auth, emailWorkerFetches, dohFetch } = makeAuthHarness({
      mxByDomain: {
        "fresh-rotated.org": { Status: 0, Answer: [{ type: 15, data: "10 mx.smtp.is." }] },
        "no-mail-here.org": { Status: 3 },
        "legit-custom.org": { Status: 0, Answer: [{ type: 15, data: "10 aspmx.l.google.com." }] },
      },
    })

    const rotatedEmail = `u-${crypto.randomUUID()}@fresh-rotated.org`
    const noMxEmail = `u-${crypto.randomUUID()}@no-mail-here.org`
    const legitEmail = `u-${crypto.randomUUID()}@legit-custom.org`
    createdEmails.push(rotatedEmail, noMxEmail, legitEmail)

    const rotatedRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: rotatedEmail,
      type: "sign-in",
    })
    expect(rotatedRes.status).toBe(400)
    await expect(rotatedRes.json()).resolves.toMatchObject({
      code: "DISPOSABLE_EMAIL_NOT_ALLOWED",
    })
    expect(await countVerificationsForEmail(rotatedEmail)).toBe(0)

    const noMxRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: noMxEmail,
      type: "sign-in",
    })
    expect(noMxRes.status).toBe(400)
    await expect(noMxRes.json()).resolves.toMatchObject({
      code: "INVALID_EMAIL_DOMAIN",
    })
    expect(await countVerificationsForEmail(noMxEmail)).toBe(0)
    expect(emailWorkerFetches).toHaveLength(0)

    const legitRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: legitEmail,
      type: "sign-in",
    })
    expect(legitRes.status).toBe(200)
    expect(emailWorkerFetches).toHaveLength(1)
    expect(dohFetch).toHaveBeenCalledTimes(3)
  })

  it("rejects soft-deleted and bot accounts before OTP send or password-reset OTP with 0 verification rows and 0 emails", async () => {
    const { auth, emailWorkerFetches, dohFetch } = makeAuthHarness()
    const deleted = await seedUser({
      email: `deleted-${crypto.randomUUID()}@mailinator.com`,
      deletedAt: "2026-10-01T00:00:00.000Z",
    })
    const bot = await seedUser({
      email: `bot-${crypto.randomUUID()}@example.com`,
      isBot: true,
    })

    const prodSignInRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: deleted.email,
      type: "sign-in",
    })
    expect(prodSignInRes.status).toBe(403)
    await expect(prodSignInRes.json()).resolves.toMatchObject({ code: "ACCOUNT_DELETED" })

    // Password-reset OTP endpoints (including reset-password) are disabled in production (404), and still reject soft-deleted accounts in development (403 ACCOUNT_DELETED)
    for (const path of [
      "/email-otp/request-password-reset",
      "/forget-password/email-otp",
      "/email-otp/reset-password",
    ]) {
      const payload = path === "/email-otp/reset-password"
        ? { email: deleted.email, otp: "123456", password: "NewPassword123!" }
        : { email: deleted.email }
      const prodRes = await postAuth(auth, path, payload)
      expect(prodRes.status, `prod ${path}`).toBe(404)
    }

    const devHarness = makeAuthHarness({ mode: "development", envOverrides: { DEV_AUTH_OTP: "1" } })
    for (const path of [
      "/email-otp/request-password-reset",
      "/forget-password/email-otp",
    ]) {
      const devRes = await postAuth(devHarness.auth, path, { email: deleted.email })
      expect(devRes.status, `dev ${path}`).toBe(403)
      await expect(devRes.json()).resolves.toMatchObject({ code: "ACCOUNT_DELETED" })
    }
    expect(devHarness.emailWorkerFetches).toHaveLength(0)
    expect(devHarness.dohFetch).not.toHaveBeenCalled()

    const botRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: bot.email,
      type: "sign-in",
    })
    expect(botRes.status).toBe(403)
    await expect(botRes.json()).resolves.toMatchObject({ code: "ACCOUNT_DELETED" })

    const reservedBotRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: `probe@${COMMUNITY_BOT_EMAIL_DOMAIN}`,
      type: "sign-in",
    })
    expect(reservedBotRes.status).toBe(400)
    await expect(reservedBotRes.json()).resolves.toMatchObject({ code: "INVALID_EMAIL" })

    expect(await countVerificationsForEmail(deleted.email)).toBe(0)
    expect(await countVerificationsForEmail(bot.email)).toBe(0)
    expect(emailWorkerFetches).toHaveLength(0)
    expect(dohFetch).not.toHaveBeenCalled()
  })

  it("preserves existing live non-deleted accounts even on disposable domains (no lockout, 0 DoH calls)", async () => {
    const { auth, emailWorkerFetches, dohFetch } = makeAuthHarness()
    const legacy = await seedUser({
      email: `legacy-${crypto.randomUUID()}@mailinator.com`,
      deletedAt: null,
    })

    const res = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: legacy.email,
      type: "sign-in",
    })
    expect(res.status).toBe(200)
    expect(emailWorkerFetches).toHaveLength(1)
    expect(dohFetch).not.toHaveBeenCalled()
  })

  it("enforces IPv6 /64 normalized IP rate limit and per-email rate limit with HTTP 429 + Retry-After before OTP writes", async () => {
    const { auth, emailWorkerFetches, rateLimitCalls } = makeAuthHarness({
      ipLimitMax: 2,
      emailLimitMax: 1,
    })

    const e1 = `ip1-${crypto.randomUUID()}@gmail.com`
    const e2 = `ip2-${crypto.randomUUID()}@gmail.com`
    const e3 = `ip3-${crypto.randomUUID()}@gmail.com`
    createdEmails.push(e1, e2, e3)

    // Two distinct IPv6 addresses in the same /64 consume the 2-request IP limit
    const r1 = await postAuth(
      auth,
      "/email-otp/send-verification-otp",
      { email: e1, type: "sign-in" },
      { "CF-Connecting-IP": "2001:db8:1111:2222::1" },
    )
    expect(r1.status).toBe(200)

    const r2 = await postAuth(
      auth,
      "/email-otp/send-verification-otp",
      { email: e2, type: "sign-in" },
      { "CF-Connecting-IP": "2001:db8:1111:2222:aaaa:bbbb:cccc:dddd" },
    )
    expect(r2.status).toBe(200)

    // Third request from same /64 is rejected with 429 + Retry-After before any OTP write
    const r3 = await postAuth(
      auth,
      "/email-otp/send-verification-otp",
      { email: e3, type: "sign-in" },
      { "CF-Connecting-IP": "2001:0db8:1111:2222::9999" },
    )
    expect(r3.status).toBe(429)
    expect(r3.headers.get("Retry-After")).toBe("120")
    await expect(r3.json()).resolves.toMatchObject({ code: "RATE_LIMIT_EXCEEDED" })
    expect(await countVerificationsForEmail(e3)).toBe(0)

    // Different IPv4 hits per-email auth:otpSend limit on 2nd send to e1 with 429 + Retry-After
    const r4 = await postAuth(
      auth,
      "/email-otp/send-verification-otp",
      { email: e1, type: "sign-in" },
      { "CF-Connecting-IP": "198.51.100.7" },
    )
    expect(r4.status).toBe(429)
    expect(r4.headers.get("Retry-After")).toBe("45")
    await expect(r4.json()).resolves.toMatchObject({ code: "RATE_LIMIT_EXCEEDED" })

    const ipKeys = rateLimitCalls
      .filter((c) => c.name === "auth:otpSendIp")
      .map((c) => c.key)
    expect(ipKeys[0]).toBe(ipKeys[1])
    expect(ipKeys[1]).toBe(ipKeys[2])
    expect(ipKeys[3]).not.toBe(ipKeys[0])
    expect(emailWorkerFetches).toHaveLength(2)
  })

  it("does not burn per-email quota on invalid OTP type or malformed/untrimmed email addresses", async () => {
    const { auth, rateLimitCalls, dohFetch } = makeAuthHarness({ emailLimitMax: 1 })
    const live = await seedUser({ email: `target-${crypto.randomUUID()}@gmail.com` })

    const changeTypeRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: live.email,
      type: "change-email",
    })
    expect(changeTypeRes.status).toBe(400)

    const bogusTypeRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: live.email,
      type: "bogus",
    })
    expect(bogusTypeRes.status).toBe(400)

    const paddedRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: ` ${live.email} `,
      type: "sign-in",
    })
    expect(paddedRes.status).toBe(400)

    const trailingDotRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: `${live.email}.`,
      type: "sign-in",
    })
    expect(trailingDotRes.status).toBe(400)

    expect(rateLimitCalls).toHaveLength(0)
    expect(dohFetch).not.toHaveBeenCalled()

    // Real user's quota is still completely intact
    const validRes = await postAuth(auth, "/email-otp/send-verification-otp", {
      email: live.email,
      type: "sign-in",
    })
    expect(validRes.status).toBe(200)
  })

  it("preserves APP_REVIEW_EMAIL sign-in bypass and dedicated rate-limit key without bypassing forget-password", async () => {
    const reviewEmail = `review-${crypto.randomUUID()}@mailinator.com`
    createdEmails.push(reviewEmail)
    const { auth, emailWorkerFetches, rateLimitCalls, dohFetch } = makeAuthHarness({
      envOverrides: {
        APP_REVIEW_EMAIL: reviewEmail,
        APP_REVIEW_OTP: "654321",
      },
      ipLimitMax: 1,
      emailLimitMax: 2,
    })

    const r1 = await postAuth(
      auth,
      "/email-otp/send-verification-otp",
      { email: reviewEmail, type: "sign-in" },
      { "CF-Connecting-IP": "198.51.100.99" },
    )
    expect(r1.status).toBe(200)
    expect(emailWorkerFetches).toHaveLength(0)
    expect(dohFetch).not.toHaveBeenCalled()
    expect(rateLimitCalls.some((c) => c.name === "auth:otpSendIp")).toBe(false)
    expect(rateLimitCalls.some((c) => c.name === "auth:otpSend" && c.key === "app-review")).toBe(true)

    // Exceeding APP_REVIEW_EMAIL per-email quota returns 429 + Retry-After and redacts the review address from logs
    const warnSpy = vi.spyOn(console, "warn")
    try {
      const r1b = await postAuth(auth, "/email-otp/send-verification-otp", {
        email: reviewEmail,
        type: "sign-in",
      })
      expect(r1b.status).toBe(200)
      const r1c = await postAuth(auth, "/email-otp/send-verification-otp", {
        email: reviewEmail,
        type: "sign-in",
      })
      expect(r1c.status).toBe(429)
      expect(r1c.headers.get("Retry-After")).toBe("45")
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(reviewEmail)
    } finally {
      warnSpy.mockRestore()
    }

    // Password-reset OTP type is disabled in production (404), while active non-sign-in types (email-verification) do NOT bypass IP rate limit
    const rForget = await postAuth(
      auth,
      "/email-otp/send-verification-otp",
      { email: reviewEmail, type: "forget-password" },
      { "CF-Connecting-IP": "198.51.100.99" },
    )
    expect(rForget.status).toBe(404)

    const r2 = await postAuth(
      auth,
      "/email-otp/send-verification-otp",
      { email: reviewEmail, type: "email-verification" },
      { "CF-Connecting-IP": "198.51.100.99" },
    )
    expect(r2.status).toBe(200)
    expect(rateLimitCalls.some((c) => c.name === "auth:otpSendIp")).toBe(true)
  })

  it("enforces Layer 1, Layer 2, and soft-delete checks on dev sign-up/sign-in and OAuth user/session creation hooks", async () => {
    const { auth, dohFetch } = makeAuthHarness({
      mode: "development",
      mxByDomain: {
        "oauth-rotated.org": { Status: 0, Answer: [{ type: 15, data: "10 mx.smtp.is." }] },
        "oauth-nomx.org": { Status: 3 },
      },
    })

    // Dev sign-up blocks disposable email before user creation
    const dispSignup = `dev-${crypto.randomUUID()}@mailinator.com`
    createdEmails.push(dispSignup)
    const dispRes = await postAuth(auth, "/sign-up/email", {
      name: "DisposableDev",
      email: dispSignup,
      password: "TestPassword123!",
    })
    expect(dispRes.status).toBe(400)
    await expect(dispRes.json()).resolves.toMatchObject({ code: "DISPOSABLE_EMAIL_NOT_ALLOWED" })

    // Dev sign-up for soft-deleted legacy disposable email returns 403 ACCOUNT_DELETED (deleted check before L1)
    const deletedLegacy = await seedUser({
      email: `dev-del-${crypto.randomUUID()}@mailinator.com`,
      deletedAt: "2026-10-01T00:00:00.000Z",
    })
    const delSignupRes = await postAuth(auth, "/sign-up/email", {
      name: "DeletedLegacy",
      email: deletedLegacy.email,
      password: "TestPassword123!",
    })
    expect(delSignupRes.status).toBe(403)
    await expect(delSignupRes.json()).resolves.toMatchObject({ code: "ACCOUNT_DELETED" })

    // Dev sign-up succeeds for allowlisted test domain without DoH
    const okDevEmail = `dev-ok-${crypto.randomUUID()}@alook.test`
    createdEmails.push(okDevEmail)
    const okRes = await postAuth(auth, "/sign-up/email", {
      name: "AllowedDev",
      email: okDevEmail,
      password: "TestPassword123!",
    })
    expect(okRes.status).toBe(200)
    expect(dohFetch).not.toHaveBeenCalled()

    // Direct Better Auth internalAdapter.createUser (exact seam called by OAuth callback) throws APIError with code
    const ctx = await auth.$context
    const oauthSource = { method: "oauth" as const, oauth: { providerId: "github" } }
    await expect(
      ctx.internalAdapter.createUser(
        {
          email: `oauth-${crypto.randomUUID()}@mailinator.com.`,
          name: "OAuthDisp",
          emailVerified: true,
        },
        oauthSource,
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      body: { code: "DISPOSABLE_EMAIL_NOT_ALLOWED" },
    })

    await expect(
      ctx.internalAdapter.createUser(
        {
          email: `oauth-${crypto.randomUUID()}@oauth-rotated.org`,
          name: "OAuthMx",
          emailVerified: true,
        },
        oauthSource,
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      body: { code: "DISPOSABLE_EMAIL_NOT_ALLOWED" },
    })

    await expect(
      ctx.internalAdapter.createUser(
        {
          email: `oauth-${crypto.randomUUID()}@oauth-nomx.org`,
          name: "OAuthNoMx",
          emailVerified: true,
        },
        oauthSource,
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      body: { code: "INVALID_EMAIL_DOMAIN" },
    })

    // Soft-deleted user session creation throws 403 ACCOUNT_DELETED (not swallowed by try/catch)
    await expect(
      ctx.internalAdapter.createSession(deletedLegacy.id),
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "ACCOUNT_DELETED" },
    })
  })
})
