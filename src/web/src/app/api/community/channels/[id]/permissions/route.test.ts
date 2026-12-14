import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"

const mockResolveChannelAccessContext = vi.fn()
const mockListServerChannelPermissionStates = vi.fn()
const mockSetChannelPermissionOverride = vi.fn()
const mockClearChannelPermissionOverride = vi.fn()
const mockIsChannelMember = vi.fn()
const mockGetMembersByUserIds = vi.fn()
const mockFanOutToServerMembers = vi.fn()
const mockFanOutToChannel = vi.fn()
const mockFanOutToUsers = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityChannel: {
    resolveChannelAccessContext: (...a: unknown[]) => mockResolveChannelAccessContext(...a),
    listServerChannelPermissionStates: (...a: unknown[]) => mockListServerChannelPermissionStates(...a),
    setChannelPermissionOverride: (...a: unknown[]) => mockSetChannelPermissionOverride(...a),
    clearChannelPermissionOverride: (...a: unknown[]) => mockClearChannelPermissionOverride(...a),
    isChannelMember: (...a: unknown[]) => mockIsChannelMember(...a),
  },
  communityMember: {
    getMembersByUserIds: (...a: unknown[]) => mockGetMembersByUserIds(...a),
  },
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToServerMembers: (...a: unknown[]) => mockFanOutToServerMembers(...a),
  fanOutToChannel: (...a: unknown[]) => mockFanOutToChannel(...a),
  fanOutToUsers: (...a: unknown[]) => mockFanOutToUsers(...a),
}))

let currentUserId = "u_admin"
vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {} },
        userId: currentUserId,
        email: `${currentUserId}@example.test`,
      },
    }),
  },
}))

import { GET } from "./route"
import { PUT, DELETE } from "./[userId]/route"

function makeChannelAccess(overrides?: {
  role?: "owner" | "admin" | "member"
  isPrivate?: boolean
  isThread?: boolean
  postingPolicy?: "everyone" | "admins_only"
  botDefaultPermission?: "write" | "read" | "none"
}) {
  const role = overrides?.role ?? "admin"
  const isPrivate = overrides?.isPrivate ?? false
  const anchor = {
    id: "ch_anchor",
    serverId: "srv_1",
    categoryId: isPrivate ? "cat_priv" : null,
    name: "general",
    type: "text",
    topic: "",
    postingPolicy: overrides?.postingPolicy ?? "everyone",
    botDefaultPermission: overrides?.botDefaultPermission ?? "none",
    parentChannelId: null,
    parentMessageId: null,
    creatorId: "u_owner",
    position: 0,
    archived: 0,
    messageCount: 0,
    lastMessageAt: null,
    createdAt: "2026-10-01T00:00:00.000Z",
  }
  const channel = overrides?.isThread
    ? { ...anchor, id: "ch_thread", type: "thread", parentChannelId: "ch_anchor", parentMessageId: "m_1" }
    : anchor
  return {
    channel,
    anchor,
    role,
    isPrivate,
    isChannelMember: true,
    isCreator: role === "owner",
  }
}

describe("GET /api/community/channels/[id]/permissions and PUT/DELETE /[userId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentUserId = "u_admin"
  })

  it("GET resolves child threads to anchor and returns overrides + computed readOnly/noAccess sets", async () => {
    currentUserId = "u_member"
    mockResolveChannelAccessContext.mockResolvedValue(makeChannelAccess({ role: "member", isThread: true, botDefaultPermission: "none" }))
    mockListServerChannelPermissionStates.mockResolvedValue({
      postingPolicy: "everyone",
      botDefaultPermission: "none",
      overrides: [
        {
          userId: "b_admin",
          permission: "write",
          name: "AdminBot",
          discriminator: "0001",
          image: null,
          avatarVersion: 0,
          role: "member",
          isBot: true,
          ownerUserId: "u_admin",
          addedBy: "u_admin",
          addedAt: "2026-10-02T00:00:00.000Z",
        },
        {
          userId: "b_own",
          permission: "read",
          name: "OwnBot",
          discriminator: "0002",
          image: null,
          avatarVersion: 0,
          role: "member",
          isBot: true,
          ownerUserId: "u_member",
          addedBy: "u_admin",
          addedAt: "2026-10-02T00:00:00.000Z",
        },
      ],
      readOnlyUserIds: ["b_own"],
      noAccessUserIds: ["b_member"],
    })

    const res = await GET(new NextRequest("http://localhost/api/community/channels/ch_thread/permissions"), {
      params: Promise.resolve({ id: "ch_thread" }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      channelId: "ch_anchor",
      postingPolicy: "everyone",
      botDefaultPermission: "none",
      overrides: [
        expect.objectContaining({
          userId: "b_admin",
          permission: "write",
          kind: "human",
        }),
        expect.objectContaining({
          userId: "b_own",
          permission: "read",
          kind: "bot",
        }),
      ],
      readOnlyUserIds: ["b_own"],
      noAccessUserIds: ["b_member"],
    })
  })

  it("PUT validates permission, blocks non-admins and human admins, sets override, and fans out WS + bot unfollow", async () => {
    currentUserId = "u_member"
    mockResolveChannelAccessContext.mockResolvedValueOnce(makeChannelAccess({ role: "member" }))
    const forbiddenRes = await PUT(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/permissions/b_member", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permission: "read" }),
      }),
      { params: Promise.resolve({ id: "ch_anchor", userId: "b_member" }) },
    )
    expect(forbiddenRes.status).toBe(403)

    currentUserId = "u_admin"
    mockResolveChannelAccessContext.mockResolvedValueOnce(makeChannelAccess({ role: "admin" }))
    mockGetMembersByUserIds.mockResolvedValueOnce([{ id: "m_adm", serverId: "srv_1", userId: "u_owner", role: "owner", userIsBot: false }])
    const humanAdminRes = await PUT(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/permissions/u_owner", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permission: "none" }),
      }),
      { params: Promise.resolve({ id: "ch_anchor", userId: "u_owner" }) },
    )
    expect(humanAdminRes.status).toBe(400)

    mockResolveChannelAccessContext.mockResolvedValueOnce(makeChannelAccess({ role: "admin", isPrivate: true }))
    mockGetMembersByUserIds.mockResolvedValueOnce([{ id: "m_bot", serverId: "srv_1", userId: "b_member", role: "member", userIsBot: true }])
    mockIsChannelMember.mockResolvedValueOnce(true)
    mockSetChannelPermissionOverride.mockResolvedValueOnce({
      previousPermission: "write",
      permission: "none",
      removedFollows: [{ botId: "b_member", channelId: "ch_anchor", serverId: "srv_1" }],
    })

    const okRes = await PUT(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/permissions/b_member", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permission: "none" }),
      }),
      { params: Promise.resolve({ id: "ch_anchor", userId: "b_member" }) },
    )
    expect(okRes.status).toBe(200)
    expect(mockFanOutToChannel).toHaveBeenCalledWith("ch_anchor", {
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: "srv_1",
      channelId: "ch_anchor",
      userId: "b_member",
      permission: "none",
    })
    expect(mockFanOutToUsers).toHaveBeenCalledWith(["b_member"], {
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: "srv_1",
      channelId: "ch_anchor",
      userId: "b_member",
      permission: "none",
    })
    expect(mockFanOutToChannel).toHaveBeenCalledWith("ch_anchor", expect.objectContaining({
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      botId: "b_member",
      state: "unfollowed",
    }))
  })

  it("DELETE resets override to channel default and broadcasts permission='none' when resultingPermission is 'none'", async () => {
    mockResolveChannelAccessContext.mockResolvedValueOnce(makeChannelAccess({ role: "admin", isPrivate: false, botDefaultPermission: "none" }))
    mockGetMembersByUserIds.mockResolvedValueOnce([{ id: "m_bot", serverId: "srv_1", userId: "b_member", role: "member", userIsBot: true }])
    mockClearChannelPermissionOverride.mockResolvedValueOnce({
      removed: true,
      previousPermission: "write",
      removedFollows: [],
    })

    const res = await DELETE(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/permissions/b_member", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: "ch_anchor", userId: "b_member" }) },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      channelId: "ch_anchor",
      userId: "b_member",
      permission: null,
      resultingPermission: "none",
    })
    expect(mockFanOutToServerMembers).toHaveBeenCalledWith("srv_1", {
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: "srv_1",
      channelId: "ch_anchor",
      userId: "b_member",
      permission: "none",
    })
    expect(mockFanOutToServerMembers).toHaveBeenCalledWith("srv_1", {
      type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
      serverId: "srv_1",
      channelId: "ch_anchor",
      userId: "b_member",
      present: false,
    })
  })

  it("DELETE broadcasts permission=null when resultingPermission remains readable", async () => {
    mockResolveChannelAccessContext.mockResolvedValueOnce(makeChannelAccess({ role: "admin", isPrivate: false, botDefaultPermission: "read" }))
    mockGetMembersByUserIds.mockResolvedValueOnce([{ id: "m_bot", serverId: "srv_1", userId: "b_member", role: "member", userIsBot: true }])
    mockClearChannelPermissionOverride.mockResolvedValueOnce({
      removed: true,
      previousPermission: "write",
      removedFollows: [],
    })

    const res = await DELETE(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/permissions/b_member", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: "ch_anchor", userId: "b_member" }) },
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      channelId: "ch_anchor",
      userId: "b_member",
      permission: null,
      resultingPermission: "read",
    })
    expect(mockFanOutToServerMembers).toHaveBeenCalledWith("srv_1", {
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: "srv_1",
      channelId: "ch_anchor",
      userId: "b_member",
      permission: null,
    })
  })
})
