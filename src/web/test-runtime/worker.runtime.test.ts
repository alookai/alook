/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"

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
})
