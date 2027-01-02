import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONVERSATION_ANCHOR_MISSING } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { readCommunityConversationEntry } from "./conversation-entry"

const STAMP = "2026-12-29T00:00:00.000Z"

const ALICE_PROFILE = {
  id: "u_alice",
  name: "Alice",
  discriminator: "0001",
  avatar: null,
  avatarVersion: 1,
  kind: "human" as const,
  aboutMe: "",
}

function makeMessageRow(id: string, seq: number, channelId = "ch_1") {
  return {
    id,
    channelId,
    authorId: "u_alice",
    authorName: "Alice",
    authorImage: null,
    authorAvatarVersion: 1,
    content: `msg ${seq}`,
    type: "default",
    mentionType: null,
    replyToId: null,
    embeds: null,
    seq,
    createdAt: STAMP,
  }
}

function makeTarget(overrides: {
  channelId?: string
  type?: "text" | "forum" | "thread"
  serverId?: string | null
  parentChannelId?: string | null
  parentMessageId?: string | null
  canSend?: boolean
} = {}) {
  const channelId = overrides.channelId ?? "ch_1"
  const type = overrides.type ?? "text"
  return {
    isDm: false,
    target: { channelId, kind: type === "forum" ? "forum" : type === "thread" ? "thread" : "channel" },
    access: {
      surface: "channel" as const,
      canSend: overrides.canSend ?? true,
      ...(overrides.parentChannelId
        ? {
            parentChannel: {
              id: overrides.parentChannelId,
              serverId: "srv_1",
              name: "parent",
              type: "text",
              topic: "",
              position: 0,
              categoryId: null,
              parentChannelId: null,
              parentMessageId: null,
              creatorId: "u_alice",
              createdAt: STAMP,
              lastMessageAt: STAMP,
              messageCount: 1,
              archived: 0,
            },
          }
        : {}),
      channel: {
        id: channelId,
        serverId: overrides.serverId === undefined ? "srv_1" : overrides.serverId,
        name: "general",
        type,
        topic: "",
        position: 0,
        categoryId: null,
        parentChannelId: overrides.parentChannelId ?? null,
        parentMessageId: overrides.parentMessageId ?? null,
        creatorId: "u_alice",
        createdAt: STAMP,
        lastMessageAt: STAMP,
        messageCount: 2,
        archived: 0,
      },
    },
  } as never
}

const DEFAULT_WINDOW = {
  anchorId: undefined,
  anchorSeq: undefined,
  since: undefined,
  cursor: undefined,
  pageSize: 30,
}

describe("readCommunityConversationEntry — fallback & shared window finalization", () => {
  const fallbackDb = {} as Database

  beforeEach(() => {
    vi.spyOn(queries.communityAttachment, "listByMessageIds").mockResolvedValue([])
    vi.spyOn(queries.communityReaction, "summarizeReactionsByMessageIds").mockResolvedValue({})
    vi.spyOn(queries.communityChannel, "listChildChannelsByParentMessageIds").mockResolvedValue([])
    vi.spyOn(queries.communityPin, "listPinnedMessageIds").mockResolvedValue([])
    vi.spyOn(queries.communityUserProfile, "getResourceProfiles").mockResolvedValue([ALICE_PROFILE])
    vi.spyOn(queries.communityMessage, "getFirstPeerMessageAfterSeq").mockResolvedValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("retries with tail window when read pointer anchor is missing and resolves first new boundary message", async () => {
    vi.spyOn(queries.communityReadState, "getChannelReadStateSnapshot").mockResolvedValue({
      readState: { lastReadMessageId: "m_deleted", lastReadAt: STAMP, lastReadSeq: 1 },
      revision: 4,
    } as never)
    vi.spyOn(queries.communityMessage, "getMessageInScope").mockResolvedValue(null)
    vi.spyOn(queries.communityMessage, "listMessages").mockResolvedValue([makeMessageRow("m_2", 2)] as never)
    vi.spyOn(queries.communityMessage, "getLatestMessageSeq").mockResolvedValue(2)
    const boundaryTarget = {
      id: "m_2",
      channelId: "ch_1",
      seq: 2,
      authorId: "u_alice",
    }
    const boundarySpy = vi
      .spyOn(queries.communityMessage, "getFirstPeerMessageAfterSeq")
      .mockResolvedValue(boundaryTarget)

    const res = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: makeTarget(),
      window: DEFAULT_WINDOW,
      preferTail: false,
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.entry.selection).toEqual({ reason: "read_pointer_missing", anchorMessageId: null })
    expect(res.entry.newBoundary).toEqual({ afterSeq: 1, target: boundaryTarget })
    expect(res.entry.readStateRevision).toBe(4)
    expect(boundarySpy).toHaveBeenCalledWith(fallbackDb, {
      channelId: "ch_1",
      viewerId: "u_viewer",
      afterSeq: 1,
      throughSeq: 2,
    })
  })

  it("handles explicit anchorSeq selection, missing explicit anchor 404 details, and newAfterSeq receipt overflow", async () => {
    vi.spyOn(queries.communityReadState, "getChannelReadStateSnapshot").mockResolvedValue({
      readState: { lastReadMessageId: "m_1", lastReadAt: STAMP, lastReadSeq: 1 },
      revision: 2,
    } as never)
    vi.spyOn(queries.communityMessage, "getLatestMessageSeq").mockResolvedValue(2)
    vi.spyOn(queries.communityMessage, "getMessageByChannelAndSeq").mockResolvedValueOnce(undefined as never)

    const missing = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: makeTarget(),
      window: { ...DEFAULT_WINDOW, anchorSeq: 99 },
      preferTail: false,
    })
    expect(missing).toMatchObject({
      ok: false,
      status: 404,
      details: [COMMUNITY_CONVERSATION_ANCHOR_MISSING],
    })

    vi.spyOn(queries.communityMessage, "getMessageByChannelAndSeq").mockResolvedValueOnce({
      id: "m_2",
      createdAt: STAMP,
    } as never)
    vi.spyOn(queries.communityMessage, "listMessagesAround").mockResolvedValueOnce({
      older: [],
      newer: [makeMessageRow("m_2", 2)],
      hasMoreOlder: false,
      hasMoreNewer: false,
    } as never)

    const resolved = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: makeTarget(),
      window: { ...DEFAULT_WINDOW, anchorSeq: 2 },
      preferTail: false,
    })
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.entry.selection).toEqual({ reason: "explicit_anchor", anchorMessageId: "m_2" })
      expect(resolved.entry.newBoundary).toEqual({ afterSeq: 1, target: null })
    }

    vi.spyOn(queries.communityMessage, "listMessages").mockResolvedValueOnce([makeMessageRow("m_2", 2)] as never)
    const overflow = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: makeTarget(),
      window: DEFAULT_WINDOW,
      preferTail: true,
      newAfterSeq: 5,
    })
    expect(overflow).toEqual({
      ok: false,
      status: 400,
      error: "New snapshot exceeds the conversation receipt",
    })
  })

  it("handles non-batch forum feed entry and rejects newAfterSeq exceeding forum receipt", async () => {
    vi.spyOn(queries.communityReadState, "getChannelReadStateSnapshot").mockResolvedValue({
      readState: { lastReadMessageId: null, lastReadAt: null, lastReadSeq: 3 },
      revision: 7,
    } as never)
    vi.spyOn(queries.communityThreadPin, "listPinnedThreadsInParent").mockResolvedValue([])
    vi.spyOn(queries.communityThread, "listForumThreadsByCreatedAt").mockResolvedValue([])
    vi.spyOn(queries.communityMessage, "getMessagesByIdsInScope").mockResolvedValue([])

    const okRes = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: makeTarget({ channelId: "forum_1", type: "forum" }),
      window: DEFAULT_WINDOW,
      preferTail: true,
    })
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.entry.forumFeed?.threads).toEqual([])
      expect(okRes.entry.readStateRevision).toBe(7)
    }

    const overflow = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: makeTarget({ channelId: "forum_1", type: "forum" }),
      window: DEFAULT_WINDOW,
      preferTail: true,
      newAfterSeq: 4,
    })
    expect(overflow).toEqual({
      ok: false,
      status: 400,
      error: "New snapshot exceeds the conversation receipt",
    })
  })

  it("hydrates thread opener and opener profiles on non-batch fallback", async () => {
    vi.spyOn(queries.communityReadState, "getChannelReadStateSnapshot").mockResolvedValue({
      readState: { lastReadMessageId: null, lastReadAt: null, lastReadSeq: 1 },
      revision: 1,
    } as never)
    vi.spyOn(queries.communityMessage, "listMessages").mockResolvedValue([
      makeMessageRow("m_reply", 1, "th_1"),
    ] as never)
    vi.spyOn(queries.communityMessage, "getLatestMessageSeq").mockResolvedValue(1)
    vi.spyOn(queries.communityMessage, "getMessagesByIdsInScope").mockResolvedValue([
      makeMessageRow("m_opener", 1, "ch_parent"),
    ] as never)
    vi.spyOn(queries.communityThreadPin, "getThreadPin").mockResolvedValue(STAMP)

    const res = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: makeTarget({
        channelId: "th_1",
        type: "thread",
        parentChannelId: "ch_parent",
        parentMessageId: "m_opener",
      }),
      window: DEFAULT_WINDOW,
      preferTail: true,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.entry.opener?.id).toBe("m_opener")
    expect(res.entry.channel.pinnedAt).toBe(STAMP)
  })

  it("preserves retried openerReplyRows and clamps batched newBoundaryTarget when batch read_pointer is missing", async () => {
    const batchDb = { select: vi.fn(), batch: vi.fn() } as unknown as Database
    const openerReplyRow = {
      ...makeMessageRow("m_parent_ref", 1, "ch_parent"),
      content: "parent reply context",
    }
    const openerRow = {
      ...makeMessageRow("m_opener", 2, "ch_parent"),
      replyToId: "m_parent_ref",
    }
    vi.spyOn(queries.communityBatchEntryReads, "batchReadEntryCore").mockResolvedValue({
      readState: { lastReadMessageId: "m_deleted", lastReadAt: STAMP, lastReadSeq: 1 },
      revision: 9,
      tailRows: [makeMessageRow("m_2", 2, "th_1")],
      readPointerAnchor: null,
      openerRow,
      openerAttachments: [],
      openerReactionsByMessage: {},
      threadPinnedAt: null,
      pinnedMessageIds: [],
    } as never)
    vi.spyOn(queries.communityBatchReads, "batchLoadMessageContext").mockResolvedValue({
      attachments: [],
      reactionsByMessage: {},
      replyRows: [],
      initialProfiles: [],
    } as never)
    vi.spyOn(queries.communityBatchEntryReads, "batchEnrichEntryMessages").mockResolvedValue({
      attachments: [],
      reactionsByMessage: {},
      replyRows: [],
      childChannels: [],
      latestSeq: 2,
      initialProfiles: [ALICE_PROFILE],
      openerReplyRows: [openerReplyRow],
      newBoundaryTarget: { id: "m_99", channelId: "th_1", seq: 99, authorId: "u_alice" },
    } as never)

    const res = await readCommunityConversationEntry(batchDb, {
      viewerId: "u_viewer",
      target: makeTarget({
        channelId: "th_1",
        type: "thread",
        parentChannelId: "ch_parent",
        parentMessageId: "m_opener",
      }),
      window: DEFAULT_WINDOW,
      preferTail: false,
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.entry.selection).toEqual({ reason: "read_pointer_missing", anchorMessageId: null })
    expect(res.entry.newBoundary).toEqual({ afterSeq: 1, target: null })
    expect(res.entry.opener?.replyTo?.id).toBe("m_parent_ref")
    expect(res.entry.relatedMessages?.some((m) => m.id === "m_parent_ref")).toBe(true)
  })

  it("hydrates entry.peer for DM sidechat threads without querying areFriends on both fallback and batch paths", async () => {
    const dmThreadTarget = {
      isDm: false,
      target: { channelId: "dm_th_1", kind: "thread" as const, dmOtherUserId: "u_alice" },
      access: {
        surface: "channel" as const,
        canSend: undefined,
        parentChannel: {
          id: "dm_root_1",
          serverId: null,
          name: null,
          type: "dm",
          topic: "",
          position: 0,
          categoryId: null,
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "u_viewer",
          createdAt: STAMP,
          lastMessageAt: STAMP,
          messageCount: 1,
          archived: 0,
        },
        channel: {
          id: "dm_th_1",
          serverId: null,
          name: "Side thread",
          type: "thread",
          topic: "",
          position: 0,
          categoryId: null,
          parentChannelId: "dm_root_1",
          parentMessageId: "m_dm_opener",
          creatorId: "u_viewer",
          createdAt: STAMP,
          lastMessageAt: STAMP,
          messageCount: 1,
          archived: 0,
        },
      },
    } as never

    const areFriendsSpy = vi.spyOn(queries.communityFriendship, "areFriends")
    vi.spyOn(queries.communityReadState, "getChannelReadStateSnapshot").mockResolvedValue({
      readState: { lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 },
      revision: 1,
    } as never)
    vi.spyOn(queries.communityMessage, "listMessages").mockResolvedValue([
      makeMessageRow("m_th_1", 1, "dm_th_1"),
    ] as never)
    vi.spyOn(queries.communityMessage, "getLatestMessageSeq").mockResolvedValue(1)
    vi.spyOn(queries.communityMessage, "getMessagesByIdsInScope").mockResolvedValue([
      makeMessageRow("m_dm_opener", 3, "dm_root_1"),
    ] as never)

    const fallbackRes = await readCommunityConversationEntry(fallbackDb, {
      viewerId: "u_viewer",
      target: dmThreadTarget,
      window: DEFAULT_WINDOW,
      preferTail: true,
    })
    expect(fallbackRes.ok).toBe(true)
    if (!fallbackRes.ok) return
    expect(fallbackRes.entry.peer).toMatchObject({ id: "u_alice", name: "Alice", discriminator: "0001" })
    expect(fallbackRes.entry.access.canSend).toBe(true)
    expect(areFriendsSpy).not.toHaveBeenCalled()

    const batchDb = { select: vi.fn(), batch: vi.fn() } as unknown as Database
    vi.spyOn(queries.communityBatchEntryReads, "batchReadEntryCore").mockResolvedValue({
      readState: { lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 },
      revision: 2,
      tailRows: [makeMessageRow("m_th_1", 1, "dm_th_1")],
      readPointerAnchor: null,
      openerRow: makeMessageRow("m_dm_opener", 3, "dm_root_1"),
      openerAttachments: [],
      openerReactionsByMessage: {},
      threadPinnedAt: null,
      pinnedMessageIds: [],
      peerProfile: ALICE_PROFILE,
    } as never)
    vi.spyOn(queries.communityBatchEntryReads, "batchEnrichEntryMessages").mockResolvedValue({
      attachments: [],
      reactionsByMessage: {},
      replyRows: [],
      childChannels: [],
      latestSeq: 1,
      initialProfiles: [ALICE_PROFILE],
      openerReplyRows: [],
      newBoundaryTarget: null,
    } as never)

    const batchRes = await readCommunityConversationEntry(batchDb, {
      viewerId: "u_viewer",
      target: dmThreadTarget,
      window: DEFAULT_WINDOW,
      preferTail: true,
    })
    expect(batchRes.ok).toBe(true)
    if (!batchRes.ok) return
    expect(batchRes.entry.peer).toMatchObject({ id: "u_alice", name: "Alice", discriminator: "0001" })
    expect(areFriendsSpy).not.toHaveBeenCalled()
  })
})
