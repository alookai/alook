import { messageReadPageFixture } from "@/test/community-resource-fixtures"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { messageWindowOptions } from "@/lib/community/messages/message-window"
import { conversationEntryFixture, conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createElement, type PropsWithChildren } from "react"
import { CancelledError, type InfiniteData } from "@tanstack/react-query"
import { HISTORY_PAGINATE_OLDER_EVENT } from "@alook/shared/analytics"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { captureAnalyticsBeaconEvents } from "@/test/analytics-test-helpers"
import { peekAnalyticsTimerToken } from "@/lib/analytics-foundation"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { CONVERSATION_READ_TIMEOUT_MS, ConversationReadTimeoutError } from "@/lib/community/navigation/conversation-read"
import { communityKeys } from "@/lib/query-keys"
import type { Msg } from "@/lib/community/models/message"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

beforeEach(() => {
  apiFetchMock.mockReset()

})

afterEach(() => vi.useRealTimers())

// Load *after* the mock is set up so the queryFn resolves the mocked import.
async function loadHook() {
  return await import("./use-messages")
}

// The queryFn dispatches on `pageParam.mode` — one URL per mode. Legacy
// pre-A2 tests passed a raw cursor string; the new signature takes a
// discriminated pageParam so the type-narrowing per branch is explicit.

describe("channelMessagesQueryFn — url per mode", () => {
  it("newest → no query params", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMore: false, latestSeq: 0 }))
    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("ch_1")({ client, signal: new AbortController().signal, pageParam: { mode: "newest" } })
    expect(apiFetchMock).toHaveBeenLastCalledWith("/api/community/channels/ch_1/messages?includeRefs=1", expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }))
  })

  it("older → ?cursor=<c>", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMore: false, latestSeq: 0 }))
    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("ch_1")({
      client,
      signal: new AbortController().signal,
      pageParam: { mode: "older", cursor: "2026-07-03T00:00:00.000Z|abc" },
    })
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/community/channels/ch_1/messages?cursor=2026-07-03T00%3A00%3A00.000Z%7Cabc&includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })

  it("newer → ?since=<c>", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMoreNewer: false, latestSeq: 0 }))
    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("ch_1")({
      client,
      signal: new AbortController().signal,
      pageParam: { mode: "newer", cursor: "cur_new" },
    })
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/community/channels/ch_1/messages?since=cur_new&includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })

  it("anchor → ?anchor=<id>", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMoreOlder: false, hasMoreNewer: false, latestSeq: 0 }))
    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("ch_1")({
      client,
      signal: new AbortController().signal,
      pageParam: { mode: "anchor", anchor: "m_42" },
    })
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/community/channels/ch_1/messages?anchor=m_42&includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })

  it("since → ?since=<c>", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMoreNewer: false, latestSeq: 0 }))
    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("ch_1")({
      client,
      signal: new AbortController().signal,
      pageParam: { mode: "since", since: "cur_since" },
    })
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/community/channels/ch_1/messages?since=cur_since&includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })
})

describe("channelMessagesQueryFn — queryClient integration", () => {
  it.each(["account", "access"] as const)(
    "rejects a signal-free cold result after the active %s epoch changes",
    async (epoch) => {
      const { channelMessagesQueryFn } = await loadHook()
      const { client: queryClient, runtime } = await createCommunityQueryOwner("viewer-a")
      let resolveTransport!: (value: { messages: Msg[]; hasMore: boolean }) => void
      apiFetchMock.mockReturnValue(new Promise((resolve) => { resolveTransport = resolve }))
      const request = channelMessagesQueryFn("ch_1", null, { queryClient })({
        pageParam: { mode: "newest" },
        signal: undefined,
      })

      const rejection = expect(request).rejects.toMatchObject({ name: "AbortError" })
      await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
      if (epoch === "account") {
        runtime.ws.actions.activateProfileAccount("viewer-b")
      } else {
        runtime.ws.actions.revokeChannelAccess("server-1", "ch_1")
      }
      resolveTransport(messageReadPageFixture({ messages: [], hasMore: false }))

      await rejection
    },
  )

  it("strips the transport receipt before returning a cache-safe page", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({
      messages: [],
      hasMore: false,
      surfaceReceipt: { channelId: "ch_1", surfaceKind: "channel" },
    }))

    const { client } = await createCommunityQueryOwner()
    const page = await channelMessagesQueryFn("ch_1")({
      client,
      pageParam: { mode: "newest" },
    })

    expect(page).not.toHaveProperty("surfaceReceipt")
  })

  it("passes TanStack's AbortSignal to apiFetch", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    const controller = new AbortController()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMore: false, latestSeq: 0 }))

    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("ch_abort")({
      client,
      pageParam: { mode: "newest" },
      signal: controller.signal,
    })

    controller.abort()
    expect(apiFetchMock.mock.calls.at(-1)?.[1].signal.aborted).toBe(true)
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/community/channels/ch_abort/messages?includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })

  it("populates queryClient at communityKeys.channelMessages(channelId)", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [messageResourceFixture({ id: "m_1", channelId: "ch_1" })], hasMore: false }))
    const { client: qc } = await createCommunityQueryOwner()
    const key = communityKeys.channelMessages("ch_1")
    await qc.infiniteQuery({
      queryKey: key,
      queryFn: channelMessagesQueryFn("ch_1"),
      initialPageParam: { mode: "newest" } as const,
      getNextPageParam: () => undefined,
    })
    expect(qc.getQueryData(key)).toBeDefined()
  })

  it("prefix invalidation includes anchored message windows", async () => {
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMore: false }))
    const { client: qc } = await createCommunityQueryOwner()
    const cursorKey = communityKeys.channelMessagesWindow("ch_1", { mode: "anchor", anchor: "m1" })
    await qc.query({ queryKey: cursorKey, queryFn: () => apiFetchMock() })
    expect(qc.getQueryData(cursorKey)).toBeDefined()

    await qc.invalidateQueries({ queryKey: communityKeys.channelMessages("ch_1") })
    expect(qc.getQueryState(cursorKey)?.isInvalidated).toBe(true)
  })
})

describe("shared DM message window transport", () => {
  it("strips the authoritative receipt before QueryClient storage", async () => {
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({
      messages: [],
      hasMore: false,
      surfaceReceipt: { channelId: "dm_1", surfaceKind: "dm" },
    }))
    const { client: qc } = await createCommunityQueryOwner()
    const key = communityKeys.dmMessages("dm_1")

    await qc.infiniteQuery({ ...messageWindowOptions(qc, "dm_1", { mode: "newest" }), select: undefined })

    const data = qc.getQueryData<InfiniteData<Record<string, unknown>>>(key)
    expect(data?.pages[0]).not.toHaveProperty("surfaceReceipt")
  })

  it("passes TanStack's AbortSignal to apiFetch", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    const controller = new AbortController()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMore: false, latestSeq: 0 }))

    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("dm_abort")({
      client,
      pageParam: { mode: "newest" },
      signal: controller.signal,
    })

    controller.abort()
    expect(apiFetchMock.mock.calls.at(-1)?.[1].signal.aborted).toBe(true)
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/community/channels/dm_abort/messages?includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })

  it("newest → no query params", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMore: false, latestSeq: 0 }))
    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("dm_1")({ client, signal: new AbortController().signal, pageParam: { mode: "newest" } })
    expect(apiFetchMock).toHaveBeenLastCalledWith("/api/community/channels/dm_1/messages?includeRefs=1", expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }))
  })

  it("older cursor → ?cursor", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [], hasMore: false, latestSeq: 0 }))
    const { client } = await createCommunityQueryOwner()
    await channelMessagesQueryFn("dm_1")({
      client,
      signal: new AbortController().signal,
      pageParam: { mode: "older", cursor: "cur_1" },
    })
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/community/channels/dm_1/messages?cursor=cur_1&includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })

  it("fetchNextPage (older) produces a new page under the same infinite key", async () => {
    apiFetchMock
      .mockResolvedValueOnce(messageReadPageFixture({ messages: [messageResourceFixture({ id: "m_1", channelId: "dm_1" })], hasMore: true, cursor: "cur_1", latestSeq: 1 }))
      .mockResolvedValueOnce(messageReadPageFixture({ messages: [messageResourceFixture({ id: "m_2", channelId: "dm_1", seq: 2 })], hasMore: false, latestSeq: 1 }))
    const { client: qc } = await createCommunityQueryOwner()
    const key = communityKeys.dmMessages("dm_1")
    await qc.infiniteQuery({
      ...messageWindowOptions(qc, "dm_1", { mode: "newest" }),
      select: undefined,
      pages: 2,
    })
    const data = qc.getQueryData<InfiniteData<{ messages: unknown[] }>>(key)
    expect(data?.pages).toHaveLength(2)
  })
})

describe("message hooks — common entry publication", () => {
  it("qualifies mounted Channel and DM windows with one resource each", async () => {
    const { useDmMessages, useMessages } = await loadHook()
    const { client: queryClient } = await createCommunityQueryOwner()
    apiFetchMock.mockImplementation(async (url: string) =>
      conversationEntryFromChannel({
        id: url.includes("ch_receipt") ? "ch_receipt" : "dm_receipt",
        serverId: url.includes("ch_receipt") ? "server" : null,
        type: url.includes("ch_receipt") ? "text" : "dm",
        name: null,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: null,
        lastMessageAt: null,
        archived: false,
        createdAt: "2026-10-01T00:00:00Z",
      }),
    )

    function useReceiptQueries() {
      useMessages("ch_receipt", {
        serverId: "server",
      })
      useDmMessages("dm_receipt")
    }
    function QueryWrapper({ children }: PropsWithChildren) {
      return createElement(QueryClientProvider, { client: queryClient }, children)
    }
    renderHook(useReceiptQueries, { wrapper: QueryWrapper })
    await waitFor(() => {
      expect(queryClient.getQueryState(communityKeys.channelMessages("ch_receipt"))?.status)
        .toBe("success")
      expect(queryClient.getQueryState(communityKeys.dmMessages("dm_receipt"))?.status)
        .toBe("success")
    })
  })
})

describe("messageMatchesTag", () => {
  it("keeps untagged live rows out of tagged forum variants", async () => {
    const { messageMatchesTag } = await loadHook()
    const untagged = { id: "m1", type: "chat", thread: { tags: [] } } as unknown as Msg
    const tagged = { id: "m2", type: "chat", thread: { tags: ["bug"] } } as unknown as Msg

    expect(messageMatchesTag(untagged, null)).toBe(true)
    expect(messageMatchesTag(untagged, "bug")).toBe(false)
    expect(messageMatchesTag(tagged, "bug")).toBe(true)
  })
})

// ── mergeMessagesPages reducer ──────────────────────────────────────────
//
// Pages may arrive out of order — anchor first, then interleaved
// older/newer fetches. The reducer sorts across ALL pages by
// (createdAt, id) and dedupes by id so the visible message list is
// always in chronological ASC regardless of fetch sequence.

describe("mergeMessagesPages", () => {
  it("sorts across pages by (createdAt, id) ASC", async () => {
    const { mergeMessagesPages } = await loadHook()
    const pages = [
      {
        messages: [
          { id: "m_3", createdAt: "2026-07-01T00:00:03.000Z" },
          { id: "m_4", createdAt: "2026-07-01T00:00:04.000Z" },
        ],
        hasMoreOlder: false,
        hasMoreNewer: false,
      },
      {
        messages: [
          { id: "m_1", createdAt: "2026-07-01T00:00:01.000Z" },
          { id: "m_2", createdAt: "2026-07-01T00:00:02.000Z" },
        ],
        hasMore: false,
      },
    ]
    const merged = mergeMessagesPages(pages)
    expect(merged.map((m) => m.id)).toEqual(["m_1", "m_2", "m_3", "m_4"])
  })

  it("dedupes by id (keeps first occurrence in sorted order)", async () => {
    const { mergeMessagesPages } = await loadHook()
    const pages = [
      {
        messages: [
          { id: "m_1", createdAt: "2026-07-01T00:00:01.000Z" },
          { id: "m_2", createdAt: "2026-07-01T00:00:02.000Z" },
        ],
      },
      {
        messages: [
          { id: "m_2", createdAt: "2026-07-01T00:00:02.000Z" },
          { id: "m_3", createdAt: "2026-07-01T00:00:03.000Z" },
        ],
      },
    ]
    const merged = mergeMessagesPages(pages)
    expect(merged.map((m) => m.id)).toEqual(["m_1", "m_2", "m_3"])
  })

  it("stable sort — equal createdAt tiebreaks on id", async () => {
    const { mergeMessagesPages } = await loadHook()
    const pages = [
      {
        messages: [
          { id: "m_b", createdAt: "2026-07-01T00:00:01.000Z" },
          { id: "m_a", createdAt: "2026-07-01T00:00:01.000Z" },
        ],
      },
    ]
    const merged = mergeMessagesPages(pages)
    expect(merged.map((m) => m.id)).toEqual(["m_a", "m_b"])
  })

  it("handles empty pages array", async () => {
    const { mergeMessagesPages } = await loadHook()
    expect(mergeMessagesPages([])).toEqual([])
  })
})


describe("bounded messages publication", () => {
  it.each(["cold", "known", "late-lineage"] as const)("rejects a %s child response after parent retirement without publishing body, window or navigation", async (lineage) => {
    const { channelMessagesQueryFn } = await loadHook()
    const { retireCommunityChannelReading, assertCommunityLiveSnapshotTokenCurrent, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    const { client, registry, runtime } = await createCommunityQueryOwner()
    runtime.ws.actions.rememberChannelAccess(null, "sibling-dm")
    const sibling = captureCommunityLiveSnapshotToken(client, "sibling-dm")
    if (lineage === "known") runtime.ws.actions.rememberChannelAccess("server", "child", "parent")
    let resolve!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    const key = communityKeys.channelMessages("child")
    const request = client.infiniteQuery({
      queryKey: key,
      queryFn: channelMessagesQueryFn("child"),
      initialPageParam: { mode: "newest" } as const,
      getNextPageParam: () => undefined,
      retry: false,
    })
    const rejected = lineage === "known" ? expect(request).rejects.toBeInstanceOf(CancelledError) : expect(request).rejects.toMatchObject({ name: "AbortError" })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    retireCommunityChannelReading(registry, "parent", { reason: "read-denied", serverId: "server" })
    if (lineage === "late-lineage") runtime.ws.actions.observeChannelScope("server", "child", "parent")
    resolve(messageReadPageFixture({ messages: [messageResourceFixture({ channelId: "child", id: "late-child-message", type: "chat", seq: 1, authorId: "late-author", authorName: "Late", content: "private" })], hasMore: false, latestSeq: 1, surfaceReceipt: { channelId: "child", surfaceKind: "thread" } }))
    await rejected
    expect(registry.collections.messages.has("late-child-message")).toBe(false)
    expect(registry.collections.profiles.has("late-author")).toBe(false)
    expect(client.getQueryData(key)).toBeUndefined()
    expect(() => assertCommunityLiveSnapshotTokenCurrent(client, sibling, undefined)).not.toThrow()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: [messageResourceFixture({ channelId: "child", id: "fresh-child-message", type: "chat", seq: 2, authorId: "fresh-author", authorName: "Fresh", content: "fresh" })], hasMore: false, latestSeq: 2 }))
    await client.infiniteQuery({
      queryKey: key,
      queryFn: channelMessagesQueryFn("child"),
      initialPageParam: { mode: "newest" } as const,
      getNextPageParam: () => undefined,
      retry: false,
    })
    expect(registry.collections.messages.has("fresh-child-message")).toBe(true)
    expect(client.getQueryData(key)).toBeDefined()
  })

  it("publishes an already-qualified sibling DM response across an unrelated parent retirement", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    const { retireCommunityChannelReading } = await import("@/lib/community-db/sync")
    const { client, registry, runtime } = await createCommunityQueryOwner()
    runtime.ws.actions.rememberChannelAccess(null, "sibling-dm")
    let resolve!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    const request = channelMessagesQueryFn("sibling-dm")({ client, pageParam: { mode: "newest" } })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    retireCommunityChannelReading(registry, "parent", { reason: "read-denied", serverId: "server" })
    resolve(messageReadPageFixture({ messages: [messageResourceFixture({ channelId: "sibling-dm", id: "dm-message", type: "chat", seq: 1, authorId: "peer", authorName: "Peer", content: "current" })], hasMore: false, latestSeq: 1 }))
    await expect(request).resolves.toMatchObject({ messages: [{ id: "dm-message" }] })
    expect(registry.collections.messages.has("dm-message")).toBe(true)
    expect(registry.collections.profiles.get("peer")).toMatchObject({ id: "peer", name: "Peer", discriminator: "0042", avatar: null, avatarVersion: 0 })
  })

  it("does not publish a late message, profile or navigation receipt after deadline failure", async () => {
    const { channelMessagesQueryFn } = await loadHook()
    const { client } = await createCommunityQueryOwner()
    let resolve!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    vi.useFakeTimers()
    const request = channelMessagesQueryFn("ch_deadline", null, { queryClient: client })({ client, signal: new AbortController().signal, pageParam: { mode: "newest" } })
    const rejected = expect(request).rejects.toBeInstanceOf(ConversationReadTimeoutError)
    await act(async () => { await vi.advanceTimersByTimeAsync(CONVERSATION_READ_TIMEOUT_MS) })
    await rejected
    expect(apiFetchMock.mock.calls[0][1].signal.aborted).toBe(true)
    await act(async () => {
      resolve(messageReadPageFixture({ messages: [messageResourceFixture({ channelId: "ch_deadline", id: "late_message", type: "chat", seq: 1, authorId: "late_author", authorName: "Late", content: "late" })], hasMore: false, latestSeq: 1, surfaceReceipt: { channelId: "ch_deadline", surfaceKind: "channel" } }))
      await vi.advanceTimersByTimeAsync(0)
    })
    const registry = getCommunityDbRegistry(client)!
    expect(registry.collections.messages.get("late_message")).toBeUndefined()
    expect(registry.collections.profiles.get("late_author")).toBeUndefined()
  })
})

describe("J16 history.paginate_older analytics span", () => {
  it("emits history.paginate_older with fetch/render/paint_gpu spans on ok, error on failure, and cancels on unmount", async () => {
    const capture = captureAnalyticsBeaconEvents()
    try {
      const { useMessages } = await loadHook()
      const { client, registry } = await createCommunityQueryOwner("viewer")
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client, registry }, children)
      const baseEntry = conversationEntryFixture()
      const olderMsg = {
        ...baseEntry.messages[0]!,
        id: "m0",
        seq: 0,
        content: "older",
        createdAt: "2026-10-01T00:00:00.000Z",
      }
      apiFetchMock.mockResolvedValueOnce(baseEntry)

      const { result, unmount } = renderHook(
        () => useMessages("c1", { serverId: "s1", viewerUserId: "viewer" }),
        { wrapper },
      )
      await waitFor(() => {
        expect(result.current.positionDataState).toBe("ready")
        expect(result.current.messages).toHaveLength(1)
        expect(result.current.hasMoreOlder).toBe(true)
      })

      // 1. Successful scroll-up pagination emits ok + fetch/render/paint_gpu spans
      apiFetchMock.mockResolvedValueOnce(
        messageReadPageFixture({
          messages: [olderMsg],
          hasMoreOlder: true,
          hasMoreNewer: false,
          olderCursor: "older_2",
          latestSeq: 1,
        }),
      )
      let req!: ReturnType<typeof result.current.fetchOlder>
      await act(async () => {
        req = result.current.fetchOlder()
        expect(req.accepted).toBe(true)
        if (req.accepted) await req.completed
      })
      await waitFor(async () => {
        const events = await capture.flushAndRead()
        expect(events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            kind: "operation",
            name: HISTORY_PAGINATE_OLDER_EVENT,
            surface: "channel",
            target: "scroll_up",
            outcome: "ok",
          }),
          expect.objectContaining({
            kind: "operation",
            name: "ui.span.fetch",
            surface: HISTORY_PAGINATE_OLDER_EVENT,
            target: "fetch",
            outcome: "ok",
          }),
          expect.objectContaining({
            kind: "operation",
            name: "ui.span.render",
            surface: HISTORY_PAGINATE_OLDER_EVENT,
            target: "render",
            outcome: "ok",
          }),
          expect.objectContaining({
            kind: "operation",
            name: "ui.span.paint_gpu",
            surface: HISTORY_PAGINATE_OLDER_EVENT,
            target: "paint_gpu",
            outcome: "ok",
          }),
        ]))
      })

      // 2. Failed scroll-up pagination emits error outcome under the same operation event
      apiFetchMock.mockRejectedValueOnce(new Error("history unavailable"))
      await act(async () => {
        const failed = result.current.fetchOlder()
        expect(failed.accepted).toBe(true)
        if (failed.accepted) expect(await failed.completed).toEqual({ status: "error" })
      })
      const errorEvents = await capture.flushAndRead()
      expect(errorEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: "operation",
          name: HISTORY_PAGINATE_OLDER_EVENT,
          surface: "channel",
          target: "scroll_up",
          outcome: "error",
        }),
      ]))

      // 3. Unmounting mid-flight cancels the pending pagination timer without emitting
      apiFetchMock.mockReturnValueOnce(new Promise(() => {}))
      act(() => {
        const inflight = result.current.fetchOlder()
        expect(inflight.accepted).toBe(true)
      })
      expect(peekAnalyticsTimerToken(HISTORY_PAGINATE_OLDER_EVENT, "c1:3")).toBeGreaterThan(0)
      unmount()
      expect(peekAnalyticsTimerToken(HISTORY_PAGINATE_OLDER_EVENT, "c1:3")).toBe(0)
      const retiredEvents = await capture.flushAndRead()
      expect(retiredEvents.filter((e) => e.name === HISTORY_PAGINATE_OLDER_EVENT)).toEqual([])
      void client
    } finally {
      capture.restore()
    }
  })

  it("tracks underfill (fillHistory) cancellation and error under history.paginate_older", async () => {
    const capture = captureAnalyticsBeaconEvents()
    try {
      const { useMessages } = await loadHook()
      const { client, registry } = await createCommunityQueryOwner("viewer")
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client, registry }, children)
      const fillEntry = conversationEntryFixture()
      const row = fillEntry.messages[0]!
      fillEntry.page = {
        ...fillEntry.page,
        olderCursor: `${row.createdAt}|${row.id}`,
        hasMoreOlder: true,
      }
      apiFetchMock.mockResolvedValueOnce(fillEntry)
      const fillHook = renderHook(
        () => useMessages("c1", { serverId: "s1", viewerUserId: "viewer" }),
        { wrapper },
      )
      await waitFor(() => expect(fillHook.result.current.fillHistory).toBeDefined())

      apiFetchMock.mockRejectedValueOnce(new CancelledError())
      await act(async () => {
        const req = fillHook.result.current.fillHistory!()
        expect(req.accepted).toBe(true)
        if (req.accepted) expect(await req.completed).toEqual({ status: "retired" })
      })
      const retiredEvents = await capture.flushAndRead()
      expect(retiredEvents.filter((e) => e.name === HISTORY_PAGINATE_OLDER_EVENT)).toEqual([])

      apiFetchMock.mockRejectedValueOnce(new Error("underfill failed"))
      await act(async () => {
        const req = fillHook.result.current.fillHistory!()
        expect(req.accepted).toBe(true)
        if (req.accepted) expect(await req.completed).toEqual({ status: "error" })
      })
      expect(await capture.flushAndRead()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: "operation",
          name: HISTORY_PAGINATE_OLDER_EVENT,
          surface: "channel",
          target: "underfill",
          outcome: "error",
        }),
      ]))
      fillHook.unmount()
    } finally {
      capture.restore()
    }
  })

  it("P2-2: cancels settled history.paginate_older timer on rapid c1 -> c2 channel switch before paint", async () => {
    const queuedRafs: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queuedRafs.push(cb)
      return queuedRafs.length
    }) as typeof window.requestAnimationFrame
    window.cancelAnimationFrame = ((id: number) => {
      queuedRafs[id - 1] = () => {}
    }) as typeof window.cancelAnimationFrame
    const capture = captureAnalyticsBeaconEvents()
    try {
      const { useMessages } = await loadHook()
      const { client, registry } = await createCommunityQueryOwner("viewer")
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client, registry }, children)
      const c1Entry = conversationEntryFixture()
      const row = c1Entry.messages[0]!
      c1Entry.page = {
        ...c1Entry.page,
        olderCursor: `${row.createdAt}|${row.id}`,
        hasMoreOlder: true,
      }
      const c2Entry = conversationEntryFixture()
      c2Entry.channel = { ...c2Entry.channel, id: "c2" }
      c2Entry.messages = c2Entry.messages.map((m) => ({ ...m, id: `c2_${m.id}`, channelId: "c2" }))

      apiFetchMock.mockResolvedValueOnce(c1Entry)
      const hook = renderHook(
        ({ ch }: { ch: string }) => useMessages(ch, { serverId: "s1", viewerUserId: "viewer" }),
        { initialProps: { ch: "c1" }, wrapper },
      )
      await waitFor(() => expect(hook.result.current.hasMoreOlder).toBe(true))

      const olderRow = messageResourceFixture({
        id: "m_old_c1",
        channelId: "c1",
        seq: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      })
      apiFetchMock.mockResolvedValueOnce(
        messageReadPageFixture({
          messages: [olderRow],
          hasMoreOlder: false,
          hasMoreNewer: true,
          olderCursor: null,
          latestSeq: 1,
        }),
      )
      apiFetchMock.mockResolvedValueOnce(c2Entry)

      await act(async () => {
        const req = hook.result.current.fetchOlder()
        expect(req.accepted).toBe(true)
        if (req.accepted) expect((await req.completed).status).toBe("success")
        // Rapidly switch c1 -> c2 before double-rAF paints c1
        hook.rerender({ ch: "c2" })
      })
      for (const cb of queuedRafs.splice(0)) cb(performance.now())
      for (const cb of queuedRafs.splice(0)) cb(performance.now())

      const events = await capture.flushAndRead()
      expect(events.filter((e) => e.name === HISTORY_PAGINATE_OLDER_EVENT)).toEqual([])
      expect(peekAnalyticsTimerToken(HISTORY_PAGINATE_OLDER_EVENT, "c1:1")).toBe(0)
      hook.unmount()
    } finally {
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
      capture.restore()
    }
  })

  it("P1-3: cancels pending J23 bot.reply_ttft on channel switch away and emits nothing on return", async () => {
    const capture = captureAnalyticsBeaconEvents()
    try {
      const { BOT_REPLY_TTFT_EVENT } = await import("@alook/shared/analytics")
      const {
        observeBotReplyFirstDelta,
        startBotReplyTtftForNonce,
      } = await import("@/lib/community/analytics/bot-interaction-spans")
      const { useMessages } = await loadHook()
      const { client, registry } = await createCommunityQueryOwner("viewer")
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client, registry }, children)
      const c1Entry = conversationEntryFixture()
      const c2Entry = conversationEntryFixture()
      c2Entry.channel = { ...c2Entry.channel, id: "c2" }
      c2Entry.messages = c2Entry.messages.map((m) => ({ ...m, id: `c2_${m.id}`, channelId: "c2" }))

      registry.collections.profiles.utils.writeUpsert({
        id: "bot_1",
        name: "Claudette",
        discriminator: "5211",
        avatar: null,
        avatarVersion: 0,
        kind: "bot",
      })
      client.setQueryData(communityKeys.members("s1"), {
        pages: [{ members: [{ userId: "bot_1", isBot: true }] }],
        pageParams: [null],
      })

      apiFetchMock.mockResolvedValueOnce(c1Entry).mockResolvedValueOnce(c2Entry)
      const hook = renderHook(
        ({ ch }: { ch: string }) => useMessages(ch, { serverId: "s1", viewerUserId: "viewer" }),
        { initialProps: { ch: "c1" }, wrapper },
      )
      await waitFor(() => expect(hook.result.current.positionDataState).toBe("ready"))

      const token = startBotReplyTtftForNonce(client, { kind: "channel", id: "c1", serverId: "s1" }, "n_away", {
        content: "hi @Claudette#5211",
        authorId: "viewer",
      })
      expect(token).toBeGreaterThan(0)
      expect(peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, "c1")).toBe(token)

      // Switch away c1 -> c2: pending bot.reply_ttft must cancel immediately
      act(() => { hook.rerender({ ch: "c2" }) })
      expect(peekAnalyticsTimerToken(BOT_REPLY_TTFT_EVENT, "c1")).toBe(0)

      // Bot replies while user is away -> must NOT arm fetch_ready; returning to c1 must emit 0 events
      expect(observeBotReplyFirstDelta(client, "c1", "bot_1", "viewer", "s1")).toBe(false)
      act(() => { hook.rerender({ ch: "c1" }) })
      const events = await capture.flushAndRead()
      expect(events.filter((e) => e.name === BOT_REPLY_TTFT_EVENT)).toEqual([])
      hook.unmount()
    } finally {
      capture.restore()
    }
  })
})
