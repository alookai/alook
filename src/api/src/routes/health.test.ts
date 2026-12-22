import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { app } from "../app"
import { getApiReadiness, resetApiReadinessCacheForTests } from "../services/health"
import type { ApiEnv } from "../types"
import { createRouteRequester, makeApiEnv } from "./route-test-helpers"

const SECRET = "health-ready-test-secret-32chars!!"

type WsFetchFn = NonNullable<NonNullable<Parameters<typeof makeApiEnv>[1]>["wsFetch"]>

function makeMockD1(firstImpl: () => Promise<{ ok: number } | null> = async () => ({ ok: 1 })) {
  const first = vi.fn(firstImpl)
  const prepare = vi.fn(() => ({ first }))
  const withSession = vi.fn(() => ({ prepare }))
  return {
    db: { prepare, withSession } as unknown as D1Database,
    first,
    prepare,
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

  it("keeps GET /api/health fast and unchanged", async () => {
    const res = await req.raw("GET", "/api/health")
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ status: "ok" })
    expect(wsFetch).not.toHaveBeenCalled()
    expect(d1Mock.prepare).not.toHaveBeenCalled()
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
