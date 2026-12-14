import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  env: {
    DB: {},
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
  },
  readDb: { __kind: "read-replica" },
  primaryDb: { __kind: "primary" },
  byToken: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }))
vi.mock("@/lib/db", () => ({ getDb: () => mocks.readDb, getPrimaryDb: () => mocks.primaryDb }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityPage: {
    getPageByPublicShareToken: (...args: unknown[]) => mocks.byToken(...args),
  },
}))

import { POST } from "./route"

const validToken = "P".repeat(43)

function makeReq(body: unknown, secret?: string) {
  return new NextRequest("https://alook.ai/api/community/pages/public-resolve", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.byToken.mockResolvedValue({
    id: "page_public",
    artifactId: "art_public123456",
    ownerUserId: "owner",
    publicShareToken: validToken,
    type: "page",
    title: "Fast Static Page",
  })
})

describe("Internal public share resolve route (/api/community/pages/public-resolve)", () => {
  it("requires service key authorization and rejects malformed tokens", async () => {
    expect((await POST(makeReq({ token: validToken }))).status).toBe(401)
    expect(mocks.byToken).not.toHaveBeenCalled()

    expect((await POST(makeReq({ token: "short" }, mocks.env.ALOOK_PAGE_SERVICE_KEY))).status).toBe(400)
    expect(mocks.byToken).not.toHaveBeenCalled()
  })

  it("resolves active public share metadata from read replica and returns 404 when revoked", async () => {
    const okRes = await POST(makeReq({ token: validToken }, mocks.env.ALOOK_PAGE_SERVICE_KEY))
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("cache-control")).toBe("private, no-store")
    expect(mocks.byToken).toHaveBeenCalledWith(mocks.readDb, validToken)
    expect(await okRes.json()).toEqual({
      artifactId: "art_public123456",
      title: "Fast Static Page",
      type: "page",
      publicTokenHash: expect.stringMatching(/^[0-9a-f]{24}$/),
    })

    mocks.byToken.mockResolvedValue(null)
    expect((await POST(makeReq({ token: validToken }, mocks.env.ALOOK_PAGE_SERVICE_KEY))).status).toBe(404)
  })

  it("falls back to primary DB when read replica misses a newly shared Page", async () => {
    mocks.byToken.mockImplementation(async (db: unknown) => (db === mocks.primaryDb
      ? {
          id: "page_new",
          artifactId: "art_new123456789",
          ownerUserId: "owner",
          publicShareToken: validToken,
          type: "page",
          title: "Freshly Shared Page",
        }
      : null))
    const res = await POST(makeReq({ token: validToken }, mocks.env.ALOOK_PAGE_SERVICE_KEY))
    expect(res.status).toBe(200)
    expect(mocks.byToken).toHaveBeenNthCalledWith(1, mocks.readDb, validToken)
    expect(mocks.byToken).toHaveBeenNthCalledWith(2, mocks.primaryDb, validToken)
    expect(await res.json()).toEqual({
      artifactId: "art_new123456789",
      title: "Freshly Shared Page",
      type: "page",
      publicTokenHash: expect.stringMatching(/^[0-9a-f]{24}$/),
    })
  })
})
