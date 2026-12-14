import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const mocks = vi.hoisted(() => ({
  env: {
    DB: {},
    ALOOK_PAGE_ORIGIN: "https://pages.example.invalid",
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
    ALOOK_PAGE_HOST: undefined as { fetch(request: Request): Promise<Response> } | undefined,
  },
  readDb: { __kind: "read-replica" },
  primaryDb: { __kind: "primary" },
  userId: "reader" as string | null,
  read: vi.fn(),
  own: vi.fn(),
  rate: vi.fn(),
  hostFetch: vi.fn(),
}))
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }))
vi.mock("@/lib/db", () => ({ getDb: () => mocks.readDb, getPrimaryDb: () => mocks.primaryDb }))
vi.mock("@/lib/middleware/auth", () => ({ humanAuthPolicy: {
  resolve: async () => mocks.userId ? { context: { env: mocks.env, userId: mocks.userId } }
    : NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
} }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: (...args: unknown[]) => mocks.rate(...args) }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityPage: {
    getReadablePage: (...args: unknown[]) => mocks.read(...args),
    getOwnedPage: (...args: unknown[]) => mocks.own(...args),
  },
}))

import { POST as viewer } from "./[id]/viewer-token/route"

const page = { id: "page", artifactId: "art_page", messageId: "source", ownerUserId: "owner", sourceBotId: "bot", botId: "bot", channelId: "channel", channelType: "text", createdAt: "now" }
const route = { params: Promise.resolve({ id: "page" }) }
const directUrl = "https://art-page.alook.page/_p/v1/sig123/index.html"

function request(body: unknown = {}) {
  return new NextRequest("https://alook.invalid/api/community/pages/page/viewer-token", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.env.ALOOK_PAGE_ORIGIN = "https://pages.example.invalid"
  mocks.env.ALOOK_PAGE_SERVICE_KEY = "a-private-test-key-that-is-long-enough"
  mocks.hostFetch.mockResolvedValue(Response.json({
    directUrl,
    contentOrigin: "https://art-page.alook.page",
    staticDirect: true,
    contentVersion: "v1",
  }))
  mocks.env.ALOOK_PAGE_HOST = { fetch: mocks.hostFetch }
  mocks.userId = "reader"
  mocks.read.mockResolvedValue(page)
  mocks.own.mockResolvedValue(null)
  mocks.rate.mockResolvedValue({ allowed: true })
})

describe("Page viewer authentication", () => {
  it("mints a direct static Page URL for an authorized reader", async () => {
    const response = await viewer(request(), route)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    const result = await response.json()
    expect(result).toEqual({
      embedUrl: directUrl,
      directUrl,
      staticDirect: true,
      contentVersion: "v1",
      contentOrigin: "https://art-page.alook.page",
      allowedOrigins: ["https://art-page.alook.page"],
      expiresAt: expect.any(String),
      canManageShare: false,
    })
    expect(mocks.read).toHaveBeenCalledWith(mocks.readDb, "page", "reader", undefined)
    expect(mocks.hostFetch).toHaveBeenCalledOnce()
    const hostReq = mocks.hostFetch.mock.calls[0]![0] as Request
    expect(new URL(hostReq.url).pathname).toBe("/alook/direct-open/art_page")
    expect(await hostReq.json()).toEqual({ subject: "reader" })
  })

  it("does not mint for an anonymous account, denied Page, missing host, unavailable host, or rate-limited account", async () => {
    mocks.userId = null
    expect((await viewer(request(), route)).status).toBe(401)
    mocks.userId = "reader"
    mocks.read.mockResolvedValue(null)
    expect((await viewer(request(), route)).status).toBe(404)
    mocks.read.mockResolvedValue(page)
    mocks.hostFetch.mockResolvedValueOnce(Response.json({ error: "missing" }, { status: 404 }))
    expect((await viewer(request(), route)).status).toBe(404)
    mocks.hostFetch.mockResolvedValueOnce(Response.json({ error: "down" }, { status: 503 }))
    expect((await viewer(request(), route)).status).toBe(503)
    mocks.env.ALOOK_PAGE_ORIGIN = "http://untrusted.invalid"
    expect((await viewer(request(), route)).status).toBe(503)
    mocks.env.ALOOK_PAGE_ORIGIN = "https://pages.example.invalid"
    mocks.rate.mockResolvedValue({ allowed: false, retryAfterSec: 12 })
    const limited = await viewer(request(), route)
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).toBe("12")
  })

  it("falls back to primary DB when read replica misses a newly created Page", async () => {
    mocks.read.mockImplementation(async (db: unknown) => (db === mocks.primaryDb ? page : null))
    mocks.own.mockResolvedValue(null)
    const response = await viewer(request(), route)
    expect(response.status).toBe(200)
    expect(mocks.read).toHaveBeenCalledWith(mocks.readDb, "page", "reader", undefined)
    expect(mocks.read).toHaveBeenCalledWith(mocks.primaryDb, "page", "reader", undefined)
  })
})
