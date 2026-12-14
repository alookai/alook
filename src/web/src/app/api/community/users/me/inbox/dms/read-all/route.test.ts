import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  markAll: vi.fn(),
  broadcast: vi.fn(),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@/lib/db", () => ({
  getPrimaryDb: (...args: unknown[]) => mocks.getPrimaryDb(...args),
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityReadState: { markAllDmsRead: (...args: unknown[]) => mocks.markAll(...args) },
}))
vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: (...args: unknown[]) => mocks.broadcast(...args),
}))
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ email: "u@example.com" }))

import { POST } from "./route"

describe("POST /api/community/users/me/inbox/dms/read-all", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.broadcast.mockResolvedValue(undefined)
  })

  it("broadcasts the committed revision to every same-account socket", async () => {
    mocks.markAll.mockResolvedValue({ count: 3, changed: true, revision: 8 })
    const response = await POST(new Request("http://localhost", { method: "POST" }) as any)
    await expect(response.json()).resolves.toEqual({ ok: true, count: 3, changed: true, revision: 8 })
    expect(mocks.broadcast).toHaveBeenCalledWith("u1", {
      type: "community:inbox.changed",
      revision: 8,
      inboxChanged: true,
      reason: "read_all",
    })
    expect(mocks.markAll).toHaveBeenCalledWith({ kind: "primary-db" }, "u1")
  })

  it("does not broadcast an empty read-all no-op", async () => {
    mocks.markAll.mockResolvedValue({ count: 0, changed: false, revision: 8 })
    const response = await POST(new Request("http://localhost", { method: "POST" }) as any)
    await expect(response.json()).resolves.toEqual({ ok: true, count: 0, changed: false, revision: 8 })
    expect(mocks.broadcast).not.toHaveBeenCalled()
  })
})
