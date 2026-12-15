import {
  OPEN_ARTIFACT_SANDBOX,
  PUBLIC_PAGE_TESTIDS,
} from "@alook/shared/public-share-constants"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mocks = vi.hoisted(() => ({
  byToken: vi.fn(),
  rate: vi.fn(),
}))

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mocks.rate(...args),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityPage: {
        ...actual.queries.communityPage,
        getPageByPublicShareToken: (...args: unknown[]) => mocks.byToken(...args),
      },
    },
  }
})

import { app } from "../app"

const validToken = "P".repeat(43)
const directUrl = "https://art-public123456.alook.page/_pub/v1/0123456789abcdef01234567/sig123/index.html"

function makeEnv(over: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
    ALOOK_PAGE_HOST: {
      fetch: vi.fn(async () =>
        Response.json({
          directUrl,
          contentOrigin: "https://art-public123456.alook.page",
          staticDirect: true,
          contentVersion: "v1",
        }),
      ),
    } as unknown as Fetcher,
    ...over,
  } as ApiEnv
}

describe("GET /p/:token public share route", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.rate.mockResolvedValue({ allowed: true })
    mocks.byToken.mockResolvedValue({
      id: "page_public",
      artifactId: "art_public123456",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "page",
      title: 'Launch <script>alert("x")</script> Brief',
    })
  })

  it("renders a zero-SPA HTML document embedding the signed static Page with nonce CSP and no community contract header", async () => {
    const res = await app.request(
      `https://alook.page/p/${validToken}`,
      { headers: { "cf-connecting-ip": "203.0.113.1" } },
      makeEnv(),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    expect(res.headers.get("referrer-policy")).toBe("strict-origin")
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow")
    expect(res.headers.get("x-alook-community-contract")).toBeNull()

    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/)
    expect(csp).toContain("frame-src https://art-public123456.alook.page")
    expect(csp).toContain("form-action 'none'")
    expect(csp).toContain("frame-ancestors 'none'")

    const html = await res.text()
    expect(Buffer.byteLength(html, "utf8")).toBeLessThan(16_384)
    expect(html).not.toContain("/_next/static/")
    expect(html).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicPageFrame}"`)
    expect(html).toContain(`src="${directUrl}"`)
    expect(html).toContain(`sandbox="${OPEN_ARTIFACT_SANDBOX}"`)
    expect(html).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicPageLoading}"`)
    expect(html).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicPageBadge}"`)
    expect(html).not.toContain('<script>alert("x")</script>')
    expect(html).toContain("Launch &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; Brief")
  })

  it("returns 404 for malformed or revoked tokens, 429 on rate limit, and 503 when page host is unavailable", async () => {
    const badRes = await app.request("https://alook.page/p/short", {}, makeEnv())
    expect(badRes.status).toBe(404)
    expect(mocks.byToken).not.toHaveBeenCalled()
    expect(await badRes.text()).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicPageUnavailable}"`)

    mocks.byToken.mockResolvedValueOnce(null)
    const revokedRes = await app.request(`https://alook.page/p/${validToken}`, {}, makeEnv())
    expect(revokedRes.status).toBe(404)

    mocks.rate.mockResolvedValueOnce({ allowed: false, retryAfterSec: 12 })
    const limitedRes = await app.request(`https://alook.page/p/${validToken}`, {}, makeEnv())
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("retry-after")).toBe("12")

    const unavailRes = await app.request(
      `https://alook.page/p/${validToken}`,
      {},
      makeEnv({ ALOOK_PAGE_HOST: undefined }),
    )
    expect(unavailRes.status).toBe(503)
  })

  it("renders public Markdown Docs from R2 with Caveat font on https://alook.ai, supports 304, and verifies D1 before edge cache", async () => {
    const docRecord = {
      etag: "doc_etag_1",
      httpEtag: '"doc_etag_1"',
      customMetadata: { updatedAt: "2026-12-10T12:00:00.000Z" },
      text: async () => "# Launch Spec\n\n> [!NOTE]\n> Fast direct R2 doc.\n\n## One\n\n## Two\n\n## Three",
    }
    const getSpy = vi.fn(async (key: string) => (key === "docs/page_doc/content.md" ? docRecord : null))
    const headSpy = vi.fn(async (key: string) => (key === "docs/page_doc/content.md" ? docRecord : null))
    const env = makeEnv({
      ALOOK_PAGE_HOST: undefined,
      COMMUNITY_MEDIA: { head: headSpy, get: getSpy } as unknown as R2Bucket,
    })
    mocks.byToken.mockResolvedValue({
      id: "page_doc",
      artifactId: "doc_public",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "docs",
      title: "Launch Spec",
      createdAt: "2026-12-10T11:00:00.000Z",
    })

    const res = await app.request(`https://alook.page/p/${validToken}`, {}, env)
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("private, no-cache")
    expect(res.headers.get("etag")).toBe('"doc_etag_1"')
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("font-src 'self' https://alook.ai")
    expect(csp).toContain("script-src 'sha256-")
    expect(csp).toContain("style-src 'sha256-")
    const html = await res.text()
    expect(html).toContain('url("https://alook.ai/fonts/caveat-latin.woff2")')
    expect(html).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicDocArticle}"`)
    expect(html).toContain("Fast direct R2 doc.")
    expect(html).toContain("On this page")

    getSpy.mockClear()
    const notModified = await app.request(
      `https://alook.page/p/${validToken}`,
      { headers: { "If-None-Match": '"doc_etag_1"' } },
      env,
    )
    expect(notModified.status).toBe(304)
    expect(getSpy).not.toHaveBeenCalled()

    const cacheMatch = vi.fn(async () => new Response("<html>stale</html>", { status: 200 }))
    vi.stubGlobal("caches", { default: { match: cacheMatch, put: vi.fn(), delete: vi.fn() } })
    try {
      mocks.byToken.mockResolvedValueOnce(null)
      const revoked = await app.request(`https://alook.page/p/${validToken}`, {}, env)
      expect(revoked.status).toBe(404)
      expect(cacheMatch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
