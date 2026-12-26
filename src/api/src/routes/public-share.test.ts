import vm from "node:vm"
import {
  OPEN_ARTIFACT_SANDBOX,
  PUBLIC_PAGE_TESTIDS,
} from "@alook/shared/public-share-constants"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import { makeMockDbServices, mockSharedDbQueries } from "./route-test-helpers"

const mocks = vi.hoisted(() => ({
  byToken: vi.fn(),
  getPageState: vi.fn(),
  rate: vi.fn(),
}))

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mocks.rate(...args),
}))
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    communityPage: {
      getPageByPublicShareToken: (...args: unknown[]) => mocks.byToken(...args),
      getPageState: (...args: unknown[]) => mocks.getPageState(...args),
    },
  }),
)

import { app } from "../app"
import {
  CAVEAT_FONT_FACE_CSS,
  PUBLIC_BADGE_CSS,
  PUBLIC_BADGE_HTML,
} from "../services/public-doc-html"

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
    expect(html).toContain('id="alook-badge-clip"')
    expect(html).toContain('.badge-shell{position:relative;display:inline-flex;align-items:center;height:36px;font-family:"DM Sans",ui-sans-serif')
    expect(html).toContain("Fast direct R2 doc.")
    expect(html).toContain("On this page")
    expect(html).toContain(".doc-prose table { width: max-content; min-width: 100%;")
    expect(html).toContain("overflow-wrap: break-word; word-break: normal;")
    expect(html).toContain(".doc-prose td code { overflow-wrap: anywhere; }")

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

  it("renders public Slides with zero top header, strict sha256 CSP, scoped theme.css, and immutable /p/:token/assets/:name", async () => {
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
      "base64",
    )
    const slidesMd = [
      "<!-- theme: editorial -->",
      "<!-- accent: #3D67A8 -->",
      "<!-- class: hero-slide -->",
      "",
      "# Q4 Deck",
      "",
      "---",
      "",
      "<!-- layout: split -->",
      "<!-- tone: inverted -->",
      "<!-- accent: #C84B31 -->",
      "",
      "## Architecture",
      "",
      "![Chart](./assets/chart.png)",
      "",
      "---",
      "",
      "<!-- layout: two-col -->",
      "<!-- clicks -->",
      "",
      "## Comparison",
      "",
      "- **Bold** *italic* `code` [link](https://alook.ai)",
      "",
      "|||",
      "",
      "```ts",
      "const ok = true",
      "```",
      "",
      "---",
      "",
      "<!-- layout: quote -->",
      "",
      "> Ship clean slides.",
      "> — Team",
    ].join("\n")
    const customCss = '@import url("https://evil.example/x.css"); .alook-slide-canvas.hero-slide { background-image: url("./assets/chart.png"); }'

    const r2Map = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>([
      ["docs/page_slides/content.md", { bytes: new TextEncoder().encode(slidesMd), contentType: "text/markdown", etag: "sld_etag_1" }],
      ["pages/page_slides/theme.css", { bytes: new TextEncoder().encode(customCss), contentType: "text/css", etag: "css_etag_1" }],
      ["pages/page_slides/assets/chart.png", { bytes: new Uint8Array(png1x1), contentType: "image/png", etag: "img_etag_1" }],
    ])
    const env = makeEnv({
      ALOOK_PAGE_HOST: undefined,
      COMMUNITY_MEDIA: {
        head: vi.fn(async (key: string) => {
          const item = r2Map.get(key)
          return item ? { etag: item.etag, httpEtag: `"${item.etag}"`, customMetadata: {} } : null
        }),
        get: vi.fn(async (key: string) => {
          const item = r2Map.get(key)
          if (!item) return null
          return {
            etag: item.etag,
            httpEtag: `"${item.etag}"`,
            httpMetadata: { contentType: item.contentType },
            customMetadata: {},
            text: async () => new TextDecoder().decode(item.bytes),
            arrayBuffer: async () => item.bytes.slice().buffer,
          }
        }),
      } as unknown as R2Bucket,
    })
    mocks.byToken.mockResolvedValue({
      id: "page_slides",
      artifactId: "sld_public",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "slides",
      title: "Q4 Deck",
      createdAt: "2026-12-16T05:00:00.000Z",
    })

    const res = await app.request(`https://alook.page/p/${validToken}`, {}, env)
    expect(res.status).toBe(200)
    const etagWithTheme = res.headers.get("etag")!
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("script-src 'sha256-")
    expect(csp).toContain("style-src 'sha256-")
    expect(csp).not.toContain("unsafe-inline")
    expect(csp).not.toContain("unsafe-hashes")

    const html = await res.text()
    expect(html).not.toContain("<header")
    expect(html).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicSlidesDeck}"`)
    expect(html).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicPageBadge}"`)
    expect(html).toContain('id="alook-badge-clip"')
    expect(html).not.toContain('<img src="/alook.svg"')
    expect(html).toContain('html,body{height:100%;margin:0;overflow:hidden;font-family:"DM Sans",ui-sans-serif')
    expect(html).toContain('.badge-shell{position:relative;display:inline-flex;align-items:center;height:36px;font-family:"DM Sans",ui-sans-serif')
    expect(html).toContain("white-space:nowrap;flex-shrink:0")
    expect(html).toContain("@media (max-width:760px){.nav{left:calc(16px + env(safe-area-inset-left));transform:none;")
    expect(html).toContain("@media (max-height:500px){.deck{padding:8px 12px calc(54px + env(safe-area-inset-bottom))}")
    expect(html).toContain("Math.max(0.2,Math.min(wr.clientWidth/960,wr.clientHeight/540))")
    expect(html).not.toContain("wr.clientHeight/540,1)")
    expect(html).toContain(".dots{display:none}")
    expect(html).toContain(`/p/${validToken}/assets/chart.png`)
    expect(html).toContain('[data-slide-scope="public"] .alook-slide-canvas.hero-slide')
    expect(html).toContain("<strong>Bold</strong>")
    expect(html).toContain("<cite>Team</cite>")
    expect(html).not.toContain("evil.example")

    // B4: Removing theme.css with unchanged Markdown invalidates composite ETag (returns 200, not stale 304)
    const cachedHit = await app.request(`https://alook.page/p/${validToken}`, { headers: { "If-None-Match": etagWithTheme } }, env)
    expect(cachedHit.status).toBe(304)
    r2Map.delete("pages/page_slides/theme.css")
    const afterThemeCleared = await app.request(`https://alook.page/p/${validToken}`, { headers: { "If-None-Match": etagWithTheme } }, env)
    expect(afterThemeCleared.status).toBe(200)
    expect(afterThemeCleared.headers.get("etag")).not.toBe(etagWithTheme)

    const assetRes = await app.request(`https://alook.page/p/${validToken}/assets/chart.png`, {}, env)
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get("content-type")).toBe("image/png")
    expect(assetRes.headers.get("cache-control")).toBe("private, no-cache")
    const assetCached = await app.request(
      `https://alook.page/p/${validToken}/assets/chart.png`,
      { headers: { "If-None-Match": assetRes.headers.get("etag")! } },
      env,
    )
    expect(assetCached.status).toBe(304)
    mocks.rate.mockResolvedValueOnce({ allowed: false, retryAfterSec: 30 })
    const limitedAsset = await app.request(`https://alook.page/p/${validToken}/assets/chart.png`, {}, env)
    expect(limitedAsset.status).toBe(429)
    const badAssetName = await app.request(`https://alook.page/p/${validToken}/assets/evil.svg`, {}, env)
    expect(badAssetName.status).toBe(404)

    mocks.byToken.mockResolvedValueOnce(null)
    const revokedAsset = await app.request(`https://alook.page/p/${validToken}/assets/chart.png`, {}, env)
    expect(revokedAsset.status).toBe(404)
  })

  it.each(["page", "docs", "slides"] as const)(
    "renders the unified badge, Caveat font-face, and font-src CSP across public %s shares",
    async (shareType) => {
      const mdRecord = {
        etag: `${shareType}_etag`,
        httpEtag: `"${shareType}_etag"`,
        customMetadata: {},
        text: async () => (shareType === "slides" ? "# Slide One\n\n---\n\n## Slide Two" : "# Shared Doc\n\nBody text."),
      }
      const env = makeEnv(
        shareType === "page"
          ? {}
          : {
              ALOOK_PAGE_HOST: undefined,
              COMMUNITY_MEDIA: {
                head: vi.fn(async (key: string) => (key === `docs/page_${shareType}/content.md` ? mdRecord : null)),
                get: vi.fn(async (key: string) => (key === `docs/page_${shareType}/content.md` ? mdRecord : null)),
              } as unknown as R2Bucket,
            },
      )
      mocks.byToken.mockResolvedValueOnce({
        id: `page_${shareType}`,
        artifactId: `art_${shareType}`,
        ownerUserId: "owner",
        publicShareToken: validToken,
        type: shareType,
        title: `Shared ${shareType}`,
        createdAt: "2026-12-16T05:00:00.000Z",
      })

      const res = await app.request(`https://alook.page/p/${validToken}`, {}, env)
      expect(res.status).toBe(200)

      const csp = res.headers.get("content-security-policy") ?? ""
      expect(csp).toContain("font-src 'self' https://alook.ai")
      expect(csp).not.toContain("unsafe-inline")
      if (shareType === "page") {
        expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/)
        expect(csp).toMatch(/style-src 'nonce-[A-Za-z0-9_-]+'/)
        expect(csp).toContain("img-src 'self' https://alook.ai data:")
      } else {
        expect(csp).toContain("script-src 'sha256-")
        expect(csp).toContain("style-src 'sha256-")
        expect(csp).toContain("img-src 'self' https: data: blob:")
        expect(csp).not.toContain("http:")
      }

      const html = await res.text()
      expect(html).toContain('<link rel="icon" type="image/svg+xml" href="https://alook.ai/alook.svg">')
      expect(html).toContain('<link rel="icon" href="https://alook.ai/favicon.ico">')
      expect(html).toContain(PUBLIC_BADGE_HTML)
      expect(html).toContain('id="alook-badge-clip"')
      expect(html).not.toContain('<img src="/alook.svg"')
      expect(html).toContain(CAVEAT_FONT_FACE_CSS)
      expect(html).toContain('url("https://alook.ai/fonts/caveat-latin.woff2")')
      expect(html).toContain(PUBLIC_BADGE_CSS)
      expect(html).toContain('.badge-wordmark{font-family:"Caveat",cursive;')
      expect(html).toContain('.badge-shell{position:relative;display:inline-flex;align-items:center;height:36px;font-family:"DM Sans",ui-sans-serif')
      expect(html).not.toContain(".badge-icon-logo img")
    },
  )

  it("includes font-src CSP, favicon, and shared badge on unavailable and rate-limited page shells", async () => {
    const unavailable = await app.request("https://alook.page/p/short", {}, makeEnv())
    expect(unavailable.status).toBe(404)
    expect(unavailable.headers.get("content-security-policy")).toContain("font-src 'self' https://alook.ai")
    expect(unavailable.headers.get("content-security-policy")).toContain("img-src 'self' https://alook.ai data:")
    const unavailableHtml = await unavailable.text()
    expect(unavailableHtml).toContain('<link rel="icon" type="image/svg+xml" href="https://alook.ai/alook.svg">')
    expect(unavailableHtml).toContain('<link rel="icon" href="https://alook.ai/favicon.ico">')
    expect(unavailableHtml).toContain(PUBLIC_BADGE_HTML)

    mocks.rate.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 })
    const limited = await app.request(`https://alook.page/p/${validToken}`, {}, makeEnv())
    expect(limited.status).toBe(429)
    expect(limited.headers.get("content-security-policy")).toContain("font-src 'self' https://alook.ai")
    expect(limited.headers.get("content-security-policy")).toContain("img-src 'self' https://alook.ai data:")
    const limitedHtml = await limited.text()
    expect(limitedHtml).toContain('<link rel="icon" type="image/svg+xml" href="https://alook.ai/alook.svg">')
    expect(limitedHtml).toContain('<link rel="icon" href="https://alook.ai/favicon.ico">')
    expect(limitedHtml).toContain(PUBLIC_BADGE_HTML)
  })

  it("redirects valid alook.ai/p/:token and slide asset requests to ALOOK_PUBLIC_SHARE_ORIGIN with 302 and zero D1 reads, and returns plain-text 404 for invalid tokens", async () => {
    const tokenRes = await app.request(
      `https://alook.ai/p/${validToken}?utm_source=evil&next=//attacker.test`,
      {},
      makeEnv(),
    )
    expect(tokenRes.status).toBe(302)
    expect(tokenRes.headers.get("location")).toBe(`https://alook.page/${validToken}`)
    expect(tokenRes.headers.get("cache-control")).toBe("no-store")
    expect(tokenRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(tokenRes.headers.get("x-robots-tag")).toBe("noindex, nofollow")
    expect(await tokenRes.text()).toBe("")

    const assetRes = await app.request(
      `https://alook.ai/p/${validToken}/assets/chart.png?foo=bar`,
      {},
      makeEnv(),
    )
    expect(assetRes.status).toBe(302)
    expect(assetRes.headers.get("location")).toBe(`https://alook.page/${validToken}/assets/chart.png`)
    expect(assetRes.headers.get("cache-control")).toBe("no-store")
    expect(assetRes.headers.get("referrer-policy")).toBe("no-referrer")

    for (const invalidUrl of [
      "https://alook.ai/p/short",
      "https://alook.ai/p/not-a-43-char-token-at-all",
      `https://alook.ai/p/${validToken}/assets/evil.svg`,
    ]) {
      const invalidRes = await app.request(invalidUrl, {}, makeEnv())
      expect(invalidRes.status).toBe(404)
      expect(invalidRes.headers.get("content-type")).toBe("text/plain; charset=utf-8")
      expect(invalidRes.headers.get("cache-control")).toBe("no-store")
      expect(await invalidRes.text()).not.toContain("<html")
    }

    expect(mocks.byToken).not.toHaveBeenCalled()
    expect(mocks.rate).not.toHaveBeenCalled()
  })

  it("parses and executes all inline scripts for public doc, slides, page, and unavailable shells in node:vm", async () => {
    const extractScript = async (res: Response, expectedStatus: number) => {
      expect(res.status).toBe(expectedStatus)
      const scripts = [...(await res.text()).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]!)
      expect(scripts).toHaveLength(1)
      return scripts[0]!
    }
    const makeEl = (extra: Record<string, unknown> = {}) => {
      const listeners = new Map<string, Array<(e?: Record<string, unknown>) => void>>()
      const el: Record<string, unknown> = {
        hidden: false, disabled: false, src: "", textContent: "", clientWidth: 960, clientHeight: 540,
        dataset: {} as Record<string, string>, style: {} as Record<string, string>,
        classList: { add: () => {}, remove: () => {} }, setAttribute: () => {}, removeAttribute: () => {},
        querySelectorAll: () => [],
        addEventListener: (t: string, fn: (e?: Record<string, unknown>) => void) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
        emit: (t: string, e: Record<string, unknown> = {}) => { for (const fn of listeners.get(t) ?? []) fn(e) },
        ...extra,
      }
      return el
    }
    const makeVmEnv = (ids: Record<string, Record<string, unknown>> = {}, all: Record<string, unknown[]> = {}, extraCtx: Record<string, unknown> = {}) => {
      const anchor = makeEl()
      const dismiss = makeEl()
      const docListeners = new Map<string, Array<(e?: Record<string, unknown>) => void>>()
      const byId: Record<string, Record<string, unknown>> = { "alook-badge-anchor": anchor, "alook-badge": makeEl(), "alook-badge-dismiss": dismiss, ...ids }
      return {
        anchor,
        dismiss,
        emitDoc: (t: string, e: Record<string, unknown> = {}) => { for (const fn of docListeners.get(t) ?? []) fn(e) },
        ctx: {
          Math, Number, String, Error, encodeURIComponent, performance: { now: () => 100 },
          setTimeout: (fn: () => void) => { fn(); return 1 }, clearTimeout: () => {},
          document: {
            getElementById: (id: string) => byId[id] ?? null,
            querySelectorAll: (sel: string) => all[sel] ?? [],
            addEventListener: (t: string, fn: (e?: Record<string, unknown>) => void) => docListeners.set(t, [...(docListeners.get(t) ?? []), fn]),
          },
          window: { addEventListener: () => {} },
          ...extraCtx,
        },
      }
    }
    const r2Env = (md: string) => {
      const rec = { etag: "vm_etag", httpEtag: '"vm_etag"', customMetadata: {}, text: async () => md }
      return makeEnv({
        ALOOK_PAGE_HOST: undefined,
        COMMUNITY_MEDIA: {
          head: vi.fn(async (k: string) => (k.endsWith("content.md") ? rec : null)),
          get: vi.fn(async (k: string) => (k.endsWith("content.md") ? rec : null)),
        } as unknown as R2Bucket,
      })
    }

    const badgeScript = await extractScript(await app.request("https://alook.page/p/short", {}, makeEnv()), 404)
    const badgeEnv = makeVmEnv()
    vm.runInNewContext(badgeScript, badgeEnv.ctx)
    ;(badgeEnv.dismiss.emit as (t: string, e?: Record<string, unknown>) => void)("click", { stopPropagation: () => {} })
    expect(badgeEnv.anchor.hidden).toBe(true)

    mocks.byToken.mockResolvedValueOnce({
      id: "page_doc_vm", artifactId: "doc_vm", ownerUserId: "owner", publicShareToken: validToken, type: "docs", title: "VM Doc",
    })
    const docScript = await extractScript(await app.request(`https://alook.page/p/${validToken}`, {}, r2Env("# VM Doc\n\n```ts\nconst ok = 1\n```")), 200)
    const copied: string[] = []
    const docEnv = makeVmEnv({}, {}, { navigator: { clipboard: { writeText: async (t: string) => { copied.push(t) } } } })
    vm.runInNewContext(docScript, docEnv.ctx)
    const copyBtn = makeEl({
      textContent: "Copy",
      closest: (s: string) => (s === "[data-copy-code]" ? copyBtn : s === ".doc-code-block" ? { querySelector: () => ({ textContent: "const ok = 1" }) } : null),
    })
    docEnv.emitDoc("click", { target: copyBtn })
    await new Promise((r) => setTimeout(r, 0))
    expect(copied).toEqual(["const ok = 1"])

    mocks.byToken.mockResolvedValueOnce({
      id: "page_slides_vm", artifactId: "sld_vm", ownerUserId: "owner", publicShareToken: validToken, type: "slides", title: "VM Slides",
    })
    const slidesScript = await extractScript(await app.request(`https://alook.page/p/${validToken}`, {}, r2Env("# Slide 1\n\n---\n\n## Slide 2")), 200)
    const prevBtn = makeEl()
    const nextBtn = makeEl()
    const countEl = makeEl()
    const slidesEnv = makeVmEnv(
      { "s-stage": makeEl(), "s-wrap": makeEl(), "s-prev": prevBtn, "s-next": nextBtn, "s-count": countEl },
      { ".slide": [makeEl({ dataset: { clicks: "0" } }), makeEl({ dataset: { clicks: "0" } })], ".dot": [makeEl(), makeEl()] },
    )
    vm.runInNewContext(slidesScript, slidesEnv.ctx)
    expect(countEl.textContent).toBe("01 / 02")
    expect(prevBtn.disabled).toBe(true)
    ;(nextBtn.emit as (t: string) => void)("click")
    expect(countEl.textContent).toBe("02 / 02")
    slidesEnv.emitDoc("keydown", { key: "ArrowLeft", preventDefault: () => {} })
    expect(countEl.textContent).toBe("01 / 02")

    const pageScript = await extractScript(await app.request(`https://alook.page/p/${validToken}`, {}, makeEnv()), 200)
    const frame = makeEl()
    const retryBtn = makeEl()
    const fetchCalls: string[] = []
    const pageEnv = makeVmEnv(
      { "alook-public-frame": frame, "alook-public-loading": makeEl(), "alook-public-error": makeEl({ hidden: true }), "alook-public-retry": retryBtn },
      {},
      {
        setTimeout: () => 1,
        fetch: async (url: string) => {
          fetchCalls.push(url)
          return { ok: true, status: 200, json: async () => ({ directUrl: "https://art-public123456.alook.page/_pub/v2/refreshed/index.html" }) }
        },
      },
    )
    vm.runInNewContext(pageScript, pageEnv.ctx)
    ;(frame.emit as (t: string) => void)("load")
    expect((frame.dataset as Record<string, string>).visible).toBe("true")
    ;(retryBtn.emit as (t: string) => void)("click")
    await new Promise((r) => setTimeout(r, 0))
    expect(fetchCalls).toEqual([`/api/public/pages/${validToken}/viewer-token`])
    expect(frame.src).toBe("https://art-public123456.alook.page/_pub/v2/refreshed/index.html")
  })

  it("uses community:publicPageAsset for 35+ slide image bursts, edge-caches <= 2 MiB 200s with 304 support, skips >2 MiB/404s, and preserves revocation", async () => {
    const { RATE_LIMITS } = await import("@alook/shared")
    expect(RATE_LIMITS["community:publicPageAsset"]).toMatchObject({
      windowMs: 60_000,
      max: 300,
      failClosed: false,
      auth: "unauthenticated",
      keyKind: "ip",
      storage: "sharded",
    })

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
      "base64",
    )
    const oversizedBytes = new Uint8Array(2 * 1024 * 1024 + 1)
    const r2Get = vi.fn(async (key: string) => {
      if (key === "pages/page_slides/assets/huge.png") {
        return {
          etag: "huge_etag",
          httpEtag: '"huge_etag"',
          size: oversizedBytes.byteLength,
          httpMetadata: { contentType: "image/png" },
          customMetadata: {},
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(oversizedBytes)
              controller.close()
            },
          }),
          arrayBuffer: async () => {
            throw new Error("should not buffer streamed asset")
          },
        }
      }
      const match = /^pages\/page_slides\/assets\/slide-(\d+)\.png$/.exec(key)
      if (!match) return null
      return {
        etag: `etag_${match[1]}`,
        httpEtag: `"etag_${match[1]}"`,
        size: png.byteLength,
        httpMetadata: { contentType: "image/png" },
        customMetadata: {},
        arrayBuffer: async () => new Uint8Array(png).buffer,
      }
    })
    const env = makeEnv({
      ALOOK_PAGE_HOST: undefined,
      COMMUNITY_MEDIA: { get: r2Get } as unknown as R2Bucket,
    })
    mocks.byToken.mockResolvedValue({
      id: "page_slides",
      artifactId: "sld_public",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "slides",
      title: "Large Deck",
      createdAt: "2026-12-23T00:00:00.000Z",
    })

    const cacheStore = new Map<string, { body: Uint8Array; status: number; headers: [string, string][] }>()
    const cachePut = vi.fn(async (req: Request, res: Response) => {
      cacheStore.set(req.url, {
        body: new Uint8Array(await res.arrayBuffer()),
        status: res.status,
        headers: [...res.headers.entries()],
      })
    })
    const cacheMatch = vi.fn(async (req: Request) => {
      const entry = cacheStore.get(req.url)
      if (!entry) return undefined
      return new Response(entry.body.slice(), { status: entry.status, headers: entry.headers })
    })
    const cacheDelete = vi.fn(async (req: Request) => cacheStore.delete(req.url))
    vi.stubGlobal("caches", { default: { match: cacheMatch, put: cachePut, delete: cacheDelete } })

    const counts = new Map<string, number>()
    mocks.rate.mockImplementation(async (_env: unknown, policy: string, key: string) => {
      const bucketKey = `${policy}:${key}`
      const next = (counts.get(bucketKey) ?? 0) + 1
      counts.set(bucketKey, next)
      const limit = RATE_LIMITS[policy as keyof typeof RATE_LIMITS].max
      return next <= limit ? { allowed: true } : { allowed: false, retryAfterSec: 60 }
    })

    try {
      for (let i = 1; i <= 35; i += 1) {
        const res = await app.request(
          `https://alook.page/p/${validToken}/assets/slide-${i}.png`,
          { headers: { "cf-connecting-ip": "203.0.113.9" } },
          env,
        )
        expect(res.status).toBe(200)
        expect(res.headers.get("cache-control")).toBe("private, no-cache")
      }
      expect(mocks.rate).toHaveBeenCalledTimes(35)
      for (const call of mocks.rate.mock.calls) {
        expect(call[1]).toBe("community:publicPageAsset")
      }
      expect(cachePut).toHaveBeenCalledTimes(35)
      const firstStored = cacheStore.values().next().value!
      expect(new Headers(firstStored.headers).get("cache-control")).toBe("public, max-age=15")

      // Reload hits edge cache with zero RateLimit DO RPCs, zero D1 reads, and zero R2 reads for both 200 and If-None-Match 304
      mocks.rate.mockClear()
      mocks.byToken.mockClear()
      r2Get.mockClear()
      const hit200 = await app.request(
        `https://alook.page/p/${validToken}/assets/slide-1.png`,
        { headers: { "cf-connecting-ip": "203.0.113.9" } },
        env,
      )
      expect(hit200.status).toBe(200)
      expect(hit200.headers.get("cache-control")).toBe("private, no-cache")
      expect(mocks.rate).not.toHaveBeenCalled()
      expect(mocks.byToken).not.toHaveBeenCalled()
      expect(r2Get).not.toHaveBeenCalled()

      const hit304 = await app.request(
        `https://alook.page/p/${validToken}/assets/slide-1.png`,
        { headers: { "cf-connecting-ip": "203.0.113.9", "If-None-Match": hit200.headers.get("etag")! } },
        env,
      )
      expect(hit304.status).toBe(304)
      expect(hit304.headers.get("etag")).toBe('"etag_1"')
      expect(hit304.headers.get("content-length")).toBeNull()
      expect(mocks.rate).not.toHaveBeenCalled()
      expect(mocks.byToken).not.toHaveBeenCalled()
      expect(r2Get).not.toHaveBeenCalled()

      // Miss 304 also omits Content-Length (matching hit 304 headers)
      const miss304 = await app.request(
        `https://alook.page/p/${validToken}/assets/slide-36.png`,
        { headers: { "cf-connecting-ip": "203.0.113.9", "If-None-Match": '"etag_36"' } },
        env,
      )
      expect(miss304.status).toBe(304)
      expect(miss304.headers.get("content-length")).toBeNull()

      // Oversized (>2 MiB) asset streams 200 and skips edge cache put
      cachePut.mockClear()
      const hugeRes = await app.request(
        `https://alook.page/p/${validToken}/assets/huge.png`,
        { headers: { "cf-connecting-ip": "203.0.113.9" } },
        env,
      )
      expect(hugeRes.status).toBe(200)
      expect((await hugeRes.arrayBuffer()).byteLength).toBe(oversizedBytes.byteLength)
      expect(cachePut).not.toHaveBeenCalled()

      // Missing (404) asset is never cached
      const missingRes = await app.request(
        `https://alook.page/p/${validToken}/assets/missing.png`,
        { headers: { "cf-connecting-ip": "203.0.113.9" } },
        env,
      )
      expect(missingRes.status).toBe(404)
      expect(cachePut).not.toHaveBeenCalled()

      // Real same-isolate revocation via purgePublicDocEdgeCache evicts cached slide assets immediately -> 404
      const { purgePublicDocEdgeCache } = await import("@alook/shared/doc-storage")
      await purgePublicDocEdgeCache(validToken)
      mocks.byToken.mockResolvedValueOnce(null)
      const revokedRes = await app.request(
        `https://alook.page/p/${validToken}/assets/slide-1.png`,
        { headers: { "cf-connecting-ip": "203.0.113.9" } },
        env,
      )
      expect(revokedRes.status).toBe(404)
      expect(cachePut).not.toHaveBeenCalled()

      // Failed cache.put cancels cloned body stream without leaking or failing the HTTP response
      const cancelSpy = vi.fn(async () => {})
      const { putPublicSlideAssetEdgeCache } = await import("@alook/shared/doc-storage")
      cachePut.mockRejectedValueOnce(new Error("cache full"))
      const fakeResponse = {
        status: 200,
        headers: new Headers({ "Content-Type": "image/png", "Content-Length": "4", "Cache-Control": "private, no-cache" }),
        clone: () => ({
          status: 200,
          statusText: "OK",
          headers: new Headers({ "Content-Type": "image/png", "Content-Length": "4", "Cache-Control": "private, no-cache" }),
          body: { cancel: cancelSpy },
        }),
      } as unknown as Response
      await putPublicSlideAssetEdgeCache(validToken, "leak-check.png", fakeResponse)
      expect(cancelSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("defers public slide asset edge-cache put via executionCtx.waitUntil without blocking the HTTP response", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
      "base64",
    )
    const env = makeEnv({
      ALOOK_PAGE_HOST: undefined,
      COMMUNITY_MEDIA: {
        get: vi.fn(async (key: string) =>
          key === "pages/page_slides/assets/streamed.png"
            ? {
                etag: "stream_etag",
                httpEtag: '"stream_etag"',
                size: png.byteLength,
                httpMetadata: { contentType: "image/png" },
                customMetadata: {},
                body: new ReadableStream({
                  start(controller) {
                    controller.enqueue(new Uint8Array(png))
                    controller.close()
                  },
                }),
                arrayBuffer: async () => new Uint8Array(png).buffer,
              }
            : null,
        ),
      } as unknown as R2Bucket,
    })
    mocks.byToken.mockResolvedValue({
      id: "page_slides",
      artifactId: "sld_public",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "slides",
      title: "Streamed Deck",
      createdAt: "2026-12-23T00:00:00.000Z",
    })

    let releaseCachePut!: () => void
    const cachePutGate = new Promise<void>((resolve) => { releaseCachePut = resolve })
    let cachePutSettled = false
    const cachePut = vi.fn(async (_req: Request, res: Response) => {
      await cachePutGate
      await res.arrayBuffer()
      cachePutSettled = true
    })
    vi.stubGlobal("caches", {
      default: { match: vi.fn(async () => undefined), put: cachePut, delete: vi.fn() },
    })

    const waitUntilPromises: Promise<unknown>[] = []
    const executionCtx = {
      waitUntil: vi.fn((promise: Promise<unknown>) => { waitUntilPromises.push(promise) }),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext

    try {
      const res = await app.fetch(
        new Request(`https://alook.page/p/${validToken}/assets/streamed.png`, {
          headers: { "cf-connecting-ip": "203.0.113.10" },
        }),
        env,
        executionCtx,
      )
      expect(res.status).toBe(200)
      expect(cachePutSettled).toBe(false)
      expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1)
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(png))

      releaseCachePut()
      await Promise.all(waitUntilPromises)
      expect(cachePut).toHaveBeenCalledTimes(1)
      expect(cachePutSettled).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  const setupDashPublic = (json: string, etag: string, updatedAt: string, title = "Revenue Pulse") => {
    const rec = { etag, httpEtag: `"${etag}"`, customMetadata: { updatedAt }, text: async () => json }
    const getSpy = vi.fn(async (k: string) => (k === "docs/page_dash/content.md" ? rec : null))
    const headSpy = vi.fn(async (k: string) => (k === "docs/page_dash/content.md" ? rec : null))
    mocks.byToken.mockResolvedValue({
      id: "page_dash", artifactId: "dsh_public", ownerUserId: "owner", publicShareToken: validToken,
      type: "dashboard", title, createdAt: updatedAt,
    })
    const bucket = { head: headSpy, get: getSpy } as unknown as R2Bucket
    return { getSpy, env: makeEnv({ ALOOK_PAGE_HOST: undefined, COMMUNITY_MEDIA: bucket }) }
  }

  const dashSample = () => {
    const revCols = [
      { key: "month", label: "Month", type: "text" },
      { key: "mrr", label: "MRR", type: "currency", currency: "USD" },
      { key: "target", label: "Target", type: "currency", currency: "USD" },
    ]
    return {
      revCols,
      json: JSON.stringify({
        description: "Weekly pulse",
        datasets: { rev: { columns: revCols, rows: [["Jan", 1000, 2000]], asOf: "2026-12-20" } },
        widgets: [
          { id: "m1", type: "metric", title: "MRR", dataset: "rev", value: "mrr" },
          { id: "c1", type: "bar", title: "By Month", dataset: "rev", x: "month", y: ["mrr"] },
          { id: "p1", type: "progress", title: "Goal", dataset: "rev", x: "month", value: "mrr", target: "target" },
          { id: "t1", type: "table", title: "Detail", dataset: "rev" },
          { id: "n1", type: "text", title: "Note", text: "Healthy growth" },
        ],
      }),
    }
  }

  it("renders public dashboard SSR HTML with merged fresh liveState and strict CSP", async () => {
    const { revCols, json } = dashSample()
    const { env } = setupDashPublic(json, "dash_etag_1", "2026-12-20T00:00:00.000Z")
    mocks.getPageState.mockResolvedValue({
      version: 4, updatedAt: "2026-12-26T05:00:00.000Z",
      stateJson: JSON.stringify({
        asOf: "2026-12-26",
        datasets: { rev: { columns: revCols, rows: [["Feb", 9500, 10000]], sources: [{ label: "Stripe", url: "https://stripe.com" }] } },
      }),
    })
    const res = await app.request(`https://alook.page/p/${validToken}`, {}, env)
    expect(res.status).toBe(200)
    expect(res.headers.get("etag")).toBe('"dash_etag_1:v4"')
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    const html = await res.text()
    expect(html).not.toContain("<script")
    expect(html).toContain("$9,500")
    expect(html).toContain("Healthy growth")
    expect(html).toContain("https://stripe.com")
  })

  it("returns 304 on composite ETag and caps SSR progress bars, table rows, cells, and HTML size", async () => {
    const { env, getSpy } = setupDashPublic(dashSample().json, "dash_etag_2", "2026-12-20T00:00:00.000Z")
    mocks.getPageState.mockResolvedValue({ version: 4, updatedAt: "2026-12-26T05:00:00.000Z", stateJson: "{}" })
    const notMod = await app.request(`https://alook.page/p/${validToken}`, { headers: { "If-None-Match": '"dash_etag_2:v4"' } }, env)
    expect(notMod.status).toBe(304)
    expect(getSpy).not.toHaveBeenCalled()
    const cols = Array.from({ length: 20 }, (_, i) => ({ key: `c${i}`, label: `C${i}`, type: i === 0 ? "text" : "number" }))
    const rows = Array.from({ length: 150 }, (_, r) => [`r${r}`, ...Array.from({ length: 19 }, () => r)])
    const bigDash = JSON.stringify({
      datasets: { big: { columns: cols, rows } },
      widgets: [
        { id: "p1", type: "progress", dataset: "big", x: "c0", value: "c1", target: "c2" },
        ...Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, type: "table", dataset: "big" })),
      ],
    })
    const bigEnv = setupDashPublic(bigDash, "dash_big_1", "2026-12-26T00:00:00.000Z").env
    mocks.getPageState.mockResolvedValue(null)
    const html = await (await app.request(`https://alook.page/p/${validToken}`, {}, bigEnv)).text()
    expect(html.match(/class="dash-bar-row"/g)?.length ?? 0).toBe(24)
    expect(html.match(/<td\b/g)?.length ?? 0).toBeLessThanOrEqual(4_005)
    expect(html).toContain("Table truncated to fit display limit")
    const denseDash = JSON.stringify({
      datasets: {
        dense: {
          columns: Array.from({ length: 25 }, (_, i) => ({ key: `c${i}`, label: `C${i}` })),
          rows: Array.from({ length: 50 }, () => Array.from({ length: 25 }, () => "x".repeat(900))),
        },
      },
      widgets: Array.from({ length: 4 }, (_, i) => ({ id: `t${i}`, type: "table", dataset: "dense" })),
    })
    const denseEnv = setupDashPublic(denseDash, "dash_dense_1", "2026-12-26T00:00:00.000Z").env
    const denseHtml = await (await app.request(`https://alook.page/p/${validToken}`, {}, denseEnv)).text()
    expect(denseHtml.length).toBeLessThanOrEqual(512 * 1024)
    expect(denseHtml).toContain("Dashboard output truncated to fit public view.")
  })

  it("ignores stale liveState on public dashboard, escapes XSS, and rejects javascript: URLs", async () => {
    const cols = [{ key: "k", label: "<b>Key</b>" }, { key: "v", label: "Val", type: "number" }]
    const xssDash = JSON.stringify({
      description: "<img src=x onerror=alert(1)>",
      datasets: { d: { columns: cols, rows: [["<script>bad()</script>", 42]], sources: [{ label: "PlainSource" }] } },
      widgets: [{ id: "m1", type: "metric", title: "<svg onload=1>", dataset: "d", value: "v" }, { id: "t1", type: "table", dataset: "d" }],
    })
    const { env } = setupDashPublic(xssDash, "dash_xss_1", "2026-12-26T10:00:00.000Z", 'Dash "<script>"')
    mocks.getPageState.mockResolvedValue({
      version: 2, updatedAt: "2026-12-25T00:00:00.000Z",
      stateJson: JSON.stringify({ datasets: { d: { columns: cols, rows: [["stale", 9999]] } } }),
    })
    const res = await app.request(`https://alook.page/p/${validToken}`, {}, env)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("42")
    expect(html).not.toContain("9,999")
    expect(html).not.toContain("<script>bad()</script>")
    expect(html).not.toContain("<img src=x")
    expect(html).toContain("<span>PlainSource</span>")
    const badUrlDash = JSON.stringify({
      datasets: { d: { columns: [{ key: "k", label: "K" }], rows: [["x"]], sources: [{ label: "Bad", url: "javascript:alert(1)" }] } },
      widgets: [{ id: "t1", type: "table", dataset: "d" }],
    })
    const badEnv = setupDashPublic(badUrlDash, "dash_bad_1", "2026-12-26T10:00:00.000Z").env
    expect((await app.request(`https://alook.page/p/${validToken}`, {}, badEnv)).status).toBe(503)
  })
})
