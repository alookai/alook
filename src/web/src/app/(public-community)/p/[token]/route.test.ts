import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { OPEN_ARTIFACT_SANDBOX } from "@/lib/community/media/open-artifact-policy"
import { tid } from "@/lib/community/testids"

const mocks = vi.hoisted(() => ({
  env: {
    DB: {},
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
    ALOOK_PAGE_SERVICE_KEY: "a-private-test-key-that-is-long-enough",
    ALOOK_PAGE_HOST: undefined as { fetch(request: Request): Promise<Response> } | undefined,
  },
  byToken: vi.fn(),
  register: vi.fn(),
  rate: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }))
vi.mock("@/lib/db", () => ({ getDb: () => ({}) }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: (...args: unknown[]) => mocks.rate(...args) }))
vi.mock("@alook/shared", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityPage: {
    getPageByPublicShareToken: (...args: unknown[]) => mocks.byToken(...args),
    createPageViewerTicket: (...args: unknown[]) => mocks.register(...args),
  },
}))

import { GET } from "./route"

const validToken = "P".repeat(43)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.env.ALOOK_PAGE_HOST = undefined
  mocks.rate.mockResolvedValue({ allowed: true })
  mocks.byToken.mockResolvedValue({
    id: "page_public",
    artifactId: "art_public123456",
    ownerUserId: "owner",
    publicShareToken: validToken,
    type: "docs",
    title: 'Launch <script>alert("x")</script> Brief',
  })
})

describe("Lightweight public Page HTML route (/p/[token])", () => {
  it("renders a zero-SPA HTML document with 1-hop POST form, preconnects, CSP nonce, and escaped title", async () => {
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
    expect(csp).toContain("frame-src https://art-public123456.alook.page https://page.alook.ai")
    expect(csp).toContain("form-action https://page.alook.ai")
    expect(csp).toContain("frame-ancestors 'none'")

    const html = await res.text()
    expect(Buffer.byteLength(html, "utf8")).toBeLessThan(16_384)
    expect(html).not.toContain("/_next/static/")
    expect(html).toContain('<meta name="referrer" content="strict-origin">')
    expect(html).toContain('referrerpolicy="strict-origin"')
    expect(html).not.toContain("no-referrer")
    expect(html).toContain('<link rel="preconnect" href="https://page.alook.ai" crossorigin>')
    expect(html).toContain('<link rel="preconnect" href="https://art-public123456.alook.page">')
    expect(html).toContain(`data-testid="${tid.publicPageFrame}"`)
    expect(html).toContain(`sandbox="${OPEN_ARTIFACT_SANDBOX}"`)
    expect(html).toContain(`data-testid="${tid.publicPageLoading}"`)
    expect(html).toContain(`data-testid="${tid.publicPageBadge}"`)
    expect(html).toContain(`data-testid="${tid.publicPageBadgeLink}"`)
    expect(html).toContain(`data-testid="${tid.publicPageBadgeDismiss}"`)
    expect(html).toContain('action="https://page.alook.ai/alook/open/art_public123456"')
    expect(html).toMatch(/name="assertion" value="[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"/)
    expect(html).not.toContain('<script>alert("x")</script>')
    expect(html).toContain("Launch &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; Brief")
    expect(mocks.byToken).toHaveBeenCalledTimes(1)
    expect(mocks.register).not.toHaveBeenCalled()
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

  it("embeds the content host directly without outer Shell or POST form when ALOOK_PAGE_HOST mints directUrl", async () => {
    const directUrl = "https://art-public123456.alook.page/docs/signed-direct-tok/index.html"
    mocks.env.ALOOK_PAGE_HOST = {
      fetch: vi.fn(async () => Response.json({
        directUrl,
        contentOrigin: "https://art-public123456.alook.page",
        artifactId: "art_public123456",
        type: "docs",
      })),
    }
    const res = await GET(new NextRequest(`https://alook.page/p/${validToken}`, {
      headers: { "cf-connecting-ip": "203.0.113.2" },
    }), {
      params: Promise.resolve({ token: validToken }),
    })
    expect(res.status).toBe(200)
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("frame-src https://art-public123456.alook.page https://page.alook.ai")
    const html = await res.text()
    expect(html).toContain(`src="${directUrl}"`)
    expect(html).not.toContain('id="alook-open-form"')
    expect(mocks.register).not.toHaveBeenCalled()
  })
})
