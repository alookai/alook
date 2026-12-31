import { beforeEach, describe, expect, it } from "vitest"
import { getRouterSharedMocks, useRouterSuite } from "./test-harness"

const { mockGetActiveDoNamesForMachine } = getRouterSharedMocks()

describe("ws-do router", () => {
  const suite = useRouterSuite()

  describe("Refresh dispatch", () => {
    it("constructs the fixed capability-gated command without forwarding client input", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a"])
      suite.doMock.stubFetch.mockResolvedValue(Response.json({ sent: 1, unsupported: 0 }))
      const request = new Request("http://localhost/community-machine/by-id/machine-1/forward-refresh", {
        method: "POST", body: JSON.stringify({ env: { SECRET: "private" }, command: "shell" }),
      })
      expect(await (await suite.handler.fetch(request, suite.env as any)).json()).toEqual({ sent: 1, unsupported: 0 })
      const forwarded = suite.doMock.stubFetch.mock.calls[0]![0] as Request
      expect(forwarded.url).toBe("http://internal/refresh")
      expect(await forwarded.json()).toEqual({ type: "machine:refresh" })
    })
  })

  describe("Runtime update dispatch", () => {
    it("forwards strict machine:update_runtime payload and rejects command/path/version extras", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a"])
      suite.doMock.stubFetch.mockResolvedValue(Response.json({ sent: 1, unsupported: 0 }))

      const okReq = new Request("http://localhost/community-machine/by-id/machine-1/forward-runtime-update", {
        method: "POST",
        body: JSON.stringify({ runtimeId: "claude" }),
      })
      const okRes = await suite.handler.fetch(okReq, suite.env as any)
      expect(okRes.status).toBe(200)
      expect(await okRes.json()).toEqual({ sent: 1, unsupported: 0 })
      const forwarded = suite.doMock.stubFetch.mock.calls[0]![0] as Request
      expect(forwarded.url).toBe("http://internal/runtime-update")
      expect(await forwarded.json()).toEqual({ type: "machine:update_runtime", runtimeId: "claude" })

      const badReq = new Request("http://localhost/community-machine/by-id/machine-1/forward-runtime-update", {
        method: "POST",
        body: JSON.stringify({ runtimeId: "claude", command: "rm -rf /" }),
      })
      expect((await suite.handler.fetch(badReq, suite.env as any)).status).toBe(400)
    })
  })

  describe("POST /community-machine/by-id/:machineId/forward-stop", () => {
    beforeEach(() => mockGetActiveDoNamesForMachine.mockReset().mockResolvedValue([]))
    const stopRequest = () => new Request("http://localhost/community-machine/by-id/machine-1/forward-stop", {
      method: "POST", body: JSON.stringify({ type: "machine:update", command: "ignored" }),
    })

    it("returns zero when there is no active credential without changing records", async () => {
      const response = await suite.handler.fetch(stopRequest(), suite.env as any)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ sent: 0, unsupported: 0 })
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("constructs the stop frame and preserves supported/unsupported socket counts", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a", "do-b"])
      suite.doMock.stubFetch.mockResolvedValueOnce(Response.json({ sent: 1, unsupported: 0 }))
        .mockResolvedValueOnce(Response.json({ sent: 0, unsupported: 1 }))
      const response = await suite.handler.fetch(stopRequest(), suite.env as any)
      expect(await response.json()).toEqual({ sent: 1, unsupported: 1 })
      for (const [request] of suite.doMock.stubFetch.mock.calls) {
        expect((request as Request).url).toBe("http://internal/stop")
        expect(await (request as Request).clone().json()).toEqual({ type: "machine:stop" })
      }
    })

    it("does not claim success for malformed receipts or a failed lookup", async () => {
      mockGetActiveDoNamesForMachine.mockRejectedValueOnce(new Error("D1 unavailable"))
      expect((await suite.handler.fetch(stopRequest(), suite.env as any)).status).toBe(503)
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a"])
      suite.doMock.stubFetch.mockResolvedValue(Response.json({ sent: 1 }))
      expect((await suite.handler.fetch(stopRequest(), suite.env as any)).status).toBe(503)
    })
  })

  describe("POST /community-machine/by-id/:machineId/forward-update", () => {
    beforeEach(() => {
      mockGetActiveDoNamesForMachine.mockReset().mockResolvedValue([])
    })

    it("returns sent:0 when the machine has no active credential DO", async () => {
      const response = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-update",
        { method: "POST" },
      ), suite.env as any)

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ sent: 0 })
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("constructs only the exact machine:update frame and aggregates live delivery", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a", "do-b"])
      suite.doMock.stubFetch
        .mockResolvedValueOnce(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ sent: 2 }), { status: 200 }))

      const response = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-update",
        { method: "POST", body: JSON.stringify({ command: "ignored" }) },
      ), suite.env as any)

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ sent: 3 })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
      for (const [request] of suite.doMock.stubFetch.mock.calls) {
        expect(await (request as Request).clone().json()).toEqual({ type: "machine:update" })
      }
    })

    it("forwards valid ownerAuth on machine:update and rejects malformed ownerAuth", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a"])
      suite.doMock.stubFetch.mockResolvedValueOnce(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
      const ownerAuth = {
        v: 1, alg: "ed25519", keyId: "A".repeat(22), pubKey: "B".repeat(43),
        ownerUserId: "usr_1", machineId: "machine-1", scope: "machine:update",
        nonce: "N".repeat(24), iat: 1_700_000_000_000, exp: 1_700_000_060_000,
        payloadHash: "a".repeat(64), sig: "C".repeat(86),
      }
      const okRes = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-update",
        { method: "POST", body: JSON.stringify({ ownerAuth, command: "ignored" }) },
      ), suite.env as any)
      expect(okRes.status).toBe(200)
      const forwarded = suite.doMock.stubFetch.mock.calls[0]![0] as Request
      expect(await forwarded.clone().json()).toEqual({ type: "machine:update", ownerAuth })

      const badRes = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-update",
        { method: "POST", body: JSON.stringify({ ownerAuth: { bad: true } }) },
      ), suite.env as any)
      expect(badRes.status).toBe(400)
    })

    it("returns 503 when resolution fails or every live DO delivery is transiently inconclusive", async () => {
      mockGetActiveDoNamesForMachine.mockRejectedValueOnce(new Error("D1 down"))
      const resolutionFailure = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-update",
        { method: "POST" },
      ), suite.env as any)
      expect(resolutionFailure.status).toBe(503)

      mockGetActiveDoNamesForMachine.mockResolvedValueOnce(["do-a", "do-b"])
      suite.doMock.stubFetch
        .mockResolvedValueOnce(new Response(JSON.stringify({ sent: "invalid" }), { status: 200 }))
        .mockRejectedValueOnce(new Error("network"))
      const deliveryFailure = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-update",
        { method: "POST" },
      ), suite.env as any)
      expect(deliveryFailure.status).toBe(503)
      expect(await deliveryFailure.json()).toEqual({ error: "failed to forward machine update" })
    })
  })

  describe("POST /community-machine/by-id/:machineId/forward-agent-reset", () => {
    const validBody = {
      agentId: "bot-1",
      config: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l-1",
    }

    beforeEach(() => {
      mockGetActiveDoNamesForMachine.mockReset()
      mockGetActiveDoNamesForMachine.mockResolvedValue([])
    })

    it("rejects missing agentId with 400 without touching D1 or the DOs", async () => {
      const req = new Request("http://localhost/community-machine/by-id/machine-1/forward-agent-reset", {
        method: "POST",
        body: JSON.stringify({ config: validBody.config, launchId: "l-1" }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
      expect(mockGetActiveDoNamesForMachine).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("rejects extra unexpected fields with 400", async () => {
      const req = new Request("http://localhost/community-machine/by-id/machine-1/forward-agent-reset", {
        method: "POST",
        body: JSON.stringify({ ...validBody, sneaky: "value" }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("zero active doNames → { sent: 0 } without touching any DO", async () => {
      const req = new Request("http://localhost/community-machine/by-id/machine-1/forward-agent-reset", {
        method: "POST",
        body: JSON.stringify(validBody),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 0 })
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("well-formed body → forwards a { type:'agent:reset', ... } frame to each DO's /push and aggregates sent", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-abc"])
      suite.doMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))

      const req = new Request("http://localhost/community-machine/by-id/machine-1/forward-agent-reset", {
        method: "POST",
        body: JSON.stringify(validBody),
      })
      const res = await suite.handler.fetch(req, suite.env as any)

      expect(suite.doMock.idFromName).toHaveBeenCalledWith("community-machine:do-abc")
      const stubReq = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(stubReq.url).toBe("http://internal/push")
      const forwardedBody = await stubReq.text()
      const parsed = JSON.parse(forwardedBody)
      expect(parsed).toEqual({ type: "agent:reset", agentId: "bot-1", config: validBody.config, launchId: "l-1" })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 1 })
    })
  })

  describe("POST /community-machine/by-id/:machineId/forward-batch-reset", () => {
    const resets = [
      {
        agentId: "bot-1",
        config: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch-1",
      },
      {
        agentId: "bot-2",
        config: { version: 2, runtime: "codex", model: { kind: "named", name: "gpt-5" }, mode: { kind: "default" } },
        launchId: "launch-2",
      },
    ]

    beforeEach(() => {
      mockGetActiveDoNamesForMachine.mockReset()
      mockGetActiveDoNamesForMachine.mockResolvedValue([])
    })

    it("rejects both an invalid top-level shape and an invalid reset item", async () => {
      const invalidTop = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-batch-reset",
        { method: "POST", body: JSON.stringify({ resets, extra: true }) },
      ), suite.env as any)
      const invalidItem = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-batch-reset",
        { method: "POST", body: JSON.stringify({ resets: [{ ...resets[0], extra: true }] }) },
      ), suite.env as any)

      expect(invalidTop.status).toBe(400)
      expect(await invalidTop.json()).toEqual({ error: "invalid payload" })
      expect(invalidItem.status).toBe(400)
      expect(await invalidItem.json()).toEqual({ error: "invalid payload" })
      expect(mockGetActiveDoNamesForMachine).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("returns { sent: 0 } without touching a DO when no active names exist", async () => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-batch-reset",
        { method: "POST", body: JSON.stringify({ resets }) },
      ), suite.env as any)

      expect(mockGetActiveDoNamesForMachine).toHaveBeenCalledWith({}, "machine-1")
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 0 })
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("forwards the exact machine:reset_all frame and aggregates every delivered count", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a", "do-b"])
      suite.doMock.stubFetch
        .mockResolvedValueOnce(new Response(JSON.stringify({ sent: 2 }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
      const res = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-batch-reset",
        { method: "POST", body: JSON.stringify({ resets }) },
      ), suite.env as any)

      expect(suite.doMock.idFromName.mock.calls.map(([name]) => name)).toEqual([
        "community-machine:do-a",
        "community-machine:do-b",
      ])
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
      const internal = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/push")
      expect(internal.method).toBe("POST")
      expect(internal.headers.get("content-type")).toBe("application/json")
      expect(await internal.json()).toEqual({ type: "machine:reset_all", resets })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 3 })
    })

    it("returns the exact retryable 503 when every active DO fails transiently", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a", "do-b"])
      suite.doMock.stubFetch
        .mockResolvedValueOnce(new Response("down", { status: 502 }))
        .mockRejectedValueOnce(new Error("network"))
      const res = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-batch-reset",
        { method: "POST", body: JSON.stringify({ resets }) },
      ), suite.env as any)

      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ error: "failed to forward batch reset" })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
    })
  })

  describe("POST /community-machine/by-id/:machineId/forward-agent-nap", () => {
    const validBody = {
      agentId: "bot-1",
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "launch-1",
      handoff: "Resume the queued review.",
    }

    beforeEach(() => {
      mockGetActiveDoNamesForMachine.mockReset()
      mockGetActiveDoNamesForMachine.mockResolvedValue([])
    })

    it("forwards an omitted handoff as absence", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a"])
      suite.doMock.stubFetch.mockResolvedValueOnce(new Response(JSON.stringify({ sent: 1 })))
      const { handoff: _handoff, ...body } = validBody
      const res = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-agent-nap",
        { method: "POST", body: JSON.stringify(body) },
      ), suite.env as any)
      expect(res.status).toBe(200)
      expect(await (suite.doMock.stubFetch.mock.calls[0][0] as Request).json()).toEqual({ type: "agent:nap", ...body })
    })

    it("rejects a blank handoff with the exact invalid-payload response", async () => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-agent-nap",
        { method: "POST", body: JSON.stringify({ ...validBody, handoff: "   " }) },
      ), suite.env as any)

      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: "invalid payload" })
      expect(mockGetActiveDoNamesForMachine).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("returns { sent: 0 } without touching a DO when no active names exist", async () => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-agent-nap",
        { method: "POST", body: JSON.stringify(validBody) },
      ), suite.env as any)

      expect(mockGetActiveDoNamesForMachine).toHaveBeenCalledWith({}, "machine-1")
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 0 })
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("forwards the exact agent:nap frame and aggregates every delivered count", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a", "do-b"])
      suite.doMock.stubFetch
        .mockResolvedValueOnce(new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ sent: 2 }), { status: 200 }))
      const res = await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/machine-1/forward-agent-nap",
        { method: "POST", body: JSON.stringify(validBody) },
      ), suite.env as any)

      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
      const internal = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/push")
      expect(internal.method).toBe("POST")
      expect(internal.headers.get("content-type")).toBe("application/json")
      expect(await internal.json()).toEqual({ type: "agent:nap", ...validBody })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ sent: 3 })
    })
  })

  describe("force-close routing", () => {
    it("keys the DO by the do_name suffix", async () => {
      suite.doMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ closed: 1 })))
      const doName = "a".repeat(32)
      const req = new Request(`http://localhost/community-machine/${doName}/force-close`, {
        method: "POST",
      })
      await suite.handler.fetch(req, suite.env as any)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("community-machine:" + doName)
    })

    it("forwards optional machine_deleted JSON body intact to DO /force-close", async () => {
      suite.doMock.stubFetch.mockResolvedValue(new Response(JSON.stringify({ closed: 1 })))
      const doName = "b".repeat(32)
      const payload = { reason: "machine_deleted", deletedBotIds: ["bot_1"] }
      const req = new Request(`http://localhost/community-machine/${doName}/force-close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      await suite.handler.fetch(req, suite.env as any)
      const internal = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/force-close")
      expect(await internal.json()).toEqual(payload)
    })
  })

  describe("forward-update & forward-owner-revocation-list validation", () => {
    it("handles invalid JSON, array JSON, and owner revocation list forwarding", async () => {
      mockGetActiveDoNamesForMachine.mockResolvedValue(["do-a"])
      suite.doMock.stubFetch.mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify({ sent: 1, unsupported: 0 }))),
      )

      expect((await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/cm_1/forward-update",
        { method: "POST", body: "{bad" },
      ), suite.env as any)).status).toBe(400)

      expect((await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/cm_1/forward-update",
        { method: "POST", body: "[]" },
      ), suite.env as any)).status).toBe(200)

      expect((await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/cm_1/forward-owner-revocation-list",
        { method: "POST", body: JSON.stringify([]) },
      ), suite.env as any)).status).toBe(400)

      const now = Date.now()
      expect((await suite.handler.fetch(new Request(
        "http://localhost/community-machine/by-id/cm_1/forward-owner-revocation-list",
        {
          method: "POST",
          body: JSON.stringify({
            revocationList: {
              v: 1, ownerUserId: "usr_1", rev: 1, revokedKeyIds: [],
              issuedAt: now, expiresAt: now + 3_600_000, issuerKeyId: "A".repeat(22), issuerSig: "B".repeat(86),
            },
          }),
        },
      ), suite.env as any)).status).toBe(200)
    })
  })
})
