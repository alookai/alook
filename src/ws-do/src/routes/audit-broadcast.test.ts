import { describe, expect, it, vi } from "vitest"
import { getRouterSharedMocks, useRouterSuite } from "./test-harness"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import { FANOUT_STUB_FETCH_TIMEOUT_MS } from "../stub-fetch"

const { loggerMocks } = getRouterSharedMocks()

describe("ws-do router", () => {
  const suite = useRouterSuite()

  describe("POST /internal/broadcast-bot-audit-event", () => {
    it("forwards a well-formed audit event to the owner's user-DO with the community:bot.audit_event shape", async () => {
      suite.doMock.stubFetch.mockResolvedValue(new Response("ok"))
      const payload = {
        botId: "bot_1",
        ownerUserId: "owner_1",
        id: "evt_1",
        kind: "wake_trigger",
        payload: {
          messageId: "msg_1",
          channel: "/srv_1/general",
          seq: 7,
          senderId: "u_human",
          senderHandle: "@gustavo#0042",
          reason: "unread",
        },
        createdAt: "2026-07-23T00:00:00.000Z",
      }
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })

      const res = await suite.handler.fetch(req, suite.env as any)

      expect(res.status).toBe(204)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:owner_1")
      const stubReq = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(stubReq.url).toBe("http://internal/community-broadcast")
      expect(stubReq.headers.get(INTERNAL_USER_TARGET_HEADER)).toBe("owner_1")
      const body = JSON.parse(await stubReq.text()) as Record<string, unknown>
      // Matches the shape ws-durable.ts emits for daemon-originating frames.
      expect(body.type).toBe("community:bot.audit_event")
      expect(body.botId).toBe("bot_1")
      expect(body.id).toBe("evt_1")
      expect(body.kind).toBe("wake_trigger")
      expect(body.createdAt).toBe(payload.createdAt)
      expect(body.payload).toEqual(payload.payload)
      expect(body).not.toHaveProperty("contractVersion")
    })

    it("400s on invalid JSON", async () => {
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        body: "not json",
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it("400s on a payload missing required fields", async () => {
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_1" }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it("400s on an unknown kind (rejects browser-untypeable rows at the boundary)", async () => {
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          botId: "bot_1",
          ownerUserId: "owner_1",
          id: "evt_1",
          kind: "some_future_kind",
          payload: {},
          createdAt: "2026-07-23T00:00:00.000Z",
        }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it("rejects an oversized audit event before Durable Object access", async () => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/internal/broadcast-bot-audit-event",
        {
          method: "POST",
          body: JSON.stringify({
            botId: "bot_1",
            ownerUserId: "owner_1",
            id: "evt_large",
            kind: "thinking",
            payload: { text: "x".repeat(70_000) },
            createdAt: "2026-07-23T00:00:00.000Z",
          }),
        },
      ), suite.env as any)

      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
      expect(loggerMocks.warn).toHaveBeenCalledWith("community_browser_event_rejected", {
        route: "ws-do-producer",
        reason: "oversized",
        type: "community:bot.audit_event",
        byteCount: expect.any(Number),
      })
      expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("owner_1")
      expect(JSON.stringify(loggerMocks.warn.mock.calls)).not.toContain("evt_large")
    })

    it("503s and never broadcasts when the DO fetch throws", async () => {
      suite.doMock.stubFetch.mockRejectedValue(new Error("do down"))
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          botId: "bot_1",
          ownerUserId: "owner_1",
          id: "evt_1",
          kind: "wake_trigger",
          payload: {},
          createdAt: "2026-07-23T00:00:00.000Z",
        }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(503)
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        "internal_broadcast_bot_audit_event_failed",
        expect.objectContaining({
          ownerUserId: "owner_1",
          botId: "bot_1",
          timedOut: false,
        }),
      )
    })

    it("503s and aborts when the audit DO fetch stalls past the fanout timeout", async () => {
      vi.useFakeTimers()
      let seenSignal: AbortSignal | undefined
      suite.doMock.stubFetch.mockImplementation((request: Request) => {
        seenSignal = request.signal
        return new Promise<Response>(() => {})
      })
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          botId: "bot_1",
          ownerUserId: "owner_1",
          id: "evt_stall",
          kind: "wake_trigger",
          payload: {},
          createdAt: "2026-07-23T00:00:00.000Z",
        }),
      })

      const resPromise = suite.handler.fetch(req, suite.env as any)
      await vi.advanceTimersByTimeAsync(FANOUT_STUB_FETCH_TIMEOUT_MS)
      const res = await resPromise

      expect(res.status).toBe(503)
      expect(seenSignal?.aborted).toBe(true)
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        "internal_broadcast_bot_audit_event_failed",
        expect.objectContaining({
          ownerUserId: "owner_1",
          botId: "bot_1",
          timedOut: true,
        }),
      )
    })

    it("accepts kind: 'model_changed' (guards the AUDIT_KINDS allowlist)", async () => {
      suite.doMock.stubFetch.mockResolvedValue(new Response("ok"))
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          botId: "bot_1",
          ownerUserId: "owner_1",
          id: "evt_m",
          kind: "model_changed",
          payload: { from: "claude-opus-4-6", to: "claude-sonnet-4-6" },
          createdAt: "2026-07-26T00:00:00.000Z",
        }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(204)
      const body = JSON.parse(await (suite.doMock.stubFetch.mock.calls[0][0] as Request).text()) as Record<string, unknown>
      expect(body.kind).toBe("model_changed")
      expect(body.payload).toEqual({ from: "claude-opus-4-6", to: "claude-sonnet-4-6" })
    })

    it.each([
      ["nap", { trigger: "nap" }],
      ["provider_changed", { from: "claude", to: "codex" }],
    ] as const)("accepts kind: %s (guards the AUDIT_KINDS allowlist)", async (kind, payload) => {
      suite.doMock.stubFetch.mockResolvedValue(new Response("ok"))
      const req = new Request("http://localhost/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          botId: "bot_1",
          ownerUserId: "owner_1",
          id: `evt_${kind}`,
          kind,
          payload,
          createdAt: "2026-07-26T00:00:00.000Z",
        }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(204)
      const body = JSON.parse(await (suite.doMock.stubFetch.mock.calls[0][0] as Request).text()) as Record<string, unknown>
      expect(body.kind).toBe(kind)
      expect(body.payload).toEqual(payload)
    })
  })

  describe("POST /internal/broadcast-bot-audit-events", () => {
    it("batches multiple audit events across owners in one request and delivers each validated frame", async () => {
      suite.doMock.stubFetch.mockResolvedValue(new Response("ok"))
      const req = new Request("http://localhost/internal/broadcast-bot-audit-events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          events: [
            {
              botId: "bot_1",
              ownerUserId: "owner_1",
              id: "evt_1",
              kind: "wake_trigger",
              payload: { seq: 1 },
              createdAt: "2026-12-14T08:00:00.000Z",
              launchId: "launch_1",
            },
            {
              botId: "bot_2",
              ownerUserId: "owner_1",
              id: "evt_2",
              kind: "wake_trigger",
              payload: { seq: 2 },
              createdAt: "2026-12-14T08:00:01.000Z",
            },
            {
              botId: "bot_3",
              ownerUserId: "owner_2",
              id: "evt_3",
              kind: "wake_trigger",
              payload: { seq: 3 },
              createdAt: "2026-12-14T08:00:02.000Z",
            },
          ],
        }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(204)
      expect(suite.doMock.idFromName).toHaveBeenCalledTimes(2)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:owner_1")
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:owner_2")
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
      const calls = await Promise.all(
        suite.doMock.stubFetch.mock.calls.map(async ([callReq]) => ({
          url: (callReq as Request).url,
          target: (callReq as Request).headers.get(INTERNAL_USER_TARGET_HEADER),
          body: JSON.parse(await (callReq as Request).text()) as Record<string, unknown>,
        })),
      )
      const owner1Call = calls.find((c) => c.target === "owner_1")
      const owner2Call = calls.find((c) => c.target === "owner_2")
      expect(owner1Call?.url).toBe("http://internal/community-broadcast-batch")
      expect((owner1Call?.body.events as Array<{ id: string }>).map((e) => e.id)).toEqual(["evt_1", "evt_2"])
      expect(owner2Call?.url).toBe("http://internal/community-broadcast")
      expect(owner2Call?.body.id).toBe("evt_3")
    })

    it("falls back to single-frame /community-broadcast when target UserDO returns 426 on batch", async () => {
      const seenUrls: string[] = []
      suite.doMock.stubFetch.mockImplementation(async (callReq: Request) => {
        seenUrls.push(callReq.url)
        if (callReq.url.endsWith("/community-broadcast-batch")) {
          return new Response("upgrade required", { status: 426 })
        }
        return new Response("ok")
      })
      const req = new Request("http://localhost/internal/broadcast-bot-audit-events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          events: [
            {
              botId: "bot_1",
              ownerUserId: "owner_1",
              id: "evt_a",
              kind: "wake_trigger",
              payload: { seq: 1 },
              createdAt: "2026-12-14T08:00:00.000Z",
            },
            {
              botId: "bot_2",
              ownerUserId: "owner_1",
              id: "evt_b",
              kind: "wake_trigger",
              payload: { seq: 2 },
              createdAt: "2026-12-14T08:00:01.000Z",
            },
          ],
        }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(204)
      expect(seenUrls).toEqual([
        "http://internal/community-broadcast-batch",
        "http://internal/community-broadcast",
        "http://internal/community-broadcast",
      ])
    })

    it("returns 503 on non-ok UserDO batch response, batch throw/timeout, or 426 single fallback failure, and splits >256 KiB batches with trailing single frame", async () => {
      const makeEvent = (id: string, text = "ok") => ({
        botId: "bot_1",
        ownerUserId: "owner_1",
        id,
        kind: "thinking",
        payload: { text },
        createdAt: "2026-12-14T08:00:00.000Z",
      })
      const postBatch = (events: unknown[]) =>
        suite.handler.fetch(new Request("http://localhost/internal/broadcast-bot-audit-events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ events }),
        }), suite.env as any)

      // 1. Non-ok 503 from UserDO batch endpoint -> 503
      suite.doMock.stubFetch.mockResolvedValue(new Response("down", { status: 503 }))
      expect((await postBatch([makeEvent("e1"), makeEvent("e2")])).status).toBe(503)

      // 2. Throw from UserDO batch endpoint -> 503
      suite.doMock.stubFetch.mockRejectedValue(new Error("network fail"))
      expect((await postBatch([makeEvent("e1"), makeEvent("e2")])).status).toBe(503)

      // 3. 426 fallback where one single-frame delivery fails -> 503
      let singleAttempts = 0
      suite.doMock.stubFetch.mockImplementation(async (callReq: Request) => {
        if (callReq.url.endsWith("/community-broadcast-batch")) return new Response("upgrade", { status: 426 })
        singleAttempts += 1
        return singleAttempts === 1 ? new Response("ok") : new Response("err", { status: 503 })
      })
      expect((await postBatch([makeEvent("e1"), makeEvent("e2")])).status).toBe(503)

      // 4. Multi-chunk >COMMUNITY_BULK_BODY_MAX_BYTES (837 KiB) split with trailing 1-item chunk (14 x 60KB -> [13 batch, 1 single])
      const chunkUrls: string[] = []
      suite.doMock.stubFetch.mockImplementation(async (callReq: Request) => {
        chunkUrls.push(callReq.url)
        return new Response("ok")
      })
      const bigEvents = Array.from({ length: 14 }, (_, i) => makeEvent(`big_${i}`, "x".repeat(60_000)))
      expect((await postBatch(bigEvents)).status).toBe(204)
      expect(chunkUrls).toEqual([
        "http://internal/community-broadcast-batch",
        "http://internal/community-broadcast",
      ])
    })

    it("rejects empty or malformed batch payloads with 400 without touching WS_DO", async () => {
      for (const body of [{}, { events: [] }, { events: [{ botId: "bot_1" }] }]) {
        const res = await suite.handler.fetch(new Request("http://localhost/internal/broadcast-bot-audit-events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }), suite.env as any)
        expect(res.status).toBe(400)
      }
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })
  })
})
