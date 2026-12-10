import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ access: vi.fn(), channel: vi.fn(), participants: vi.fn(), audience: vi.fn(), users: vi.fn(), usersInternal: vi.fn(), groupMembers: vi.fn(), serverMembers: vi.fn(), userProfiles: vi.fn(), resolve: vi.fn() }))
vi.mock("./permissions.server", () => ({ requireMessageSurfaceAccess: mocks.access }))
vi.mock("@alook/shared", async (original) => ({ ...await original<typeof import("@alook/shared")>(), queries: {
  communityChannel: { getChannelForMember: mocks.channel, listChannelMemberUserIds: mocks.audience, getChannelScopeDescriptor: vi.fn(async () => null) },
  communityGroupDm: { listGroupDmMembersWithMeta: mocks.groupMembers },
  communityThread: { listThreadParticipants: mocks.participants },
  user: { getUsersByIds: mocks.users, getUsersByIdsInternal: mocks.usersInternal },
  communityMember: { getMembersByUserIds: mocks.serverMembers },
  communityUserProfile: { getProfilesByUserIds: mocks.userProfiles },
  communityMembersResolver: { resolveScopeMembers: mocks.resolve },
} }))
import { readCommunityMembers } from "./member-read.server"
beforeEach(() => {
  vi.clearAllMocks()
  mocks.access.mockResolvedValue({ ok: true, value: { surface: "dm", dm: { otherUserId: "peer" } } })
  mocks.channel.mockResolvedValue({ id: "dm", type: "dm", serverId: null, creatorId: null })
  mocks.audience.mockResolvedValue(["viewer", "peer"])
  mocks.participants.mockResolvedValue([])
  mocks.groupMembers.mockResolvedValue([])
  mocks.userProfiles.mockResolvedValue([])
  mocks.users.mockResolvedValue(["viewer", "peer"].map((id) => ({ id, name: id, discriminator: "1234", image: null, avatarVersion: 0, email: "private@example.test" })))
  mocks.usersInternal.mockResolvedValue([])
})
describe("common member relations", () => {
  it("keeps the current notify roster distinct from readable users", async () => {
    mocks.access.mockResolvedValue({ ok: true, value: { surface: "channel", channel: { id: "thread", type: "thread", serverId: "server", creatorId: "viewer" } } })
    mocks.participants.mockResolvedValue([{ userId: "viewer", source: "spoke" }, { userId: "deleted", source: "added" }])
    mocks.users.mockResolvedValue([{ id: "viewer", name: "Viewer", discriminator: "1234", image: null, avatarVersion: 0, email: "private@example.test" }])
    mocks.serverMembers.mockResolvedValue([{ id: "member", userId: "viewer", role: "admin", statusEmoji: "👍", statusText: "here" }])
    const response = await readCommunityMembers({} as never, "thread", "viewer", "notify")
    expect(await response.json()).toMatchObject({ channelId: "thread", relation: "notify", members: [{ userId: "viewer", source: "spoke", isCreator: true, role: "admin", memberId: "member" }], profiles: [{ id: "viewer", statusEmoji: "👍", statusText: "here" }] })
    expect(mocks.participants).toHaveBeenCalledWith({}, "thread")
    expect(mocks.audience).not.toHaveBeenCalled()
    expect(mocks.resolve).not.toHaveBeenCalled()
  })
  it.each(["text", "forum"])("resolves the %s access audience rather than notify participants", async (type) => {
    mocks.access.mockResolvedValue({ ok: true, value: { surface: "channel", channel: { id: "parent", type, serverId: "server", creatorId: "viewer" } } })
    mocks.resolve.mockResolvedValue([{ userId: "viewer", source: "admin" }])
    mocks.users.mockResolvedValue([{ id: "viewer", name: "Viewer", discriminator: "1234", image: null, avatarVersion: 0 }])
    mocks.serverMembers.mockResolvedValue([])
    const response = await readCommunityMembers({} as never, "parent", "viewer", "access")
    expect(await response.json()).toMatchObject({ members: [{ channelId: "parent", userId: "viewer", relation: "access", source: "admin" }] })
    expect(mocks.resolve).toHaveBeenCalledWith({}, "parent")
    expect(mocks.participants).not.toHaveBeenCalled()
  })
  it("does not hydrate members when the readable DM no longer has metadata", async () => {
    mocks.channel.mockResolvedValue(null)
    expect((await readCommunityMembers({} as never, "dm", "viewer", "access")).status).toBe(404)
    expect(mocks.users).not.toHaveBeenCalled()
  })
  it("retains both DM participants without server membership or email fields", async () => {
    const response = await readCommunityMembers({} as never, "dm", "viewer", "access")
    const body = await response.json()
    expect(body).toMatchObject({ contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "dm", relation: "access" })
    expect(body.members).toHaveLength(2)
    expect(body.members.every((member: { role: unknown; memberId: unknown }) => member.role === null && member.memberId === null)).toBe(true)
    expect(JSON.stringify(body)).not.toContain("private@example.test")
    expect(mocks.serverMembers).not.toHaveBeenCalled()
    expect(mocks.resolve).not.toHaveBeenCalled()
  })
  it("returns the actual empty notify set rather than deriving it from access", async () => {
    mocks.users.mockResolvedValue([])
    const response = await readCommunityMembers({} as never, "dm", "viewer", "notify")
    expect(await response.json()).toMatchObject({ relation: "notify", members: [], profiles: [] })
    expect(mocks.audience).not.toHaveBeenCalled()
  })
  it("requires a relation and preserves the full reading rejection", async () => {
    expect((await readCommunityMembers({} as never, "dm", "viewer", null)).status).toBe(400)
    mocks.access.mockResolvedValue({ ok: false, status: 403, error: "blocked" })
    expect((await readCommunityMembers({} as never, "dm", "viewer", "access")).status).toBe(403)
    expect(mocks.audience).not.toHaveBeenCalled()
  })
  it("seeds statusEmoji and statusText for DM and group_dm members via communityUserProfile", async () => {
    mocks.access.mockResolvedValue({ ok: true, value: { surface: "group_dm" } })
    mocks.channel.mockResolvedValue({ id: "grp_1", type: "group_dm", serverId: null, creatorId: "viewer" })
    mocks.groupMembers.mockResolvedValue([
      { userId: "viewer", source: "explicit", name: "Viewer", addedBy: null, addedAt: "2026-12-07T00:00:00Z" },
      { userId: "peer", source: "added", name: "Peer", addedBy: "viewer", addedAt: "2026-12-07T00:01:00Z" },
    ])
    mocks.usersInternal.mockResolvedValue([
      { id: "viewer", name: "Viewer", discriminator: "0001", image: null, avatarVersion: 0, isBot: false, ownerUserId: null },
      { id: "peer", name: "Peer", discriminator: "0002", image: null, avatarVersion: 0, isBot: true, ownerUserId: "viewer" },
    ])
    mocks.userProfiles.mockResolvedValue([
      { userId: "peer", statusEmoji: "🔥", statusText: "On fire" },
    ])
    const response = await readCommunityMembers({} as never, "grp_1", "viewer", "access")
    const body = await response.json()
    expect(body.profiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "peer", kind: "bot", ownedByViewer: true, statusEmoji: "🔥", statusText: "On fire" }),
      ]),
    )
    expect(mocks.userProfiles).toHaveBeenCalledWith({}, ["viewer", "peer"])
  })
  it("forwards cursor and q search pagination and exposes owned bot kind on server channels", async () => {
    mocks.access.mockResolvedValue({ ok: true, value: { surface: "channel", channel: { id: "priv", type: "text", serverId: "srv_1", creatorId: "viewer" } } })
    mocks.resolve.mockResolvedValue([
      { userId: "u_205", source: "explicit" },
      { userId: "bot_1", source: "explicit" },
    ])
    mocks.users.mockResolvedValue([
      { id: "u_205", name: "Target205", discriminator: "0205", image: null, avatarVersion: 0 },
      { id: "bot_1", name: "HelperBot", discriminator: "0999", image: null, avatarVersion: 0 },
    ])
    mocks.serverMembers.mockResolvedValue([
      { id: "mem_205", userId: "u_205", role: "member", statusEmoji: null, statusText: null, userIsBot: false, userOwnerUserId: null },
      { id: "mem_bot", userId: "bot_1", role: "member", statusEmoji: "🤖", statusText: "Ready", userIsBot: true, userOwnerUserId: "viewer" },
    ])
    const response = await readCommunityMembers({} as never, "priv", "viewer", "access", undefined, { limit: 1, cursor: "u_200", q: "Target" })
    const body = await response.json()
    expect(mocks.resolve).toHaveBeenCalledWith({}, "priv", { limit: 2, cursor: "u_200", q: "Target" })
    expect(body.page).toEqual({ hasMore: true, nextCursor: "u_205" })
    expect(body.members).toHaveLength(1)

    const fullResponse = await readCommunityMembers({} as never, "priv", "viewer", "access", undefined, { limit: 10 })
    const fullBody = await fullResponse.json()
    expect(fullBody.profiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "bot_1", kind: "bot", ownedByViewer: true, statusEmoji: "🤖", statusText: "Ready" }),
      ]),
    )
  })

  it("supports group_dm side threads for both access (parent-scoped with search/pagination/meta) and notify with kind and status", async () => {
    mocks.access.mockResolvedValue({
      ok: true,
      value: {
        surface: "channel",
        channel: {
          id: "th_gdm_1",
          type: "thread",
          serverId: null,
          parentChannelId: "grp_1",
          creatorId: "viewer",
        },
      },
    })
    mocks.groupMembers.mockResolvedValue([
      { userId: "u_alice", source: "explicit", name: "Alice", addedBy: null, addedAt: "2026-12-07T00:00:00Z" },
      { userId: "u_bot", source: "added", name: "HelperBot", addedBy: "viewer", addedAt: "2026-12-07T00:01:00Z" },
      { userId: "viewer", source: "explicit", name: "Viewer", addedBy: null, addedAt: "2026-12-07T00:00:00Z" },
    ])
    mocks.usersInternal.mockResolvedValue([
      { id: "u_bot", name: "HelperBot", discriminator: "0009", image: null, avatarVersion: 0, isBot: true, ownerUserId: "viewer" },
    ])
    mocks.userProfiles.mockResolvedValue([
      { userId: "u_bot", statusEmoji: "⚡", statusText: "Working" },
    ])

    const accessResp = await readCommunityMembers({} as never, "th_gdm_1", "viewer", "access", undefined, { limit: 1, q: "Bot" })
    const accessBody = await accessResp.json()
    expect(mocks.groupMembers).toHaveBeenCalledWith({}, "grp_1")
    expect(mocks.resolve).not.toHaveBeenCalled()
    expect(accessBody.members).toEqual([
      expect.objectContaining({
        channelId: "th_gdm_1",
        userId: "u_bot",
        relation: "access",
        addedBy: "viewer",
        addedAt: "2026-12-07T00:01:00Z",
      }),
    ])
    expect(accessBody.profiles).toEqual([
      expect.objectContaining({
        id: "u_bot",
        kind: "bot",
        ownedByViewer: true,
        statusEmoji: "⚡",
        statusText: "Working",
      }),
    ])

    mocks.participants.mockResolvedValue([{ userId: "u_bot", source: "mention" }])
    const notifyResp = await readCommunityMembers({} as never, "th_gdm_1", "viewer", "notify")
    const notifyBody = await notifyResp.json()
    expect(notifyBody.members).toEqual([
      expect.objectContaining({ channelId: "th_gdm_1", userId: "u_bot", relation: "notify", source: "mention" }),
    ])
    expect(notifyBody.profiles).toEqual([
      expect.objectContaining({ id: "u_bot", kind: "bot", ownedByViewer: true, statusEmoji: "⚡", statusText: "Working" }),
    ])
  })
})
