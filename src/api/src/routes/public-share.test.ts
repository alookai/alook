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
    BETTER_AUTH_URL: "https://alook.ai",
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
    expect(html).toContain("text-autospace:normal")
    expect(html).toContain("font-kerning:normal")
    expect(html).toContain("font-optical-sizing:auto")
  })

  it("emits text-autospace and min(65ch, 40ic) measure on public Doc HTML", async () => {
    const mdRecord = {
      etag: "doc_typo_etag",
      httpEtag: '"doc_typo_etag"',
      customMetadata: {},
      text: async () => "# Brief\n\nMixed script spacing check.",
    }
    const env = makeEnv({
      ALOOK_PAGE_HOST: undefined,
      COMMUNITY_MEDIA: {
        head: vi.fn(async (key: string) => (key === "docs/page_doc_typo/content.md" ? mdRecord : null)),
        get: vi.fn(async (key: string) => (key === "docs/page_doc_typo/content.md" ? mdRecord : null)),
      } as unknown as R2Bucket,
    })
    mocks.byToken.mockResolvedValueOnce({
      id: "page_doc_typo",
      artifactId: "doc_public_typo",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "docs",
      title: "Typography Brief",
      createdAt: "2026-12-23T00:00:00.000Z",
    })
    const res = await app.request(
      `https://alook.page/p/${validToken}`,
      { headers: { "cf-connecting-ip": "203.0.113.2" } },
      env,
    )
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain("text-autospace: normal")
    expect(html).toContain("font-kerning: normal")
    expect(html).toContain("font-optical-sizing: auto")
    expect(html).toContain("max-width: min(65ch, 40ic)")
  })

  it("returns 404 for malformed or revoked tokens, 429 on rate limit, and 503 when page host is unavailable", async () => {
    const badRes = await app.request("https://alook.page/p/short", {}, makeEnv())
    expect(badRes.status).toBe(404)
    expect(mocks.byToken).not.toHaveBeenCalled()
    const badHtml = await badRes.text()
    expect(badHtml).toContain(`data-testid="${PUBLIC_PAGE_TESTIDS.publicPageUnavailable}"`)
    expect(badHtml).toContain("font-family:inherit;font-size:0.8125rem;font-weight:500")
    expect(badHtml).not.toContain("font:500 13px/1 inherit")
    expect(badHtml).toContain(".state h1{margin:0;font-size:1rem")
    expect(badHtml).toContain("font-size:0.875rem;line-height:1.5")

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
    expect(html).toContain("max-width: min(820px, 100%);")
    expect(html).toContain(".doc-prose > :where(p, ul, ol, blockquote, aside, hr, h1, h2, h3, h4, h5, h6)")
    expect(html).toContain("grid-template-columns: minmax(0, 820px) 210px;")
    expect(html).toContain("min-height: 2.75rem;")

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
    expect(html).toContain("font-kerning:normal;font-optical-sizing:auto;text-autospace:normal")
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
    expect(html).toContain(
      "transition:transform 150ms ease-out,opacity 150ms ease-out,background-color 150ms ease-out",
    )
    expect(html).not.toContain("transition:width")
    expect(html).toContain('.dot[data-active="true"]{opacity:1;transform:scale(1.45);background:var(--slide-accent)}')
    expect(html).toContain(
      '.nav>button::after{content:"";position:absolute;inset:min(0px,calc((100% - 44px) / 2))}',
    )
    expect(html).toContain(
      ".count{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;",
    )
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

  it("conditionally injects Zhi Mang Xing stylesheet and style-src only for public slides with CJK brand accents", async () => {
    const renderSlides = async (markdown: string, themeCss?: string) => {
      const mdRecord = {
        etag: "slides_cjk_etag",
        httpEtag: '"slides_cjk_etag"',
        customMetadata: {},
        text: async () => markdown,
      }
      const themeRecord = themeCss
        ? { etag: "theme_etag", httpEtag: '"theme_etag"', customMetadata: {}, text: async () => themeCss }
        : null
      const env = makeEnv({
        ALOOK_PAGE_HOST: undefined,
        COMMUNITY_MEDIA: {
          head: vi.fn(async (key: string) => {
            if (key === "docs/page_slides_cjk/content.md") return mdRecord
            if (key === "pages/page_slides_cjk/theme.css") return themeRecord
            return null
          }),
          get: vi.fn(async (key: string) => {
            if (key === "docs/page_slides_cjk/content.md") return mdRecord
            if (key === "pages/page_slides_cjk/theme.css") return themeRecord
            return null
          }),
        } as unknown as R2Bucket,
      })
      mocks.byToken.mockResolvedValueOnce({
        id: "page_slides_cjk",
        artifactId: "art_slides_cjk",
        ownerUserId: "owner",
        publicShareToken: validToken,
        type: "slides",
        title: "Slides CJK Test",
        createdAt: "2026-12-16T05:00:00.000Z",
      })
      const res = await app.request(`https://alook.page/p/${validToken}`, {}, env)
      expect(res.status).toBe(200)
      return {
        csp: res.headers.get("content-security-policy") ?? "",
        html: await res.text(),
      }
    }

    const cjkAccent = await renderSlides("<!-- theme: alook-light -->\n\n# 2026 *\u8def\u7ebf\u56fe*")
    expect(cjkAccent.html).toContain(
      '<link rel="stylesheet" href="https://alook.ai/fonts/zhi-mang-xing/6.0.1/400.css">',
    )
    expect(cjkAccent.csp).toMatch(/style-src 'sha256-[^']+' https:\/\/alook\.ai;/)
    expect(cjkAccent.csp).toContain("font-src 'self' https://alook.ai")

    const latinAccent = await renderSlides("<!-- theme: alook-light -->\n\n# Ship *Fast*")
    expect(latinAccent.html).not.toContain("/fonts/zhi-mang-xing/")
    expect(latinAccent.csp).toMatch(/style-src 'sha256-[^']+';/)

    const plainCjkHeading = await renderSlides("<!-- theme: alook-light -->\n\n# \u8def\u7ebf\u56fe")
    expect(plainCjkHeading.html).not.toContain("/fonts/zhi-mang-xing/")
    expect(plainCjkHeading.csp).toMatch(/style-src 'sha256-[^']+';/)

    const swissCjk = await renderSlides("<!-- theme: swiss -->\n\n# 2026 *\u8def\u7ebf\u56fe*")
    expect(swissCjk.html).not.toContain("/fonts/zhi-mang-xing/")
    expect(swissCjk.csp).toMatch(/style-src 'sha256-[^']+';/)

    const customThemeCjk = await renderSlides(
      "# \u8def\u7ebf\u56fe",
      ".alook-slide-title { font-family: var(--font-brand); }",
    )
    expect(customThemeCjk.html).toContain(
      '<link rel="stylesheet" href="https://alook.ai/fonts/zhi-mang-xing/6.0.1/400.css">',
    )
    expect(customThemeCjk.csp).toMatch(/style-src 'sha256-[^']+' https:\/\/alook\.ai;/)
    expect(customThemeCjk.html).toContain('font-family:"DM Sans";font-style:normal;font-weight:600;')
    expect(customThemeCjk.html).not.toContain('font-family:"DM Sans";font-style:normal;font-weight:400 700;')
  })

  it("renders public doc HTML with borderless TOC, h5/h6 prose measure, and no unshipped DM Sans font", async () => {
    const mdRecord = {
      etag: "doc_readability_etag",
      httpEtag: '"doc_readability_etag"',
      customMetadata: {},
      text: async () => "# Readability\n\n## Section\n\n##### Minor heading\n\nBody paragraph.",
    }
    const env = makeEnv({
      ALOOK_PAGE_HOST: undefined,
      COMMUNITY_MEDIA: {
        head: vi.fn(async () => mdRecord),
        get: vi.fn(async () => mdRecord),
      } as unknown as R2Bucket,
    })
    mocks.byToken.mockResolvedValueOnce({
      id: "page_doc_readability",
      artifactId: "art_doc_readability",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "docs",
      title: "Readability Doc",
      createdAt: "2026-12-31T01:00:00.000Z",
    })
    const res = await app.request(`https://alook.page/p/${validToken}`, {}, env)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).not.toMatch(/\.doc-toc\s*\{[^}]*border-left:/)
    expect(html).toContain("font-family: ui-sans-serif, system-ui, -apple-system")
    expect(html).toContain(".doc-prose > :where(p, ul, ol, blockquote, aside, hr, h1, h2, h3, h4, h5, h6)")
  })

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
      `https://alook.ai/p/${validToken}/assets/a/b/c/d/e.txt`,
      `https://alook.ai/p/${validToken}/assets/.hidden`,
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
      await purgePublicDocEdgeCache("https://alook.ai", validToken)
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
      await putPublicSlideAssetEdgeCache("https://alook.ai", validToken, "leak-check.png", fakeResponse)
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

  it("redirects public dashboard /p/:token to app /d/:token with loopback forwarded origin support", async () => {
    const dashRow = {
      id: "page_dash", artifactId: "dsh_public", ownerUserId: "owner", publicShareToken: validToken,
      type: "dashboard", title: "Revenue Pulse", createdAt: "2026-12-26T00:00:00.000Z",
    }
    mocks.byToken.mockResolvedValue(dashRow)
    const redir = await app.request(`https://alook.page/p/${validToken}`, {}, makeEnv({ ALOOK_PUBLIC_URL: "https://alook.ai" }))
    expect(redir.status).toBe(302)
    expect(redir.headers.get("location")).toBe(`https://alook.ai/d/${validToken}`)
    expect(redir.headers.get("cache-control")).toBe("no-store")
    expect(redir.headers.get("referrer-policy")).toBe("no-referrer")
    expect(redir.headers.get("x-robots-tag")).toBe("noindex, nofollow")

    const loopback = await app.request(
      `http://127.0.0.1:8791/p/${validToken}`,
      { headers: { "x-forwarded-host": "localhost:3000", "x-forwarded-proto": "http" } },
      makeEnv({ ALOOK_PUBLIC_URL: undefined, BETTER_AUTH_URL: undefined }),
    )
    expect(loopback.status).toBe(302)
    expect(loopback.headers.get("location")).toBe(`http://localhost:3000/d/${validToken}`)

    const noOrigin = await app.request(
      `https://alook.page/p/${validToken}`,
      {},
      makeEnv({ ALOOK_PUBLIC_URL: undefined, BETTER_AUTH_URL: undefined }),
    )
    expect(noOrigin.status).toBe(503)
  })

  it("serves /api/public/pages/:token/dashboard with single-op cold GET, composite ETag 304, nosniff, and poll limit", async () => {
    const dashRow = {
      id: "page_dash", artifactId: "dsh_public", ownerUserId: "owner", publicShareToken: validToken,
      type: "dashboard", title: "Revenue Pulse", createdAt: "2026-12-26T00:00:00.000Z",
    }
    mocks.byToken.mockResolvedValue(dashRow)
    const rec = {
      etag: "dash_etag_1", httpEtag: '"dash_etag_1"',
      customMetadata: { updatedAt: "2026-12-26T05:00:00.000Z" }, text: async () => '{"ok":1}',
    }
    const getSpy = vi.fn(async (k: string) => (k === "docs/page_dash/content.md" ? rec : null))
    const headSpy = vi.fn(async (k: string) => (k === "docs/page_dash/content.md" ? rec : null))
    const apiEnv = makeEnv({ COMMUNITY_MEDIA: { head: headSpy, get: getSpy } as unknown as R2Bucket })

    const okRes = await app.request(`https://alook.ai/api/public/pages/${validToken}/dashboard`, {}, apiEnv)
    expect(okRes.status).toBe(200)
    expect(headSpy).toHaveBeenCalledTimes(0)
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(okRes.headers.get("cache-control")).toBe("private, no-cache")
    expect(okRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(okRes.headers.get("x-robots-tag")).toBe("noindex, nofollow")
    expect(mocks.rate).toHaveBeenCalledWith(apiEnv, "community:publicDashboardPoll", expect.any(String))
    const body = (await okRes.json()) as { title: string; markdown: string; updatedAt: string; etag: string }
    expect(body).toMatchObject({ title: "Revenue Pulse", markdown: '{"ok":1}', updatedAt: "2026-12-26T05:00:00.000Z" })
    expect(okRes.headers.get("etag")).toBe(`"${body.etag}"`)

    const notMod = await app.request(
      `https://alook.ai/api/public/pages/${validToken}/dashboard`,
      { headers: { "If-None-Match": `"${body.etag}"` } },
      apiEnv,
    )
    expect(notMod.status).toBe(304)
    expect(getSpy).toHaveBeenCalledTimes(1)

    mocks.byToken.mockResolvedValueOnce({ ...dashRow, title: "Renamed Pulse" })
    const titleChanged = await app.request(
      `https://alook.ai/api/public/pages/${validToken}/dashboard`,
      { headers: { "If-None-Match": `"${body.etag}"` } },
      apiEnv,
    )
    expect(titleChanged.status).toBe(200)
    expect((await titleChanged.json() as { etag: string }).etag).not.toBe(body.etag)
  })

  it("rejects invalid token, non-dashboard type, and missing R2 on /api/public/pages/:token/dashboard", async () => {
    const apiEnv = makeEnv({ COMMUNITY_MEDIA: { head: vi.fn(), get: vi.fn() } as unknown as R2Bucket })
    expect((await app.request("https://alook.ai/api/public/pages/short/dashboard", {}, apiEnv)).status).toBe(404)
    mocks.byToken.mockResolvedValueOnce({
      id: "page_doc", artifactId: "doc_1", ownerUserId: "owner", publicShareToken: validToken,
      type: "docs", title: "Doc", createdAt: "2026-12-26T00:00:00.000Z",
    })
    expect((await app.request(`https://alook.ai/api/public/pages/${validToken}/dashboard`, {}, apiEnv)).status).toBe(404)
    mocks.byToken.mockResolvedValueOnce({
      id: "page_dash", artifactId: "dsh_1", ownerUserId: "owner", publicShareToken: validToken,
      type: "dashboard", title: "Dash", createdAt: "2026-12-26T00:00:00.000Z",
    })
    expect((await app.request(
      `https://alook.ai/api/public/pages/${validToken}/dashboard`, {}, makeEnv({ COMMUNITY_MEDIA: undefined }),
    )).status).toBe(503)
  })

  it("isolates public doc and slide asset edge cache keys across staging and prod with read/purge parity", async () => {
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

    const makeDocEnv = (authUrl: string, markdown: string, shareOrigin?: string) =>
      makeEnv({
        BETTER_AUTH_URL: authUrl,
        ALOOK_PUBLIC_SHARE_ORIGIN: shareOrigin,
        ALOOK_PAGE_HOST: undefined,
        COMMUNITY_MEDIA: {
          head: vi.fn(async () => ({ etag: "same_etag", httpEtag: '"same_etag"', customMetadata: {} })),
          get: vi.fn(async () => ({
            etag: "same_etag",
            httpEtag: '"same_etag"',
            customMetadata: {},
            text: async () => markdown,
          })),
        } as unknown as R2Bucket,
      })

    mocks.byToken.mockResolvedValue({
      id: "page_doc_iso",
      artifactId: "doc_iso",
      ownerUserId: "owner",
      publicShareToken: validToken,
      type: "docs",
      title: "Shared Title",
      createdAt: "2026-12-30T00:00:00.000Z",
    })

    try {
      const stagingRes = await app.request(
        `https://staging.alook.ai/p/${validToken}`,
        { headers: { "cf-connecting-ip": "203.0.113.10" } },
        makeDocEnv("https://staging.alook.ai", "# Staging Body"),
      )
      expect(stagingRes.status).toBe(200)
      expect(await stagingRes.text()).toContain("Staging Body")

      const prodRes = await app.request(
        `https://alook.page/p/${validToken}`,
        { headers: { "cf-connecting-ip": "203.0.113.11" } },
        makeDocEnv("https://alook.ai", "# Prod Body", "https://alook.page"),
      )
      expect(prodRes.status).toBe(200)
      expect(await prodRes.text()).toContain("Prod Body")

      const keys = [...cacheStore.keys()]
      expect(keys.some((k) => k.startsWith("https://staging.alook.ai/__alook_edge/public-doc/"))).toBe(true)
      expect(keys.some((k) => k.startsWith("https://alook.ai/__alook_edge/public-doc/"))).toBe(true)
      expect(keys.some((k) => k.includes("alook.internal"))).toBe(false)

      // Staging host with misconfigured prod env fails closed and never touches caches.default
      cacheMatch.mockClear()
      cachePut.mockClear()
      const misconfigRes = await app.request(
        `https://staging.alook.ai/p/${validToken}`,
        { headers: { "cf-connecting-ip": "203.0.113.12" } },
        makeDocEnv("https://alook.ai", "# Misconfig Body"),
      )
      expect(misconfigRes.status).toBe(200)
      expect(cacheMatch).not.toHaveBeenCalled()
      expect(cachePut).not.toHaveBeenCalled()

      // Null cacheOrigin safely no-ops across all doc-storage edge cache helpers
      const {
        matchPublicDocEdgeCache,
        matchPublicSlideAssetEdgeCache,
        purgePublicDocEdgeCache,
        putPublicDocEdgeCache,
        putPublicSlideAssetEdgeCache,
      } = await import("@alook/shared/doc-storage")
      expect(await matchPublicDocEdgeCache(null, validToken)).toBeNull()
      expect(await matchPublicSlideAssetEdgeCache(null, validToken, "a.png")).toBeNull()
      await putPublicDocEdgeCache(null, validToken, new Response("ok"))
      await putPublicSlideAssetEdgeCache(null, validToken, "a.png", new Response("ok"))
      await purgePublicDocEdgeCache(null, validToken)
      expect(cacheMatch).not.toHaveBeenCalled()
      expect(cachePut).not.toHaveBeenCalled()
      expect(cacheDelete).not.toHaveBeenCalled()

      // Prod purge evicts only prod origin key and leaves staging key intact
      const variant = `docs:same_etag:Shared Title`
      await purgePublicDocEdgeCache("https://alook.ai", validToken, variant)
      expect([...cacheStore.keys()].every((k) => k.startsWith("https://staging.alook.ai/"))).toBe(true)
      expect(cacheStore.size).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("wires live.ticket and <16 KiB static gating on self-hosted /p/:token", async () => {
    const { runInNewContext } = await import("node:vm")
    const runShell = async (
      isLive: boolean,
      msgs: Array<[string, string]>,
      opts?: {
        token?: string
        store?: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }
        uuid?: string
      },
    ) => {
      const shareToken = opts?.token ?? validToken
      mocks.byToken.mockResolvedValueOnce({
        id: "page_live_self", artifactId: "art_liveself1234", ownerUserId: "owner",
        publicShareToken: shareToken, type: "page", title: "Self Hosted", createdAt: "2026-12-31T00:00:00.000Z",
      })
      const env = makeEnv({
        ALOOK_PUBLIC_SHARE_ORIGIN: undefined,
        ALOOK_PAGE_HOST: {
          fetch: vi.fn(async () => Response.json({
            directUrl: "https://art-liveself1234.alook.page/_pub/v1/sig/index.html",
            contentOrigin: "https://art-liveself1234.alook.page",
            isLive, ...(isLive ? { liveTicket: "live.init.sig" } : {}),
          })),
        } as unknown as Fetcher,
      })
      const res = await app.request(`https://alook.local/p/${shareToken}`, {}, env)
      expect(res.status).toBe(200)
      const html = await res.text()
      const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!
      const posted: Array<Record<string, unknown>> = [], listeners: Array<(e: unknown) => void> = [], noop = () => {}
      const frameWin = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) }
      const els: Record<string, unknown> = {
        "alook-public-frame": { contentWindow: frameWin, dataset: {}, addEventListener: noop, removeAttribute: noop },
        "alook-public-loading": { classList: { add: noop, remove: noop } },
        "alook-public-error": { hidden: true }, "alook-public-retry": { addEventListener: noop },
      }
      runInNewContext(script, {
        Error, Math, Date, encodeURIComponent, setTimeout: () => 1, clearTimeout: noop,
        ...(opts?.store ? { localStorage: opts.store } : {}),
        ...(opts?.uuid ? { crypto: { randomUUID: () => opts.uuid } } : {}),
        document: { getElementById: (id: string) => els[id] ?? null },
        window: { addEventListener: (_t: string, fn: (e: unknown) => void) => listeners.push(fn) },
        fetch: async () => ({
          ok: true, status: 200, json: async () => ({ isLive: true, liveTicket: "live.refreshed" }),
        }),
      })
      for (const [id, method] of msgs) {
        const data = { channel: "alook-page-v1", id, method }
        listeners.forEach((fn) => fn({ source: frameWin, origin: "https://art-liveself1234.alook.page", data }))
      }
      await new Promise((r) => setTimeout(r, 0))
      return { html, byId: (id: string) => posted.find((m) => m.id === id) }
    }
    const mem = new Map<string, string>()
    const ls = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } }
    const live = await runShell(
      true, [["i1", "init"], ["i2", "live.ticket"]],
      { store: ls, uuid: "11111111-2222-3333-4444-555555555555" },
    )
    expect(live.byId("i1")?.result).toMatchObject({
      mode: "public", isLive: true, liveTicket: "live.init.sig", vid: "11111111222233334444555555555555",
    })
    expect(live.byId("i2")?.result).toEqual({ liveTicket: "live.refreshed", isLive: true })
    // Reload reuses token-scoped vid; different share token gets a distinct vid (no cross-page leak)
    const liveReload = await runShell(true, [["r1", "init"]], { store: ls })
    expect((liveReload.byId("r1")?.result as { vid?: string }).vid).toBe("11111111222233334444555555555555")
    const otherToken = "B".repeat(43)
    const liveOther = await runShell(
      true, [["o1", "init"]], { token: otherToken, store: ls, uuid: "99999999-8888-7777-6666-555555555555" },
    )
    expect((liveOther.byId("o1")?.result as { vid?: string }).vid).toBe("99999999888877776666555555555555")
    expect(mem.has("alook_vid")).toBe(false)
    mem.set(`alook_vid:${validToken}`, "bad!")
    const liveReplaced = await runShell(true, [["r2", "init"]], { store: ls })
    const replacedVid = (liveReplaced.byId("r2")?.result as { vid?: string }).vid ?? ""
    expect(replacedVid).toMatch(/^[A-Za-z0-9_-]{12,64}$/)
    expect(mem.get(`alook_vid:${validToken}`)).toBe(replacedVid)
    const blockedLs = { getItem() { throw new Error("blocked") }, setItem() { throw new Error("blocked") } }
    const liveFallback = await runShell(true, [["r3", "init"]], { store: blockedLs })
    expect((liveFallback.byId("r3")?.result as { vid?: string }).vid).toMatch(/^[A-Za-z0-9_-]{12,64}$/)
    const stat = await runShell(false, [["s1", "init"], ["s2", "live.ticket"]], { store: ls })
    expect(Buffer.byteLength(stat.html, "utf8")).toBeLessThan(16_384)
    expect(stat.byId("s1")?.result).toMatchObject({ isLive: false, liveTicket: null })
    expect((stat.byId("s1")?.result as { vid?: string }).vid).toBeUndefined()
    expect(stat.byId("s2")).toMatchObject({ ok: false, error: { code: "NOT_LIVE" } })
  })

  it("renders public Skill HTML with file list and serves Skill assets with sandbox headers", async () => {
    const skillToken = "K".repeat(43)
    const skillMd = [
      "---",
      "name: Audit Skill",
      "description: Checks diffs safely.",
      "---",
      "# Audit Skill",
      "Run `scripts/check.py`.",
    ].join("\n")
    const svgBytes = new TextEncoder().encode("<svg onload=alert(1)/>")
    const skillRow = {
      id: "page_pub_skill",
      artifactId: "skl_pub1",
      ownerUserId: "owner",
      publicShareToken: skillToken,
      type: "skill",
      title: "Audit Skill",
      createdAt: "2027-01-01T00:00:00.000Z",
    }
    const mdRec = {
      etag: "skl_etag_1",
      httpEtag: '"skl_etag_1"',
      customMetadata: { updatedAt: "2027-01-01T00:00:00.000Z" },
      text: async () => skillMd,
    }
    const svgRec = {
      etag: "svg_etag_1",
      size: svgBytes.byteLength,
      httpMetadata: { contentType: "image/svg+xml" },
      customMetadata: { sha256: "svg_sha_1" },
      arrayBuffer: async () => svgBytes.slice().buffer,
    }
    const docMdBytes = new TextEncoder().encode("# Helper Reference\n")
    const docMdRec = {
      etag: "docmd_etag_1",
      size: docMdBytes.byteLength,
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      customMetadata: { sha256: "docmd_sha_1" },
      arrayBuffer: async () => docMdBytes.slice().buffer,
    }
    const env = makeEnv({
      ALOOK_PAGE_HOST: undefined,
      COMMUNITY_MEDIA: {
        head: vi.fn(async (key: string) =>
          key === "docs/page_pub_skill/content.md" ? mdRec
            : key === "pages/page_pub_skill/assets/assets/evil.svg" ? svgRec
            : key === "pages/page_pub_skill/assets/document.md" ? docMdRec : null),
        get: vi.fn(async (key: string) =>
          key === "docs/page_pub_skill/content.md" ? mdRec
            : key === "pages/page_pub_skill/assets/assets/evil.svg" ? svgRec
            : key === "pages/page_pub_skill/assets/document.md" ? docMdRec : null),
        list: vi.fn(async () => ({
          objects: [{
            key: "pages/page_pub_skill/assets/assets/evil.svg",
            size: svgBytes.byteLength,
            uploaded: new Date("2027-01-01T00:00:00.000Z"),
            httpMetadata: { contentType: "image/svg+xml" },
          }],
          truncated: false,
        })),
      } as unknown as R2Bucket,
    })

    mocks.byToken.mockResolvedValue(skillRow)
    const htmlRes = await app.request(`https://alook.page/p/${skillToken}`, {}, env)
    expect(htmlRes.status).toBe(200)
    const html = await htmlRes.text()
    expect(html).toContain("Audit Skill")
    expect(html).toContain("Checks diffs safely.")
    expect(html).not.toContain("description: Checks diffs safely.")
    expect(html).toContain(`/p/${skillToken}/assets/assets/evil.svg`)
    expect(html).toContain("Attached Files (1)")

    const etag = htmlRes.headers.get("etag")!
    const notMod = await app.request(`https://alook.page/p/${skillToken}`, { headers: { "if-none-match": etag } }, env)
    expect(notMod.status).toBe(304)

    const assetRes = await app.request(`https://alook.page/p/${skillToken}/assets/assets/evil.svg`, {}, env)
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get("content-disposition")).toContain('attachment; filename="evil.svg"')
    expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(assetRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")

    // Cross-type entry filename (document.md) is allowed on skill pages, while SKILL.md is rejected (404)
    const docAssetRes = await app.request(`https://alook.page/p/${skillToken}/assets/document.md`, {}, env)
    expect(docAssetRes.status).toBe(200)
    expect(docAssetRes.headers.get("content-disposition")).toContain('attachment; filename="document.md"')
    expect(docAssetRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
    expect((await app.request(`https://alook.page/p/${skillToken}/assets/SKILL.md`, {}, env)).status).toBe(404)

    // Slides tokens still reject .svg with 404
    mocks.byToken.mockResolvedValueOnce({ ...skillRow, type: "slides" })
    const slidesSvg = await app.request(`https://alook.page/p/${skillToken}/assets/evil.svg`, {}, env)
    expect(slidesSvg.status).toBe(404)
  })
})
