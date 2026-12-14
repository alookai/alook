import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"
import { MAX_SERVER_BAN_REASON_LENGTH, WS_EVENTS } from "@alook/shared"

const mockListServerBans = vi.fn()
const mockBanUserFromServer = vi.fn()
const mockGetMember = vi.fn()
const mockListOwnerBotsInServer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetServer = vi.fn()
const mockRequireServerAdmin = vi.fn()
const mockPublishServerMemberLeaves = vi.fn()
const mockBroadcastToUserSafe = vi.fn()
const mockFanOutToChannel = vi.fn()

vi.mock("@/lib/db", () => ({
  getDb: vi.fn(() => ({})),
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

vi.mock("@/lib/community/server/fanout.server", () => ({
  publishServerMemberLeaves: (...a: unknown[]) => mockPublishServerMemberLeaves(...a),
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
  fanOutToChannel: (...a: unknown[]) => mockFanOutToChannel(...a),
}))

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityBan: {
    listServerBans: (...a: unknown[]) => mockListServerBans(...a),
    banUserFromServer: (...a: unknown[]) => mockBanUserFromServer(...a),
  },
  communityMember: {
    getMember: (...a: unknown[]) => mockGetMember(...a),
    listOwnerBotsInServer: (...a: unknown[]) => mockListOwnerBotsInServer(...a),
  },
  user: {
    getUserInternal: (...a: unknown[]) => mockGetUserInternal(...a),
  },
  communityServer: {
    getServer: (...a: unknown[]) => mockGetServer(...a),
  },
}))

import { GET, POST } from "./route"

function makeCtx(id = "srv_1") {
  return { params: Promise.resolve({ id }) } as any
}

function postReq(body: unknown) {
  return new NextRequest("http://localhost/api/community/servers/srv_1/bans", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

describe("GET /api/community/servers/[id]/bans", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireServerAdmin.mockResolvedValue({
      ok: true,
      value: { id: "mem_caller", userId: "u_caller", serverId: "srv_1", role: "owner" },
    })
  })

  it("rejects non-admins with 403", async () => {
    mockRequireServerAdmin.mockResolvedValueOnce({ ok: false, status: 403, error: "Forbidden" })
    const res = await GET(new NextRequest("http://localhost/api/community/servers/srv_1/bans"), makeCtx())
    expect(res.status).toBe(403)
    expect(mockListServerBans).not.toHaveBeenCalled()
  })

  it("returns serialized ban rows for admins and owners", async () => {
    mockListServerBans.mockResolvedValueOnce([
      {
        serverId: "srv_1",
        userId: "u_bob",
        bannedBy: "u_caller",
        reason: "Spam",
        createdAt: "2026-12-10T00:00:00.000Z",
        userName: "Bob",
        userDiscriminator: "1234",
        userImage: null,
        userAvatarVersion: 0,
        userIsBot: false,
        bannedByName: "Alice",
        bannedByDiscriminator: "0001",
      },
    ])
    const res = await GET(new NextRequest("http://localhost/api/community/servers/srv_1/bans"), makeCtx())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      serverId: "srv_1",
      bans: [
        {
          userId: "u_bob",
          name: "Bob",
          discriminator: "1234",
          avatar: null,
          avatarVersion: 0,
          isBot: false,
          reason: "Spam",
          bannedBy: "u_caller",
          bannedByName: "Alice",
          createdAt: "2026-12-10T00:00:00.000Z",
        },
      ],
    })
  })
})

describe("POST /api/community/servers/[id]/bans", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireServerAdmin.mockResolvedValue({
      ok: true,
      value: { id: "mem_caller", userId: "u_caller", serverId: "srv_1", role: "owner" },
    })
    mockGetUserInternal.mockResolvedValue({
      id: "u_bob",
      name: "Bob",
      discriminator: "1234",
      image: null,
      avatarVersion: 0,
      isBot: false,
    })
    mockGetMember.mockResolvedValue({ id: "mem_bob", serverId: "srv_1", userId: "u_bob", role: "member" })
    mockListOwnerBotsInServer.mockResolvedValue(["bot_bob"])
    mockBanUserFromServer.mockResolvedValue({
      ban: {
        serverId: "srv_1",
        userId: "u_bob",
        bannedBy: "u_caller",
        reason: "Spam",
        createdAt: "2026-12-10T00:00:00.000Z",
      },
      wasMember: true,
      removedBotFollows: [{ botId: "bot_bob", channelId: "ch_1", serverId: "srv_1" }],
    })
    mockPublishServerMemberLeaves.mockResolvedValue(undefined)
    mockBroadcastToUserSafe.mockResolvedValue(undefined)
    mockFanOutToChannel.mockResolvedValue(undefined)
  })

  it("validates payload, self-ban, reason length, and unknown target", async () => {
    expect((await POST(postReq({}), makeCtx())).status).toBe(400)
    expect((await POST(postReq({ userId: "u_caller" }), makeCtx())).status).toBe(400)
    expect((await POST(postReq({ userId: "u_bob", reason: 123 }), makeCtx())).status).toBe(400)
    expect((await POST(postReq({ userId: "u_bob", reason: "x".repeat(MAX_SERVER_BAN_REASON_LENGTH + 1) }), makeCtx())).status).toBe(400)

    mockGetUserInternal.mockResolvedValueOnce(null)
    expect((await POST(postReq({ userId: "u_missing" }), makeCtx())).status).toBe(404)
    expect(mockBanUserFromServer).not.toHaveBeenCalled()
  })

  it("enforces role hierarchy: admin cannot ban owner or another admin; owner can ban admin", async () => {
    mockRequireServerAdmin.mockResolvedValueOnce({
      ok: true,
      value: { id: "mem_admin", userId: "u_caller", serverId: "srv_1", role: "admin" },
    })
    mockGetMember.mockResolvedValueOnce({ id: "mem_owner", serverId: "srv_1", userId: "u_owner", role: "owner" })
    const ownerRes = await POST(postReq({ userId: "u_owner" }), makeCtx())
    expect(ownerRes.status).toBe(403)

    mockRequireServerAdmin.mockResolvedValueOnce({
      ok: true,
      value: { id: "mem_admin", userId: "u_caller", serverId: "srv_1", role: "admin" },
    })
    mockGetMember.mockResolvedValueOnce({ id: "mem_other_admin", serverId: "srv_1", userId: "u_bob", role: "admin" })
    const adminRes = await POST(postReq({ userId: "u_bob" }), makeCtx())
    expect(adminRes.status).toBe(403)
    expect(mockBanUserFromServer).not.toHaveBeenCalled()

    // Owner banning an admin succeeds.
    mockGetMember.mockResolvedValueOnce({ id: "mem_other_admin", serverId: "srv_1", userId: "u_bob", role: "admin" })
    const okRes = await POST(postReq({ userId: "u_bob", reason: "  Spam  " }), makeCtx())
    expect(okRes.status).toBe(201)
    expect(mockBanUserFromServer).toHaveBeenCalledWith(expect.anything(), {
      serverId: "srv_1",
      targetUserId: "u_bob",
      bannedBy: "u_caller",
      reason: "Spam",
      botUserIds: ["bot_bob"],
    })
  })

  it("broadcasts MEMBER_LEAVE for target + cascaded bots, updates rail, and unfollows channels", async () => {
    const res = await POST(postReq({ userId: "u_bob", reason: "Spam" }), makeCtx())
    expect(res.status).toBe(201)
    expect(mockPublishServerMemberLeaves).toHaveBeenCalledWith("srv_1", ["u_bob", "bot_bob"])
    expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("u_bob", { type: WS_EVENTS.SERVER_RAIL_CHANGED })
    expect(mockFanOutToChannel).toHaveBeenCalledWith("ch_1", expect.objectContaining({
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      botId: "bot_bob",
      state: "unfollowed",
    }))
  })

  it("forbids pre-emptive ban of the server owner when not in member lookup", async () => {
    mockGetMember.mockResolvedValueOnce(null)
    mockGetServer.mockResolvedValueOnce({ id: "srv_1", ownerId: "u_bob" })
    const res = await POST(postReq({ userId: "u_bob" }), makeCtx())
    expect(res.status).toBe(403)
    expect(mockBanUserFromServer).not.toHaveBeenCalled()
  })
})
