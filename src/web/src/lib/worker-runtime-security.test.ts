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

it("resolves with 499 when request.signal aborts before OpenNext resolves (prevents workerd hung cancel)", async () => {
  const ac = new AbortController()
  const lateCancel = vi.fn(async () => {})
  let forwardedSignal: AbortSignal | undefined
  let resolveOpenNext!: (res: Response) => void
  const upstream = vi.fn(
    (req: Request) => {
      forwardedSignal = req.signal
      return new Promise<Response>((resolve) => {
        resolveOpenNext = resolve
      })
    },
  )
  const worker = createWebWorkerHandler({ fetch: upstream })

  const pending = worker.fetch!(
    new Request("https://app.test/api/community/channels/c1/attachments/att_1", {
      signal: ac.signal,
    }),
    {} as CloudflareEnv,
    {} as ExecutionContext,
  )
  expect(forwardedSignal?.aborted).toBe(false)
  ac.abort()
  const response = await pending

  expect(forwardedSignal?.aborted).toBe(true)
  expect(response.status).toBe(499)
  expect(response.headers.get("Cache-Control")).toBe("no-store")
  expect(upstream).toHaveBeenCalledTimes(1)

  // If OpenNext resolves later with a streamed body, cancel it cleanly to avoid leaking the stream.
  resolveOpenNext(new Response(new ReadableStream({ cancel: lateCancel }), { status: 200 }))
  await Promise.resolve()
  await Promise.resolve()
  expect(lateCancel).toHaveBeenCalledOnce()
})

it("short-circuits pre-aborted requests with 499 without calling OpenNext", async () => {
  const ac = new AbortController()
  ac.abort()
  const upstream = vi.fn(async () => new Response("should-not-run"))
  const worker = createWebWorkerHandler({ fetch: upstream })

  const response = await worker.fetch!(
    new Request("https://app.test/api/community/channels/c1/attachments/att_1", {
      signal: ac.signal,
    }),
    {} as CloudflareEnv,
    {} as ExecutionContext,
  )

  expect(response.status).toBe(499)
  expect(response.headers.get("Cache-Control")).toBe("no-store")
  expect(upstream).not.toHaveBeenCalled()
})

it("returns 499 when OpenNext rejects with Network connection lost after client abort, and still rethrows non-abort errors", async () => {
  const ac = new AbortController()
  const worker = createWebWorkerHandler({
    fetch: async () => {
      ac.abort()
      throw new Error("Network connection lost.")
    },
  })
  const aborted = await worker.fetch!(
    new Request("https://app.test/api/community/channels/c1/attachments/att_1", {
      signal: ac.signal,
    }),
    {} as CloudflareEnv,
    {} as ExecutionContext,
  )
  expect(aborted.status).toBe(499)
  expect(aborted.headers.get("Cache-Control")).toBe("no-store")

  const failingWorker = createWebWorkerHandler({
    fetch: async () => {
      throw new Error("Network connection lost.")
    },
  })
  await expect(
    failingWorker.fetch!(
      new Request("https://app.test/api/community/channels/c1/attachments/att_1"),
      {} as CloudflareEnv,
      {} as ExecutionContext,
    ),
  ).rejects.toThrow("Network connection lost.")
})

it("handles synchronous abort inside openNextFetch, downstream AbortError rejection, and WS handshake AbortError as 499", async () => {
  // 1. Synchronous abort during openNextFetch before returning an unresolved Promise
  const syncAc = new AbortController()
  const syncWorker = createWebWorkerHandler({
    fetch: () => {
      syncAc.abort()
      return new Promise<Response>(() => {})
    },
  })
  const syncRes = await syncWorker.fetch!(
    new Request("https://app.test/api/community/channels/c1/attachments/att_1", { signal: syncAc.signal }),
    {} as CloudflareEnv,
    {} as ExecutionContext,
  )
  expect(syncRes.status).toBe(499)

  // 2. Downstream listener rejects with AbortError on client disconnect
  const abortErrAc = new AbortController()
  const abortErrWorker = createWebWorkerHandler({
    fetch: (req) =>
      new Promise<Response>((_resolve, reject) => {
        req.signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"))
        })
      }),
  })
  const abortErrPending = abortErrWorker.fetch!(
    new Request("https://app.test/api/community/channels/c1/attachments/att_1", { signal: abortErrAc.signal }),
    {} as CloudflareEnv,
    {} as ExecutionContext,
  )
  abortErrAc.abort()
  const abortErrRes = await abortErrPending
  expect(abortErrRes.status).toBe(499)

  // 3. WS upgrade handshake AbortError on client disconnect returns 499 (no uncaught error, no false 502 warn)
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const wsAc = new AbortController()
  const wsWorker = createWebWorkerHandler({ fetch: vi.fn() })
  try {
    const wsPending = wsWorker.fetch!(
      new Request("https://app.test/api/ws/community", {
        headers: { Upgrade: "websocket" },
        signal: wsAc.signal,
      }),
      {
        WS_DO_WORKER: {
          fetch: (req: Request) =>
            new Promise<Response>((_resolve, reject) => {
              req.signal.addEventListener("abort", () => {
                reject(new DOMException("The operation was aborted.", "AbortError"))
              })
            }),
        },
      } as unknown as CloudflareEnv,
      {} as ExecutionContext,
    )
    wsAc.abort()
    const wsRes = await wsPending
    expect(wsRes.status).toBe(499)
    expect(wsRes.headers.get("Cache-Control")).toBe("no-store")
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

it("returns zero-I/O 404 for retired /api/daemon/* and /api/ws/daemon without touching OpenNext or WS_DO_WORKER, while keeping /api/daemon/latest-version and active /api/ws/* paths", async () => {
  const openNextFetch = vi.fn(async () => new Response("ok", { status: 200 }))
  const wsFetch = vi.fn(async () => new Response("ws-ok", { status: 200 }))
  const worker = createWebWorkerHandler({ fetch: openNextFetch })
  const env = { WS_DO_WORKER: { fetch: wsFetch } } as unknown as CloudflareEnv

  for (const [method, path, headers] of [
    ["POST", "/api/daemon/tasks/poll", {}],
    ["POST", "/api/daemon/heartbeat", {}],
    ["POST", "/api/daemon/sweep", {}],
    ["POST", "/api/daemon//tasks/poll", {}],
    ["GET", "/api/daemon", {}],
    ["GET", "/api/ws/daemon", { Upgrade: "websocket" }],
    ["GET", "/api/ws/daemon/extra", { Upgrade: "websocket" }],
    ["GET", "/api/ws/daemon", {}],
  ] as const) {
    const res = await worker.fetch!(
      new Request(`https://app.test${path}`, { method, headers }),
      env,
      {} as ExecutionContext,
    )
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
  }
  expect(openNextFetch).not.toHaveBeenCalled()
  expect(wsFetch).not.toHaveBeenCalled()

  // Active /api/daemon/latest-version still routes to OpenNext.
  const latestRes = await worker.fetch!(
    new Request("https://app.test/api/daemon/latest-version", { method: "GET" }),
    env,
    {} as ExecutionContext,
  )
  expect(latestRes.status).toBe(200)
  expect(openNextFetch).toHaveBeenCalledTimes(1)
  expect(wsFetch).not.toHaveBeenCalled()

  // Active /api/ws/community-daemon and /api/ws/user upgrades still route to WS_DO_WORKER.
  for (const wsPath of ["/api/ws/community-daemon", "/api/ws/user"]) {
    const res = await worker.fetch!(
      new Request(`https://app.test${wsPath}`, { headers: { Upgrade: "websocket" } }),
      env,
      {} as ExecutionContext,
    )
    expect(res.status).toBe(200)
  }
  expect(wsFetch).toHaveBeenCalledTimes(2)
  expect(openNextFetch).toHaveBeenCalledTimes(1)
})
