import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const { mockMarkAllMentionsReadWithRevision, mockBroadcastToUserSafe } = vi.hoisted(() => ({
  mockMarkAllMentionsReadWithRevision: vi.fn(),
  mockBroadcastToUserSafe: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())
vi.mock("@/lib/community/server/fanout.server", () => ({ broadcastToUserSafe: mockBroadcastToUserSafe }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMention: { markAllMentionsReadWithRevision: mockMarkAllMentionsReadWithRevision },
}))

import { POST } from "./route"

describe("POST /api/community/users/me/inbox/mentions/read-all", () => {
  beforeEach(() => vi.clearAllMocks())

  it("marks all mentions read for the current user", async () => {
    mockMarkAllMentionsReadWithRevision.mockResolvedValue({ count: 2, changed: true, revision: 7 })
    const res = await POST(new NextRequest("http://localhost/api/community/users/me/inbox/mentions/read-all", { method: "POST" }))
    expect(res.status).toBe(200)
    expect(mockMarkAllMentionsReadWithRevision).toHaveBeenCalledWith({}, "u1")
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u1", expect.objectContaining({
      reason: "mention_read_all",
      revision: 7,
    }))
    await expect(res.json()).resolves.toEqual({ ok: true, count: 2, changed: true, revision: 7 })
  })

  it("returns the current revision without broadcasting a duplicate no-op", async () => {
    mockMarkAllMentionsReadWithRevision.mockResolvedValue({ count: 0, changed: false, revision: 7 })
    const res = await POST(new NextRequest("http://localhost/api/community/users/me/inbox/mentions/read-all", { method: "POST" }))
    await expect(res.json()).resolves.toEqual({ ok: true, count: 0, changed: false, revision: 7 })
    expect(mockBroadcastToUserSafe).not.toHaveBeenCalled()
  })
})
