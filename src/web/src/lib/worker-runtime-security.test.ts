import { describe, expect, it, vi } from "vitest"
import { createWebWorkerHandler, type WebWorkerEnv } from "./worker-runtime"

function makeAssets(pages: Record<string, string>) {
  return {
    fetch: vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
      const body = pages[url.pathname]
      if (body === undefined) return new Response("missing", { status: 404 })
      return new Response(body, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } })
    }),
  } as unknown as Fetcher
}

describe("thin edge Worker runtime", () => {
  const handler = createWebWorkerHandler()

  it("strips X-Alook-Internal before forwarding to BLOG_WORKER", async () => {
    let seenHeader: string | null = "uncalled"
    const blogFetch = vi.fn(async (request: Request) => {
      seenHeader = request.headers.get("X-Alook-Internal")
      return new Response("blog-ok", { status: 200 })
    })
    const env: WebWorkerEnv = {
      BLOG_WORKER: { fetch: blogFetch } as unknown as Fetcher,
    }
    const response = await handler.fetch!(
      new Request("https://alook.ai/blog/post", { headers: { "X-Alook-Internal": "1" } }),
      env,
      {} as ExecutionContext,
    )
    expect(response.status).toBe(200)
    expect(seenHeader).toBeNull()
  })

  it("redirects non-local HTTP requests to HTTPS 301 while allowing localhost HTTP", async () => {
    const assets = makeAssets({ "/404": "<main>404</main>" })
    const prod = await handler.fetch!(
      new Request("http://alook.ai/missing", { headers: { "x-forwarded-proto": "http" } }),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(prod.status).toBe(301)
    expect(prod.headers.get("Location")).toBe("https://alook.ai/missing")

    const local = await handler.fetch!(
      new Request("http://localhost:3000/missing", { headers: { "x-forwarded-proto": "http" } }),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(local.status).toBe(404)
  })

  it("serves /c/* SPA fallback only for valid application routes using extensionless ASSETS.fetch", async () => {
    const assets = makeAssets({
      "/c": '<main data-community-shell="public">shell</main>',
      "/c/invite-shell": "<main>invite</main>",
      "/demo": "<main>demo</main>",
      "/404": "<main>404</main>",
    })

    const channel = await handler.fetch!(
      new Request("https://alook.ai/c/channels/s1/c1", { headers: { "If-None-Match": '"old"' } }),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(channel.status).toBe(200)
    expect(channel.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(channel.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await channel.text()).toContain("shell")

    const invite = await handler.fetch!(
      new Request("https://alook.ai/c/invite/secret-token"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(invite.status).toBe(200)
    expect(invite.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(invite.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await invite.text()).toContain("invite")

    const demo = await handler.fetch!(
      new Request("https://alook.ai/c/demo"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(demo.status).toBe(200)
    expect(await demo.text()).toContain("demo")

    const bogus = await handler.fetch!(
      new Request("https://alook.ai/c/nonexistent/deep"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(bogus.status).toBe(404)
    expect(bogus.headers.get("Cache-Control")).toBe("no-store")
    expect(bogus.headers.get("X-Robots-Tag")).toBe("noindex")
    expect(await bogus.text()).toContain("404")

    const fetchedPaths = vi.mocked(assets.fetch).mock.calls.map(([req]) => new URL((req as Request).url).pathname)
    expect(fetchedPaths).toEqual(["/c", "/c/invite-shell", "/demo", "/404"])
    expect(fetchedPaths.every((p) => !p.endsWith(".html"))).toBe(true)
  })

  it("merges live BLOG_WORKER discovery into /sitemap.xml and /llms.txt and fails closed with 503", async () => {
    const manifest = {
      version: 1,
      posts: [{
        slug: "launch-post",
        title: "Launch Post",
        date: "2026-10-01",
        author: "Gus",
        excerpt: "Summary.",
      }],
    }
    const blogWorker = {
      fetch: vi.fn(),
      getDiscoveryManifest: vi.fn(async () => manifest),
    } as unknown as Fetcher

    const sitemap = await handler.fetch!(
      new Request("https://alook.ai/sitemap.xml"),
      { BLOG_WORKER: blogWorker, BLOG_DISCOVERY_REQUIRED: "true" },
      {} as ExecutionContext,
    )
    expect(sitemap.status).toBe(200)
    expect(sitemap.headers.get("Content-Type")).toBe("application/xml; charset=utf-8")
    expect(sitemap.headers.get("Cache-Control")).toBe("public, max-age=3600")
    expect(await sitemap.text()).toContain("https://alook.ai/blog/launch-post")

    const llms = await handler.fetch!(
      new Request("https://alook.ai/llms.txt"),
      { BLOG_WORKER: blogWorker, BLOG_DISCOVERY_REQUIRED: "true" },
      {} as ExecutionContext,
    )
    expect(llms.status).toBe(200)
    expect(llms.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
    expect(llms.headers.get("Cache-Control")).toBe("public, max-age=3600")
    expect(await llms.text()).toContain("[Launch Post](https://alook.ai/blog/launch-post)")

    const optional = await handler.fetch!(
      new Request("https://alook.ai/llms.txt"),
      { BLOG_DISCOVERY_REQUIRED: "false" },
      {} as ExecutionContext,
    )
    expect(optional.status).toBe(200)
    expect(await optional.text()).not.toContain("## Blog posts")

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const failed = await handler.fetch!(
        new Request("https://alook.ai/sitemap.xml"),
        { BLOG_DISCOVERY_REQUIRED: "true" },
        {} as ExecutionContext,
      )
      expect(failed.status).toBe(503)
      expect(failed.headers.get("Cache-Control")).toBe("no-store")
      expect(await failed.text()).not.toContain("<urlset")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("rejects non-GET/HEAD methods on non-blog paths with 405", async () => {
    const response = await handler.fetch!(
      new Request("https://alook.ai/c/me", { method: "POST" }),
      {},
      {} as ExecutionContext,
    )
    expect(response.status).toBe(405)
    expect(response.headers.get("Allow")).toBe("GET, HEAD")
  })
})
