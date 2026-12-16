import { createElement, type PropsWithChildren } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { forumConversationEntryFixture } from "@/test/conversation-entry-fixtures"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { communityKeys } from "@/lib/query-keys"
import { conversationEntryOptions } from "@/lib/community/navigation/conversation-entry"
import { prefetchStaleForumFeed, useForumFeed } from "./use-forum-feed"
import { useConversationEntry } from "./use-conversation-entry"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async original => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: load }))
vi.mock("./use-channel-panels", () => ({ useForumTags: () => ({ data: { tags: [] }, isSuccess: true }) }))
beforeEach(() => { load.mockReset(); localStorage.clear() })

describe("forum common entry", () => {
  it.each([false, true])("joins metadata, pointer and actual first feed in one GET, including confirmed empty=%s", async empty => {
    const owner = await createCommunityQueryOwner()
    load.mockResolvedValue(forumConversationEntryFixture("c1", "s1", empty))
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))
    const view = renderHook(() => ({ feed: useForumFeed("s1", "c1"), entry: useConversationEntry({ channelId: "c1", serverId: "s1" }) }), { wrapper })
    await waitFor(() => expect(view.result.current.feed.data).toBeDefined())
    await waitFor(() => expect(view.result.current.entry.snapshot?.lastReadMessageId).toBe("m1"))
    expect(view.result.current.feed.posts.map(post => post.name)).toEqual(empty ? [] : ["Body"])
    expect(view.result.current.feed.isLoading).toBe(false)
    expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?entry=1&window=tail&includeRefs=1"])
    view.rerender()
    expect(load).toHaveBeenCalledOnce()
    view.unmount()
  })
})

describe("forum native page demand", () => {
  it("reuses a held cursor operation across repeated demands and renders before advancing the cursor", async () => {
    const owner = await createCommunityQueryOwner()
    const entry = forumConversationEntryFixture()
    entry.forumFeed!.page = { hasMore: true, nextCursor: "older-2" }
    type Page = NonNullable<typeof entry.forumFeed>
    const page = (id: string, cursor: string | null): Page => ({
      ...entry.forumFeed!,
      threads: [{ ...entry.forumFeed!.threads[0], id, parentMessageId: `opener-${id}`, createdAt: `2026-09-${id === "t2" ? "29" : "28"}T00:00:00.000Z` }],
      included: { ...entry.forumFeed!.included, messages: [{ ...entry.forumFeed!.included.messages[0], id: `opener-${id}`, content: id, seq: id === "t2" ? 2 : 3 }] },
      page: { hasMore: cursor !== null, nextCursor: cursor },
    })
    let release!: (value: Page) => void
    const held = new Promise<Page>((resolve) => { release = resolve })
    const requests: Array<{ cursor: string | null; signal: AbortSignal }> = []
    load.mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
      if (path.includes("/messages?entry=1")) return Promise.resolve(entry)
      if (path.includes("/threads?")) {
        const cursor = new URL(path, "https://local").searchParams.get("cursor")
        requests.push({ cursor, signal: options!.signal! })
        return cursor === "older-2" ? held : Promise.resolve(page("t3", null))
      }
      throw new Error(`Unexpected request: ${path}`)
    })
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))
    const view = renderHook(() => useForumFeed("s1", "c1"), { wrapper })
    await waitFor(() => expect(view.result.current.posts.map(({ id }) => id)).toEqual(["t1"]))
    const append = view.result.current.fetchOlder
    act(() => { append() })
    await waitFor(() => expect(requests).toHaveLength(1))
    await act(async () => {
      view.rerender()
      append()
      view.result.current.fetchOlder()
      append()
      await Promise.resolve()
    })
    expect(view.result.current.fetchOlder).toBe(append)
    expect(requests).toHaveLength(1)
    expect(requests[0].signal.aborted).toBe(false)
    await act(async () => { release(page("t2", "older-3")) })
    await waitFor(() => expect(view.result.current.posts.map(({ id }) => id)).toEqual(["t1", "t2"]))
    act(() => { view.result.current.fetchOlder() })
    await waitFor(() => expect(view.result.current.posts.map(({ id }) => id)).toEqual(["t1", "t2", "t3"]))
    expect(requests.map(({ cursor }) => cursor)).toEqual(["older-2", "older-3"])
    expect(view.result.current.hasMoreOlder).toBe(false)
    view.unmount()
  })

  it("avoids duplicate page-1 /threads on warm return past 5s while preserving manual refetch and WS invalidation", async () => {
    const owner = await createCommunityQueryOwner()
    const entry = forumConversationEntryFixture("c1", "s1", false)
    load.mockImplementation((path: string) => {
      if (path.includes("/messages?entry=1")) return Promise.resolve(entry)
      if (path.includes("/threads?")) return Promise.resolve(entry.forumFeed)
      throw new Error(`Unexpected request: ${path}`)
    })
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))

    const first = renderHook(() => useForumFeed("s1", "c1"), { wrapper })
    await waitFor(() => expect(first.result.current.posts.map(post => post.id)).toEqual(["t1"]))
    expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?entry=1&window=tail&includeRefs=1"])
    first.unmount()

    // Age both entry and forumFeed past 5s and verify hover prefetch skips non-invalidated cache.
    const staleAt = Date.now() - 60_000
    const entryKey = conversationEntryOptions(owner.client, { channelId: "c1", serverId: "s1" }).queryKey
    const feedKey = communityKeys.forumFeed("c1", null)
    owner.client.setQueryData(entryKey, owner.client.getQueryData(entryKey), { updatedAt: staleAt })
    owner.client.setQueryData(feedKey, owner.client.getQueryData(feedKey), { updatedAt: staleAt })
    load.mockClear()

    prefetchStaleForumFeed(owner.client, "c1")
    await act(async () => { await Promise.resolve() })
    expect(load).not.toHaveBeenCalled()

    // Warm return: entry verifies online, without firing a duplicate concurrent page-1 /threads GET.
    const second = renderHook(() => useForumFeed("s1", "c1"), { wrapper })
    await waitFor(() => expect(load.mock.calls.some(([url]) => String(url).includes("/messages?entry=1"))).toBe(true))
    await act(async () => { await Promise.resolve() })
    expect(load.mock.calls.filter(([url]) => String(url).includes("/threads?"))).toHaveLength(0)

    // Manual refetch() and WS threads invalidation still refresh via /threads?.
    await act(async () => { await second.result.current.refetch() })
    expect(load.mock.calls.filter(([url]) => String(url).includes("/threads?"))).toHaveLength(1)

    await act(async () => {
      await owner.client.invalidateQueries({ queryKey: communityKeys.threads("c1") })
    })
    await waitFor(() => expect(load.mock.calls.filter(([url]) => String(url).includes("/threads?"))).toHaveLength(2))
    second.unmount()

    // Hover prefetch still fires when the cached feed was explicitly invalidated.
    await owner.client.invalidateQueries({ queryKey: feedKey, exact: true, refetchType: "none" })
    prefetchStaleForumFeed(owner.client, "c1")
    await waitFor(() => expect(load.mock.calls.filter(([url]) => String(url).includes("/threads?"))).toHaveLength(3))
  })
})
