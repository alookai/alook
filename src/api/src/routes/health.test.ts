import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { app } from "../app"
import * as betterAuthService from "../services/better-auth"
import {
  getApiPublicProbe,
  getApiReadiness,
  resetApiReadinessCacheForTests,
} from "../services/health"
import type { ApiEnv, ApiPublicHealthProbe } from "../types"
import { createRouteRequester, makeApiEnv } from "./route-test-helpers"

const SECRET = "health-ready-test-secret-32chars!!"

type WsFetchFn = NonNullable<NonNullable<Parameters<typeof makeApiEnv>[1]>["wsFetch"]>

function makeMockD1(firstImpl: () => Promise<{ ok: number } | null> = async () => ({ ok: 1 })) {
  const first = vi.fn(firstImpl)
  const prepare = vi.fn(() => ({ first }))
  const batch = vi.fn(async () => [])
  const exec = vi.fn(async () => ({ count: 0, duration: 0 }))
  const dump = vi.fn(async () => new ArrayBuffer(0))
  const withSession = vi.fn(() => ({ prepare, batch }))
  return {
    db: { prepare, batch, exec, dump, withSession } as unknown as D1Database,
    first,
    prepare,
    batch,
    exec,
    withSession,
  }
}

describe("GET /api/health and /api/health/ready", () => {
  let wsFetch: ReturnType<typeof vi.fn<WsFetchFn>>
  let d1Mock: ReturnType<typeof makeMockD1>
  let env: ApiEnv
  let req: ReturnType<typeof createRouteRequester>

  beforeEach(() => {
    resetApiReadinessCacheForTests()
    wsFetch = vi.fn<WsFetchFn>(async () => Response.json({
      ok: true,
      service: "alook-ws-do",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      versionId: "ws-ver-1",
      versionTimestamp: "2026-12-22T00:00:00Z",
    }))
    d1Mock = makeMockD1()
    env = makeApiEnv(SECRET, {
      wsFetch,
      overrides: {
        DB: d1Mock.db,
        ALOOK_INTERNAL_TOKEN: "internal-ready-secret",
        CF_VERSION_METADATA: {
          id: "api-ver-1",
          tag: "",
          timestamp: "2026-12-22T00:00:00Z",
        },
      },
    })
    req = createRouteRequester(app, SECRET, { makeEnv: () => env })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("keeps GET /api/health fast, unchanged, and non-cacheable", async () => {
    const res = await req.raw("GET", "/api/health")
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    await expect(res.json()).resolves.toEqual({ status: "ok" })
    expect(wsFetch).not.toHaveBeenCalled()
    expect(d1Mock.prepare).not.toHaveBeenCalled()

    const headRes = await req.raw("HEAD", "/api/health")
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("Cache-Control")).toBe("no-store")
    expect(await headRes.text()).toBe("")
  })

  it("returns 200 with no-store, version IDs, and zero sensitive fields when API, ws-do, and D1 are healthy", async () => {
    const res = await req.raw("GET", "/api/health/ready")
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toEqual({
      ok: true,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId: "api-ver-1",
      wsVersionId: "ws-ver-1",
      wsSchemaVersion: BUSINESS_SCHEMA_VERSION,
      checks: { api: true, wsDo: true, d1: true },
    })
    expect(Object.keys(body).sort()).toEqual([
      "apiVersionId",
      "checks",
      "ok",
      "schemaVersion",
      "wsSchemaVersion",
      "wsVersionId",
    ])
    expect(JSON.stringify(body)).not.toContain("internal-ready-secret")
    expect(JSON.stringify(body)).not.toContain("2026-12-22")

    expect(wsFetch).toHaveBeenCalledOnce()
    const [calledUrl, calledInit] = wsFetch.mock.calls[0]!
    expect(new URL(String(calledUrl)).pathname).toBe("/internal/ready")
    expect(new Headers(calledInit?.headers).get("Authorization")).toBe("Bearer internal-ready-secret")
    expect(d1Mock.withSession).toHaveBeenCalledWith("first-unconstrained")
    expect(d1Mock.prepare).toHaveBeenCalledWith("SELECT 1 AS ok")

    const headRes = await req.raw("HEAD", "/api/health/ready")
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("Cache-Control")).toBe("no-store")
    expect(await headRes.text()).toBe("")
  })

  it("returns 503 ws_do_unreachable when ws-do fetch throws", async () => {
    wsFetch.mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
    const res = await req.raw("GET", "/api/health/ready")
    expect(res.status).toBe(503)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    await expect(res.json()).resolves.toEqual({
      ok: false,
      reason: "ws_do_unreachable",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId: "api-ver-1",
      wsVersionId: null,
      wsSchemaVersion: null,
      checks: { api: true, wsDo: false, d1: true },
    })
  })

  it("returns 503 ws_do_unhealthy and cancels unread body on non-ok or invalid JSON from ws-do", async () => {
    const cancelSpy = vi.fn(async () => undefined)
    const nonOkResponse = new Response("upstream failure", { status: 500 })
    Object.defineProperty(nonOkResponse, "body", {
      value: { cancel: cancelSpy },
    })
    wsFetch.mockResolvedValueOnce(nonOkResponse)

    const nonOkRes = await req.raw("GET", "/api/health/ready")
    expect(nonOkRes.status).toBe(503)
    expect(nonOkRes.headers.get("Cache-Control")).toBe("no-store")
    expect(cancelSpy).toHaveBeenCalledOnce()
    await expect(nonOkRes.json()).resolves.toEqual({
      ok: false,
      reason: "ws_do_unhealthy",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId: "api-ver-1",
      wsVersionId: null,
      wsSchemaVersion: null,
      checks: { api: true, wsDo: false, d1: true },
    })

    wsFetch.mockResolvedValueOnce(new Response("{not-json", { status: 200 }))
    const badJsonRes = await req.raw("GET", "/api/health/ready")
    expect(badJsonRes.status).toBe(503)
    await expect(badJsonRes.json()).resolves.toMatchObject({
      ok: false,
      reason: "ws_do_unhealthy",
      checks: { api: true, wsDo: false, d1: true },
    })
  })

  it("returns 503 schema_mismatch when ws-do schemaVersion disagrees with API schemaVersion", async () => {
    const laggingSchema = BUSINESS_SCHEMA_VERSION - 1
    wsFetch.mockResolvedValueOnce(Response.json({
      ok: true,
      service: "alook-ws-do",
      schemaVersion: laggingSchema,
      versionId: "ws-ver-old",
      versionTimestamp: null,
    }))

    const res = await req.raw("GET", "/api/health/ready")
    expect(res.status).toBe(503)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    await expect(res.json()).resolves.toEqual({
      ok: false,
      reason: "schema_mismatch",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId: "api-ver-1",
      wsVersionId: "ws-ver-old",
      wsSchemaVersion: laggingSchema,
      checks: { api: true, wsDo: false, d1: true },
    })
  })

  it("returns 503 d1_unhealthy when D1 query fails or returns unexpected row", async () => {
    d1Mock.first.mockRejectedValueOnce(new Error("D1_ERROR: database busy"))
    const res = await req.raw("GET", "/api/health/ready")
    expect(res.status).toBe(503)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    await expect(res.json()).resolves.toEqual({
      ok: false,
      reason: "d1_unhealthy",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId: "api-ver-1",
      wsVersionId: "ws-ver-1",
      wsSchemaVersion: BUSINESS_SCHEMA_VERSION,
      checks: { api: true, wsDo: true, d1: false },
    })
  })

  it("bounds hanging D1 probes to 3000ms and clears timers cleanly in finally", async () => {
    vi.useFakeTimers()
    d1Mock.first.mockImplementationOnce(() => new Promise(() => {}))

    const pending = getApiReadiness(env)
    await vi.advanceTimersByTimeAsync(3_000)
    const result = await pending

    expect(result).toEqual({
      status: 503,
      body: {
        ok: false,
        reason: "d1_unhealthy",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        apiVersionId: "api-ver-1",
        wsVersionId: "ws-ver-1",
        wsSchemaVersion: BUSINESS_SCHEMA_VERSION,
        checks: { api: true, wsDo: true, d1: false },
      },
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("caches only 200 ok responses for 1000ms and never caches 503", async () => {
    const first = await getApiReadiness(env, 10_000)
    expect(first.status).toBe(200)
    expect(wsFetch).toHaveBeenCalledTimes(1)
    expect(d1Mock.first).toHaveBeenCalledTimes(1)

    const cached = await getApiReadiness(env, 10_999)
    expect(cached.status).toBe(200)
    expect(wsFetch).toHaveBeenCalledTimes(1)
    expect(d1Mock.first).toHaveBeenCalledTimes(1)

    wsFetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
    const expiredFail = await getApiReadiness(env, 11_000)
    expect(expiredFail.status).toBe(503)
    expect(wsFetch).toHaveBeenCalledTimes(2)
    expect(d1Mock.first).toHaveBeenCalledTimes(2)

    // 503 is never cached: immediate retry at the same timestamp probes live and flips to 200.
    const immediateRecovery = await getApiReadiness(env, 11_000)
    expect(immediateRecovery.status).toBe(200)
    expect(wsFetch).toHaveBeenCalledTimes(3)
    expect(d1Mock.first).toHaveBeenCalledTimes(3)
  })
})

describe("GET/HEAD /api/health/{core,realtime,auth,messaging}", () => {
  let wsFetch: ReturnType<typeof vi.fn<WsFetchFn>>
  let emailFetch: ReturnType<typeof vi.fn<WsFetchFn>>
  let queueFetch: ReturnType<typeof vi.fn<WsFetchFn>>
  let writeDataPoint: ReturnType<typeof vi.fn>
  let d1Mock: ReturnType<typeof makeMockD1>
  let env: ApiEnv
  let req: ReturnType<typeof createRouteRequester>

  beforeEach(() => {
    resetApiReadinessCacheForTests()
    wsFetch = vi.fn<WsFetchFn>(async () => Response.json({
      ok: true,
      service: "alook-ws-do",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      versionId: "ws-ver-1",
      versionTimestamp: "2026-12-22T00:00:00Z",
    }))
    emailFetch = vi.fn<WsFetchFn>(async () => Response.json({ status: "ok" }))
    queueFetch = vi.fn<WsFetchFn>(async () => Response.json({ status: "ok" }))
    writeDataPoint = vi.fn()
    d1Mock = makeMockD1()
    env = makeApiEnv(SECRET, {
      wsFetch,
      overrides: {
        DB: d1Mock.db,
        EMAIL_WORKER: { fetch: emailFetch } as unknown as Fetcher,
        QUEUE_WORKER: { fetch: queueFetch } as unknown as Fetcher,
        ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
        ALOOK_INTERNAL_TOKEN: "internal-ready-secret",
        BETTER_AUTH_URL: "https://alook.ai",
        CF_VERSION_METADATA: {
          id: "api-ver-1",
          tag: "",
          timestamp: "2026-12-22T00:00:00Z",
        },
      },
    })
    req = createRouteRequester(app, SECRET, { makeEnv: () => env })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each<ApiPublicHealthProbe>(["core", "realtime", "auth", "messaging"])(
    "serves 200 { ok: true } with no-store, HEAD support, and 0 WAE writes for /api/health/%s",
    async (probe) => {
      const res = await req.raw("GET", `/api/health/${probe}`)
      expect(res.status).toBe(200)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      const body = (await res.json()) as Record<string, unknown>
      expect(body).toEqual({ ok: true })
      expect(Object.keys(body)).toEqual(["ok"])

      const headRes = await req.raw("HEAD", `/api/health/${probe}`)
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get("Cache-Control")).toBe("no-store")
      expect(await headRes.text()).toBe("")

      expect(writeDataPoint).not.toHaveBeenCalled()
    },
  )

  it("verifies /api/health/auth exercises Better Auth /ok with 0 D1 calls and fails closed on errors/timeout", async () => {
    const healthy = await req.raw("GET", "/api/health/auth")
    expect(healthy.status).toBe(200)
    await expect(healthy.json()).resolves.toEqual({ ok: true })
    expect(d1Mock.prepare).not.toHaveBeenCalled()
    expect(d1Mock.withSession).not.toHaveBeenCalled()

    resetApiReadinessCacheForTests()
    const cancelSpy = vi.fn(async () => undefined)
    const failingRes = new Response("secret internal auth traceback", { status: 500 })
    Object.defineProperty(failingRes, "body", { value: { cancel: cancelSpy } })
    const getAuthSpy = vi.spyOn(betterAuthService, "getAuth")
    getAuthSpy.mockReturnValueOnce({
      handler: vi.fn(async () => failingRes),
    } as unknown as betterAuthService.ApiAuthInstance)

    const nonOk = await req.raw("GET", "/api/health/auth")
    expect(nonOk.status).toBe(503)
    expect(nonOk.headers.get("Cache-Control")).toBe("no-store")
    expect(cancelSpy).toHaveBeenCalledOnce()
    const nonOkBody = (await nonOk.json()) as Record<string, unknown>
    expect(nonOkBody).toEqual({ ok: false })
    expect(Object.keys(nonOkBody)).toEqual(["ok"])
    expect(JSON.stringify(nonOkBody)).not.toContain("secret")

    getAuthSpy.mockReturnValueOnce({
      handler: vi.fn(async () => Response.json({ ok: false })),
    } as unknown as betterAuthService.ApiAuthInstance)
    const badPayload = await req.raw("GET", "/api/health/auth")
    expect(badPayload.status).toBe(503)
    await expect(badPayload.json()).resolves.toEqual({ ok: false })

    getAuthSpy.mockImplementationOnce(() => {
      throw new Error("BETTER_AUTH_SECRET missing")
    })
    const threw = await req.raw("GET", "/api/health/auth")
    expect(threw.status).toBe(503)
    await expect(threw.json()).resolves.toEqual({ ok: false })

    vi.useFakeTimers()
    let receivedSignal: AbortSignal | undefined
    getAuthSpy.mockReturnValueOnce({
      handler: vi.fn((request: Request) => {
        receivedSignal = request.signal
        return new Promise<Response>(() => {})
      }),
    } as unknown as betterAuthService.ApiAuthInstance)

    const pending = getApiPublicProbe(env, "auth")
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(pending).resolves.toEqual({ status: 503, body: { ok: false } })
    expect(receivedSignal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("returns 503 { ok: false } without internal fields on /api/health/core and /api/health/realtime failures", async () => {
    d1Mock.first.mockRejectedValueOnce(new Error("D1_ERROR: internal table leak"))
    const coreFail = await req.raw("GET", "/api/health/core")
    expect(coreFail.status).toBe(503)
    expect(coreFail.headers.get("Cache-Control")).toBe("no-store")
    const coreBody = (await coreFail.json()) as Record<string, unknown>
    expect(coreBody).toEqual({ ok: false })
    expect(Object.keys(coreBody)).toEqual(["ok"])

    wsFetch.mockResolvedValueOnce(Response.json({
      ok: true,
      service: "alook-ws-do",
      schemaVersion: BUSINESS_SCHEMA_VERSION - 1,
      versionId: "ws-ver-old",
    }))
    const realtimeFail = await req.raw("GET", "/api/health/realtime")
    expect(realtimeFail.status).toBe(503)
    expect(realtimeFail.headers.get("Cache-Control")).toBe("no-store")
    const realtimeBody = (await realtimeFail.json()) as Record<string, unknown>
    expect(realtimeBody).toEqual({ ok: false })
    expect(Object.keys(realtimeBody)).toEqual(["ok"])
    expect(JSON.stringify(realtimeBody)).not.toContain("ws-ver-old")
    expect(JSON.stringify(realtimeBody)).not.toContain("schema_mismatch")
    expect(writeDataPoint).not.toHaveBeenCalled()
  })

  it("probes EMAIL_WORKER and QUEUE_WORKER /health and fails closed when missing, non-2xx, or timed out", async () => {
    const emailCancel = vi.fn(async () => undefined)
    const queueCancel = vi.fn(async () => undefined)
    const emailOk = Response.json({ status: "ok" })
    const queueOk = Response.json({ status: "ok" })
    Object.defineProperty(emailOk, "body", { value: { cancel: emailCancel } })
    Object.defineProperty(queueOk, "body", { value: { cancel: queueCancel } })
    emailFetch.mockResolvedValueOnce(emailOk)
    queueFetch.mockResolvedValueOnce(queueOk)

    const okRes = await req.raw("GET", "/api/health/messaging")
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ ok: true })
    expect(emailFetch).toHaveBeenCalledWith(
      "http://internal/health",
      expect.objectContaining({ method: "GET" }),
    )
    expect(queueFetch).toHaveBeenCalledWith(
      "http://internal/health",
      expect.objectContaining({ method: "GET" }),
    )
    expect(emailCancel).toHaveBeenCalledOnce()
    expect(queueCancel).toHaveBeenCalledOnce()

    resetApiReadinessCacheForTests()
    const missingEmailEnv = { ...env, EMAIL_WORKER: undefined }
    const missingEmailRes = await req.raw("GET", "/api/health/messaging", { env: missingEmailEnv })
    expect(missingEmailRes.status).toBe(503)
    expect(missingEmailRes.headers.get("Cache-Control")).toBe("no-store")
    const missingEmailBody = (await missingEmailRes.json()) as Record<string, unknown>
    expect(missingEmailBody).toEqual({ ok: false })
    expect(Object.keys(missingEmailBody)).toEqual(["ok"])

    const missingQueueEnv = { ...env, QUEUE_WORKER: undefined }
    const missingQueueRes = await req.raw("GET", "/api/health/messaging", { env: missingQueueEnv })
    expect(missingQueueRes.status).toBe(503)
    await expect(missingQueueRes.json()).resolves.toEqual({ ok: false })

    emailFetch.mockResolvedValueOnce(new Response("email down", { status: 500 }))
    const emailDownRes = await req.raw("GET", "/api/health/messaging")
    expect(emailDownRes.status).toBe(503)
    await expect(emailDownRes.json()).resolves.toEqual({ ok: false })

    queueFetch.mockRejectedValueOnce(new Error("queue unreachable"))
    const queueThrowRes = await req.raw("GET", "/api/health/messaging")
    expect(queueThrowRes.status).toBe(503)
    await expect(queueThrowRes.json()).resolves.toEqual({ ok: false })

    vi.useFakeTimers()
    let aborted = false
    queueFetch.mockImplementationOnce((_input, init) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true
      })
      return new Promise<Response>(() => {})
    })
    const timedOut = getApiPublicProbe(env, "messaging")
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(timedOut).resolves.toEqual({ status: 503, body: { ok: false } })
    expect(aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("caches healthy public sub-probes for 1000ms per probe and never caches 503", async () => {
    const first = await getApiPublicProbe(env, "core", 20_000)
    expect(first).toEqual({ status: 200, body: { ok: true } })
    expect(d1Mock.first).toHaveBeenCalledTimes(1)

    const cached = await getApiPublicProbe(env, "core", 20_999)
    expect(cached).toEqual({ status: 200, body: { ok: true } })
    expect(d1Mock.first).toHaveBeenCalledTimes(1)

    // Independent probe is not affected by core's cache entry.
    const messaging = await getApiPublicProbe(env, "messaging", 20_999)
    expect(messaging).toEqual({ status: 200, body: { ok: true } })
    expect(emailFetch).toHaveBeenCalledTimes(1)
    expect(queueFetch).toHaveBeenCalledTimes(1)

    d1Mock.first.mockRejectedValueOnce(new Error("D1 timeout"))
    const failed = await getApiPublicProbe(env, "core", 21_000)
    expect(failed).toEqual({ status: 503, body: { ok: false } })
    expect(d1Mock.first).toHaveBeenCalledTimes(2)

    // 503 is never cached: immediate retry at the same timestamp recovers to 200.
    const recovered = await getApiPublicProbe(env, "core", 21_000)
    expect(recovered).toEqual({ status: 200, body: { ok: true } })
    expect(d1Mock.first).toHaveBeenCalledTimes(3)
  })
})
