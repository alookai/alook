import { describe, it, expect, vi, beforeEach, afterAll } from "vitest"
import { NextRequest } from "next/server"

const mockWsDoWorkerFetch = vi.fn<(...args: unknown[]) => Promise<Response>>()
const mockGetServerPresenceRoster = vi.fn()
const mockFetch = vi.fn<(...args: unknown[]) => Promise<Response>>()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMembersResolver: {
    getServerPresenceRoster: (...a: unknown[]) => mockGetServerPresenceRoster(...a),
  },
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => {
      const env = {
        DB: {},
        WS_DO_WORKER: { fetch: (...a: unknown[]) => mockWsDoWorkerFetch(...a) },
      }
      return { context: { env, userId: "u1", email: "u@t.com" } }
    },
  },
}))

const originalFetch = globalThis.fetch
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "development")
  vi.clearAllMocks()
  globalThis.fetch = mockFetch as unknown as typeof fetch
})

import { GET } from "./route"
import { PRESENCE_MEMBER_CAP } from "@alook/shared"

function getReq() {
  return new NextRequest("http://localhost/api/community/servers/s1/presence", { method: "GET" })
}

const ctx = { params: { id: "s1" } } as any

describe("GET /api/community/servers/[id]/presence", () => {
  it("returns 403 when caller is not a member of the server without touching ws-do", async () => {
    mockGetServerPresenceRoster.mockResolvedValue(null)

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(403)
    expect(mockWsDoWorkerFetch).not.toHaveBeenCalled()
  })

  it("intersects room:server online humans with D1 roster and uses D1-authoritative bot presence", async () => {
    mockGetServerPresenceRoster.mockResolvedValue({
      humanUserIds: ["u1", "u2", "u3"],
      onlineBotUserIds: ["bot-on"],
      offlineBotUserIds: ["bot-off"],
      truncated: false,
    })
    // Upstream room contains a stale bot id (`bot-off`) and a foreign/ex-member id (`another-server`).
    // Both must be ignored: D1 is authoritative for membership and bot status.
    mockWsDoWorkerFetch.mockResolvedValue(
      Response.json({ onlineUserIds: ["u1", "u3", "bot-off", "another-server"] }),
    )

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as {
      online: string[]
      offline: string[]
      truncated: boolean
      limit: number
    }
    expect(body.online.sort()).toEqual(["bot-on", "u1", "u3"])
    expect(body.offline.sort()).toEqual(["bot-off", "u2"])
    expect(body.truncated).toBe(false)
    expect(body.limit).toBe(PRESENCE_MEMBER_CAP)
    expect(Object.keys(body).sort()).toEqual(["limit", "offline", "online", "truncated"])
    expect(mockWsDoWorkerFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockWsDoWorkerFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://internal/presence/server")
    expect(init.method).toBe("POST")
    expect(JSON.parse(init.body as string)).toEqual({ serverId: "s1" })
  })

  it("sets truncated=true and still performs a single /presence/server RPC even at PRESENCE_MEMBER_CAP", async () => {
    const humanUserIds = Array.from({ length: PRESENCE_MEMBER_CAP }, (_, i) => `u${i}`)
    mockGetServerPresenceRoster.mockResolvedValue({
      humanUserIds,
      onlineBotUserIds: [],
      offlineBotUserIds: [],
      truncated: true,
    })
    mockWsDoWorkerFetch.mockResolvedValue(Response.json({ onlineUserIds: ["u0", "u9999"] }))

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as {
      online: string[]
      offline: string[]
      truncated: boolean
      limit: number
    }
    expect(body.truncated).toBe(true)
    expect(body.limit).toBe(PRESENCE_MEMBER_CAP)
    expect(body.online).toEqual(["u0"])
    expect(body.offline).toHaveLength(PRESENCE_MEMBER_CAP - 1)
    expect(mockWsDoWorkerFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("HTTP fallback fires when WS_DO_WORKER.fetch throws (binding unavailable)", async () => {
    mockGetServerPresenceRoster.mockResolvedValue({
      humanUserIds: ["u1", "u2"],
      onlineBotUserIds: [],
      offlineBotUserIds: [],
      truncated: false,
    })
    mockWsDoWorkerFetch.mockRejectedValue(new Error("binding missing"))
    mockFetch.mockResolvedValue(Response.json({ onlineUserIds: ["u1"] }))

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { online: string[]; offline: string[] }
    expect(body.online).toEqual(["u1"])
    expect(body.offline).toEqual(["u2"])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/presence\/server$/)
    expect(init.method).toBe("POST")
    expect(JSON.parse(init.body as string)).toEqual({ serverId: "s1" })
  })

  it("HTTP fallback fires when WS_DO_WORKER.fetch returns non-OK (5xx)", async () => {
    mockGetServerPresenceRoster.mockResolvedValue({
      humanUserIds: ["u1", "u2"],
      onlineBotUserIds: [],
      offlineBotUserIds: [],
      truncated: false,
    })
    mockWsDoWorkerFetch.mockResolvedValue(new Response("boom", { status: 500 }))
    mockFetch.mockResolvedValue(Response.json({ onlineUserIds: ["u2"] }))

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { online: string[]; offline: string[] }
    expect(body.online).toEqual(["u2"])
    expect(body.offline).toEqual(["u1"])
    expect(mockWsDoWorkerFetch).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it("returns stale=true instead of inventing offline values when ws-do is unavailable or malformed", async () => {
    mockGetServerPresenceRoster.mockResolvedValue({
      humanUserIds: ["u1"],
      onlineBotUserIds: [],
      offlineBotUserIds: [],
      truncated: false,
    })
    mockWsDoWorkerFetch.mockResolvedValue(new Response("unavailable", { status: 503 }))
    mockFetch.mockResolvedValue(new Response("unavailable", { status: 503 }))

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      online: [],
      offline: [],
      truncated: false,
      limit: PRESENCE_MEMBER_CAP,
      stale: true,
    })
  })

  it("retries transient D1 errors and returns 503 with Retry-After when D1 stays unavailable", async () => {
    mockGetServerPresenceRoster
      .mockRejectedValueOnce(new Error("D1_ERROR: Network connection lost"))
      .mockResolvedValueOnce({
        humanUserIds: ["u1"],
        onlineBotUserIds: [],
        offlineBotUserIds: [],
        truncated: false,
      })
    mockWsDoWorkerFetch.mockResolvedValue(Response.json({ onlineUserIds: ["u1"] }))

    const recovered = await GET(getReq(), ctx)
    expect(recovered.status).toBe(200)
    expect(await recovered.json()).toMatchObject({ online: ["u1"], offline: [] })
    expect(mockGetServerPresenceRoster).toHaveBeenCalledTimes(2)

    mockGetServerPresenceRoster.mockReset()
    mockWsDoWorkerFetch.mockClear()
    mockGetServerPresenceRoster.mockRejectedValue(new Error("D1_ERROR: SQLITE_BUSY"))

    const failed = await GET(getReq(), ctx)
    expect(failed.status).toBe(503)
    expect(failed.headers.get("Retry-After")).toBe("1")
    expect(mockWsDoWorkerFetch).not.toHaveBeenCalled()
  })
})

afterAll(() => {
  vi.unstubAllEnvs()
  globalThis.fetch = originalFetch
})
