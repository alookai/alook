import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

// getMember is used by requireServerAdmin to load the *caller*'s row.
// getMemberById is the new scoped helper for the *target* row.
// listMembers must never be called by the routes under test — the whole
// point of #4 is to stop the full-server-roster scan on single-target ops.
const mockGetMember = vi.fn()
const mockGetMemberById = vi.fn()
const mockListMembers = vi.fn()
const mockUpdateRole = vi.fn()
const mockRemoveMemberAndOwnerBots = vi.fn()
const mockListOwnerBotsInServer = vi.fn()
const mockFanOut = vi.fn()
const mockFanOutToChannel = vi.fn()
const mockPublishLeaves = vi.fn(async (..._args: unknown[]) => {})
const mockBroadcastToUserSafe = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMember: { getMember: (...a: unknown[]) => mockGetMember(...a), getMemberById: (...a: unknown[]) => mockGetMemberById(...a), listMembers: (...a: unknown[]) => mockListMembers(...a), updateRole: (...a: unknown[]) => mockUpdateRole(...a), removeMemberAndOwnerBots: (...a: unknown[]) => mockRemoveMemberAndOwnerBots(...a), listOwnerBotsInServer: (...a: unknown[]) => mockListOwnerBotsInServer(...a) },
  user: { getUserInternal: vi.fn().mockResolvedValue({ id: "u_target", isBot: false, ownerUserId: null, deletedAt: null, }) },
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  publishServerMemberLeaves: (...args: unknown[]) => mockPublishLeaves(...args),
  fanOutToChannel: (...a: unknown[]) => mockFanOutToChannel(...a),
  fanOutToServerMembers: (...a: unknown[]) => mockFanOut(...a),
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
}))

vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ userId: "u_admin", email: "admin@t.com" }))

import { PATCH, DELETE } from "./route"

const ctx = { params: { id: "srv_1", memberId: "mem_target" } } as any

function patchReq(body: unknown) {
  return new NextRequest("http://localhost/api/community/servers/srv_1/members/mem_target", {
    method: "PATCH",
    body: JSON.stringify(body),
  })
}

function deleteReq() {
  return new NextRequest("http://localhost/api/community/servers/srv_1/members/mem_target", {
    method: "DELETE",
  })
}

describe("PATCH /api/community/servers/[id]/members/[memberId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Caller is an admin.
    mockGetMember.mockResolvedValue({
      id: "mem_admin",
      serverId: "srv_1",
      userId: "u_admin",
      role: "admin",
    })
    // Target is a plain member.
    mockGetMemberById.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_target",
      role: "member",
      userName: "Target User",
      userEmail: "t@x.com",
      userImage: null,
    })
    mockUpdateRole.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_target",
      role: "admin",
    })
    mockFanOut.mockResolvedValue(undefined)
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
  })

  it("succeeds and calls getMemberById exactly once, listMembers zero times", async () => {
    const res = await PATCH(patchReq({ role: "admin" }), ctx)
    expect(res.status).toBe(200)

    expect(mockGetMemberById).toHaveBeenCalledTimes(1)
    expect(mockGetMemberById).toHaveBeenCalledWith(expect.anything(), "mem_target", { serverId: "srv_1" })
    // The whole point of #4: no full-server roster scan for a single-target op.
    expect(mockListMembers).not.toHaveBeenCalled()

    expect(mockUpdateRole).toHaveBeenCalledWith(expect.anything(), "mem_target", "admin")
    expect(mockFanOut).toHaveBeenCalledTimes(1)
  })

  it("returns 404 when the target member is not scoped to this server (getMemberById returns null)", async () => {
    mockGetMemberById.mockResolvedValue(null)
    const res = await PATCH(patchReq({ role: "admin" }), ctx)
    expect(res.status).toBe(404)
    expect(mockUpdateRole).not.toHaveBeenCalled()
    expect(mockListMembers).not.toHaveBeenCalled()
  })

  it("returns 403 when a non-owner tries to change the owner's role", async () => {
    mockGetMemberById.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_owner",
      role: "owner",
      userName: "Owner",
      userEmail: "o@x.com",
      userImage: null,
    })
    const res = await PATCH(patchReq({ role: "admin" }), ctx)
    expect(res.status).toBe(403)
    expect(mockUpdateRole).not.toHaveBeenCalled()
  })

  it("returns 403 when an admin tries to demote another admin (prevents demote-then-kick escalation)", async () => {
    mockGetMemberById.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_other_admin",
      role: "admin",
      userName: "Other Admin",
      userEmail: "a2@x.com",
      userImage: null,
    })
    const res = await PATCH(patchReq({ role: "member" }), ctx)
    expect(res.status).toBe(403)
    expect(mockUpdateRole).not.toHaveBeenCalled()
  })

  it("allows the owner to demote an admin to member", async () => {
    mockGetMember.mockResolvedValue({
      id: "mem_owner",
      serverId: "srv_1",
      userId: "u_admin",
      role: "owner",
    })
    mockGetMemberById.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_other_admin",
      role: "admin",
      userName: "Other Admin",
      userEmail: "a2@x.com",
      userImage: null,
    })
    mockUpdateRole.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_other_admin",
      role: "member",
    })
    const res = await PATCH(patchReq({ role: "member" }), ctx)
    expect(res.status).toBe(200)
    expect(mockUpdateRole).toHaveBeenCalledWith(expect.anything(), "mem_target", "member")
  })

  it("returns 400 when caller tries to change their own role (self-guard fires before getMemberById)", async () => {
    // Caller row: same id as the target param
    mockGetMember.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_admin",
      role: "admin",
    })
    const res = await PATCH(patchReq({ role: "member" }), ctx)
    expect(res.status).toBe(400)
    expect(mockGetMemberById).not.toHaveBeenCalled()
  })
})

describe("DELETE /api/community/servers/[id]/members/[memberId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetMember.mockResolvedValue({
      id: "mem_admin",
      serverId: "srv_1",
      userId: "u_admin",
      role: "admin",
    })
    mockGetMemberById.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_target",
      role: "member",
      userName: "Target User",
      userEmail: "t@x.com",
      userImage: null,
    })
    mockRemoveMemberAndOwnerBots.mockResolvedValue({ id: "mem_target" })
    mockListOwnerBotsInServer.mockResolvedValue([])
    mockFanOut.mockResolvedValue(undefined)
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
  })

  it("succeeds and calls getMemberById exactly once, listMembers zero times", async () => {
    const res = await DELETE(deleteReq(), ctx)
    expect(res.status).toBe(204)

    expect(mockGetMemberById).toHaveBeenCalledTimes(1)
    expect(mockGetMemberById).toHaveBeenCalledWith(expect.anything(), "mem_target", { serverId: "srv_1" })
    expect(mockListMembers).not.toHaveBeenCalled()

    expect(mockRemoveMemberAndOwnerBots).toHaveBeenCalledWith(
      expect.anything(),
      "mem_target",
      "srv_1",
      "u_target",
      [],
    )
    // Broadcast payload uses target.userId — proves the scoped helper's row
    // is what the fan-out reads.
    expect(mockPublishLeaves).toHaveBeenCalledExactlyOnceWith("srv_1", ["u_target"])
  })

  it("returns 404 when the target member is not scoped to this server", async () => {
    mockGetMemberById.mockResolvedValue(null)
    const res = await DELETE(deleteReq(), ctx)
    expect(res.status).toBe(404)
    expect(mockRemoveMemberAndOwnerBots).not.toHaveBeenCalled()
    expect(mockListMembers).not.toHaveBeenCalled()
  })

  it("returns 403 when kicking the server owner", async () => {
    mockGetMemberById.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_owner",
      role: "owner",
      userName: "Owner",
      userEmail: "o@x.com",
      userImage: null,
    })
    const res = await DELETE(deleteReq(), ctx)
    expect(res.status).toBe(403)
    expect(mockRemoveMemberAndOwnerBots).not.toHaveBeenCalled()
  })

  it("returns 403 when an admin tries to kick another admin (owner-only)", async () => {
    mockGetMemberById.mockResolvedValue({
      id: "mem_target",
      serverId: "srv_1",
      userId: "u_target_admin",
      role: "admin",
      userName: "Other Admin",
      userEmail: "oa@x.com",
      userImage: null,
    })
    const res = await DELETE(deleteReq(), ctx)
    expect(res.status).toBe(403)
    expect(mockRemoveMemberAndOwnerBots).not.toHaveBeenCalled()
  })

  it("bulk-removes cascaded owner bots after kicking a human member", async () => {
    mockListOwnerBotsInServer.mockResolvedValue(["bot_1"])

    const res = await DELETE(deleteReq(), ctx)
    expect(res.status).toBe(204)
    expect(mockRemoveMemberAndOwnerBots).toHaveBeenCalledWith(
      expect.anything(),
      "mem_target",
      "srv_1",
      "u_target",
      ["bot_1"],
    )
    expect(mockPublishLeaves).toHaveBeenCalledExactlyOnceWith("srv_1", ["u_target", "bot_1"])
  })
})
