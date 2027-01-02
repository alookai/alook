import { hc } from "hono/client"
import { describe, expect, it, vi } from "vitest"
import { app, type AppType } from "./app"
import { apiFactory } from "./factory"
import worker from "./index"
import * as accountMaintenance from "./services/account-maintenance/maintain"
import type { ApiEnv } from "./types"

type WorkerRequest = Parameters<NonNullable<ExportedHandler<ApiEnv>["fetch"]>>[0]

describe("alook-api Hono app and worker entry", () => {
  it("serves exact 200 ok health payload via app.request() with X-Request-ID", async () => {
    const res = await app.request("/api/health", {
      headers: { "X-Request-ID": "req-health-1" },
    })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ status: "ok" })
    expect(res.headers.get("X-Request-ID")).toBe("req-health-1")
  })

  it("supports typed hc<AppType> client calls against app.request()", async () => {
    const client = hc<AppType>("https://api.test", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.request(input, init),
    })

    const res = await client.api.health.$get()
    expect(res.status).toBe(200)
    const body: { status: "ok" } = await res.json()
    expect(body).toEqual({ status: "ok" })
  })

  it("strips external X-Alook-Internal headers at the worker entrypoint", async () => {
    const seenHeaders: Array<string | null> = []
    const fetchSpy = vi.spyOn(app, "fetch").mockImplementation(async (request) => {
      seenHeaders.push(request.headers.get("X-Alook-Internal"))
      return Response.json({ status: "ok" })
    })

    try {
      const response = await worker.fetch!(
        new Request("https://alook.ai/api/health", {
          headers: { "X-Alook-Internal": "forged-secret" },
        }) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(response.status).toBe(200)
      expect(seenHeaders).toEqual([null])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("rejects non-public-page API routes and WS upgrades on the alook.page host with 404", async () => {
    const wsFetch = vi.fn()
    for (const req of [
      new Request("https://alook.page/api/health"),
      new Request("https://alook.page/api/ws/user?userId=u1", {
        headers: { Upgrade: "websocket" },
      }),
    ]) {
      const blocked = await worker.fetch!(
        req as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(blocked.status).toBe(404)
      expect(blocked.headers.get("Cache-Control")).toBe("no-store")
    }
    expect(wsFetch).not.toHaveBeenCalled()
  })

  it("handles alook.page host routing with Disallow-all robots.txt, SVG/favicon assets, root token rewrite, HTTPS 301, and 302 fallback", async () => {
    const validToken = "T".repeat(43)
    const seenUrls: string[] = []
    const appFetchSpy = vi.spyOn(app, "fetch").mockImplementation(async (request) => {
      seenUrls.push(request.url)
      return new Response("dispatched", { status: 200 })
    })

    try {
      const robots = await worker.fetch!(
        new Request("https://alook.page/robots.txt") as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(robots.status).toBe(200)
      expect(robots.headers.get("content-type")).toBe("text/plain; charset=utf-8")
      expect(robots.headers.get("cache-control")).toBe("public, max-age=3600")
      expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n")

      const robotsHead = await worker.fetch!(
        new Request("https://alook.page/robots.txt", { method: "HEAD" }) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(robotsHead.status).toBe(200)
      expect(await robotsHead.text()).toBe("")

      const logo = await worker.fetch!(
        new Request("https://alook.page/alook.svg") as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(logo.status).toBe(200)
      expect(logo.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8")
      expect(await logo.text()).toContain("<svg ")

      const favicon = await worker.fetch!(
        new Request("https://alook.page/favicon.ico") as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(favicon.status).toBe(200)
      expect(favicon.headers.get("content-type")).toBe("image/x-icon")
      expect(favicon.headers.get("cache-control")).toBe("public, max-age=86400")
      expect(favicon.headers.get("x-content-type-options")).toBe("nosniff")
      const faviconBytes = new Uint8Array(await favicon.arrayBuffer())
      expect(faviconBytes.length).toBeGreaterThan(64)
      expect([...faviconBytes.subarray(0, 4)]).toEqual([0, 0, 1, 0])

      const faviconHead = await worker.fetch!(
        new Request("https://alook.page/favicon.ico", { method: "HEAD" }) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(faviconHead.status).toBe(200)
      expect(faviconHead.headers.get("content-type")).toBe("image/x-icon")
      expect((await faviconHead.arrayBuffer()).byteLength).toBe(0)

      const httpUpgrade = await worker.fetch!(
        new Request(`http://alook.page/${validToken}`, {
          headers: { "x-forwarded-proto": "http" },
        }) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(httpUpgrade.status).toBe(301)
      expect(httpUpgrade.headers.get("location")).toBe(`https://alook.page/${validToken}`)

      const localHttp = await worker.fetch!(
        new Request(`http://alook.page.localhost/${validToken}`, {
          headers: { "x-forwarded-proto": "http" },
        }) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(localHttp.status).toBe(200)

      const rootToken = await worker.fetch!(
        new Request(`https://alook.page/${validToken}`) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(rootToken.status).toBe(200)

      const prefixToken = await worker.fetch!(
        new Request(`https://alook.page/p/${validToken}`) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(prefixToken.status).toBe(200)

      const rootAsset = await worker.fetch!(
        new Request(`https://alook.page/${validToken}/assets/hero.png`) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(rootAsset.status).toBe(200)

      const prefixAsset = await worker.fetch!(
        new Request(`https://alook.page/p/${validToken}/assets/hero.png`) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(prefixAsset.status).toBe(200)

      for (const nestedUrl of [
        `https://alook.page/${validToken}/assets/scripts/run.py`,
        `https://alook.page/p/${validToken}/assets/scripts/run.py`,
        `https://alook.page/${validToken}/assets/a/b/c/d.txt`,
      ]) {
        const res = await worker.fetch!(
          new Request(nestedUrl) as WorkerRequest,
          {} as ApiEnv,
          {} as ExecutionContext,
        )
        expect(res.status, nestedUrl).toBe(200)
      }

      const publicViewerApi = await worker.fetch!(
        new Request(`https://alook.page/api/public/pages/${validToken}/viewer-token`, {
          method: "POST",
        }) as WorkerRequest,
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(publicViewerApi.status).toBe(200)

      expect(seenUrls).toEqual([
        `http://alook.page.localhost/p/${validToken}`,
        `https://alook.page/p/${validToken}`,
        `https://alook.page/p/${validToken}`,
        `https://alook.page/p/${validToken}/assets/hero.png`,
        `https://alook.page/p/${validToken}/assets/hero.png`,
        `https://alook.page/p/${validToken}/assets/scripts/run.py`,
        `https://alook.page/p/${validToken}/assets/scripts/run.py`,
        `https://alook.page/p/${validToken}/assets/a/b/c/d.txt`,
        `https://alook.page/api/public/pages/${validToken}/viewer-token`,
      ])

      for (const path of [
        "/",
        "/sign-in",
        "/c/demo",
        "/short",
        "/p/short",
        `/${validToken}/assets/.hidden`,
        `/p/${validToken}/assets/scripts/.env`,
        `/${validToken}/assets/..`,
        `/p/${validToken}/assets/foo..bar`,
        `/${validToken}/assets/a/b/c/d/e.txt`,
        `/p/${validToken}/assets/scripts/`,
      ]) {
        const redirect = await worker.fetch!(
          new Request(`https://alook.page${path}`) as WorkerRequest,
          {} as ApiEnv,
          {} as ExecutionContext,
        )
        expect(redirect.status, path).toBe(302)
        expect(redirect.headers.get("location")).toBe("https://alook.ai/")
      }
    } finally {
      appFetchSpy.mockRestore()
    }
  })

  it("short-circuits retired legacy /api/daemon/* paths with zero-I/O 404 while excluding /api/daemon/latest-version", async () => {
    const throwingEnv = new Proxy({} as ApiEnv, {
      get(_target, prop) {
        throw new Error(`unexpected binding access: ${String(prop)}`)
      },
    })
    const appFetchSpy = vi.spyOn(app, "fetch")

    try {
      for (const [method, path, headers] of [
        ["GET", "/api/daemon", {}],
        ["POST", "/api/daemon/register", { "Content-Type": "application/json" }],
        ["POST", "/api/daemon/heartbeat", { "Content-Type": "application/json" }],
        ["POST", "/api/daemon/tasks/poll", { "Content-Type": "application/json" }],
        ["POST", "/api/daemon//tasks/poll", { "Content-Type": "application/json" }],
        ["GET", "//api/daemon/foo", {}],
        ["DELETE", "/api/daemon/deregister", {}],
        ["GET", "/api/ws/daemon", { Upgrade: "websocket" }],
        ["GET", "/api/ws/daemon/foo", { Upgrade: "websocket" }],
        ["GET", "//api/ws/daemon", { Upgrade: "websocket" }],
        ["GET", "/api/ws//daemon", { Upgrade: "websocket" }],
        ["GET", "/api/ws/daemon", {}],
      ] as const) {
        const res = await worker.fetch!(
          new Request(`https://alook.ai${path}`, {
            method,
            headers,
            ...(method === "POST" ? { body: JSON.stringify({ id: "legacy" }) } : {}),
          }) as WorkerRequest,
          throwingEnv,
          {} as ExecutionContext,
        )
        expect(res.status).toBe(404)
        expect(res.headers.get("Cache-Control")).toBe("no-store")
        await expect(res.json()).resolves.toEqual({ error: "not found" })
      }
      expect(appFetchSpy).not.toHaveBeenCalled()

      for (const latestPath of ["/api/daemon/latest-version", "/api/daemon/latest-version/"]) {
        appFetchSpy.mockResolvedValueOnce(Response.json({ latest: "0.1.94" }))
        const latestRes = await worker.fetch!(
          new Request(`https://alook.ai${latestPath}`) as WorkerRequest,
          {} as ApiEnv,
          {} as ExecutionContext,
        )
        expect(latestRes.status).toBe(200)
      }
      expect(appFetchSpy).toHaveBeenCalledTimes(2)

      const wsFetch = vi.fn(async (input: string | Request) => {
        if (typeof input === "string" && input.endsWith("/rate-limit/check")) {
          return Response.json({ allowed: true })
        }
        return new Response("ws-ok", { status: 200 })
      })
      const activeWsRes = await worker.fetch!(
        new Request("https://alook.ai/api/ws/community", {
          headers: { Upgrade: "websocket" },
        }) as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(activeWsRes.status).toBe(200)
      expect(wsFetch.mock.calls.filter(([arg]) => arg instanceof Request)).toHaveLength(1)
    } finally {
      appFetchSpy.mockRestore()
    }
  })

  it("forwards /api/ws and /api/ws/* Upgrade requests to WS_DO_WORKER with sanitized headers and excludes /api/ws/token", async () => {
    const seen: Array<{ url: string; internal: string | null; auth: string | null }> = []
    let rateLimitChecked = 0
    const wsFetch = vi.fn(async (req: string | Request) => {
      if (typeof req === "string" && req.endsWith("/rate-limit/check")) {
        rateLimitChecked += 1
        return Response.json({ allowed: true })
      }
      const r = req as Request
      seen.push({
        url: r.url,
        internal: r.headers.get("X-Alook-Internal"),
        auth: r.headers.get("Authorization"),
      })
      return new Response("upgraded", { status: 200 })
    })
    const appFetchSpy = vi.spyOn(app, "fetch")

    try {
      const userWs = await worker.fetch!(
        new Request("https://alook.ai/api/ws/user?userId=u1", {
          headers: { Upgrade: "websocket", "X-Alook-Internal": "forged" },
        }) as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(userWs.status).toBe(200)

      const machineWs = await worker.fetch!(
        new Request("https://alook.ai/api/ws/community-machine", {
          headers: { Upgrade: "WebSocket", Authorization: "Bearer cmk_test" },
        }) as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(machineWs.status).toBe(200)
      expect(seen).toEqual([
        { url: "https://alook.ai/api/ws/user?userId=u1", internal: null, auth: null },
        { url: "https://alook.ai/api/ws/community-machine", internal: null, auth: "Bearer cmk_test" },
      ])
      expect(rateLimitChecked).toBe(2)
      expect(appFetchSpy).not.toHaveBeenCalled()

      const nonUpgrade = await worker.fetch!(
        new Request("https://alook.ai/api/ws/community") as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(nonUpgrade.status).toBe(404)
      expect(appFetchSpy).toHaveBeenCalledTimes(1)

      const wsToken = await worker.fetch!(
        new Request("https://alook.ai/api/ws/token", {
          headers: { Upgrade: "websocket" },
        }) as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(wsToken.status).toBe(401)
      expect(seen).toHaveLength(2)

      const limitedFetch = vi.fn(async (input: string | Request) => {
        if (typeof input === "string" && input.endsWith("/rate-limit/check")) {
          return Response.json({ allowed: false, retryAfterSec: 42 })
        }
        return new Response("should-not-upgrade", { status: 200 })
      })
      const limitedRes = await worker.fetch!(
        new Request("https://alook.ai/api/ws/user?userId=u1", {
          headers: { Upgrade: "websocket", "CF-Connecting-IP": "198.51.100.7" },
        }) as WorkerRequest,
        { WS_DO_WORKER: { fetch: limitedFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(limitedRes.status).toBe(429)
      expect(limitedRes.headers.get("Retry-After")).toBe("42")
      expect(limitedFetch).toHaveBeenCalledTimes(1)
    } finally {
      appFetchSpy.mockRestore()
    }
  })

  it("handles WS upstream disconnects with redacted 502, client aborts with 499, and rethrows unexpected errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const disconnectRes = await worker.fetch!(
        new Request("https://alook.ai/api/ws/community?token=secret-query-token", {
          headers: { Upgrade: "websocket" },
        }) as WorkerRequest,
        {
          WS_DO_WORKER: {
            fetch: vi.fn(async () => {
              throw new Error("proxy failed", { cause: new Error("Network connection lost.") })
            }),
          },
        } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(disconnectRes.status).toBe(502)
      expect(disconnectRes.headers.get("Cache-Control")).toBe("no-store")
      expect(warn).toHaveBeenCalledOnce()
      const logged = warn.mock.calls[0]?.[0] as Record<string, unknown>
      expect(logged).toMatchObject({
        level: "warn",
        msg: "ws_proxy_upstream_disconnect",
        service: "alook-api",
        pathname: "/api/ws/community",
      })
      expect(JSON.stringify(logged)).not.toContain("secret-query-token")

      warn.mockClear()
      const preAborted = new AbortController()
      preAborted.abort()
      const wsFetch = vi.fn()
      const abortedBefore = await worker.fetch!(
        new Request("https://alook.ai/api/ws/user?userId=u1", {
          headers: { Upgrade: "websocket" },
          signal: preAborted.signal,
        }) as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(abortedBefore.status).toBe(499)
      expect(wsFetch).not.toHaveBeenCalled()

      const midAbort = new AbortController()
      const abortedDuring = await worker.fetch!(
        new Request("https://alook.ai/api/ws/user?userId=u1", {
          headers: { Upgrade: "websocket" },
          signal: midAbort.signal,
        }) as WorkerRequest,
        {
          WS_DO_WORKER: {
            fetch: vi.fn(async () => {
              midAbort.abort()
              throw new DOMException("Aborted", "AbortError")
            }),
          },
        } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(abortedDuring.status).toBe(499)
      expect(warn).not.toHaveBeenCalled()

      await expect(
        worker.fetch!(
          new Request("https://alook.ai/api/ws/user?userId=u1", {
            headers: { Upgrade: "websocket" },
          }) as WorkerRequest,
          {
            WS_DO_WORKER: {
              fetch: vi.fn(async () => {
                throw new TypeError("binding misconfigured")
              }),
            },
          } as unknown as ApiEnv,
          {} as ExecutionContext,
        ),
      ).rejects.toThrow("binding misconfigured")
    } finally {
      warn.mockRestore()
    }
  })

  it("exposes createFactory<AppEnv> defineHandler for typed split handlers", async () => {
    const handler = apiFactory.defineHandler((c) => c.json({ ok: true, id: c.get("requestId") }, 200))
    expect(typeof handler).toBe("function")
  })

  it("wires scheduled() on the worker entrypoint to maintainAccounts(env, ctx)", async () => {
    const maintainSpy = vi.spyOn(accountMaintenance, "maintainAccounts").mockResolvedValue(undefined)
    const fakeEnv = { DB: {} } as unknown as ApiEnv
    const fakeCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext
    const fakeEvent = { cron: "17 * * * *", scheduledTime: Date.now(), noRetry: vi.fn() } as ScheduledController

    try {
      expect(typeof worker.scheduled).toBe("function")
      await worker.scheduled!(fakeEvent, fakeEnv, fakeCtx)
      expect(maintainSpy).toHaveBeenCalledTimes(1)
      expect(maintainSpy).toHaveBeenCalledWith(fakeEnv, fakeCtx)
    } finally {
      maintainSpy.mockRestore()
    }
  })
})
