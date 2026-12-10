import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { describe, it, expect, vi, beforeEach } from "vitest"

const mockWaitUntil = vi.fn()
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: {}, ctx: { waitUntil: mockWaitUntil } }) }))

const mockCreateMessage = vi.fn()
const mockGetMessage = vi.fn()
const mockGetMessageByAuthorAndNonce = vi.fn()
const mockGetMessageInScope = vi.fn()
const mockHardDeleteMessage = vi.fn()
const mockListByMessageIds = vi.fn()
const mockListMembers = vi.fn()
const mockFindServerMembersByHandles = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockGetThreadChannelByParentMessage = vi.fn()
const mockGetChannel = vi.fn()
const mockIsChannelPrivate = vi.fn(() => false)
const mockGetPrivateChannelAudienceUserIds = vi.fn(() => [] as string[])
const mockFilterChannelVisibleUserIds = vi.fn(async (_db: unknown, _channelId: string, ids: string[]) => new Set(ids))
const mockCreateChannelMember = vi.fn()
const firstAgentReplyStatement = { kind: "first-agent-reply-statement" }
const mockRecordFirstAgentReplyPersistedStatement = vi.fn(() => firstAgentReplyStatement)

const mockLogError = vi.fn()
const mockLogWarn = vi.fn()
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: (...a: unknown[]) => mockLogWarn(...a),
      debug: vi.fn(),
      error: (...a: unknown[]) => mockLogError(...a),
    }),
    queries: {
      communityMessage: {
        isMessageAttachmentConflict: actual.queries.communityMessage.isMessageAttachmentConflict,
        createMessage: (...a: unknown[]) => mockCreateMessage(...a),
        getMessage: (...a: unknown[]) => mockGetMessage(...a),
        getMessageByAuthorAndNonce: (...a: unknown[]) => mockGetMessageByAuthorAndNonce(...a),
        getMessageInScope: (...a: unknown[]) => mockGetMessageInScope(...a),
        hardDeleteMessage: (...a: unknown[]) => mockHardDeleteMessage(...a),
      },
      communityAttachment: {
        listByMessageIds: (...a: unknown[]) => mockListByMessageIds(...a),
      },
      communityMember: {
        listMembers: (...a: unknown[]) => mockListMembers(...a),
        findServerMembersByHandles: (...a: unknown[]) => mockFindServerMembersByHandles(...a),
        listMemberUserIds: (...a: unknown[]) => mockListMemberUserIds(...a),
      },
      communityChannel: {
        getThreadChannelByParentMessage: (...args: unknown[]) => mockGetThreadChannelByParentMessage(...args),
        getChannel: (...a: unknown[]) => mockGetChannel(...a),
        isChannelPrivate: (...a: unknown[]) => mockIsChannelPrivate(...a),
        getChannelScopeDescriptor: async (db: unknown, channelId: string) => {
          const isPrivate = await mockIsChannelPrivate(db, channelId)
          return {
            id: channelId,
            type: "text",
            serverId: "s1",
            categoryId: null,
            parentChannelId: null,
            creatorId: null,
            anchorId: channelId,
            anchorCreatorId: null,
            isPrivate: Boolean(isPrivate),
            anchorBotAccessPolicy: "all" as const,
          }
        },
        getPrivateChannelAudienceUserIds: (...a: unknown[]) => mockGetPrivateChannelAudienceUserIds(...a),
        filterChannelVisibleUserIds: (...a: unknown[]) => mockFilterChannelVisibleUserIds(...a),
        createChannelMember: (...a: unknown[]) => mockCreateChannelMember(...a),
      },
      communityFunnelAnalytics: {
        recordFirstAgentReplyPersistedStatement: (...a: unknown[]) => mockRecordFirstAgentReplyPersistedStatement(...a),
      },
    },
  }
})

const mockDispatchCommittedMessage = vi.fn(async () => {})
vi.mock("./message-dispatcher.server", () => ({
  dispatchCommittedMessage: (...a: unknown[]) => mockDispatchCommittedMessage(...a),
}))

const mockFanOutToChannel = vi.fn(async () => {})
const mockBroadcastToUserSafe = vi.fn(async () => {})
vi.mock("./fanout.server", () => ({
  fanOutToChannel: (...a: unknown[]) => mockFanOutToChannel(...a),
  broadcastToUserSafe: (...a: unknown[]) => mockBroadcastToUserSafe(...a),
}))


import { createCommunityMessage, getCommunityMessageReplay } from "./message-handler.server"

function messageRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "msg_1",
    authorId: "author_1",
    content: "hello",
    type: "default",
    mentionType: null,
    replyToId: null,
    embeds: null,
    flags: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    channelId: "c1",
    dmConversationId: null,
    seq: 7,
    authorName: "Author",
    authorEmail: "a@x.com",
    authorImage: null,
    ...overrides,
  }
}

describe("createCommunityMessage — replyToId write-path scope validation (dangling-reply / #204 bot=user)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
  })

  // The reply target the client asked to answer, living in the SAME channel.
  const inScopeReply = {
    id: "reply_1",
    authorId: "author_2",
    authorName: "Other",
    content: "the parent",
    channelId: "c1",
  }

  it("in-scope replyToId: persists it, and resolves the target with a SINGLE getMessageInScope lookup (no re-query for the preview)", async () => {
    mockGetMessageInScope.mockResolvedValue(inScopeReply)
    mockGetMessage.mockResolvedValue(messageRow({ replyToId: "reply_1" }))

    const result = await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "answering", replyToId: "reply_1" },
    })

    expect(result.ok).toBe(true)
    // replyToId reaches the insert unchanged.
    expect(mockCreateMessage).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ replyToId: "reply_1" }),
    )
    // The write-path validation replaces the preview's fetch — not one each.
    expect(mockGetMessageInScope).toHaveBeenCalledTimes(1)
    expect(mockGetMessageInScope).toHaveBeenCalledWith({}, "reply_1", { channelId: "c1" })
    expect(mockLogWarn).not.toHaveBeenCalled()
  })

  it("out-of-scope replyToId: DROPPED (message stored with replyToId undefined), warn-logged, NOT rejected", async () => {
    // Target message isn't in this channel's scope → getMessageInScope returns null.
    mockGetMessageInScope.mockResolvedValue(null)
    mockGetMessage.mockResolvedValue(messageRow({ replyToId: null }))

    const result = await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "answering across channels", replyToId: "reply_in_other_channel" },
    })

    // Lenient: the send SUCCEEDS, just as a plain message.
    expect(result.ok).toBe(true)
    // The dangling id never reaches the DB — insert carries undefined.
    expect(mockCreateMessage).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ replyToId: undefined }),
    )
    // Flagged as a likely client bug.
    expect(mockLogWarn).toHaveBeenCalledWith(
      "reply_to_out_of_scope_dropped",
      expect.objectContaining({
        authorId: "author_1",
        channelId: "c1",
        replyToId: "reply_in_other_channel",
      }),
    )
  })

  it("private source channel the author can't see is indistinguishable from missing (getMessageInScope null → same drop, no leak)", async () => {
    // getMessageInScope is `WHERE id=? AND channelId=?`; a private channel the
    // author isn't in resolves to null exactly like a nonexistent id — the
    // handler can't and doesn't branch on which, so neither content nor the
    // channel's existence leaks.
    mockGetMessageInScope.mockResolvedValue(null)
    mockGetMessage.mockResolvedValue(messageRow({ replyToId: null }))

    const result = await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "peeking", replyToId: "msg_in_private_channel" },
    })

    expect(result.ok).toBe(true)
    expect(mockCreateMessage).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ replyToId: undefined }),
    )
  })

  it("bot author (source cli) hits the SAME drop — the send codepath is shared, so bots can't POST a dangling reply either (#204)", async () => {
    mockGetMessageInScope.mockResolvedValue(null)
    mockGetMessage.mockResolvedValue(messageRow({ replyToId: null }))

    const result = await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "bot cross-scope reply", replyToId: "reply_elsewhere" },
      source: "cli",
    })

    expect(result.ok).toBe(true)
    expect(mockCreateMessage).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ replyToId: undefined }),
    )
    expect(mockLogWarn).toHaveBeenCalledWith(
      "reply_to_out_of_scope_dropped",
      expect.objectContaining({ source: "cli", replyToId: "reply_elsewhere" }),
    )
  })

  it("no replyToId: no scope lookup at all (unchanged fast path)", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ replyToId: null }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "no reply here" },
    })

    expect(mockGetMessageInScope).not.toHaveBeenCalled()
  })
})

describe("createCommunityMessage — CAS race", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("expectedSeq mismatch (createMessage returns null) → { ok: false, status: 409, error: 'seq_conflict' }, no side effects", async () => {
    mockCreateMessage.mockResolvedValue(null)

    const result = await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hello" },
      source: "cli",
      expectedSeq: 19,
    })

    expect(result).toEqual({ ok: false, status: 409, error: "seq_conflict" })
    // Lost the race — none of the downstream pipeline steps should fire.
    expect(mockGetMessage).not.toHaveBeenCalled()
    expect(mockDispatchCommittedMessage).not.toHaveBeenCalled()
  })

  it("passes expectedSeq through to createMessage when provided", async () => {
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    mockGetMessage.mockResolvedValue(messageRow())

    await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hello" },
      source: "cli",
      expectedSeq: 19,
    })

    expect(mockCreateMessage).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ expectedSeq: 19 }),
    )
  })

  it("omits expectedSeq entirely from the createMessage call when not provided (regression — web/human sends unaffected)", async () => {
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    mockGetMessage.mockResolvedValue(messageRow())

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hello" },
    })

    const callArgs = mockCreateMessage.mock.calls[0]![1]
    expect("expectedSeq" in callArgs).toBe(false)
  })
})

describe("createCommunityMessage — committed delivery handoff", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("returns reserved attachment dimensions but hands only committed identity to the dispatcher", async () => {
    // Reserve-by-id (route/disc step 2b): dimensions are written onto the
    // pending row at UPLOAD (single source) and reach the broadcast when the
    // reserved rows are re-read via listByMessageIds after the reserve. There is
    // no url-carried body path anymore — the caller passes attachmentIds.
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    mockListByMessageIds.mockResolvedValue([
      {
        id: "att_1",
        messageId: "msg_1",
        targetId: "c1",
        filename: "photo.png",
        r2Key: "channel/c1/uuid/photo.png",
        thumbnailR2Key: "channel/c1/uuid/photo.png.thumbnail.jpg",
        contentType: "image/png",
        size: 1000,
        width: 1920,
        height: 1080,
        position: 0,
      },
    ])
    mockGetMessage.mockResolvedValue(messageRow())

    const result = await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hello" },
      attachmentIds: ["att_1"],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.attachments).toEqual([
      expect.objectContaining({
        width: 1920,
        height: 1080,
        thumbnailUrl: "/api/community/channels/c1/attachments/att_1/thumbnail",
      }),
    ])
    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith({}, "msg_1", {})
  })

  it("does not pass server, parent, audience, or policy through the handler", async () => {
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    mockGetMessage.mockResolvedValue(messageRow())

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: {
        kind: "thread",
        channelId: "post_1",
        serverId: "srv_1",
        parentChannelId: "forum_1",
      },
      body: { content: "reply" },
    })

    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith({}, "msg_1", {}, { attachments: [] })
  })

  it("broadcasts the human author watermark as one bounded revision hint", async () => {
    mockCreateMessage.mockResolvedValue({
      id: "msg_1",
      readStateRevision: 12,
    })
    mockGetMessage.mockResolvedValue(messageRow())

    await createCommunityMessage({
      db: {} as never,
      authorId: "author_1",
      authorKind: "human",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "human send" },
    })

    expect(mockCreateMessage).toHaveBeenCalledWith({}, expect.objectContaining({
      authorId: "author_1",
      authorKind: "human",
    }))
    await vi.waitFor(() => expect(mockBroadcastToUserSafe).toHaveBeenCalledWith("author_1", {
      type: "community:read_state.advanced",
      revision: 12,
      inboxChanged: true,
    }))
  })

  it("routes a human forum opener through the ordinary author read-state ownership", async () => {
    mockCreateMessage.mockResolvedValue({ id: "msg_forum", readStateRevision: 13 })
    mockGetMessage.mockResolvedValue(messageRow({ id: "msg_forum", channelId: "forum_1" }))

    await createCommunityMessage({
      db: {} as never,
      authorId: "author_1",
      authorKind: "human",
      target: { kind: "forum", channelId: "forum_1", serverId: "srv_1" },
      body: { content: "new forum opener" },
    })

    expect(mockCreateMessage).toHaveBeenCalledWith({}, expect.objectContaining({
      authorId: "author_1",
      authorKind: "human",
      channelId: "forum_1",
    }))
  })
})

describe("createCommunityMessage — @Name#0042 mention disambiguation", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    const members = [
      { userId: "author_1", userName: "Author", discriminator: "1111" },
      { userId: "alex_1", userName: "Alex", discriminator: "0001" },
      { userId: "alex_2", userName: "Alex", discriminator: "0002" },
    ]
    mockListMembers.mockResolvedValue(members)
    mockFindServerMembersByHandles.mockImplementation(
      async (_db: unknown, _serverId: string, handles: Array<{ name: string; discriminator: string }>) => {
        const wanted = new Set(handles.map((h) => `${h.name.toLowerCase()}#${h.discriminator}`))
        return members.filter((m) => wanted.has(`${m.userName.toLowerCase()}#${m.discriminator}`))
      },
    )
  })

  it.each([
    "𠮷@Alex#0001", "@Alex#0001𠀀", "\\@Alex#0001", "&#64;Alex#0001",
    "`@Alex#0001`", "```\n@Alex#0001\n```", "```\n@Alex#0001",
    "[@Alex#0001](https://example.com)", "[label](https://example.com/@Alex#0001)",
  ])("excludes protected/literal member tokens from committed targets: %s", async (content) => {
    mockGetMessage.mockResolvedValue(messageRow({ content }))
    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content },
    })
    const committed = mockCreateMessage.mock.calls.at(-1)?.[1]
    expect(committed.content).toBe(content)
    expect(committed.mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual([])
  })

  it("disambiguates two same-named members via the @Name#0042 handle in the message body", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Alex#0002, over here" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hey @Alex#0002, over here" },
    })

    expect(mockFindServerMembersByHandles).toHaveBeenCalledWith({}, "srv_1", [
      { name: "Alex", discriminator: "0002" },
    ])
    expect(mockListMembers).not.toHaveBeenCalled()
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual(["alex_2"].map((userId) => ({ userId, kind: "mention" })))
  })

  it("passes each member's discriminator through as a mention candidate", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Alex#0001" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hey @Alex#0001" },
    })

    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual(["alex_1"].map((userId) => ({ userId, kind: "mention" })))
  })
})

describe("createCommunityMessage — private-channel mention scoping (no auto-add)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    const members = [
      { userId: "author_1", userName: "Author", discriminator: "1111" },
      { userId: "bob_1", userName: "Bob", discriminator: "0001" },
      { userId: "cara_1", userName: "Cara", discriminator: "0002" },
    ]
    mockListMembers.mockResolvedValue(members)
    mockFindServerMembersByHandles.mockImplementation(
      async (_db: unknown, _serverId: string, handles: Array<{ name: string; discriminator: string }>) => {
        const wanted = new Set(handles.map((h) => `${h.name.toLowerCase()}#${h.discriminator}`))
        return members.filter((m) => wanted.has(`${m.userName.toLowerCase()}#${m.discriminator}`))
      },
    )
    mockIsChannelPrivate.mockResolvedValue(true)
    // Audience = author + Cara. Bob is a server member but NOT in the channel.
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue(["author_1", "cara_1"])
  })

  it("does not enroll a protected mention, but a genuine sibling still enrolls", async () => {
    const content = "`@Bob#0001` [@Cara#0002](https://example.com) \\@Cara#0002 @Cara#0002"
    mockGetMessage.mockResolvedValue(messageRow({ content, channelId: "t1" }))
    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "t1", parentChannelId: "c1", serverId: "srv_1" },
      body: { content },
    })
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].participants).toEqual([
      { userId: "author_1", source: "spoke" }, { userId: "cara_1", source: "mention" },
    ])
  })

  it("preserves an explicit API broadcast without a body token and clamps its audience", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "API broadcast", mentionType: "everyone" }))
    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "API broadcast", mentionType: "everyone" },
    })
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual([
      { userId: "cara_1", kind: "mention" },
    ])
  })

  it("drops an @mention of a non-member: no auto-add, no CHANNEL_MEMBER_ADD, no mention row", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Bob" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hey @Bob" },
    })

    // Channel roster is NOT expanded by a mention.
    expect(mockCreateChannelMember).not.toHaveBeenCalled()
  })

  it("keeps an @mention of an existing channel member", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Cara#0002" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hey @Cara#0002" },
    })

    expect(mockCreateChannelMember).not.toHaveBeenCalled()
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual(["cara_1"].map((userId) => ({ userId, kind: "mention" })))
  })

  it("@everyone is clamped to the audience (author excluded → only Cara)", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "@everyone hi", mentionType: "everyone" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "@everyone hi", mentionType: "everyone" },
    })

    expect(mockCreateChannelMember).not.toHaveBeenCalled()
    // Bob (non-member) not notified; only the in-audience Cara.
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual(["cara_1"].map((userId) => ({ userId, kind: "mention" })))
  })

  it("thread: author joins as 'spoke'; a non-audience mention is dropped (no channel auto-add)", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Bob", channelId: "t1" }))
    mockCreateMessage.mockResolvedValueOnce({ id: "msg_1", joinedParticipantUserIds: ["author_1"] })

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "t1", parentChannelId: "c1", serverId: "srv_1" },
      body: { content: "hey @Bob" },
    })

    // Author joins the thread's notify set by speaking (bulk insert; Bob is
    // outside the parent audience so he's not in the rows).
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].participants).toEqual([
      { userId: "author_1", source: "spoke" },
    ])
    // Bob is outside the (private) parent audience → dropped, no mention row,
    // and NEVER auto-added to the channel roster.
    expect(mockCreateChannelMember).not.toHaveBeenCalled()
    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith({}, "msg_1", {
      joinedParticipantUserIds: ["author_1"],
    }, { attachments: [] })
  })

  it("thread: an in-audience @mention joins as a participant + gets a mention row", async () => {
    // Cara is in the parent audience; add her to it.
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue(["author_1", "cara_1"])
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Cara#0002", channelId: "t1" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "t1", parentChannelId: "c1", serverId: "srv_1" },
      body: { content: "hey @Cara#0002" },
    })

    // Bulk insert: author (spoke) + Cara (mention).
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].participants).toEqual([
      { userId: "author_1", source: "spoke" },
      { userId: "cara_1", source: "mention" },
    ])
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual(["cara_1"].map((userId) => ({ userId, kind: "mention" })))
    // Thread participation is NOT a channel roster row.
    expect(mockCreateChannelMember).not.toHaveBeenCalled()
  })

  it("thread: @everyone notifies the audience but only the author is enrolled as a participant", async () => {
    // Audience = author + Cara; @everyone should ping Cara once but NOT
    // subscribe her permanently to the thread (only speaking / an explicit
    // @mention enrolls a participant).
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue(["author_1", "cara_1"])
    mockGetMessage.mockResolvedValue(messageRow({ content: "@everyone heads up", channelId: "t1", mentionType: "everyone" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "t1", parentChannelId: "c1", serverId: "srv_1" },
      body: { content: "@everyone heads up", mentionType: "everyone" },
    })

    // Only the author joins the notify set — the mass mention does NOT enroll Cara.
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].participants).toEqual([
      { userId: "author_1", source: "spoke" },
    ])
    // Cara is still notified once by the @everyone (a mention row is written).
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual(["cara_1"].map((userId) => ({ userId, kind: "mention" })))
  })

  it("thread: a direct REPLY under @everyone still enrolls the replied-to user", async () => {
    // Regression guard: @everyone catches Cara into mentionTargets, and the
    // 'mention beats reply' dedup strips her from replyTargets. She must still
    // be enrolled as a participant because the author directly replied to her.
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue(["author_1", "cara_1"])
    mockGetMessageInScope.mockResolvedValue({
      id: "parent_msg", authorId: "cara_1", authorName: "Cara", content: "prior",
    })
    mockGetMessage.mockResolvedValue(
      messageRow({ content: "@everyone see above", channelId: "t1", mentionType: "everyone", replyToId: "parent_msg" }),
    )

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "t1", parentChannelId: "c1", serverId: "srv_1" },
      body: { content: "@everyone see above", mentionType: "everyone", replyToId: "parent_msg" },
    })

    // Author (spoke) + Cara (enrolled via the reply, despite @everyone dedup).
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].participants).toEqual([
      { userId: "author_1", source: "spoke" },
      { userId: "cara_1", source: "mention" },
    ])
  })

  it("thread first reply: author joins as 'spoke' (notify-scoped)", async () => {
    // A thread's first reply (a post's old "body message") enrolls
    // participants — a message notifies only its participants, not the
    // whole server/roster.
    mockGetMessage.mockResolvedValue(messageRow({ content: "first reply", channelId: "p1" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "p1", parentChannelId: "forum_1", serverId: "srv_1" },
      body: { content: "first reply" },
    })

    expect(mockCreateMessage.mock.calls.at(-1)?.[1].participants).toEqual([
      { userId: "author_1", source: "spoke" },
    ])
    expect(mockCreateChannelMember).not.toHaveBeenCalled()
  })

  it("thread under a forum: an in-audience @mention enrolls as a participant", async () => {
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue(["author_1", "cara_1"])
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Cara#0002", channelId: "p1" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "p1", parentChannelId: "forum_1", serverId: "srv_1" },
      body: { content: "hey @Cara#0002" },
    })

    expect(mockCreateMessage.mock.calls.at(-1)?.[1].participants).toEqual([
      { userId: "author_1", source: "spoke" },
      { userId: "cara_1", source: "mention" },
    ])
  })

  it("public channel: mention of any server member is kept, no roster row", async () => {
    mockIsChannelPrivate.mockResolvedValue(false)
    mockGetMessage.mockResolvedValue(messageRow({ content: "hey @Bob#0001" }))

    await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hey @Bob#0001" },
    })

    expect(mockCreateChannelMember).not.toHaveBeenCalled()
    expect(mockCreateMessage.mock.calls.at(-1)?.[1].mentions.filter((row: { kind: string }) => row.kind === "mention")).toEqual(["bob_1"].map((userId) => ({ userId, kind: "mention" })))
  })

  it("does not await a pending dispatcher on the normal delivery path", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "hello" }))
    mockDispatchCommittedMessage.mockReturnValueOnce(new Promise<void>(() => {}))

    const result = await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hello" },
    })

    expect(result.ok).toBe(true)
    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith({}, "msg_1", {}, { attachments: [] })
  })

  it("starts dispatch only when a deferred broadcast thunk is invoked", async () => {
    mockGetMessage.mockResolvedValue(messageRow({ content: "hello" }))

    const result = await createCommunityMessage({
      authorKind: "human" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hello" },
      deferBroadcast: true,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(mockDispatchCommittedMessage).not.toHaveBeenCalled()
    await expect(result.broadcast?.()).resolves.toBeUndefined()
    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith({}, "msg_1", {}, { attachments: [] })
  })
})

describe("createCommunityMessage — attachment reservation-first flow (agent path)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetMessage.mockResolvedValue(messageRow())
    mockListByMessageIds.mockResolvedValue([])
  })

  const replayAttachment = {
    id: "att_thumbnail",
    messageId: "msg_replay",
    targetId: "c1",
    filename: "photo.png",
    r2Key: "private-original-key",
    thumbnailR2Key: "private-thumbnail-key",
    contentType: "image/png",
    size: 100,
    width: 640,
    height: 480,
    position: 0,
  }

  it("hydrates thumbnail URLs for a same-nonce precheck replay", async () => {
    mockGetMessageByAuthorAndNonce.mockResolvedValue(
      messageRow({ id: "msg_replay", clientNonce: "nonce_replay" }),
    )
    mockListByMessageIds.mockResolvedValue([replayAttachment])

    const replay = await getCommunityMessageReplay({
      db: {} as never,
      authorId: "author_1",
      channelId: "c1",
      clientNonce: "nonce_replay",
    })

    expect(replay?.attachments).toEqual([
      expect.objectContaining({
        id: "att_thumbnail",
        url: "/api/community/channels/c1/attachments/att_thumbnail",
        thumbnailUrl: "/api/community/channels/c1/attachments/att_thumbnail/thumbnail",
      }),
    ])
  })

  it("hydrates thumbnail URLs when an insert-race recovers the committed nonce", async () => {
    mockGetMessageByAuthorAndNonce
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(messageRow({ id: "msg_replay", clientNonce: "nonce_race" }))
    mockCreateMessage.mockRejectedValue(
      Object.assign(new Error("UNIQUE constraint failed"), {
        code: "SQLITE_CONSTRAINT_UNIQUE",
      }),
    )
    mockListByMessageIds.mockResolvedValue([replayAttachment])

    const replay = await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "retry after unknown commit" },
      clientNonce: "nonce_race",
    })

    expect(replay).toEqual(expect.objectContaining({
      ok: true,
      deduped: true,
      attachments: [expect.objectContaining({
        thumbnailUrl: "/api/community/channels/c1/attachments/att_thumbnail/thumbnail",
      })],
    }))
  })

  it("atomic attachment eligibility failure returns 400 without compensation or dispatch", async () => {
    mockCreateMessage.mockRejectedValue(new Error("NOT NULL constraint failed: community_message.content"))
    const res = await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never, authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hi" }, attachmentIds: ["att_1", "att_2"],
    })
    expect(res).toEqual({ ok: false, status: 400, error: "attachment not found or not attachable to this target" })
    expect(mockCreateMessage).toHaveBeenCalledWith({}, expect.objectContaining({ attachmentIds: ["att_1", "att_2"] }))
    expect(mockHardDeleteMessage).not.toHaveBeenCalled()
    expect(mockDispatchCommittedMessage).not.toHaveBeenCalled()
  })

  it("thrown insertMessageRow error → nothing reserved yet, no unreserve, re-throw", async () => {
    mockCreateMessage.mockRejectedValue(new Error("d1_transient"))

    await expect(
      createCommunityMessage({
      authorKind: "bot" as const,
        db: {} as never,
        authorId: "author_1",
        target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
        body: { content: "hi" },
        attachmentIds: ["att_1", "att_2"],
      }),
    ).rejects.toThrow("d1_transient")

    expect(mockHardDeleteMessage).not.toHaveBeenCalled()
  })

  it("expectedSeq CAS-null → no reserve, no unreserve, no hardDelete, returns seq_conflict", async () => {
    mockCreateMessage.mockResolvedValue(null) // CAS-null (returned, not thrown)

    const res = await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hi" },
      attachmentIds: ["att_1"],
      expectedSeq: 5,
    })

    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.status).toBe(409)
    expect(res.error).toBe("seq_conflict")
    expect(mockHardDeleteMessage).not.toHaveBeenCalled()
  })

  it("attachment-only bot send (empty text) is NOT rejected by the empty-body guard", async () => {
    mockCreateMessage.mockResolvedValue({ id: "msg_preminted" })
    mockListByMessageIds.mockResolvedValue([
      {
        id: "att_1",
        filename: "photo.png",
        r2Key: "channel/c1/uuid/photo.png",
        contentType: "image/png",
        size: 100,
        width: null,
        height: null,
        messageId: "msg_preminted",
        position: 0,
      },
    ])

    const res = await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "" }, // <- attachment-only send
      attachmentIds: ["att_1"],
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(mockCreateMessage).toHaveBeenCalledTimes(1)
  })

  it("happy path — reserved rows are projected as CreatedAttachment via listByMessageIds", async () => {
    mockCreateMessage.mockResolvedValue({ id: "msg_preminted" })
    mockListByMessageIds.mockResolvedValue([
      {
        id: "att_1",
        filename: "photo.png",
        targetId: "c1",
        r2Key: "channel/c1/uuid/photo.png",
        thumbnailR2Key: "channel/c1/uuid/photo.png.thumbnail.jpg",
        contentType: "image/png",
        size: 100,
        width: null,
        height: null,
        messageId: "msg_preminted",
        position: 0,
      },
    ])

    const res = await createCommunityMessage({
      authorKind: "bot" as const,
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hi" },
      attachmentIds: ["att_1"],
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.attachments).toEqual([
      expect.objectContaining({
        id: "att_1",
        filename: "photo.png",
        // id-addressed render URL (attachments fold) — served by the canonical
        // channels/{targetId}/attachments/{attachmentId} door.
        url: "/api/community/channels/c1/attachments/att_1",
        thumbnailUrl: "/api/community/channels/c1/attachments/att_1/thumbnail",
      }),
    ])
  })
})

describe("post-commit notification registration", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateMessage.mockResolvedValue({ id: "msg_1", createdThread: { id: "child", name: "post", createdAt: "2026-01-01" } })
    mockGetMessage.mockResolvedValue(messageRow())
    mockListByMessageIds.mockResolvedValue([])
    mockDispatchCommittedMessage.mockResolvedValue(undefined)
    mockGetThreadChannelByParentMessage.mockResolvedValue(channelResourceFixture({ id: "child", serverId: "s1", type: "thread", parentChannelId: "c1", parentMessageId: "msg_1", name: "post", createdAt: "2026-01-01" }))
  })

  const params = {
    authorKind: "human" as const,
    db: {} as never,
    authorId: "author_1",
    target: { kind: "channel" as const, channelId: "c1", serverId: "s1" },
    body: { content: "hello" },
  }

  it.each(["attachments", "message"])("starts delivery and child resource lookup before failed %s projection, then completes the full child notice", async (projection) => {
    let releaseChild!: (value: unknown) => void
    mockGetThreadChannelByParentMessage.mockImplementationOnce(() => new Promise(resolve => { releaseChild = resolve }))
    const fail = async () => {
      expect(mockDispatchCommittedMessage).toHaveBeenCalledOnce()
      expect(mockGetThreadChannelByParentMessage).toHaveBeenCalledExactlyOnceWith(expect.anything(), "c1", "msg_1")
      expect(mockFanOutToChannel).not.toHaveBeenCalled()
      throw new Error("projection unavailable")
    }
    if (projection === "attachments") mockListByMessageIds.mockImplementationOnce(fail)
    else mockGetMessage.mockImplementationOnce(fail)
    await expect(createCommunityMessage({ ...params, attachmentIds: ["att_1"] })).rejects.toThrow("projection unavailable")
    expect(mockHardDeleteMessage).not.toHaveBeenCalled()
    const channel = channelResourceFixture({ id: "child", serverId: "s1", type: "thread", parentChannelId: "c1", parentMessageId: "msg_1", name: "post", createdAt: "2026-01-01" })
    releaseChild(channel)
    await vi.waitFor(() => expect(mockFanOutToChannel).toHaveBeenCalledExactlyOnceWith("c1", { type: "community:channel.child_create", parentChannelId: "c1", parentMessageId: "msg_1", channel }))
  })

  it("surfaces a missing response projection after registering notifications without deleting committed data", async () => {
    mockGetMessage.mockResolvedValueOnce(null)
    await expect(createCommunityMessage(params)).rejects.toThrow("message not found after insert")
    expect(mockDispatchCommittedMessage).toHaveBeenCalledOnce()
    expect(mockFanOutToChannel).toHaveBeenCalledOnce()
    expect(mockHardDeleteMessage).not.toHaveBeenCalled()
  })

  it("returns the committed response while delivery is pending", async () => {
    let resolve!: () => void
    const pending = new Promise<void>((done) => { resolve = done })
    mockDispatchCommittedMessage.mockReturnValueOnce(pending)
    try {
      const result = await createCommunityMessage(params)
      expect(result.ok).toBe(true)
      expect(mockDispatchCommittedMessage).toHaveBeenCalledOnce()
    } finally {
      resolve()
    }
  })
})

describe("first Agent reply funnel boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    mockGetMessage.mockResolvedValue(messageRow({ authorId: "bot_1" }))
    mockListByMessageIds.mockResolvedValue([])
  })

  it.each([
    [{ kind: "dm", channelId: "dm_1", otherUserId: "human_1" }, "dm"],
    [{ kind: "channel", channelId: "channel_1", serverId: "server_1" }, "channel"],
    [{ kind: "thread", channelId: "thread_1", parentChannelId: "forum_1", serverId: "server_1" }, "thread"],
    [{ kind: "forum", channelId: "forum_1", serverId: "server_1" }, "thread"],
  ] as const)("records a fresh CLI reply for %s", async (target, conversationType) => {
    await expect(createCommunityMessage({
      db: {} as never,
      authorId: "bot_1",
      authorKind: "bot",
      target,
      body: { content: "reply" },
      source: "cli",
    })).resolves.toMatchObject({ ok: true })

    expect(mockRecordFirstAgentReplyPersistedStatement).toHaveBeenCalledWith({}, {
      botUserId: "bot_1",
      messageId: expect.any(String),
      conversationType,
    })
    const input = mockCreateMessage.mock.calls[0]![1]
    expect(input.id).toBe(mockRecordFirstAgentReplyPersistedStatement.mock.calls[0]![1].messageId)
    expect(input.extraStatements).toContain(firstAgentReplyStatement)
  })

  it.each([
    { authorKind: "human" as const, source: "web" as const },
    { authorKind: "bot" as const, source: "web" as const },
  ])("does not record non-qualifying messages", async (input) => {
    await createCommunityMessage({
      db: {} as never,
      authorId: "bot_1",
      target: { kind: "channel", channelId: "channel_1", serverId: "server_1" },
      body: { content: "message" },
      ...input,
    })

    expect(mockRecordFirstAgentReplyPersistedStatement).not.toHaveBeenCalled()
  })

  it("commits the ledger statement with the message even when response read-back fails", async () => {
    mockGetMessage.mockResolvedValueOnce(null)

    await expect(createCommunityMessage({
      db: {} as never,
      authorId: "bot_1",
      authorKind: "bot",
      target: { kind: "channel", channelId: "channel_1", serverId: "server_1" },
      body: { content: "reply" },
      source: "daemon-http",
    })).rejects.toThrow("message not found after insert")

    expect(mockRecordFirstAgentReplyPersistedStatement).toHaveBeenCalledOnce()
    expect(mockCreateMessage.mock.calls[0]![1].extraStatements).toContain(firstAgentReplyStatement)
    expect(mockDispatchCommittedMessage).toHaveBeenCalledOnce()
  })

  it("does not record a same-nonce replay", async () => {
    mockGetMessageByAuthorAndNonce.mockResolvedValueOnce(messageRow({
      id: "msg_replay",
      authorId: "bot_1",
      clientNonce: "nonce",
    }))

    await expect(createCommunityMessage({
      db: {} as never,
      authorId: "bot_1",
      authorKind: "bot",
      target: { kind: "channel", channelId: "c1", serverId: "server_1" },
      body: { content: "reply" },
      source: "cli",
      clientNonce: "nonce",
    })).resolves.toMatchObject({ ok: true, deduped: true })

    expect(mockCreateMessage).not.toHaveBeenCalled()
    expect(mockRecordFirstAgentReplyPersistedStatement).not.toHaveBeenCalled()
  })
})

describe("decision card message-handler boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateMessage.mockResolvedValue({ id: "msg_q1" })
    mockGetMessage.mockResolvedValue(messageRow({ id: "msg_q1", authorId: "bot_1" }))
    mockListByMessageIds.mockResolvedValue([])
    mockFilterChannelVisibleUserIds.mockImplementation(async (_db: unknown, _channelId: string, ids: string[]) => new Set(ids))
  })

  it("uses explicitMentionedUserIds only, checks visibility via filterChannelVisibleUserIds, and ignores @handles inside prose", async () => {
    mockListMembers.mockResolvedValue([
      { userId: "u_gus", userName: "gus", discriminator: "1813" },
      { userId: "u_bystander", userName: "bystander", discriminator: "9999" },
    ])
    mockFilterChannelVisibleUserIds.mockResolvedValueOnce(new Set(["u_gus"]))

    const res = await createCommunityMessage({
      db: {} as never,
      authorId: "bot_1",
      authorKind: "bot",
      target: { kind: "thread", channelId: "thread_1", parentChannelId: "c1", serverId: "s1" },
      body: { content: "@gus#1813 Should we ask @bystander#9999?", mentionType: "everyone" },
      source: "cli",
      type: "question",
      embeds: JSON.stringify([{ kind: "decision_card" }]),
      explicitMentionedUserIds: ["u_gus", "u_outsider"],
    })

    expect(res.ok).toBe(true)
    const createCall = mockCreateMessage.mock.calls[0]![1]
    expect(createCall.type).toBe("question")
    expect(createCall.mentionType).toBeUndefined()
    expect(createCall.mentions).toEqual([{ userId: "u_gus", kind: "mention" }])
    expect(createCall.participants).toEqual([
      { userId: "bot_1", source: "spoke" },
      { userId: "u_gus", source: "mention" },
    ])
    expect(mockFilterChannelVisibleUserIds).toHaveBeenCalledWith({}, "thread_1", ["u_gus", "u_outsider"])
    expect(mockListMembers).not.toHaveBeenCalled()
    expect(mockGetPrivateChannelAudienceUserIds).not.toHaveBeenCalled()
  })

  it("fans out @everyone mentionType in group_dm to all other group members excluding author", async () => {
    mockGetPrivateChannelAudienceUserIds.mockResolvedValueOnce(["u_author", "u_alice", "u_bob"])
    mockGetMessage.mockResolvedValueOnce(messageRow({ id: "msg_grp_1", channelId: "grp_1", authorId: "u_author", content: "@everyone check in", mentionType: "everyone" }))

    const res = await createCommunityMessage({
      db: {} as never,
      authorId: "u_author",
      authorKind: "human",
      target: { kind: "group_dm", channelId: "grp_1" },
      body: { content: "@everyone check in", mentionType: "everyone" },
      source: "web",
    })

    expect(res.ok).toBe(true)
    const createCall = mockCreateMessage.mock.calls.at(-1)![1]
    expect(createCall.mentionType).toBe("everyone")
    expect(createCall.mentions).toEqual([
      { userId: "u_alice", kind: "mention" },
      { userId: "u_bob", kind: "mention" },
    ])
  })
})

describe("trusted message binding", () => {
  it("passes the exact inserted message id into the same batch's Page statement", async () => {
    mockCreateMessage.mockResolvedValue({ id: "stored" })
    mockGetMessage.mockResolvedValue(messageRow())
    const binding = { kind: "page-binding" }
    const statement = vi.fn(() => [binding])
    await createCommunityMessage({ authorKind: "bot", db: {} as never, authorId: "author_1", target: { kind: "channel", channelId: "c1", serverId: "srv_1" }, body: { content: "Page" }, source: "cli", extraStatementsForMessage: statement })
    const data = mockCreateMessage.mock.calls.at(-1)![1]
    expect(statement).toHaveBeenCalledWith(data.id)
    expect(data.extraStatements).toContain(binding)
  })
})

describe("createCommunityMessage — read deduplication and parallelization", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateMessage.mockResolvedValue({ id: "msg_1" })
    mockGetMessage.mockResolvedValue(messageRow())
    mockListByMessageIds.mockResolvedValue([])
    mockIsChannelPrivate.mockResolvedValue(false)
    mockGetPrivateChannelAudienceUserIds.mockResolvedValue([])
    mockFindServerMembersByHandles.mockResolvedValue([])
  })

  it("skips pre-insert nonce lookup when skipNoncePrecheck is set while keeping race recovery", async () => {
    mockCreateMessage.mockRejectedValueOnce(
      Object.assign(new Error("UNIQUE constraint failed"), { code: "SQLITE_CONSTRAINT_UNIQUE" }),
    )
    mockGetMessageByAuthorAndNonce.mockResolvedValueOnce(
      messageRow({ id: "msg_replay", clientNonce: "nonce_skip" }),
    )

    const result = await createCommunityMessage({
      authorKind: "bot",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hello" },
      clientNonce: "nonce_skip",
      skipNoncePrecheck: true,
    })

    expect(result).toMatchObject({ ok: true, deduped: true, row: { id: "msg_replay" } })
    expect(mockGetMessageByAuthorAndNonce).toHaveBeenCalledTimes(1)
  })

  it("skips getMessageInScope when resolvedReplyMessage matches replyToId", async () => {
    const result = await createCommunityMessage({
      authorKind: "bot",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "replying", replyToId: "reply_1" },
      resolvedReplyMessage: { id: "reply_1", authorId: "author_2", type: "default" },
    })

    expect(result.ok).toBe(true)
    expect(mockGetMessageInScope).not.toHaveBeenCalled()
    expect(mockCreateMessage).toHaveBeenCalledWith({}, expect.objectContaining({
      replyToId: "reply_1",
      mentions: [{ userId: "author_2", kind: "reply" }],
    }))
  })

  it("runs findServerMembersByHandles in parallel with private-channel audience lookups and filters non-members", async () => {
    let releasePrivate!: (value: boolean) => void
    mockIsChannelPrivate.mockImplementationOnce(() => new Promise<boolean>((resolve) => { releasePrivate = resolve }))
    mockGetPrivateChannelAudienceUserIds.mockResolvedValueOnce(["author_1", "cara_1"])
    mockFindServerMembersByHandles.mockResolvedValueOnce([
      { userId: "bob_1", userName: "Bob", discriminator: "0001" },
      { userId: "cara_1", userName: "Cara", discriminator: "0002" },
    ])

    const pending = createCommunityMessage({
      authorKind: "human",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "hi @Bob#0001 and @Cara#0002" },
    })

    await vi.waitFor(() => expect(mockFindServerMembersByHandles).toHaveBeenCalledTimes(1))
    releasePrivate(true)

    const result = await pending
    expect(result.ok).toBe(true)
    expect(mockCreateMessage.mock.calls[0]![1].mentions).toEqual([
      { userId: "cara_1", kind: "mention" },
    ])
  })

  it("hydrates stored attachments and reads back the inserted message in parallel", async () => {
    let releaseAttachments!: (value: unknown[]) => void
    mockListByMessageIds.mockImplementationOnce(() => new Promise((resolve) => { releaseAttachments = resolve }))

    const pending = createCommunityMessage({
      authorKind: "human",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "with file" },
      attachmentIds: ["att_1"],
    })

    await vi.waitFor(() => expect(mockGetMessage).toHaveBeenCalledWith({}, "msg_1"))
    releaseAttachments([])

    const result = await pending
    expect(result.ok).toBe(true)
  })

  it("skips isChannelPrivate and private-audience reads for plain messages and self-replies without mentions", async () => {
    const plain = await createCommunityMessage({
      authorKind: "human",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "plain status update" },
    })
    expect(plain.ok).toBe(true)
    expect(mockIsChannelPrivate).not.toHaveBeenCalled()
    expect(mockGetPrivateChannelAudienceUserIds).not.toHaveBeenCalled()

    const selfReply = await createCommunityMessage({
      authorKind: "human",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      body: { content: "following up on myself", replyToId: "reply_self" },
      resolvedReplyMessage: { id: "reply_self", authorId: "author_1", type: "default" },
    })
    expect(selfReply.ok).toBe(true)
    expect(mockIsChannelPrivate).not.toHaveBeenCalled()
    expect(mockGetPrivateChannelAudienceUserIds).not.toHaveBeenCalled()
  })

  it("registers forum opener doBroadcast with ctx.waitUntil before returning", async () => {
    mockCreateMessage.mockResolvedValueOnce({ id: "msg_1", createdThread: { id: "child", name: "post", createdAt: "2026-01-01" } })
    let releaseChild!: (value: unknown) => void
    mockGetThreadChannelByParentMessage.mockImplementationOnce(() => new Promise((resolve) => { releaseChild = resolve }))

    const result = await createCommunityMessage({
      authorKind: "human",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "forum", channelId: "forum_1", serverId: "srv_1" },
      body: { content: "Forum title" },
    })

    expect(result.ok).toBe(true)
    expect(mockWaitUntil).toHaveBeenCalledTimes(1)
    const registeredWork = mockWaitUntil.mock.calls[0]![0] as Promise<void>
    expect(mockFanOutToChannel).not.toHaveBeenCalled()

    const channel = channelResourceFixture({ id: "child", serverId: "srv_1", type: "thread", parentChannelId: "forum_1", parentMessageId: "msg_1", name: "post", createdAt: "2026-01-01" })
    releaseChild(channel)
    await registeredWork
    expect(mockFanOutToChannel).toHaveBeenCalledExactlyOnceWith("forum_1", {
      type: "community:channel.child_create",
      parentChannelId: "forum_1",
      parentMessageId: "msg_1",
      channel,
    })
  })

  it("passes committed message, top-level channel, empty attachments, clientNonce, and authorResourceProfile to dispatchCommittedMessage", async () => {
    const authorResourceProfile = {
      id: "author_1",
      name: "Alice",
      discriminator: "0042",
      avatar: null,
      avatarVersion: 1,
    }
    mockCreateMessage.mockResolvedValueOnce({
      id: "msg_1",
      authorId: "author_1",
      content: "fast path",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-08-18T00:00:00.000Z",
      channelId: "c1",
      seq: 5,
      friendshipId: null,
      clientNonce: "nonce_fast",
      authorProfile: {
        name: "Alice",
        email: "alice@test.local",
        image: null,
        avatarVersion: 1,
        resourceProfile: authorResourceProfile,
      },
    })
    const topChannel = {
      id: "c1",
      serverId: "srv_1",
      categoryId: null,
      name: "general",
      type: "text",
      topic: "",
      position: 0,
      parentChannelId: null,
      creatorId: "author_1",
      messageCount: 4,
      archived: 0,
      postingPolicy: "everyone",
      parentMessageId: null,
      lastMessageAt: null,
      createdAt: "2026-08-18T00:00:00.000Z",
    }

    const res = await createCommunityMessage({
      authorKind: "human",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "channel", channelId: "c1", serverId: "srv_1" },
      resolvedChannel: topChannel,
      body: { content: "fast path" },
      clientNonce: "nonce_fast",
      skipNoncePrecheck: true,
    })

    expect(res.ok).toBe(true)
    expect(mockGetMessage).not.toHaveBeenCalled()
    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith(
      {},
      "msg_1",
      {},
      {
        message: expect.objectContaining({
          id: "msg_1",
          channelId: "c1",
          seq: 5,
          friendshipId: null,
          authorName: "Alice",
          authorEmail: "alice@test.local",
        }),
        channel: topChannel,
        attachments: [],
        clientNonce: "nonce_fast",
        authorResourceProfile,
      },
    )
  })

  it("omits pre-insert thread channel and non-empty attachments from committed dispatch context", async () => {
    const threadChannel = {
      id: "t1",
      serverId: "srv_1",
      categoryId: null,
      name: "thread",
      type: "thread",
      topic: "",
      position: 0,
      parentChannelId: "c1",
      creatorId: "author_1",
      messageCount: 4,
      archived: 0,
      postingPolicy: "everyone",
      parentMessageId: "parent_msg",
      lastMessageAt: null,
      createdAt: "2026-08-18T00:00:00.000Z",
    }
    mockCreateMessage.mockResolvedValueOnce({ id: "msg_1", clientNonce: null })
    mockGetMessage.mockResolvedValueOnce(messageRow({ channelId: "t1" }))

    const res = await createCommunityMessage({
      authorKind: "human",
      db: {} as never,
      authorId: "author_1",
      target: { kind: "thread", channelId: "t1", parentChannelId: "c1", serverId: "srv_1" },
      resolvedChannel: threadChannel,
      body: { content: "with attachment" },
      attachmentIds: ["att_1"],
    })

    expect(res.ok).toBe(true)
    expect(mockDispatchCommittedMessage).toHaveBeenCalledWith(
      {},
      "msg_1",
      {},
      { clientNonce: null },
    )
  })
})
