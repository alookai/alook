/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import type { BlogDiscoveryManifestV1 } from "@/lib/blog-discovery-manifest"

const runtimeEnv = env as unknown as BlogCloudflareEnv
const worker = (exports as unknown as {
  default: {
    fetch(request: Request): Promise<Response>
    getDiscoveryManifest(): Promise<BlogDiscoveryManifestV1>
  }
}).default

const SECURITY_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Content-Security-Policy": "frame-ancestors 'self'",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Permissions-Policy": "camera=(), geolocation=(), payment=(), usb=()",
}

function expectSecurityHeaders(response: Response): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value)
  }
}

describe("Blog standalone Worker workerd runtime", () => {
  it("serves public HTML documents from ASSETS with edge cache headers, security headers, and empty HEAD bodies", async () => {
    for (const [pathname, marker] of [
      ["/blog", "blog-index-fixture"],
      ["/blog/why-we-built-alook", "blog-post-fixture"],
      ["/tutorials", "tutorials-index-fixture"],
      ["/tutorials/codex-and-claude-code", "tutorial-detail-fixture"],
      ["/usecases", "usecases-index-fixture"],
      ["/usecases/ask-teammates-seo-bot", "usecase-detail-fixture"],
    ] as const) {
      const getRes = await worker.fetch(new Request(`https://alook.ai${pathname}`))
      expect(getRes.status, pathname).toBe(200)
      expect(getRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
      expect(getRes.headers.get("Cache-Control")).toBe("public, max-age=60, s-maxage=3600, stale-while-revalidate=86400")
      expect(getRes.headers.get("Vary")).toBe("Accept-Encoding")
      expect(await getRes.text()).toContain(marker)
      expectSecurityHeaders(getRes)

      const headRes = await worker.fetch(new Request(`https://alook.ai${pathname}`, { method: "HEAD" }))
      expect(headRes.status, `HEAD ${pathname}`).toBe(200)
      expect(await headRes.text()).toBe("")
      expectSecurityHeaders(headRes)
    }
  })

  it("enforces 410 Gone before 308, denies /internal/*, serves 301 redirects with query preservation, and returns 405 on POST", async () => {
    for (const path of ["/blog/ai-team-vs-ai-tools", "/blog/ai-team-vs-ai-tools/", "/blog/ai-team-vs-ai-tools/?utm_source=x"]) {
      const res = await worker.fetch(new Request(`https://alook.ai${path}`, { redirect: "manual" }))
      expect(res.status, path).toBe(410)
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex")
      expect(res.headers.get("Location")).toBeNull()
      expectSecurityHeaders(res)
    }

    const internal = await worker.fetch(new Request("https://alook.ai/internal/blog-discovery"))
    expect(internal.status).toBe(404)
    expectSecurityHeaders(internal)

    const redirect = await worker.fetch(new Request("https://alook.ai/guides/?ref=docs", { redirect: "manual" }))
    expect(redirect.status).toBe(301)
    expect(redirect.headers.get("Location")).toBe("/blog/prevent-coding-agents-duplicating-work?ref=docs")
    expectSecurityHeaders(redirect)

    const trailing = await worker.fetch(new Request("https://alook.ai/blog/?utm_source=social", { redirect: "manual" }))
    expect(trailing.status).toBe(308)
    expect(trailing.headers.get("Location")).toBe("/blog?utm_source=social")
    expectSecurityHeaders(trailing)

    const post = await worker.fetch(new Request("https://alook.ai/blog", { method: "POST" }))
    expect(post.status).toBe(405)
    expect(post.headers.get("Allow")).toBe("GET, HEAD")
    expectSecurityHeaders(post)
  })

  it("sets explicit image/png on extensionless OG/Twitter PNGs and serves unhashed index aliases", async () => {
    for (const pathname of [
      "/og/blog/why-we-built-alook",
      "/blog/opengraph-image-fixture",
      "/blog/opengraph-image",
      "/blog/twitter-image-fixture",
      "/blog/twitter-image",
    ]) {
      const getRes = await worker.fetch(new Request(`https://alook.ai${pathname}`))
      expect(getRes.status, pathname).toBe(200)
      expect(getRes.headers.get("Content-Type"), pathname).toBe("image/png")
      const bytes = new Uint8Array(await getRes.arrayBuffer())
      expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
      expectSecurityHeaders(getRes)

      const headRes = await worker.fetch(new Request(`https://alook.ai${pathname}`, { method: "HEAD" }))
      expect(headRes.status, `HEAD ${pathname}`).toBe(200)
      expect(headRes.headers.get("Content-Type")).toBe("image/png")
      expect((await headRes.arrayBuffer()).byteLength).toBe(0)
      expectSecurityHeaders(headRes)
    }

    const missingOg = await worker.fetch(new Request("https://alook.ai/og/blog/nonexistent"))
    expect(missingOg.status).toBe(404)
    expect(missingOg.headers.get("X-Robots-Tag")).toBe("noindex")
    expectSecurityHeaders(missingOg)
  })

  it("serves /blog/feed.xml as application/rss+xml, RSC .txt payloads, immutable chunks, scoped .md headers, and 404.html", async () => {
    const feed = await worker.fetch(new Request("https://alook.ai/blog/feed.xml"))
    expect(feed.status).toBe(200)
    expect(feed.headers.get("Content-Type")).toBe("application/rss+xml")
    expect(await feed.text()).toContain("<rss")
    expectSecurityHeaders(feed)

    const rsc = await worker.fetch(new Request("https://alook.ai/blog/why-we-built-alook.txt?_rsc=abc", {
      headers: { RSC: "1" },
    }))
    expect(rsc.status).toBe(200)
    expect(rsc.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS")
    expect(await rsc.text()).toContain("rsc-payload-fixture")
    expectSecurityHeaders(rsc)

    const chunk = await worker.fetch(new Request("https://alook.ai/blog-static/_next/static/chunks/app.js"))
    expect(chunk.status).toBe(200)
    expect(chunk.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
    expectSecurityHeaders(chunk)

    const topMd = await worker.fetch(new Request("https://alook.ai/blog/why-we-built-alook.md"))
    expect(topMd.status).toBe(200)
    expect(topMd.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
    expect(topMd.headers.get("X-Robots-Tag")).toBe("noindex")
    expect(topMd.headers.get("Link")).toBe('<https://alook.ai/blog/why-we-built-alook>; rel="canonical"')
    expectSecurityHeaders(topMd)

    const nestedMd = await worker.fetch(new Request("https://alook.ai/blog/claude-code-memory/test-record.md"))
    expect(nestedMd.status).toBe(200)
    expect(nestedMd.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
    expect(nestedMd.headers.get("X-Robots-Tag")).toBeNull()
    expect(nestedMd.headers.get("Link")).toBeNull()
    expectSecurityHeaders(nestedMd)

    const notFound = await worker.fetch(new Request("https://alook.ai/blog/does-not-exist"))
    expect(notFound.status).toBe(404)
    expect(notFound.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(notFound.headers.get("X-Robots-Tag")).toBe("noindex")
    expect(await notFound.text()).toContain("blog-404-fixture")
    expectSecurityHeaders(notFound)
  })

  it("exposes getDiscoveryManifest() over WorkerEntrypoint RPC and excludes .assetsignore files from ASSETS", async () => {
    const manifest = await worker.getDiscoveryManifest()
    expect(manifest.version).toBe(1)
    expect(manifest.posts.map((post) => post.slug)).toEqual(["why-we-built-alook"])

    const ignoredInternal = await runtimeEnv.ASSETS.fetch(new Request("https://alook.ai/_internal/secret.txt"))
    expect(ignoredInternal.status).toBe(404)

    const ignoredBuildId = await runtimeEnv.ASSETS.fetch(new Request("https://alook.ai/BUILD_ID"))
    expect(ignoredBuildId.status).toBe(404)
  })
})
