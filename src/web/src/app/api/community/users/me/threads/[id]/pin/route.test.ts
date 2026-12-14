import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"

const mockRequireChannelAccess = vi.fn()
const mockPinThreadConversation = vi.fn()
const mockUnpinThreadConversation = vi.fn()
const mockBroadcastToUserSafe = vi.fn()

vi.mock("@/lib/db", () => ({ getPrimaryDb: vi.fn(() => ({})) }))
vi.mock("@/lib/community/server/permissions.server", () => ({
  requireChannelAccess: (...args: unknown[]) => mockRequireChannelAccess(...args),
}))
vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: (...args: unknown[]) => mockBroadcastToUserSafe(...args),
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityThreadPin: {
    pinThreadConversation: (...args: unknown[]) => mockPinThreadConversation(...args),
    unpinThreadConversation: (...args: unknown[]) => mockUnpinThreadConversation(...args),
  },
}))
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())

import { DELETE, PUT } from "./route"

describe("/api/community/users/me/threads/[id]/pin", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
  })

  it("pins an accessible server thread and broadcasts community:channel_pin.changed", async () => {
    mockRequireChannelAccess.mockResolvedValue({
      ok: true,
      value: {
        channel: { id: "thread_1", type: "thread", serverId: "srv_1", parentChannelId: "forum_1" },
      },
    })
    mockPinThreadConversation.mockResolvedValue({
      status: "pinned",
      channelId: "thread_1",
      parentChannelId: "forum_1",
      serverId: "srv_1",
      pinnedAt: "2026-12-10T12:00:00.000Z",
    })
    const req = new NextRequest("http://localhost/api/community/users/me/threads/thread_1/pin", { method: "PUT" })
    const res = await PUT(req, { params: Promise.resolve({ id: "thread_1" }) } as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ channelId: "thread_1", pinnedAt: "2026-12-10T12:00:00.000Z" })
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u1", {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: "thread_1",
      pinnedAt: "2026-12-10T12:00:00.000Z",
    })
  })

  it("returns 404 when caller lacks read access or target is not a server thread", async () => {
    mockRequireChannelAccess.mockResolvedValue({ ok: false, status: 404, error: "not found" })
    const req = new NextRequest("http://localhost/api/community/users/me/threads/thread_1/pin", { method: "PUT" })
    expect((await PUT(req, { params: Promise.resolve({ id: "thread_1" }) } as any)).status).toBe(404)

    mockRequireChannelAccess.mockResolvedValue({
      ok: true,
      value: { channel: { id: "grp_t", type: "thread", serverId: null, parentChannelId: "grp_1" } },
    })
    expect((await PUT(req, { params: Promise.resolve({ id: "grp_t" }) } as any)).status).toBe(404)
    expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
  })

  it("returns 409 when per-parent pin cap of 5 is reached", async () => {
    mockRequireChannelAccess.mockResolvedValue({
      ok: true,
      value: {
        channel: { id: "thread_6", type: "thread", serverId: "srv_1", parentChannelId: "forum_1" },
      },
    })
    mockPinThreadConversation.mockResolvedValue({ status: "limit-reached", limit: 5 })
    const req = new NextRequest("http://localhost/api/community/users/me/threads/thread_6/pin", { method: "PUT" })
    const res = await PUT(req, { params: Promise.resolve({ id: "thread_6" }) } as any)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "You can pin up to 5 threads per channel" })
    expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
  })

  it("unpins a thread and broadcasts pinnedAt: null", async () => {
    mockUnpinThreadConversation.mockResolvedValue(undefined)
    const req = new NextRequest("http://localhost/api/community/users/me/threads/thread_1/pin", { method: "DELETE" })
    const res = await DELETE(req, { params: Promise.resolve({ id: "thread_1" }) } as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ channelId: "thread_1", pinnedAt: null })
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u1", {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: "thread_1",
      pinnedAt: null,
    })
  })
})
