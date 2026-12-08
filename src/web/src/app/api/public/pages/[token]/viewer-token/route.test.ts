import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  env: {
    DB: {},
    ALOOK_PAGE_ORIGIN: "https://pages.example.invalid",
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
  },
  byToken: vi.fn(),
  register: vi.fn(),
  rate: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }))
vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: (...args: unknown[]) => mocks.rate(...args) }))
vi.mock("@alook/shared", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityPage: { getPageByPublicShareToken: (...args: unknown[]) => mocks.byToken(...args), createPageViewerTicket: (...args: unknown[]) => mocks.register(...args) },
}))

import { POST } from "./route"

const validToken = "P".repeat(43)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.rate.mockResolvedValue({ allowed: true })
  mocks.register.mockResolvedValue(undefined)
  mocks.byToken.mockResolvedValue({
    id: "page_public",
    artifactId: "art_public123456",
    ownerUserId: "owner",
    publicShareToken: validToken,
    type: "docs",
    title: "Public Launch Brief",
  })
})

describe("Anonymous public Page viewer-token route", () => {
  it("mints a short-lived public ticket with no channel or owner metadata", async () => {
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
      type: "docs",
      artifactId: "art_public123456",
      embedUrl: expect.stringMatching(/^https:\/\/pages\.example\.invalid\/alook\/open\/art_public123456#ticket=[A-Za-z0-9_-]{43}$/),
      openAction: "https://pages.example.invalid/alook/open/art_public123456",
      openAssertion: expect.stringMatching(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
      allowedOrigins: ["https://pages.example.invalid"],
      expiresAt: expect.any(String),
    })
    expect(mocks.register).toHaveBeenCalledWith({}, expect.objectContaining({
      kind: "public",
      pageId: "page_public",
      origin: "https://pages.example.invalid",
      publicTokenHash: expect.stringMatching(/^[0-9a-f]{24}$/),
    }))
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
