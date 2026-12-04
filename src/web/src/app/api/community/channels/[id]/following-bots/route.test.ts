import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))
vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: { env: { DB: {} }, userId: "user_1" },
    }),
  },
}))

const mockRequireMessageSurfaceAccess = vi.fn()
const mockListFollowingBotsForChannel = vi.fn()

vi.mock("@/lib/community/permissions", () => ({
  requireMessageSurfaceAccess: (...args: unknown[]) => mockRequireMessageSurfaceAccess(...args),
}))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityBotFollow: {
        ...actual.queries.communityBotFollow,
        listFollowingBotsForChannel: (...args: unknown[]) => mockListFollowingBotsForChannel(...args),
      },
    },
  }
})

import { GET } from "./route"

const request = (channelId = "ch_1") =>
  new NextRequest(`http://localhost/api/community/channels/${channelId}/following-bots`)

describe("GET /api/community/channels/[id]/following-bots", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireMessageSurfaceAccess.mockResolvedValue({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", type: "text" } },
    })
    mockListFollowingBotsForChannel.mockResolvedValue([])
  })

  it("rejects callers without surface read access", async () => {
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: false,
      status: 404,
      error: "not found",
    })

    const res = await GET(request("dm_secret"), { params: Promise.resolve({ id: "dm_secret" }) } as any)
    expect(res.status).toBe(404)
    expect(mockListFollowingBotsForChannel).not.toHaveBeenCalled()
  })

  it("returns only minimal public fields (identity, running state, and lastActivityAt) for all following bots", async () => {
    mockListFollowingBotsForChannel.mockResolvedValueOnce([
      {
        id: "bot_alli",
        name: "Alli",
        discriminator: "6011",
        image: "/api/community/bots/bot_alli/avatar",
        avatarVersion: 2,
        statusEmoji: "⚡",
        statusText: "Working on it",
        followUpdatedAt: "2026-12-04T11:00:00.000Z",
        lastActivityAt: "2026-12-04T11:12:30.000Z",
      },
      {
        id: "bot_remote",
        name: "RemoteBot",
        discriminator: "9000",
        image: null,
        avatarVersion: 0,
        statusEmoji: "💤",
        statusText: "Idle",
        followUpdatedAt: "2026-12-04T10:30:00.000Z",
        lastActivityAt: "2026-12-04T10:30:00.000Z",
      },
    ])

    const res = await GET(request("ch_1"), { params: Promise.resolve({ id: "ch_1" }) } as any)
    expect(res.status).toBe(200)
    const body = await res.json() as { bots: Array<Record<string, unknown>> }
    expect(body.bots).toEqual([
      {
        id: "bot_alli",
        name: "Alli",
        discriminator: "6011",
        avatar: "/api/community/bots/bot_alli/avatar?v=2",
        running: true,
        lastActivityAt: "2026-12-04T11:12:30.000Z",
      },
      {
        id: "bot_remote",
        name: "RemoteBot",
        discriminator: "9000",
        avatar: null,
        running: false,
        lastActivityAt: "2026-12-04T10:30:00.000Z",
      },
    ])
    for (const bot of body.bots) {
      expect(Object.keys(bot).sort()).toEqual([
        "avatar",
        "discriminator",
        "id",
        "lastActivityAt",
        "name",
        "running",
      ])
    }
  })
})
