import { Hono } from "hono"
import { describe, expect, it, vi } from "vitest"
import { app } from "../app"
import { makeApiEnv } from "../routes/route-test-helpers"
import type { ApiEnv, AppEnv } from "../types"
import { normalizeApiRouteGroup, recordApiRequestAnalytics } from "./analytics"
import { apiErrorHandler, requestIdMiddleware } from "./error-handler"

const SECRET = "test-analytics-middleware-secret"

describe("API global analytics middleware", () => {
  it("normalizes low-cardinality route groups and skips health, analytics, and client-errors", () => {
    expect(normalizeApiRouteGroup("/api/analytics/events")).toBeNull()
    expect(normalizeApiRouteGroup("/api/analytics/events/extra")).toBeNull()
    expect(normalizeApiRouteGroup("/api/client-errors")).toBeNull()
    expect(normalizeApiRouteGroup("/api/health")).toBeNull()
    expect(normalizeApiRouteGroup("/api/health/ready")).toBeNull()
    expect(normalizeApiRouteGroup("/api/health/core")).toBeNull()
    expect(normalizeApiRouteGroup("/api/health/realtime")).toBeNull()
    expect(normalizeApiRouteGroup("/api/health/auth")).toBeNull()
    expect(normalizeApiRouteGroup("/api/health/messaging")).toBeNull()

    expect(normalizeApiRouteGroup("/p/tok_abc")).toBe("public_share")
    expect(normalizeApiRouteGroup("/p")).toBe("public_share")
    expect(normalizeApiRouteGroup("/auth/native/return")).toBe("native_oauth")
    expect(normalizeApiRouteGroup("/c/preview/att_1")).toBe("attachment_preview")
    expect(normalizeApiRouteGroup("/api/public/pages/tok/viewer-token")).toBe("public_pages")
    expect(normalizeApiRouteGroup("/api/community/channels/ch_1/attachments/att_1")).toBe("community_attachments")
    expect(normalizeApiRouteGroup("/api/community/channels/ch_1/messages")).toBe("community_messages")
    expect(normalizeApiRouteGroup("/api/community/channels/ch_1")).toBe("community_channels")
    expect(normalizeApiRouteGroup("/api/community/users/me/attention")).toBe("community_attention")
    expect(normalizeApiRouteGroup("/api/community/users/me/read-state")).toBe("community_read_state")
    expect(normalizeApiRouteGroup("/api/community/users/me/profile")).toBe("community_users")
    expect(normalizeApiRouteGroup("/api/community/channel-ref")).toBe("community_channel_ref")
    expect(normalizeApiRouteGroup("/api/community/")).toBe("community_unknown")
    expect(normalizeApiRouteGroup("/api/community/user@email-secret")).toBe("community_unknown")
    expect(normalizeApiRouteGroup("/api/community/constructor")).toBe("community_unknown")
    expect(normalizeApiRouteGroup("/api/work/threads/wt_1/send")).toBe("api_work")
    expect(normalizeApiRouteGroup("/api/")).toBe("api_unknown")
    expect(normalizeApiRouteGroup("/api/bwh_secret123")).toBe("api_unknown")
    expect(normalizeApiRouteGroup("/api/__proto__")).toBe("api_unknown")
    expect(normalizeApiRouteGroup("/unknown")).toBe("other")
  })

  it("records api.request on 2xx/4xx/5xx/uncaught errors, resolves actorId from context, and skips health", async () => {
    const writeDataPoint = vi.fn()
    const env = makeApiEnv(SECRET, {
      overrides: { ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset },
    })

    const healthRes = await app.request("https://alook.ai/api/health", {}, env)
    expect(healthRes.status).toBe(200)
    expect(writeDataPoint).not.toHaveBeenCalled()

    const mini = new Hono<AppEnv>()
      .onError(apiErrorHandler)
      .use("*", requestIdMiddleware)
      .get("/api/work/ok", (c) => {
        c.set("humanAuth", { userId: "u_human", email: "h@example.com", user: { isBot: false } })
        return c.json({ ok: true })
      })
      .post("/api/community/pages", (c) => {
        c.set("actor", { kind: "bot", userId: "b_1", ownerUserId: "u_owner", machineId: "m_1", isActive: true })
        return c.json({ error: "bad" }, 400)
      })
      .get("/api/community/channels/c1", (c) => {
        c.set("actor", { kind: "human", userId: "u_act", email: "a@example.com" })
        return c.json({ ok: true })
      })
      .get("/api/community/daemon/bots", (c) => {
        c.set("daemonAuth", { userId: "u_daemon", machineId: "m_1", credentialId: "cred_1" })
        return c.json({ ok: true })
      })
      .get("/api/work/boom", () => {
        throw new Error("boom")
      })

    expect((await mini.request("https://alook.ai/api/work/ok", {}, env)).status).toBe(200)
    expect((await mini.request("https://alook.ai/api/community/pages", { method: "POST" }, env)).status).toBe(400)
    expect((await mini.request("https://alook.ai/api/community/channels/c1", {}, env)).status).toBe(200)
    expect((await mini.request("https://alook.ai/api/community/daemon/bots", {}, env)).status).toBe(200)
    expect((await mini.request("https://alook.ai/api/work/boom", {}, env)).status).toBe(500)

    const events = writeDataPoint.mock.calls.map((c) => c[0].blobs)
    expect(events).toEqual([
      ["operation", "api.request", "u_human", "api", "server", expect.any(String), "api_work", "get", "ok", "", ""],
      ["operation", "api.request", "u_owner", "api", "server", expect.any(String), "community_pages", "post", "ok", "http_400", ""],
      ["operation", "api.request", "u_act", "api", "server", expect.any(String), "community_channels", "get", "ok", "", ""],
      ["operation", "api.request", "u_daemon", "api", "server", expect.any(String), "community_daemon", "get", "ok", "", ""],
      ["operation", "api.request", "", "api", "server", expect.any(String), "api_work", "get", "error", "http_500", ""],
    ])

    const fakeCtx = {
      req: { path: "/api/health", method: "GET" },
      env: env as ApiEnv,
      get: () => undefined,
    } as unknown as Parameters<typeof recordApiRequestAnalytics>[0]
    expect(recordApiRequestAnalytics(fakeCtx, Date.now(), 200)).toBe(false)
  })
})
