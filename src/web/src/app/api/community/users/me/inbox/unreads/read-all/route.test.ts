import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const { mockMarkAllServerChannelsRead, mockListVisibleChannelIds, mockBroadcastToUserSafe, mockGetPrimaryDb } = vi.hoisted(() => ({
  mockMarkAllServerChannelsRead: vi.fn(),
  mockListVisibleChannelIds: vi.fn(),
  mockBroadcastToUserSafe: vi.fn(),
  mockGetPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb({ getPrimaryDb: mockGetPrimaryDb }))
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())
vi.mock("@/lib/community/server/fanout.server", () => ({ broadcastToUserSafe: mockBroadcastToUserSafe }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityReadState: { markAllServerChannelsRead: mockMarkAllServerChannelsRead },
  communityChannel: { listVisibleChannelIdsForUser: mockListVisibleChannelIds },
}))

import { POST } from "./route"

describe("POST /api/community/users/me/inbox/unreads/read-all", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListVisibleChannelIds.mockResolvedValue(["c1", "c2"])
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
  })

  it("returns the count of NON-EMPTY channels marked read (invariant: empty channels excluded)", async () => {
    // Post-invariant: count == channels that actually received an aligned
    // write. Empty channels are skipped, so this is <= reachable-channel count.
    mockMarkAllServerChannelsRead.mockResolvedValue({ count: 7, changed: true, revision: 3 })
    const res = await POST(new NextRequest("http://localhost/api/community/users/me/inbox/unreads/read-all", { method: "POST" }))
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, count: 7, changed: true, revision: 3 })
    // Scoped to the viewer's visible channels (resolved once, passed through).
    expect(mockMarkAllServerChannelsRead).toHaveBeenCalledWith(
      { kind: "primary-db" },
      "u1",
      ["c1", "c2"],
    )
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u1", {
      type: "community:inbox.changed",
      revision: 3,
      inboxChanged: true,
      reason: "read_all",
    })
    expect(mockGetPrimaryDb).toHaveBeenCalledOnce()
  })

  it("returns count 0 when every channel is empty (nothing to write)", async () => {
    mockMarkAllServerChannelsRead.mockResolvedValue({ count: 0, changed: false, revision: 3 })
    const res = await POST(new NextRequest("http://localhost/api/community/users/me/inbox/unreads/read-all", { method: "POST" }))
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, count: 0, changed: false, revision: 3 })
    expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
  })
})
