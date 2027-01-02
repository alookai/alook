import { WS_UPGRADE_AUTH_HEADER } from "@alook/shared/constants/community"
import { describe, expect, it, vi } from "vitest"
import webPkg from "../../package.json"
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
  const incomingRequest = (url: string, init?: RequestInit) =>
    new Request(url, init) as Request<unknown, IncomingRequestCfProperties>
  const runFetch = (url: string, env: WebWorkerEnv, init?: RequestInit) =>
    handler.fetch!(incomingRequest(url, init), env, {} as ExecutionContext)

  it("strips X-Alook-Internal and WS upgrade auth header before forwarding to BLOG_WORKER", async () => {
    let seenHeaders: Record<string, string | null> = {}
    const blogFetch = vi.fn(async (request: Request) => {
      seenHeaders = {
        internal: request.headers.get("X-Alook-Internal"),
        wsUpgradeAuth: request.headers.get(WS_UPGRADE_AUTH_HEADER),
      }
      return new Response("blog-ok", { status: 200 })
    })
    const env: WebWorkerEnv = {
      BLOG_WORKER: { fetch: blogFetch } as unknown as Fetcher,
    }
    const response = await handler.fetch!(
      incomingRequest("https://alook.ai/blog/post", {
        headers: {
          "X-Alook-Internal": "1",
          [WS_UPGRADE_AUTH_HEADER]: "forged-tok.forged-sig",
        },
      }),
      env,
      {} as ExecutionContext,
    )
    expect(response.status).toBe(200)
    expect(seenHeaders).toEqual({ internal: null, wsUpgradeAuth: null })
  })

  it("redirects non-local HTTP requests to HTTPS 301 while allowing localhost HTTP", async () => {
    const assets = makeAssets({ "/404": "<main>404</main>" })
    const prod = await handler.fetch!(
      incomingRequest("http://alook.ai/missing", { headers: { "x-forwarded-proto": "http" } }),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(prod.status).toBe(301)
    expect(prod.headers.get("Location")).toBe("https://alook.ai/missing")

    const local = await handler.fetch!(
      incomingRequest("http://localhost:3000/missing", { headers: { "x-forwarded-proto": "http" } }),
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
      incomingRequest("https://alook.ai/c/channels/s1/c1", { headers: { "If-None-Match": '"old"' } }),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(channel.status).toBe(200)
    expectBaselineSecurity(channel)
    expect(channel.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(channel.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await channel.text()).toContain("shell")

    const invite = await handler.fetch!(
      incomingRequest("https://alook.ai/c/invite/secret-token"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(invite.status).toBe(200)
    expectBaselineSecurity(invite, "no-referrer")
    expect(invite.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await invite.text()).toContain("invite")

    const demo = await handler.fetch!(
      incomingRequest("https://alook.ai/c/demo"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(demo.status).toBe(200)
    expectBaselineSecurity(demo)
    expect(demo.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(demo.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await demo.text()).toContain("demo")

    const demoSlash = await handler.fetch!(
      incomingRequest("https://alook.ai/c/demo/"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(demoSlash.status).toBe(200)
    expectBaselineSecurity(demoSlash)
    expect(demoSlash.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(demoSlash.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await demoSlash.text()).toContain("demo")

    const bogus = await handler.fetch!(
      incomingRequest("https://alook.ai/c/nonexistent/deep"),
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
      incomingRequest(`https://alook.ai${path}`),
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
      incomingRequest(`https://alook.ai/d/${"A".repeat(43)}`),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(ok.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(ok.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await ok.text()).toContain("dashboard")

    for (const badPath of ["/d/short", `/d/${"a".repeat(42)}`, `/d/${"a".repeat(44)}`, "/d/bad.token", "/d/foo%2Fbar"]) {
      const bad = await handler.fetch!(
        incomingRequest(`https://alook.ai${badPath}`),
        { ASSETS: assets },
        {} as ExecutionContext,
      )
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
      incomingRequest("https://alook.ai/sitemap.xml"),
      { BLOG_WORKER: blogWorker, BLOG_DISCOVERY_REQUIRED: "true" },
      {} as ExecutionContext,
    )
    expect(sitemap.status).toBe(200)
    expect(sitemap.headers.get("Content-Type")).toBe("application/xml; charset=utf-8")
    expect(sitemap.headers.get("Cache-Control")).toBe("public, max-age=3600")
    expect(await sitemap.text()).toContain("https://alook.ai/blog/launch-post")

    const llms = await handler.fetch!(
      incomingRequest("https://alook.ai/llms.txt"),
      { BLOG_WORKER: blogWorker, BLOG_DISCOVERY_REQUIRED: "true" },
      {} as ExecutionContext,
    )
    expect(llms.status).toBe(200)
    expect(llms.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8")
    expect(llms.headers.get("Cache-Control")).toBe("public, max-age=3600")
    expect(await llms.text()).toContain("[Launch Post](https://alook.ai/blog/launch-post)")

    const optional = await handler.fetch!(
      incomingRequest("https://alook.ai/llms.txt"),
      { BLOG_DISCOVERY_REQUIRED: "false" },
      {} as ExecutionContext,
    )
    expect(optional.status).toBe(200)
    expect(await optional.text()).not.toContain("## Blog posts")

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const failed = await handler.fetch!(
        incomingRequest("https://alook.ai/sitemap.xml"),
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
      incomingRequest("https://alook.ai/c/me", { method: "POST" }),
      {},
      {} as ExecutionContext,
    )
    expect(response.status).toBe(405)
    expect(response.headers.get("Allow")).toBe("GET, HEAD")
  })

  it("serves /badge routes on the edge worker without touching ASSETS and blocks /__badge-edge-cache", async () => {
    const assets = makeAssets({ "/404": "<main>404</main>" })
    const badge = await handler.fetch!(
      incomingRequest("https://alook.ai/badge/Alook/Join%20us"),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(badge.status).toBe(200)
    expect(badge.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8")
    expect(badge.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin")
    expect(await badge.text()).toContain('aria-label="Alook: Join us"')

    for (const blockedPath of [
      "/__badge-edge-cache",
      "/__badge-edge-cache/",
      "/__badge-edge-cache/v1?l=Alook&r=Join",
    ]) {
      const blocked = await handler.fetch!(
        incomingRequest(`https://alook.ai${blockedPath}`),
        { ASSETS: assets },
        {} as ExecutionContext,
      )
      expect(blocked.status).toBe(404)
      expect(blocked.headers.get("Cache-Control")).toBe("no-store")
    }

    const postBadge = await handler.fetch!(
      incomingRequest("https://alook.ai/badge/Alook/Join", { method: "POST" }),
      { ASSETS: assets },
      {} as ExecutionContext,
    )
    expect(postBadge.status).toBe(405)
    expect(postBadge.headers.get("Allow")).toBe("GET, HEAD")
    expect(vi.mocked(assets.fetch)).not.toHaveBeenCalled()

    // Sibling paths /badges and /badge.png must NOT be intercepted by /badge.
    for (const siblingPath of ["/badges", "/badge.png"]) {
      const sibling = await handler.fetch!(
        incomingRequest(`https://alook.ai${siblingPath}`),
        { ASSETS: assets },
        {} as ExecutionContext,
      )
      expect(sibling.status).toBe(404)
      expect(await sibling.text()).toContain("404")
    }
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

    const proxyExpectation = (
      url: string,
      overrides: Partial<(typeof seen)[number]> = {},
    ): (typeof seen)[number] => ({
      url,
      method: "GET",
      body: "",
      upgrade: null,
      internal: null,
      forwardedHost: "localhost:3000",
      forwardedProto: "http",
      redirect: "manual",
      ...overrides,
    })

    try {
      const getRes = await runFetch("http://localhost:3000/api/health?check=1", env, {
        headers: { "X-Alook-Internal": "1" },
      })
      expect(getRes.status).toBe(200)
      expect(await getRes.text()).toBe("api-proxied")

      const requests: Array<[string, RequestInit?]> = [
        [
          "http://127.0.0.1:3000/api/auth/sign-in/email",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "local@example.test" }),
          },
        ],
        [
          "http://localhost:3000/api/community/users/me/profile",
          { method: "PUT", body: '{"name":"Livia"}' },
        ],
        ["http://localhost:3000/api/community/messages/m1", { method: "DELETE" }],
        [
          "http://localhost:3000/api/ws/user?token=abc",
          { headers: { Upgrade: "websocket", Connection: "Upgrade" } },
        ],
        ["http://app.localhost:3000/p/share-token"],
        ["http://app.localhost:3000/auth/native/callback?code=1"],
        ["http://app.localhost:3000/c/preview/demo"],
      ]
      for (const [url, init] of requests) {
        expect((await runFetch(url, env, init)).status).toBe(200)
      }

      expect(seen).toEqual([
        proxyExpectation("http://localhost:15214/api/health?check=1"),
        proxyExpectation("http://localhost:15214/api/auth/sign-in/email", {
          method: "POST",
          body: JSON.stringify({ email: "local@example.test" }),
          forwardedHost: "127.0.0.1:3000",
        }),
        proxyExpectation("http://localhost:15214/api/community/users/me/profile", {
          method: "PUT",
          body: '{"name":"Livia"}',
        }),
        proxyExpectation("http://localhost:15214/api/community/messages/m1", { method: "DELETE" }),
        proxyExpectation("http://localhost:15214/api/ws/user?token=abc", { upgrade: "websocket" }),
        proxyExpectation("http://localhost:15214/p/share-token", { forwardedHost: "app.localhost:3000" }),
        proxyExpectation("http://localhost:15214/auth/native/callback?code=1", { forwardedHost: "app.localhost:3000" }),
        proxyExpectation("http://localhost:15214/c/preview/demo", { forwardedHost: "app.localhost:3000" }),
      ])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("never proxies DEV_API_URL on non-local hosts and preserves 404/405 when DEV_API_URL is absent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const assets = makeAssets({ "/404": "<main>404</main>" })
    const cases: Array<[string, RequestInit | undefined, WebWorkerEnv, number]> = [
      ["https://alook.ai/api/health", undefined, { ASSETS: assets, DEV_API_URL: "http://localhost:15214" }, 404],
      [
        "https://alook.ai/api/auth/sign-in/email",
        { method: "POST" },
        { ASSETS: assets, DEV_API_URL: "http://localhost:15214" },
        405,
      ],
      ["http://localhost:3000/api/health", undefined, { ASSETS: assets }, 404],
      ["http://localhost:3000/api/auth/sign-in/email", { method: "POST" }, { ASSETS: assets }, 405],
    ]
    try {
      for (const [url, init, env, status] of cases) {
        expect((await runFetch(url, env, init)).status).toBe(status)
      }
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
    const selfHostedExpectation = (
      url: string,
      overrides: Partial<(typeof seen)[number]> = {},
    ): (typeof seen)[number] => ({
      url,
      forwardedProto: "http",
      forwardedHost: "192.168.1.50:15210",
      clientIpKey: null,
      ...overrides,
    })
    try {
      // Includes non-GET WS upgrade and deprecated /api/ws/daemon which must NOT route to DEV_WS_DO_URL.
      const requests: Array<[string, RequestInit?]> = [
        [
          "http://192.168.1.50:15210/api/auth/config",
          {
            headers: {
              "x-forwarded-proto": "https, http",
              "x-forwarded-host": "alook.example.com, proxy.internal",
              "X-Alook-Client-Ip-Key": "spoofed-ip",
            },
          },
        ],
        ["http://preview.alook.page.localhost:15210/_att/tok123.sig"],
        ["http://192.168.1.50:15210/api/ws/token"],
        [
          "http://192.168.1.50:15210/api/ws/user?userId=u1",
          { headers: { Upgrade: "websocket", "X-Alook-Client-Ip-Key": "spoofed-ws-ip" } },
        ],
        ["http://192.168.1.50:15210/api/ws/user", { method: "POST", headers: { Upgrade: "websocket" } }],
        ["http://192.168.1.50:15210/api/ws/daemon", { headers: { Upgrade: "websocket" } }],
      ]
      for (const [url, init] of requests) {
        expect((await runFetch(url, selfHostedEnv, init)).status).toBe(200)
      }

      expect(seen).toEqual([
        selfHostedExpectation("http://localhost:15214/api/auth/config", {
          forwardedProto: "https",
          forwardedHost: "alook.example.com",
        }),
        selfHostedExpectation("http://localhost:15214/_att/tok123.sig", {
          forwardedHost: "preview.alook.page.localhost:15210",
        }),
        selfHostedExpectation("http://localhost:15214/api/ws/token"),
        selfHostedExpectation("http://localhost:15212/api/ws/user?userId=u1"),
        selfHostedExpectation("http://localhost:15214/api/ws/user"),
        selfHostedExpectation("http://localhost:15214/api/ws/daemon"),
      ])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("blocks /_locales/* with 404 noindex, negotiates /sign-in* HTML/RSC, and enforces single-hop locale-prefix 301/404 rules", async () => {
    const assets = makeAssets({
      "/sign-in": '<html lang="en">signin-en</html>',
      "/_locales/zh-CN/sign-in": '<html lang="zh-Hans">signin-zh</html>',
      "/sign-in.txt": "0:signin-en-rsc",
      "/_locales/zh-CN/sign-in.txt": "0:signin-zh-rsc",
      "/sign-in/mobile": '<html lang="en">mobile-signin-en</html>',
      "/sign-in/mobile.txt": "0:mobile-en-rsc",
      "/_locales/ja/sign-in/mobile.txt": "0:mobile-ja-rsc",
      "/404": "<main>404</main>",
    })

    for (const blockedPath of ["/_locales", "/_locales/zh-CN", "/_locales/zh-CN/pricing"]) {
      const blocked = await runFetch(`https://alook.ai${blockedPath}`, { ASSETS: assets })
      expect(blocked.status).toBe(404)
      expect(blocked.headers.get("Cache-Control")).toBe("no-store")
      expect(blocked.headers.get("X-Robots-Tag")).toBe("noindex")
    }

    // Preserves /sign-in* HTML & RSC negotiation with Vary, private no-store, noindex, and /sign-in/mobile no-referrer.
    const signIn = await runFetch("https://alook.ai/sign-in", { ASSETS: assets }, {
      headers: { Cookie: "alook_locale=zh-CN" },
    })
    expect(signIn.status).toBe(200)
    expect(await signIn.text()).toContain("signin-zh")
    expect(signIn.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(signIn.headers.get("Cache-Control")).toBe("private, no-cache, no-store, max-age=0, must-revalidate")
    expect(signIn.headers.get("Vary")).toBe("Accept-Language, Cookie")

    const signInRsc = await runFetch("https://alook.ai/sign-in.txt", { ASSETS: assets }, {
      headers: { "Accept-Language": "zh-SG" },
    })
    expect(signInRsc.status).toBe(200)
    expect(await signInRsc.text()).toBe("0:signin-zh-rsc")
    expect(signInRsc.headers.get("Vary")).toBe("Accept-Language, Cookie")
    expect(signInRsc.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")

    const mobileSignIn = await runFetch("https://alook.ai/sign-in/mobile", { ASSETS: assets }, {
      headers: { "Accept-Language": "zh-CN" },
    })
    expect(mobileSignIn.status).toBe(200)
    expect(await mobileSignIn.text()).toContain("mobile-signin-en")
    expect(mobileSignIn.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(mobileSignIn.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")

    const headMobileRsc = await runFetch("https://alook.ai/sign-in/mobile.txt", { ASSETS: assets }, {
      method: "HEAD",
      headers: { "Accept-Language": "ja-JP" },
    })
    expect(headMobileRsc.status).toBe(200)
    expect(headMobileRsc.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(await headMobileRsc.text()).toBe("")

    // Single-hop 301s: uppercase Wave 1 prefixes, /en*, and known English-only / .md routes (preserving query).
    const redirectCases: ReadonlyArray<readonly [string, string]> = [
      ["https://alook.ai/zh-CN/pricing?utm_source=x", "https://alook.ai/zh-cn/pricing?utm_source=x"],
      ["https://alook.ai/ZH-TW/", "https://alook.ai/zh-tw"],
      ["https://alook.ai/JA/solutions", "https://alook.ai/ja/solutions"],
      ["https://alook.ai/KO/multiplayer-ai", "https://alook.ai/ko/multiplayer-ai"],
      ["https://alook.ai/en", "https://alook.ai/"],
      ["https://alook.ai/EN/pricing?plan=studio", "https://alook.ai/pricing?plan=studio"],
      ["https://alook.ai/en/blog/introducing-alook", "https://alook.ai/blog/introducing-alook"],
      ["https://alook.ai/zh-cn/blog", "https://alook.ai/blog"],
      ["https://alook.ai/zh-CN/blog/introducing-alook?ref=1", "https://alook.ai/blog/introducing-alook?ref=1"],
      ["https://alook.ai/ja/tools/agents-md-generator", "https://alook.ai/tools/agents-md-generator"],
      ["https://alook.ai/ko/compare/alook-vs-slack", "https://alook.ai/compare/alook-vs-slack"],
      ["https://alook.ai/zh-cn/changelog", "https://alook.ai/changelog"],
      ["https://alook.ai/zh-tw/agents/claude-code", "https://alook.ai/agents/claude-code"],
      ["https://alook.ai/ja/privacy", "https://alook.ai/privacy"],
      ["https://alook.ai/ko/usecases", "https://alook.ai/usecases"],
      ["https://alook.ai/zh-cn/tutorials", "https://alook.ai/tutorials"],
      ["https://alook.ai/zh-cn/pricing.md", "https://alook.ai/pricing.md"],
      ["https://alook.ai/ja/compare/alook-vs-slack.md", "https://alook.ai/compare/alook-vs-slack.md"],
    ]
    for (const [inputUrl, expectedLocation] of redirectCases) {
      const res = await runFetch(inputUrl, { ASSETS: assets })
      expect(res.status, inputUrl).toBe(301)
      expect(res.headers.get("Location"), inputUrl).toBe(expectedLocation)
      expect(res.headers.get("Cache-Control"), inputUrl).toBe("public, max-age=3600")
    }

    // Immediate 404 noindex no-store for private, auth, internal, and unknown locale-prefixed paths (zero 301->404 chains).
    for (const notFoundPath of [
      "/zh-cn/c",
      "/zh-cn/c/me",
      "/zh-CN/c/me",
      "/ja/sign-in",
      "/ko/sign-in/mobile",
      "/zh-tw/d/abc",
      "/zh-cn/_locales/zh-CN/pricing",
      "/en/c/me",
      "/en/sign-in",
      "/en/no-such-page",
      "/zh-cn/no-such-page",
      "/zh-cn/blog/nested/too/deep",
      "/ja/tools/not-a-tool",
      "/agents/nonexistent-agent",
      "/unknown-file.txt",
    ]) {
      const res = await runFetch(`https://alook.ai${notFoundPath}`, { ASSETS: assets })
      expect(res.status, notFoundPath).toBe(404)
      expect(res.headers.get("Cache-Control"), notFoundPath).toBe("no-store")
      expect(res.headers.get("X-Robots-Tag"), notFoundPath).toBe("noindex")
    }
  })

  it("serves localized /c/* and /c/invite/:token shells with Vary and private no-store", async () => {
    const enShell =
      '<html lang="en" data-alook-ssr-locale="en"><head><title>Alook EN</title></head><body>en-shell</body></html>'
    const zhShell =
      '<html lang="zh-Hans" data-alook-ssr-locale="zh-CN">' +
      "<head><title>Alook ZH</title></head><body>zh-shell</body></html>"
    const assets = makeAssets({
      "/c": enShell,
      "/_locales/zh-CN/c": zhShell,
      "/c/invite-shell": '<html lang="en" data-alook-ssr-locale="en"><body>en-invite</body></html>',
      "/_locales/zh-CN/c/invite-shell":
        '<html lang="zh-Hans" data-alook-ssr-locale="zh-CN"><body>zh-invite</body></html>',
      "/404": "<main>404</main>",
    })

    for (const pathname of ["/c", "/c/me", "/c/me/bots", "/c/me/machines"]) {
      const zhRes = await runFetch(`https://alook.ai${pathname}`, { ASSETS: assets }, {
        headers: { Cookie: "alook_locale=zh-CN", "Accept-Language": "en-US" },
      })
      expect(zhRes.status, pathname).toBe(200)
      expect(zhRes.headers.get("Vary"), pathname).toBe("Accept-Language, Cookie")
      expect(zhRes.headers.get("Cache-Control"), pathname).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      )
      expect(zhRes.headers.get("X-Robots-Tag"), pathname).toBe("noindex, nofollow")
      const zhHtml = await zhRes.text()
      expect(zhHtml, pathname).toContain('lang="zh-Hans"')
      expect(zhHtml, pathname).toContain('data-alook-ssr-locale="zh-CN"')
      expect(zhHtml, pathname).toContain("<title>Alook ZH</title>")
    }

    const botsZhAccept = await runFetch("https://alook.ai/c/me", { ASSETS: assets }, {
      headers: { "Accept-Language": "zh-Hans-CN,zh;q=0.9,en;q=0.8" },
    })
    expect(botsZhAccept.status).toBe(200)
    expect(await botsZhAccept.text()).toContain("zh-shell")
    expect(botsZhAccept.headers.get("Vary")).toBe("Accept-Language, Cookie")

    const inviteZh = await runFetch("https://alook.ai/c/invite/secret-token", { ASSETS: assets }, {
      headers: { Cookie: "alook_locale=zh-CN" },
    })
    expect(inviteZh.status).toBe(200)
    expect(inviteZh.headers.get("Vary")).toBe("Accept-Language, Cookie")
    expect(inviteZh.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(inviteZh.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await inviteZh.text()).toContain("zh-invite")

    // Falls back cleanly to Pass 1 /c shell when localized /c asset is absent.
    const enOnlyAssets = makeAssets({
      "/c": '<html lang="en" data-alook-ssr-locale="en"><body>en-only-shell</body></html>',
      "/404": "<main>404</main>",
    })
    const fallback = await runFetch("https://alook.ai/c/me/bots", { ASSETS: enOnlyAssets }, {
      headers: { Cookie: "alook_locale=zh-CN" },
    })
    expect(fallback.status).toBe(200)
    expect(fallback.headers.get("Vary")).toBe("Accept-Language, Cookie")
    expect(await fallback.text()).toContain("en-only-shell")

    // Direct /_locales/zh-CN/c* access remains strictly 404 noindex.
    for (const blockedPath of ["/_locales/zh-CN/c", "/_locales/zh-CN/c/invite-shell"]) {
      const blocked = await runFetch(`https://alook.ai${blockedPath}`, { ASSETS: assets })
      expect(blocked.status).toBe(404)
      expect(blocked.headers.get("Cache-Control")).toBe("no-store")
      expect(blocked.headers.get("X-Robots-Tag")).toBe("noindex")
    }
  })

  it("resolves MEDIA_SIGNING_SECRET_STORE only on /media/v1/* and returns sanitized 503 no-store on store failure", async () => {
    const assets = makeAssets({ "/c": "<html>shell</html>" })
    const writeDataPoint = vi.fn()
    const storeGet = vi.fn(async () => {
      throw new Error("2058cd966d2745b99f5473c12b4b587b raw-media-secret")
    })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const env: WebWorkerEnv = {
        ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
        ASSETS: assets,
        MEDIA_SIGNING_SECRET: "legacy-plain-secret",
        MEDIA_SIGNING_SECRET_STORE: { get: storeGet },
      }
      const htmlRes = await runFetch("https://alook.ai/c", env)
      expect(htmlRes.status).toBe(200)
      expect(storeGet).not.toHaveBeenCalled()
      expect(writeDataPoint).not.toHaveBeenCalled()

      const mediaRes = await runFetch("https://alook.ai/media/v1/invalid", env)
      expect(mediaRes.status).toBe(503)
      expect(mediaRes.headers.get("Cache-Control")).toBe("no-store")
      const body = await mediaRes.text()
      expect(body).toBe("Service Unavailable\n")
      expect(body).not.toContain("2058cd966d2745b99f5473c12b4b587b")
      expect(body).not.toContain("raw-media-secret")
      expect(storeGet).toHaveBeenCalledTimes(1)

      expect(writeDataPoint).toHaveBeenCalledTimes(1)
      const dp = writeDataPoint.mock.calls[0]?.[0] as {
        indexes: string[]
        blobs: string[]
        doubles: number[]
      }
      expect(dp.indexes).toEqual(["operation:worker.secret_resolve:web"])
      expect(dp.blobs).toEqual([
        "operation",
        "worker.secret_resolve",
        "",
        "web",
        "server",
        webPkg.version,
        "web_media_edge",
        "media_signing_secret_store",
        "error",
        "read_failed",
        "",
      ])
      expect(dp.doubles[0]).toBeGreaterThanOrEqual(0)
      expect(Number.isFinite(dp.doubles[0])).toBe(true)
      expect(dp.doubles[1]).toBe(1)
      expect(JSON.stringify(dp)).not.toContain("2058cd966d2745b99f5473c12b4b587b")
      expect(JSON.stringify(dp)).not.toContain("raw-media-secret")

      const headRes = await runFetch("https://alook.ai/media/v1/invalid", env, { method: "HEAD" })
      expect(headRes.status).toBe(503)
      expect(headRes.headers.get("Cache-Control")).toBe("no-store")
      expect(await headRes.text()).toBe("")
      expect(writeDataPoint).toHaveBeenCalledTimes(2)

      const logged = String(errorSpy.mock.calls[0]?.[0] ?? "")
      expect(logged).toContain("MEDIA_SIGNING_SECRET_STORE")
      expect(logged).not.toContain("2058cd966d2745b99f5473c12b4b587b")
      expect(logged).not.toContain("raw-media-secret")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("adds X-Robots-Tag: noindex, nofollow across staging.alook.ai and ENVIRONMENT=staging while leaving alook.ai untouched", async () => {
    const assets = makeAssets({
      "/": '<html lang="en">home-en</html>',
      "/zh-cn": '<html lang="zh-Hans">home-zh</html>',
      "/zh-cn/__next._tree.txt": "0:zh-cn-flight-tree",
      "/robots.txt": "User-agent: *\nAllow: /\n",
      "/pricing": '<html lang="en">pricing-en</html>',
      "/pricing.txt": "0:pricing-en-rsc",
      "/solutions": '<html lang="en">solutions-en</html>',
      "/tools/agents-md-generator": '<html lang="en">tool-en</html>',
      "/sign-in": '<html lang="en">signin-en</html>',
      "/_locales/zh-CN/sign-in": '<html lang="zh-Hans">signin-zh</html>',
      "/c": '<html lang="en">shell-en</html>',
      "/404": "<main>404</main>",
    })
    const blogWorker = {
      fetch: vi.fn(async (req: Request) => {
        if (new URL(req.url).pathname === "/blog/not-modified") {
          return new Response(null, { status: 304, headers: { ETag: '"v1"' } })
        }
        return new Response("<article>blog</article>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })
      }),
      getDiscoveryManifest: vi.fn(async () => ({ version: 1 as const, posts: [] })),
    } as unknown as Fetcher
    const baseEnv: WebWorkerEnv = {
      ASSETS: assets,
      BLOG_WORKER: blogWorker,
      BLOG_DISCOVERY_REQUIRED: "false",
    }

    const stagingPaths = [
      "/",
      "/zh-cn",
      "/zh-cn/__next._tree.txt",
      "/robots.txt",
      "/pricing",
      "/pricing.txt",
      "/solutions",
      "/tools/agents-md-generator",
      "/sitemap.xml",
      "/llms.txt",
      "/blog/post",
      "/sign-in",
      "/c",
    ]
    for (const pathname of stagingPaths) {
      const res = await runFetch(`https://staging.alook.ai${pathname}`, baseEnv)
      expect(res.status, pathname).toBe(200)
      expect(res.headers.get("X-Robots-Tag"), pathname).toBe("noindex, nofollow")
    }

    // Localized subdirectory, negotiated /sign-in, HEAD, 304, 404, 405, and 301 on staging all receive noindex.
    const zhStaging = await runFetch("https://staging.alook.ai/zh-cn", baseEnv)
    expect(zhStaging.status).toBe(200)
    expect(zhStaging.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await zhStaging.text()).toContain("home-zh")

    const zhSignInStaging = await runFetch("https://staging.alook.ai/sign-in", baseEnv, {
      headers: { "Accept-Language": "zh-CN" },
    })
    expect(zhSignInStaging.status).toBe(200)
    expect(zhSignInStaging.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await zhSignInStaging.text()).toContain("signin-zh")

    const headStaging = await runFetch("https://staging.alook.ai/pricing", baseEnv, { method: "HEAD" })
    expect(headStaging.status).toBe(200)
    expect(headStaging.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await headStaging.text()).toBe("")

    const notModified = await runFetch("https://staging.alook.ai/blog/not-modified", baseEnv)
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    expect(await notModified.text()).toBe("")

    const notFound = await runFetch("https://staging.alook.ai/missing-page", baseEnv)
    expect(notFound.status).toBe(404)
    expect(notFound.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")

    const methodNotAllowed = await runFetch("https://staging.alook.ai/pricing", baseEnv, { method: "POST" })
    expect(methodNotAllowed.status).toBe(405)
    expect(methodNotAllowed.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")

    const httpRedirect = await runFetch("http://staging.alook.ai/pricing", baseEnv, {
      headers: { "x-forwarded-proto": "http" },
    })
    expect(httpRedirect.status).toBe(301)
    expect(httpRedirect.headers.get("Location")).toBe("https://staging.alook.ai/pricing")
    expect(httpRedirect.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")

    // ENVIRONMENT="staging" (case/whitespace-insensitive) also enforces noindex, nofollow on any host.
    const envStaging = await runFetch("https://preview.example.com/pricing", {
      ...baseEnv,
      ENVIRONMENT: " STAGING ",
    })
    expect(envStaging.status).toBe(200)
    expect(envStaging.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")

    // 101 WebSocket upgrade responses pass through unmodified without re-wrapping.
    const wsUpgradeRes = { status: 101, headers: new Headers() } as unknown as Response
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(wsUpgradeRes)
    try {
      const wsRes = await runFetch(
        "http://127.0.0.1:15210/api/ws/user",
        {
          ...baseEnv,
          ALOOK_SELF_HOSTED: "1",
          DEV_WS_DO_URL: "http://localhost:15212",
          ENVIRONMENT: "staging",
        },
        { headers: { Upgrade: "websocket" } },
      )
      expect(wsRes).toBe(wsUpgradeRes)
      expect(wsRes.status).toBe(101)
    } finally {
      fetchSpy.mockRestore()
    }

    // Production alook.ai behavior remains 100% unchanged (both unset and ENVIRONMENT="production").
    const prodPublicPaths = [
      "/",
      "/pricing",
      "/pricing.txt",
      "/solutions",
      "/tools/agents-md-generator",
      "/sitemap.xml",
      "/llms.txt",
      "/blog/post",
    ]
    for (const prodEnv of [baseEnv, { ...baseEnv, ENVIRONMENT: "production" }]) {
      for (const publicPath of prodPublicPaths) {
        const res = await runFetch(`https://alook.ai${publicPath}`, prodEnv)
        expect(res.status, publicPath).toBe(200)
        expect(res.headers.get("X-Robots-Tag"), publicPath).toBeNull()
      }
      const prodNotFound = await runFetch("https://alook.ai/missing-page", prodEnv)
      expect(prodNotFound.status).toBe(404)
      expect(prodNotFound.headers.get("X-Robots-Tag")).toBe("noindex")

      const prodSignIn = await runFetch("https://alook.ai/sign-in", prodEnv)
      expect(prodSignIn.status).toBe(200)
      expect(prodSignIn.headers.get("X-Robots-Tag")).toBe("noindex, nofollow")
    }

    // Non-OK ASSETS.fetch on a known static public path cancels the body and falls through to 404.
    const missingStaticAssets = makeAssets({ "/404": "<main>404</main>" })
    const missingStaticRes = await runFetch("https://alook.ai/pricing", {
      ASSETS: missingStaticAssets,
    })
    expect(missingStaticRes.status).toBe(404)
    expect(missingStaticRes.headers.get("X-Robots-Tag")).toBe("noindex")
  })
})
