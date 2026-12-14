import { hc } from "hono/client"
import { describe, expect, it, vi } from "vitest"
import { app, type AppType } from "./app"
import { apiFactory } from "./factory"
import worker from "./index"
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

      const wsFetch = vi.fn(async () => new Response("ws-ok", { status: 200 }))
      const activeWsRes = await worker.fetch!(
        new Request("https://alook.ai/api/ws/community", {
          headers: { Upgrade: "websocket" },
        }) as WorkerRequest,
        { WS_DO_WORKER: { fetch: wsFetch } } as unknown as ApiEnv,
        {} as ExecutionContext,
      )
      expect(activeWsRes.status).toBe(200)
      expect(wsFetch).toHaveBeenCalledOnce()
    } finally {
      appFetchSpy.mockRestore()
    }
  })

  it("forwards /api/ws and /api/ws/* Upgrade requests to WS_DO_WORKER with sanitized headers and excludes /api/ws/token", async () => {
    const seen: Array<{ url: string; internal: string | null; auth: string | null }> = []
    const wsFetch = vi.fn(async (req: Request) => {
      seen.push({
        url: req.url,
        internal: req.headers.get("X-Alook-Internal"),
        auth: req.headers.get("Authorization"),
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
      expect(wsFetch).toHaveBeenCalledTimes(2)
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
})
