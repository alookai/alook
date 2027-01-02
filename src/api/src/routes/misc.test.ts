import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockCheckRateLimit = vi.fn()
const mockSubscribeResendNewsletter = vi.fn()
const mockGetPublicPricing = vi.fn()
const mockMaintainAccounts = vi.fn()
const mockGetSessionWithUserByToken = vi.fn()
const mockRecordAnalyticsConsent = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
vi.mock("../services/resend-contacts", () => ({
  subscribeResendNewsletter: (...args: unknown[]) => mockSubscribeResendNewsletter(...args),
}))
vi.mock("../services/billing/catalog", () => ({
  getPublicPricing: (...args: unknown[]) => mockGetPublicPricing(...args),
}))
vi.mock("../services/account-maintenance/maintain", () => ({
  maintainAccounts: (...args: unknown[]) => mockMaintainAccounts(...args),
}))
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args) },
    billing: { recordAnalyticsConsent: (...args: unknown[]) => mockRecordAnalyticsConsent(...args) },
  }),
)

import { app } from "../app"
import {
  API_ANALYTICS_CONSENT_COOKIE,
  API_ANALYTICS_CONSENT_PROOF_COOKIE,
  verifyAnalyticsConsentProof,
} from "../services/analytics-consent"
import {
  API_GITHUB_OIDC_AUDIENCE,
  API_GITHUB_OIDC_ISSUER,
  API_GITHUB_OIDC_JOB_WORKFLOW_REF,
  API_GITHUB_OIDC_JWKS_URL,
  API_GITHUB_OIDC_REF,
  API_GITHUB_OIDC_REPOSITORY,
  API_GITHUB_OIDC_REPOSITORY_OWNER,
  clearGitHubOidcJwksCache,
} from "../services/github-oidc"
import { RELEASE_MANIFEST_KV_KEY as API_RELEASE_MANIFEST_KV_KEY } from "@alook/shared/release-manifest"

const SECRET = "misc-routes-test-secret"
const humanCookie = (token = "tok_misc") => makeSignedSessionCookie(SECRET, token)

function makeFakeKv(): KVNamespace {
  const store = new Map<string, string>()
  return {
    async get(key: string) {
      return store.get(key) ?? null
    },
    async put(key: string, value: string) {
      store.set(key, value)
    },
    async delete(key: string) {
      store.delete(key)
    },
  } as unknown as KVNamespace
}

describe("misc Phase 3 routes (releases, daemon, marketing, privacy, internal)", () => {
  const originalFetch = globalThis.fetch
  let env: ApiEnv

  beforeEach(() => {
    vi.clearAllMocks()
    clearGitHubOidcJwksCache()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u1",
      email: "u1@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    env = {
      DB: {} as D1Database,
      CACHE_KV: makeFakeKv(),
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: "https://alook.ai",
    } as ApiEnv
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("serves GET /api/daemon/latest-version from release manifest with cache headers and 502 no-store", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        if (String(input) === "https://releases.alook.ai/daemon/manifest.json") {
          return Response.json({
            schemaVersion: 1,
            channel: "stable",
            daemon: { version: "0.2.5" },
          })
        }
        return new Response("unexpected", { status: 500 })
      })
      globalThis.fetch = fetchMock as typeof fetch
      const okRes = await app.request("https://alook.ai/api/daemon/latest-version", undefined, env)
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get("Cache-Control")).toBe(
        "public, max-age=60, stale-while-revalidate=300",
      )
      await expect(okRes.json()).resolves.toEqual({ version: "0.2.5", package: "@alook/daemon" })
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Cold KV + both upstreams fail -> 502 with Cache-Control: no-store
      const coldEnv = { ...env, CACHE_KV: makeFakeKv() }
      globalThis.fetch = vi.fn(async () => new Response("err", { status: 503 })) as typeof fetch
      const failRes = await app.request("https://alook.ai/api/daemon/latest-version", undefined, coldEnv)
      expect(failRes.status).toBe(502)
      expect(failRes.headers.get("Cache-Control")).toBe("no-store")
      await expect(failRes.json()).resolves.toEqual({
        error: "failed to fetch latest daemon version",
      })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("verifies RS256 GitHub OIDC JWT on POST /api/releases/sync and serves GET /api/desktop/update/*", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256")
    const publicJwk = await exportJWK(publicKey)
    publicJwk.kid = "kid-1"
    publicJwk.use = "sig"
    publicJwk.alg = "RS256"

    globalThis.fetch = vi.fn(async (input) => {
      if (String(input) === API_GITHUB_OIDC_JWKS_URL) {
        return Response.json({ keys: [publicJwk] })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const unauthRes = await app.request(
      "https://alook.ai/api/releases/sync",
      { method: "POST", body: "{}" },
      env,
    )
    expect(unauthRes.status).toBe(401)

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 33 })
    const limitedRes = await app.request(
      "https://alook.ai/api/releases/sync",
      { method: "POST", headers: { Authorization: "Bearer anything" }, body: "{}" },
      env,
    )
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("33")

    const jwt = await new SignJWT({
      repository: API_GITHUB_OIDC_REPOSITORY,
      repository_owner: API_GITHUB_OIDC_REPOSITORY_OWNER,
      ref: API_GITHUB_OIDC_REF,
      event_name: "workflow_dispatch",
      job_workflow_ref: API_GITHUB_OIDC_JOB_WORKFLOW_REF,
      workflow_ref: API_GITHUB_OIDC_JOB_WORKFLOW_REF,
    })
      .setProtectedHeader({ alg: "RS256", kid: "kid-1" })
      .setIssuer(API_GITHUB_OIDC_ISSUER)
      .setAudience(API_GITHUB_OIDC_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey)

    const manifest = {
      schemaVersion: 1,
      syncedAt: "2026-08-24T00:00:00.000Z",
      installers: [
        {
          id: "mac-arm",
          version: "1.2.0",
          url: "https://github.com/alookai/alook/releases/download/v1.2.0/Alook_1.2.0_aarch64.dmg",
          bytes: 1024,
        },
      ],
      desktopUpdater: {
        version: "1.2.0",
        notes: "Release 1.2.0",
        pub_date: "2026-08-24T00:00:00.000Z",
        platforms: {
          "darwin-aarch64-app": {
            url: "https://github.com/alookai/alook/releases/download/v1.2.0/Alook_1.2.0_aarch64.app.tar.gz",
            signature: "dW50cnVzdGVkIGNvbW1lbnQ=",
          },
        },
      },
    }

    const syncRes = await app.request(
      "https://alook.ai/api/releases/sync",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(manifest),
      },
      env,
    )
    expect(syncRes.status).toBe(200)
    await expect(syncRes.json()).resolves.toMatchObject({
      ok: true,
      installerCount: 1,
      desktopVersion: "1.2.0",
      desktopPlatformCount: 1,
    })
    expect(await env.CACHE_KV!.get(API_RELEASE_MANIFEST_KV_KEY)).toBeTruthy()

    const updateRes = await app.request(
      "https://alook.ai/api/desktop/update/darwin/aarch64/1.0.0?bundle_type=app",
      undefined,
      env,
    )
    expect(updateRes.status).toBe(200)
    await expect(updateRes.json()).resolves.toMatchObject({ version: "1.2.0" })

    const currentRes = await app.request(
      "https://alook.ai/api/desktop/update/darwin/aarch64/1.2.0?bundle_type=app",
      undefined,
      env,
    )
    expect(currentRes.status).toBe(204)

    const legacyMsiRes = await app.request(
      "https://alook.ai/api/desktop/update/windows/x86_64/1.0.0?bundle_type=msi",
      undefined,
      env,
    )
    expect(legacyMsiRes.status).toBe(204)

    const catalogRes = await app.request(
      "https://alook.ai/api/releases/catalog",
      undefined,
      env,
    )
    expect(catalogRes.status).toBe(200)
    expect(catalogRes.headers.get("Cache-Control")).toBe("public, max-age=300")
    await expect(catalogRes.json()).resolves.toEqual({
      installers: manifest.installers,
      unavailable: false,
    })

    const missingCatalogRes = await app.request(
      "https://alook.ai/api/releases/catalog",
      undefined,
      { ...env, CACHE_KV: undefined as unknown as KVNamespace },
    )
    expect(missingCatalogRes.status).toBe(503)
    expect(missingCatalogRes.headers.get("Cache-Control")).toBe("no-store")
    await expect(missingCatalogRes.json()).resolves.toEqual({
      installers: [],
      unavailable: true,
    })
  })

  it("enforces same-origin on newsletter/subscribe, pricing, privacy/analytics-consent, and internal/account-maintenance", async () => {
    const crossOriginNewsletter = await app.request(
      "https://alook.ai/api/newsletter/subscribe",
      {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: "{bad",
      },
      env,
    )
    expect(crossOriginNewsletter.status).toBe(403)

    for (const target of [
      "https://alook.ai/api/newsletter/subscribe",
      "https://alook.ai/api/privacy/analytics-consent",
    ]) {
      const httpDowngrade = await app.request(
        target,
        {
          method: "POST",
          headers: { Origin: "http://alook.ai", "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "granted", email: "user@example.com" }),
        },
        env,
      )
      expect(httpDowngrade.status, `http downgrade ${target}`).toBe(403)

      const forgedForwardedHost = await app.request(
        target,
        {
          method: "POST",
          headers: {
            Origin: "https://evil.example",
            "X-Forwarded-Host": "evil.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ decision: "granted", email: "user@example.com" }),
        },
        env,
      )
      expect(forgedForwardedHost.status, `forged X-Forwarded-Host ${target}`).toBe(403)
    }

    mockSubscribeResendNewsletter.mockResolvedValue("subscribed")
    const newsletterRes = await app.request(
      "https://alook.ai/api/newsletter/subscribe",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          "CF-Connecting-IP": "2001:db8:1:2::1111",
          "X-Forwarded-For": "198.51.100.99",
        },
        body: JSON.stringify({ email: "user@example.com" }),
      },
      { ...env, NODE_ENV: "production" },
    )
    expect(newsletterRes.status).toBe(200)
    await expect(newsletterRes.json()).resolves.toEqual({ ok: true, status: "subscribed" })
    const firstNewsletterCall = mockCheckRateLimit.mock.calls.find((call) => call[1] === "newsletter:subscribe")
    expect(firstNewsletterCall?.[2]).toMatch(/^[0-9a-f]{64}$/)
    expect(firstNewsletterCall?.[2]).not.toContain("2001:db8")

    mockCheckRateLimit.mockClear()
    await app.request(
      "https://alook.ai/api/newsletter/subscribe",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          "CF-Connecting-IP": "2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd",
        },
        body: JSON.stringify({ email: "user@example.com" }),
      },
      { ...env, NODE_ENV: "production" },
    )
    expect(mockCheckRateLimit.mock.calls[0]?.[2]).toBe(firstNewsletterCall?.[2])

    mockGetPublicPricing.mockResolvedValue({ founder: { active: false, endsAt: null }, catalog: [] })
    const pricingRes = await app.request("https://alook.ai/api/pricing", undefined, env)
    expect(pricingRes.status).toBe(200)
    await expect(pricingRes.json()).resolves.toEqual({ founder: { active: false, endsAt: null }, catalog: [] })

    const extraKeyConsent = await app.request(
      "https://alook.ai/api/privacy/analytics-consent",
      {
        method: "POST",
        headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "granted", extra: true }),
      },
      env,
    )
    expect(extraKeyConsent.status).toBe(400)

    const consentRes = await app.request(
      "https://alook.ai/api/privacy/analytics-consent",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: humanCookie(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "granted" }),
      },
      env,
    )
    expect(consentRes.status).toBe(200)
    await expect(consentRes.json()).resolves.toEqual({ decision: "granted" })
    expect(mockRecordAnalyticsConsent).toHaveBeenCalledTimes(1)
    const setCookies = consentRes.headers.getSetCookie()
    expect(setCookies).toHaveLength(2)
    expect(setCookies[0]).toContain(`${API_ANALYTICS_CONSENT_COOKIE}=v1.granted`)
    expect(setCookies[1]).toContain(`${API_ANALYTICS_CONSENT_PROOF_COOKIE}=`)
    expect(setCookies[1]).toContain("HttpOnly")
    const proofVal = decodeURIComponent(setCookies[1]!.split(";")[0]!.split("=")[1]!)
    const verified = await verifyAnalyticsConsentProof(proofVal, SECRET)
    expect(verified?.decision).toBe("granted")

    const deniedRes = await app.request(
      "https://alook.ai/api/privacy/analytics-consent",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: humanCookie(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "denied" }),
      },
      env,
    )
    expect(deniedRes.status).toBe(200)
    expect(deniedRes.headers.getSetCookie()).toContain(
      "__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure",
    )

    const noInternalHeader = await app.request(
      "https://alook.ai/api/internal/account-maintenance",
      { method: "POST" },
      env,
    )
    expect(noInternalHeader.status).toBe(404)

    mockMaintainAccounts.mockResolvedValue(undefined)
    const withInternalHeader = await app.request(
      "https://alook.ai/api/internal/account-maintenance",
      { method: "POST", headers: { "X-Alook-Internal": "1" } },
      env,
    )
    expect(withInternalHeader.status).toBe(200)
    await expect(withInternalHeader.json()).resolves.toEqual({ ok: true })
    expect(mockMaintainAccounts).toHaveBeenCalledTimes(1)
  })
})
