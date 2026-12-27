import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import type { ForumThread } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { ForumSurface } from "./forum-surface"

const mocks = vi.hoisted(() => ({ readPage: vi.fn(), initialPage: null as { posts: ForumThread[]; hasMore: boolean; nextCursor: string | null } | null }))
const post: ForumThread = {
  id: "existing-post",
  name: "Existing post",
  messageCount: 1,
  lastMessageAt: "2026-10-09T00:00:00.000Z",
  parent: { authorName: "Alice", text: "Body" },
  authorId: "alice",
  authorAvatar: "A",
  authorAvatarVersion: 0,
  openerMessageId: "opener",
  tags: [],
  preview: "Body",
  participants: [],
  participantCount: 1,
}
const defaultPage: { posts: ForumThread[]; hasMore: boolean; nextCursor: string | null } = {
  posts: [post],
  hasMore: true,
  nextCursor: "older",
}
const queryKey = ["forum-pagination-error"]

vi.mock("@/hooks/community/use-forum-feed", async () => {
  const { useInfiniteQuery } = await import("@tanstack/react-query")
  return { useForumFeed: () => {
    const seed = mocks.initialPage ?? defaultPage
    const query = useInfiniteQuery({
      queryKey, queryFn: mocks.readPage, initialPageParam: null as string | null,
      initialData: { pages: [seed], pageParams: [null] },
      getNextPageParam: (lastPage: typeof defaultPage) => lastPage.hasMore ? lastPage.nextCursor : undefined,
      staleTime: Infinity, retry: 1, retryDelay: 0,
    })
    return {
      ...query, displayReady: true, posts: query.data.pages.flatMap(value => value.posts), tag: "All", selectionReady: true,
      availableTags: [], selectTag: vi.fn(), hasMoreOlder: query.hasNextPage,
      isFetchingOlder: query.isFetchingNextPage, fetchOlder: () => { void query.fetchNextPage() },
    }
  } }
})
vi.mock("@/hooks/community/use-conversation-entry", () => ({
  useConversationEntry: () => ({ snapshot: { lastReadSeq: 0 }, isFetching: false, error: null, retrying: false }),
}))
vi.mock("@/hooks/community/use-read-observer", () => ({ useTimelineReadObserver: vi.fn() }))
vi.mock("@/lib/community-db/projections", async (load) => ({
  ...await load<typeof import("@/lib/community-db/projections")>(),
  useCanonicalProfilesByUserId: () => new Map(),
}))
vi.mock("@tanstack/react-virtual", async (load) => ({
  ...await load<typeof import("@tanstack/react-virtual")>(),
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string | number }) => ({
    range: count ? { startIndex: 0, endIndex: count - 1 } : null,
    options: { scrollMargin: 0 }, scrollToIndex: vi.fn(), getTotalSize: () => count * 160,
    containerRef: vi.fn(),
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
      key: getItemKey(index), index, start: index * 160, end: (index + 1) * 160, size: 160, lane: 0,
    })), measureElement: vi.fn(),
  }),
}))

describe("ForumSurface retained posts pagination", () => {
  afterEach(() => {
    mocks.readPage.mockReset()
    mocks.initialPage = null
  })

  it("keeps posts and stops at the boundary after native Query retries fail, then accepts recovery", async () => {
    mocks.readPage.mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(() => new Promise(() => {}))
    const client = new QueryClient()
    let failedCycle = false
    const unsubscribe = client.getQueryCache().subscribe(event => {
      if (event.query.state.status === "error" && event.query.state.fetchStatus === "idle") failedCycle = true
    })
    const tree = () => React.createElement(QueryClientProvider, { client },
      React.createElement(ForumSurface, { serverId: "server", forumChannelId: "forum", members: [], onOpenPost: vi.fn() }))
    const view = render(tree())
    try {
      await waitFor(() => expect(failedCycle).toBe(true))
      view.rerender(tree())
      expect(screen.getByTestId(tid.forumThreadTitleText(post.id))).toHaveTextContent("Existing post")
      expect(screen.queryByRole("alert")).toBeNull()
      expect(mocks.readPage).toHaveBeenCalledTimes(2)
      expect(client.getQueryState(queryKey)).toEqual(expect.objectContaining({ status: "error", fetchStatus: "idle" }))

      mocks.readPage.mockResolvedValueOnce({ ...defaultPage, hasMore: false })
      await act(async () => { await client.refetchQueries({ queryKey, exact: true }) })
      expect(mocks.readPage).toHaveBeenCalledTimes(3)
      expect(client.getQueryState(queryKey)).toEqual(expect.objectContaining({ status: "success", fetchStatus: "idle" }))
      expect(screen.getByTestId(tid.forumThreadTitleText(post.id))).toHaveTextContent("Existing post")
    } finally {
      view.unmount()
      unsubscribe()
      client.clear()
    }
  })

  it("stops automatic cursor pagination while client-side searchQuery is active and resumes when cleared", async () => {
    const postA: ForumThread = { ...post, id: "alpha-post", name: "Alpha discussion", openerMessageId: "opener-a" }
    const postB: ForumThread = { ...post, id: "beta-post", name: "Beta discussion", openerMessageId: "opener-b" }
    const postC: ForumThread = { ...post, id: "gamma-post", name: "Gamma discussion", openerMessageId: "opener-c" }
    const postD: ForumThread = { ...post, id: "delta-post", name: "Delta discussion", openerMessageId: "opener-d" }
    mocks.initialPage = { posts: [postA, postB], hasMore: true, nextCursor: "older-1" }

    let resolvePage2!: (value: typeof defaultPage) => void
    const page2Promise = new Promise<typeof defaultPage>((resolve) => { resolvePage2 = resolve })
    mocks.readPage
      .mockImplementationOnce(() => page2Promise)
      .mockResolvedValueOnce({ posts: [postD], hasMore: false, nextCursor: null })

    const client = new QueryClient()
    const tree = () => React.createElement(QueryClientProvider, { client },
      React.createElement(ForumSurface, { serverId: "server", forumChannelId: "forum", members: [], onOpenPost: vi.fn() }))
    const view = render(tree())
    try {
      // Mount triggers page 2 at boundary { count: 2, key: "beta-post" }.
      await waitFor(() => expect(mocks.readPage).toHaveBeenCalledTimes(1))
      mocks.readPage.mockClear()

      const searchInput = screen.getByLabelText("Filter forum posts")
      // Sparse search changes visible count (2 -> 1) and boundary key ("beta-post" -> "alpha-post").
      act(() => { fireEvent.change(searchInput, { target: { value: "Alpha" } }) })
      // Resolve in-flight page 2 with another non-matching post while hasMore remains true:
      // without the searchQuery gate, count=1 / key="alpha-post" would immediately trigger another readPage call.
      await act(async () => {
        resolvePage2({ posts: [postC], hasMore: true, nextCursor: "older-2" })
        await page2Promise
      })
      await act(async () => { await Promise.resolve() })
      expect(mocks.readPage).not.toHaveBeenCalled()

      // Switching to a different sparse match changes the boundary key ("alpha-post" -> "beta-post") while idle.
      act(() => { fireEvent.change(searchInput, { target: { value: "Beta" } }) })
      await act(async () => { await Promise.resolve() })
      expect(mocks.readPage).not.toHaveBeenCalled()

      // Zero-match search must also keep pagination paused.
      act(() => { fireEvent.change(searchInput, { target: { value: "no-match-zzz" } }) })
      await act(async () => { await Promise.resolve() })
      expect(mocks.readPage).not.toHaveBeenCalled()

      // Clearing searchQuery restores full unfiltered list (count=3, key="gamma-post") and resumes pagination.
      act(() => { fireEvent.change(searchInput, { target: { value: "" } }) })
      await waitFor(() => expect(mocks.readPage).toHaveBeenCalledTimes(1))
      expect(await screen.findByTestId(tid.forumThreadTitleText(postD.id))).toHaveTextContent("Delta discussion")
    } finally {
      view.unmount()
      client.clear()
    }
  })
})
