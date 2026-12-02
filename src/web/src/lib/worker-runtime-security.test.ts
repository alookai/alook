import { expect, it, vi } from "vitest"
import { createWebWorkerHandler } from "./worker-runtime"

it("strips forged internal authorization before any public request reaches OpenNext", async () => {
  const upstream = vi.fn(async (request: Request) => {
    expect(request.headers.has("X-Alook-Internal")).toBe(false)
    return new Response(null, { status: 404 })
  })
  const worker = createWebWorkerHandler({ fetch: upstream })
  for (const path of ["/api/internal/account-maintenance", "/api/internal//account-maintenance", "/api/internal/account-maintenance/"]) {
    const response = await worker.fetch!(new Request(`https://app.test${path}`, {
      method: "POST", headers: { "x-alook-internal": "1" },
    }), {} as CloudflareEnv, {} as ExecutionContext)
    expect(response.status).toBe(404)
  }
  expect(upstream).toHaveBeenCalledTimes(3)
})

it.each([
  ["/api/ws?token=secret-token", "/api/ws", new Error("Network connection lost.")],
  ["/api/ws/community?token=secret-token", "/api/ws/community", new Error("proxy failed", { cause: new Error("Network connection lost.") })],
])("catches WS upstream disconnect on %s, warns without query string, and returns 502", async (rawPath, expectedPathname, err) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const upstream = vi.fn(async () => new Response("should-not-run"))
  const wsFetch = vi.fn(async () => { throw err })
  const worker = createWebWorkerHandler({ fetch: upstream })
  try {
    const response = await worker.fetch!(
      new Request(`https://app.test${rawPath}`, {
        headers: { Upgrade: "websocket" },
      }),
      { WS_DO_WORKER: { fetch: wsFetch } } as unknown as CloudflareEnv,
      {} as ExecutionContext,
    )

    expect(response.status).toBe(502)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(wsFetch).toHaveBeenCalledTimes(1)
    expect(upstream).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = warn.mock.calls[0]?.[0] as Record<string, unknown>
    expect(logged).toMatchObject({
      level: "warn",
      msg: "ws_proxy_upstream_disconnect",
      pathname: expectedPathname,
    })
    expect(JSON.stringify(logged)).not.toContain("secret-token")
  } finally {
    warn.mockRestore()
  }
})

it("rethrows non-disconnect errors from WS_DO_WORKER.fetch", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const worker = createWebWorkerHandler({ fetch: vi.fn() })
  try {
    await expect(
      worker.fetch!(
        new Request("https://app.test/api/ws/community", {
          headers: { Upgrade: "websocket" },
        }),
        { WS_DO_WORKER: { fetch: vi.fn(async () => { throw new TypeError("binding misconfigured") }) } } as unknown as CloudflareEnv,
        {} as ExecutionContext,
      ),
    ).rejects.toThrow("binding misconfigured")
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})
