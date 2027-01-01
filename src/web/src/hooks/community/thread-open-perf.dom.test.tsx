import "fake-indexeddb/auto"
import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClientProvider } from "@tanstack/react-query"
import type { ApiRequestOptions } from "@/lib/api/client"
import { act, fireEvent, render, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { channelResourceFixture, messageProfilesFixture, messageResourceFixture } from "@/test/community-resource-fixtures"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { captureCommunityLiveSnapshotToken, publishCommunityChannelMetadata, publishCommunityMessages } from "@/lib/community-db/sync"
import { conversationEntryOptions, seedCreatedThreadEntry } from "@/lib/community/navigation/conversation-entry"
import { cachedConversationNavigationHref, prepareNavigationMetadata } from "@/lib/community/navigation/navigation-metadata"
import { communityKeys } from "@/lib/query-keys"
import { messageWindowPage, type MessagesPageParam } from "@/lib/community/models/message"
import type { MessageWindowData } from "@/lib/community/messages/message-window"
import { useCreateThread } from "@/hooks/community/mutations/messages"
import { useCreateForumThread } from "@/hooks/community/mutations/forum"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import { useMessage } from "@/hooks/community/use-message"
import { Message } from "@/components/community/messages/message"
import { tid } from "@/lib/community/testids"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"
import { resetOwnerStubForTest, setAccountProtectionEnabled } from "@/lib/owner-auth/egress-stub"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (original) => ({
  ...(await original<typeof import("@/lib/api/client")>()),
  apiFetch: async (path: string, options?: ApiRequestOptions) => {
    options?.assertActive?.()
    return apiFetchMock(path, options)
  },
}))

beforeEach(() => {
  apiFetchMock.mockReset()
})

describe("Path 1 hard performance gates — Text -> Thread (Journey #20)", () => {
  it("mounts a newly created 0-message thread with 0 GET /messages, 0 GET /pins, 0 GET /messages/:id calls and ready opener", async () => {
    const owner = await createCommunityQueryOwner()
    const parent = conversationEntryFixture()
    await seedConversationEntry(owner.client, parent)

    const createdThread = channelResourceFixture({
      id: "thr_zero_rtt",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c1",
      parentMessageId: "m1",
      name: "Instant thread",
      messageCount: 0,
      creatorId: "viewer",
    })
    apiFetchMock.mockResolvedValueOnce(createdThread)

    const wrapper = ({ children }: React.PropsWithChildren) => (
      <QueryClientProvider client={owner.client}>
        <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
          <CommunityDbProvider registry={owner.registry}>
            <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.com", name: "Viewer", discriminator: "0001", avatar: "V" }}>
              {children}
            </CurrentUserProvider>
          </CommunityDbProvider>
        </CommunityRuntimeProvider>
      </QueryClientProvider>
    )

    const createHook = renderHook(() => useCreateThread(), { wrapper })
    await act(async () => {
      await createHook.result.current.mutateAsync({
        serverId: "s1",
        channelId: "c1",
        messageId: "m1",
        name: "Instant thread",
      })
    })
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock.mock.calls[0]?.[0]).toBe("/api/community/channels")
    apiFetchMock.mockClear()

    // Mirror real router.push -> prepareNavigationMetadata (newAfterSeq: null) on the newly created thread
    await prepareNavigationMetadata(owner.client, "/c/channels/s1/thr_zero_rtt")

    const surfaceHook = renderHook(() => {
      const metadata = useChannelMetadata("s1", "thr_zero_rtt")
      const feed = useChannelMessageFeed({
        channelId: "thr_zero_rtt",
        serverId: "s1",
        viewerUserId: "viewer",
      })
      const opener = useMessage("m1", { channelId: "c1", serverId: "s1" })
      return { metadata, feed, opener }
    }, { wrapper })

    expect(surfaceHook.result.current.metadata.canRead).toBe(true)
    expect(surfaceHook.result.current.metadata.windowReady).toBe(true)
    expect(surfaceHook.result.current.feed.isLoading).toBe(false)
    expect(surfaceHook.result.current.feed.navigationBlocked).toBe(false)
    expect(surfaceHook.result.current.feed.historyStartKnown).toBe(true)
    expect(surfaceHook.result.current.feed.messages).toEqual([])
    expect(surfaceHook.result.current.opener.message).toMatchObject({ id: "m1", content: "Body" })

    await act(async () => {
      await Promise.resolve()
    })

    const getPaths = apiFetchMock.mock.calls
      .filter(([, options]) => !options?.method || options.method === "GET")
      .map(([path]) => String(path))
    expect(getPaths).toEqual([])

    surfaceHook.unmount()
    createHook.unmount()
  })

  it.each(["enriched", "rolling-legacy"] as const)(
    "hydrates unvisited m.thread into canonical channels + inherited access membership (%s payload) so navigation warmup does not bail out",
    async (mode) => {
      const owner = await createCommunityQueryOwner()
      const parent = conversationEntryFixture()
      await seedConversationEntry(owner.client, parent)

      const threadId = `thr_unvisited_${mode}`
      const msgWithThread = messageResourceFixture({
        id: `m_parent_${mode}`,
        channelId: "c1",
        seq: 2,
        content: "Parent with existing side thread",
        createdAt: "2026-10-02T00:00:00.000Z",
        thread: {
          id: threadId,
          name: "Existing side thread",
          messageCount: 4,
          lastReplyAt: "2026-10-02T00:05:00.000Z",
          ...(mode === "enriched"
            ? {
                creatorId: "peer-author",
                createdAt: "2026-10-02T00:01:00.000Z",
                archived: false,
              }
            : {}),
        },
      })

      await publishCommunityMessages(owner.client, {
        channelId: "c1",
        messages: [msgWithThread],
        profiles: messageProfilesFixture([msgWithThread]),
        proof: { token: captureCommunityLiveSnapshotToken(owner.client, "c1") },
      })

      const hydrated = owner.registry.collections.channels.get(threadId)
      expect(hydrated).toMatchObject({
        id: threadId,
        serverId: "s1",
        type: "thread",
        parentChannelId: "c1",
        parentMessageId: msgWithThread.id,
        name: "Existing side thread",
        messageCount: 4,
        creatorId: mode === "enriched" ? "peer-author" : null,
        createdAt: mode === "enriched" ? "2026-10-02T00:01:00.000Z" : msgWithThread.createdAt,
        archived: false,
        pending: false,
      })
      expect(owner.registry.collections.channelMemberships.has(`${threadId}:viewer:access`)).toBe(true)

      const href = cachedConversationNavigationHref(owner.client, "viewer", threadId)
      expect(href).toBe(`/c/channels/s1/${threadId}`)

      apiFetchMock.mockReturnValueOnce(new Promise(() => {}))
      void prepareNavigationMetadata(owner.client, href!)
      await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
      expect(String(apiFetchMock.mock.calls[0]?.[0])).toContain(`/api/community/channels/${threadId}/messages?entry=1`)
    },
  )

  it("warms existing thread navigation on hover/focus of the message thread pill before click", async () => {
    const owner = await createCommunityQueryOwner()
    const parent = conversationEntryFixture()
    await seedConversationEntry(owner.client, parent)

    const msgWithThread = messageResourceFixture({
      id: "m_pill",
      channelId: "c1",
      seq: 2,
      content: "Click pill",
      createdAt: "2026-10-02T00:00:00.000Z",
      thread: {
        id: "thr_pill_1",
        name: "Pill thread",
        messageCount: 2,
        lastReplyAt: "2026-10-02T00:02:00.000Z",
        creatorId: "viewer",
        createdAt: "2026-10-02T00:01:00.000Z",
        archived: false,
      },
    })
    await publishCommunityMessages(owner.client, {
      channelId: "c1",
      messages: [msgWithThread],
      profiles: messageProfilesFixture([msgWithThread]),
      proof: { token: captureCommunityLiveSnapshotToken(owner.client, "c1") },
    })

    apiFetchMock.mockReturnValue(new Promise(() => {}))
    render(
      <QueryClientProvider client={owner.client}>
        <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
          <CommunityDbProvider registry={owner.registry}>
            <Message
              m={{
                id: msgWithThread.id,
                seq: 2,
                authorId: msgWithThread.authorId,
                authorName: "Alice",
                authorAvatar: "A",
                content: msgWithThread.content,
                createdAt: msgWithThread.createdAt,
                type: "chat",
                grouped: false,
                reactions: [],
                attachments: [],
                thread: {
                  id: "thr_pill_1",
                  name: "Pill thread",
                  messageCount: 2,
                  lastReplyAt: "2026-10-02T00:02:00.000Z",
                },
              }}
              onOpenThread={vi.fn()}
            />
          </CommunityDbProvider>
        </CommunityRuntimeProvider>
      </QueryClientProvider>,
    )

    const pill = screen.getByTestId(tid.threadIndicator("m_pill"))
    fireEvent.pointerEnter(pill)

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    expect(String(apiFetchMock.mock.calls[0]?.[0])).toContain("/api/community/channels/thr_pill_1/messages?entry=1")
  })

  it("P1-1: synthesizes explicit_anchor selection for ?seq= cache reuse (tail reuse, consecutive ?seq=10 -> ?seq=20, and tag isolation)", async () => {
    const owner = await createCommunityQueryOwner()
    const m10 = messageResourceFixture({ id: "m10", channelId: "c1", seq: 10, content: "Ten" })
    const m20 = messageResourceFixture({ id: "m20", channelId: "c1", seq: 20, content: "Twenty" })
    const baseEntry = conversationEntryFixture()
    const entry = {
      ...baseEntry,
      messages: [m10, m20],
      profiles: messageProfilesFixture([m10, m20]),
      page: { ...baseEntry.page, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 20 },
      selection: { reason: "tail" as const, anchorMessageId: null },
    }
    await seedConversationEntry(owner.client, entry)

    // 1) Tail window reuse for ?seq=10 MUST override tail selection with explicit_anchor -> m10
    const seq10Opts = conversationEntryOptions(owner.client, { channelId: "c1", serverId: "s1", anchorSeq: 10 })
    const seq10Data = typeof seq10Opts.initialData === "function" ? seq10Opts.initialData() : seq10Opts.initialData
    expect(seq10Data?.selection).toEqual({ reason: "explicit_anchor", anchorMessageId: "m10" })

    // Persist ?seq=10 entry in query cache, then jump to ?seq=20 in the same cached window
    owner.client.setQueryData(seq10Opts.queryKey, seq10Data)
    const seq20Opts = conversationEntryOptions(owner.client, { channelId: "c1", serverId: "s1", anchorSeq: 20 })
    const seq20Data = typeof seq20Opts.initialData === "function" ? seq20Opts.initialData() : seq20Opts.initialData
    expect(seq20Data?.selection).toEqual({ reason: "explicit_anchor", anchorMessageId: "m20" })

    // 2) Forum tag mismatch must NOT falsely reuse an untagged / different-tag window
    const taggedOpts = conversationEntryOptions(owner.client, { channelId: "c1", serverId: "s1", anchorSeq: 10, tag: "bug" })
    const taggedData = typeof taggedOpts.initialData === "function" ? taggedOpts.initialData() : taggedOpts.initialData
    expect(taggedData).toBeUndefined()
  })

  it("P1-3: seedCreatedThreadEntry guards deleted-message threads, concurrent WS replies, initialMessage invariants, and sets group-DM isPrivate=true", async () => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, conversationEntryFixture())

    // 1) Existing thread whose messages were all deleted (messageCount=0 but lastMessageAt!=null) must early-return
    const deletedMsgsThread = channelResourceFixture({
      id: "thr_deleted_msgs",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c1",
      parentMessageId: "m1",
      name: "Emptied thread",
      messageCount: 0,
      lastMessageAt: "2026-10-02T00:05:00.000Z",
    })
    await seedCreatedThreadEntry(owner.client, deletedMsgsThread, "m1", {
      token: captureCommunityLiveSnapshotToken(owner.client, "thr_deleted_msgs"),
    })
    expect(owner.client.getQueryData(communityKeys.channelMessagesWindow("thr_deleted_msgs", { mode: "newest" }, null))).toBeUndefined()

    // 2) Concurrent WS reply arriving before batch must NOT be clobbered with an empty page
    const raceThread = channelResourceFixture({
      id: "thr_ws_race",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c1",
      parentMessageId: "m1",
      name: "Race thread",
      messageCount: 0,
      lastMessageAt: null,
    })
    const wsReply = messageResourceFixture({ id: "m_ws_1", channelId: "thr_ws_race", seq: 1, content: "Concurrent WS reply" })
    const raceWindowKey = communityKeys.channelMessagesWindow("thr_ws_race", { mode: "newest" }, null)
    const wsPage = messageWindowPage({ messages: [wsReply], profiles: messageProfilesFixture([wsReply]), hasMore: false, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 1 })
    owner.client.setQueryData<MessageWindowData>(raceWindowKey, { pages: [wsPage], pageParams: [{ mode: "newest" } as MessagesPageParam] })
    await seedCreatedThreadEntry(owner.client, raceThread, "m1", {
      token: captureCommunityLiveSnapshotToken(owner.client, "thr_ws_race"),
    })
    const preserved = owner.client.getQueryData<MessageWindowData>(raceWindowKey)
    expect(preserved?.pages[0]?.messages.map(m => m.id)).toEqual(["m_ws_1"])

    // 3) Group-DM side thread (serverId=null, uncached parent entry) sets access.isPrivate=true
    const gdmThread = channelResourceFixture({
      id: "thr_gdm_private",
      serverId: null,
      type: "thread",
      parentChannelId: "gdm_parent",
      parentMessageId: "m_gdm_1",
      name: "Group DM thread",
      messageCount: 0,
      lastMessageAt: null,
    })
    await seedCreatedThreadEntry(owner.client, gdmThread, "m_gdm_1", {
      token: captureCommunityLiveSnapshotToken(owner.client, "thr_gdm_private"),
    })
    const gdmEntry = owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("thr_gdm_private") })[0]?.state.data as { access?: { isPrivate?: boolean } } | undefined
    expect(gdmEntry?.access?.isPrivate).toBe(true)

    // 4) Initial-message guards abort on seq !== 1, messageCount !== 1, or channelId mismatch (never hide concurrent replies)
    const badSeqThread = channelResourceFixture({
      id: "thr_bad_seq",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c1",
      parentMessageId: "m1",
      name: "Seq 2 thread",
      messageCount: 1,
      lastMessageAt: "2026-10-02T00:05:00.000Z",
    })
    await seedCreatedThreadEntry(
      owner.client,
      badSeqThread,
      "m1",
      { token: captureCommunityLiveSnapshotToken(owner.client, "thr_bad_seq") },
      messageResourceFixture({ id: "m_seq2", channelId: "thr_bad_seq", seq: 2, content: "Second message" }),
    )
    expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("thr_bad_seq") })).toHaveLength(0)

    const multiMsgThread = channelResourceFixture({
      id: "thr_multi_msg",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c1",
      parentMessageId: "m1",
      name: "Multi-message thread",
      messageCount: 2,
      lastMessageAt: "2026-10-02T00:06:00.000Z",
    })
    await seedCreatedThreadEntry(
      owner.client,
      multiMsgThread,
      "m1",
      { token: captureCommunityLiveSnapshotToken(owner.client, "thr_multi_msg") },
      messageResourceFixture({ id: "m_seq1_multi", channelId: "thr_multi_msg", seq: 1, content: "First message" }),
    )
    expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("thr_multi_msg") })).toHaveLength(0)

    const wrongChannelThread = channelResourceFixture({
      id: "thr_wrong_ch",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c1",
      parentMessageId: "m1",
      name: "Wrong channel thread",
      messageCount: 1,
      lastMessageAt: "2026-10-02T00:06:00.000Z",
    })
    await seedCreatedThreadEntry(
      owner.client,
      wrongChannelThread,
      "m1",
      { token: captureCommunityLiveSnapshotToken(owner.client, "thr_wrong_ch") },
      messageResourceFixture({ id: "m_foreign", channelId: "thr_other", seq: 1, content: "Foreign channel" }),
    )
    expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("thr_wrong_ch") })).toHaveLength(0)
  })

  it("P2-5: sync-messages does not regress newer real-time archived=true or higher messageCount on stale paginated responses", async () => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, conversationEntryFixture())

    const freshThread = channelResourceFixture({
      id: "thr_archived_fresh",
      serverId: "s1",
      type: "thread",
      parentChannelId: "c1",
      parentMessageId: "m_arch_parent",
      name: "Archived thread",
      messageCount: 5,
      archived: true,
      lastMessageAt: "2026-10-02T01:00:00.000Z",
    })
    await publishCommunityChannelMetadata(owner.client, {
      metadata: freshThread,
      proof: { token: captureCommunityLiveSnapshotToken(owner.client, freshThread.id) },
    })

    const staleParentMsg = messageResourceFixture({
      id: "m_arch_parent",
      channelId: "c1",
      seq: 3,
      content: "Parent",
      thread: {
        id: "thr_archived_fresh",
        name: "Archived thread",
        messageCount: 2,
        lastReplyAt: "2026-10-02T00:30:00.000Z",
        archived: false,
      },
    })
    await publishCommunityMessages(owner.client, {
      channelId: "c1",
      messages: [staleParentMsg],
      profiles: messageProfilesFixture([staleParentMsg]),
      proof: { token: captureCommunityLiveSnapshotToken(owner.client, "c1") },
    })

    const merged = owner.registry.collections.channels.get("thr_archived_fresh")
    expect(merged?.archived).toBe(true)
    expect(merged?.messageCount).toBe(5)
    expect(merged?.lastMessageAt).toBe("2026-10-02T01:00:00.000Z")
  })

  it("mounts a newly created forum post in 1 total POST RTT with 0 GET /channels/:id, 0 GET /messages?entry=1, 0 GET /pins, 0 GET /messages/:id calls", async () => {
    const owner = await createCommunityQueryOwner()
    const forumChannel = channelResourceFixture({
      id: "forum_1",
      serverId: "s1",
      type: "forum",
      name: "Ideas",
    })
    await publishCommunityChannelMetadata(owner.client, {
      metadata: forumChannel,
      proof: { token: captureCommunityLiveSnapshotToken(owner.client, "forum_1") },
    })

    const opener = messageResourceFixture({
      id: "m_forum_opener",
      channelId: "forum_1",
      seq: 1,
      content: "Zero-RTT forum post",
      authorId: "viewer",
      authorName: "Viewer",
      authorAvatarVersion: 0,
      clientNonce: "fp_1:opener",
    })
    const createdThread = channelResourceFixture({
      id: "thr_forum_1rtt",
      serverId: "s1",
      type: "thread",
      parentChannelId: "forum_1",
      parentMessageId: opener.id,
      name: "Zero-RTT forum post",
      messageCount: 1,
      lastMessageAt: "2026-10-09T01:00:00.000Z",
      creatorId: "viewer",
    })
    const initialReply = messageResourceFixture({
      id: "m_forum_reply_1",
      channelId: createdThread.id,
      seq: 1,
      content: "Initial forum body",
      authorId: "viewer",
      authorName: "Viewer",
      authorAvatarVersion: 0,
      clientNonce: "fp_1:reply",
      createdAt: "2026-10-09T01:00:00.000Z",
    })
    apiFetchMock.mockResolvedValueOnce({
      profiles: messageProfilesFixture([opener]),
      message: opener,
      deduped: false,
      threadId: createdThread.id,
      thread: createdThread,
      initialReply: {
        message: initialReply,
        profiles: messageProfilesFixture([initialReply]),
        deduped: false,
      },
    })

    const wrapper = ({ children }: React.PropsWithChildren) => (
      <QueryClientProvider client={owner.client}>
        <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
          <CommunityDbProvider registry={owner.registry}>
            <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.com", name: "Viewer", discriminator: "0001", avatar: "V" }}>
              {children}
            </CurrentUserProvider>
          </CommunityDbProvider>
        </CommunityRuntimeProvider>
      </QueryClientProvider>
    )

    setAccountProtectionEnabled("viewer", false)
    const createHook = renderHook(() => useCreateForumThread(), { wrapper })
    try {
      await act(async () => {
        const created = await createHook.result.current.mutateAsync({
          nonce: "fp_1",
          channelId: "forum_1",
          name: "Zero-RTT forum post",
          content: "Initial forum body",
        })
        expect(created.threadId).toBe("thr_forum_1rtt")
      })
    } finally {
      resetOwnerStubForTest()
    }
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock.mock.calls[0]?.[0]).toBe("/api/community/channels/forum_1/messages")
    apiFetchMock.mockClear()

    await prepareNavigationMetadata(owner.client, "/c/channels/s1/thr_forum_1rtt")

    const surfaceHook = renderHook(() => {
      const metadata = useChannelMetadata("s1", "thr_forum_1rtt")
      const feed = useChannelMessageFeed({
        channelId: "thr_forum_1rtt",
        serverId: "s1",
        viewerUserId: "viewer",
      })
      const openerState = useMessage(opener.id, { channelId: "forum_1", serverId: "s1" })
      return { metadata, feed, opener: openerState }
    }, { wrapper })

    expect(surfaceHook.result.current.metadata.canRead).toBe(true)
    expect(surfaceHook.result.current.metadata.windowReady).toBe(true)
    expect(surfaceHook.result.current.feed.isLoading).toBe(false)
    expect(surfaceHook.result.current.feed.navigationBlocked).toBe(false)
    expect(surfaceHook.result.current.feed.messages.map((m) => m.content)).toEqual(["Initial forum body"])
    expect(surfaceHook.result.current.opener.message).toMatchObject({ id: opener.id, content: "Zero-RTT forum post" })

    await act(async () => {
      await Promise.resolve()
    })

    const getPaths = apiFetchMock.mock.calls
      .filter(([, options]) => !options?.method || options.method === "GET")
      .map(([path]) => String(path))
    expect(getPaths).toEqual([])

    surfaceHook.unmount()
    createHook.unmount()
  })
})
