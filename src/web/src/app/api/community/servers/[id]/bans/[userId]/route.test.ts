import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const mockUnbanUserFromServer = vi.fn()
const mockRequireServerAdmin = vi.fn()

vi.mock("@/lib/db", () => ({
  getPrimaryDb: vi.fn(() => ({})),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: { userId: "u_caller", email: "caller@example.com", env: { DB: {} } },
    }),
  },
}))

vi.mock("@/lib/community/server/permissions.server", () => ({
  requireServerAdmin: (...a: unknown[]) => mockRequireServerAdmin(...a),
}))

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityBan: {
    unbanUserFromServer: (...a: unknown[]) => mockUnbanUserFromServer(...a),
  },
}))

import { DELETE } from "./route"

function req() {
  return new NextRequest("http://localhost/api/community/servers/srv_1/bans/u_bob", { method: "DELETE" })
}

describe("DELETE /api/community/servers/[id]/bans/[userId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireServerAdmin.mockResolvedValue({
      ok: true,
      value: { id: "mem_caller", userId: "u_caller", serverId: "srv_1", role: "admin" },
    })
  })

  it("rejects non-admins with 403", async () => {
    mockRequireServerAdmin.mockResolvedValueOnce({ ok: false, status: 403, error: "Forbidden" })
    const res = await DELETE(req(), { params: Promise.resolve({ id: "srv_1", userId: "u_bob" }) } as any)
    expect(res.status).toBe(403)
    expect(mockUnbanUserFromServer).not.toHaveBeenCalled()
  })

  it("returns 404 when no ban exists", async () => {
    mockUnbanUserFromServer.mockResolvedValueOnce(null)
    const res = await DELETE(req(), { params: Promise.resolve({ id: "srv_1", userId: "u_bob" }) } as any)
    expect(res.status).toBe(404)
  })

  it("returns 204 when ban is removed", async () => {
    mockUnbanUserFromServer.mockResolvedValueOnce({ serverId: "srv_1", userId: "u_bob" })
    const res = await DELETE(req(), { params: Promise.resolve({ id: "srv_1", userId: "u_bob" }) } as any)
    expect(res.status).toBe(204)
    expect(mockUnbanUserFromServer).toHaveBeenCalledWith(expect.anything(), "srv_1", "u_bob")
  })
})
