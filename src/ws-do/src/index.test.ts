import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouterTestContext,
  loadRouter,
  getSharedMocks,
  type RouterHandler,
  type RouterTestContext,
} from "./routes/test-harness"

const sharedMocks = getSharedMocks()
const mockHashCredential = sharedMocks.hashCredential
const mockDoNameFromHash = sharedMocks.doNameFromHash
const mockGetActiveDoNamesForMachine = sharedMocks.getActiveDoNamesForMachine
const loggerMocks = {
  child: sharedMocks.loggerChild,
  debug: sharedMocks.loggerDebug,
}

describe("ws-do router", () => {
  let handler: RouterHandler
  let doMock: RouterTestContext["doMock"]
  let rateLimitMock: RouterTestContext["rateLimitMock"]
  let env: RouterTestContext["env"]

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    const context = createRouterTestContext()
    doMock = context.doMock
    rateLimitMock = context.rateLimitMock
    env = context.env
    handler = await loadRouter({ raw: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.resetModules()
    doMock = undefined as unknown as RouterTestContext["doMock"]
    rateLimitMock = undefined as unknown as RouterTestContext["rateLimitMock"]
    env = undefined as unknown as RouterTestContext["env"]
    handler = undefined as unknown as RouterHandler
  })

  describe("root contract", () => {
    it("exports exactly the three Durable Object classes and the default fetch handler", async () => {
      const routerModule = await import("./index")

      expect(Object.keys(routerModule).sort()).toEqual([
        "OwnerScheduleDurableObject",
        "RateLimitDurableObject",
        "WebSocketDurableObject",
        "default",
      ])
      expect(Object.keys(routerModule.default)).toEqual(["fetch"])
    })

    it("falls through a known path with the wrong method to the websocket/default routing", async () => {
      doMock.stubFetch.mockResolvedValue(new Response("fallback"))
      const req = new Request("http://localhost/rate-limit/check?userId=user-fallback", {
        method: "GET",
      })

      const res = await handler.fetch(req, env as any)

      expect(doMock.idFromName).toHaveBeenCalledWith("user:user-fallback")
      const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
      expect(new URL(forwarded.url).pathname).toBe("/ws")
      expect(new URL(forwarded.url).searchParams.get("userId")).toBe("user-fallback")
      expect(await res.text()).toBe("fallback")
    })

    it("sends a wrong-method bulk path through the existing upgrade fallback", async () => {
      doMock.stubFetch.mockResolvedValue(new Response("fallback"))
      const req = new Request("http://localhost/broadcast/users?userId=user-fallback", {
        method: "GET",
      })

      const res = await handler.fetch(req, env as any)

      expect(doMock.idFromName).toHaveBeenCalledWith("user:user-fallback")
      const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
      expect(new URL(forwarded.url).pathname).toBe("/ws")
      expect(new URL(forwarded.url).searchParams.get("userId")).toBe("user-fallback")
      expect(await res.text()).toBe("fallback")
    })

    it("disables workers.dev and preview URLs in wrangler.toml", () => {
      const config = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8")
      expect(config).toContain("workers_dev = false")
      expect(config).toContain("preview_urls = false")
    })

    it.each([
      "/owner-schedule/%E0%A4%A/sync-alarm",
      "/community-machine/by-id/%E0%A4%A/push",
      "/community-machine/by-id/%E0%A4%A/forward-agent-wake",
      "/community-machine/by-id/%E0%A4%A/forward-diagnostics-collect",
      "/community-machine/by-id/%E0%A4%A/forward-stop",
      "/community-machine/by-id/%E0%A4%A/forward-agent-reset",
      "/community-machine/by-id/%E0%A4%A/forward-batch-reset",
      "/community-machine/by-id/%E0%A4%A/forward-agent-nap",
      "/community-machine/%E0%A4%A/force-close",
      "/community-machine/by-id/%E0%A4%A/discover-models",
      "/community-machine/by-id/%E0%A4%A/pii",
      "/community-machine/by-id/%E0%A4%A/accounts",
      "/community-machine/by-id/%E0%A4%A/forward-agent-model-switch",
      "/community-machine/by-id/%E0%A4%A/forward-agent-provider-switch",
      "/community-machine/by-id/%E0%A4%A/forward-agent-runtime-config-update",
    ])("returns 400 instead of 500/503 for malformed percent encoding on %s", async (pathname) => {
      const res = await handler.fetch(new Request(`http://localhost${pathname}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }), env as any)
      expect(res.status).toBe(400)
      expect(doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("wires internal HTTP guard on RPC routes without blocking /health or browser WS upgrades", async () => {
      const authedEnv = { ...env, ALOOK_INTERNAL_TOKEN: "ws-do-secret" } as any
      doMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))

      expect((await handler.fetch(new Request("http://localhost/health"), authedEnv)).status).toBe(200)

      const wsRes = await handler.fetch(new Request("http://localhost/?userId=user-1", {
        headers: { Upgrade: "websocket", Origin: "https://alook.ai" },
      }), authedEnv)
      expect(wsRes.status).toBe(200)
      expect(doMock.idFromName).toHaveBeenCalledWith("user:user-1")
      doMock.stubFetch.mockClear()

      const rpc = (headers: Record<string, string>) => handler.fetch(new Request("http://localhost/broadcast/user/user-1", {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "ping" }),
      }), authedEnv)

      expect((await rpc({ Origin: "https://evil.example", "Content-Type": "application/json", Authorization: "Bearer ws-do-secret" })).status).toBe(403)
      expect((await rpc({ "Content-Type": "text/plain", Authorization: "Bearer ws-do-secret" })).status).toBe(415)
      expect((await rpc({ "Content-Type": "application/json" })).status).toBe(401)
      expect(doMock.stubFetch).not.toHaveBeenCalled()

      expect((await rpc({ "Content-Type": "application/json", Authorization: "Bearer ws-do-secret" })).status).toBe(200)
      expect(doMock.stubFetch).toHaveBeenCalledTimes(1)
    })

    it("blocks Upgrade: websocket header spoofing on non-upgrade paths and non-GET methods (P0-1)", async () => {
      const authedEnv = { ...env, ALOOK_INTERNAL_TOKEN: "ws-do-secret" } as any
      doMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))

      // POST /broadcast?userId=u1 with Upgrade: websocket -> blocked by internal guard (401 / 403 / 415)
      expect((await handler.fetch(new Request("http://localhost/broadcast?userId=u1", {
        method: "POST",
        headers: { Upgrade: "websocket", "Content-Type": "application/json" },
        body: JSON.stringify({ type: "spoof" }),
      }), authedEnv)).status).toBe(401)

      expect((await handler.fetch(new Request("http://localhost/broadcast?userId=u1", {
        method: "POST",
        headers: {
          Upgrade: "websocket",
          Origin: "https://evil.example",
          "Content-Type": "application/json",
          Authorization: "Bearer ws-do-secret",
        },
        body: JSON.stringify({ type: "spoof" }),
      }), authedEnv)).status).toBe(403)

      expect((await handler.fetch(new Request("http://localhost/broadcast?userId=u1", {
        method: "POST",
        headers: {
          Upgrade: "websocket",
          "Content-Type": "text/plain",
          Authorization: "Bearer ws-do-secret",
        },
        body: "spoof",
      }), authedEnv)).status).toBe(415)

      // GET /owned-bot-runtime?userId=u1 with Upgrade: websocket -> blocked by internal guard (401 / 403)
      expect((await handler.fetch(new Request("http://localhost/owned-bot-runtime?userId=u1", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }), authedEnv)).status).toBe(401)

      expect((await handler.fetch(new Request("http://localhost/owned-bot-runtime?userId=u1", {
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Origin: "https://evil.example",
          Authorization: "Bearer ws-do-secret",
        },
      }), authedEnv)).status).toBe(403)

      expect(doMock.stubFetch).not.toHaveBeenCalled()

      // Even without ALOOK_INTERNAL_TOKEN, POST /broadcast?userId=u1 with application/json does not fall through to WS upgrade
      expect((await handler.fetch(new Request("http://localhost/broadcast?userId=u1", {
        method: "POST",
        headers: { Upgrade: "websocket", "Content-Type": "application/json" },
        body: JSON.stringify({ type: "spoof" }),
      }), env as any)).status).toBe(405)
      expect(doMock.stubFetch).not.toHaveBeenCalled()

      // Valid GET /api/ws/user?userId=u1 with Upgrade: websocket + Origin rewrites DO path to /ws
      const validUpgrade = await handler.fetch(new Request("http://localhost/api/ws/user?userId=u1", {
        method: "GET",
        headers: { Upgrade: "websocket", Origin: "https://alook.ai" },
      }), authedEnv)
      expect(validUpgrade.status).toBe(200)
      const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
      expect(new URL(forwarded.url).pathname).toBe("/ws")
      expect(new URL(forwarded.url).search).toBe("?userId=u1")
    })

    it("routes GET /community-machine/by-id/:machineId/capabilities and aggregates DO results", async () => {
      const callCap = (id = "mach-1") =>
        handler.fetch(new Request(`http://localhost/community-machine/by-id/${id}/capabilities`), env as any)

      // 0 active DOs -> { online: false, emailOAuth: false }
      mockGetActiveDoNamesForMachine.mockResolvedValueOnce([])
      const r0 = await callCap()
      expect(r0.status).toBe(200)
      expect(await r0.json()).toEqual({ online: false, emailOAuth: false })
      expect(doMock.stubFetch).not.toHaveBeenCalled()

      // Online N daemon -> { online: true, emailOAuth: false }
      mockGetActiveDoNamesForMachine.mockResolvedValueOnce(["do-old"])
      doMock.stubFetch.mockResolvedValueOnce(Response.json({ online: true, emailOAuth: false }))
      const rN = await callCap()
      expect(rN.status).toBe(200)
      expect(await rN.json()).toEqual({ online: true, emailOAuth: false })
      expect(doMock.idFromName).toHaveBeenCalledWith("community-machine:do-old")

      // Multi-DO fan-out with N + N+1 -> { online: true, emailOAuth: true }
      mockGetActiveDoNamesForMachine.mockResolvedValueOnce(["do-old", "do-new"])
      doMock.stubFetch
        .mockResolvedValueOnce(Response.json({ online: true, emailOAuth: false }))
        .mockResolvedValueOnce(Response.json({ online: true, emailOAuth: true }))
      const rN1 = await callCap()
      expect(rN1.status).toBe(200)
      expect(await rN1.json()).toEqual({ online: true, emailOAuth: true })

      // Malformed percent encoding -> 400; D1 error -> 503
      expect((await callCap("%E0%A4%A")).status).toBe(400)
      mockGetActiveDoNamesForMachine.mockRejectedValueOnce(new Error("d1 down"))
      expect((await callCap()).status).toBe(503)
    })
  })
})
