import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"

const mockResolveChannelAccessContext = vi.fn()
const mockListChannelPosters = vi.fn()
const mockAddChannelPoster = vi.fn()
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
    listChannelPosters: (...a: unknown[]) => mockListChannelPosters(...a),
    addChannelPoster: (...a: unknown[]) => mockAddChannelPoster(...a),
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

import { GET, POST } from "./route"
import { DELETE } from "./[userId]/route"

function makeChannelAccess(overrides?: {
  role?: "owner" | "admin" | "member"
  isPrivate?: boolean
  isThread?: boolean
  postingPolicy?: "everyone" | "admins_only"
}) {
  const role = overrides?.role ?? "admin"
  const isPrivate = overrides?.isPrivate ?? false
  const anchor = {
    id: "ch_anchor",
    serverId: "srv_1",
    categoryId: isPrivate ? "cat_priv" : null,
    name: "announcements",
    type: "text",
    topic: "",
    postingPolicy: overrides?.postingPolicy ?? "admins_only",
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

describe("GET/POST /api/community/channels/[id]/posters and DELETE /[userId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentUserId = "u_admin"
  })

  it("GET lists allowed posters for any readable member and resolves child threads to their anchor", async () => {
    currentUserId = "u_member"
    mockResolveChannelAccessContext.mockResolvedValue(makeChannelAccess({ role: "member", isThread: true }))
    mockListChannelPosters.mockResolvedValue([
      {
        userId: "u_bob",
        addedBy: "u_admin",
        addedAt: "2026-10-02T00:00:00.000Z",
        name: "Bob",
        discriminator: "0002",
        image: null,
        avatarVersion: 1,
        isBot: false,
        role: "member",
      },
    ])

    const res = await GET(new NextRequest("http://localhost/api/community/channels/ch_thread/posters"), {
      params: Promise.resolve({ id: "ch_thread" }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(mockListChannelPosters).toHaveBeenCalledWith(expect.anything(), "ch_anchor", "srv_1")
    expect(body).toEqual({
      channelId: "ch_anchor",
      postingPolicy: "admins_only",
      posters: [
        expect.objectContaining({
          userId: "u_bob",
          name: "Bob",
          discriminator: "0002",
          role: "member",
          kind: "human",
        }),
      ],
    })
  })

  it("POST rejects non-admin callers with 403", async () => {
    currentUserId = "u_member"
    mockResolveChannelAccessContext.mockResolvedValue(makeChannelAccess({ role: "member" }))

    const res = await POST(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/posters", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "u_bob" }),
      }),
      { params: Promise.resolve({ id: "ch_anchor" }) },
    )
    expect(res.status).toBe(403)
    expect(mockAddChannelPoster).not.toHaveBeenCalled()
  })

  it("POST grants poster permission to a server member and broadcasts WS event", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(makeChannelAccess({ role: "admin", isPrivate: false }))
    mockGetMembersByUserIds.mockResolvedValue([{ id: "m_bob", serverId: "srv_1", userId: "u_bob", role: "member", userIsBot: false }])
    mockAddChannelPoster.mockResolvedValue({ id: "cm_1" })

    const res = await POST(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/posters", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "u_bob" }),
      }),
      { params: Promise.resolve({ id: "ch_anchor" }) },
    )
    expect(res.status).toBe(201)
    expect(mockAddChannelPoster).toHaveBeenCalledWith(expect.anything(), {
      channelId: "ch_anchor",
      userId: "u_bob",
      addedBy: "u_admin",
    })
    expect(mockFanOutToServerMembers).toHaveBeenCalledWith("srv_1", {
      type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
      serverId: "srv_1",
      channelId: "ch_anchor",
      userId: "u_bob",
      present: true,
    })
  })

  it("POST rejects targets who are already admins/owners or lack private channel access", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(makeChannelAccess({ role: "owner", isPrivate: true }))
    mockGetMembersByUserIds.mockResolvedValueOnce([{ id: "m_adm", serverId: "srv_1", userId: "u_adm", role: "admin", userIsBot: false }])

    const adminTargetRes = await POST(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/posters", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "u_adm" }),
      }),
      { params: Promise.resolve({ id: "ch_anchor" }) },
    )
    expect(adminTargetRes.status).toBe(400)

    mockGetMembersByUserIds.mockResolvedValueOnce([{ id: "m_bob", serverId: "srv_1", userId: "u_bob", role: "member", userIsBot: false }])
    mockIsChannelMember.mockResolvedValueOnce(false)
    const noPrivateAccessRes = await POST(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/posters", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "u_bob" }),
      }),
      { params: Promise.resolve({ id: "ch_anchor" }) },
    )
    expect(noPrivateAccessRes.status).toBe(400)
    expect(mockAddChannelPoster).not.toHaveBeenCalled()
  })

  it("DELETE revokes poster permission and fans out to channel for private channels", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(makeChannelAccess({ role: "admin", isPrivate: true }))
    mockGetMembersByUserIds.mockResolvedValue([{ id: "m_bob", serverId: "srv_1", userId: "u_bob", role: "member", userIsBot: false }])
    mockClearChannelPermissionOverride.mockResolvedValue({ removed: true, previousPermission: "write", removedFollows: [] })

    const res = await DELETE(
      new NextRequest("http://localhost/api/community/channels/ch_anchor/posters/u_bob", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: "ch_anchor", userId: "u_bob" }) },
    )
    expect(res.status).toBe(200)
    expect(mockFanOutToChannel).toHaveBeenCalledWith("ch_anchor", {
      type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
      serverId: "srv_1",
      channelId: "ch_anchor",
      userId: "u_bob",
      present: false,
    })
  })
})
