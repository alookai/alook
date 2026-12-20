import { describe, expect, it, vi } from "vitest"
import { getRouterSharedMocks, useRouterSuite } from "./test-harness"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import { FANOUT_STUB_FETCH_TIMEOUT_MS } from "../stub-fetch"
import {
  BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  COMMUNITY_BULK_BODY_MAX_BYTES,
  encodeCommunityBrowserEvent,
  encodeCommunityUserTargetPathSegment,
  utf8ByteLength,
} from "@alook/shared"
import { communityWsEventFixtures } from "../../../shared/test/community-ws-events.fixtures"

const { loggerMocks } = getRouterSharedMocks()

function makeBulkRequest(body: string): Request {
  return new Request("http://localhost/broadcast/users", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Trace-Id": "trace-bulk" },
    body,
  })
}

const communityPresenceEvent = {
  schemaVersion: BUSINESS_SCHEMA_VERSION,
  type: "community:presence.update",
  userId: "presence-user",
  online: true,
}

function maximumAuditEnvelope() {
  let low = 0
  let high = COMMUNITY_BROWSER_EVENT_MAX_BYTES
  let best: Record<string, unknown> | null = null
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const encoded = encodeCommunityBrowserEvent({
      ...communityWsEventFixtures["community:bot.audit_event"],
      payload: { padding: "x".repeat(mid) },
    })
    if (encoded.ok) {
      best = encoded.envelope
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  if (!best) throw new Error("missing maximum audit envelope")
  return best
}

function worstEscapingTarget(index: number) {
  const chars = Array.from({ length: 128 }, () => "\u0000")
  let cursor = index
  for (let offset = 1; offset <= 4; offset += 1) {
    chars[chars.length - offset] = String.fromCharCode(cursor % 8)
    cursor = Math.floor(cursor / 8)
  }
  return chars.join("")
}

describe("ws-do router", () => {
  const suite = useRouterSuite()

  describe("broadcast route", () => {
    it("does not route retired daemon broadcasts", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/broadcast/daemon/retired", { method: "POST", body: "{}" }), suite.env as any)
      expect(res.status).toBe(405)
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
    })

    it("forwards POST /broadcast/user/:userId with a router-owned target marker", async () => {
      suite.doMock.stubFetch.mockResolvedValue(new Response("ok"))
      const body = JSON.stringify({ type: "runtime.status", daemonId: "d1", workspaceId: "w1", status: "online" })
      const req = new Request("http://localhost/broadcast/user/user-123", {
        method: "POST",
        headers: { [INTERNAL_USER_TARGET_HEADER]: "attacker-spoof" },
        body,
      })

      const res = await suite.handler.fetch(req, suite.env as any)

      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:user-123")
      expect(suite.doMock.get).toHaveBeenCalledWith("mock-do-id")
      expect(suite.doMock.stubFetch).toHaveBeenCalled()
      const stubReq = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(stubReq.url).toBe("http://internal/broadcast")
      expect(stubReq.method).toBe("POST")
      expect(stubReq.headers.get(INTERNAL_USER_TARGET_HEADER)).toBe("user-123")
      expect(await stubReq.text()).toBe(body)
      expect(res.status).toBe(200)
    })

    it("keeps the generic user door byte-transparent regardless of a spoofed family header", async () => {
      suite.doMock.stubFetch.mockResolvedValue(new Response("ok"))
      const body = JSON.stringify({ type: "community:unknown", secret: "generic-legacy-byte-contract" })
      const res = await suite.handler.fetch(new Request("http://localhost/broadcast/user/user-123", {
        method: "POST",
        headers: { "x-alook-ws-message-type": "community" },
        body,
      }), suite.env as any)

      expect(res.status).toBe(200)
      const internal = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/broadcast")
      expect(await internal.text()).toBe(body)
    })

    it.each(["€€/space value", ".", "..", "%2E"])(
      "validates and forwards framed strict community target %j without URL dot normalization",
      async (target) => {
      suite.doMock.stubFetch.mockImplementation(async () => Response.json({ sent: 1 }))
      const req = new Request(
        `http://localhost/broadcast/community/user/${encodeCommunityUserTargetPathSegment(target)}`,
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: JSON.stringify(communityPresenceEvent) },
      )

      const res = await suite.handler.fetch(req, suite.env as any)

      expect(res.status).toBe(200)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith(`user:${target}`)
      const internal = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/community-broadcast")
      expect(internal.headers.get(INTERNAL_USER_TARGET_HEADER)).toBe(encodeURIComponent(target))
      await expect(internal.json()).resolves.toEqual(communityPresenceEvent)
      },
    )

    it.each([
      ["unknown event", { type: "community:unknown" }],
      ["removed version field", { ...communityPresenceEvent, contractVersion: 1 }],
      ["extra event field", { ...communityPresenceEvent, secret: "nope" }],
    ])("rejects a %s before Durable Object access", async (_label, event) => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/user/u:user-1",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: JSON.stringify(event) },
      ), suite.env as any)

      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("canonicalizes a current event before Durable Object access", async () => {
      suite.doMock.stubFetch.mockResolvedValue(Response.json({ sent: 1 }))
      const res = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/user/u:user-1",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: JSON.stringify(communityPresenceEvent) },
      ), suite.env as any)

      expect(res.status).toBe(200)
      const internal = suite.doMock.stubFetch.mock.calls[0][0] as Request
      await expect(internal.json()).resolves.toEqual(communityPresenceEvent)
    })

    it("rejects malformed target escapes and generic bodies on the strict route", async () => {
      const malformedTarget = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/user/u:%zz",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: JSON.stringify(communityPresenceEvent) },
      ), suite.env as any)
      const spoofedGeneric = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/user/u:user-1",
        {
          method: "POST",
          headers: { "x-alook-ws-message-type": "generic", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
          body: JSON.stringify({ type: "task.updated", taskId: "t1", schemaVersion: BUSINESS_SCHEMA_VERSION }),
        },
      ), suite.env as any)

      expect(malformedTarget.status).toBe(400)
      await expect(malformedTarget.json()).resolves.toEqual({
        error: "Invalid community browser event",
        reason: "invalid-target",
      })
      expect(spoofedGeneric.status).toBe(400)
      await expect(spoofedGeneric.json()).resolves.toEqual({
        error: "Invalid community browser event",
        reason: "wrong-family",
      })
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("rejects an oversized strict community frame before Durable Object access", async () => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/user/u:user-1",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: "x".repeat(65_537) },
      ), suite.env as any)

      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("validates, dedupes, and forwards strict community bulk broadcasts", async () => {
      suite.doMock.stubFetch.mockResolvedValue(Response.json({ sent: 1 }))
      const res = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/users",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
          method: "POST",
          body: JSON.stringify({
            userIds: ["u2", "u1", "u2"],
            excludeUserId: "u1",
            message: communityPresenceEvent,
          }),
        },
      ), suite.env as any)

      await expect(res.json()).resolves.toEqual({ sent: 1 })
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:u2")
      const internal = suite.doMock.stubFetch.mock.calls[0][0] as Request
      expect(internal.url).toBe("http://internal/community-broadcast")
      await expect(internal.json()).resolves.toEqual(communityPresenceEvent)
    })

    it("rejects a producer's business-only event and forwards only its current envelope", async () => {
      const event = communityWsEventFixtures["community:channel.delete"]
      const encoded = encodeCommunityBrowserEvent(event)
      if (!encoded.ok) throw new Error("Current fixture event did not encode")
      const request = (message: unknown) => new Request("http://localhost/broadcast/community/users", {
        method: "POST", headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
        body: JSON.stringify({ userIds: ["viewer"], message }),
      })
      const refused = await suite.handler.fetch(request(encoded.event), suite.env as any)
      expect(refused.status).toBe(400)
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
      suite.doMock.stubFetch.mockResolvedValue(Response.json({ sent: 1 }))
      const accepted = await suite.handler.fetch(request(encoded.envelope), suite.env as any)
      expect(accepted.status).toBe(200)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:viewer")
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(1)
      await expect((suite.doMock.stubFetch.mock.calls[0][0] as Request).json()).resolves.toEqual(encoded.envelope)
    })

    it("accepts a worst-case 400-target strict bulk body", async () => {
      suite.doMock.stubFetch.mockImplementation(async () => Response.json({ sent: 1 }))
      const body = JSON.stringify({
        userIds: Array.from({ length: 400 }, (_, index) => worstEscapingTarget(index)),
        message: maximumAuditEnvelope(),
        excludeUserId: worstEscapingTarget(400),
      })
      expect(utf8ByteLength(body)).toBeLessThanOrEqual(COMMUNITY_BULK_BODY_MAX_BYTES)

      const res = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/users",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body },
      ), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 400 })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(400)
    })

    it.each([
      ["too many raw targets", { userIds: Array.from({ length: 401 }, () => "u"), message: communityPresenceEvent }],
      ["oversized target", { userIds: ["x".repeat(129)], message: communityPresenceEvent }],
      ["extra outer field", { userIds: ["u1"], message: communityPresenceEvent, extra: true }],
    ])("rejects strict community bulk with %s", async (_label, body) => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/users",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: JSON.stringify(body) },
      ), suite.env as any)

      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it.each([
      ["unpaired high surrogate target", { userIds: ["\ud800"], message: communityPresenceEvent }],
      ["unpaired low surrogate target", { userIds: ["\udfff"], message: communityPresenceEvent }],
      ["unpaired high surrogate exclusion", { userIds: ["u1"], excludeUserId: "\ud800", message: communityPresenceEvent }],
      ["unpaired low surrogate exclusion", { userIds: ["u1"], excludeUserId: "\udfff", message: communityPresenceEvent }],
    ])("rejects %s as invalid-target before namespace access", async (_label, body) => {
      const res = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/users",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: JSON.stringify(body) },
      ), suite.env as any)

      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({
        error: "Invalid community browser event",
        reason: "invalid-target",
      })
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.get).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it.each([
      ["malformed JSON", "{"],
      ["null body", "null"],
      ["array body", "[]"],
      ["missing userIds", JSON.stringify({ message: { type: "event" } })],
      ["non-array userIds", JSON.stringify({ userIds: "u1", message: { type: "event" } })],
      ["empty user id", JSON.stringify({ userIds: [""], message: { type: "event" } })],
      ["non-string user id", JSON.stringify({ userIds: [1], message: { type: "event" } })],
      ["missing message", JSON.stringify({ userIds: [] })],
      ["null message", JSON.stringify({ userIds: [], message: null })],
      ["array message", JSON.stringify({ userIds: [], message: [] })],
      ["missing message type", JSON.stringify({ userIds: [], message: {} })],
      ["empty message type", JSON.stringify({ userIds: [], message: { type: "" } })],
      ["non-string message type", JSON.stringify({ userIds: [], message: { type: 1 } })],
      ["null exclusion", JSON.stringify({ userIds: [], message: { type: "event" }, excludeUserId: null })],
      ["empty exclusion", JSON.stringify({ userIds: [], message: { type: "event" }, excludeUserId: "" })],
      ["non-string exclusion", JSON.stringify({ userIds: [], message: { type: "event" }, excludeUserId: 1 })],
    ])("rejects %s before Durable Object access", async (_label, body) => {
      const res = await suite.handler.fetch(makeBulkRequest(body), suite.env as any)

      expect(res.status).toBe(400)
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.get).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("rejects 401 raw duplicate ids before dedupe or Durable Object access", async () => {
      const res = await suite.handler.fetch(makeBulkRequest(JSON.stringify({
        userIds: Array.from({ length: 401 }, () => "duplicate"),
        message: { type: "event" },
      })), suite.env as any)

      expect(res.status).toBe(400)
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("accepts exactly 400 raw ids", async () => {
      suite.doMock.stubFetch.mockImplementation(async () =>
        new Response(JSON.stringify({ sent: 1 }), { status: 200 }),
      )
      const res = await suite.handler.fetch(makeBulkRequest(JSON.stringify({
        userIds: Array.from({ length: 400 }, (_, index) => `u${index}`),
        message: { type: "event" },
      })), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 400 })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(400)
    })

    it("returns sent zero for an empty target list without namespace access", async () => {
      const res = await suite.handler.fetch(makeBulkRequest(JSON.stringify({
        userIds: [],
        message: { type: "event" },
      })), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 0 })
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
      expect(loggerMocks.info).toHaveBeenCalledWith(
        "bulk user broadcast complete",
        expect.objectContaining({
          targetCount: 0,
          resultCount: 0,
          successCount: 0,
          failureCount: 0,
          failureCounts: {
            throw: 0,
            "non-ok": 0,
            "invalid-json": 0,
            "invalid-sent": 0,
          },
          sent: 0,
          maxActive: 0,
          batchSize: 40,
          batchCount: 0,
          durationMs: expect.any(Number),
        }),
      )
    })

    it("returns sent zero when exclusion removes the only unique target", async () => {
      const res = await suite.handler.fetch(makeBulkRequest(JSON.stringify({
        userIds: ["u1", "u1"],
        message: { type: "event" },
        excludeUserId: "u1",
      })), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 0 })
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("dedupes in first-seen order, excludes afterward, serializes once, and creates fresh requests", async () => {
      suite.doMock.stubFetch.mockImplementation(async () =>
        new Response(JSON.stringify({ sent: 1 }), { status: 200 }),
      )
      const request = makeBulkRequest(JSON.stringify({
        userIds: ["u2", "u1", "u2", "u3", "u1"],
        message: { type: "event", value: 7 },
        excludeUserId: "u1",
      }))
      const stringify = vi.spyOn(JSON, "stringify")

      const res = await suite.handler.fetch(request, suite.env as any)
      const messageStringifyCount = stringify.mock.calls.filter(([value]) => (
        typeof value === "object" && value !== null && !Array.isArray(value)
        && (value as Record<string, unknown>).type === "event"
      )).length

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 2 })
      expect(suite.doMock.idFromName.mock.calls.map(([name]) => name)).toEqual(["user:u2", "user:u3"])
      expect(suite.doMock.get).toHaveBeenCalledTimes(2)
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
      const internalRequests = suite.doMock.stubFetch.mock.calls.map(([internal]) => internal as Request)
      expect(new Set(internalRequests).size).toBe(2)
      expect(internalRequests.map((internal) => internal.url)).toEqual([
        "http://internal/broadcast",
        "http://internal/broadcast",
      ])
      expect(internalRequests.map((internal) => internal.method)).toEqual(["POST", "POST"])
      expect(internalRequests.map((internal) => (
        internal.headers.get(INTERNAL_USER_TARGET_HEADER)
      ))).toEqual(["u2", "u3"])
      await expect(Promise.all(internalRequests.map((internal) => internal.text()))).resolves.toEqual([
        JSON.stringify({ type: "event", value: 7 }),
        JSON.stringify({ type: "event", value: 7 }),
      ])
      expect(messageStringifyCount).toBe(1)
      expect(loggerMocks.child).toHaveBeenCalledWith({
        traceId: "trace-bulk",
        rawCount: 5,
        uniqueCount: 3,
        targetCount: 2,
        excludedCount: 1,
      })
    })

    it.each([1, 40, 41, 81])(
      "limits %i targets to sequential batches of at most forty",
      async (targetCount) => {
        let active = 0
        let completed = 0
        let maximum = 0
        const startedAfterCompleted: number[] = []
        suite.doMock.stubFetch.mockImplementation(async () => {
          startedAfterCompleted.push(completed)
          active += 1
          maximum = Math.max(maximum, active)
          await Promise.resolve()
          active -= 1
          completed += 1
          return new Response(JSON.stringify({ sent: 1 }), { status: 200 })
        })
        const userIds = Array.from({ length: targetCount }, (_, index) => `u${index}`)

        const res = await suite.handler.fetch(makeBulkRequest(JSON.stringify({
          userIds,
          message: { type: "event" },
        })), suite.env as any)

        await expect(res.json()).resolves.toEqual({ sent: targetCount })
        expect(maximum).toBe(Math.min(targetCount, 40))
        if (targetCount > 40) expect(startedAfterCompleted[40]).toBe(40)
        if (targetCount > 80) expect(startedAfterCompleted[80]).toBe(80)
        expect(loggerMocks.info).toHaveBeenCalledWith(
          "bulk user broadcast complete",
          expect.objectContaining({
            targetCount,
            resultCount: targetCount,
            successCount: targetCount,
            failureCount: 0,
            sent: targetCount,
            maxActive: Math.min(targetCount, 40),
            batchSize: 40,
            batchCount: Math.ceil(targetCount / 40),
            durationMs: expect.any(Number),
          }),
        )
      },
    )

    it("continues after every failure shape and aggregates authenticated-tab sent counts", async () => {
      suite.doMock.stubFetch.mockImplementation(async () => {
        const index = suite.doMock.stubFetch.mock.calls.length - 1
        if (index === 0) throw new Error("stub down")
        if (index === 1) return new Response("no", { status: 503 })
        if (index === 2) return new Response("not-json", { status: 200 })
        if (index === 3) return new Response(JSON.stringify({ sent: -1 }), { status: 200 })
        if (index === 4) return new Response(JSON.stringify({ sent: 2 }), { status: 200 })
        return new Response(JSON.stringify({ sent: 3 }), { status: 200 })
      })

      const res = await suite.handler.fetch(makeBulkRequest(JSON.stringify({
        userIds: ["throws", "non-ok", "bad-json", "bad-sent", "good-two", "good-three"],
        message: { type: "event" },
      })), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 5 })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(6)
      expect(loggerMocks.warn.mock.calls.map(([, fields]) => (
        fields as { failureKind?: string }
      ).failureKind)).toEqual(["throw", "non-ok", "invalid-json", "invalid-sent"])
      expect(loggerMocks.warn).toHaveBeenNthCalledWith(
        2,
        "bulk user broadcast target failed",
        expect.objectContaining({ userId: "non-ok", failureKind: "non-ok", status: 503 }),
      )
      expect(loggerMocks.info).toHaveBeenCalledWith(
        "bulk user broadcast complete",
        expect.objectContaining({
          targetCount: 6,
          resultCount: 6,
          successCount: 2,
          failureCount: 4,
          failureCounts: {
            throw: 1,
            "non-ok": 1,
            "invalid-json": 1,
            "invalid-sent": 1,
          },
          sent: 5,
          maxActive: 6,
          batchSize: 40,
          batchCount: 1,
          durationMs: expect.any(Number),
        }),
      )
    })

    it("rejects bulk broadcasts above 400 users and delivers distinct per-user envelopes via /broadcast/community/deliveries", async () => {
      const overLimitRaw = await suite.handler.fetch(makeBulkRequest(JSON.stringify({
        userIds: Array.from({ length: 401 }, (_, i) => `u-${i}`),
        message: { type: "test" },
      })), suite.env as any)
      expect(overLimitRaw.status).toBe(400)

      const overLimitCommunity = await suite.handler.fetch(new Request("http://localhost/broadcast/community/users", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          userIds: Array.from({ length: 401 }, (_, i) => `u-${i}`),
          message: communityPresenceEvent,
        }),
      }), suite.env as any)
      expect(overLimitCommunity.status).toBe(400)

      const deliveredBodies: Array<{ target: string | null; body: Record<string, unknown> }> = []
      suite.doMock.stubFetch.mockImplementation(async (req: Request) => {
        deliveredBodies.push({
          target: req.headers.get(INTERNAL_USER_TARGET_HEADER),
          body: await req.json() as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ sent: 1 }), { status: 200 })
      })

      const deliveries = Array.from({ length: 10 }, (_, i) => {
        const encoded = encodeCommunityBrowserEvent({
          type: "community:read_state.advanced",
          revision: i + 1,
          inboxChanged: true,
        })
        if (!encoded.ok) throw new Error(encoded.reason)
        return { userId: `u-${i}`, event: encoded.envelope }
      })
      const deliveriesRes = await suite.handler.fetch(new Request("http://localhost/broadcast/community/deliveries", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ deliveries }),
      }), suite.env as any)
      expect(deliveriesRes.status).toBe(200)
      await expect(deliveriesRes.json()).resolves.toEqual({ sent: 10 })
      expect(deliveredBodies).toHaveLength(10)
      expect(deliveredBodies[0]).toMatchObject({ target: "u-0", body: { revision: 1 } })
      expect(deliveredBodies[9]).toMatchObject({ target: "u-9", body: { revision: 10 } })
    })

    it("returns 503 and logs warn when POST /broadcast/user/:userId encounters a DO disconnect", async () => {
      suite.doMock.stubFetch.mockRejectedValue(new Error("Network connection lost."))
      const res = await suite.handler.fetch(new Request("http://localhost/broadcast/user/user-123", {
        method: "POST",
        body: JSON.stringify({ type: "runtime.status" }),
      }), suite.env as any)

      expect(res.status).toBe(503)
      expect(loggerMocks.warn).toHaveBeenCalledWith("user_broadcast_failed", {
        err: "Error: Network connection lost.",
        timedOut: false,
      })
    })

    it("returns 503 and aborts when POST /broadcast/user/:userId stalls past the fanout timeout", async () => {
      vi.useFakeTimers()
      let seenSignal: AbortSignal | undefined
      suite.doMock.stubFetch.mockImplementation((request: Request) => {
        seenSignal = request.signal
        return new Promise<Response>(() => {})
      })

      const resPromise = suite.handler.fetch(new Request("http://localhost/broadcast/user/user-123", {
        method: "POST",
        body: JSON.stringify({ type: "runtime.status" }),
      }), suite.env as any)
      await vi.advanceTimersByTimeAsync(FANOUT_STUB_FETCH_TIMEOUT_MS)
      const res = await resPromise

      expect(res.status).toBe(503)
      expect(seenSignal?.aborted).toBe(true)
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        "user_broadcast_failed",
        expect.objectContaining({ timedOut: true }),
      )
    })

    it("returns 503 and logs warn when POST /broadcast/community/user/:target disconnects or stalls", async () => {
      suite.doMock.stubFetch.mockRejectedValueOnce(new Error("Network connection lost."))
      const disconnectRes = await suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/user/u:user-1",
        {
          headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
          method: "POST",
          body: JSON.stringify(communityPresenceEvent),
        },
      ), suite.env as any)

      expect(disconnectRes.status).toBe(503)
      expect(loggerMocks.warn).toHaveBeenCalledWith("community_user_broadcast_failed", {
        err: "Error: Network connection lost.",
        timedOut: false,
      })

      vi.useFakeTimers()
      let seenSignal: AbortSignal | undefined
      suite.doMock.stubFetch.mockImplementationOnce((request: Request) => {
        seenSignal = request.signal
        return new Promise<Response>(() => {})
      })
      const stallPromise = suite.handler.fetch(new Request(
        "http://localhost/broadcast/community/user/u:user-1",
        {
          headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
          method: "POST",
          body: JSON.stringify(communityPresenceEvent),
        },
      ), suite.env as any)
      await vi.advanceTimersByTimeAsync(FANOUT_STUB_FETCH_TIMEOUT_MS)
      const stallRes = await stallPromise

      expect(stallRes.status).toBe(503)
      expect(seenSignal?.aborted).toBe(true)
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        "community_user_broadcast_failed",
        expect.objectContaining({ timedOut: true }),
      )
    })

    it("bounds stalled targets and isolates disconnects in /broadcast/users", async () => {
      vi.useFakeTimers()
      let stalledSignal: AbortSignal | undefined
      suite.doMock.stubFetch.mockImplementation((request: Request) => {
        const target = request.headers.get(INTERNAL_USER_TARGET_HEADER)
        if (target === "stalled") {
          stalledSignal = request.signal
          return new Promise<Response>(() => {})
        }
        if (target === "disconnected") {
          return Promise.reject(new Error("Network connection lost."))
        }
        return Promise.resolve(Response.json({ sent: 2 }))
      })

      const resPromise = suite.handler.fetch(makeBulkRequest(JSON.stringify({
        userIds: ["stalled", "disconnected", "healthy"],
        message: { type: "event" },
      })), suite.env as any)
      await vi.advanceTimersByTimeAsync(FANOUT_STUB_FETCH_TIMEOUT_MS)
      const res = await resPromise

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 2 })
      expect(stalledSignal?.aborted).toBe(true)
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        "bulk user broadcast target failed",
        expect.objectContaining({ userId: "stalled", failureKind: "throw", timedOut: true }),
      )
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        "bulk user broadcast target failed",
        expect.objectContaining({ userId: "disconnected", failureKind: "throw", timedOut: false }),
      )
    })

    it("bounds stalled targets and isolates disconnects in community bulk broadcasts", async () => {
      vi.useFakeTimers()
      const stalledSignals: AbortSignal[] = []
      suite.doMock.stubFetch.mockImplementation((request: Request) => {
        const target = request.headers.get(INTERNAL_USER_TARGET_HEADER)
        if (target === "u-stalled") {
          stalledSignals.push(request.signal)
          return new Promise<Response>(() => {})
        }
        if (target === "u-disconnect") {
          return Promise.reject(new Error("Network connection lost."))
        }
        return Promise.resolve(Response.json({ sent: 1 }))
      })

      const usersPromise = suite.handler.fetch(new Request("http://localhost/broadcast/community/users", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          userIds: ["u-stalled", "u-disconnect", "u-ok"],
          message: communityPresenceEvent,
        }),
      }), suite.env as any)
      await vi.advanceTimersByTimeAsync(FANOUT_STUB_FETCH_TIMEOUT_MS)
      const usersRes = await usersPromise

      expect(usersRes.status).toBe(200)
      await expect(usersRes.json()).resolves.toEqual({ sent: 1 })
      expect(stalledSignals[0]?.aborted).toBe(true)

      const encoded = encodeCommunityBrowserEvent({
        type: "community:read_state.advanced",
        revision: 1,
        inboxChanged: true,
      })
      if (!encoded.ok) throw new Error(encoded.reason)
      const deliveriesPromise = suite.handler.fetch(new Request("http://localhost/broadcast/community/deliveries", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          deliveries: [
            { userId: "u-stalled", event: encoded.envelope },
            { userId: "u-disconnect", event: encoded.envelope },
            { userId: "u-ok", event: encoded.envelope },
          ],
        }),
      }), suite.env as any)
      await vi.advanceTimersByTimeAsync(FANOUT_STUB_FETCH_TIMEOUT_MS)
      const deliveriesRes = await deliveriesPromise

      expect(deliveriesRes.status).toBe(200)
      await expect(deliveriesRes.json()).resolves.toEqual({ sent: 1 })
      expect(stalledSignals[1]?.aborted).toBe(true)
    })
  })

  describe("POST /user/:userId/revoke-session", () => {
    it("routes bounded revoke-session payloads to user DO and rejects oversized or invalid bodies", async () => {
      suite.doMock.stubFetch.mockResolvedValueOnce(Response.json({ closed: 1 }))
      const res = await suite.handler.fetch(new Request("http://localhost/user/u-42/revoke-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-1" }),
      }), suite.env as any)
      expect(res.status).toBe(200)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:u-42")
      const forwarded = suite.doMock.stubFetch.mock.calls[0]?.[0] as Request
      expect(forwarded.url).toBe("http://internal/revoke-session")
      expect(await forwarded.json()).toEqual({ userId: "u-42", sessionId: "sess-1" })

      const badRes = await suite.handler.fetch(new Request("http://localhost/user/u-42/revoke-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: 123 }),
      }), suite.env as any)
      expect(badRes.status).toBe(400)

      const bigRes = await suite.handler.fetch(new Request("http://localhost/user/u-42/revoke-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "x".repeat(5_000) }),
      }), suite.env as any)
      expect(bigRes.status).toBe(413)
    })
  })
})
