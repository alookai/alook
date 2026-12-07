import { describe, it, expect, vi, beforeEach, afterAll } from "vitest"
import { NextRequest } from "next/server"
import { makeD1Error } from "@alook/shared/db/resilience-testing"

const mockWsDoWorkerFetch = vi.fn<(...args: unknown[]) => Promise<Response>>()
const mockResolveChannelAccessContext = vi.fn()
const mockResolveChannelContentRecipientUserIds = vi.fn()
const mockGetDMPeer = vi.fn()
const mockIsBlocked = vi.fn()
const mockFetch = vi.fn<(...args: unknown[]) => Promise<Response>>()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityChannel: {
        resolveChannelAccessContext: (...a: unknown[]) => mockResolveChannelAccessContext(...a),
      },
      communityMembersResolver: {
        resolveChannelContentRecipientUserIds: (...a: unknown[]) =>
          mockResolveChannelContentRecipientUserIds(...a),
      },
      communityDm: {
        getDMPeer: (...a: unknown[]) => mockGetDMPeer(...a),
      },
      communityFriendship: {
        isBlocked: (...a: unknown[]) => mockIsBlocked(...a),
      },
    },
  }
})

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

vi.mock("@/lib/middleware/helpers", () => {
  const { NextResponse } = require("next/server")
  return {
    writeJSON: (data: unknown, status = 200) => NextResponse.json(data, { status }),
    writeError: (message: string, status: number) => NextResponse.json({ error: message }, { status }),
  }
})

const originalFetch = globalThis.fetch
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "development")
  vi.clearAllMocks()
  globalThis.fetch = mockFetch as unknown as typeof fetch
})

import { GET } from "./route"
import { PRESENCE_MEMBER_CAP } from "@alook/shared"

function getReq(id = "ch1") {
  return new NextRequest(`http://localhost/api/community/channels/${id}/presence`, { method: "GET" })
}

function accessRow(overrides: Record<string, unknown> = {}) {
  const channel = {
    id: "gdm_1",
    type: "group_dm",
    serverId: null,
    categoryId: null,
    parentChannelId: null,
    creatorId: "u1",
    ...(overrides.channel as Record<string, unknown> | undefined),
  }
  return {
    channel,
    anchor: channel,
    role: "member",
    isPrivate: true,
    isChannelMember: true,
    isCreator: channel.creatorId === "u1",
    ...overrides,
  }
}

describe("GET /api/community/channels/[id]/presence", () => {
  it("returns 400 when channel id is missing", async () => {
    const res = await GET(getReq(), { params: {} } as any)
    expect(res.status).toBe(400)
    expect(mockResolveChannelAccessContext).not.toHaveBeenCalled()
  })

  it("returns 403 when caller does not have channel access", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(null)

    const res = await GET(getReq("gdm_secret"), { params: { id: "gdm_secret" } } as any)

    expect(res.status).toBe(403)
    expect(mockResolveChannelContentRecipientUserIds).not.toHaveBeenCalled()
    expect(mockWsDoWorkerFetch).not.toHaveBeenCalled()
  })

  it("returns 403 when a 1:1 DM peer is blocked", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(
      accessRow({ channel: { id: "dm_1", type: "dm", serverId: null, creatorId: null } }),
    )
    mockGetDMPeer.mockResolvedValue({ otherUserId: "u_blocked" })
    mockIsBlocked.mockResolvedValue(true)

    const res = await GET(getReq("dm_1"), { params: { id: "dm_1" } } as any)

    expect(res.status).toBe(403)
    expect(mockWsDoWorkerFetch).not.toHaveBeenCalled()
  })

  it("returns confirmed online and offline members for a group_dm including an online idle bot", async () => {
    const row = accessRow()
    mockResolveChannelAccessContext.mockResolvedValue(row)
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["u1", "bot_idle", "u_off", "bot_idle"])
    mockWsDoWorkerFetch.mockResolvedValue(
      new Response(JSON.stringify({ online: ["u1", "bot_idle"], offline: ["u_off"] }), { status: 200 }),
    )

    const res = await GET(getReq("gdm_1"), { params: { id: "gdm_1" } } as any)

    expect(res.status).toBe(200)
    expect(mockResolveChannelContentRecipientUserIds).toHaveBeenCalledWith({}, "gdm_1", undefined, row.channel)
    const body = await res.json() as { online: string[]; offline: string[]; truncated: boolean; limit: number }
    expect(body).toEqual({
      online: ["u1", "bot_idle"],
      offline: ["u_off"],
      truncated: false,
      limit: PRESENCE_MEMBER_CAP,
    })
    const [url, init] = mockWsDoWorkerFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://internal/presence/users")
    expect(JSON.parse(init.body as string)).toEqual({ ids: ["u1", "bot_idle", "u_off"] })
  })

  it("caps recipient fan-out at PRESENCE_MEMBER_CAP and marks truncated=true", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(
      accessRow({ channel: { id: "ch_pub", type: "text", serverId: "srv_1" }, isPrivate: false }),
    )
    const ids = Array.from({ length: PRESENCE_MEMBER_CAP + 4 }, (_, i) => `u${i}`)
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(ids)
    mockWsDoWorkerFetch.mockImplementation(async () =>
      new Response(JSON.stringify({ online: [], offline: [] }), { status: 200 }),
    )

    const res = await GET(getReq("ch_pub"), { params: { id: "ch_pub" } } as any)

    expect(res.status).toBe(200)
    const body = await res.json() as { truncated: boolean; limit: number }
    expect(body.truncated).toBe(true)
    expect(body.limit).toBe(PRESENCE_MEMBER_CAP)
  })

  it("degrades to stale=true when D1 recipient resolution fails", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    mockResolveChannelAccessContext.mockResolvedValue(accessRow())
    mockResolveChannelContentRecipientUserIds.mockRejectedValue(makeD1Error("internal_error"))

    const res = await GET(getReq("gdm_1"), { params: { id: "gdm_1" } } as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      online: [],
      offline: [],
      truncated: false,
      limit: PRESENCE_MEMBER_CAP,
      stale: true,
    })
    expect(mockWsDoWorkerFetch).not.toHaveBeenCalled()
  }, 10_000)
})

afterAll(() => {
  vi.unstubAllEnvs()
  globalThis.fetch = originalFetch
})
