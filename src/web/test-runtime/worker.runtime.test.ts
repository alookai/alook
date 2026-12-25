/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { signMediaEdgeUrl } from "@alook/shared/media-edge-token"
import { describe, expect, it, vi } from "vitest"

const runtimeEnv = env as unknown as CloudflareEnv
const worker = (exports as unknown as {
  default: { fetch(request: Request): Promise<Response> }
}).default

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
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await response.text()).toContain('data-community-shell="public"')
  })

  it("serves /c/invite/:token from /c/invite-shell with no-referrer and noindex headers", async () => {
    const response = await worker.fetch(new Request("https://alook.ai/c/invite/tok-123"))
    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(response.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await response.text()).toContain("invite-shell-fixture")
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

  it.each(["/unknown-page", "/c/not-a-real-route/deep", "/c/channels/server-1/channel-1/nested-child", "/og", "/c/invite"])(
    "returns true HTTP 404 with styled 404 HTML for unknown path %s",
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

  it("serves signed /media/v1/* objects with PoP cache-fill 206/HEAD HIT, 304, If-Range, and strict headers", async () => {
    const secret = runtimeEnv.MEDIA_SIGNING_SECRET!
    const r2Key = `attachments/sha256/${"c".repeat(64)}`
    const bytes = new Uint8Array(Array.from({ length: 64 }, (_, i) => i))
    await runtimeEnv.COMMUNITY_MEDIA!.put(r2Key, bytes, { httpMetadata: { contentType: "video/mp4" } })
    const signedPath = signMediaEdgeUrl({
      channelId: "ch-rt", attachmentId: "att-rt", kind: "file",
      r2Key, contentType: "video/mp4", size: bytes.byteLength, tier: "public",
    }, secret, Math.floor(Date.now() / 1000))!

    const full = await worker.fetch(new Request(`https://alook.ai${signedPath}`))
    expect(full.status).toBe(200)
    expect(full.headers.get("Cache-Control")).toMatch(/^private, max-age=\d+, immutable$/)
    expect(full.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(full.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes)
    const etag = full.headers.get("ETag")!

    // Wait for waitUntil cache fill, then delete R2 object so subsequent 206/HEAD/304/If-Range prove real PoP cache HIT!
    await vi.waitFor(async () => {
      const cached = await caches.default.match(new Request(`https://media-edge.internal/v1/${r2Key}`))
      expect(cached).toBeDefined()
      await cached?.body?.cancel()
    })
    await runtimeEnv.COMMUNITY_MEDIA!.delete(r2Key)

    const partial = await worker.fetch(
      new Request(`https://alook.ai${signedPath}`, { headers: { Range: "bytes=8-15", "If-Range": etag } }),
    )
    expect(partial.status).toBe(206)
    expect(partial.headers.get("Content-Range")).toBe("bytes 8-15/64")
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(bytes.slice(8, 16))

    const headHit = await worker.fetch(new Request(`https://alook.ai${signedPath}`, { method: "HEAD" }))
    expect(headHit.status).toBe(200)
    expect(headHit.headers.get("Content-Length")).toBe("64")

    const notMod = await worker.fetch(
      new Request(`https://alook.ai${signedPath}`, { headers: { Range: "bytes=8-15", "If-None-Match": etag } }),
    )
    expect(notMod.status).toBe(304)

    const mismatch = await worker.fetch(
      new Request(`https://alook.ai${signedPath}`, { headers: { Range: "bytes=8-15", "If-Range": '"stale"' } }),
    )
    expect(mismatch.status).toBe(200)
    expect((await mismatch.arrayBuffer()).byteLength).toBe(64)

    const forbidden = await worker.fetch(new Request(`https://alook.ai${signedPath.slice(0, -1)}X`))
    expect(forbidden.status).toBe(403)
    expect(forbidden.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect((await worker.fetch(new Request(`https://alook.ai${signedPath}`, { method: "POST" }))).status).toBe(405)
  })
})
