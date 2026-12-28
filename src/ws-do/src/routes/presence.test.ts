import { describe, expect, it, vi } from "vitest"
import { getRouterSharedMocks, useRouterSuite } from "./test-harness"

const { shared: sharedMocks, loggerMocks } = getRouterSharedMocks()

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe("ws-do router", () => {
  const suite = useRouterSuite()

  describe("POST /presence/users", () => {
    it("empty ids array short-circuits and performs zero DO fetches", async () => {
      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [] }),
      })

      const res = await suite.handler.fetch(req, suite.env as any)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ online: [], offline: [] })
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.get).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
      expect(loggerMocks.info).toHaveBeenCalledWith(
        "bulk_presence_check_complete",
        expect.objectContaining({
          targetCount: 0,
          resultCount: 0,
          successCount: 0,
          onlineCount: 0,
          offlineCount: 0,
          staleCount: 0,
          failureCount: 0,
          failureCounts: {
            throw: 0,
            "non-ok": 0,
            "invalid-json": 0,
            "invalid-body": 0,
          },
          maxActive: 0,
          batchSize: 40,
          batchCount: 0,
          durationMs: expect.any(Number),
        }),
      )
    })

    it("returns only online ids from mixed responses", async () => {
      suite.doMock.stubFetch.mockImplementation((req: Request) => {
        // Round-robin: we can't tell which id -- rely on call order.
        const idx = suite.doMock.stubFetch.mock.calls.length - 1
        const online = idx % 2 === 0 // u1 online, u2 offline, u3 online
        return Promise.resolve(new Response(JSON.stringify({ online }), { status: 200 }))
      })

      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["u1", "u2", "u3"] }),
      })

      const res = await suite.handler.fetch(req, suite.env as any)
      const body = await res.json() as { online: string[] }

      expect(res.status).toBe(200)
      expect(body.online).toEqual(["u1", "u3"])
    })

    it("returns empty online list when all ids are offline", async () => {
      suite.doMock.stubFetch.mockImplementation(async () => Response.json({ online: false }))

      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["a", "b", "c"] }),
      })

      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ online: [], offline: ["a", "b", "c"] })
    })

    it("passes ?userId=<id> on every /check-user-online request — the target DO can't recover its own name from ctx (Fix 3)", async () => {
      suite.doMock.stubFetch.mockImplementation(async () => Response.json({ online: true }))

      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["bot-1", "human-2"] }),
      })

      await suite.handler.fetch(req, suite.env as any)

      const urls = suite.doMock.stubFetch.mock.calls.map(([r]) => (r as Request).url)
      expect(urls).toContain("http://internal/check-user-online?userId=bot-1")
      expect(urls).toContain("http://internal/check-user-online?userId=human-2")
    })

    it("returns 400 on malformed body — missing ids", async () => {
      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it("returns 400 on malformed body — ids is not an array", async () => {
      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: "u1" }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it("returns 400 on malformed body — non-string entries", async () => {
      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["u1", 42, "u3"] }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it("returns 400 on invalid JSON body", async () => {
      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not json",
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it("returns 400 when ids array exceeds cap", async () => {
      const ids = Array.from({ length: 1001 }, (_, i) => `u${i}`)
      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      })
      const res = await suite.handler.fetch(req, suite.env as any)
      expect(res.status).toBe(400)
    })

    it.each([1, 40, 41, 81, 400])(
      "limits %i presence targets to sequential batches of at most forty",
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
          return new Response(JSON.stringify({ online: false }), { status: 200 })
        })
        const ids = Array.from({ length: targetCount }, (_, index) => `u${index}`)

        const res = await suite.handler.fetch(new Request("http://localhost/presence/users", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids }),
        }), suite.env as any)

        expect(res.status).toBe(200)
        await expect(res.json()).resolves.toEqual({ online: [], offline: [...ids].sort() })
        expect(maximum).toBe(Math.min(targetCount, 40))
        if (targetCount > 40) expect(startedAfterCompleted[40]).toBe(40)
        if (targetCount > 80) expect(startedAfterCompleted[80]).toBe(80)
        expect(loggerMocks.info).toHaveBeenCalledWith(
          "bulk_presence_check_complete",
          expect.objectContaining({
            targetCount,
            resultCount: targetCount,
            successCount: targetCount,
            onlineCount: 0,
            offlineCount: targetCount,
            staleCount: 0,
            failureCount: 0,
            maxActive: Math.min(targetCount, 40),
            batchSize: 40,
            batchCount: Math.ceil(targetCount / 40),
            durationMs: expect.any(Number),
          }),
        )
      },
    )

    it("deduplicates repeated ids before querying DOs or populating response arrays", async () => {
      suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
        const uid = new URL(request.url).searchParams.get("userId")
        return Response.json({ online: uid === "u1" })
      })

      const res = await suite.handler.fetch(new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["u1", "u2", "u1", "u2", "u1"] }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ online: ["u1"], offline: ["u2"] })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
    })

    it("relays overflow beyond 400 human targets to a relay DO hop so no worker hop hits 1000 subrequests", async () => {
      const ids = Array.from({ length: 1000 }, (_, i) => `u${i}`)
      const relayBodies: Array<{ userIds: string[]; hop: number }> = []
      suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
        const parsedUrl = new URL(request.url)
        if (parsedUrl.pathname === "/room/relay-batch-presence") {
          const payload = await request.json() as { userIds: string[]; hop: number }
          relayBodies.push(payload)
          return Response.json({
            ok: true,
            online: [],
            offline: payload.userIds,
            staleCount: 0,
            failureCount: 0,
            failureCounts: { throw: 0, "non-ok": 0, "invalid-json": 0, "invalid-body": 0 },
            resultCount: payload.userIds.length,
            maxActive: 40,
            batchCount: Math.ceil(payload.userIds.length / 40),
          })
        }
        return Response.json({ online: false })
      })

      const res = await suite.handler.fetch(new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ online: [], offline: [...ids].sort() })
      expect(suite.doMock.stubFetch.mock.calls.length).toBeLessThanOrEqual(400)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("room:relay:batch-presence:1")
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("room:relay:batch-presence:2")
      expect(relayBodies).toEqual([
        { userIds: ids.slice(398, 797), hop: 1 },
        { userIds: ids.slice(797), hop: 2 },
      ])
    })

    it("isolates partial relay chunk failures (hop 1 succeeds while hop 2 returns 503 or throws)", async () => {
      const ids = Array.from({ length: 1000 }, (_, i) => `u${i}`)
      const hop2Len = ids.slice(797).length
      for (const hop2Mode of ["non-ok", "throw"] as const) {
        loggerMocks.info.mockClear()
        suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
          const parsedUrl = new URL(request.url)
          if (parsedUrl.pathname === "/room/relay-batch-presence") {
            const payload = await request.json() as { userIds: string[]; hop: number }
            if (payload.hop === 2) {
              if (hop2Mode === "throw") throw new Error("hop 2 network down")
              return new Response("hop 2 unavailable", { status: 503 })
            }
            return Response.json({
              ok: true,
              online: payload.userIds.slice(0, 10),
              offline: payload.userIds.slice(10),
              staleCount: 0,
              failureCount: 0,
              failureCounts: { throw: 0, "non-ok": 0, "invalid-json": 0, "invalid-body": 0 },
              resultCount: payload.userIds.length,
              maxActive: 40,
              batchCount: Math.ceil(payload.userIds.length / 40),
            })
          }
          return Response.json({ online: false })
        })

        const res = await suite.handler.fetch(new Request("http://localhost/presence/users", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids }),
        }), suite.env as any)

        expect(res.status).toBe(200)
        const body = await res.json() as { online: string[]; offline: string[] }
        expect(body.online).toEqual(ids.slice(398, 408))
        expect(body.offline.length).toBe(398 + (399 - 10))
        expect(loggerMocks.info).toHaveBeenCalledWith(
          "bulk_presence_check_complete",
          expect.objectContaining({
            failureCount: hop2Len,
            failureCounts: expect.objectContaining({
              [hop2Mode]: hop2Len,
              [hop2Mode === "throw" ? "non-ok" : "throw"]: 0,
            }),
          }),
        )
      }
    })

    it("keeps online ids in input order when target responses settle out of order", async () => {
      const gates = new Map([
        ["u1", deferred<Response>()],
        ["u2", deferred<Response>()],
        ["u3", deferred<Response>()],
      ])
      suite.doMock.stubFetch.mockImplementation((request: Request) => {
        const userId = new URL(request.url).searchParams.get("userId")
        return gates.get(userId ?? "")?.promise ?? Promise.reject(new Error("missing gate"))
      })

      const req = new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["u1", "u2", "u3"] }),
      })
      const responsePromise = suite.handler.fetch(req, suite.env as any)

      await vi.waitFor(() => expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(3))
      gates.get("u3")?.resolve(Response.json({ online: true }))
      gates.get("u2")?.resolve(Response.json({ online: false }))
      gates.get("u1")?.resolve(Response.json({ online: true }))

      const res = await responsePromise

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ online: ["u1", "u3"], offline: ["u2"] })
    })

    it("classifies partial failures and continues evaluating every target", async () => {
      suite.doMock.stubFetch.mockImplementation(async () => {
        const index = suite.doMock.stubFetch.mock.calls.length - 1
        if (index === 0) throw new Error("stub down")
        if (index === 1) return new Response("unavailable", { status: 503 })
        if (index === 2) return new Response("not-json", { status: 200 })
        if (index === 3) return Response.json({ online: "yes" })
        if (index === 4) return Response.json({ online: false, stale: true })
        if (index === 5) return Response.json({ online: false })
        return Response.json({ online: true })
      })

      const ids = [
        "throws",
        "non-ok",
        "bad-json",
        "bad-body",
        "stale",
        "offline",
        "online-1",
        "online-2",
      ]
      const res = await suite.handler.fetch(new Request("http://localhost/presence/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ online: ["online-1", "online-2"], offline: ["offline"] })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(ids.length)
      expect(loggerMocks.warn.mock.calls.map(([, fields]) => (
        fields as { failureKind?: string }
      ).failureKind)).toEqual(["throw", "non-ok", "invalid-json", "invalid-body"])
      expect(loggerMocks.info).toHaveBeenCalledWith(
        "bulk_presence_check_complete",
        expect.objectContaining({
          targetCount: 8,
          resultCount: 8,
          successCount: 3,
          onlineCount: 2,
          offlineCount: 1,
          staleCount: 1,
          failureCount: 4,
          failureCounts: {
            throw: 1,
            "non-ok": 1,
            "invalid-json": 1,
            "invalid-body": 1,
          },
          maxActive: 8,
          batchSize: 40,
          batchCount: 1,
          durationMs: expect.any(Number),
        }),
      )
      const completionFields = loggerMocks.info.mock.calls.find(
        ([message]) => message === "bulk_presence_check_complete",
      )?.[1] as Record<string, unknown>
      expect(Object.keys(completionFields).sort()).toEqual([
        "batchCount",
        "batchSize",
        "botCount",
        "durationMs",
        "failureCount",
        "failureCounts",
        "humanCount",
        "maxActive",
        "offlineCount",
        "onlineCount",
        "resultCount",
        "staleCount",
        "successCount",
        "targetCount",
      ])
    })
  })

  describe("POST /presence/server", () => {
    it("reads online user IDs in a single room:server DO RPC without touching D1", async () => {
      sharedMocks.createDb.mockClear()
      const dbPrepareSpy = vi.fn()
      const dbWithSessionSpy = vi.fn()
      const dbBatchSpy = vi.fn()
      const dbExecSpy = vi.fn()
      const envWithDbSpy = {
        ...suite.env,
        DB: { prepare: dbPrepareSpy, withSession: dbWithSessionSpy, batch: dbBatchSpy, exec: dbExecSpy },
      }
      suite.doMock.stubFetch.mockResolvedValueOnce(
        Response.json({ ok: true, onlineUserIds: ["u1", "u2", "u1"] }),
      )

      const res = await suite.handler.fetch(new Request("http://localhost/presence/server", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverId: "srv-1" }),
      }), envWithDbSpy as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ onlineUserIds: ["u1", "u2"] })
      expect(suite.doMock.idFromName).toHaveBeenCalledExactlyOnceWith("room:server:srv-1")
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(1)
      expect(sharedMocks.createDb).not.toHaveBeenCalled()
      expect(dbPrepareSpy).not.toHaveBeenCalled()
      expect(dbWithSessionSpy).not.toHaveBeenCalled()
      expect(dbBatchSpy).not.toHaveBeenCalled()
      expect(dbExecSpy).not.toHaveBeenCalled()
      const [roomReq] = suite.doMock.stubFetch.mock.calls[0] as [Request]
      expect(new URL(roomReq.url).pathname).toBe("/room/online-users")
      expect(roomReq.method).toBe("POST")
    })

    it.each([
      ["invalid json", "not-json"],
      ["missing serverId", JSON.stringify({})],
      ["empty serverId", JSON.stringify({ serverId: "" })],
      ["non-string serverId", JSON.stringify({ serverId: 123 })],
    ])("returns 400 on %s", async (_label, body) => {
      const res = await suite.handler.fetch(new Request("http://localhost/presence/server", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }), suite.env as any)
      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("returns 503 when room:server DO fails, returns non-OK, or returns malformed body", async () => {
      suite.doMock.stubFetch.mockRejectedValueOnce(new Error("do down"))
      expect((await suite.handler.fetch(new Request("http://localhost/presence/server", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverId: "srv-1" }),
      }), suite.env as any)).status).toBe(503)

      suite.doMock.stubFetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      expect((await suite.handler.fetch(new Request("http://localhost/presence/server", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverId: "srv-1" }),
      }), suite.env as any)).status).toBe(503)

      suite.doMock.stubFetch.mockResolvedValueOnce(Response.json({ ok: true, onlineUserIds: [42] }))
      expect((await suite.handler.fetch(new Request("http://localhost/presence/server", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverId: "srv-1" }),
      }), suite.env as any)).status).toBe(503)
    })
  })

  describe("POST /presence/room-change", () => {
    const fetchPresence = (req: Request) =>
      suite.handler.fetch(req, suite.env as Parameters<typeof suite.handler.fetch>[1])

    it("syncs single and batched user presence updates to deduplicated room:server DOs", async () => {
      suite.doMock.stubFetch.mockResolvedValue(Response.json({ ok: true, notified: 1 }))

      const single = await fetchPresence(new Request("http://localhost/presence/room-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverIds: ["srv-1", "srv-2", "srv-1"], userId: "bot-1", online: true }),
      }))
      expect(single.status).toBe(200)
      await expect(single.json()).resolves.toEqual({ ok: true, servers: 2 })
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("room:server:srv-1")
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("room:server:srv-2")
      const [req1] = suite.doMock.stubFetch.mock.calls[0] as [Request]
      expect(new URL(req1.url).pathname).toBe("/room/presence-change")
      expect(await req1.json()).toEqual({ userId: "bot-1", online: true })

      suite.doMock.stubFetch.mockClear()
      const batch = await fetchPresence(new Request("http://localhost/presence/room-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serverIds: ["srv-1"], userIds: ["bot-1", "bot-2"], online: false }),
      }))
      expect(batch.status).toBe(200)
      const [req2] = suite.doMock.stubFetch.mock.calls[0] as [Request]
      expect(await req2.json()).toEqual({ userIds: ["bot-1", "bot-2"], online: false })
    })

    it.each([
      ["invalid json", "not-json"],
      ["non-object", JSON.stringify(["srv-1"])],
      ["empty serverIds", JSON.stringify({ serverIds: [], userId: "bot-1", online: true })],
      ["invalid userId", JSON.stringify({ serverIds: ["srv-1"], userId: "", online: true })],
      ["non-boolean online", JSON.stringify({ serverIds: ["srv-1"], userId: "bot-1", online: "yes" })],
    ])("returns 400 on %s", async (_label, body) => {
      const res = await fetchPresence(new Request("http://localhost/presence/room-change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }))
      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })
  })

  describe("POST /presence/owned-bot-runtime", () => {
    it("routes owned-bot-runtime to Owner User DO and rejects invalid payloads", async () => {
      const snapshot = { bots: { bot_1: { activityState: "running", workingClones: 2, totalClones: 3 } } }
      suite.doMock.stubFetch.mockResolvedValueOnce(Response.json(snapshot))
      const res = await suite.handler.fetch(new Request("http://localhost/presence/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ownerUserId: "u_owner" }),
      }), suite.env as any)
      expect(res.status).toBe(200)
      expect(suite.doMock.idFromName).toHaveBeenCalledWith("user:u_owner")
      await expect(res.json()).resolves.toEqual(snapshot)

      const bad = await suite.handler.fetch(new Request("http://localhost/presence/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ownerUserId: "" }),
      }), suite.env as any)
      expect(bad.status).toBe(400)

      // Mutation path: offline_machine forwards target header + JSON body to Owner User DO.
      const fetchOwned = (req: Request) =>
        suite.handler.fetch(req, suite.env as Parameters<typeof suite.handler.fetch>[1])
      suite.doMock.stubFetch.mockClear()
      suite.doMock.stubFetch.mockResolvedValueOnce(Response.json({ sent: 1, changed: true }))
      const mutRes = await fetchOwned(new Request("http://localhost/presence/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ownerUserId: "u_owner",
          mutation: { op: "offline_machine", machineId: "cm_1" },
        }),
      }))
      expect(mutRes.status).toBe(200)
      const [mutReq] = suite.doMock.stubFetch.mock.calls[0] as [Request]
      expect(mutReq.url).toBe("http://internal/owned-bot-runtime")
      expect(mutReq.headers.get("x-alook-internal-user-target")).toBe("u_owner")
      await expect(mutReq.json()).resolves.toEqual({ op: "offline_machine", machineId: "cm_1" })

      for (const badBody of [
        JSON.stringify({ ownerUserId: "u_owner", mutation: { op: "unknown", machineId: "cm_1" } }),
        JSON.stringify({ ownerUserId: "u_owner", mutation: "bad" }),
        JSON.stringify([]),
      ]) {
        const badMut = await fetchOwned(new Request("http://localhost/presence/owned-bot-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: badBody,
        }))
        expect(badMut.status).toBe(400)
      }
    })
  })

  describe("POST /presence/desktop-active", () => {
    it("short-circuits empty ids with zero DO fetches", async () => {
      const res = await suite.handler.fetch(new Request("http://localhost/presence/desktop-active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [] }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ activeUserIds: [] })
      expect(suite.doMock.idFromName).not.toHaveBeenCalled()
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("deduplicates ids, queries /check-desktop-active?userId=<id>, and returns sorted activeUserIds", async () => {
      suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
        const uid = new URL(request.url).searchParams.get("userId")
        return Response.json({ active: uid === "u3" || uid === "u1" })
      })

      const res = await suite.handler.fetch(new Request("http://localhost/presence/desktop-active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["u3", "u2", "u1", "u3"] }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ activeUserIds: ["u1", "u3"] })
      expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(3)
      const urls = suite.doMock.stubFetch.mock.calls.map(([r]) => (r as Request).url)
      expect(urls).toContain("http://internal/check-desktop-active?userId=u1")
      expect(urls).toContain("http://internal/check-desktop-active?userId=u2")
      expect(urls).toContain("http://internal/check-desktop-active?userId=u3")
    })

    it.each([
      ["invalid json", "not-json"],
      ["missing ids", JSON.stringify({})],
      ["non-array ids", JSON.stringify({ ids: "u1" })],
      ["non-string entry", JSON.stringify({ ids: ["u1", 42] })],
      ["empty userId", JSON.stringify({ ids: [""] })],
      ["oversized userId target", JSON.stringify({ ids: ["u1", "u".repeat(300)] })],
      ["too many ids", JSON.stringify({ ids: Array.from({ length: 201 }, (_, i) => `u${i}`) })],
    ])("returns 400 on %s", async (_label, body) => {
      const res = await suite.handler.fetch(new Request("http://localhost/presence/desktop-active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }), suite.env as any)
      expect(res.status).toBe(400)
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    })

    it("fails open to inactive per target on throw, non-ok, invalid json, or invalid body", async () => {
      suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
        const uid = new URL(request.url).searchParams.get("userId")
        if (uid === "u-active") return Response.json({ active: true })
        if (uid === "u-throw") throw new Error("do down")
        if (uid === "u-503") return new Response("unavailable", { status: 503 })
        if (uid === "u-bad-json") return new Response("not-json", { status: 200 })
        return Response.json({ active: "yes" })
      })

      const res = await suite.handler.fetch(new Request("http://localhost/presence/desktop-active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["u-active", "u-throw", "u-503", "u-bad-json", "u-bad-body"] }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ activeUserIds: ["u-active"] })
      expect(loggerMocks.warn).toHaveBeenCalledTimes(4)
    })

    it("batches desktop-active checks in bounded waves of at most 40", async () => {
      let active = 0
      let maxActive = 0
      suite.doMock.stubFetch.mockImplementation(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Promise.resolve()
        active -= 1
        return Response.json({ active: false })
      })

      const ids = Array.from({ length: 85 }, (_, i) => `u${i}`)
      const res = await suite.handler.fetch(new Request("http://localhost/presence/desktop-active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      }), suite.env as any)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ activeUserIds: [] })
      expect(maxActive).toBe(40)
    })
  })
})
