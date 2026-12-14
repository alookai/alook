import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const mocks = vi.hoisted(() => ({
  env: {
    DB: {},
    ALOOK_PAGE_ORIGIN: "https://pages.example.invalid",
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page" as string | undefined,
    ALOOK_PAGE_HOST: { fetch: vi.fn() },
  },
  userId: "owner" as string | null,
  own: vi.fn(),
  setToken: vi.fn(),
}))

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => (mocks.userId
      ? { context: { env: mocks.env, userId: mocks.userId } }
      : NextResponse.json({ error: "Unauthorized" }, { status: 401 })),
  },
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityPage: { getOwnedPage: (...args: unknown[]) => mocks.own(...args), setPagePublicShareToken: (...args: unknown[]) => mocks.setToken(...args) },
}))

import { GET, PATCH } from "./route"

const route = { params: Promise.resolve({ id: "page_1" }) }

function req(method: "GET" | "PATCH", body?: unknown, origin = "https://alook.ai") {
  return new NextRequest(`${origin}/api/community/pages/page_1/share`, {
    method,
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.userId = "owner"
  mocks.env.ALOOK_PUBLIC_SHARE_ORIGIN = "https://alook.page"
  mocks.own.mockResolvedValue({ id: "page_1", artifactId: "art_1234567890ab", ownerUserId: "owner", publicShareToken: null })
  mocks.setToken.mockImplementation(async (_db, id, _owner, token: string | null) => ({
    id,
    artifactId: "art_1234567890ab",
    publicShareToken: token,
  }))
  mocks.env.ALOOK_PAGE_HOST.fetch.mockResolvedValue(Response.json({ invalidated: true }))
})

describe("Page public share management route", () => {
  it("returns share state only for the page owner", async () => {
    const res = await GET(req("GET"), route)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ canManage: true, publicAccess: false, shareUrl: null })

    mocks.own.mockResolvedValueOnce(null)
    expect((await GET(req("GET"), route)).status).toBe(404)

    mocks.userId = null
    expect((await GET(req("GET"), route)).status).toBe(401)
  })

  it("enables public share with an alook.page short URL and disables with immediate page-host invalidation", async () => {
    const enabled = await PATCH(req("PATCH", { publicAccess: true }), route)
    expect(enabled.status).toBe(200)
    const enabledBody = await enabled.json()
    expect(enabledBody.canManage).toBe(true)
    expect(enabledBody.publicAccess).toBe(true)
    expect(enabledBody.shareUrl).toMatch(/^https:\/\/alook\.page\/[A-Za-z0-9_-]{43}$/)
    expect(mocks.env.ALOOK_PAGE_HOST.fetch).toHaveBeenCalledTimes(1)
    const syncReq = mocks.env.ALOOK_PAGE_HOST.fetch.mock.calls[0]![0] as Request
    expect(syncReq.method).toBe("POST")
    expect(syncReq.url).toBe("https://pages.example.invalid/alook/public-share/art_1234567890ab")
    expect(await syncReq.json()).toEqual({ tokenHash: expect.stringMatching(/^[0-9a-f]{24}$/) })

    const disabled = await PATCH(req("PATCH", { publicAccess: false }), route)
    expect(disabled.status).toBe(200)
    expect(await disabled.json()).toEqual({ canManage: true, publicAccess: false, shareUrl: null })
    expect(mocks.setToken).toHaveBeenLastCalledWith({}, "page_1", "owner", null)
    expect(mocks.env.ALOOK_PAGE_HOST.fetch).toHaveBeenCalledTimes(2)
    const invalidationReq = mocks.env.ALOOK_PAGE_HOST.fetch.mock.calls[1]![0] as Request
    expect(invalidationReq.method).toBe("POST")
    expect(invalidationReq.url).toBe("https://pages.example.invalid/alook/invalidate/art_1234567890ab")
  })

  it("falls back to request origin /p/<token> for local dev or unset ALOOK_PUBLIC_SHARE_ORIGIN", async () => {
    const localRes = await PATCH(req("PATCH", { publicAccess: true }, "http://localhost:3000"), route)
    expect(localRes.status).toBe(200)
    expect((await localRes.json()).shareUrl).toMatch(/^http:\/\/localhost:3000\/p\/[A-Za-z0-9_-]{43}$/)

    mocks.env.ALOOK_PUBLIC_SHARE_ORIGIN = undefined
    const fallbackRes = await PATCH(req("PATCH", { publicAccess: true }, "https://alook.ai"), route)
    expect(fallbackRes.status).toBe(200)
    expect((await fallbackRes.json()).shareUrl).toMatch(/^https:\/\/alook\.ai\/p\/[A-Za-z0-9_-]{43}$/)
  })

  it("rejects invalid payloads and non-owner toggle attempts", async () => {
    expect((await PATCH(req("PATCH", { publicAccess: "yes" }), route)).status).toBe(400)
    expect((await PATCH(req("PATCH", { publicAccess: true, token: "forged" }), route)).status).toBe(400)
    mocks.setToken.mockResolvedValueOnce(null)
    expect((await PATCH(req("PATCH", { publicAccess: true }), route)).status).toBe(404)
  })
})
