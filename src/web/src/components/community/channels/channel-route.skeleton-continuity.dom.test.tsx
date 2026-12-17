import React from "react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { tid } from "@/lib/community/testids"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"
import type { ForumThread, RenderMsg } from "@/lib/community/models/message"

const mocks = vi.hoisted(() => ({
  searchParams: "",
  routeModel: {
    server: {
      id: "server_1",
      name: "Server",
      categories: [
        {
          id: "cat_1",
          name: "Channels",
          channels: [
            { id: "text_1", name: "general", type: "text" as const, active: false, unread: false },
            { id: "forum_1", name: "ideas", type: "forum" as const, active: false, unread: false },
          ],
        },
      ],
    },
    channel: { id: "text_1", name: "general", type: "text" as const, active: false, unread: false } as Record<string, unknown> | null,
    parent: null as Record<string, unknown> | null,
    currentChannelMeta: null as Record<string, unknown> | null,
    isForum: false,
    isChild: false,
    isForumPostChild: false,
    isNotifyUnit: false,
    metaSettled: false,
    routeHydrated: false,
    windowReady: false,
    entryCanSend: true,
    archivedPostCanSend: undefined as boolean | undefined,
    routeLifecycle: "pending" as "pending" | "ready" | "terminal-error",
    skeletonSubtype: "text" as "unknown" | "text" | "forum" | "thread",
    layoutHint: {
      subtype: "text" as "unknown" | "text" | "forum" | "thread",
      parentChannelId: null as string | null,
      parentSubtype: "unknown" as "unknown" | "text" | "forum",
    },
    metadataError: false,
    retryingMetadata: false,
    retryMetadata: vi.fn(async () => {}),
    sharedResource: null,
  },
  feed: {
    messages: [] as RenderMsg[],
    isLoading: true,
    isPending: true,
    isError: false,
    isFetching: false,
    isFetchingOlder: false,
    isFetchingNewer: false,
    hasMore: false,
    hasMoreOlder: false,
    hasMoreNewer: false,
    historyStartKnown: true,
    initialDisplayReady: false,
    initialLoadError: null as Error | null,
    targetLoadError: null as Error | null,
    retryingInitialLoad: false,
    retryInitialLoad: vi.fn(),
    navigationBlocked: true,
    readSnapshot: undefined,
    readSnapshotFetching: false,
    entryBoundaryPending: false,
    newDividerBefore: undefined,
    newBoundary: undefined,
    latestSeq: 0,
    unreadCount: 0,
    scrollRootEl: null,
    setScrollRootEl: vi.fn(),
    refetch: vi.fn(async () => {}),
    fetchOlder: vi.fn(),
    fetchNewer: vi.fn(),
    jumpToPresent: vi.fn(),
    threads: [],
    threadsKnown: true,
    threadsLoading: false,
    threadsError: false,
    retryThreads: vi.fn(),
    pinned: [],
    pinnedKnown: true,
    pinnedLoading: false,
    pinnedError: false,
    retryPinned: vi.fn(),
  },
  forumFeed: {
    posts: [] as ForumThread[],
    isPending: true,
    isLoading: true,
    isError: false,
    error: null as Error | null,
    displayReady: false,
    initialLoadError: null as Error | null,
    selectionReady: true,
    tag: "All",
    selectTag: vi.fn(),
    tagsKnown: false,
    tagsError: false,
    retryTags: vi.fn(),
    availableTags: [] as string[],
    hasMoreOlder: false,
    isFetchingOlder: false,
    isFetching: false,
    fetchOlder: vi.fn(),
    refetch: vi.fn(async () => {}),
    sharedResource: null,
  },
  useChannelMessageFeed: vi.fn(),
  useThreadOpenerRouteGate: vi.fn(),
  commitCommunityChannelRoute: vi.fn(),
  forumBundleDelay: null as Promise<void> | null,
  threadSplitMode: "full" as "full" | "split" | "pending",
}))

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.searchParams),
  usePathname: () => "/c/channels/server_1/text_1",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))

vi.mock("../shell/community-me-routes-bundle", async () => {
  if (mocks.forumBundleDelay) await mocks.forumBundleDelay
  const [{ ForumChannelSurface }, { ThreadSplitParentSurface }] = await Promise.all([
    import("./forum/forum-channel-surface"),
    import("./thread-split-parent-surface"),
  ])
  return { ForumChannelSurface, ThreadSplitParentSurface }
})

vi.mock("@/hooks/community/use-channel-route-model", () => ({
  useChannelRouteModel: () => mocks.routeModel,
}))

vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: (opts: unknown) => {
    mocks.useChannelMessageFeed(opts)
    return mocks.feed
  },
}))

vi.mock("@/hooks/community/use-forum-feed", () => ({
  useForumFeed: () => mocks.forumFeed,
}))

vi.mock("@/hooks/community/use-conversation-entry", () => ({
  useConversationEntry: () => ({
    canRead: true,
    scope: { proof: { viewerId: "viewer_1", channelId: "forum_1", accessEpoch: 1, accountEpoch: 1, channelScopes: new Map() } },
    snapshot: { lastReadSeq: 0 },
    error: null,
    retrying: false,
    refetch: vi.fn(async () => {}),
  }),
}))

vi.mock("@/hooks/community/use-read-observer", () => ({
  useTimelineReadObserver: vi.fn(),
  isReadRectVisible: () => true,
}))

vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  THREAD_OPENER_HANDOFF_PARAM: "inboxThreadOpener",
  useThreadOpenerRouteGate: (opts: unknown) => {
    mocks.useThreadOpenerRouteGate(opts)
    return null
  },
  useClaimThreadOpenerReadHandoff: vi.fn(),
}))

vi.mock("@/hooks/community/use-forum-opener-hint", () => ({
  useForumOpenerHint: () => ({ data: null, isError: false, isSuccess: false, isFetching: false, refetch: vi.fn() }),
}))

vi.mock("@/hooks/community/use-notification-settings", () => ({
  useNotificationSettings: () => ({ channel: {}, server: {} }),
}))

vi.mock("@/hooks/community/use-channel-posters", () => ({
  useReadOnlyChannelPosters: () => ({
    isReadOnlyChannel: false,
    canPostInChannel: true,
    canManagePosters: false,
    noAccessUserIds: new Set<string>(),
    readOnlyPosters: undefined,
  }),
}))

vi.mock("@/hooks/community/mutations", () => ({
  useSendMessage: () => ({ mutateAsync: vi.fn() }),
  useUploadFile: () => ({ mutateAsync: vi.fn() }),
  useRenameChannel: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetChannelNotif: () => ({ mutate: vi.fn() }),
  useToggleReactionApi: () => vi.fn(),
  useAddReactionApi: () => vi.fn(),
  useDeleteMessage: () => ({ mutateAsync: vi.fn() }),
  useCreateThread: () => ({ mutateAsync: vi.fn() }),
  useToggleMark: () => vi.fn(),
  usePinMessage: () => ({ mutate: vi.fn() }),
  useUnpinMessage: () => ({ mutate: vi.fn() }),
  useCreateForumThread: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdatePostTags: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteForumThread: () => ({ mutate: vi.fn(), isPending: false }),
  usePinThread: () => ({ mutate: vi.fn(), isPending: false }),
}))

vi.mock("@/components/community/members/channel-member-view-model", () => ({
  useChannelMemberViewModel: () => ({
    myRole: "member",
    isPrivate: false,
    canShowLeaveChannel: false,
    onLeaveChannel: undefined,
    composerMembers: [],
    composerMentionCandidates: [],
    memberPanelProps: {},
    manageMembersDialog: null,
    resolveUserName: (id: string) => id,
  }),
}))

vi.mock("@/hooks/community/use-thread-split-mode", () => ({
  useThreadSplitMode: () => ({ modeMarkerRef: () => {}, mode: mocks.threadSplitMode }),
}))

vi.mock("@/hooks/community/use-split-parent-channel", () => ({
  useSplitParentChannel: vi.fn(),
}))

vi.mock("@/hooks/community/use-native-system-notifications", () => ({
  useNativeSystemNotificationConversationDismissal: vi.fn(),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
  useIsMobile: () => false,
}))

vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer_1", name: "Alice", avatar: "" }),
}))

vi.mock("@/components/community/shell/community-route-context", () => ({
  useCommunityRouteFrame: () => ({
    breakpoint: "desktop",
    frame: { revision: 1 },
    navigation: { entryIntent: null, replace: vi.fn(), push: vi.fn() },
  }),
}))

vi.mock("@/stores/community", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community")>()
  return {
    ...actual,
    useCurrentChannelId: () => "text_1",
    useUiHandlers: () => ({
      goBackMobile: vi.fn(),
      openProfile: vi.fn(),
      cancelPendingNavigation: vi.fn(),
    }),
  }
})

vi.mock("@/lib/community/navigation/last-community-route", () => ({
  commitCommunityChannelRoute: (...args: unknown[]) => mocks.commitCommunityChannelRoute(...args),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/projections")>()
  return {
    ...actual,
    useCanonicalMessagesById: () => new Map(),
    useRouteChannelProjection: () => undefined,
    useCanonicalIdentitiesByUserId: () => new Map(),
  }
})

vi.mock("@/components/community/messages/composer/composer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/community/messages/composer/composer")>()
  return {
    ...actual,
    Composer: () => <div data-testid="real-composer" />,
  }
})

vi.mock("@/components/community/channels/channel-following-bots", () => ({
  useConversationFollowingBots: () => ({ toggle: null, tray: null }),
}))

vi.mock("@/components/community/shell/community-panel", () => ({
  CommunityPanel: () => null,
}))

vi.mock("@/components/community/messages/message-context-sheet-lazy", () => ({
  LazyMessageContextSheet: () => null,
}))

vi.mock("@/components/community/messages/thread-opener", () => ({
  ThreadOpener: () => <div data-testid="thread-opener" />,
}))

vi.mock("@/components/community/channels/channel-header", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/community/channels/channel-header")>()
  return {
    ...actual,
    ChannelHeader: ({ channel }: { channel: string }) => <header data-testid="real-channel-header">{channel}</header>,
  }
})

import { ChannelRoute } from "./channel-route"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"

function trackBodySkeletonGroups(root: HTMLElement, selector: string) {
  const seen = new Set<Element>()
  const collect = () => {
    for (const group of root.querySelectorAll(selector)) {
      seen.add(group)
    }
  }
  collect()
  const observer = new MutationObserver(() => {
    collect()
  })
  observer.observe(root, { childList: true, subtree: true })
  return {
    seen,
    stop: () => observer.disconnect(),
  }
}

async function renderWithProviders(
  element: React.ReactElement,
  options: { strictMode?: boolean } = {},
) {
  const { client, runtime } = await createCommunityQueryOwner("viewer_1")
  const runtimeValue = { runtime }
  const wrap = (node: React.ReactElement) => {
    const content = (
      <QueryClientProvider client={client}>
        <CommunityRuntimeProvider value={runtimeValue}>{node}</CommunityRuntimeProvider>
      </QueryClientProvider>
    )
    return options.strictMode ? <React.StrictMode>{content}</React.StrictMode> : content
  }
  const view = render(wrap(element))
  return {
    ...view,
    rerenderRoute: (next: React.ReactElement) => view.rerender(wrap(next)),
  }
}

function makeMessage(id: string, seq: number, content: string): RenderMsg {
  return {
    id,
    type: "chat",
    seq,
    grouped: false,
    authorId: "author_1",
    authorName: "Bob",
    content,
    createdAt: "2026-12-15T10:00:00.000Z",
    reactions: [],
  }
}

function makeForumPost(id: string, name: string): ForumThread {
  return {
    id,
    name,
    messageCount: 1,
    lastMessageAt: "2026-12-15T10:00:00.000Z",
    parent: { authorId: "author_1", authorName: "Bob", text: name },
    authorId: "author_1",
    authorAvatar: "",
    authorAvatarVersion: 0,
    tags: [],
    preview: name,
    participants: [],
    participantCount: 1,
    openerMessageId: `msg_${id}`,
    parentSeq: 1,
    openerCreatedAt: "2026-12-15T10:00:00.000Z",
  }
}

beforeAll(async () => {
  await Promise.all([
    import("./forum/forum-channel-surface"),
    import("./thread-split-parent-surface"),
  ])
})

beforeEach(() => {
  vi.clearAllMocks()
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", NoopResizeObserver)
  mocks.forumBundleDelay = null
  mocks.searchParams = ""
  mocks.threadSplitMode = "full"
  Object.assign(mocks.routeModel, {
    channel: { id: "text_1", name: "general", type: "text", active: false, unread: false },
    parent: null,
    currentChannelMeta: null,
    isForum: false,
    isChild: false,
    isForumPostChild: false,
    isNotifyUnit: false,
    metaSettled: false,
    routeHydrated: false,
    windowReady: false,
    routeLifecycle: "pending",
    skeletonSubtype: "text",
    layoutHint: { subtype: "text", parentChannelId: null, parentSubtype: "unknown" },
    metadataError: false,
  })
  Object.assign(mocks.feed, {
    messages: [],
    isLoading: true,
    isPending: true,
    initialDisplayReady: false,
    initialLoadError: null,
    navigationBlocked: true,
  })
  Object.assign(mocks.forumFeed, {
    posts: [],
    isPending: true,
    isLoading: true,
    isError: false,
    displayReady: false,
    initialLoadError: null,
    selectionReady: true,
    tagsKnown: false,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("ChannelRoute skeleton continuity (MutationObserver anti-remount)", () => {
  it("keeps exactly 1 live message-scroller [data-skeleton-group] and 40px tail across !channelHydrated -> feed.isLoading -> revealed for text channels", async () => {
    const view = await renderWithProviders(<ChannelRoute serverParam="server_1" channelId="text_1" />)
    const tracker = trackBodySkeletonGroups(
      view.container,
      `[data-testid="${tid.messageScroller}"] [data-skeleton-group]`,
    )

    try {
      // Phase 1: !channelHydrated (metadata pending)
      expect(tracker.seen.size).toBe(1)
      const initialGroup = [...tracker.seen][0]!
      const initialTail = view.container.querySelector<HTMLElement>("[data-message-list-skeleton-tail]")
      expect(initialTail?.style.height).toBe(`${CONVERSATION_TAIL_SPACE_PX}px`)
      expect(view.container.querySelector(`[data-testid="${tid.messageScroller}"]`))
        .toHaveAttribute("data-composer-occlusion", String(CONVERSATION_TAIL_SPACE_PX))
      expect(mocks.useChannelMessageFeed).not.toHaveBeenCalled()
      expect(mocks.commitCommunityChannelRoute).not.toHaveBeenCalled()
      expect(screen.queryByTestId("real-composer")).not.toBeInTheDocument()

      // Phase 2: channelHydrated flips true while useMessages is still loading
      Object.assign(mocks.routeModel, {
        routeLifecycle: "ready",
        routeHydrated: true,
        windowReady: false,
      })
      act(() => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="text_1" />)
      })

      // Exact same [data-skeleton-group] node stays live; zero remounts, zero duplicate scroller testid!
      expect(tracker.seen.size).toBe(1)
      expect(view.container.querySelectorAll(`[data-testid="${tid.messageScroller}"]`)).toHaveLength(1)
      expect(view.container.querySelector(`[data-testid="${tid.messageScroller}"] [data-skeleton-group]`))
        .toBe(initialGroup)
      expect(view.container.querySelector<HTMLElement>("[data-message-list-skeleton-tail]")?.style.height)
        .toBe(`${CONVERSATION_TAIL_SPACE_PX}px`)

      // Phase 3: messages arrive -> skeleton unmounts cleanly and real surface reveals
      Object.assign(mocks.routeModel, { windowReady: true })
      Object.assign(mocks.feed, {
        messages: [makeMessage("m1", 1, "Hello world")],
        isLoading: false,
        isPending: false,
        initialDisplayReady: true,
        navigationBlocked: false,
      })
      act(() => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="text_1" />)
      })

      expect(tracker.seen.size).toBe(1)
      expect(screen.getByTestId("real-channel-header")).toHaveTextContent("general")
      expect(screen.getByTestId("real-composer")).toBeInTheDocument()
      expect(mocks.commitCommunityChannelRoute).toHaveBeenCalledWith("viewer_1", "server_1", "text_1")
    } finally {
      tracker.stop()
      view.unmount()
    }
  })

  it("keeps exactly 1 live scroller [data-skeleton-group] and blocks opener/composer leaks across !channelHydrated -> loading -> revealed for threads", async () => {
    Object.assign(mocks.routeModel, {
      channel: null,
      parent: { id: "text_1", name: "general", type: "text", active: false, unread: false },
      currentChannelMeta: null,
      isChild: true,
      routeLifecycle: "pending",
      routeHydrated: false,
      windowReady: false,
      skeletonSubtype: "thread",
      layoutHint: { subtype: "thread", parentChannelId: "text_1", parentSubtype: "text" },
    })

    const view = await renderWithProviders(<ChannelRoute serverParam="server_1" channelId="thread_1" />)
    const tracker = trackBodySkeletonGroups(
      view.container,
      `[data-testid="${tid.messageScroller}"] [data-skeleton-group]`,
    )

    try {
      expect(tracker.seen.size).toBe(1)
      const initialGroup = [...tracker.seen][0]!
      expect(mocks.useThreadOpenerRouteGate).not.toHaveBeenCalled()
      expect(mocks.useChannelMessageFeed).not.toHaveBeenCalled()
      expect(screen.queryByTestId("thread-opener")).not.toBeInTheDocument()
      expect(screen.queryByTestId("real-composer")).not.toBeInTheDocument()

      Object.assign(mocks.routeModel, {
        currentChannelMeta: { id: "thread_1", name: "Bug thread", parentChannelId: "text_1", parentMessageId: "m_parent" },
        routeLifecycle: "ready",
        routeHydrated: true,
        windowReady: false,
      })
      act(() => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="thread_1" />)
      })

      expect(tracker.seen.size).toBe(1)
      expect(view.container.querySelector(`[data-testid="${tid.messageScroller}"] [data-skeleton-group]`))
        .toBe(initialGroup)

      Object.assign(mocks.routeModel, { windowReady: true })
      Object.assign(mocks.feed, {
        messages: [makeMessage("tm1", 1, "Thread reply")],
        isLoading: false,
        isPending: false,
        initialDisplayReady: true,
        navigationBlocked: false,
      })
      act(() => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="thread_1" />)
      })

      expect(tracker.seen.size).toBe(1)
      expect(screen.getByTestId("real-channel-header")).toBeInTheDocument()
      expect(screen.getByTestId("real-composer")).toBeInTheDocument()
    } finally {
      tracker.stop()
      view.unmount()
    }
  })

  it("reveals forum recovery outside the inert shell when the surface import rejects", async () => {
    Object.assign(mocks.routeModel, {
      channel: { id: "forum_1", name: "ideas", type: "forum", active: false, unread: false },
      isForum: true,
      skeletonSubtype: "forum",
      layoutHint: { subtype: "forum", parentChannelId: null, parentSubtype: "unknown" },
    })
    const view = await renderWithProviders(<ChannelRoute serverParam="server_1" channelId="forum_1" />)
    try {
      expect(screen.getByTestId(tid.forumPostList)).toBeVisible()
      Object.assign(mocks.routeModel, { routeLifecycle: "ready", routeHydrated: true })
      const pending = Promise.withResolvers<void>()
      mocks.forumBundleDelay = pending.promise
      await act(async () => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="forum_1" />)
      })
      expect(screen.getByTestId(tid.forumPostList)).toBeVisible()
      await act(async () => pending.reject(new Error("Forum unavailable")))
      const retry = await screen.findByRole("button", { name: "Try again" })
      expect(retry).toBeVisible()
      expect(retry.closest('[inert], [aria-hidden="true"]')).toBeNull()
      expect(screen.queryByTestId(tid.forumPostList)).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it("keeps exactly 1 live forum post-list [data-skeleton-group] across !channelHydrated -> lazy ForumChannelSurface -> feed.isPending -> revealed", async () => {
    Object.assign(mocks.routeModel, {
      channel: { id: "forum_1", name: "ideas", type: "forum", active: false, unread: false },
      isForum: true,
      routeLifecycle: "pending",
      routeHydrated: false,
      windowReady: false,
      skeletonSubtype: "forum",
      layoutHint: { subtype: "forum", parentChannelId: null, parentSubtype: "unknown" },
    })

    const view = await renderWithProviders(<ChannelRoute serverParam="server_1" channelId="forum_1" />)
    const tracker = trackBodySkeletonGroups(
      view.container,
      `[data-testid="${tid.forumPostList}"] [data-skeleton-group]`,
    )

    try {
      // Phase 1: !channelHydrated -> 1 unified [data-skeleton-group] for the 3 post skeletons
      expect(tracker.seen.size).toBe(1)
      const initialListGroup = [...tracker.seen][0]!

      // Phase 2: channelHydrated flips true while forumFeed is still pending
      Object.assign(mocks.routeModel, {
        routeLifecycle: "ready",
        routeHydrated: true,
        windowReady: false,
      })
      await act(async () => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="forum_1" />)
      })

      await waitFor(() => {
        expect(tracker.seen.size).toBe(1)
      })
      expect(view.container.querySelectorAll(`[data-testid="${tid.forumPostList}"]`)).toHaveLength(1)
      expect(view.container.querySelector(`[data-testid="${tid.forumPostList}"] [data-skeleton-group]`))
        .toBe(initialListGroup)

      // Phase 3: forum posts resolve -> reveals real forum surface cleanly
      Object.assign(mocks.forumFeed, {
        posts: [makeForumPost("post_1", "Unified skeleton plan")],
        isPending: false,
        isLoading: false,
        displayReady: true,
        tagsKnown: true,
      })
      await act(async () => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="forum_1" />)
      })

      await waitFor(() => {
        expect(screen.getByTestId("real-channel-header")).toHaveTextContent("ideas")
      })
      expect(tracker.seen.size).toBe(1)
    } finally {
      tracker.stop()
      view.unmount()
    }
  })

  it("does not prematurely settle or remount the skeleton under React StrictMode double-effects", async () => {
    const view = await renderWithProviders(
      <ChannelRoute serverParam="server_1" channelId="text_1" />,
      { strictMode: true },
    )
    const tracker = trackBodySkeletonGroups(
      view.container,
      `[data-testid="${tid.messageScroller}"] [data-skeleton-group]`,
    )

    try {
      expect(tracker.seen.size).toBe(1)
      const initialGroup = [...tracker.seen][0]!

      // Hydrate while messages are still loading: StrictMode replays cleanup + setup
      // of useReportSkeletonVisibility(true); PendingSkeletonHost must remain pending
      // on the exact same [data-skeleton-group] node rather than settling early.
      Object.assign(mocks.routeModel, {
        routeLifecycle: "ready",
        routeHydrated: true,
        windowReady: false,
      })
      act(() => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="text_1" />)
      })

      expect(tracker.seen.size).toBe(1)
      expect(view.container.querySelector(`[data-testid="${tid.messageScroller}"] [data-skeleton-group]`))
        .toBe(initialGroup)
      expect(view.container.querySelectorAll(`[data-testid="${tid.messageScroller}"]`)).toHaveLength(1)

      // Once messages resolve, the single skeleton unmounts and the real surface reveals.
      Object.assign(mocks.routeModel, { windowReady: true })
      Object.assign(mocks.feed, {
        messages: [makeMessage("m_strict", 1, "StrictMode revealed")],
        isLoading: false,
        isPending: false,
        initialDisplayReady: true,
        navigationBlocked: false,
      })
      act(() => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="text_1" />)
      })

      expect(tracker.seen.size).toBe(1)
      expect(screen.getByTestId("real-channel-header")).toHaveTextContent("general")
      expect(screen.getByTestId("real-composer")).toBeInTheDocument()
    } finally {
      tracker.stop()
      view.unmount()
    }
  })

  it("skips re-rendering the retained split parent pane across routeCommitted and fresh navigation/parent object identities", async () => {
    mocks.threadSplitMode = "split"
    Object.assign(mocks.routeModel, {
      routeLifecycle: "ready",
      routeHydrated: true,
      windowReady: true,
    })
    Object.assign(mocks.feed, {
      messages: [makeMessage("pm1", 1, "Parent message")],
      isLoading: false,
      isPending: false,
      initialDisplayReady: true,
      navigationBlocked: false,
    })

    const view = await renderWithProviders(<ChannelRoute serverParam="server_1" channelId="text_1" routeCommitted />)
    try {
      Object.assign(mocks.routeModel, {
        channel: null,
        parent: { id: "text_1", name: "general", type: "text", active: false, unread: false },
        currentChannelMeta: { id: "thread_1", name: "Bug thread", parentChannelId: "text_1", parentMessageId: "m_parent" },
        isChild: true,
        routeLifecycle: "ready",
        routeHydrated: true,
        windowReady: true,
        skeletonSubtype: "thread",
        layoutHint: { subtype: "thread", parentChannelId: "text_1", parentSubtype: "text" },
      })
      await act(async () => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="thread_1" routeCommitted={false} />)
      })

      mocks.useChannelMessageFeed.mockClear()

      // Simulate post-paint route commit with a fresh navigation object (from mock) and fresh equivalent parent object.
      mocks.routeModel.parent = { id: "text_1", name: "general", type: "text", active: false, unread: false }
      await act(async () => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="thread_1" routeCommitted />)
      })

      const parentFeedRerenders = mocks.useChannelMessageFeed.mock.calls.filter(
        ([opts]) => (opts as { channelId?: string } | undefined)?.channelId === "text_1",
      )
      expect(parentFeedRerenders).toHaveLength(0)

      // When parent metadata genuinely changes (e.g. rename), the split parent pane does re-render.
      mocks.routeModel.parent = { id: "text_1", name: "general-renamed", type: "text", active: false, unread: false }
      await act(async () => {
        view.rerenderRoute(<ChannelRoute serverParam="server_1" channelId="thread_1" routeCommitted />)
      })
      const parentFeedAfterRename = mocks.useChannelMessageFeed.mock.calls.filter(
        ([opts]) => (opts as { channelId?: string } | undefined)?.channelId === "text_1",
      )
      expect(parentFeedAfterRename.length).toBeGreaterThan(0)
    } finally {
      view.unmount()
    }
  })
})
