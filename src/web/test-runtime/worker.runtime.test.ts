/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { mediaEdgeCacheNamespace, signMediaEdgeUrl } from "@alook/shared/media-edge"
import { beforeAll, describe, expect, it, vi } from "vitest"

type LocalSecretsStoreAdmin = {
  create(value: string): Promise<string>
  list(): Promise<Array<{ name: string; metadata?: { uuid?: string } }>>
  delete(id: string): Promise<void>
}
type LocalSecretsStoreBinding = SecretsStoreSecret & {
  "SecretsStoreSecret::admin_api"?: () => Promise<LocalSecretsStoreAdmin>
}

const runtimeEnv = env as unknown as CloudflareEnv & {
  MEDIA_SIGNING_SECRET_STORE?: LocalSecretsStoreBinding
}
const worker = (exports as unknown as {
  default: { fetch(request: Request): Promise<Response> }
}).default

async function seedMediaSecretStore(value: string): Promise<void> {
  const admin = await runtimeEnv.MEDIA_SIGNING_SECRET_STORE?.["SecretsStoreSecret::admin_api"]?.()
  if (!admin) throw new Error("Local Miniflare SecretsStoreSecret admin API unavailable")
  await admin.create(value)
}

async function clearMediaSecretStore(): Promise<void> {
  const admin = await runtimeEnv.MEDIA_SIGNING_SECRET_STORE?.["SecretsStoreSecret::admin_api"]?.()
  if (!admin) throw new Error("Local Miniflare SecretsStoreSecret admin API unavailable")
  const keys = await admin.list()
  const match = keys.find((key) => key.name === "PROD_MEDIA_SIGNING_SECRET")
  if (match?.metadata?.uuid) await admin.delete(match.metadata.uuid)
}

beforeAll(async () => {
  await seedMediaSecretStore(runtimeEnv.MEDIA_SIGNING_SECRET!)
})

describe("Web thin edge Worker workerd runtime", () => {
  it("exposes the static assets binding and serves extensionless HTML assets directly without redirects", async () => {
    const pricing = await runtimeEnv.ASSETS.fetch(new Request("https://alook.ai/pricing"))
    expect(pricing.status).toBe(200)
    expect(await pricing.text()).toContain("pricing-fixture")

    const trailingSlash = await runtimeEnv.ASSETS.fetch(new Request("https://alook.ai/pricing/", { redirect: "manual" }))
    expect(trailingSlash.status).toBe(307)
    expect(trailingSlash.headers.get("Location")).toBe("/pricing")
  })

  it("serves /c/* application routes with SPA fallback and private no-store headers", async () => {
    const response = await worker.fetch(new Request("https://alook.ai/c/channels/server-1/channel-1"))
    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(response.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(response.headers.get("Vary")).toBe("Accept-Language, Cookie")
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await response.text()).toContain('data-community-shell="public"')

    for (const pathname of ["/c", "/c/me", "/c/me/bots", "/c/me/machines"]) {
      const zhResponse = await worker.fetch(new Request(`https://alook.ai${pathname}`, {
        headers: { Cookie: "alook_locale=zh-CN", "Accept-Language": "en-US" },
      }))
      expect(zhResponse.status, pathname).toBe(200)
      expect(zhResponse.headers.get("Vary"), pathname).toBe("Accept-Language, Cookie")
      expect(zhResponse.headers.get("Cache-Control"), pathname).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      )
      expect(zhResponse.headers.get("X-Robots-Tag"), pathname).toBe("noindex, nofollow")
      const zhHtml = await zhResponse.text()
      expect(zhHtml, pathname).toContain('lang="zh-CN"')
      expect(zhHtml, pathname).toContain('data-alook-ssr-locale="zh-CN"')
      expect(zhHtml, pathname).toContain("Alook ZH Shell")
      expect(zhHtml, pathname).toContain("c-zh-fixture")
    }

    const blockedDirect = await worker.fetch(new Request("https://alook.ai/_locales/zh-CN/c"))
    expect(blockedDirect.status).toBe(404)
    expect(blockedDirect.headers.get("Cache-Control")).toBe("no-store")
    expect(blockedDirect.headers.get("X-Robots-Tag")).toBe("noindex")
  })

  it("serves /c/invite/:token from /c/invite-shell with locale negotiation, no-referrer, and noindex headers", async () => {
    const response = await worker.fetch(new Request("https://alook.ai/c/invite/tok-123"))
    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(response.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(response.headers.get("Vary")).toBe("Accept-Language, Cookie")
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await response.text()).toContain("invite-shell-fixture")

    const zhInvite = await worker.fetch(new Request("https://alook.ai/c/invite/tok-123", {
      headers: { Cookie: "alook_locale=zh-CN" },
    }))
    expect(zhInvite.status).toBe(200)
    expect(zhInvite.headers.get("Vary")).toBe("Accept-Language, Cookie")
    expect(zhInvite.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(zhInvite.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await zhInvite.text()).toContain("invite-shell-zh-fixture")
  })

  it("serves /d/:token from /d with no-referrer and noindex headers", async () => {
    const response = await worker.fetch(new Request(`https://alook.ai/d/${"A".repeat(43)}`))
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await response.text()).toContain("dashboard-shell-fixture")
  })

  it.each(["/c/demo", "/c/demo/"])("rewrites %s to /demo with private no-store and noindex headers", async (pathname) => {
    const response = await worker.fetch(new Request(`https://alook.ai${pathname}`))
    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(response.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await response.text()).toContain("demo-fixture")
  })

  it.each(["/blog", "/blog/why-we-built-alook", "/og/blog/why-we-built-alook", "/usecases", "/tutorials/codex"])(
    "proxies %s to BLOG_WORKER",
    async (pathname) => {
      const response = await worker.fetch(new Request(`https://alook.ai${pathname}`))
      expect(response.status).toBe(200)
      expect(response.headers.get("x-blog-worker")).toBe("stub")
      expect(await response.text()).toBe(`blog-worker:${pathname}`)
    },
  )

  it("dynamically merges BLOG_WORKER posts into /sitemap.xml and /llms.txt", async () => {
    const sitemap = await worker.fetch(new Request("https://alook.ai/sitemap.xml"))
    expect(sitemap.status).toBe(200)
    expect(sitemap.headers.get("Content-Type")).toBe("application/xml; charset=utf-8")
    expect(sitemap.headers.get("Cache-Control")).toBe("public, max-age=3600")
    const sitemapXml = await sitemap.text()
    expect(sitemapXml).toContain("https://alook.ai/blog/why-we-built-alook")
    expect(sitemapXml).toContain("https://alook.ai/changelog")

    const llms = await worker.fetch(new Request("https://alook.ai/llms.txt"))
    expect(llms.status).toBe(200)
    expect(llms.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
    expect(llms.headers.get("Cache-Control")).toBe("public, max-age=3600")
    const llmsTxt = await llms.text()
    expect(llmsTxt).toContain("# Alook")
    expect(llmsTxt).toContain("[Why We Built Alook](https://alook.ai/blog/why-we-built-alook)")
  })

  it.each([
    ["/en/pricing", "https://alook.ai/pricing"],
    ["/zh-CN/pricing?utm_source=qa", "https://alook.ai/zh-cn/pricing?utm_source=qa"],
    ["/zh-cn/blog", "https://alook.ai/blog"],
    ["/ja/tools/agents-md-generator", "https://alook.ai/tools/agents-md-generator"],
  ])("redirects %s via single-hop 301 to %s in workerd", async (pathname, expectedLocation) => {
    const response = await worker.fetch(new Request(`https://alook.ai${pathname}`, { redirect: "manual" }))
    expect(response.status).toBe(301)
    expect(response.headers.get("Location")).toBe(expectedLocation)
  })

  it.each([
    "/unknown-page",
    "/c/not-a-real-route/deep",
    "/c/channels/server-1/channel-1/nested-child",
    "/og",
    "/c/invite",
    "/zh-cn/c/me",
    "/ja/sign-in",
    "/en/no-such-page",
    "/zh-cn/no-such-page",
  ])(
    "returns true HTTP 404 with styled 404 HTML for unknown or disallowed localized path %s",
    async (pathname) => {
      const response = await worker.fetch(new Request(`https://alook.ai${pathname}`))
      expect(response.status).toBe(404)
      expect(response.headers.get("Cache-Control")).toBe("no-store")
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex")
      expect(await response.text()).toContain("not-found-fixture")

      const head = await worker.fetch(new Request(`https://alook.ai${pathname}`, { method: "HEAD" }))
      expect(head.status).toBe(404)
      expect(await head.text()).toBe("")
    },
  )

  it("redirects non-local HTTP requests to HTTPS with 301", async () => {
    const response = await worker.fetch(new Request("http://alook.ai/unknown", {
      redirect: "manual",
      headers: { "x-forwarded-proto": "http" },
    }))
    expect(response.status).toBe(301)
    expect(response.headers.get("Location")).toBe("https://alook.ai/unknown")
  })

  it("rejects unconfigured /api/* requests with 404 on GET and 405 on POST", async () => {
    const getRes = await worker.fetch(new Request("http://localhost:3000/api/health"))
    expect(getRes.status).toBe(404)

    const postRes = await worker.fetch(new Request("http://localhost:3000/api/health", { method: "POST" }))
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get("Allow")).toBe("GET, HEAD")
  })

  it("blocks direct external requests to /__media-edge-cache paths with 404 no-store", async () => {
    const secret = runtimeEnv.MEDIA_SIGNING_SECRET!
    const r2Key = `attachments/sha256/${"c".repeat(64)}`
    const cacheUrl = `https://alook.ai/__media-edge-cache/v1/${mediaEdgeCacheNamespace(secret)}/${r2Key}`
    for (const blockedUrl of ["https://alook.ai/__media-edge-cache", cacheUrl]) {
      const blocked = await worker.fetch(new Request(blockedUrl))
      expect(blocked.status).toBe(404)
      expect(blocked.headers.get("Cache-Control")).toBe("no-store")
    }
  })

  it("serves /media/v1/* via same-zone 7d PoP cache HIT for 206 Range, HEAD, 304, and If-Range", async () => {
    const secret = runtimeEnv.MEDIA_SIGNING_SECRET!
    const r2Key = `attachments/sha256/${"c".repeat(64)}`
    const bytes = new Uint8Array(Array.from({ length: 64 }, (_, i) => i))
    await runtimeEnv.COMMUNITY_MEDIA!.put(r2Key, bytes, { httpMetadata: { contentType: "video/mp4" } })
    const cacheUrl = `https://alook.ai/__media-edge-cache/v1/${mediaEdgeCacheNamespace(secret)}/${r2Key}`

    const nowSec = Math.floor(Date.now() / 1000)
    const fetchEdge = (p: string, init?: RequestInit) => worker.fetch(new Request(`https://alook.ai${p}`, init))
    const signedPath = signMediaEdgeUrl({
      channelId: "ch-rt", attachmentId: "att-rt", kind: "file",
      r2Key, contentType: "video/mp4", size: bytes.byteLength, tier: "public",
    }, secret, nowSec)!
    const full = await fetchEdge(signedPath)
    expect(full.status).toBe(200)
    expect(full.headers.get("Server-Timing")).toBe("edge-cache;desc=miss")
    expect(full.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(full.headers.get("Cache-Control")).toMatch(/^private, max-age=\d+, immutable$/)
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes)
    const etag = full.headers.get("ETag")!

    await vi.waitFor(async () => {
      const defaultCache = (caches as CacheStorage & { default: Cache }).default
      const cached = await defaultCache.match(new Request(cacheUrl))
      expect(cached?.headers.get("Cache-Control")).toBe("public, max-age=604800, immutable")
      await cached?.body?.cancel()
    })
    await runtimeEnv.COMMUNITY_MEDIA!.delete(r2Key)

    const hitCases = [
      [{ headers: { Range: "bytes=8-15", "If-Range": etag } }, 206, 8, "bytes 8-15/64"],
      [{ method: "HEAD" }, 200, 0, null],
      [{ headers: { Range: "bytes=8-15", "If-None-Match": etag } }, 304, 0, null],
      [{ headers: { Range: "bytes=8-15", "If-Range": '"stale"' } }, 200, 64, null],
    ] as const
    for (const [init, status, expectedLen, expectedRange] of hitCases) {
      const res = await fetchEdge(signedPath, init)
      expect(res.status).toBe(status)
      expect(res.headers.get("Server-Timing")).toBe("edge-cache;desc=hit")
      expect(res.headers.get("Content-Range")).toBe(expectedRange)
      expect((await res.arrayBuffer()).byteLength).toBe(expectedLen)
    }
  })

  it("resolves size=0 Range via R2.head() on /media/v1/*", async () => {
    const secret = runtimeEnv.MEDIA_SIGNING_SECRET!
    const zeroKey = `attachments/sha256/${"d".repeat(64)}`
    const bytes = new Uint8Array(Array.from({ length: 64 }, (_, i) => i))
    await runtimeEnv.COMMUNITY_MEDIA!.put(zeroKey, bytes, { httpMetadata: { contentType: "video/mp4" } })
    const zeroSigned = signMediaEdgeUrl(
      { channelId: "ch-rt", attachmentId: "att-0", kind: "file", r2Key: zeroKey, contentType: "video/mp4", size: 0, tier: "public" },
      secret,
      Math.floor(Date.now() / 1000),
    )!
    const zeroRange = await worker.fetch(new Request(`https://alook.ai${zeroSigned}`, { headers: { Range: "bytes=0-7" } }))
    expect(zeroRange.status).toBe(206)
    expect(zeroRange.headers.get("Content-Range")).toBe("bytes 0-7/64")
    await zeroRange.body?.cancel()
  })

  it("rejects tampered 403 and non-GET 405 on /media/v1/*", async () => {
    const secret = runtimeEnv.MEDIA_SIGNING_SECRET!
    const signed = signMediaEdgeUrl(
      {
        channelId: "ch-rt",
        attachmentId: "att-0",
        kind: "file",
        r2Key: `attachments/sha256/${"e".repeat(64)}`,
        contentType: "video/mp4",
        size: 64,
        tier: "public",
      },
      secret,
      Math.floor(Date.now() / 1000),
    )!
    const tampered = `${signed.slice(0, -10)}${signed.at(-10) === "A" ? "B" : "A"}${signed.slice(-9)}`
    const forbidden = await worker.fetch(new Request(`https://alook.ai${tampered}`))
    expect(forbidden.status).toBe(403)
    expect(forbidden.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect((await worker.fetch(new Request(`https://alook.ai${signed}`, { method: "POST" }))).status).toBe(405)
  })

  it("blocks direct external requests to /__badge-edge-cache paths with 404 no-store", async () => {
    for (const blockedUrl of [
      "https://alook.ai/__badge-edge-cache",
      "https://alook.ai/__badge-edge-cache/v2?l=Alook&r=Join%20us",
    ]) {
      const blocked = await worker.fetch(new Request(blockedUrl))
      expect(blocked.status).toBe(404)
      expect(blocked.headers.get("Cache-Control")).toBe("no-store")
    }
  })

  it("serves /badge SVG with canonical PoP cache, in-isolate LRU, 304, HEAD, and 400/404/405 in workerd", async () => {
    const first = await worker.fetch(new Request("https://alook.ai/badge/Alook/Join%20us"))
    expect(first.status).toBe(200)
    expect(first.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8")
    expect(first.headers.get("Server-Timing")).toBe("badge-cache;desc=miss")
    expect(first.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin")
    expect(first.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
    )
    expect(first.headers.get("CDN-Cache-Control")).toBe(
      "public, max-age=604800, stale-while-revalidate=86400",
    )
    const svg = await first.text()
    expect(svg).toContain('aria-label="Alook: Join us"')
    expect(svg).toContain('<image x="5" y="3" width="14" height="14" href="data:image/png;base64,')
    const etag = first.headers.get("ETag")!
    expect(etag).toMatch(/^"v2-[0-9a-f]{16}"$/)

    const cacheUrl = "https://alook.ai/__badge-edge-cache/v2?l=Alook&r=Join%20us"
    await vi.waitFor(async () => {
      const defaultCache = (caches as CacheStorage & { default: Cache }).default
      const cached = await defaultCache.match(new Request(cacheUrl))
      expect(cached?.status).toBe(200)
      expect(cached?.headers.get("ETag")).toBe(etag)
      expect(cached?.headers.get("CDN-Cache-Control")).toBe(
        "public, max-age=604800, stale-while-revalidate=86400",
      )
      await cached?.body?.cancel()
    })

    const aliasHit = await worker.fetch(new Request("https://alook.ai/badge?utm=readme"))
    expect(aliasHit.status).toBe(200)
    expect(aliasHit.headers.get("Server-Timing")).toBe("badge-cache;desc=mem-hit")
    expect(aliasHit.headers.get("ETag")).toBe(etag)
    expect(await aliasHit.text()).toBe(svg)

    const notMod = await worker.fetch(
      new Request("https://alook.ai/badge/Join%20us", { headers: { "If-None-Match": etag } }),
    )
    expect(notMod.status).toBe(304)
    expect(notMod.headers.get("Server-Timing")).toBe("badge-cache;desc=mem-hit")
    expect(await notMod.text()).toBe("")

    const headRes = await worker.fetch(
      new Request("https://alook.ai/badge", { method: "HEAD" }),
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("Content-Length")).toBe(first.headers.get("Content-Length"))
    expect(await headRes.text()).toBe("")

    expect((await worker.fetch(new Request("https://alook.ai/badge/a/b/c"))).status).toBe(404)
    expect((await worker.fetch(new Request("https://alook.ai/badge/%ZZ"))).status).toBe(400)
    expect((await worker.fetch(new Request("https://alook.ai/badge", { method: "POST" }))).status).toBe(405)
  })

  it("fails closed with 503 no-store on /media/v1/* when MEDIA_SIGNING_SECRET_STORE is unseeded while keeping /c alive", async () => {
    const secret = runtimeEnv.MEDIA_SIGNING_SECRET!
    const signed = signMediaEdgeUrl(
      {
        channelId: "ch-rt",
        attachmentId: "att-fc",
        kind: "file",
        r2Key: `attachments/sha256/${"f".repeat(64)}`,
        contentType: "video/mp4",
        size: 64,
        tier: "public",
      },
      secret,
      Math.floor(Date.now() / 1000),
    )!
    await clearMediaSecretStore()
    try {
      const htmlRes = await worker.fetch(new Request("https://alook.ai/c"))
      expect(htmlRes.status).toBe(200)

      const mediaRes = await worker.fetch(new Request(`https://alook.ai${signed}`))
      expect(mediaRes.status).toBe(503)
      expect(mediaRes.headers.get("Cache-Control")).toBe("no-store")
      const body = await mediaRes.text()
      expect(body).toBe("Service Unavailable\n")
      expect(body).not.toContain(secret)
      expect(body).not.toContain("2058cd966d2745b99f5473c12b4b587b")

      const headRes = await worker.fetch(new Request(`https://alook.ai${signed}`, { method: "HEAD" }))
      expect(headRes.status).toBe(503)
      expect(headRes.headers.get("Cache-Control")).toBe("no-store")
      expect(await headRes.text()).toBe("")
    } finally {
      await seedMediaSecretStore(secret)
    }
  })

  it("sets X-Robots-Tag: noindex, nofollow on staging.alook.ai responses while leaving alook.ai public routes untouched", async () => {
    for (const pathname of ["/", "/pricing", "/sitemap.xml", "/llms.txt", "/blog/why-we-built-alook"]) {
      const stagingRes = await worker.fetch(new Request(`https://staging.alook.ai${pathname}`))
      expect(stagingRes.status, `staging ${pathname}`).toBe(200)
      expect(stagingRes.headers.get("X-Robots-Tag"), `staging ${pathname}`).toBe("noindex, nofollow")
      await stagingRes.body?.cancel()

      const prodRes = await worker.fetch(new Request(`https://alook.ai${pathname}`))
      expect(prodRes.status, `prod ${pathname}`).toBe(200)
      expect(prodRes.headers.get("X-Robots-Tag"), `prod ${pathname}`).toBeNull()
      await prodRes.body?.cancel()
    }

    const stagingHead = await worker.fetch(new Request("https://staging.alook.ai/pricing", { method: "HEAD" }))
    expect(stagingHead.status).toBe(200)
    expect(stagingHead.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await stagingHead.text()).toBe("")

    const stagingBadge = await worker.fetch(new Request("https://staging.alook.ai/badge/Alook/Join%20us"))
    expect(stagingBadge.status).toBe(200)
    expect(stagingBadge.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    const badgeEtag = stagingBadge.headers.get("ETag")!
    await stagingBadge.body?.cancel()

    const stagingBadgeNotMod = await worker.fetch(
      new Request("https://staging.alook.ai/badge/Alook/Join%20us", {
        headers: { "If-None-Match": badgeEtag },
      }),
    )
    expect(stagingBadgeNotMod.status).toBe(304)
    expect(stagingBadgeNotMod.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await stagingBadgeNotMod.text()).toBe("")

    const stagingNotFound = await worker.fetch(new Request("https://staging.alook.ai/unknown-page"))
    expect(stagingNotFound.status).toBe(404)
    expect(stagingNotFound.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    await stagingNotFound.body?.cancel()

    const stagingRedirect = await worker.fetch(new Request("http://staging.alook.ai/pricing", {
      redirect: "manual",
      headers: { "x-forwarded-proto": "http" },
    }))
    expect(stagingRedirect.status).toBe(301)
    expect(stagingRedirect.headers.get("Location")).toBe("https://staging.alook.ai/pricing")
    expect(stagingRedirect.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
  })
})
