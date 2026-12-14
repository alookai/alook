import { describe, it, expect, vi, beforeEach } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const { mockGetMember, mockCreateCategory, mockFanOut, mockFindMany } = vi.hoisted(() => ({
  mockGetMember: vi.fn(),
  mockCreateCategory: vi.fn(),
  mockFanOut: vi.fn(),
  mockFindMany: vi.fn(),
}))

vi.mock("@/lib/db", async () => {
  const db = vi.fn(() => ({ query: { communityCategory: { findMany: mockFindMany } } }))
  return (await import("@/test/api-route-harness")).mockRouteDb({ getDb: db, getPrimaryDb: db })
})
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth())
vi.mock("@/lib/community/server/fanout.server", () => ({ fanOutToServerMembers: mockFanOut }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMember: { getMember: mockGetMember },
  communityCategory: { createCategory: mockCreateCategory },
}))

import { GET, POST } from "./route"

const ctx = { params: { id: "s1" } } as any

it("GET returns the canonical category rows for a server member", async () => {
  mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u1", role: "member" })
  mockFindMany.mockResolvedValue([{ id: "cat1", serverId: "s1", name: "General", position: 0, private: 0, creatorId: "u1" }])
  const res = await GET(createJsonRequest("/api/community/servers/s1/categories"), ctx)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ categories: [{ id: "cat1", serverId: "s1", name: "General", position: 0, private: false, creatorId: "u1" }] })
})

const postReq = (body: unknown) => createJsonRequest("/api/community/servers/s1/categories", "POST", body)

describe("POST /api/community/servers/[id]/categories", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Category creation is admin/owner-only in the permission model.
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u1", role: "owner" })
    mockFanOut.mockResolvedValue(undefined)
  })

  it("creates a category", async () => {
    mockCreateCategory.mockResolvedValue({ id: "cat1", serverId: "s1", name: "General", position: 0, private: 0, creatorId: "u1" })

    const res = await POST(postReq({ name: "General" }), ctx)
    expect(res.status).toBe(201)
    expect(mockCreateCategory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "General" }),
    )
  })

  it("returns 409 when a category with this name already exists in the server", async () => {
    mockCreateCategory.mockRejectedValue(
      Object.assign(new Error("UNIQUE constraint failed: community_category.server_id, community_category.name"), {
        code: "SQLITE_CONSTRAINT_UNIQUE",
      }),
    )

    const res = await POST(postReq({ name: "General" }), ctx)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "a category with this name already exists" })
    expect(mockFanOut).not.toHaveBeenCalled()
  })

  it("rethrows non-uniqueness errors from createCategory", async () => {
    mockCreateCategory.mockRejectedValue(new Error("boom"))
    await expect(POST(postReq({ name: "General" }), ctx)).rejects.toThrow("boom")
  })
})
