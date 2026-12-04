import { describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  list: vi.fn(async () => ({ bot_1: [{ channelId: "ch_1", channel: "/Alook#5620/gus-infra", updatedAt: "2026-12-04T06:00:00.000Z" }] })),
}))

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => "primary-db" }))
vi.mock("@alook/shared", () => ({
  queries: { communityBotFollow: { listBotChannelFollowsForMachine: mocks.list } },
  withD1Retry: <T>(fn: () => Promise<T>) => fn(),
}))
vi.mock("@/lib/middleware/community-daemon-auth", () => ({
  machineAuthPolicy: {
    resolve: async () => ({ context: { env: { DB: {} }, machineId: "bound-machine" } }),
  },
}))

import { GET } from "./route"

describe("GET /api/community/daemon/follow", () => {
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
})
