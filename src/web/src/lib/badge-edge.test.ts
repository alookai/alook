import { readFile } from "node:fs/promises"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { extractPngIcon } from "../../../../scripts/generate-readme-badges.mjs"
import { buildAlookBadgeUrl } from "./alook-badge"
import {
  ALOOK_FAVICON_32_PNG_BASE64,
  clearBadgeEdgeMemoryCacheForTest,
  computeBadgeEtag,
  handleBadgeEdgeRequest,
  MAX_HOT_BADGE_CACHE,
  measureBadgeTextWidth,
  renderAlookBadgeSvg,
  type CachedBadgeEntry,
} from "./badge-edge"

function createMockCache() {
  const entries = new Map<string, { bytes: Uint8Array; status: number; headers: [string, string][] }>()
  const match = vi.fn(async (req: RequestInfo | URL) => {
    const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url
    const stored = entries.get(key)
    if (!stored) return undefined
    return new Response(new Uint8Array(stored.bytes), {
      status: stored.status,
      headers: stored.headers,
    })
  })
  const put = vi.fn(async (req: RequestInfo | URL, res: Response) => {
    const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url
    const bytes = new Uint8Array(await res.arrayBuffer())
    entries.set(key, { bytes, status: res.status, headers: Array.from(res.headers.entries()) })
  })
  return {
    cache: { match, put, delete: vi.fn() } as unknown as Cache,
    match,
    put,
    entries,
  }
}

describe("badge-edge", () => {
  beforeEach(() => {
    clearBadgeEdgeMemoryCacheForTest()
  })

  it("keeps ALOOK_FAVICON_32_PNG_BASE64 in sync with src/web/src/app/favicon.ico", async () => {
    const ico = await readFile(new URL("../app/favicon.ico", import.meta.url))
    expect(Buffer.from(ALOOK_FAVICON_32_PNG_BASE64, "base64")).toEqual(extractPngIcon(ico, 32))
  })

  it("renders valid Alook flat SVG with the single-head 32x32 favicon PNG and brand palette", () => {
    const svg = renderAlookBadgeSvg("Alook", "Join us")
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(svg).toContain('height="20"')
    expect(svg).toMatch(/width="(\d+)" height="20" viewBox="0 0 \1 20"/)
    expect(svg).toContain('role="img" aria-label="Alook: Join us"')
    expect(svg).toContain("<title>Alook: Join us</title>")
    expect(svg).toContain('fill="#1F1B18"')
    expect(svg).toContain('fill="#E87D0D"')
    expect(svg).toContain('id="alook-badge-gloss"')
    expect(svg).toMatch(/id="alook-badge-clip-\d+"/)
    expect(svg).toContain(
      `<image x="5" y="3" width="14" height="14" href="data:image/png;base64,${ALOOK_FAVICON_32_PNG_BASE64}"/>`,
    )
    expect(svg).toContain('font-family="Verdana,Geneva,DejaVu Sans,sans-serif"')
    expect(svg).toContain('transform="scale(.1)"')
    expect(svg).toContain('fill="#010101" fill-opacity=".3"')
  })

  it("measures proportional ASCII, CJK, emoji, ZWJ, variation selectors, and accented Latin widths", () => {
    const narrow = measureBadgeTextWidth("iiii")
    const wide = measureBadgeTextWidth("WWWW")
    expect(wide).toBeGreaterThan(narrow * 2)

    // cjk-fixture
    const cjk = measureBadgeTextWidth("加入社区")
    expect(cjk).toBe(Math.ceil(4 * 11.2))

    const emoji = measureBadgeTextWidth("🚀")
    expect(emoji).toBe(Math.ceil(11.2))

    // Variation selector U+FE0F and real ZWJ U+200D contribute 0 width.
    expect(measureBadgeTextWidth("❤\uFE0F")).toBe(Math.ceil(11.2))
    expect(measureBadgeTextWidth("🧑\u200D💻")).toBe(Math.ceil(2 * 11.2))
    expect(measureBadgeTextWidth("é")).toBe(Math.ceil(6.8))
  })

  it("XML-escapes dangerous characters in text, title, and aria-label", async () => {
    const res = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge?left=A%26%3CB%3E&right=%22C%27D%22"),
      undefined,
      { cache: null },
    )
    expect(res.status).toBe(200)
    const svg = await res.text()
    expect(svg).toContain('aria-label="A&amp;&lt;B&gt;: &quot;C&apos;D&quot;"')
    expect(svg).toContain("<title>A&amp;&lt;B&gt;: &quot;C&apos;D&quot;</title>")
    expect(svg).toContain(">A&amp;&lt;B&gt;</text>")
    expect(svg).toContain(">&quot;C&apos;D&quot;</text>")
    expect(svg).not.toContain("<B>")
  })

  it("shares the exact same canonical PoP cache key and ETag across all 4 URL forms", async () => {
    const urls = [
      "https://alook.ai/badge/Alook/Join%20us",
      "https://alook.ai/badge/Alook/Join%20us/",
      "https://alook.ai/badge/Join%20us",
      "https://alook.ai/badge/Join%20us/",
      "https://alook.ai/badge",
      "https://alook.ai/badge/",
      "https://alook.ai/badge?very_long_unknown_query_param=1&left=Alook&right=Join+us&color=red&bad%ZZ=1",
      "https://alook.ai/badge?&&bad%ZZ=1&left=Alook&left=Ignored&right=Join%20us&right=Ignored&",
    ]
    const mock = createMockCache()
    const tasks: Promise<unknown>[] = []
    const ctx = { waitUntil: (task: Promise<unknown>) => { tasks.push(task) } }

    const first = await handleBadgeEdgeRequest(new Request(urls[0]!), ctx, { cache: mock.cache })
    expect(first.status).toBe(200)
    expect(first.headers.get("Server-Timing")).toBe("badge-cache;desc=miss")
    expect(first.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8")
    expect(first.headers.get("Cache-Control")).toBe(
      "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
    )
    expect(first.headers.get("CDN-Cache-Control")).toBe(
      "public, max-age=604800, stale-while-revalidate=86400",
    )
    expect(first.headers.get("Vary")).toBe("Accept-Encoding")
    expect(first.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin")
    expect(first.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    )
    expect(first.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(first.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(first.headers.get("Strict-Transport-Security")).toBe("max-age=31536000")
    expect(first.headers.get("X-Robots-Tag")).toBe("noindex")
    const firstSvg = await first.text()
    expect(first.headers.get("Content-Length")).toBe(
      String(new TextEncoder().encode(firstSvg).byteLength),
    )
    await Promise.all(tasks)

    expect(mock.put).toHaveBeenCalledTimes(1)
    expect((mock.put.mock.calls[0]?.[0] as Request).url).toBe(
      "https://alook.ai/__badge-edge-cache/v2?l=Alook&r=Join%20us",
    )

    // Subsequent equivalent URLs hit the Tier-1 in-isolate LRU without calling cache.match again.
    for (const url of urls.slice(1)) {
      const res = await handleBadgeEdgeRequest(new Request(url), ctx, { cache: mock.cache })
      expect(res.status).toBe(200)
      expect(res.headers.get("Server-Timing")).toBe("badge-cache;desc=mem-hit")
      expect(res.headers.get("ETag")).toBe(first.headers.get("ETag"))
      expect(await res.text()).toBe(firstSvg)
    }
    expect(mock.match).toHaveBeenCalledTimes(1)

    // Clearing the in-isolate LRU falls through to Tier-2 PoP cache HIT and backfills LRU.
    clearBadgeEdgeMemoryCacheForTest()
    const edgeHit = await handleBadgeEdgeRequest(new Request(urls[4]!), ctx, { cache: mock.cache })
    expect(edgeHit.status).toBe(200)
    expect(edgeHit.headers.get("Server-Timing")).toBe("badge-cache;desc=edge-hit")
    expect(edgeHit.headers.get("ETag")).toBe(first.headers.get("ETag"))
    expect(await edgeHit.text()).toBe(firstSvg)

    const memHitAfterBackfill = await handleBadgeEdgeRequest(
      new Request(urls[2]!),
      ctx,
      { cache: mock.cache },
    )
    expect(memHitAfterBackfill.headers.get("Server-Timing")).toBe("badge-cache;desc=mem-hit")
  })

  it(
    "handles slashes, literal + in path vs query +, CJK UTF-8 byte Content-Length, and strips illegal XML chars",
    async () => {
    const slashRes = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge?left=CI%2FCD&right=Alook%2FEdge"),
      undefined,
      { cache: null },
    )
    expect(slashRes.status).toBe(200)
    expect(await slashRes.text()).toContain('aria-label="CI/CD: Alook/Edge"')

    // Round-trip parity: buildAlookBadgeUrl query form for dot-segments, slashes, and backslashes.
    for (const [left, right] of [
      [".", "Join"],
      ["..", "Join"],
      ["Alook", ".."],
      ["CI/CD", "Join (Now)"],
      ["a\\b", "Join"],
      ["Foo/..", "Alook\\Edge"],
    ] as const) {
      const builtUrl = buildAlookBadgeUrl("https://alook.ai", { left, right })
      const builtRes = await handleBadgeEdgeRequest(new Request(builtUrl), undefined, {
        cache: null,
      })
      expect(builtRes.status, builtUrl).toBe(200)
      expect(builtRes.headers.get("ETag")).toBe(computeBadgeEtag(left, right))
      expect(await builtRes.text()).toContain(`aria-label="${left}: ${right}"`)
    }

    // Literal "+" stays "+" in path segments, while query "+" decodes to space and "%2B" to "+".
    const pathPlus = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/C++/20"),
      undefined,
      { cache: null },
    )
    expect(pathPlus.status).toBe(200)
    expect(await pathPlus.text()).toContain('aria-label="C++: 20"')

    const queryEncodedPlus = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge?right=C%2B%2B"),
      undefined,
      { cache: null },
    )
    expect(queryEncodedPlus.status).toBe(200)
    expect(await queryEncodedPlus.text()).toContain('aria-label="Alook: C++"')

    const cjkRes = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/%E5%8A%A0%E5%85%A5%E7%A4%BE%E5%8C%BA"),
      undefined,
      { cache: null },
    )
    expect(cjkRes.status).toBe(200)
    const cjkSvg = await cjkRes.text()
    const cjkByteLen = new TextEncoder().encode(cjkSvg).byteLength
    // cjk-fixture
    expect(cjkSvg).toContain('aria-label="Alook: 加入社区"')
    expect(cjkByteLen).toBeGreaterThan(cjkSvg.length)
    expect(cjkRes.headers.get("Content-Length")).toBe(String(cjkByteLen))

    // Strips ASCII controls, C1 controls (U+0085), and XML 1.0 illegal non-characters (U+FFFE/U+FFFF).
    const strippedRes = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/%00%1FAlook%7F%C2%85/%EF%BF%BEJoin%0Aus%EF%BF%BF"),
      undefined,
      { cache: null },
    )
    expect(strippedRes.status).toBe(200)
    const strippedSvg = await strippedRes.text()
    expect(strippedSvg).toContain('aria-label="Alook: Joinus"')
    expect(strippedSvg).not.toContain("\uFFFE")
    expect(strippedSvg).not.toContain("\uFFFF")
  })

  it("handles HEAD and If-None-Match (weak, comma-list, *, mismatch) across all 3 cache tiers", async () => {
    const mock = createMockCache()
    const tasks: Promise<unknown>[] = []
    const ctx = { waitUntil: (task: Promise<unknown>) => { tasks.push(task) } }
    const expectedEtag = computeBadgeEtag("Alook", "Docs")
    expect(computeBadgeEtag("Alook", "Docs")).not.toBe(computeBadgeEtag("AlookD", "ocs"))

    // 304 on cold miss with weak tag, comma-list, and wildcard "*" without populating cache.
    for (const inm of [`W/${expectedEtag}`, `"other", ${expectedEtag}`, "*"]) {
      const miss304 = await handleBadgeEdgeRequest(
        new Request("https://alook.ai/badge/Alook/Docs", { headers: { "If-None-Match": inm } }),
        ctx,
        { cache: mock.cache },
      )
      expect(miss304.status).toBe(304)
      expect(miss304.headers.get("Server-Timing")).toBe("badge-cache;desc=miss")
      expect(miss304.headers.get("ETag")).toBe(expectedEtag)
      expect(miss304.headers.get("CDN-Cache-Control")).toBe(
        "public, max-age=604800, stale-while-revalidate=86400",
      )
      expect(miss304.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin")
      expect(await miss304.text()).toBe("")
    }
    expect(mock.put).not.toHaveBeenCalled()

    // Non-matching If-None-Match falls through to 200; HEAD miss warms Tier-1 LRU + Tier-2 PoP cache.
    const headMiss = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/Docs", {
        method: "HEAD",
        headers: { "If-None-Match": '"stale-tag"' },
      }),
      ctx,
      { cache: mock.cache },
    )
    expect(headMiss.status).toBe(200)
    expect(headMiss.headers.get("Server-Timing")).toBe("badge-cache;desc=miss")
    expect(Number(headMiss.headers.get("Content-Length"))).toBeGreaterThan(100)
    expect(await headMiss.text()).toBe("")
    await Promise.all(tasks)
    expect(mock.put).toHaveBeenCalledTimes(1)

    // HEAD mem-hit & 304 mem-hit & mismatch 200 mem-hit.
    const headMemHit = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/Docs", {
        method: "HEAD",
        headers: { "If-None-Match": '"stale-tag"' },
      }),
      ctx,
      { cache: mock.cache },
    )
    expect(headMemHit.status).toBe(200)
    expect(headMemHit.headers.get("Server-Timing")).toBe("badge-cache;desc=mem-hit")
    expect(headMemHit.headers.get("Content-Length")).toBe(headMiss.headers.get("Content-Length"))
    expect(await headMemHit.text()).toBe("")

    const mem304 = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/Docs", {
        method: "HEAD",
        headers: { "If-None-Match": `"other", ${expectedEtag}` },
      }),
      ctx,
      { cache: mock.cache },
    )
    expect(mem304.status).toBe(304)
    expect(mem304.headers.get("Server-Timing")).toBe("badge-cache;desc=mem-hit")

    // Clear LRU to exercise edge-hit HEAD and edge-hit 304.
    clearBadgeEdgeMemoryCacheForTest()
    const headEdgeHit = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/Docs", { method: "HEAD" }),
      ctx,
      { cache: mock.cache },
    )
    expect(headEdgeHit.status).toBe(200)
    expect(headEdgeHit.headers.get("Server-Timing")).toBe("badge-cache;desc=edge-hit")
    expect(headEdgeHit.headers.get("Content-Length")).toBe(headMiss.headers.get("Content-Length"))
    expect(await headEdgeHit.text()).toBe("")

    const edge304 = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/Docs", {
        headers: { "If-None-Match": expectedEtag },
      }),
      ctx,
      { cache: mock.cache },
    )
    expect(edge304.status).toBe(304)
    expect(edge304.headers.get("Server-Timing")).toBe("badge-cache;desc=edge-hit")
  })

  it("bounds in-isolate LRU to MAX_HOT_BADGE_CACHE and promotes recently read entries", async () => {
    const store = new Map<string, CachedBadgeEntry>()
    for (let i = 0; i < MAX_HOT_BADGE_CACHE; i += 1) {
      const res = await handleBadgeEdgeRequest(
        new Request(`https://alook.ai/badge/Alook/item-${i}`),
        undefined,
        { cache: null, memoryCache: store },
      )
      expect(res.headers.get("Server-Timing")).toBe("badge-cache;desc=miss")
    }
    expect(store.size).toBe(MAX_HOT_BADGE_CACHE)

    // Promote item-0 so item-1 becomes the least recently used entry.
    const promoted = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/item-0"),
      undefined,
      { cache: null, memoryCache: store },
    )
    expect(promoted.headers.get("Server-Timing")).toBe("badge-cache;desc=mem-hit")

    // Inserting one more unique badge evicts item-1 while keeping item-0 hot.
    await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/item-overflow"),
      undefined,
      { cache: null, memoryCache: store },
    )
    expect(store.size).toBe(MAX_HOT_BADGE_CACHE)
    expect(store.has("l=Alook&r=item-0")).toBe(true)
    expect(store.has("l=Alook&r=item-1")).toBe(false)

    // Concurrent PoP hits for the same key refresh LRU without duplicating entries.
    const mock = createMockCache()
    mock.entries.set("https://alook.ai/__badge-edge-cache/v2?l=Alook&r=item-0", {
      bytes: new TextEncoder().encode("<svg/>"),
      status: 200,
      headers: [],
    })
    const raceStore = new Map<string, CachedBadgeEntry>()
    const [race1, race2] = await Promise.all([
      handleBadgeEdgeRequest(new Request("https://alook.ai/badge/Alook/item-0"), undefined, {
        cache: mock.cache,
        memoryCache: raceStore,
      }),
      handleBadgeEdgeRequest(new Request("https://alook.ai/badge/Alook/item-0"), undefined, {
        cache: mock.cache,
        memoryCache: raceStore,
      }),
    ])
    expect(race1.headers.get("Server-Timing")).toBe("badge-cache;desc=edge-hit")
    expect(race2.headers.get("Server-Timing")).toBe("badge-cache;desc=edge-hit")
    expect(raceStore.size).toBe(1)

    const noMem = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/item-0"),
      undefined,
      { cache: mock.cache, memoryCache: null },
    )
    expect(noMem.headers.get("Server-Timing")).toBe("badge-cache;desc=edge-hit")
  })

  it(
    "rejects invalid methods (405), deep/empty path segments (404), and oversized/malformed/illegal labels (400)",
    async () => {
      const post = await handleBadgeEdgeRequest(
        new Request("https://alook.ai/badge/Alook/Join", { method: "POST" }),
        undefined,
        { cache: null },
      )
      expect(post.status).toBe(405)
      expect(post.headers.get("Allow")).toBe("GET, HEAD")
      expect(post.headers.get("Cache-Control")).toBe("no-store")
      expect(post.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin")

      for (const path of ["/badge/a/b/c", "/badge/a/b/c/", "/badge//foo", "/badge/a//b", "/badge//"]) {
        const res = await handleBadgeEdgeRequest(
          new Request(`https://alook.ai${path}`),
          undefined,
          { cache: null },
        )
        expect(res.status).toBe(404)
        expect(res.headers.get("Cache-Control")).toBe("no-store")
        expect(res.headers.get("X-Robots-Tag")).toBe("noindex")
      }

      const over64Ascii = "a".repeat(65)
      const exact64Emoji = "🚀".repeat(64)
      const over64Emoji = "🚀".repeat(65)
      const overRawCap = "a".repeat(1025)
      const nulPaddedOverCap = `${"%00".repeat(342)}ok`

      const valid64 = await handleBadgeEdgeRequest(
        new Request(`https://alook.ai/badge/Alook/${encodeURIComponent(exact64Emoji)}`),
        undefined,
        { cache: null },
      )
      expect(valid64.status).toBe(200)

      const bad400Urls = [
        "https://alook.ai/badge/%E0%A4%A",
        "https://alook.ai/badge/Alook/%ZZ",
        "https://alook.ai/badge?left=%E0%A4%A",
        "https://alook.ai/badge?right=%ZZ",
        "https://alook.ai/badge?left=",
        "https://alook.ai/badge?right",
        "https://alook.ai/badge?left=%20%20",
        "https://alook.ai/badge/%20",
        "https://alook.ai/badge/%00%01/Join",
        "https://alook.ai/badge/%EF%BF%BE%EF%BF%BF",
        "https://alook.ai/badge/Alook/%C2%85",
        `https://alook.ai/badge/Alook/${over64Ascii}`,
        `https://alook.ai/badge/Alook/${encodeURIComponent(over64Emoji)}`,
        `https://alook.ai/badge/Alook/${overRawCap}`,
        `https://alook.ai/badge?right=${overRawCap}`,
        `https://alook.ai/badge/Alook/${nulPaddedOverCap}`,
      ]
      for (const badUrl of bad400Urls) {
        const res = await handleBadgeEdgeRequest(new Request(badUrl), undefined, { cache: null })
        expect(res.status, badUrl).toBe(400)
        expect(res.headers.get("Cache-Control")).toBe("no-store")
      }
    },
  )

  it("falls back cleanly to rendering when cache.match, hit.arrayBuffer, or cache.put rejects", async () => {
    const brokenCache = {
      match: vi.fn(async () => { throw new Error("cache read failed") }),
      put: vi.fn(async () => { throw new Error("cache write failed") }),
      delete: vi.fn(),
    } as unknown as Cache
    const tasks: Promise<unknown>[] = []
    const res = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/Resilient"),
      { waitUntil: (task: Promise<unknown>) => { tasks.push(task) } },
      { cache: brokenCache },
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("Server-Timing")).toBe("badge-cache;desc=miss")
    await expect(Promise.all(tasks)).resolves.toBeDefined()

    // Corrupted PoP cache stream rejecting arrayBuffer() falls through to fresh render instead of 500.
    const corruptHit = {
      headers: new Headers({ ETag: '"corrupt"' }),
      arrayBuffer: vi.fn(async () => { throw new Error("truncated stream") }),
      body: null,
    } as unknown as Response
    const corruptCache = {
      match: vi.fn(async () => corruptHit),
      put: vi.fn(async () => undefined),
      delete: vi.fn(),
    } as unknown as Cache
    const recovered = await handleBadgeEdgeRequest(
      new Request("https://alook.ai/badge/Alook/Recovered"),
      undefined,
      { cache: corruptCache, memoryCache: null },
    )
    expect(recovered.status).toBe(200)
    expect(recovered.headers.get("Server-Timing")).toBe("badge-cache;desc=miss")
    expect(await recovered.text()).toContain('aria-label="Alook: Recovered"')
  })
})
