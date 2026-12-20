import { describe, expect, it } from "vitest"
import { getRouterSharedMocks, useRouterSuite } from "../__mocks__/router-suite-helper"
import { resolveRateLimitShardName } from "../rate-limit-sharding"
import { handleRateLimit } from "./rate-limit"

const { loggerMocks, mockHashCredential, mockDoNameFromHash, mockGetActiveDoNamesForMachine } = getRouterSharedMocks()

describe("ws-do router", () => {
  const suite = useRouterSuite()

  describe("POST /rate-limit/check", () => {
    it("returns the exact invalid-json response", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/check", {
        method: "POST",
        body: "not-json",
      }), suite.env as any)

      expect(res.status).toBe(400)
      expect(await res.text()).toBe("invalid json")
      expect(suite.rateLimitMock.stubFetch).not.toHaveBeenCalled()
    })

    it("requires a non-empty name", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/check", {
        method: "POST",
        body: JSON.stringify({ key: "user-1", windowMs: 1_000, max: 2 }),
      }), suite.env as any)

      expect(res.status).toBe(400)
      expect(await res.text()).toBe("name required")
      expect(suite.rateLimitMock.stubFetch).not.toHaveBeenCalled()
    })

    it("requires a non-empty key", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/check", {
        method: "POST",
        body: JSON.stringify({ name: "message", key: "", windowMs: 1_000, max: 2 }),
      }), suite.env as any)

      expect(res.status).toBe(400)
      expect(await res.text()).toBe("key required")
      expect(suite.rateLimitMock.stubFetch).not.toHaveBeenCalled()
    })

    it("rejects non-positive or non-finite windowMs and max before selecting any DO", async () => {
      for (const payload of [
        { name: "message", key: "user-1", windowMs: 0, max: 2 },
        { name: "message", key: "user-1", windowMs: -1, max: 2 },
        { name: "message", key: "user-1", windowMs: "1000", max: 2 },
        { name: "message", key: "user-1", windowMs: 1_000, max: 0 },
        { name: "message", key: "user-1", windowMs: 1_000, max: -5 },
        { name: "message", key: "user-1", windowMs: 1_000 },
      ]) {
        const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/check", {
          method: "POST",
          body: JSON.stringify(payload),
        }), suite.env as any)

        expect(res.status).toBe(400)
        expect(await res.text()).toBe("windowMs and max must be positive numbers")
      }
      expect(suite.rateLimitMock.idFromName).not.toHaveBeenCalled()
      expect(suite.rateLimitMock.stubFetch).not.toHaveBeenCalled()
    })

    it("routes short fixed windows (<= 60s) to a deterministic wnam-shard DO via /check-sharded", async () => {
      suite.rateLimitMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ allowed: true }), {
        status: 201,
        headers: { "x-rate-limit": "ok" },
      }))
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "message", key: "user-1", windowMs: 12_345, max: 7 }),
      }), suite.env as any)

      expect(suite.rateLimitMock.idFromName).toHaveBeenCalledWith(resolveRateLimitShardName("message", "user-1"))
      expect(suite.rateLimitMock.get).toHaveBeenCalledWith("mock-do-id", { locationHint: "wnam" })
      const internal = suite.rateLimitMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/check-sharded")
      expect(internal.method).toBe("POST")
      expect(internal.headers.get("content-type")).toBe("application/json")
      expect(await internal.json()).toEqual({ scope: "message", key: "user-1", windowMs: 12_345, max: 7 })
      expect(res.status).toBe(201)
      expect(res.headers.get("x-rate-limit")).toBe("ok")
      expect(await res.json()).toEqual({ allowed: true })
    })

    it("keeps long fixed windows (> 60s) on durable per-key wnam: DOs via /check", async () => {
      suite.rateLimitMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ allowed: true }), {
        status: 200,
      }))
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "community:feedback", key: "user-1", windowMs: 3_600_000, max: 10 }),
      }), suite.env as any)

      expect(suite.rateLimitMock.idFromName).toHaveBeenCalledWith("wnam:community:feedback:user-1")
      expect(suite.rateLimitMock.get).toHaveBeenCalledWith("mock-do-id", { locationHint: "wnam" })
      const internal = suite.rateLimitMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/check")
      expect(await internal.json()).toEqual({ windowMs: 3_600_000, max: 10 })
      expect(res.status).toBe(200)
    })

    it("routes webhook:coalesce windows up to 1h (120s and 3600s) to wnam-shard DOs via /check-sharded without creating per-key durable DOs", async () => {
      for (const windowMs of [120_000, 3_600_000]) {
        suite.rateLimitMock.idFromName.mockClear()
        suite.rateLimitMock.stubFetch.mockClear()
        suite.rateLimitMock.stubFetch.mockResolvedValueOnce(
          new Response(JSON.stringify({ allowed: true }), { status: 200 }),
        )
        const res = await suite.handler.fetch(
          new Request("http://localhost/rate-limit/check", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "webhook:coalesce", key: "wh_1:abc", windowMs, max: 1 }),
          }),
          suite.env as any,
        )
        expect(res.status).toBe(200)
        expect(suite.rateLimitMock.idFromName).toHaveBeenCalledWith(
          resolveRateLimitShardName("webhook:coalesce", "wh_1:abc"),
        )
        const internal = suite.rateLimitMock.stubFetch.mock.calls[0][0] as Request
        expect(internal.url).toBe("http://internal/check-sharded")
        expect(await internal.json()).toEqual({
          scope: "webhook:coalesce",
          key: "wh_1:abc",
          windowMs,
          max: 1,
        })
      }

      // Long-window unauthenticated policies (e.g. auth:otpSendDomain 1h) route to bounded wnam-shard DOs
      for (const [name, key, windowMs, max] of [
        ["auth:otpSendDomain", "domain_hash_1", 3_600_000, 3],
        ["auth:otpSendIp", "ip_hash_1", 600_000, 20],
        ["auth:otpVerifyIp", "ip_hash_2", 900_000, 15],
        ["newsletter:subscribe", "ip_hash_3", 3_600_000, 10],
      ] as const) {
        suite.rateLimitMock.idFromName.mockClear()
        suite.rateLimitMock.stubFetch.mockClear()
        suite.rateLimitMock.stubFetch.mockResolvedValueOnce(
          new Response(JSON.stringify({ allowed: true }), { status: 200 }),
        )
        const unauthRes = await suite.handler.fetch(
          new Request("http://localhost/rate-limit/check", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name, key, windowMs, max }),
          }),
          suite.env as any,
        )
        expect(unauthRes.status, name).toBe(200)
        expect(suite.rateLimitMock.idFromName).toHaveBeenCalledWith(resolveRateLimitShardName(name, key))
        expect((suite.rateLimitMock.stubFetch.mock.calls[0][0] as Request).url).toBe("http://internal/check-sharded")
      }

      // Oversized windowMs on sharded-only policies returns 400 instead of creating durable per-key DOs
      suite.rateLimitMock.idFromName.mockClear()
      suite.rateLimitMock.stubFetch.mockClear()
      const overflowRes = await suite.handler.fetch(
        new Request("http://localhost/rate-limit/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "auth:otpSend", key: "email_hash", windowMs: 120_000, max: 5 }),
        }),
        suite.env as any,
      )
      expect(overflowRes.status).toBe(400)
      expect(await overflowRes.text()).toBe("windowMs exceeds sharded policy limit")
      expect(suite.rateLimitMock.idFromName).not.toHaveBeenCalled()
      expect(suite.rateLimitMock.stubFetch).not.toHaveBeenCalled()
    })

    it("returns 503 and logs warn without raw key on RATE_LIMIT_DO disconnect", async () => {
      suite.rateLimitMock.stubFetch.mockRejectedValue(new Error("Network connection lost."))
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/check", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Trace-Id": "trace-rl" },
        body: JSON.stringify({ name: "auth-otp", key: "private@example.com", windowMs: 60_000, max: 5 }),
      }), suite.env as any)

      expect(res.status).toBe(503)
      expect(loggerMocks.warn).toHaveBeenCalledWith("rate_limit_do_fetch_failed", {
        traceId: "trace-rl",
        name: "auth-otp",
        automation: false,
        err: "Error: Network connection lost.",
      })
      expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("private@example.com")
    })

    it("keeps automation: DO prefix unchanged on /rate-limit/automation while pinning wnam", async () => {
      suite.rateLimitMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ allowed: true }), { status: 200 }))
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/automation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "server.create", key: "code-123", period: "day", max: 10 }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      expect(suite.rateLimitMock.idFromName).toHaveBeenCalledWith("automation:server.create:code-123")
      expect(suite.rateLimitMock.get).toHaveBeenCalledWith("mock-do-id", { locationHint: "wnam" })
    })

    it("returns 503 and logs warn on /rate-limit/automation DO disconnect", async () => {
      suite.rateLimitMock.stubFetch.mockRejectedValue(new Error("Network connection lost."))
      const res = await suite.handler.fetch(new Request("http://localhost/rate-limit/automation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "server.create", key: "code-123", period: "day", max: 10 }),
      }), suite.env as any)

      expect(res.status).toBe(503)
      expect(loggerMocks.warn).toHaveBeenCalledWith("rate_limit_do_fetch_failed", {
        name: "server.create",
        automation: true,
        err: "Error: Network connection lost.",
      })
      expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("code-123")
    })
  })
})


it("leaves unrelated paths and non-POST requests for the router", async () => {
  for (const [pathname, method] of [["/rate-limit/automation", "GET"], ["/rate-limit/check", "GET"], ["/unrelated", "POST"]]) {
    const req = new Request(`http://localhost${pathname}`, { method })
    expect(await handleRateLimit(req, {} as Env, new URL(req.url))).toBeNull()
  }
})

it("rejects a null automation policy before selecting a Durable Object", async () => {
  const req = new Request("http://localhost/rate-limit/automation", { method: "POST", body: "null" })
  const response = await handleRateLimit(req, {} as Env, new URL(req.url))
  expect(response?.status).toBe(400)
  expect(await response?.text()).toBe("name required")
})
