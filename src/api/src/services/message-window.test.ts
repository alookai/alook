import { COMMUNITY_RESOURCE_CONTRACT_VERSION, FORUM_ARCHIVE_TAG } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mergeIncrementalMessagePageRefs } from "./channel-ref-target"
import { readCommunityMessageWindow } from "./message-window"

const queryMocks = vi.hoisted(() => ({
  listMessages: vi.fn(),
  getMessagesByIdsInScope: vi.fn(),
  listChildChannelsByParentMessageIds: vi.fn(),
  getLatestMessageSeq: vi.fn(),
  listTagsForMessages: vi.fn(),
  getFirstMessageResourcesByChannelIds: vi.fn(),
  listParticipantsForChannels: vi.fn(),
  listByMessageIds: vi.fn(),
  summarizeReactionsByMessageIds: vi.fn(),
  getResourceProfiles: vi.fn(),
  listUserServers: vi.fn(),
  resolveTopLevelChannelsForRefBatch: vi.fn(),
}))

vi.mock("@alook/shared/db", () => ({
  withD1Retry: async <T,>(fn: () => Promise<T>) => fn(),
  queries: {
    communityMessage: {
      listMessages: queryMocks.listMessages,
      getMessagesByIdsInScope: queryMocks.getMessagesByIdsInScope,
      getLatestMessageSeq: queryMocks.getLatestMessageSeq,
      getFirstMessageResourcesByChannelIds: queryMocks.getFirstMessageResourcesByChannelIds,
    },
    communityChannel: {
      listChildChannelsByParentMessageIds: queryMocks.listChildChannelsByParentMessageIds,
      resolveTopLevelChannelsForRefBatch: queryMocks.resolveTopLevelChannelsForRefBatch,
    },
    communityBatchRefReads: {
      batchResolveRefContainersAndTopLevelChannels: async (
        db: unknown,
        opts: {
          viewerId: string
          serverLookups: Array<{ serverName: string; discriminator: string; channelNames: string[] }>
          groupIds: string[]
        },
      ) => {
        const servers =
          opts.serverLookups.length > 0 ? await queryMocks.listUserServers(db, opts.viewerId) : []
        const topLevelChannels: unknown[] = []
        for (const lookup of opts.serverLookups) {
          const srv = servers.find(
            (s: { name: string; discriminator: string; id: string }) =>
              s.name.toLowerCase() === lookup.serverName.toLowerCase()
              && s.discriminator === lookup.discriminator,
          )
          if (!srv) continue
          const resolved = await queryMocks.resolveTopLevelChannelsForRefBatch(
            db,
            srv.id,
            opts.viewerId,
            lookup.channelNames,
          )
          topLevelChannels.push(...resolved)
        }
        return { servers, groups: [], topLevelChannels }
      },
    },
    communityServer: {
      listUserServers: queryMocks.listUserServers,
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

  it("resolves page channel refs in parallel with enrichMessages and only queries incremental refs introduced by relatedMessages", async () => {
    const makeChannelRow = (name: string) => ({
      channel: {
        id: name === "general" ? "ch_general" : "ch_design",
        serverId: "srv_1",
        name,
        type: "text",
        topic: "",
        position: 0,
        categoryId: null,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: "usr_alice",
        createdAt: "2026-10-01T00:00:00.000Z",
        lastMessageAt: "2026-10-01T00:00:00.000Z",
        messageCount: 0,
        archived: 0,
      },
      canAccess: true,
    })
    const makeMsg = (id: string, seq: number, content: string, replyToId: string | null) => ({
      id,
      channelId: "ch_text",
      authorId: "usr_alice",
      authorName: "Alice",
      authorImage: null,
      authorAvatarVersion: 1,
      content,
      type: "default",
      mentionType: null,
      replyToId,
      embeds: null,
      seq,
      createdAt: `2026-10-01T00:0${seq}:00.000Z`,
    })
    const studioServer = {
      id: "srv_1",
      name: "Studio",
      discriminator: "1234",
      description: "",
      ownerId: "usr_alice",
      icon: null,
      official: false,
      role: "owner",
    }
    const readWindow = () =>
      readCommunityMessageWindow({} as never, {
        viewerId: "usr_viewer",
        target: { isDm: false, target: { channelId: "ch_text", kind: "channel" } } as never,
        window: { anchorId: undefined, anchorSeq: undefined, since: undefined, cursor: undefined, pageSize: 30 },
        contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
        includeRefs: true,
      })

    let releaseEnrich!: () => void
    const enrichGate = new Promise<void>((resolve) => { releaseEnrich = resolve })
    let refsStartedBeforeEnrichSettled = false
    let enrichSettled = false

    queryMocks.listMessages.mockResolvedValue([makeMsg("msg_1", 2, "See /Studio#1234/general for details", "msg_reply")])
    queryMocks.listChildChannelsByParentMessageIds.mockImplementation(async () => {
      await enrichGate
      enrichSettled = true
      return []
    })
    queryMocks.getMessagesByIdsInScope.mockResolvedValue([makeMsg("msg_reply", 1, "Also check /Studio#1234/general and /Studio#1234/design", null)])
    queryMocks.listUserServers.mockImplementation(async () => {
      if (!enrichSettled) refsStartedBeforeEnrichSettled = true
      return [studioServer]
    })
    queryMocks.resolveTopLevelChannelsForRefBatch.mockImplementation(
      async (_db: unknown, _serverId: string, _viewerId: string, names: string[]) => names.map(makeChannelRow),
    )

    const pending = readWindow()
    await vi.waitFor(() => expect(refsStartedBeforeEnrichSettled).toBe(true))
    releaseEnrich()
    const result = await pending
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.page.refs?.servers.map((s) => s.id)).toEqual(["srv_1"])
    expect(result.page.refs?.channels.map((c) => c.id).sort()).toEqual(["ch_design", "ch_general"])
    expect(result.page.refs?.resolvedRefs.map((r) => r.ref)).toEqual(["/studio#1234/general", "/studio#1234/design"])
    expect(queryMocks.resolveTopLevelChannelsForRefBatch).toHaveBeenNthCalledWith(1, expect.anything(), "srv_1", "usr_viewer", ["general"])
    expect(queryMocks.resolveTopLevelChannelsForRefBatch).toHaveBeenNthCalledWith(2, expect.anything(), "srv_1", "usr_viewer", ["design"])

    // Duplicate-only ref in relatedMessages must incur zero extra ref queries
    queryMocks.listUserServers.mockClear()
    queryMocks.resolveTopLevelChannelsForRefBatch.mockClear()
    queryMocks.listChildChannelsByParentMessageIds.mockResolvedValue([])
    queryMocks.listMessages.mockResolvedValue([makeMsg("msg_1", 2, "See /Studio#1234/general", "msg_reply")])
    queryMocks.getMessagesByIdsInScope.mockResolvedValue([makeMsg("msg_reply", 1, "Duplicate /Studio#1234/general only", null)])
    const dedupResult = await readWindow()
    expect(dedupResult.ok).toBe(true)
    expect(queryMocks.listUserServers).toHaveBeenCalledTimes(1)
    expect(queryMocks.resolveTopLevelChannelsForRefBatch).toHaveBeenCalledTimes(1)

    // Budget cap & non-channel ref early-return branches in mergeIncrementalMessagePageRefs
    queryMocks.listUserServers.mockClear()
    queryMocks.resolveTopLevelChannelsForRefBatch.mockClear()
    const fullBase = {
      servers: [],
      channels: [],
      resolvedRefs: Array.from({ length: 100 }, (_, i) => ({ ref: `/studio#1234/c${i}`, status: "missing" as const })),
    }
    expect(await mergeIncrementalMessagePageRefs({} as never, "usr_viewer", fullBase, [{ content: "See /Studio#1234/extra" }])).toBe(fullBase)
    expect(queryMocks.listUserServers).not.toHaveBeenCalled()

    const nearFullBase = {
      servers: [{
        id: "srv_1",
        position: 7,
        name: "Studio",
        discriminator: "1234",
        description: "",
        ownerId: "usr_alice",
        icon: null,
        official: false,
        isOwner: true,
      }],
      channels: [],
      resolvedRefs: Array.from({ length: 99 }, (_, i) => ({ ref: `/studio#1234/c${i}`, status: "missing" as const })),
    }
    const capped = await mergeIncrementalMessagePageRefs({} as never, "usr_viewer", nearFullBase, [
      { content: "Skip /.dm/alice#0001 keep /Studio#1234/general drop /Studio#1234/design" },
    ])
    expect(capped.resolvedRefs).toHaveLength(100)
    // Existing base server rail position (7) must never be overwritten by added server entry (0)
    expect(capped.servers.find((s) => s.id === "srv_1")?.position).toBe(7)
    expect(queryMocks.resolveTopLevelChannelsForRefBatch).toHaveBeenCalledWith(expect.anything(), "srv_1", "usr_viewer", ["general"])
  })
})
