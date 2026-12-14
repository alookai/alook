import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"

const mockPinDmConversation = vi.fn()
const mockUnpinDmConversation = vi.fn()
const mockBroadcastToUserSafe = vi.fn()

vi.mock("@/lib/db", () => ({ getPrimaryDb: vi.fn(() => ({})) }))
vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: (...args: unknown[]) => mockBroadcastToUserSafe(...args),
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityDmPin: {
    pinDmConversation: (...args: unknown[]) => mockPinDmConversation(...args),
    unpinDmConversation: (...args: unknown[]) => mockUnpinDmConversation(...args),
  },
}))
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())

import { DELETE, PUT } from "./route"

describe("/api/community/users/me/dms/[id]/pin", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
  })

  it("pins an accessible DM and broadcasts community:channel_pin.changed", async () => {
    mockPinDmConversation.mockResolvedValue({ pinned: true, pinnedAt: "2026-12-09T12:00:00.000Z" })
    const req = new NextRequest("http://localhost/api/community/users/me/dms/dm_1/pin", { method: "PUT" })
    const res = await PUT(req, { params: Promise.resolve({ id: "dm_1" }) } as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ channelId: "dm_1", pinnedAt: "2026-12-09T12:00:00.000Z" })
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u1", {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: "dm_1",
      pinnedAt: "2026-12-09T12:00:00.000Z",
    })
  })

  it("returns 404 without broadcasting when the conversation is not an accessible DM", async () => {
    mockPinDmConversation.mockResolvedValue({ pinned: false, pinnedAt: null })
    const req = new NextRequest("http://localhost/api/community/users/me/dms/ch_text/pin", { method: "PUT" })
    const res = await PUT(req, { params: Promise.resolve({ id: "ch_text" }) } as any)
    expect(res.status).toBe(404)
    expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
  })

  it("unpins a DM and broadcasts pinnedAt: null", async () => {
    mockUnpinDmConversation.mockResolvedValue(undefined)
    const req = new NextRequest("http://localhost/api/community/users/me/dms/dm_1/pin", { method: "DELETE" })
    const res = await DELETE(req, { params: Promise.resolve({ id: "dm_1" }) } as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ channelId: "dm_1", pinnedAt: null })
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u1", {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: "dm_1",
      pinnedAt: null,
    })
  })
})
