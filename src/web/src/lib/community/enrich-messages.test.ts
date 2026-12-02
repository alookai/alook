import { BUSINESS_SCHEMA_VERSION } from "@ameyateams/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  listAttachments: vi.fn(),
  listReactions: vi.fn(),
  summarizeReactions: vi.fn(),
  getReplies: vi.fn(),
  listChildren: vi.fn(),
  listForumChildren: vi.fn(),
  listTags: vi.fn(),
  getFirstMessages: vi.fn(),
  listParticipants: vi.fn(),
  hydrateApprovals: vi.fn(),
  hydrateCreation: vi.fn(),
  getLatestSeq: vi.fn(),
}))

vi.mock("@ameyateams/shared", async () => {
  const actual = await vi.importActual<typeof import("@ameyateams/shared")>("@ameyateams/shared")
  return {
    ...actual,
    withD1Retry: (operation: () => unknown) => operation(),
    queries: {
      ...actual.queries,
      communityUserProfile: { ...actual.queries.communityUserProfile, getResourceProfiles: async (_db: unknown, ids: string[]) => ids.map(id => ({ id, name: id, discriminator: "0042", avatar: null, avatarVersion: 0 })) },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        listByMessageIds: (...args: unknown[]) => mocks.listAttachments(...args),
      },
      communityReaction: {
        ...actual.queries.communityReaction,
        listReactionsByMessageIds: (...args: unknown[]) => mocks.listReactions(...args),
        summarizeReactionsByMessageIds: (...args: unknown[]) => mocks.summarizeReactions(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessagesByIdsInScope: (...args: unknown[]) => mocks.getReplies(...args),
        getLatestMessageSeq: (...args: unknown[]) => mocks.getLatestSeq(...args),
        getFirstMessageResourcesByChannelIds: (...args: unknown[]) => mocks.getFirstMessages(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listChildChannels: (...args: unknown[]) => mocks.listChildren(...args),
        listChildChannelsByParentMessageIds: (...args: unknown[]) => mocks.listForumChildren(...args),
      },
      communityMessageTag: {
        ...actual.queries.communityMessageTag,
        listTagsForMessages: (...args: unknown[]) => mocks.listTags(...args),
      },
      communityThread: {
        ...actual.queries.communityThread,
        listParticipantsForChannels: (...args: unknown[]) => mocks.listParticipants(...args),
      },
      communityBotCreation: { hydrateCreationRequestsForDmMessages: (...args: unknown[]) => mocks.hydrateCreation(...args) },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        hydrateApprovalsForDmMessages: (...args: unknown[]) => mocks.hydrateApprovals(...args),
      },
    },
  }
})

import { enrichMessages } from "./enrich-messages"
import { botCreationFixture } from "@/test/bot-creation-fixtures"

describe("enrichMessages attachment projection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listReactions.mockResolvedValue([])
    mocks.summarizeReactions.mockResolvedValue({})
    mocks.listChildren.mockResolvedValue([])
    mocks.listForumChildren.mockResolvedValue([])
    mocks.listTags.mockResolvedValue([])
    mocks.getFirstMessages.mockResolvedValue([])
    mocks.listParticipants.mockResolvedValue([])
    mocks.hydrateApprovals.mockResolvedValue(new Map())
    mocks.hydrateCreation.mockResolvedValue(new Map())
    mocks.getLatestSeq.mockResolvedValue(9)
  })

  it("skips empty DM attachment, reaction, reply and approval hydration while reading latest sequence", async () => {
    const db = {} as never
    expect(await enrichMessages(db, "u1", { channelId: "dm1", isDm: true }, [])).toEqual({ messages: [], relatedMessages: [], profiles: [], latestSeq: 9 })
    expect(mocks.listAttachments).not.toHaveBeenCalled()
    expect(mocks.listReactions).not.toHaveBeenCalled()
    expect(mocks.summarizeReactions).not.toHaveBeenCalled()
    expect(mocks.getReplies).not.toHaveBeenCalled()
    expect(mocks.hydrateApprovals).not.toHaveBeenCalled()
    expect(mocks.listChildren).not.toHaveBeenCalled()
    expect(mocks.getLatestSeq).toHaveBeenCalledWith(db, { channelId: "dm1" })
  })

  it("loads ordinary child indicators for this page only and preserves archived/legacy child projection", async () => {
    mocks.listAttachments.mockResolvedValue([])
    mocks.listForumChildren.mockResolvedValue([{ id: "child", parentMessageId: "m1", type: "text", archived: true, name: "Legacy", messageCount: 2, lastMessageAt: "then" }])
    const row = { id: "m1", channelId: "channel", seq: 1, authorId: "author", authorName: "Author", authorImage: null, content: "body", type: "default", mentionType: null, replyToId: null, embeds: null, createdAt: "now" }
    const result = await enrichMessages({} as never, "viewer", { channelId: "channel" }, [row])
    expect(mocks.listChildren).not.toHaveBeenCalled()
    expect(mocks.listForumChildren).toHaveBeenCalledExactlyOnceWith({}, "channel", ["m1"], null)
    expect(result.messages[0]).toMatchObject({ thread: { id: "child", name: "Legacy", messageCount: 2 } })
  })

  it("hydrates only creation IDs in a mixed DM and does no creation lookup for ordinary/friend messages", async () => {
    mocks.listAttachments.mockResolvedValue([])
    const base = { seq: 1, authorId: "u1", authorName: "Alice", authorImage: null, content: "hello", mentionType: null, replyToId: null, embeds: null, createdAt: "2026-08-13T00:00:00.000Z", channelId: "dm1" }
    const ordinary = [{ ...base, id: "chat", type: "default" }, { ...base, id: "friend", type: "friend_approval" }]
    await enrichMessages({} as never, "u1", { channelId: "dm1", isDm: true }, ordinary)
    expect(mocks.hydrateCreation).not.toHaveBeenCalled()
    const payload = botCreationFixture()
    mocks.hydrateCreation.mockResolvedValue(new Map([["creation", payload]]))
    const result = await enrichMessages({} as never, "u1", { channelId: "dm1", isDm: true }, [...ordinary, { ...base, id: "creation", type: "bot_creation_request" }])
    expect(mocks.hydrateCreation).toHaveBeenCalledExactlyOnceWith({}, ["creation"], "u1")
    expect(result.messages.find(message => message.id === "creation")?.botCreation).toEqual(payload)
    expect(result.messages.find(message => message.id === "chat")?.botCreation).toBeUndefined()
  })

  it("projects a canonical thumbnail beside reply enrichment", async () => {
    mocks.listAttachments.mockResolvedValueOnce([{
      id: "att_1",
      messageId: "m1",
      targetId: "c1",
      filename: "photo.png",
      r2Key: "private-original-key",
      thumbnailR2Key: "private-thumbnail-key",
      contentType: "image/png",
      size: 100,
      width: 640,
      height: 480,
    }])
    mocks.listAttachments.mockResolvedValueOnce([])
    mocks.getReplies.mockResolvedValue([{
      id: "reply_1", seq: 1, createdAt: "2026-08-12T00:00:00.000Z", replyToId: null, clientNonce: null, type: "default", mentionType: null, embeds: null, authorAvatarVersion: 0,
      authorId: "bob",
      authorName: "Bob",
      content: "original",
      channelId: "c1",
    }])

    const result = await enrichMessages(
      {} as never,
      "u1",
      { channelId: "c1" },
      [{
        id: "m1",
        seq: 9,
        authorId: "u1",
        authorName: "Alice",
        authorImage: null,
        content: "reply",
        type: "default",
        mentionType: null,
        replyToId: "reply_1",
        embeds: null,
        createdAt: "2026-08-13T00:00:00.000Z",
        channelId: "c1",
      }],
    )

    expect(result.messages).toEqual([
      expect.objectContaining({
        replyTo: { id: "reply_1", authorId: "bob", authorName: "Bob" },
        attachments: [{
          id: "att_1",
          name: "photo.png",
          url: "/api/community/channels/c1/attachments/att_1",
          contentType: "image/png",
          sizeBytes: 100,
          thumbnailUrl: "/api/community/channels/c1/attachments/att_1/thumbnail",
          width: 640,
          height: 480,
        }],
      }),
    ])
  })

  it("retains full forum previews and canonical versioned avatars for participants", async () => {
    const preview = "Opening preview beyond the former character boundary. ".repeat(8)
    mocks.listAttachments.mockResolvedValue([])
    mocks.getReplies.mockResolvedValue([])
    mocks.listForumChildren.mockResolvedValue([{
      id: "thread-1",
      parentMessageId: "m1",
      name: "Topic",
      messageCount: 2,
      lastMessageAt: "2026-08-13T01:00:00.000Z",
      createdAt: "2026-08-13T00:00:00.000Z",
    }])
    mocks.getFirstMessages.mockResolvedValue([{
      id: "body-1", channelId: "thread-1",
      content: preview,
    }])
    mocks.listParticipants.mockResolvedValue([{
      channelId: "thread-1",
      userId: "u2",
      userName: "Bob",
      userImage: "/api/community/users/u2/avatar",
      userAvatarVersion: 4,
      participantCount: 1,
    }])

    const result = await enrichMessages(
      {} as never,
      "u1",
      { channelId: "forum-1", isForum: true },
      [{
        id: "m1",
        seq: 9,
        authorId: "u1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "topic",
        type: "default",
        mentionType: null,
        replyToId: null,
        embeds: null,
        createdAt: "2026-08-13T00:00:00.000Z",
        channelId: "forum-1",
      }],
    )

    expect(result.messages[0]).toMatchObject({
      thread: {
        id: "thread-1",
        firstMessageId: "body-1",
        participants: [{
          id: "u2",
          avatar: "/api/community/users/u2/avatar?v=4",
          avatarVersion: 4,
        }],
        participantCount: 1,
      },
    })
  })

  it("preserves a null resource avatar for forum participants without an image", async () => {
    mocks.listAttachments.mockResolvedValue([])
    mocks.getReplies.mockResolvedValue([])
    mocks.listForumChildren.mockResolvedValue([{
      id: "thread-1",
      parentMessageId: "m1",
      name: "Topic",
      messageCount: 1,
      lastMessageAt: null,
      createdAt: "2026-08-13T00:00:00.000Z",
    }])
    mocks.getFirstMessages.mockResolvedValue([])
    mocks.listParticipants.mockResolvedValue([{
      channelId: "thread-1",
      userId: "u2",
      userName: "Bob",
      userImage: null,
      userAvatarVersion: 0,
      participantCount: 1,
    }])

    const result = await enrichMessages(
      {} as never,
      "u1",
      { channelId: "forum-1", isForum: true },
      [{
        id: "m1",
        seq: 9,
        authorId: "u1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "topic",
        type: "default",
        mentionType: null,
        replyToId: null,
        embeds: null,
        createdAt: "2026-08-13T00:00:00.000Z",
        channelId: "forum-1",
      }],
    )

    expect(result.messages[0]).toMatchObject({
      thread: {
        participants: [{
          id: "u2",
          avatar: null,
          avatarVersion: 0,
        }],
      },
    })
  })
  it("keeps actual NULL thread facts in the current contract and rejects unknown participant identity", async () => {
    mocks.listAttachments.mockResolvedValue([])
    mocks.listForumChildren.mockResolvedValue([{ id: "thread", parentMessageId: "m1", name: null, messageCount: 0, lastMessageAt: null, createdAt: "now" }])
    mocks.listParticipants.mockResolvedValue([{ channelId: "thread", userId: "peer", userName: "Peer", userImage: null, userAvatarVersion: 4, participantCount: 1 }])
    const row = { id: "m1", channelId: "forum", seq: 1, authorId: "author", authorName: "Author", authorImage: null, authorAvatarVersion: 2, content: "body", type: "default", mentionType: null, replyToId: null, embeds: null, createdAt: "now" }
    const result = await enrichMessages({} as never, "viewer", { channelId: "forum", isForum: true, contract: BUSINESS_SCHEMA_VERSION }, [row])
    expect(result.messages[0]).toMatchObject({ authorAvatar: null, thread: { name: null, messageCount: 0, lastReplyAt: null, participants: [{ id: "peer", name: "Peer", avatar: null, avatarVersion: 4 }] } })
    mocks.listParticipants.mockResolvedValue([{ channelId: "thread", userId: "peer", userName: null, userImage: null, userAvatarVersion: 4 }])
    await expect(enrichMessages({} as never, "viewer", { channelId: "forum", isForum: true, contract: BUSINESS_SCHEMA_VERSION }, [row])).rejects.toThrow()
  })

})
