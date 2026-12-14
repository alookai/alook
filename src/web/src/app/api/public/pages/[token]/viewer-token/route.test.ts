import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  env: {
    DB: {},
    ALOOK_PAGE_ORIGIN: "https://pages.example.invalid",
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
    ALOOK_PAGE_HOST: undefined as { fetch(request: Request): Promise<Response> } | undefined,
  },
  byToken: vi.fn(),
  rate: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }))
vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: (...args: unknown[]) => mocks.rate(...args) }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityPage: { getPageByPublicShareToken: (...args: unknown[]) => mocks.byToken(...args) },
}))

import { POST } from "./route"

const validToken = "P".repeat(43)
const directUrl = "https://art-public123456.alook.page/_pub/v1/0123456789abcdef01234567/sig123/index.html"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.rate.mockResolvedValue({ allowed: true })
  mocks.env.ALOOK_PAGE_HOST = {
    fetch: vi.fn(async () => Response.json({
      directUrl,
      contentOrigin: "https://art-public123456.alook.page",
      staticDirect: true,
      contentVersion: "v1",
    })),
  }
  mocks.byToken.mockResolvedValue({
    id: "page_public",
    artifactId: "art_public123456",
    ownerUserId: "owner",
    publicShareToken: validToken,
    type: "page",
    title: "Public Launch Brief",
  })
})

describe("Anonymous public Page viewer-token route", () => {
  it("mints a direct static public URL with no channel or owner metadata", async () => {
    const req = new NextRequest(`https://alook.ai/api/public/pages/${validToken}/viewer-token`, {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.1" },
    })
    const res = await POST(req, { params: Promise.resolve({ token: validToken }) })
    expect(res.status).toBe(200)
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    const body = await res.json()
    expect(body).toEqual({
      title: "Public Launch Brief",
      type: "page",
      artifactId: "art_public123456",
      embedUrl: directUrl,
      directUrl,
      staticDirect: true,
      contentVersion: "v1",
      contentOrigin: "https://art-public123456.alook.page",
      allowedOrigins: ["https://art-public123456.alook.page"],
      expiresAt: expect.any(String),
    })
  })

  it("returns 404 for malformed or disabled tokens and 429 when rate-limited", async () => {
    const badReq = new NextRequest("https://alook.ai/api/public/pages/short/viewer-token", { method: "POST" })
    expect((await POST(badReq, { params: Promise.resolve({ token: "short" }) })).status).toBe(404)
    expect(mocks.byToken).not.toHaveBeenCalled()

    mocks.byToken.mockResolvedValueOnce(null)
    const missingReq = new NextRequest(`https://alook.ai/api/public/pages/${validToken}/viewer-token`, { method: "POST" })
    expect((await POST(missingReq, { params: Promise.resolve({ token: validToken }) })).status).toBe(404)

    mocks.rate.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 })
    const limited = await POST(missingReq, { params: Promise.resolve({ token: validToken }) })
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).toBe("15")
  })
})
