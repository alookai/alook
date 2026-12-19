import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouterTestContext,
  loadRouter,
  getSharedMocks,
  type RouterHandler,
  type RouterTestContext,
} from "./test-harness"

const sharedMocks = getSharedMocks()
const mockHashCredential = sharedMocks.hashCredential
const mockDoNameFromHash = sharedMocks.doNameFromHash
const mockGetActiveDoNamesForMachine = sharedMocks.getActiveDoNamesForMachine
const loggerMocks = {
  child: sharedMocks.loggerChild,
  debug: sharedMocks.loggerDebug,
  warn: sharedMocks.loggerWarn,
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
    handler = await loadRouter()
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

  describe("WebSocket route", () => {
    it("prioritizes community-machine Bearer auth over daemonId and userId", async () => {
      mockHashCredential.mockResolvedValue("f".repeat(64))
      mockDoNameFromHash.mockReturnValue("f".repeat(32))
      doMock.stubFetch.mockResolvedValue(new Response(null, { status: 200 }))
      const req = new Request("http://localhost/?daemonId=daemon-1&userId=user-1", {
        headers: { Upgrade: "websocket", Authorization: "Bearer cmk_priority" },
      })

      const res = await handler.fetch(req, env as any)

      expect(mockHashCredential).toHaveBeenCalledWith("cmk_priority")
      expect(doMock.idFromName).toHaveBeenCalledTimes(1)
      expect(doMock.idFromName).toHaveBeenCalledWith("community-machine:" + "f".repeat(32))
      const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
      expect(new URL(forwarded.url).pathname).toBe("/ws")
      expect(forwarded.headers.get("Authorization")).toBe("Bearer cmk_priority")
      expect(res.status).toBe(200)
    })

    it("ignores the retired daemon target and routes only the supplied user", async () => {
      doMock.stubFetch.mockResolvedValue(new Response(null, { status: 200 }))
      const req = new Request("http://localhost/?daemonId=daemon-1&userId=user-1", {
        headers: { Upgrade: "websocket" },
      })

      const res = await handler.fetch(req, env as any)

      expect(mockHashCredential).not.toHaveBeenCalled()
      expect(doMock.idFromName).toHaveBeenCalledTimes(1)
      expect(doMock.idFromName).toHaveBeenCalledWith("user:user-1")
      const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
      expect(new URL(forwarded.url).pathname).toBe("/ws")
      expect(new URL(forwarded.url).searchParams.get("userId")).toBe("user-1")
      expect(res.status).toBe(200)
    })

    it("forwards GET with userId param to DO instance", async () => {
      doMock.stubFetch.mockResolvedValue(new Response(null, { status: 200 }))
      const req = new Request("http://localhost/?userId=user-456", {
        headers: { Upgrade: "websocket" },
      })

      const res = await handler.fetch(req, env as any)

      expect(doMock.idFromName).toHaveBeenCalledWith("user:user-456")
      expect(doMock.get).toHaveBeenCalledWith("mock-do-id")
      const forwarded = doMock.stubFetch.mock.calls[0]![0] as Request
      expect(new URL(forwarded.url).pathname).toBe("/ws")
      expect(new URL(forwarded.url).searchParams.get("userId")).toBe("user-456")
    })

    it("returns 400 when userId is missing", async () => {
      const req = new Request("http://localhost/", {
        headers: { Upgrade: "websocket" },
      })

      const res = await handler.fetch(req, env as any)

      expect(res.status).toBe(400)
      expect(await res.text()).toBe("userId required")
      expect(doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("returns 503 and logs warn when user WS upgrade DO fetch disconnects", async () => {
      doMock.stubFetch.mockRejectedValue(new Error("Network connection lost."))
      const req = new Request("http://localhost/?userId=user-456", {
        headers: { Upgrade: "websocket", "X-Trace-Id": "trace-user-ws" },
      })

      const res = await handler.fetch(req, env as any)

      expect(res.status).toBe(503)
      expect(loggerMocks.warn).toHaveBeenCalledWith("websocket_upgrade_failed", {
        err: "Error: Network connection lost.",
      })
    })
  })

  describe("community-machine Bearer auth", () => {
    beforeEach(() => {
      mockHashCredential.mockClear()
      mockDoNameFromHash.mockClear()
    })

    it("names DO from sha256(bearer).slice(0,32) with zero D1 reads", async () => {
      mockHashCredential.mockResolvedValue("0".repeat(32) + "1".repeat(32))
      mockDoNameFromHash.mockReturnValue("0".repeat(32))
      doMock.stubFetch.mockResolvedValue(new Response(null, { status: 200 }))
      const req = new Request("http://localhost/", {
        headers: { Upgrade: "websocket", Authorization: "Bearer cmk_abc12345" },
      })
      const res = await handler.fetch(req, env as any)
      expect(mockHashCredential).toHaveBeenCalledWith("cmk_abc12345")
      expect(doMock.idFromName).toHaveBeenCalledWith("community-machine:" + "0".repeat(32))
      expect(res.status).toBe(200)
    })

    it("rejects malformed cmk_ tokens with 401 and invalid userId with 400 before waking a DO (RedTeam P1-4)", async () => {
      for (const badAuth of ["Bearer cmk_abc", "Bearer cmk_bad token", `Bearer cmk_${"a".repeat(129)}`]) {
        const res = await handler.fetch(
          new Request("http://localhost/", { headers: { Upgrade: "websocket", Authorization: badAuth } }),
          env as any,
        )
        expect(res.status, badAuth).toBe(401)
      }
      for (const badUserId of ["bad user", "user/1", "user:1", "a".repeat(129)]) {
        const res = await handler.fetch(
          new Request(`http://localhost/?userId=${encodeURIComponent(badUserId)}`, { headers: { Upgrade: "websocket" } }),
          env as any,
        )
        expect(res.status, badUserId).toBe(400)
      }
      expect(mockHashCredential).not.toHaveBeenCalled()
      expect(doMock.idFromName).not.toHaveBeenCalled()
      expect(doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("returns 503 and logs warn without leaking credentials when machine WS upgrade DO fetch disconnects", async () => {
      mockHashCredential.mockResolvedValue("a".repeat(64))
      mockDoNameFromHash.mockReturnValue("a".repeat(32))
      doMock.stubFetch.mockRejectedValue(new Error("Network connection lost."))
      const req = new Request("http://localhost/", {
        headers: { Upgrade: "websocket", Authorization: "Bearer cmk_secret_token", "X-Trace-Id": "trace-machine-ws" },
      })

      const res = await handler.fetch(req, env as any)

      expect(res.status).toBe(503)
      expect(loggerMocks.warn).toHaveBeenCalledWith("community_machine_websocket_upgrade_failed", {
        err: "Error: Network connection lost.",
      })
      expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("cmk_secret_token")
      expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("a".repeat(32))
    })

    it("returns 400 for legacy ?token=cmt_ requests (no 426, no body)", async () => {
      const req = new Request("http://localhost/?token=cmt_legacy", {
        headers: { Upgrade: "websocket" },
      })
      const res = await handler.fetch(req, env as any)
      // The 426 legacy branch was deleted; the request falls through to the
      // "no userId" branch, which 400s.
      expect(res.status).toBe(400)
      expect(doMock.get).not.toHaveBeenCalled()
    })

    it("routes missing Authorization without cmk_ to the default handler (no auth path)", async () => {
      const req = new Request("http://localhost/", {
        headers: { Upgrade: "websocket" },
      })
      const res = await handler.fetch(req, env as any)
      // No userId → 400 (existing default). We assert we do NOT hit the
      // credential-hash path or touch a DO under community-machine:*.
      expect(mockHashCredential).not.toHaveBeenCalled()
      expect(res.status).toBe(400)
    })
  })
})
