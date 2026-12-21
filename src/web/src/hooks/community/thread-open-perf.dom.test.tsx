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
import { captureCommunityLiveSnapshotToken, publishCommunityMessages } from "@/lib/community-db/sync"
import { cachedConversationNavigationHref, prepareNavigationMetadata } from "@/lib/community/navigation/navigation-metadata"
import { useCreateThread } from "@/hooks/community/mutations/messages"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import { useMessage } from "@/hooks/community/use-message"
import { Message } from "@/components/community/messages/message"
import { tid } from "@/lib/community/testids"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"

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
})
