import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const { mockDismissMentionWithRevision, mockBroadcastToUserSafe } = vi.hoisted(() => ({
  mockDismissMentionWithRevision: vi.fn(),
  mockBroadcastToUserSafe: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())
vi.mock("@/lib/community/server/fanout.server", () => ({ broadcastToUserSafe: mockBroadcastToUserSafe }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMention: { dismissMentionWithRevision: mockDismissMentionWithRevision },
}))

import { DELETE } from "./route"

describe("DELETE /api/community/users/me/inbox/mentions/{id}", () => {
  beforeEach(() => vi.clearAllMocks())

  it("deletes the mention scoped to the current user", async () => {
    // The query returns the number of rows affected; a real hit returns 1.
    mockDismissMentionWithRevision.mockResolvedValue({ changed: true, revision: 4 })
    const res = await DELETE(new NextRequest("http://localhost/api/community/users/me/inbox/mentions/mn1", { method: "DELETE" }), {
      params: { id: "mn1" },
    } as never)
    expect(res.status).toBe(200)
    expect(mockDismissMentionWithRevision).toHaveBeenCalledWith({}, "u1", "mn1")
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u1", expect.objectContaining({
      reason: "mention_dismiss",
      revision: 4,
    }))
    await expect(res.json()).resolves.toEqual({ ok: true, changed: true, revision: 4 })
  })

  it("404 when the mention does not exist or belongs to another user", async () => {
    mockDismissMentionWithRevision.mockResolvedValue({ changed: false, revision: 4 })
    const res = await DELETE(new NextRequest("http://localhost/api/community/users/me/inbox/mentions/mn1", { method: "DELETE" }), {
      params: { id: "mn1" },
    } as never)
    expect(res.status).toBe(404)
  })

  it("400 when mention id is missing from route params", async () => {
    const res = await DELETE(new NextRequest("http://localhost/api/community/users/me/inbox/mentions/", { method: "DELETE" }), {
      params: {},
    } as never)
    expect(res.status).toBe(400)
    expect(mockDismissMentionWithRevision).not.toHaveBeenCalled()
  })
})
