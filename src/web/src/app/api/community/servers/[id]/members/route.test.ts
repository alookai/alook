import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(() => ({ env: { DB: {} } })),
}))

const mockGetMember = vi.fn()
const mockAddMember = vi.fn()
const mockListMembersPaginated = vi.fn()
const mockSearchMembers = vi.fn()
const mockCountMembers = vi.fn()
const mockFindRestrictedBotsForPrivateChannelAdd = vi.fn(async () => new Set<string>())
const mockResolveChannelAccessContext = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockFindBannedUserIdInServer = vi.fn()
const mockIsBotOnline = vi.fn()
const mockFanOutToServerMembers = vi.fn()
const mockResolveBotActor = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))
vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToServerMembers: (...a: unknown[]) => mockFanOutToServerMembers(...a),
}))
vi.mock("@/lib/middleware/community-agent-runner-auth", () => ({
  resolveBotActor: (...a: unknown[]) => mockResolveBotActor(...a),
  resolveOwnedBotActor: vi.fn(),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      communityBot: {
        getBotOwnedBy: (...a: unknown[]) => mockGetBotOwnedBy(...a),
      },
      communityBan: {
        findBannedUserIdInServer: (...a: unknown[]) => mockFindBannedUserIdInServer(...a),
      },
      communityMachine: {
        isBotOnline: (...a: unknown[]) => mockIsBotOnline(...a),
      },
      communityChannel: {
        resolveChannelAccessContext: (...a: unknown[]) => mockResolveChannelAccessContext(...a),
      },
      communityMember: {
        getMember: (...a: unknown[]) => mockGetMember(...a),
        addMember: (...a: unknown[]) => mockAddMember(...a),
        listMembersPaginated: (...a: unknown[]) => mockListMembersPaginated(...a),
        searchMembers: (...a: unknown[]) => mockSearchMembers(...a),
        countMembers: (...a: unknown[]) => mockCountMembers(...a),
        findRestrictedBotsForPrivateChannelAdd: (...a: unknown[]) => mockFindRestrictedBotsForPrivateChannelAdd(...a),
      },
    },
  }
})

let authOverride: { userId?: string; unauth?: boolean } = {}
vi.mock("@/lib/middleware/auth", () => ({
  resolveHumanAuth: async () => {
    if (authOverride.unauth) return Response.json({ error: "Unauthorized" }, { status: 401 })
    return { context: { env: { DB: {} }, userId: authOverride.userId ?? "u1", email: "u@t.com" } }
  },
  humanAuthPolicy: { resolve: async (req: any) => {
    if (authOverride.unauth) {
      const { NextResponse } = require("next/server")
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    return ({ context: { env: { DB: {} }, userId: authOverride.userId ?? "u1", email: "u@t.com" } })
  } },
}))


import { GET, POST } from "./route"
import { MAX_MEMBERS_PAGE_SIZE, DEFAULT_MEMBERS_PAGE_SIZE, WS_EVENTS } from "@alook/shared"

function buildRow(i: number) {
  return {
    id: `mem_${i}`,
    serverId: "srv_1",
    userId: `u_${i}`,
    role: "member",
    nickname: null,
    joinedAt: `2025-01-${String(i).padStart(2, "0")}T00:00:00.000Z`,
    userName: `User ${i}`,
    userEmail: `u${i}@x.com`,
    userImage: null,
    userAvatarVersion: 0,
    statusEmoji: null,
    statusText: null,
    discriminator: String(i).padStart(4, "0"),
  }
}

function getReq(query = "") {
  return new NextRequest(`http://localhost/api/community/servers/srv_1/members${query}`, { method: "GET" })
}

const ctx = { params: { id: "srv_1" } } as any

describe("GET /api/community/servers/[id]/members — cursor envelope", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authOverride = {}
    mockGetMember.mockResolvedValue({ id: "mem_1", userId: "u_1", serverId: "srv_1", role: "member" })
  })

  it("returns page 1 + non-empty cursor when hasMore=true", async () => {
    const rows = [buildRow(1), buildRow(2), buildRow(3)]
    mockListMembersPaginated.mockResolvedValue({
      members: rows,
      hasMore: true,
      cursor: { joinedAt: rows[2].joinedAt, id: rows[2].id },
    })
    mockCountMembers.mockResolvedValue(500)

    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { members: Array<{ id: string }>; hasMore: boolean; cursor: string; limit: number; total: number }
    expect(body.members.map((m) => m.id)).toEqual(["mem_1", "mem_2", "mem_3"])
    expect(body.hasMore).toBe(true)
    expect(body.cursor).toBe(`${rows[2].joinedAt}|${rows[2].id}`)
    expect(body.total).toBe(500)
  })

  it("passes cursor through to the query and returns hasMore=false at the tail", async () => {
    const rows = [buildRow(4), buildRow(5)]
    mockListMembersPaginated.mockResolvedValue({ members: rows, hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(5)

    const cursorParam = "2025-01-03T00:00:00.000Z|mem_3"
    const res = await GET(getReq(`?cursor=${encodeURIComponent(cursorParam)}`), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { members: Array<{ id: string }>; hasMore: boolean; cursor: string | undefined; total: number }
    expect(body.members.map((m) => m.id)).toEqual(["mem_4", "mem_5"])
    expect(body.hasMore).toBe(false)
    expect(body.cursor).toBeUndefined()
    expect(body.total).toBe(5)

    // Verify the parsed cursor made it to the query as { joinedAt, id }.
    const call = mockListMembersPaginated.mock.calls[0]
    expect(call[2].cursor).toEqual({ joinedAt: "2025-01-03T00:00:00.000Z", id: "mem_3" })
  })

  it("page 1 + page 2 concatenate without duplicates or gaps against a seeded fixture", async () => {
    const all = [buildRow(1), buildRow(2), buildRow(3), buildRow(4)]

    // Page 1
    mockListMembersPaginated.mockResolvedValueOnce({
      members: all.slice(0, 2),
      hasMore: true,
      cursor: { joinedAt: all[1].joinedAt, id: all[1].id },
    })
    mockCountMembers.mockResolvedValue(4)
    const res1 = await GET(getReq("?limit=2"), ctx)
    const body1 = await res1.json() as { members: Array<{ id: string }>; cursor: string }

    // Page 2
    mockListMembersPaginated.mockResolvedValueOnce({
      members: all.slice(2, 4),
      hasMore: false,
      cursor: undefined,
    })
    const res2 = await GET(getReq(`?limit=2&cursor=${encodeURIComponent(body1.cursor)}`), ctx)
    const body2 = await res2.json() as { members: Array<{ id: string }>; hasMore: boolean }

    const combined = [...body1.members, ...body2.members].map((m) => m.id)
    expect(combined).toEqual(["mem_1", "mem_2", "mem_3", "mem_4"])
    expect(new Set(combined).size).toBe(4)
    expect(body2.hasMore).toBe(false)
  })

  it("clamps limit above MAX_MEMBERS_PAGE_SIZE down to the cap", async () => {
    mockListMembersPaginated.mockResolvedValue({ members: [], hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(0)

    const res = await GET(getReq("?limit=9999"), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { limit: number }
    expect(body.limit).toBe(MAX_MEMBERS_PAGE_SIZE)

    const call = mockListMembersPaginated.mock.calls[0]
    expect(call[2].limit).toBe(MAX_MEMBERS_PAGE_SIZE)
  })

  it("defaults to DEFAULT_MEMBERS_PAGE_SIZE when limit omitted", async () => {
    mockListMembersPaginated.mockResolvedValue({ members: [], hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(0)

    const res = await GET(getReq(), ctx)
    const body = await res.json() as { limit: number }
    expect(body.limit).toBe(DEFAULT_MEMBERS_PAGE_SIZE)
  })

  it("includes each member's discriminator in the response", async () => {
    const rows = [buildRow(1), buildRow(2)]
    mockListMembersPaginated.mockResolvedValue({ members: rows, hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(2)

    const res = await GET(getReq(), ctx)
    const body = await res.json() as { members: Array<{ discriminator?: string }> }
    expect(body.members.map((m) => m.discriminator)).toEqual(["0001", "0002"])
  })

  it("includes statusEmoji/statusText sourced from the joined profile row, and real NULL for a user with no profile row", async () => {
    const rows = [
      { ...buildRow(1), statusEmoji: "🎧", statusText: "Vibing" },
      { ...buildRow(2), statusEmoji: null, statusText: null },
    ]
    mockListMembersPaginated.mockResolvedValue({ members: rows, hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(2)

    const res = await GET(getReq(), ctx)
    const body = await res.json() as { members: Array<{ statusEmoji: string | null; statusText: string | null }> }
    expect(body.members[0]).toMatchObject({ statusEmoji: "🎧", statusText: "Vibing" })
    expect(body.members[1]).toMatchObject({ statusEmoji: null, statusText: null })
  })

  it("owner-scoped isBot gating: own bot exposes isBot/ownerUserId; other bots pass as humans", async () => {
    const rows = [
      { ...buildRow(1), userId: "own_bot", userIsBot: true, userOwnerUserId: "u1" },
      { ...buildRow(2), userId: "other_bot", userIsBot: true, userOwnerUserId: "someone_else" },
      { ...buildRow(3), userId: "human", userIsBot: false, userOwnerUserId: null },
    ]
    mockListMembersPaginated.mockResolvedValue({ members: rows, hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(3)

    const res = await GET(getReq(), ctx)
    const body = await res.json() as { members: Array<{ userId: string; isBot?: boolean; ownerUserId?: string }> }
    const own = body.members.find((m) => m.userId === "own_bot")!
    expect(own.isBot).toBe(true)
    expect(own.ownerUserId).toBe("u1")
    const other = body.members.find((m) => m.userId === "other_bot")!
    expect(other.isBot).toBeUndefined()
    expect(other.ownerUserId).toBeUndefined()
    const human = body.members.find((m) => m.userId === "human")!
    expect(human.isBot).toBeUndefined()
  })

  it("returns 403 for non-members (permission check ahead of the query)", async () => {
    mockGetMember.mockResolvedValue(null)
    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(403)
    expect(mockListMembersPaginated).not.toHaveBeenCalled()
  })

  it("returns 401 for unauth callers via the withAuth guard", async () => {
    authOverride = { unauth: true }
    const res = await GET(getReq(), ctx)
    expect(res.status).toBe(401)
  })

  it("binds the current member page to its server and viewer", async () => {
    // cursor is omitted from the JSON when hasMore=false (undefined values
    // are dropped by NextResponse.json). Assert the core keys are present.
    mockListMembersPaginated.mockResolvedValue({ members: [buildRow(1)], hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(1)
    const res = await GET(getReq(), ctx)
    const body = await res.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(["hasMore", "limit", "members", "serverId", "total", "viewerId"])

    // When hasMore=true the cursor key IS present.
    mockListMembersPaginated.mockResolvedValue({
      members: [buildRow(1)],
      hasMore: true,
      cursor: { joinedAt: "2025-01-01T00:00:00.000Z", id: "mem_1" },
    })
    const res2 = await GET(getReq(), ctx)
    const body2 = await res2.json() as Record<string, unknown>
    expect(Object.keys(body2).sort()).toEqual(["cursor", "hasMore", "limit", "members", "serverId", "total", "viewerId"])
  })

  it("authorizes excludeChannelId within the same server and passes excludeChannel to listMembersPaginated", async () => {
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: { id: "ch_priv", serverId: "srv_1", type: "text", creatorId: "u_owner", parentChannelId: null },
      anchor: { id: "ch_priv", serverId: "srv_1", type: "text", creatorId: "u_owner", parentChannelId: null },
      role: "member",
      isPrivate: true,
      isChannelMember: true,
      isCreator: false,
    })
    mockListMembersPaginated.mockResolvedValue({ members: [buildRow(2)], hasMore: false, cursor: undefined })
    mockCountMembers.mockResolvedValue(5)

    const res = await GET(getReq("?excludeChannelId=ch_priv&limit=50"), ctx)
    expect(res.status).toBe(200)
    expect(mockListMembersPaginated).toHaveBeenCalledWith(expect.anything(), "srv_1", {
      cursor: undefined,
      limit: 50,
      excludeChannel: { channelId: "ch_priv", relation: "access", excludeUserId: "u_owner" },
    })

    // Cross-server channel is rejected with 400.
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: { id: "ch_other", serverId: "srv_other", type: "text", creatorId: "u_owner", parentChannelId: null },
      anchor: { id: "ch_other", serverId: "srv_other", type: "text", creatorId: "u_owner", parentChannelId: null },
      role: "member",
      isPrivate: false,
      isChannelMember: false,
      isCreator: false,
    })
    const foreignRes = await GET(getReq("?excludeChannelId=ch_other"), ctx)
    expect(foreignRes.status).toBe(400)

    // Unauthorized private channel fails closed with 403.
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: { id: "ch_secret", serverId: "srv_1", type: "text", creatorId: "u_other", parentChannelId: null },
      anchor: { id: "ch_secret", serverId: "srv_1", type: "text", creatorId: "u_other", parentChannelId: null },
      role: "member",
      isPrivate: true,
      isChannelMember: false,
      isCreator: false,
    })
    const forbiddenRes = await GET(getReq("?excludeChannelId=ch_secret"), ctx)
    expect(forbiddenRes.status).toBe(403)
  })
})

function postReq(body: unknown, headers?: Record<string, string>) {
  return new NextRequest("http://localhost/api/community/servers/srv_1/members", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  })
}

describe("POST /api/community/servers/[id]/members — direct add own bot", () => {
  const ownedBot = {
    id: "bot_1",
    name: "Maia",
    discriminator: "6751",
    image: null,
    avatarVersion: 2,
    ownerUserId: "u1",
    description: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastRefreshContextAt: null,
    machineId: "mach_1",
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 1,
    isActive: true,
    avatarObjectKey: null,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    authOverride = {}
    mockGetMember.mockResolvedValue({ id: "mem_owner", userId: "u1", serverId: "srv_1", role: "member" })
    mockGetBotOwnedBy.mockResolvedValue(ownedBot)
    mockFindBannedUserIdInServer.mockResolvedValue(null)
    mockAddMember.mockResolvedValue({
      id: "mem_bot",
      serverId: "srv_1",
      userId: "bot_1",
      role: "member",
      joinedAt: "2026-12-02T08:00:00.000Z",
    })
    mockIsBotOnline.mockResolvedValue(true)
    mockFanOutToServerMembers.mockResolvedValue(undefined)
  })

  it("directly adds the caller's own bot, returns 201, and broadcasts MEMBER_JOIN", async () => {
    const res = await POST(postReq({ userId: "bot_1" }), ctx)
    expect(res.status).toBe(201)
    const body = await res.json() as Record<string, unknown>
    expect(body).toEqual({
      serverId: "srv_1",
      online: true,
      alreadyMember: false,
      member: {
        id: "mem_bot",
        serverId: "srv_1",
        userId: "bot_1",
        role: "member",
        joinedAt: "2026-12-02T08:00:00.000Z",
        userName: "Maia",
        userImage: null,
        userAvatarVersion: 2,
        discriminator: "6751",
      },
    })
    expect(mockGetBotOwnedBy).toHaveBeenCalledWith(expect.anything(), "bot_1", "u1")
    expect(mockAddMember).toHaveBeenCalledWith(expect.anything(), {
      serverId: "srv_1",
      userId: "bot_1",
      role: "member",
    })
    expect(mockFanOutToServerMembers).toHaveBeenCalledWith("srv_1", expect.objectContaining({
      type: WS_EVENTS.MEMBER_JOIN,
      serverId: "srv_1",
      online: true,
      member: expect.objectContaining({
        id: "mem_bot",
        userId: "bot_1",
        name: "Maia",
        discriminator: "6751",
        avatarVersion: 2,
        role: "member",
      }),
    }))
  })

  it("allows adding an offline or inactive owned bot with online=false", async () => {
    mockGetBotOwnedBy.mockResolvedValue({ ...ownedBot, isActive: false })
    mockIsBotOnline.mockResolvedValue(false)
    const res = await POST(postReq({ userId: "bot_1" }), ctx)
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ online: false, alreadyMember: false })
    expect(mockFanOutToServerMembers).toHaveBeenCalledWith("srv_1", expect.objectContaining({ online: false }))
  })

  it("returns 200 idempotently without re-broadcasting when the bot is already a member", async () => {
    mockAddMember.mockRejectedValue(new Error("UNIQUE constraint failed: community_server_member.server_id, community_server_member.user_id"))
    mockGetMember
      .mockResolvedValueOnce({ id: "mem_owner", userId: "u1", serverId: "srv_1", role: "member" })
      .mockResolvedValueOnce({
        id: "mem_existing",
        serverId: "srv_1",
        userId: "bot_1",
        role: "member",
        joinedAt: "2026-12-01T00:00:00.000Z",
      })
    const res = await POST(postReq({ userId: "bot_1" }), ctx)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      alreadyMember: true,
      member: { id: "mem_existing", userId: "bot_1" },
    })
    expect(mockFanOutToServerMembers).not.toHaveBeenCalled()
  })

  it("rejects adding a banned bot with 403 without adding membership", async () => {
    mockFindBannedUserIdInServer.mockResolvedValueOnce("bot_1")
    const res = await POST(postReq({ userId: "bot_1" }), ctx)
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe("This bot is banned from this server")
    expect(mockFindBannedUserIdInServer).toHaveBeenCalledWith(expect.anything(), "srv_1", "bot_1", "u1")
    expect(mockAddMember).not.toHaveBeenCalled()
    expect(mockFanOutToServerMembers).not.toHaveBeenCalled()
  })

  it("rejects non-owned bots, humans, non-members, bot callers, and malformed payloads", async () => {
    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    expect((await POST(postReq({ userId: "other_user" }), ctx)).status).toBe(404)
    expect(mockAddMember).not.toHaveBeenCalled()
    expect(mockFanOutToServerMembers).not.toHaveBeenCalled()

    mockGetBotOwnedBy.mockClear()
    mockGetMember.mockResolvedValueOnce(null)
    expect((await POST(postReq({ userId: "bot_1" }), ctx)).status).toBe(403)
    expect(mockGetBotOwnedBy).not.toHaveBeenCalled()

    expect((await POST(postReq({ userId: "   " }), ctx)).status).toBe(400)
    expect((await POST(postReq("not-json"), ctx)).status).toBe(400)
    expect((await POST(postReq(null), ctx)).status).toBe(400)

    mockResolveBotActor.mockResolvedValueOnce({
      kind: "bot",
      actor: { botUserId: "bot_caller", ownerUserId: "u1", machineId: "mach_1", isActive: true },
    })
    expect((await POST(postReq({ userId: "bot_1" }, { Authorization: "Bearer crk_test" }), ctx)).status).toBe(403)

    authOverride = { unauth: true }
    expect((await POST(postReq({ userId: "bot_1" }), ctx)).status).toBe(401)
  })
})
