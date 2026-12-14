import { describe, it, expect, vi, beforeEach } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const { mockGetMember, mockGetCategory, mockUpdateCategory, mockDeleteCategory, mockHasChannels, mockFanOut } = vi.hoisted(() => ({
  mockGetMember: vi.fn(),
  mockGetCategory: vi.fn(),
  mockUpdateCategory: vi.fn(),
  mockDeleteCategory: vi.fn(),
  mockHasChannels: vi.fn(),
  mockFanOut: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())
vi.mock("@/lib/community/server/fanout.server", () => ({ fanOutToServerMembers: mockFanOut }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMember: { getMember: mockGetMember },
  communityCategory: { getCategory: mockGetCategory, updateCategory: mockUpdateCategory, deleteCategory: mockDeleteCategory, hasChannels: mockHasChannels },
}))

import { PATCH, DELETE } from "./route"

const ctx = { params: { id: "s1", catId: "cat1" } } as any
const patchReq = (body: unknown) => createJsonRequest("/api/community/servers/s1/categories/cat1", "PATCH", body)
const delReq = () => createJsonRequest("/api/community/servers/s1/categories/cat1", "DELETE")

describe("PATCH /api/community/servers/[id]/categories/[catId] — unique name", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u1", role: "owner" })
    mockGetCategory.mockResolvedValue({ id: "cat1", serverId: "s1", creatorId: "u1" })
    mockFanOut.mockResolvedValue(undefined)
  })

  it.each(["  work  ", "DevOps", "中文 Mix"])("preserves case when renaming to %s", async input => {
    const name = input.trim()
    mockUpdateCategory.mockResolvedValue({ id: "cat1", serverId: "s1", name })
    const res = await PATCH(patchReq({ name: input }), ctx)
    expect(res.status).toBe(200)
    expect(mockUpdateCategory).toHaveBeenCalledWith(expect.anything(), "cat1", { name })
    expect(await res.json()).toEqual({ id: "cat1", serverId: "s1", name })
    expect(mockFanOut).toHaveBeenCalledWith("s1", expect.objectContaining({ serverId: "s1", categoryId: "cat1", changes: { name } }))
  })

  it("returns 409 when renaming onto a name already used by another category in the server", async () => {
    mockUpdateCategory.mockRejectedValue(
      Object.assign(new Error("UNIQUE constraint failed: community_category.server_id, community_category.name"), {
        code: "SQLITE_CONSTRAINT_UNIQUE",
      }),
    )

    const res = await PATCH(patchReq({ name: "General" }), ctx)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "a category with this name already exists" })
  })

  it("rethrows non-uniqueness errors from updateCategory", async () => {
    mockUpdateCategory.mockRejectedValue(new Error("boom"))
    await expect(PATCH(patchReq({ name: "General" }), ctx)).rejects.toThrow("boom")
  })
})

describe("PATCH /categories/[catId] — permission + immutable privacy", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetCategory.mockResolvedValue({ id: "cat1", serverId: "s1", private: 0 })
    mockUpdateCategory.mockResolvedValue({ id: "cat1", serverId: "s1", name: "X", private: 0 })
    mockHasChannels.mockResolvedValue(false)
  })

  it("rejects a plain member with 403", async () => {
    mockGetMember.mockResolvedValue({ id: "m1", role: "member" })
    const res = await PATCH(patchReq({ name: "New" }), ctx)
    expect(res.status).toBe(403)
  })

  it("admin can rename", async () => {
    mockGetMember.mockResolvedValue({ id: "m1", role: "admin" })
    const res = await PATCH(patchReq({ name: "New" }), ctx)
    expect(res.status).toBe(200)
    expect(mockUpdateCategory).toHaveBeenCalled()
  })

  it("ignores private (immutable after creation): a private-only body is 'no changes'", async () => {
    mockGetMember.mockResolvedValue({ id: "m1", role: "admin" })
    const res = await PATCH(patchReq({ private: true }), ctx)
    expect(res.status).toBe(400) // no name → nothing to change
    expect(mockUpdateCategory).not.toHaveBeenCalled()
  })

  it("renames and drops any private field from the update", async () => {
    mockGetMember.mockResolvedValue({ id: "m1", role: "admin" })
    const res = await PATCH(patchReq({ name: "New", private: true }), ctx)
    expect(res.status).toBe(200)
    expect(mockUpdateCategory).toHaveBeenCalledWith(expect.anything(), "cat1", { name: "New" })
  })
})

describe("DELETE /categories/[catId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetCategory.mockResolvedValue({ id: "cat1", serverId: "s1", private: 1 })
    mockDeleteCategory.mockResolvedValue({ id: "cat1" })
  })

  it("rejects a plain member with 403", async () => {
    mockGetMember.mockResolvedValue({ id: "m1", role: "member" })
    const res = await DELETE(delReq(), ctx)
    expect(res.status).toBe(403)
  })

  it("blocks delete when the category still has channels (409, no widening)", async () => {
    mockGetMember.mockResolvedValue({ id: "m1", role: "admin" })
    mockHasChannels.mockResolvedValue(true)
    const res = await DELETE(delReq(), ctx)
    expect(res.status).toBe(409)
    expect(mockDeleteCategory).not.toHaveBeenCalled()
  })

  it("admin deletes an empty category", async () => {
    mockGetMember.mockResolvedValue({ id: "m1", role: "admin" })
    mockHasChannels.mockResolvedValue(false)
    const res = await DELETE(delReq(), ctx)
    expect(res.status).toBe(204)
    expect(mockDeleteCategory).toHaveBeenCalled()
  })
})
