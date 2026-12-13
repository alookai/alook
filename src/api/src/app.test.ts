import { hc } from "hono/client"
import { describe, expect, it, vi } from "vitest"
import { app, type AppType } from "./app"
import { apiFactory } from "./factory"
import worker from "./index"
import type { ApiEnv } from "./types"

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
        }) as Parameters<NonNullable<ExportedHandler<ApiEnv>["fetch"]>>[0],
        {} as ApiEnv,
        {} as ExecutionContext,
      )
      expect(response.status).toBe(200)
      expect(seenHeaders).toEqual([null])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("rejects non-public-page API routes on the alook.page host with 404", async () => {
    const blocked = await worker.fetch!(
      new Request("https://alook.page/api/health") as Parameters<NonNullable<ExportedHandler<ApiEnv>["fetch"]>>[0],
      {} as ApiEnv,
      {} as ExecutionContext,
    )
    expect(blocked.status).toBe(404)
    expect(blocked.headers.get("Cache-Control")).toBe("no-store")
  })

  it("exposes createFactory<AppEnv> defineHandler for typed split handlers", async () => {
    const handler = apiFactory.defineHandler((c) => c.json({ ok: true, id: c.get("requestId") }, 200))
    expect(typeof handler).toBe("function")
  })
})
