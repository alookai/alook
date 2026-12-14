import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { OPEN_ARTIFACT_SANDBOX } from "@/lib/community/media/open-artifact-policy"
import { tid } from "@/lib/community/testids"

const mocks = vi.hoisted(() => ({
  env: {
    DB: {},
    COMMUNITY_MEDIA: undefined as { get(key: string): Promise<unknown> } | undefined,
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
    ALOOK_PAGE_HOST: undefined as { fetch(request: Request): Promise<Response> } | undefined,
  },
  byToken: vi.fn(),
  rate: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }))
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: (...args: unknown[]) => mocks.rate(...args) }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityPage: {
    getPageByPublicShareToken: (...args: unknown[]) => mocks.byToken(...args),
  },
}))

import { GET } from "./route"

const validToken = "P".repeat(43)
const directUrl = "https://art-public123456.alook.page/_pub/v1/0123456789abcdef01234567/sig123/index.html"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.env.ALOOK_PAGE_HOST = {
    fetch: vi.fn(async () => Response.json({
      directUrl,
      contentOrigin: "https://art-public123456.alook.page",
      staticDirect: true,
      contentVersion: "v1",
    })),
  }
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

describe("Lightweight public Page HTML route (/p/[token])", () => {
  it("renders a zero-SPA HTML document embedding the signed static Page directly with CSP nonce and escaped title", async () => {
    const req = new NextRequest(`https://alook.page/p/${validToken}`, {
      headers: { "cf-connecting-ip": "203.0.113.1" },
    })
    const res = await GET(req, { params: Promise.resolve({ token: validToken }) })

    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    expect(res.headers.get("referrer-policy")).toBe("strict-origin")
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow")

    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/)
    expect(csp).toContain("frame-src https://art-public123456.alook.page")
    expect(csp).toContain("form-action 'none'")
    expect(csp).toContain("frame-ancestors 'none'")

    const html = await res.text()
    expect(Buffer.byteLength(html, "utf8")).toBeLessThan(16_384)
    expect(html).not.toContain("/_next/static/")
    expect(html).toContain('<meta name="referrer" content="strict-origin">')
    expect(html).toContain('referrerpolicy="strict-origin"')
    expect(html).not.toContain("no-referrer")
    expect(html).toContain('<link rel="preconnect" href="https://art-public123456.alook.page">')
    expect(html).toContain(`data-testid="${tid.publicPageFrame}"`)
    expect(html).toContain(`src="${directUrl}"`)
    expect(html).toContain(`sandbox="${OPEN_ARTIFACT_SANDBOX}"`)
    expect(html).toContain(`data-testid="${tid.publicPageLoading}"`)
    expect(html).toContain(`data-testid="${tid.publicPageBadge}"`)
    expect(html).toContain(`data-testid="${tid.publicPageBadgeLink}"`)
    expect(html).toContain(`data-testid="${tid.publicPageBadgeDismiss}"`)
    expect(html).not.toContain('id="alook-open-form"')
    expect(html).not.toContain('<script>alert("x")</script>')
    expect(html).toContain("Launch &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; Brief")
    expect(mocks.byToken).toHaveBeenCalledTimes(1)
  })

  it("renders a 404 unavailable page for invalid or disabled tokens without hitting D1 for malformed tokens", async () => {
    const badRes = await GET(new NextRequest("https://alook.page/p/short"), {
      params: Promise.resolve({ token: "short" }),
    })
    expect(badRes.status).toBe(404)
    expect(mocks.byToken).not.toHaveBeenCalled()
    expect(await badRes.text()).toContain(`data-testid="${tid.publicPageUnavailable}"`)

    mocks.byToken.mockResolvedValueOnce(null)
    const revokedRes = await GET(new NextRequest(`https://alook.page/p/${validToken}`), {
      params: Promise.resolve({ token: validToken }),
    })
    expect(revokedRes.status).toBe(404)
    const html = await revokedRes.text()
    expect(html).toContain(`data-testid="${tid.publicPageUnavailable}"`)
    expect(html).toContain(`data-testid="${tid.publicPageBadge}"`)
  })

  it("returns 429 with Retry-After when rate-limited", async () => {
    mocks.rate.mockResolvedValueOnce({ allowed: false, retryAfterSec: 12 })
    const res = await GET(new NextRequest(`https://alook.page/p/${validToken}`), {
      params: Promise.resolve({ token: validToken }),
    })
    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).toBe("12")
    expect(mocks.byToken).not.toHaveBeenCalled()
  })

  it("returns 503 unavailable HTML when ALOOK_PAGE_HOST is unavailable", async () => {
    mocks.env.ALOOK_PAGE_HOST = undefined
    const res = await GET(new NextRequest(`https://alook.page/p/${validToken}`), {
      params: Promise.resolve({ token: validToken }),
    })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain(`data-testid="${tid.publicPageUnavailable}"`)
  })

  it("renders zero-hydration editorial SSR HTML for public Markdown Docs directly from R2 without ALOOK_PAGE_HOST", async () => {
    mocks.env.ALOOK_PAGE_HOST = undefined
    const docRecord = {
      etag: "doc_etag_1",
      httpEtag: '"doc_etag_1"',
      customMetadata: { updatedAt: "2026-12-10T12:00:00.000Z" },
      text: async () => "# Launch Spec\n\n> [!NOTE]\n> Fast direct R2 doc.\n\n## One\n\n## Two\n\n## Three",
    }
    mocks.env.COMMUNITY_MEDIA = {
      head: vi.fn(async (key: string) => (key === "docs/page_doc/content.md" ? docRecord : null)),
      get: vi.fn(async (key: string) => (key === "docs/page_doc/content.md" ? docRecord : null)),
    }
    mocks.byToken.mockResolvedValueOnce({
      id: "page_doc",
      artifactId: "doc_public",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "docs",
      title: "Launch Spec",
      createdAt: "2026-12-10T11:00:00.000Z",
    })

    const res = await GET(new NextRequest(`https://alook.page/p/${validToken}`), {
      params: Promise.resolve({ token: validToken }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("private, no-cache")
    expect(res.headers.get("etag")).toBe('"doc_etag_1"')
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("script-src 'sha256-")
    expect(csp).toContain("style-src 'sha256-")
    expect(csp).not.toContain("nonce-")
    const html = await res.text()
    expect(html).not.toContain("<iframe")
    expect(html).not.toContain("nonce=")
    expect(html).toContain(`data-testid="${tid.publicDocArticle}"`)
    expect(html).toContain("Fast direct R2 doc.")
    expect(html).toContain("On this page")
    expect(html).toContain(`data-testid="${tid.publicPageBadge}"`)
  })

  it("checks D1 before edge cache so revoked docs return 404 immediately even if a PoP cache holds stale HTML", async () => {
    const cacheMatch = vi.fn(async () => new Response("<html>stale cached doc</html>", { status: 200 }))
    const cachePut = vi.fn(async () => undefined)
    vi.stubGlobal("caches", { default: { match: cacheMatch, put: cachePut, delete: vi.fn() } })
    try {
      mocks.byToken.mockResolvedValueOnce(null)
      const res = await GET(new NextRequest(`https://alook.page/p/${validToken}`), {
        params: Promise.resolve({ token: validToken }),
      })
      expect(res.status).toBe(404)
      expect(cacheMatch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("returns 304 Not Modified on matching If-None-Match after verifying active D1 share", async () => {
    const headRecord = {
      etag: "doc_etag_304",
      httpEtag: '"doc_etag_304"',
      customMetadata: {},
    }
    const getSpy = vi.fn()
    mocks.env.COMMUNITY_MEDIA = {
      head: vi.fn(async () => headRecord),
      get: getSpy,
    }
    mocks.byToken.mockResolvedValueOnce({
      id: "page_doc",
      artifactId: "doc_public",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "docs",
      title: "Launch Spec",
      createdAt: "2026-12-10T11:00:00.000Z",
    })

    const res = await GET(new NextRequest(`https://alook.page/p/${validToken}`, {
      headers: { "If-None-Match": '"doc_etag_304"' },
    }), {
      params: Promise.resolve({ token: validToken }),
    })
    expect(res.status).toBe(304)
    expect(res.headers.get("cache-control")).toBe("private, no-cache")
    expect(getSpy).not.toHaveBeenCalled()
  })
})
