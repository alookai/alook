import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  list: vi.fn(async () => ({
    bot_1: [{ channelId: "ch_1", channel: "/Alook#5620/gus-infra", updatedAt: "2026-12-04T06:00:00.000Z" }],
  })),
  clear: vi.fn(async () => ({
    authorized: true,
    clearedChannelIds: ["ch_1"],
    serverIdByChannelId: new Map<string, string | null>([["ch_1", "srv_1"]]),
  })),
  fanOut: vi.fn(async () => undefined),
}))

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => "primary-db" }))
vi.mock("@alook/shared/db", () => ({
  queries: {
    communityBotFollow: {
      listBotChannelFollowsForMachine: mocks.list,
      clearBotChannelFollowsForMachine: mocks.clear,
    },
  },
  withD1Retry: <T>(fn: () => Promise<T>) => fn(),
}))
vi.mock("@alook/shared", () => ({
  WS_EVENTS: { BOT_FOLLOW_UPDATE: "community:bot_follow.update" },
}))
vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToChannel: mocks.fanOut,
}))
vi.mock("@/lib/middleware/community-daemon-auth", () => ({
  machineAuthPolicy: {
    resolve: async () => ({ context: { env: { DB: {} }, machineId: "bound-machine" } }),
  },
}))

import { DELETE, GET } from "./route"

describe("/api/community/daemon/follow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("lists machine-scoped follows from primary DB and supports optional botId filtering", async () => {
    const allRes = await GET(new NextRequest("https://alook.ai/api/community/daemon/follow"))
    expect(allRes.status).toBe(200)
    expect(mocks.list).toHaveBeenLastCalledWith("primary-db", "bound-machine", { botId: undefined })
    expect(await allRes.json()).toEqual({
      follows: { bot_1: [{ channelId: "ch_1", channel: "/Alook#5620/gus-infra", updatedAt: "2026-12-04T06:00:00.000Z" }] },
    })

    const singleRes = await GET(new NextRequest("https://alook.ai/api/community/daemon/follow?botId=bot_1"))
    expect(singleRes.status).toBe(200)
    expect(mocks.list).toHaveBeenLastCalledWith("primary-db", "bound-machine", { botId: "bot_1" })

    const invalidRes = await GET(new NextRequest("https://alook.ai/api/community/daemon/follow?botId=%20"))
    expect(invalidRes.status).toBe(400)
  })

  it("clears machine-scoped bot follows on DELETE, emits WS unfollowed updates, and validates input/auth", async () => {
    const res = await DELETE(new NextRequest("https://alook.ai/api/community/daemon/follow", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: "bot_1", channelIds: ["ch_1", "ch_1"] }),
    }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, cleared: ["ch_1"] })
    expect(mocks.clear).toHaveBeenCalledWith("primary-db", {
      machineId: "bound-machine",
      botId: "bot_1",
      channelIds: ["ch_1"],
    })
    expect(mocks.fanOut).toHaveBeenCalledWith("ch_1", expect.objectContaining({
      type: "community:bot_follow.update",
      channelId: "ch_1",
      serverId: "srv_1",
      botId: "bot_1",
      state: "unfollowed",
    }))

    mocks.clear.mockResolvedValueOnce({
      authorized: false,
      clearedChannelIds: [],
      serverIdByChannelId: new Map(),
    })
    const denied = await DELETE(new NextRequest("https://alook.ai/api/community/daemon/follow", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: "bot_other", channelIds: ["ch_1"] }),
    }))
    expect(denied.status).toBe(403)

    const bad = await DELETE(new NextRequest("https://alook.ai/api/community/daemon/follow", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: "", channelIds: [] }),
    }))
    expect(bad.status).toBe(400)
  })
})
