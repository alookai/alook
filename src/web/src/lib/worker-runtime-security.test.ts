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

    const expectBaselineSecurity = (response: Response, referrerPolicy = "strict-origin-when-cross-origin") => {
      expect(response.headers.get("Strict-Transport-Security")).toBe("max-age=31536000")
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff")
      expect(response.headers.get("X-Frame-Options")).toBe("SAMEORIGIN")
      expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'self'")
      expect(response.headers.get("Referrer-Policy")).toBe(referrerPolicy)
      expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin-allow-popups")
      expect(response.headers.get("Permissions-Policy")).toBe("camera=(), geolocation=(), payment=(), usb=()")
    }

    const channel = await handler.fetch!(
      new Request("https://alook.ai/c/channels/s1/c1", { headers: { "If-None-Match": '"old"' } }),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(channel.status).toBe(200)
    expectBaselineSecurity(channel)
    expect(channel.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(channel.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await channel.text()).toContain("shell")

    const invite = await handler.fetch!(
      new Request("https://alook.ai/c/invite/secret-token"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(invite.status).toBe(200)
    expectBaselineSecurity(invite, "no-referrer")
    expect(invite.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await invite.text()).toContain("invite")

    const demo = await handler.fetch!(
      new Request("https://alook.ai/c/demo"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(demo.status).toBe(200)
    expectBaselineSecurity(demo)
    expect(demo.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(demo.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await demo.text()).toContain("demo")

    const demoSlash = await handler.fetch!(
      new Request("https://alook.ai/c/demo/"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(demoSlash.status).toBe(200)
    expectBaselineSecurity(demoSlash)
    expect(demoSlash.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(demoSlash.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await demoSlash.text()).toContain("demo")

    const bogus = await handler.fetch!(
      new Request("https://alook.ai/c/nonexistent/deep"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(bogus.status).toBe(404)
    expectBaselineSecurity(bogus)
    expect(bogus.headers.get("Cache-Control")).toBe("no-store")
    expect(bogus.headers.get("X-Robots-Tag")).toBe("noindex")
    expect(await bogus.text()).toContain("404")

    const fetchedPaths = vi.mocked(assets.fetch).mock.calls.map(([req]) => new URL((req as Request).url).pathname)
    expect(fetchedPaths).toEqual(["/c", "/c/invite-shell", "/demo", "/demo", "/404"])
    expect(fetchedPaths.every((p) => !p.endsWith(".html"))).toBe(true)
  })

  it.each([
    "/c/invite/..%2F..%2Fservers%2Fs1%2Finvites%23?autojoin=1",
    "/c/invite/foo%2Fbar",
    "/c/invite/foo%5Cbar",
    "/c/invite/bad.token",
    "/c/invite/short",
    `/c/invite/${"a".repeat(65)}`,
  ])("returns 404 without serving invite-shell for invalid or traversal invite path %s", async (path) => {
    const assets = makeAssets({
      "/c/invite-shell": "<main>invite</main>",
      "/404": "<main>404</main>",
    })
    const response = await handler.fetch!(
      new Request(`https://alook.ai${path}`),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(response.status).toBe(404)
    const fetchedPaths = vi.mocked(assets.fetch).mock.calls.map(([req]) => new URL((req as Request).url).pathname)
    expect(fetchedPaths).toEqual(["/404"])
  })

  it("serves /d/:token from /d with private no-store, no-referrer, and noindex headers and 404s invalid paths", async () => {
    const assets = makeAssets({ "/d": "<main>dashboard</main>", "/404": "<main>404</main>" })
    const ok = await handler.fetch!(
      new Request(`https://alook.ai/d/${"A".repeat(43)}`),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(ok.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(ok.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await ok.text()).toContain("dashboard")

    for (const badPath of ["/d/short", `/d/${"a".repeat(42)}`, `/d/${"a".repeat(44)}`, "/d/bad.token", "/d/foo%2Fbar"]) {
      const bad = await handler.fetch!(new Request(`https://alook.ai${badPath}`), { ASSETS: assets }, {} as ExecutionContext)
      expect(bad.status).toBe(404)
    }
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

  it("proxies local /api/*, /p/*, /auth/native/*, /c/preview/* and WebSocket upgrades to DEV_API_URL", async () => {
    const seen: Array<{
      url: string
      method: string
      body: string
      upgrade: string | null
      internal: string | null
      forwardedHost: string | null
      forwardedProto: string | null
      redirect: RequestRedirect
    }> = []
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const req = input as Request
      seen.push({
        url: req.url,
        method: req.method,
        body: req.method === "GET" || req.method === "HEAD" ? "" : await req.text(),
        upgrade: req.headers.get("Upgrade"),
        internal: req.headers.get("X-Alook-Internal"),
        forwardedHost: req.headers.get("X-Forwarded-Host"),
        forwardedProto: req.headers.get("X-Forwarded-Proto"),
        redirect: req.redirect,
      })
      return new Response("api-proxied", { status: 200 })
    })
    const env: WebWorkerEnv = { DEV_API_URL: "http://localhost:15214" }

    try {
      const getRes = await handler.fetch!(
        new Request("http://localhost:3000/api/health?check=1", { headers: { "X-Alook-Internal": "1" } }),
        env,
        {} as ExecutionContext,
      )
      expect(getRes.status).toBe(200)
      expect(await getRes.text()).toBe("api-proxied")

      const postRes = await handler.fetch!(
        new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "local@example.test" }),
        }),
        env,
        {} as ExecutionContext,
      )
      expect(postRes.status).toBe(200)

      const putRes = await handler.fetch!(
        new Request("http://localhost:3000/api/community/users/me/profile", {
          method: "PUT",
          body: '{"name":"Livia"}',
        }),
        env,
        {} as ExecutionContext,
      )
      expect(putRes.status).toBe(200)

      const deleteRes = await handler.fetch!(
        new Request("http://localhost:3000/api/community/messages/m1", { method: "DELETE" }),
        env,
        {} as ExecutionContext,
      )
      expect(deleteRes.status).toBe(200)

      const wsRes = await handler.fetch!(
        new Request("http://localhost:3000/api/ws/user?token=abc", {
          headers: { Upgrade: "websocket", Connection: "Upgrade" },
        }),
        env,
        {} as ExecutionContext,
      )
      expect(wsRes.status).toBe(200)

      for (const path of ["/p/share-token", "/auth/native/callback?code=1", "/c/preview/demo"]) {
        const subRes = await handler.fetch!(
          new Request(`http://app.localhost:3000${path}`),
          env,
          {} as ExecutionContext,
        )
        expect(subRes.status).toBe(200)
      }

      expect(seen).toEqual([
        {
          url: "http://localhost:15214/api/health?check=1",
          method: "GET",
          body: "",
          upgrade: null,
          internal: null,
          forwardedHost: "localhost:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
        {
          url: "http://localhost:15214/api/auth/sign-in/email",
          method: "POST",
          body: JSON.stringify({ email: "local@example.test" }),
          upgrade: null,
          internal: null,
          forwardedHost: "127.0.0.1:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
        {
          url: "http://localhost:15214/api/community/users/me/profile",
          method: "PUT",
          body: '{"name":"Livia"}',
          upgrade: null,
          internal: null,
          forwardedHost: "localhost:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
        {
          url: "http://localhost:15214/api/community/messages/m1",
          method: "DELETE",
          body: "",
          upgrade: null,
          internal: null,
          forwardedHost: "localhost:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
        {
          url: "http://localhost:15214/api/ws/user?token=abc",
          method: "GET",
          body: "",
          upgrade: "websocket",
          internal: null,
          forwardedHost: "localhost:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
        {
          url: "http://localhost:15214/p/share-token",
          method: "GET",
          body: "",
          upgrade: null,
          internal: null,
          forwardedHost: "app.localhost:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
        {
          url: "http://localhost:15214/auth/native/callback?code=1",
          method: "GET",
          body: "",
          upgrade: null,
          internal: null,
          forwardedHost: "app.localhost:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
        {
          url: "http://localhost:15214/c/preview/demo",
          method: "GET",
          body: "",
          upgrade: null,
          internal: null,
          forwardedHost: "app.localhost:3000",
          forwardedProto: "http",
          redirect: "manual",
        },
      ])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("never proxies DEV_API_URL on non-local hosts and preserves 404/405 when DEV_API_URL is absent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const assets = makeAssets({ "/404": "<main>404</main>" })
    try {
      const prodGet = await handler.fetch!(
        new Request("https://alook.ai/api/health"),
        { ASSETS: assets, DEV_API_URL: "http://localhost:15214" },
        {} as ExecutionContext,
      )
      expect(prodGet.status).toBe(404)

      const prodPost = await handler.fetch!(
        new Request("https://alook.ai/api/auth/sign-in/email", { method: "POST" }),
        { ASSETS: assets, DEV_API_URL: "http://localhost:15214" },
        {} as ExecutionContext,
      )
      expect(prodPost.status).toBe(405)

      const localGetNoEnv = await handler.fetch!(
        new Request("http://localhost:3000/api/health"),
        { ASSETS: assets },
        {} as ExecutionContext,
      )
      expect(localGetNoEnv.status).toBe(404)

      const localPostNoEnv = await handler.fetch!(
        new Request("http://localhost:3000/api/auth/sign-in/email", { method: "POST" }),
        { ASSETS: assets },
        {} as ExecutionContext,
      )
      expect(localPostNoEnv.status).toBe(405)

      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("proxies /_att/ and non-local /api/* + /api/ws/* in self-hosted mode, preserves TLS proxy headers, and hardens WS proxying", async () => {
    const seen: Array<{
      url: string
      forwardedProto: string | null
      forwardedHost: string | null
      clientIpKey: string | null
    }> = []
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const req = input instanceof Request ? input : new Request(input)
      seen.push({
        url: req.url,
        forwardedProto: req.headers.get("X-Forwarded-Proto"),
        forwardedHost: req.headers.get("X-Forwarded-Host"),
        clientIpKey: req.headers.get("X-Alook-Client-Ip-Key"),
      })
      return new Response("ok", { status: 200 })
    })
    const assets = makeAssets({ "/404": "<main>404</main>" })
    const selfHostedEnv: WebWorkerEnv = {
      ASSETS: assets,
      ALOOK_SELF_HOSTED: "1",
      DEV_API_URL: "http://localhost:15214",
      DEV_WS_DO_URL: "http://localhost:15212",
    }
    try {
      const apiRes = await handler.fetch!(
        new Request("http://192.168.1.50:15210/api/auth/config", {
          headers: {
            "x-forwarded-proto": "https, http",
            "x-forwarded-host": "alook.example.com, proxy.internal",
            "X-Alook-Client-Ip-Key": "spoofed-ip",
          },
        }),
        selfHostedEnv,
        {} as ExecutionContext,
      )
      expect(apiRes.status).toBe(200)

      const attRes = await handler.fetch!(
        new Request("http://preview.alook.page.localhost:15210/_att/tok123.sig"),
        selfHostedEnv,
        {} as ExecutionContext,
      )
      expect(attRes.status).toBe(200)

      const wsTokenRes = await handler.fetch!(
        new Request("http://192.168.1.50:15210/api/ws/token"),
        selfHostedEnv,
        {} as ExecutionContext,
      )
      expect(wsTokenRes.status).toBe(200)

      const wsUpgradeRes = await handler.fetch!(
        new Request("http://192.168.1.50:15210/api/ws/user?userId=u1", {
          headers: { Upgrade: "websocket", "X-Alook-Client-Ip-Key": "spoofed-ws-ip" },
        }),
        selfHostedEnv,
        {} as ExecutionContext,
      )
      expect(wsUpgradeRes.status).toBe(200)

      // Non-GET WS upgrade and deprecated /api/ws/daemon must NOT route to DEV_WS_DO_URL
      const postWsRes = await handler.fetch!(
        new Request("http://192.168.1.50:15210/api/ws/user", {
          method: "POST",
          headers: { Upgrade: "websocket" },
        }),
        selfHostedEnv,
        {} as ExecutionContext,
      )
      expect(postWsRes.status).toBe(200)

      const legacyDaemonWsRes = await handler.fetch!(
        new Request("http://192.168.1.50:15210/api/ws/daemon", {
          headers: { Upgrade: "websocket" },
        }),
        selfHostedEnv,
        {} as ExecutionContext,
      )
      expect(legacyDaemonWsRes.status).toBe(200)

      expect(seen).toEqual([
        {
          url: "http://localhost:15214/api/auth/config",
          forwardedProto: "https",
          forwardedHost: "alook.example.com",
          clientIpKey: null,
        },
        {
          url: "http://localhost:15214/_att/tok123.sig",
          forwardedProto: "http",
          forwardedHost: "preview.alook.page.localhost:15210",
          clientIpKey: null,
        },
        {
          url: "http://localhost:15214/api/ws/token",
          forwardedProto: "http",
          forwardedHost: "192.168.1.50:15210",
          clientIpKey: null,
        },
        {
          url: "http://localhost:15212/api/ws/user?userId=u1",
          forwardedProto: "http",
          forwardedHost: "192.168.1.50:15210",
          clientIpKey: null,
        },
        {
          url: "http://localhost:15214/api/ws/user",
          forwardedProto: "http",
          forwardedHost: "192.168.1.50:15210",
          clientIpKey: null,
        },
        {
          url: "http://localhost:15214/api/ws/daemon",
          forwardedProto: "http",
          forwardedHost: "192.168.1.50:15210",
          clientIpKey: null,
        },
      ])
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
