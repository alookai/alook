import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const mockGetMember = vi.fn()
const mockGetServer = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockUpdateServer = vi.fn()
const mockDeleteServerWithMedia = vi.fn()
const mockFanOut = vi.fn()
const mockFanOutToUsers = vi.fn()
const mockBroadcastDeliveriesSafe = vi.fn()
const mockScheduleMediaCleanup = vi.fn()
const mockWaitUntil = vi.fn()
const mockGetCloudflareContext = vi.fn()

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: (...a: unknown[]) => mockGetCloudflareContext(...a),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMember: { getMember: (...a: unknown[]) => mockGetMember(...a), listMemberUserIds: (...a: unknown[]) => mockListMemberUserIds(...a) },
  communityServer: { getServer: (...a: unknown[]) => mockGetServer(...a), updateServer: (...a: unknown[]) => mockUpdateServer(...a) },
  communityDeleteMedia: { deleteServerWithMedia: (...a: unknown[]) => mockDeleteServerWithMedia(...a) },
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToServerMembers: (...a: unknown[]) => mockFanOut(...a),
  fanOutToUsers: (...a: unknown[]) => mockFanOutToUsers(...a),
  broadcastDeliveriesSafe: (...a: unknown[]) => mockBroadcastDeliveriesSafe(...a),
}))

vi.mock("@/lib/community/server/community-media-cleanup.server", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/server/community-media-cleanup.server")>(
    "@/lib/community/server/community-media-cleanup.server",
  )
  return {
    ...actual,
    scheduleCommunityMediaCleanup: (...a: Parameters<typeof actual.scheduleCommunityMediaCleanup>) => {
      mockScheduleMediaCleanup(...a)
      return actual.scheduleCommunityMediaCleanup(...a)
    },
  }
})

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: any) => {

    return ({ context: {
      env: { DB: {}, COMMUNITY_MEDIA: { delete: vi.fn() } },
      userId: "u1",
      email: "u@t.com",

    } })
  } },
}))

import { DELETE, PATCH } from "./route"

const ctx = { params: { id: "s1" } } as any

function patchReq(body: unknown) {
  return new NextRequest("http://localhost/api/community/servers/s1", {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  })
}

function deleteReq() {
  return new NextRequest("http://localhost/api/community/servers/s1", { method: "DELETE" })
}

describe("PATCH /api/community/servers/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u1", role: "owner" })
    mockGetServer.mockResolvedValue({
      id: "s1",
      ownerId: "u1",
      invitePolicy: "everyone",
      privateChannelCreatePolicy: "everyone",
      defaultNotificationLevel: "all",
    })
    mockFanOut.mockResolvedValue(undefined)
  })

  it("does not allow an owner to promote a server to official", async () => {
    const res = await PATCH(patchReq({ official: true }), ctx)
    expect(res.status).toBe(400)
    expect(mockUpdateServer).not.toHaveBeenCalled()
  })

  it("ignores official when updating an allowed field", async () => {
    mockUpdateServer.mockResolvedValue({ id: "s1", name: "Renamed", official: false })
    const res = await PATCH(patchReq({ name: "Renamed", official: true }), ctx)
    expect(res.status).toBe(200)
    expect(mockUpdateServer).toHaveBeenCalledWith(expect.anything(), "s1", { name: "Renamed" })
  })

  it("normalizes a spaced rename via slugify before calling updateServer", async () => {
    mockUpdateServer.mockResolvedValue({ id: "s1", name: "My-Home" })

    const res = await PATCH(patchReq({ name: "My Home" }), ctx)
    expect(res.status).toBe(200)
    expect(mockUpdateServer).toHaveBeenCalledWith(expect.anything(), "s1", { name: "My-Home" })
  })

  it("returns 400 (and never calls updateServer) when the renamed name is all disallowed characters", async () => {
    const res = await PATCH(patchReq({ name: "///" }), ctx)
    expect(res.status).toBe(400)
    expect(mockUpdateServer).not.toHaveBeenCalled()
  })

  it.each([".group", ".GROUP", "/.group#", ".dm", ".DM"])(
    "returns 400 (and never calls updateServer) when renaming to reserved server name %s",
    async (reserved) => {
      const res = await PATCH(patchReq({ name: reserved }), ctx)
      expect(res.status).toBe(400)
      expect(mockUpdateServer).not.toHaveBeenCalled()
    },
  )

  it("returns 403 when the caller is not an admin/owner", async () => {
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u1", role: "member" })

    const res = await PATCH(patchReq({ name: "My Home" }), ctx)
    expect(res.status).toBe(403)
    expect(mockUpdateServer).not.toHaveBeenCalled()
  })
})

describe("DELETE /api/community/servers/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWaitUntil.mockReset()
    mockScheduleMediaCleanup.mockReset()
    mockGetCloudflareContext.mockReset()
    mockGetCloudflareContext.mockResolvedValue({
      env: { DB: {}, COMMUNITY_MEDIA: { delete: vi.fn() } },
      ctx: { waitUntil: mockWaitUntil },
    })
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u1", role: "owner" })
    mockListMemberUserIds.mockResolvedValue(["u1", "u2"])
    mockDeleteServerWithMedia.mockResolvedValue({ deleted: true, iconKey: null, readStateRevisions: [] })
    mockFanOutToUsers.mockResolvedValue(undefined)
  })

  it("snapshots recipients, commits deletion, then broadcasts to every prior member", async () => {
    const order: string[] = []
    mockListMemberUserIds.mockImplementation(async () => {
      order.push("recipients")
      return ["u1", "u2"]
    })
    mockDeleteServerWithMedia.mockImplementation(async () => {
      order.push("delete")
      return { deleted: true, iconKey: null, readStateRevisions: [] }
    })
    mockFanOutToUsers.mockImplementation(async () => {
      order.push("fanout")
    })

    const res = await DELETE(deleteReq(), ctx)

    expect(res.status).toBe(204)
    expect(order).toEqual(["recipients", "delete", "fanout", "fanout"])
    expect(mockFanOutToUsers).toHaveBeenCalledWith(["u1", "u2"], {
      type: "community:server.delete",
      serverId: "s1",
    })
    expect(mockFanOutToUsers).toHaveBeenCalledWith(["u1", "u2"], {
      type: "community:server_rail.changed",
    })
  })

  it("returns 500 without mutating D1 when execution context acquisition fails", async () => {
    mockGetCloudflareContext.mockRejectedValueOnce(new Error("context unavailable"))

    const res = await DELETE(deleteReq(), ctx)

    expect(res.status).toBe(500)
    expect(mockDeleteServerWithMedia).not.toHaveBeenCalled()
    expect(mockFanOutToUsers).not.toHaveBeenCalled()
  })

  it("keeps the winner 204 and fanout when waitUntil throws synchronously", async () => {
    mockDeleteServerWithMedia.mockResolvedValue({
      deleted: true,
      iconKey: "server-icon/s1/icon-a",
      readStateRevisions: [],
    })
    mockWaitUntil.mockImplementationOnce(() => {
      throw new TypeError("secret registration detail")
    })

    const res = await DELETE(deleteReq(), ctx)

    expect(res.status).toBe(204)
    expect(mockDeleteServerWithMedia).toHaveBeenCalledOnce()
    expect(mockFanOutToUsers).toHaveBeenCalledWith(["u1", "u2"], {
      type: "community:server.delete",
      serverId: "s1",
    })
    expect(mockFanOutToUsers).toHaveBeenCalledWith(["u1", "u2"], {
      type: "community:server_rail.changed",
    })
  })

  it("schedules strictly-owned icon cleanup after the winner and before fanout", async () => {
    const order: string[] = []
    mockDeleteServerWithMedia.mockImplementation(async () => {
      order.push("delete")
      return {
        deleted: true,
        iconKey: "server-icon/s1/icon-a",
        readStateRevisions: [],
      }
    })
    mockScheduleMediaCleanup.mockImplementation(() => order.push("cleanup"))
    mockFanOutToUsers.mockImplementation(async () => order.push("fanout"))

    const res = await DELETE(deleteReq(), ctx)

    expect(res.status).toBe(204)
    expect(order).toEqual(["delete", "cleanup", "fanout", "fanout"])
    expect(mockDeleteServerWithMedia).toHaveBeenCalledWith(expect.anything(), {
      serverId: "s1",
      ownerId: "u1",
    })
    expect(mockScheduleMediaCleanup).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ waitUntil: mockWaitUntil }),
      {
        db: expect.anything(),
        keys: ["server-icon/s1/icon-a"],
        warning: {
          event: "community_server_media_cleanup_failed",
          fields: { serverId: "s1" },
        },
      },
    )
  })

  it("does not enqueue a legacy or cross-server icon key", async () => {
    mockDeleteServerWithMedia.mockResolvedValue({
      deleted: true,
      iconKey: "server-icon/other/icon-a",
      readStateRevisions: [],
    })

    const res = await DELETE(deleteReq(), ctx)

    expect(res.status).toBe(204)
    expect(mockScheduleMediaCleanup).not.toHaveBeenCalled()
  })

  it("returns 404 without cleanup or fanout when the owner-scoped delete loses", async () => {
    mockDeleteServerWithMedia.mockResolvedValue({ deleted: false, iconKey: null, readStateRevisions: [] })

    const res = await DELETE(deleteReq(), ctx)

    expect(res.status).toBe(404)
    expect(mockScheduleMediaCleanup).not.toHaveBeenCalled()
    expect(mockFanOutToUsers).not.toHaveBeenCalled()
  })
})
