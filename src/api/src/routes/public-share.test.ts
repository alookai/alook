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
    const extractScripts = (html: string) =>
      [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]!)

    type Listener = (event?: Record<string, unknown>) => void
    type MockEl = {
      hidden: boolean; disabled: boolean; src: string; textContent: string
      clientWidth: number; clientHeight: number
      dataset: Record<string, string>; style: Record<string, string>
      classList: { add: (c: string) => void; remove: (c: string) => void; has: (c: string) => boolean }
      setAttribute: (k: string, v: string) => void; removeAttribute: (k: string) => void
      addEventListener: (type: string, fn: Listener) => void; emit: (type: string, event?: Record<string, unknown>) => void
      closest?: (selector: string) => unknown; querySelectorAll: (selector: string) => MockEl[]
    }

    const makeEl = (extra: Partial<MockEl> = {}): MockEl => {
      const listeners = new Map<string, Listener[]>()
      const classes = new Set<string>()
      return {
        hidden: false, disabled: false, src: "", textContent: "", clientWidth: 960, clientHeight: 540,
        dataset: {}, style: {},
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), has: (c) => classes.has(c) },
        setAttribute: () => {}, removeAttribute: () => {},
        addEventListener: (type, fn) => { listeners.set(type, [...(listeners.get(type) ?? []), fn]) },
        emit: (type, event = {}) => { for (const fn of listeners.get(type) ?? []) fn(event) },
        querySelectorAll: () => [],
        ...extra,
      }
    }

    const makeBaseEnv = (ids: Record<string, MockEl> = {}, all: Record<string, MockEl[]> = {}) => {
      const anchor = makeEl()
      const badge = makeEl()
      const dismiss = makeEl()
      const docListeners = new Map<string, Listener[]>()
      const byId = new Map<string, MockEl>([
        ["alook-badge-anchor", anchor], ["alook-badge", badge], ["alook-badge-dismiss", dismiss],
        ...Object.entries(ids),
      ])
      const allBySelector = new Map<string, MockEl[]>(Object.entries(all))
      return {
        anchor,
        dismiss,
        emitDoc: (type: string, event: Record<string, unknown> = {}) => {
          for (const fn of docListeners.get(type) ?? []) fn(event)
        },
        ctx: {
          Math, Number, String, Error, encodeURIComponent,
          performance: { now: () => 100 },
          setTimeout: (fn: () => void) => { fn(); return 1 },
          clearTimeout: () => {},
          document: {
            getElementById: (id: string) => byId.get(id) ?? null,
            querySelectorAll: (selector: string) => allBySelector.get(selector) ?? [],
            addEventListener: (type: string, fn: Listener) => {
              docListeners.set(type, [...(docListeners.get(type) ?? []), fn])
            },
          },
          window: { addEventListener: () => {} },
        } as Record<string, unknown>,
      }
    }

    const r2Env = (md: string) => {
      const rec = { etag: "vm_etag", httpEtag: '"vm_etag"', customMetadata: {}, text: async () => md }
      return makeEnv({
        ALOOK_PAGE_HOST: undefined,
        COMMUNITY_MEDIA: {
          head: vi.fn(async (key: string) => (key.endsWith("content.md") ? rec : null)),
          get: vi.fn(async (key: string) => (key.endsWith("content.md") ? rec : null)),
        } as unknown as R2Bucket,
      })
    }

    // 1. Unavailable shell (PUBLIC_BADGE_SCRIPT)
    const unavailableScripts = extractScripts(await (await app.request("https://alook.page/p/short", {}, makeEnv())).text())
    expect(unavailableScripts).toHaveLength(1)
    expect(() => new vm.Script(unavailableScripts[0]!)).not.toThrow()
    const badgeEnv = makeBaseEnv()
    vm.runInNewContext(unavailableScripts[0]!, badgeEnv.ctx)
    badgeEnv.dismiss.emit("click", { stopPropagation: () => {} })
    expect(badgeEnv.anchor.hidden).toBe(true)

    // 2. Public Docs shell (PUBLIC_DOC_SCRIPT + PUBLIC_BADGE_SCRIPT)
    mocks.byToken.mockResolvedValueOnce({
      id: "page_doc_vm", artifactId: "doc_vm", ownerUserId: "owner",
      publicShareToken: validToken, type: "docs", title: "VM Doc",
    })
    const docScripts = extractScripts(
      await (await app.request(`https://alook.page/p/${validToken}`, {}, r2Env("# VM Doc\n\n```ts\nconst ok = 1\n```"))).text(),
    )
    expect(docScripts).toHaveLength(1)
    expect(() => new vm.Script(docScripts[0]!)).not.toThrow()
    const docEnv = makeBaseEnv()
    const copied: string[] = []
    docEnv.ctx.navigator = { clipboard: { writeText: async (text: string) => { copied.push(text) } } }
    vm.runInNewContext(docScripts[0]!, docEnv.ctx)
    const copyBtn = makeEl({
      textContent: "Copy",
      closest: (sel: string) =>
        sel === "[data-copy-code]"
          ? copyBtn
          : sel === ".doc-code-block"
            ? { querySelector: () => ({ textContent: "const ok = 1" }) }
            : null,
    })
    docEnv.emitDoc("click", { target: copyBtn })
    await new Promise((r) => setTimeout(r, 0))
    expect(copied).toEqual(["const ok = 1"])
    docEnv.dismiss.emit("click", { stopPropagation: () => {} })
    expect(docEnv.anchor.hidden).toBe(true)

    // 3. Public Slides shell (SLIDES_SCRIPT + PUBLIC_BADGE_SCRIPT)
    mocks.byToken.mockResolvedValueOnce({
      id: "page_slides_vm", artifactId: "sld_vm", ownerUserId: "owner",
      publicShareToken: validToken, type: "slides", title: "VM Slides",
    })
    const slidesScripts = extractScripts(
      await (await app.request(`https://alook.page/p/${validToken}`, {}, r2Env("# Slide 1\n\n---\n\n## Slide 2"))).text(),
    )
    expect(slidesScripts).toHaveLength(1)
    expect(() => new vm.Script(slidesScripts[0]!)).not.toThrow()
    const prevBtn = makeEl()
    const nextBtn = makeEl()
    const countEl = makeEl()
    const slidesEnv = makeBaseEnv(
      { "s-stage": makeEl(), "s-wrap": makeEl(), "s-prev": prevBtn, "s-next": nextBtn, "s-count": countEl },
      { ".slide": [makeEl({ dataset: { clicks: "0" } }), makeEl({ dataset: { clicks: "0" } })], ".dot": [makeEl(), makeEl()] },
    )
    vm.runInNewContext(slidesScripts[0]!, slidesEnv.ctx)
    expect(countEl.textContent).toBe("01 / 02")
    expect(prevBtn.disabled).toBe(true)
    nextBtn.emit("click")
    expect(countEl.textContent).toBe("02 / 02")
    expect(nextBtn.disabled).toBe(true)
    slidesEnv.emitDoc("keydown", { key: "ArrowLeft", preventDefault: () => {} })
    expect(countEl.textContent).toBe("01 / 02")
    slidesEnv.dismiss.emit("click", { stopPropagation: () => {} })
    expect(slidesEnv.anchor.hidden).toBe(true)

    // 4. Public Page shell (viewerScript + PUBLIC_BADGE_SCRIPT)
    const pageScripts = extractScripts(await (await app.request(`https://alook.page/p/${validToken}`, {}, makeEnv())).text())
    expect(pageScripts).toHaveLength(1)
    expect(() => new vm.Script(pageScripts[0]!)).not.toThrow()
    const frame = makeEl()
    const retryBtn = makeEl()
    const pageEnv = makeBaseEnv({
      "alook-public-frame": frame, "alook-public-loading": makeEl(),
      "alook-public-error": makeEl({ hidden: true }), "alook-public-retry": retryBtn,
    })
    const fetchCalls: string[] = []
    pageEnv.ctx.setTimeout = () => 1
    pageEnv.ctx.fetch = async (url: string) => {
      fetchCalls.push(url)
      return { ok: true, status: 200, json: async () => ({ directUrl: "https://art-public123456.alook.page/_pub/v2/refreshed/index.html" }) }
    }
    vm.runInNewContext(pageScripts[0]!, pageEnv.ctx)
    frame.emit("load")
    expect(frame.dataset.visible).toBe("true")
    retryBtn.emit("click")
    await new Promise((r) => setTimeout(r, 0))
    expect(fetchCalls).toEqual([`/api/public/pages/${validToken}/viewer-token`])
    expect(frame.src).toBe("https://art-public123456.alook.page/_pub/v2/refreshed/index.html")
    pageEnv.dismiss.emit("click", { stopPropagation: () => {} })
    expect(pageEnv.anchor.hidden).toBe(true)
  })
})
