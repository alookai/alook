import type { Database } from "@alook/shared/db"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getInviteByToken: vi.fn(),
  getServer: vi.fn(),
  countMembers: vi.fn(),
  getUsersByIds: vi.fn(),
  listMembers: vi.fn(),
  checkFriendshipRelationsBatch: vi.fn(),
  listUserServers: vi.fn(),
  listServerChannelsForViewerBatch: vi.fn(),
  listCategoriesByServers: vi.fn(),
  listChannelsForMember: vi.fn(),
  listGroupDms: vi.fn(),
  getMessageById: vi.fn(),
  getChannelForMember: vi.fn(),
  getChannelType: vi.fn(),
  canUserWriteChannel: vi.fn(),
  getChannelThreadSummaryByParentMessage: vi.fn(),
  getReadState: vi.fn(),
  getFirstPeerMessageAfterSeq: vi.fn(),
  getUserInternal: vi.fn(),
  listMessages: vi.fn(),
  getMessageByChannelAndSeq: vi.fn(),
  getLatestMessageSeq: vi.fn(),
  getDMPeer: vi.fn(),
  listMessageAttachments: vi.fn(),
  listMessageReactions: vi.fn(),
  listMessageTags: vi.fn(),
  listThreadSummariesByParentMessages: vi.fn(),
  listMessageMarks: vi.fn(),
  getUsersPublicProfilesByIds: vi.fn(),
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      communityInvite: {
        ...actual.queries.communityInvite,
        getInviteByToken: (...args: unknown[]) => mocks.getInviteByToken(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mocks.getServer(...args),
        listUserServers: (...args: unknown[]) => mocks.listUserServers(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        countMembers: (...args: unknown[]) => mocks.countMembers(...args),
        listMembers: (...args: unknown[]) => mocks.listMembers(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        checkFriendshipRelationsBatch: (...args: unknown[]) =>
          mocks.checkFriendshipRelationsBatch(...args),
      },
      communityCategory: {
        ...actual.queries.communityCategory,
        listCategoriesByServers: (...args: unknown[]) => mocks.listCategoriesByServers(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listChannelsForMember: (...args: unknown[]) => mocks.listChannelsForMember(...args),
        listServerChannelsForViewerBatch: (...args: unknown[]) =>
          mocks.listServerChannelsForViewerBatch(...args),
        getChannelForMember: (...args: unknown[]) => mocks.getChannelForMember(...args),
        getChannelType: (...args: unknown[]) => mocks.getChannelType(...args),
        canUserWriteChannel: (...args: unknown[]) => mocks.canUserWriteChannel(...args),
      },
      communityGroupDm: {
        ...actual.queries.communityGroupDm,
        listGroupDMs: (...args: unknown[]) => mocks.listGroupDms(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessage: (...args: unknown[]) => mocks.getMessageById(...args),
        listMessages: (...args: unknown[]) => mocks.listMessages(...args),
        getMessageByChannelAndSeq: (...args: unknown[]) => mocks.getMessageByChannelAndSeq(...args),
        getLatestMessageSeq: (...args: unknown[]) => mocks.getLatestMessageSeq(...args),
        getFirstPeerMessageAfterSeq: (...args: unknown[]) => mocks.getFirstPeerMessageAfterSeq(...args),
      },
      communityReadState: {
        ...actual.queries.communityReadState,
        getReadState: (...args: unknown[]) => mocks.getReadState(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        getDMPeer: (...args: unknown[]) => mocks.getDMPeer(...args),
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        listMessageAttachments: (...args: unknown[]) => mocks.listMessageAttachments(...args),
      },
      communityReaction: {
        ...actual.queries.communityReaction,
        listMessageReactions: (...args: unknown[]) => mocks.listMessageReactions(...args),
      },
      communityMessageTag: {
        ...actual.queries.communityMessageTag,
        listMessageTags: (...args: unknown[]) => mocks.listMessageTags(...args),
      },
      communityThread: {
        ...actual.queries.communityThread,
        listThreadSummariesByParentMessages: (...args: unknown[]) =>
          mocks.listThreadSummariesByParentMessages(...args),
      },
      user: {
        ...actual.queries.user,
        getUsersByIds: (...args: unknown[]) => mocks.getUsersByIds(...args),
        getUserInternal: (...args: unknown[]) => mocks.getUserInternal(...args),
        getUsersPublicProfilesByIds: (...args: unknown[]) =>
          mocks.getUsersPublicProfilesByIds(...args),
      },
    },
  }
})

vi.mock("./permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./permissions")>()
  const okAccess = async (_db: unknown, channelId: string) => ({
    ok: true as const,
    value: {
      surface: "channel" as const,
      channel: {
        id: channelId,
        serverId: "srv-1",
        type: "text",
        archived: 0,
        parentChannelId: null,
        parentMessageId: null,
        name: "general",
      },
      role: "member",
    },
  })
  return {
    ...actual,
    requireMessageSurfaceAccess: vi.fn(okAccess),
    requireMessageSurfaceCommunicationAccess: vi.fn(okAccess),
    requireChannelWrite: vi.fn(async () => ({ ok: true as const })),
  }
})

import { guardDmOpen } from "./dm-guard"
import { validateGroupDmInvitees } from "./group-dm"
import { listBotServerChannels } from "./list-channels"
import { authorizeReaction } from "./message-properties"

const fakeDb = { select: () => ({}) } as unknown as Database

describe("Wave 2 API query compression & existence-hiding parity", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("A6: validateGroupDmInvitees checks 19 invitees in 1 batch and preserves 404 > blocked > not-friends precedence", async () => {
    const invitees = Array.from({ length: 19 }, (_, i) => `u-${i}`)
    const makeUser = (id: string, deletedAt: string | null = null) => ({
      id,
      name: id,
      email: `${id}@test.local`,
      emailVerified: true,
      image: null,
      avatarVersion: 0,
      discriminator: "0001",
      isBot: false,
      ownerUserId: null as string | null,
      deletedAt,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    })

    // Happy path: all 19 accepted
    mocks.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      actor: makeUser("inviter"),
      usersById: new Map(invitees.map((id) => [id, makeUser(id)])),
      blockedTargetIds: new Set(),
      acceptedTargetIds: new Set(invitees),
    })
    const okRes = await validateGroupDmInvitees(fakeDb, "inviter", invitees)
    expect(okRes.ok).toBe(true)
    expect(mocks.checkFriendshipRelationsBatch).toHaveBeenCalledTimes(1)

    // Precedence: missing/deleted user (404) beats blocked/unfriended (403)
    mocks.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      actor: makeUser("inviter"),
      usersById: new Map([
        ["u-blocked", makeUser("u-blocked")],
        ["u-deleted", makeUser("u-deleted", "2026-01-02T00:00:00Z")],
      ]),
      blockedTargetIds: new Set(["u-blocked"]),
      acceptedTargetIds: new Set(),
    })
    const deletedRes = await validateGroupDmInvitees(fakeDb, "inviter", ["u-blocked", "u-deleted"])
    expect(deletedRes).toEqual({ ok: false, status: 404, error: "user not found" })

    // Precedence: blocked (403 "blocked") checked before not-friends
    mocks.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      actor: makeUser("inviter"),
      usersById: new Map([["u-blocked", makeUser("u-blocked")]]),
      blockedTargetIds: new Set(["u-blocked"]),
      acceptedTargetIds: new Set(),
    })
    const blockedRes = await validateGroupDmInvitees(fakeDb, "inviter", ["u-blocked"])
    expect(blockedRes).toEqual({ ok: false, status: 403, error: "blocked" })

    // Bidirectional self-hosted bot implicit friendship (human->own-bot AND bot->owner)
    const ownBot = { ...makeUser("own-bot"), isBot: true, ownerUserId: "inviter" }
    mocks.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      actor: makeUser("inviter"),
      usersById: new Map([["inviter", makeUser("inviter")], ["own-bot", ownBot]]),
      blockedTargetIds: new Set(),
      acceptedTargetIds: new Set(["own-bot"]),
    })
    expect((await validateGroupDmInvitees(fakeDb, "inviter", ["own-bot"])).ok).toBe(true)

    mocks.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      actor: ownBot,
      usersById: new Map([["inviter", makeUser("inviter")], ["own-bot", ownBot]]),
      blockedTargetIds: new Set(),
      acceptedTargetIds: new Set(["inviter"]),
    })
    expect((await validateGroupDmInvitees(fakeDb, "own-bot", ["inviter"])).ok).toBe(true)
  })

  it("A6: guardDmOpen batches relation lookup and hides unaccepted bots as 404 for human callers", async () => {
    const botUser = {
      id: "other-bot",
      name: "OtherBot",
      email: "b@test.local",
      emailVerified: true,
      image: null,
      avatarVersion: 0,
      discriminator: "0001",
      isBot: true,
      ownerUserId: "someone-else",
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }

    mocks.checkFriendshipRelationsBatch.mockResolvedValue({
      actor: null,
      usersById: new Map([["other-bot", botUser]]),
      blockedTargetIds: new Set(),
      acceptedTargetIds: new Set(),
    })

    const humanRes = await guardDmOpen(fakeDb, "alice", "other-bot", { callerKind: "human" })
    expect(humanRes).toEqual({ ok: false, status: 404, error: "user not found", code: "user_not_found" })

    const botRes = await guardDmOpen(fakeDb, "alice-bot", "other-bot", { callerKind: "bot" })
    expect(botRes).toEqual({ ok: false, status: 403, error: "not friends", code: "not_friends" })
    expect(mocks.checkFriendshipRelationsBatch).toHaveBeenCalledTimes(2)
  })

  it("A6: listBotServerChannels collapses 3 servers into 1 batched channel + category wave", async () => {
    mocks.listUserServers.mockResolvedValue([
      { id: "s-1", name: "One", discriminator: "0001" },
      { id: "s-2", name: "Two", discriminator: "0002" },
      { id: "s-3", name: "Three", discriminator: "0003" },
    ])
    mocks.listGroupDms.mockResolvedValue([])
    mocks.listServerChannelsForViewerBatch.mockResolvedValue(
      new Map([
        ["s-1", [{ id: "ch-1", serverId: "s-1", categoryId: null, name: "general", type: "text", position: 0 }]],
        ["s-2", [{ id: "ch-2", serverId: "s-2", categoryId: null, name: "ops", type: "text", position: 0 }]],
        ["s-3", []],
      ]),
    )
    mocks.listCategoriesByServers.mockResolvedValue(new Map())

    const res = await listBotServerChannels(fakeDb, "bot-1")
    expect(res.groups).toHaveLength(2)
    expect(mocks.listServerChannelsForViewerBatch).toHaveBeenCalledTimes(1)
    expect(mocks.listCategoriesByServers).toHaveBeenCalledTimes(1)
    expect(mocks.listChannelsForMember).not.toHaveBeenCalled()
  })

  it("A5: authorizeReaction reuses access channel type (0 getChannelType calls) and hides missing messages", async () => {
    mocks.getMessageById.mockResolvedValueOnce({
      id: "msg-1",
      channelId: "ch-1",
      authorId: "u-2",
      deletedAt: null,
      type: "default",
    })

    const ok = await authorizeReaction(fakeDb, "u-1", "msg-1", "add")
    expect(ok.ok).toBe(true)
    expect(mocks.getChannelType).not.toHaveBeenCalled()

    mocks.getMessageById.mockResolvedValueOnce(null)
    const missing = await authorizeReaction(fakeDb, "u-1", "msg-missing", "read-or-remove")
    expect(missing).toEqual({ ok: false, status: 404, error: "not found" })
  })
})
