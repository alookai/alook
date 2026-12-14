import { beforeEach, describe, expect, it, vi } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const { getMember, getCategoriesByIds, reorderCategories, fanOut } = vi.hoisted(() => ({
  getMember: vi.fn(),
  getCategoriesByIds: vi.fn(),
  reorderCategories: vi.fn(),
  fanOut: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ env: {} }))
vi.mock("@/lib/community/server/fanout.server", () => ({ fanOutToServerMembers: fanOut }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMember: { getMember },
  communityCategory: { getCategoriesByIds, reorderCategories },
}))

import { PATCH } from "./route"

const ctx = { params: { id: "s1" } } as never
const request = (categoryIds: string[]) => createJsonRequest("/api/community/servers/s1/categories/reorder", "PATCH", { categoryIds })

describe("PATCH /api/community/servers/[id]/categories/reorder", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getMember.mockResolvedValue({ id: "m1", role: "admin" })
    fanOut.mockResolvedValue(undefined)
  })

  it("fans out the exact validated subset after every row updates", async () => {
    getCategoriesByIds.mockResolvedValue([
      { id: "cat2", serverId: "s1" },
      { id: "cat1", serverId: "s1" },
    ])
    reorderCategories.mockResolvedValue([{ id: "cat2" }, { id: "cat1" }])

    const response = await PATCH(request(["cat2", "cat1"]), ctx)

    expect(response.status).toBe(200)
    expect(reorderCategories).toHaveBeenCalledWith({}, "s1", ["cat2", "cat1"])
    expect(fanOut).toHaveBeenCalledWith("s1", expect.objectContaining({
      categories: [{ id: "cat2", position: 0 }, { id: "cat1", position: 1 }],
    }))
  })

  it("returns 409 and emits no WS projection on a concurrent validation miss", async () => {
    getCategoriesByIds.mockResolvedValue([
      { id: "cat2", serverId: "s1" },
      { id: "cat1", serverId: "s1" },
    ])
    reorderCategories.mockResolvedValue([{ id: "cat2" }])

    const response = await PATCH(request(["cat2", "cat1"]), ctx)

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: "category order changed concurrently" })
    expect(fanOut).not.toHaveBeenCalled()
  })

  it("rejects duplicates before reading or writing categories", async () => {
    const response = await PATCH(request(["cat1", "cat1"]), ctx)
    expect(response.status).toBe(400)
    expect(getCategoriesByIds).not.toHaveBeenCalled()
    expect(reorderCategories).not.toHaveBeenCalled()
    expect(fanOut).not.toHaveBeenCalled()
  })
})
