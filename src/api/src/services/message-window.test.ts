import { COMMUNITY_RESOURCE_CONTRACT_VERSION, FORUM_ARCHIVE_TAG } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { readCommunityMessageWindow } from "./message-window"

const queryMocks = vi.hoisted(() => ({
  listMessages: vi.fn(),
  listChildChannelsByParentMessageIds: vi.fn(),
  getLatestMessageSeq: vi.fn(),
  listTagsForMessages: vi.fn(),
  getFirstMessageResourcesByChannelIds: vi.fn(),
  listParticipantsForChannels: vi.fn(),
  listByMessageIds: vi.fn(),
  summarizeReactionsByMessageIds: vi.fn(),
  getResourceProfiles: vi.fn(),
}))

vi.mock("@alook/shared/db", () => ({
  withD1Retry: async <T,>(fn: () => Promise<T>) => fn(),
  queries: {
    communityMessage: {
      listMessages: queryMocks.listMessages,
      getLatestMessageSeq: queryMocks.getLatestMessageSeq,
      getFirstMessageResourcesByChannelIds: queryMocks.getFirstMessageResourcesByChannelIds,
    },
    communityChannel: {
      listChildChannelsByParentMessageIds: queryMocks.listChildChannelsByParentMessageIds,
    },
    communityMessageTag: {
      listTagsForMessages: queryMocks.listTagsForMessages,
    },
    communityThread: {
      listParticipantsForChannels: queryMocks.listParticipantsForChannels,
    },
    communityAttachment: {
      listByMessageIds: queryMocks.listByMessageIds,
    },
    communityReaction: {
      summarizeReactionsByMessageIds: queryMocks.summarizeReactionsByMessageIds,
    },
    communityUserProfile: {
      getResourceProfiles: queryMocks.getResourceProfiles,
    },
  },
}))

describe("readCommunityMessageWindow — forum thread archived metadata", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    queryMocks.listByMessageIds.mockResolvedValue([])
    queryMocks.summarizeReactionsByMessageIds.mockResolvedValue({})
    queryMocks.getLatestMessageSeq.mockResolvedValue(2)
    queryMocks.getFirstMessageResourcesByChannelIds.mockResolvedValue([])
    queryMocks.listParticipantsForChannels.mockResolvedValue([])
    queryMocks.getResourceProfiles.mockResolvedValue([
      {
        id: "usr_alice",
        name: "Alice",
        discriminator: "0001",
        avatar: null,
        avatarVersion: 1,
        kind: "human",
        aboutMe: "",
      },
    ])
  })

  it("includes FORUM_ARCHIVE_TAG on thread.tags for archived forum posts (including flag-only) without changing wire schema", async () => {
    queryMocks.listMessages.mockResolvedValue([
      {
        id: "op_archived",
        channelId: "forum_1",
        authorId: "usr_alice",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 1,
        content: "Archived post title",
        type: "default",
        mentionType: null,
        replyToId: null,
        embeds: null,
        seq: 2,
        createdAt: "2026-10-02T00:00:00.000Z",
      },
      {
        id: "op_active",
        channelId: "forum_1",
        authorId: "usr_alice",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 1,
        content: "Active post title",
        type: "default",
        mentionType: null,
        replyToId: null,
        embeds: null,
        seq: 1,
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    ])
    queryMocks.listChildChannelsByParentMessageIds.mockResolvedValue([
      {
        id: "post_active",
        name: "Active post title",
        parentMessageId: "op_active",
        creatorId: "usr_alice",
        createdAt: "2026-10-01T00:00:00.000Z",
        messageCount: 3,
        lastMessageAt: "2026-10-01T01:00:00.000Z",
        archived: 0,
      },
      {
        id: "post_archived",
        name: "Archived post title",
        parentMessageId: "op_archived",
        creatorId: "usr_alice",
        createdAt: "2026-10-02T00:00:00.000Z",
        messageCount: 2,
        lastMessageAt: "2026-10-02T01:00:00.000Z",
        archived: 1,
      },
    ])
    queryMocks.listTagsForMessages.mockResolvedValue([
      { messageId: "op_active", tag: "bug" },
      { messageId: "op_archived", tag: "inbox" },
    ])

    const result = await readCommunityMessageWindow({} as never, {
      viewerId: "usr_viewer",
      target: {
        isDm: false,
        target: { channelId: "forum_1", kind: "forum" },
      } as never,
      window: {
        anchorId: undefined,
        anchorSeq: undefined,
        since: undefined,
        cursor: undefined,
        pageSize: 30,
      },
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const messages = result.page.messages as Array<{
      id: string
      thread?: {
        id: string
        creatorId?: string | null
        createdAt?: string
        archived?: boolean
        tags?: string[]
      }
    }>
    expect(messages.find((m) => m.id === "op_active")?.thread).toMatchObject({
      id: "post_active",
      creatorId: "usr_alice",
      createdAt: "2026-10-01T00:00:00.000Z",
      archived: false,
      tags: ["bug"],
    })
    expect(messages.find((m) => m.id === "op_archived")?.thread).toMatchObject({
      id: "post_archived",
      creatorId: "usr_alice",
      createdAt: "2026-10-02T00:00:00.000Z",
      archived: true,
      tags: ["inbox", FORUM_ARCHIVE_TAG],
    })
  })

  it("exposes optional creatorId, createdAt, and archived on text-channel message threads", async () => {
    queryMocks.listMessages.mockResolvedValue([
      {
        id: "msg_root",
        channelId: "ch_text",
        authorId: "usr_alice",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 1,
        content: "Root text message",
        type: "default",
        mentionType: null,
        replyToId: null,
        embeds: null,
        seq: 1,
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    ])
    queryMocks.listChildChannelsByParentMessageIds.mockResolvedValue([
      {
        id: "th_side",
        name: "Side thread",
        parentMessageId: "msg_root",
        creatorId: "usr_alice",
        createdAt: "2026-10-01T00:05:00.000Z",
        messageCount: 4,
        lastMessageAt: "2026-10-01T00:10:00.000Z",
        archived: 0,
      },
    ])

    const result = await readCommunityMessageWindow({} as never, {
      viewerId: "usr_viewer",
      target: {
        isDm: false,
        target: { channelId: "ch_text", kind: "channel" },
      } as never,
      window: {
        anchorId: undefined,
        anchorSeq: undefined,
        since: undefined,
        cursor: undefined,
        pageSize: 30,
      },
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const messages = result.page.messages as Array<{
      id: string
      thread?: {
        id: string
        creatorId?: string | null
        createdAt?: string
        archived?: boolean
      }
    }>
    expect(messages[0]?.thread).toEqual({
      id: "th_side",
      name: "Side thread",
      messageCount: 4,
      lastReplyAt: "2026-10-01T00:10:00.000Z",
      creatorId: "usr_alice",
      createdAt: "2026-10-01T00:05:00.000Z",
      archived: false,
    })
  })
})
