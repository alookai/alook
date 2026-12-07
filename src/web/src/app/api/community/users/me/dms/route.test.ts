import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })),
}))

const mockListDMs = vi.fn()
const mockListEligibleUnreadDms = vi.fn()
const mockListGroupDMs = vi.fn()
const mockListEligibleUnreadGroupDms = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityDm: {
        listDMs: (...a: unknown[]) => mockListDMs(...a),
      },
      communityGroupDm: {
        listGroupDMs: (...a: unknown[]) => mockListGroupDMs(...a),
      },
      communityInbox: {
        listEligibleUnreadDms: (...a: unknown[]) => mockListEligibleUnreadDms(...a),
        listEligibleUnreadGroupDms: (...a: unknown[]) => mockListEligibleUnreadGroupDms(...a),
      },
      communityFriendship: {
        isBlocked: vi.fn(),
      },
      user: {
        getUser: vi.fn(),
      },
    },
  }
})

vi.mock("@/lib/community/permissions", () => ({
  requireNotBlocked: vi.fn(),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: { resolve: async (req: any) => {

    return ({ context: { env: { DB: {} }, userId: "u1", email: "u@t.com" } })
  } },
}))

vi.mock("@/lib/middleware/helpers", () => {
  const { NextResponse } = require("next/server")
  return {
    writeJSON: (data: unknown, status = 200) => NextResponse.json(data, { status }),
    writeError: (message: string, status: number) => NextResponse.json({ error: message }, { status }),
  }
})

import { GET } from "./route"

function getReq() {
  return new NextRequest("http://localhost/api/community/users/me/dms", { method: "GET" })
}

describe("GET /api/community/users/me/dms — name projection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListEligibleUnreadDms.mockResolvedValue([])
    mockListGroupDMs.mockResolvedValue([])
    mockListEligibleUnreadGroupDms.mockResolvedValue([])
  })

  it("returns the counterpart's user.name verbatim (no email fallback)", async () => {
    // Post-migration 0050, user.name is CHECK-constrained non-empty. The
    // response contract is "return the name field, period" — no fallback to
    // otherUserEmail, no "Unknown" sentinel. The test locks that in so a
    // regression that reintroduces the cascade fails loudly.
    mockListDMs.mockResolvedValue([
      {
        id: "d1",
        channel: channelResourceFixture({ id: "d1", type: "dm", serverId: null, createdAt: "2026-06-30T00:00:00.000Z", name: null }),
        selfSource: "added", peerSource: "added",
        otherUserAvatarVersion: 0, otherUserDiscriminator: "0001",
        otherUserId: "u2",
        otherUserName: "Alice",
        otherUserEmail: "alice@example.com",
        otherUserImage: null,
        lastMessageAt: null,
        createdAt: "2026-06-30T00:00:00.000Z",
      },
    ])
    const res = await GET(getReq(), {} as any)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      conversations: Array<{ id: string; name: string; avatar: string; profile: unknown; memberships: unknown[]; channel: unknown }>
    }
    expect(body.conversations[0]?.profile).toMatchObject({ name: "Alice" })
    expect(JSON.stringify(body.conversations[0]?.profile)).not.toContain("alice@example.com")
    for (const key of ["name", "discriminator", "avatar", "avatarVersion"]) expect(body.conversations[0]).not.toHaveProperty(key)
    expect(body.conversations[0]?.profile).toEqual({ id: "u2", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0, statusEmoji: null, statusText: null })
    expect(body.conversations[0]?.channel).toMatchObject({ id: "d1", type: "dm", serverId: null })
    expect(body.conversations[0]?.memberships).toEqual(["u1", "u2"].map(userId => ({ channelId: "d1", userId, relation: "access", source: "added", isCreator: false, role: null, memberId: null })))
    expect(body.conversations[0]).toMatchObject({
      activityAt: "2026-06-30T00:00:00.000Z",
    })
  })

  it("projects canonical unread state and its sequence evidence", async () => {
    mockListDMs.mockResolvedValue([{
      id: "d1",
      channel: channelResourceFixture({ id: "d1", type: "dm", serverId: null, createdAt: "2026-06-30T00:00:00.000Z", name: null }),
      selfSource: "added", peerSource: "added",
      otherUserId: "u2",
      otherUserName: "Alice",
      otherUserEmail: "alice@example.com",
      otherUserImage: null,
      otherUserAvatarVersion: 0,
      otherUserDiscriminator: "0001",
      lastMessageAt: "2026-06-30T00:00:00.000Z",
      createdAt: "2026-06-30T00:00:00.000Z",
    }])
    mockListEligibleUnreadDms.mockResolvedValue([{
      channelId: "d1",
      lastUnreadSeq: 9,
    }])

    const res = await GET(getReq(), {} as any)
    expect((await res.json()).conversations[0]).toMatchObject({
      id: "d1",
      activityAt: "2026-06-30T00:00:00.000Z",
      unread: true,
      lastUnreadSeq: 9,
    })
  })

  it("projects bot ownership only for the viewer's own bots and never leaks other bot owners", async () => {
    mockListDMs.mockResolvedValue([
      {
        id: "d_owned_bot",
        channel: channelResourceFixture({ id: "d_owned_bot", type: "dm", serverId: null, createdAt: "2026-06-30T00:00:00.000Z", name: null }),
        selfSource: "added", peerSource: "added",
        otherUserId: "bot_mine", otherUserName: "My Bot", otherUserEmail: "mine@example.com",
        otherUserImage: null, otherUserAvatarVersion: 0, otherUserDiscriminator: "0002",
        otherUserIsBot: true, otherUserOwnerUserId: "u1",
        lastMessageAt: null, createdAt: "2026-06-30T00:00:00.000Z",
      },
      {
        id: "d_other_bot",
        channel: channelResourceFixture({ id: "d_other_bot", type: "dm", serverId: null, createdAt: "2026-06-30T00:00:00.000Z", name: null }),
        selfSource: "added", peerSource: "added",
        otherUserId: "bot_other", otherUserName: "Other Bot", otherUserEmail: "other@example.com",
        otherUserImage: null, otherUserAvatarVersion: 0, otherUserDiscriminator: "0003",
        otherUserIsBot: true, otherUserOwnerUserId: "u999",
        lastMessageAt: null, createdAt: "2026-06-30T00:00:00.000Z",
      },
      {
        id: "d_human",
        channel: channelResourceFixture({ id: "d_human", type: "dm", serverId: null, createdAt: "2026-06-30T00:00:00.000Z", name: null }),
        selfSource: "added", peerSource: "added",
        otherUserId: "u2", otherUserName: "Alice", otherUserEmail: "alice@example.com",
        otherUserImage: null, otherUserAvatarVersion: 0, otherUserDiscriminator: "0001",
        otherUserIsBot: false, otherUserOwnerUserId: null,
        lastMessageAt: null, createdAt: "2026-06-30T00:00:00.000Z",
      },
    ])

    const res = await GET(getReq(), {} as any)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { conversations: Array<{ id: string; profile: Record<string, unknown> }> }
    const byId = new Map(body.conversations.map((c) => [c.id, c.profile]))
    expect(byId.get("d_owned_bot")).toMatchObject({ kind: "bot", ownerUserId: "u1", ownedByViewer: true })
    expect(byId.get("d_other_bot")).toMatchObject({ kind: "bot" })
    expect(byId.get("d_other_bot")).not.toHaveProperty("ownerUserId")
    expect(byId.get("d_other_bot")).not.toHaveProperty("ownedByViewer")
    expect(byId.get("d_human")).toMatchObject({ kind: "human" })
    expect(byId.get("d_human")).not.toHaveProperty("ownerUserId")
  })

  it("merges 1:1 DMs and group_dm conversations sorted by activityAt DESC with group unread state", async () => {
    mockListDMs.mockResolvedValue([
      {
        id: "d_older",
        channel: channelResourceFixture({ id: "d_older", type: "dm", serverId: null, createdAt: "2026-06-30T00:00:00.000Z", name: null }),
        selfSource: "added", peerSource: "added",
        otherUserId: "u2", otherUserName: "Alice", otherUserEmail: "alice@example.com",
        otherUserImage: null, otherUserAvatarVersion: 0, otherUserDiscriminator: "0001",
        otherUserStatusEmoji: "🚀", otherUserStatusText: "Shipping",
        lastMessageAt: "2026-06-30T01:00:00.000Z", createdAt: "2026-06-30T00:00:00.000Z",
      },
    ])
    mockListGroupDMs.mockResolvedValue([
      {
        id: "k7m3p9x2",
        channel: channelResourceFixture({
          id: "k7m3p9x2",
          type: "group_dm",
          serverId: null,
          creatorId: "u1",
          name: "周末计划",
          lastMessageAt: "2026-06-30T05:00:00.000Z",
          createdAt: "2026-06-30T00:00:00.000Z",
        }),
        memberCount: 3,
        memberPreviews: [
          { userId: "u1", name: "Me", discriminator: "0000", image: null, avatarVersion: 0, isBot: false, ownerUserId: null, statusEmoji: null, statusText: null },
          { userId: "u2", name: "Alice", discriminator: "0001", image: null, avatarVersion: 0, isBot: false, ownerUserId: null, statusEmoji: "☕", statusText: "Coffee" },
          { userId: "bot1", name: "Helper", discriminator: "9001", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u1", statusEmoji: "⚡", statusText: "Working" },
        ],
        lastMessageAt: "2026-06-30T05:00:00.000Z",
        createdAt: "2026-06-30T00:00:00.000Z",
      },
    ])
    mockListEligibleUnreadGroupDms.mockResolvedValue([{ channelId: "k7m3p9x2", lastUnreadSeq: 7 }])

    const res = await GET(getReq(), {} as any)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { conversations: Array<Record<string, unknown>> }
    expect(body.conversations.map((c) => c.id)).toEqual(["k7m3p9x2", "d_older"])
    expect(body.conversations[0]).toMatchObject({
      kind: "group_dm",
      id: "k7m3p9x2",
      name: "周末计划",
      creatorId: "u1",
      memberCount: 3,
      unread: true,
      lastUnreadSeq: 7,
      memberPreviews: expect.arrayContaining([
        expect.objectContaining({ id: "u2", statusEmoji: "☕", statusText: "Coffee" }),
        expect.objectContaining({ id: "bot1", kind: "bot", statusEmoji: "⚡", statusText: "Working" }),
      ]),
    })
    expect(body.conversations[1]).toMatchObject({
      id: "d_older",
      profile: expect.objectContaining({ id: "u2", statusEmoji: "🚀", statusText: "Shipping" }),
    })
  })
})
