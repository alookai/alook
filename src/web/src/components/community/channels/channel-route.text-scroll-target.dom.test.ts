import React from "react"
import { renderToString } from "react-dom/server"
import { QueryClientProvider } from "@tanstack/react-query"
import { CommunityDbProvider, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { act, fireEvent, screen } from "@/test/react-dom-harness"
import { renderCommunity as render, renderCommunityHook } from "@/test/community-owner-harness"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { ChannelRoute } from "./channel-route"
import { useChannelRouteModel } from "@/hooks/community/use-channel-route-model"
import { ForumChannelSurface } from "./forum/forum-channel-surface"
import { MessageList } from "../messages/list/message-list"
import { useChannelMemberViewModel } from "../members/channel-member-view-model"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import type { ConversationNavigationTarget } from "@/lib/community/navigation/conversation-navigation-warmup"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { runAuthoritativeServerEject } from "@/lib/community/channels/eject-server"
import { CommunityServerModuleHost as ServerLayout } from "@/test/community-module-host"
import { channelSchema } from "@/lib/community-db/schema"
import { conversationEntryFixture } from "@/test/conversation-entry-fixtures"

const {
  mockRouteModel,
  mockMemberViewModel,
  mockRouter,
  mockUiHandlers,
  mockBreakpoint,
  mockHeaderServerNavigate,
  mockHeaderParentNavigate,
  mockOpenerGate,
  mockForumOpener,
  mockSearchParams,
  mockCommitLastCommunityRoute,
  mockSetLastChannel,
  mockClearLastChannel,
  mockNavigationGate,
  mockCurrentChannelId,
  mockCanManageServer,
  mockDismissConversation,
  mockParentMetadata,
  mockNavigation,
  mockPathname,
  mockViewerId,
  mockClaimSecondary,
  mockReleaseSecondary,
  mockUseChannelMetadata,
} = vi.hoisted(() => ({
  mockRouter: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  mockUiHandlers: { replacePath: vi.fn(), goBackMobile: vi.fn(), cancelPendingNavigation: vi.fn() },
  mockBreakpoint: { value: "desktop" as "desktop" | "mobile" | "unknown" },
  mockHeaderServerNavigate: { current: undefined as undefined | (() => void) },
  mockHeaderParentNavigate: { current: undefined as undefined | (() => void) },
  mockOpenerGate: vi.fn(() => null),
  mockForumOpener: { data: null as null | { content: string }, isLoading: false, isError: false, isSuccess: false, error: null as Error | null, isFetching: false, refetch: vi.fn(() => Promise.resolve()) },
  mockSearchParams: { value: "seq=42&keep=1" },
  mockCommitLastCommunityRoute: vi.fn(),
  mockSetLastChannel: vi.fn(),
  mockClearLastChannel: vi.fn(),
  mockNavigationGate: { allowed: true, target: null as ConversationNavigationTarget | null },
  mockCurrentChannelId: { value: "channel_1" as string | null },
  mockCanManageServer: vi.fn((role?: string | null) => role === "owner" || role === "admin"),
  mockDismissConversation: vi.fn(),
  mockParentMetadata: { identityKnown: false, canRead: false, status: "pending", retrying: false, retry: vi.fn() },
  mockNavigation: { entryIntent: null as { href: string; resume?: boolean } | null, push: vi.fn(), navigationPending: false, pendingHref: null as string | null },
  mockPathname: { value: "/c/channels/server_1/channel_1" },
  mockViewerId: { value: "viewer_1" },
  mockClaimSecondary: vi.fn(),
  mockReleaseSecondary: vi.fn(),
  mockUseChannelMetadata: vi.fn(),
  mockRouteModel: {
    server: {
      id: "server_1",
      name: "Server",
      icon: null,
      categories: [{ channels: [{ id: "channel_1", name: "general", type: "text" }] }],
    },
    channel: { id: "channel_1", name: "general", type: "text" },
    parent: null,
    currentChannelMeta: null as null | {
      id: string
      name: string
      parentChannelId: string
      parentMessageId: string | null
      creatorId: string
    },
    isForum: false,
    isChild: false,
    isForumPostChild: false,
    isNotifyUnit: false,
    serverError: false,
    retryingServer: false,
    retryServer: vi.fn(),
    metadataError: false,
    retryingMetadata: false,
    retryMetadata: vi.fn(),
    routeHydrated: true,
    windowReady: true,
    entryCanSend: true as boolean | undefined,
    routeLifecycle: "ready" as "pending" | "ready" | "terminal-error",
    skeletonSubtype: "unknown" as "unknown" | "text" | "forum" | "thread",
    layoutHint: {
      subtype: "unknown" as "unknown" | "text" | "forum" | "thread",
      parentChannelId: null as string | null,
      parentSubtype: "unknown" as "unknown" | "text" | "forum",
    },
  },
  mockMemberViewModel: {
    composerMembers: [],
    composerMentionCandidates: undefined,
    memberPanelProps: { members: [] },
    manageMembersDialog: null,
    resolveUserName: (userId: string) => userId,
    myRole: "member",
    canShowLeaveChannel: false,
  },
}))

vi.mock("@/components/brand/alook-loading/alook-loading", () => ({
  AlookLoading: () => null,
}))

vi.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => mockPathname.value,
  useSelectedLayoutSegments: () => mockPathname.value.split("/").slice(3),
  useSearchParams: () => new URLSearchParams(mockSearchParams.value),
}))
vi.mock("@/components/community/shell/community-route-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/community/shell/community-route-context")>(),
  useCommunityRouteFrame: () => ({ navigation: mockNavigation, breakpoint: mockBreakpoint.value, frame: { revision: 0 } }),
}))
vi.mock("@/hooks/community/use-channel-metadata", () => ({
  useChannelMetadata: (...args: unknown[]) => { mockUseChannelMetadata(...args); return mockParentMetadata },
}))
vi.mock("sonner", () => ({ toast: vi.fn() }))
vi.mock("@/lib/api/client", () => ({ apiFetch: vi.fn(), toastApiError: vi.fn() }))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mockBreakpoint.value === "mobile", useBreakpoint: () => mockBreakpoint.value }))
vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  THREAD_OPENER_HANDOFF_PARAM: "inboxThreadOpener",
  useClaimThreadOpenerReadHandoff: vi.fn(),
  useThreadOpenerRouteGate: (...args: unknown[]) => mockOpenerGate(...args),
}))
vi.mock("@/components/community/channels/channel-header", () => ({
  ChannelHeader: ({
    mobileBack,
    kind,
    endActions,
    channel,
    titleState = "ready",
    onRetryTitle,
    retryingTitle,
  }: {
    mobileBack?: () => void
    kind?: string
    endActions?: React.ReactNode
    channel: string
    titleState?: "ready" | "pending" | "unavailable"
    onRetryTitle?: () => void
    retryingTitle?: boolean
  }) => {
    mockHeaderServerNavigate.current = kind === "thread" ? undefined : mobileBack
    mockHeaderParentNavigate.current = kind === "thread" ? mobileBack : undefined
    return React.createElement("header", { "data-header-kind": kind },
      titleState === "ready" ? React.createElement("span", { "data-testid": "resolved-header-title" }, channel)
        : React.createElement("div", { "data-testid": "community-message-header-title-loading", "data-title-state": titleState }),
      titleState === "unavailable" && onRetryTitle ? React.createElement("button", { "aria-label": "Retry title", onClick: onRetryTitle, disabled: retryingTitle }) : null, endActions)
  },
  ChannelHeaderSkeleton: ({ kind = "text" }: { kind?: string }) =>
    React.createElement("div", { "data-testid": "channel-header-skeleton", "data-kind": kind }),
}))
vi.mock("@/components/community/messages/list/message-list", () => ({ MessageList: vi.fn(() => null) }))
vi.mock("@/components/community/messages/list/message-list-view", () => ({
  MessageListSkeleton: () => React.createElement("div", { "data-message-list-skeleton": true }),
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: ({ draftKey }: { draftKey: string }) => React.createElement("textarea", { "data-draft-key": draftKey }),
  ComposerSkeleton: () => null,
}))
vi.mock("@/components/community/channels/forum/forum-view", () => ({
  ForumViewSkeleton: () => React.createElement("div", { "data-testid": "forum-view-skeleton" }),
}))
vi.mock("@/components/community/channels/forum/forum-view-skeleton", () => ({
  ForumViewSkeleton: () => React.createElement("div", { "data-testid": "forum-view-skeleton" }),
}))
vi.mock("@/components/community/channels/forum/forum-channel-surface", () => ({
  ForumChannelSurface: vi.fn(() => null),
}))
vi.mock("../shell/community-me-routes-bundle", async () => ({
  ForumChannelSurface: (await import("@/components/community/channels/forum/forum-channel-surface")).ForumChannelSurface,
}))
beforeAll(async () => {
  await import("../shell/community-me-routes-bundle")
})
vi.mock("@/components/community/members/channel-member-view-model", () => ({
  useChannelMemberViewModel: vi.fn(() => mockMemberViewModel),
}))
vi.mock("@/components/community/shell/community-panel", () => ({ CommunityPanel: () => null }))
vi.mock("@/components/community/messages/message-context-sheet", () => ({ MessageContextSheet: () => null }))
vi.mock("@/components/community/messages/thread-opener", () => ({ ThreadOpener: () => null }))
vi.mock("@/components/community/members/add-members-dialog", () => ({ AddMembersDialog: () => null }))
vi.mock("@alook/shared", async (importOriginal) => ({ ...await importOriginal<typeof import("@alook/shared")>(),
  canManageServer: mockCanManageServer,
  devWsDoPort: () => 8789,
  isForum: () => false,
  deriveThreadName: () => "thread",
  USE_SERVER_DEFAULT: "default",
 }))
vi.mock("@/lib/community/navigation/last-channel", () => ({
  setLastChannel: (...args: unknown[]) => mockSetLastChannel(...args),
  clearLastChannel: (...args: unknown[]) => mockClearLastChannel(...args),
}))
vi.mock("@/lib/community/navigation/last-community-route", () => ({
  commitCommunityChannelRoute: (accountId: string, serverId: string, channelId: string) => {
    mockSetLastChannel(serverId, channelId)
    mockCommitLastCommunityRoute(accountId, `/c/channels/${serverId}/${channelId}`)
  },
}))
vi.mock("@/stores/community", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community")>();
  const state = {
    pendingReply: null,
    setPendingReply: vi.fn(),
    registerUiHandlers: vi.fn(),
  }
  const useCommunityStore = Object.assign(
    (selector: (value: typeof state) => unknown) => selector(state),
    { getState: () => state },
  )
  return {
    ...actual,
    useCommunityStore,
    useCurrentChannelId: () => mockCurrentChannelId.value,
    useUiHandlers: () => mockUiHandlers,
    useTypingUsersForScope: () => [],
    useTypingNamesForScope: () => ({}),
  }
})
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: mockViewerId.value, name: "Viewer", avatar: "V" }),
}))
vi.mock("@/hooks/community/use-channel-route-model", () => ({
  useChannelRouteModel: vi.fn(() => mockRouteModel),
}))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({
  useNativeSystemNotificationConversationDismissal: (...args: unknown[]) =>
    mockDismissConversation(...args),
}))
vi.mock("@/hooks/community/use-forum-opener-hint", () => ({
  useForumOpenerHint: () => mockForumOpener,
}))
vi.mock("@/hooks/community/use-server-members", () => {
  const base = () => ({
    members: [],
    loading: false,
    loadingMore: false,
    hasMore: false,
    total: 0,
    failed: false,
    observed: true,
    refreshing: false,
    refreshFailed: false,
    displayReady: true,
    isCurrentRead: () => true,
    loadMore: vi.fn(),
    refresh: vi.fn(),
  })
  return {
    useServerMemberBase: base,
    useServerMemberSearch: (_serverId: string | null, currentBase: ReturnType<typeof base>) => ({
      ...currentBase,
      isSearching: false,
      searchQuery: "",
      searchStatus: "idle",
      reset: vi.fn(),
      searchMembers: vi.fn(),
    }),
    useServerMembers: () => ({
      ...base(),
      isSearching: false,
      searchQuery: "",
      searchStatus: "idle",
      reset: vi.fn(),
      searchMembers: vi.fn(),
    }),
  }
})
vi.mock("@/hooks/community/use-channel-members", () => ({
  useChannelMembers: () => ({ members: [], isLoading: false }),
  useAddableMembers: () => ({ members: [] }),
  useAddChannelMember: () => ({ mutateAsync: vi.fn() }),
  useRemoveChannelMember: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock("@/hooks/community/use-thread-participants", () => ({
  useAddThreadParticipant: () => ({ mutateAsync: vi.fn() }),
  useRemoveThreadParticipant: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock("@/hooks/community/use-message", () => ({
  useMessage: () => ({ message: null, isLoading: false }),
}))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: vi.fn(),
}))
vi.mock("@/hooks/community/use-notification-settings", () => ({
  useNotificationSettings: () => ({ channel: {} }),
}))
vi.mock("@/stores/community/ws", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community/ws")>(),
  useOnlineUserIds: () => new Set(),
  useCommunityWsStore: (selector: (state: { userStatuses: Map<string, unknown> }) => unknown) =>
    selector({ userStatuses: new Map() }),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useRenameChannel: () => ({ mutateAsync: vi.fn(async () => {}) }),
  useSendMessage: () => ({ mutateAsync: vi.fn() }),
  useToggleReactionApi: () => vi.fn(),
  useAddReactionApi: () => vi.fn(),
  usePinMessage: () => ({ mutate: vi.fn() }),
  useUnpinMessage: () => ({ mutate: vi.fn() }),
  useToggleMark: () => vi.fn(),
  useCreateThread: () => ({ mutateAsync: vi.fn() }),
  useDeleteMessage: () => ({ mutateAsync: vi.fn() }),
  useCreateForumThread: () => ({ mutateAsync: vi.fn() }),
  useUpdatePostTags: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteForumThread: () => ({ mutate: vi.fn(), isPending: false }),
  useSetMemberRole: () => ({ mutate: vi.fn() }),
  useKickMember: () => ({ mutateAsync: vi.fn() }),
  useSetChannelNotif: () => ({ mutate: vi.fn() }),
  usePinThread: () => ({ mutate: vi.fn() }),
  useUploadFile: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock("@/lib/community/messages/message-send-input", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/messages/message-send-input")>(),
  sendNonce: () => "nonce_1",
}))
vi.mock("@/lib/community/media/attachment-upload", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/media/attachment-upload")>(),
  zipUploadResultsWithDimensions: () => [],
}))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSendTyping: vi.fn(),
  communityWsEndTyping: vi.fn(),
  communityWsClaimSecondaryChannel: vi.fn(),
  communityWsReleaseSecondaryChannel: vi.fn(),
}))

const mockedMessageList = vi.mocked(MessageList)
const mockedUseChannelMessageFeed = vi.mocked(useChannelMessageFeed)
const mockedUseChannelMemberViewModel = vi.mocked(useChannelMemberViewModel)
const mockedForumChannelSurface = vi.mocked(ForumChannelSurface)

function feed(overrides: Record<string, unknown> = {}) {
  return {
    messages: [],
    isLoading: false,
    isError: false,
    isFetchingOlder: false,
    isFetchingNewer: false,
    hasMoreOlder: false,
    hasMoreNewer: false,
    fetchOlder: vi.fn(),
    fetchNewer: vi.fn(),
    jumpToPresent: vi.fn(),
    latestSeq: 0,
    readSnapshot: null,
    readSnapshotFetching: false,
    newDividerBefore: undefined,
    anchorInCache: false,
    unreadCount: 0,
    setScrollRootEl: vi.fn(),
    threads: [],
    threadsLoading: false,
    pinned: [],
    pinnedLoading: false,
    ...overrides,
  } as ReturnType<typeof useChannelMessageFeed>
}

function configureThreadRoute() {
  Object.assign(mockRouteModel, {
    channel: null,
    parent: { id: "parent_1", name: "general", type: "text" },
    currentChannelMeta: {
      id: "channel_1",
      name: "thread",
      parentChannelId: "parent_1",
      parentMessageId: "opener_1",
      creatorId: "viewer_1",
    },
    isChild: true,
    isNotifyUnit: true,
    skeletonSubtype: "thread",
    layoutHint: { subtype: "thread", parentChannelId: "parent_1", parentSubtype: "text" },
  })
  mockParentMetadata.identityKnown = true
  mockParentMetadata.canRead = true
  mockParentMetadata.status = "readable"
  mockRouteModel.server.categories = [{
    channels: [{ id: "parent_1", name: "general", type: "text" }],
  }]
}

describe("ChannelRoute message surface ownership", () => {
  beforeEach(() => {
    vi.mocked(useChannelRouteModel).mockImplementation(() => mockRouteModel)
    mockUiHandlers.cancelPendingNavigation.mockClear()
    mockNavigation.push.mockReset()
    mockNavigation.navigationPending = false
    mockNavigation.pendingHref = null
    mockPathname.value = "/c/channels/server_1/channel_1"
    mockViewerId.value = "viewer_1"
    Object.assign(mockParentMetadata, { identityKnown: false, canRead: false, status: "pending", retrying: false })
    vi.useFakeTimers()
    mockedMessageList.mockClear()
    mockOpenerGate.mockClear()
    Object.assign(mockForumOpener, { data: null, isLoading: false, isError: false, isSuccess: false, error: null, isFetching: false })
    mockForumOpener.refetch.mockClear()
    mockSearchParams.value = "seq=42&keep=1"
    mockClaimSecondary.mockClear()
    mockReleaseSecondary.mockClear()
    mockUseChannelMetadata.mockClear()
    mockBreakpoint.value = "desktop"
    mockHeaderServerNavigate.current = undefined
    mockHeaderParentNavigate.current = undefined
    mockCommitLastCommunityRoute.mockClear()
    mockSetLastChannel.mockClear()
    mockClearLastChannel.mockClear()
    mockDismissConversation.mockClear()
    mockNavigationGate.allowed = true
    mockNavigationGate.target = null
    mockNavigation.entryIntent = null
    mockCurrentChannelId.value = "channel_1"
    mockMemberViewModel.myRole = "member"
    mockMemberViewModel.canShowLeaveChannel = false
    Object.assign(mockRouteModel, {
      server: {
        id: "server_1",
        name: "Server",
        icon: null,
        categories: [{ channels: [{ id: "channel_1", name: "general", type: "text" }] }],
      },
      channel: { id: "channel_1", name: "general", type: "text" },
      parent: null,
      currentChannelMeta: null,
      isForum: false,
      isChild: false,
      isForumPostChild: false,
      isNotifyUnit: false,
      serverError: false,
      retryingServer: false,
      metadataError: false,
      retryingMetadata: false,
      routeHydrated: true,
      windowReady: true,
      entryCanSend: true,
      routeLifecycle: "ready",
      skeletonSubtype: "unknown",
      layoutHint: { subtype: "unknown", parentChannelId: null, parentSubtype: "unknown" },
    })
  })

  it("keeps the real mobile parent DOM, scroll and draft through child entry and pending resume", async () => {
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const parent = { ...mockRouteModel }
    const child = { ...mockRouteModel, channel: null, parent: parent.channel,
      currentChannelMeta: { id: "child_1", name: "Thread", parentChannelId: "channel_1", parentMessageId: "opener_1", creatorId: "viewer_1" },
      isChild: true, isNotifyUnit: true, skeletonSubtype: "thread",
      layoutHint: { subtype: "thread", parentChannelId: "channel_1", parentSubtype: "text" },
    }
    vi.mocked(useChannelRouteModel).mockImplementation((_server, _param, id) => (id === "channel_1" ? parent : child) as never)
    const base = conversationEntryFixture().channel
    registry.collections.channels.utils.writeUpsert([
      channelSchema.parse({ ...base, id: "channel_1", serverId: "server_1", muted: false, tags: [], pending: false }),
      channelSchema.parse({ ...base, id: "child_1", serverId: "server_1", type: "thread", parentChannelId: "channel_1", parentMessageId: "opener_1", muted: false, tags: [], pending: false }),
    ])
    mockBreakpoint.value = "mobile"
    mockSearchParams.value = ""
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const node = (id: string, committed = true) => React.createElement(ChannelRoute, {
      serverParam: "server_1", channelId: id, routeCommitted: committed,
    })
    const view = render(node("channel_1"))
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    const composer = view.container.querySelector<HTMLTextAreaElement>('[data-draft-key="server_1/channel_1"]')!
    const pane = composer.closest<HTMLElement>('[data-community-target-href]')!
    pane.scrollTop = 184
    fireEvent.change(composer, { target: { value: "Retained parent draft" } })
    mockCurrentChannelId.value = "child_1"
    view.rerender(node("child_1"))
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(view.container.querySelector('[data-draft-key="server_1/channel_1"]')).toBe(composer)
    expect(composer.closest('[data-mobile-page-active="false"]')).toHaveAttribute("inert")
    expect(pane.scrollTop).toBe(184)
    mockNavigation.entryIntent = { href: "/c/channels/server_1/channel_1", resume: true }
    view.rerender(node("channel_1", false))
    expect(view.container.querySelector('[data-draft-key="server_1/channel_1"]')).toBe(composer)
    expect(composer).toHaveValue("Retained parent draft")
    expect(pane.scrollTop).toBe(184)
    mockCurrentChannelId.value = "channel_1"
    view.rerender(node("channel_1"))
    expect(view.container.querySelector('[data-draft-key="server_1/channel_1"]')).toBe(composer)
    expect(composer).toHaveValue("Retained parent draft")
  })

  it.each([
    "resumed forum",
    "forward forum",
    "forward text",
    "forward thread",
    "unhydrated",
    "pending",
    "denied",
  ] as const)("qualifies role display separately from member reads for %s", async (boundary) => {
    Object.assign(mockRouteModel, { isForum: true, channel: { id: "channel_1", name: "Forum", type: "forum" }, skeletonSubtype: "forum", layoutHint: { subtype: "forum", parentChannelId: null, parentSubtype: "unknown" } })
    mockBreakpoint.value = "mobile"
    mockSearchParams.value = ""
    mockNavigation.entryIntent = { href: "/c/channels/server_1/channel_1", resume: true }
    if (boundary === "forward forum") mockNavigation.entryIntent = { href: "/c/channels/server_1/channel_1" }
    if (boundary === "unhydrated") mockRouteModel.routeHydrated = false
    if (boundary === "pending") mockRouteModel.routeLifecycle = "pending"
    if (boundary === "denied") mockRouteModel.routeLifecycle = "terminal-error"
    if (boundary === "forward text") {
      mockNavigation.entryIntent = { href: "/c/channels/server_1/channel_1" }
      mockRouteModel.isForum = false
      mockRouteModel.channel = { id: "channel_1", name: "Text", type: "text" }
      mockedUseChannelMessageFeed.mockReturnValue(feed())
    }
    if (boundary === "forward thread") {
      mockNavigation.entryIntent = { href: "/c/channels/server_1/channel_1" }
      configureThreadRoute()
      mockedUseChannelMessageFeed.mockReturnValue(feed())
    }
    mockMemberViewModel.canShowLeaveChannel = true
    render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1", routeCommitted: false }))
    const model = mockedUseChannelMemberViewModel.mock.calls.at(-1)![0]
    expect(model.accessAllowed).toBe(false)
    expect(model.roleDisplayAllowed ?? false).toBe(
      boundary === "resumed forum"
      || boundary === "forward forum"
      || boundary === "forward text"
      || boundary === "forward thread",
    )
    if (boundary === "resumed forum" || boundary === "forward forum") {
      await act(async () => {})
      expect(mockedForumChannelSurface.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ canShowLeaveChannel: true }),
      )
    }
  })

  it("retains roleDisplayAllowed on a backgrounded mobile parent layer while keeping accessAllowed false", async () => {
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const parent = {
      ...mockRouteModel,
      isForum: true,
      channel: { id: "channel_1", name: "Forum", type: "forum" },
      skeletonSubtype: "forum",
      layoutHint: { subtype: "forum", parentChannelId: null, parentSubtype: "unknown" },
    }
    const child = {
      ...mockRouteModel,
      channel: null,
      parent: parent.channel,
      currentChannelMeta: { id: "child_1", name: "Post", parentChannelId: "channel_1", parentMessageId: "opener_1", creatorId: "viewer_1" },
      isChild: true,
      isForumPostChild: true,
      isNotifyUnit: true,
      skeletonSubtype: "thread",
      layoutHint: { subtype: "thread", parentChannelId: "channel_1", parentSubtype: "forum" },
    }
    vi.mocked(useChannelRouteModel).mockImplementation((_server, _param, id) => (id === "channel_1" ? parent : child) as never)
    const base = conversationEntryFixture().channel
    registry.collections.channels.utils.writeUpsert([
      channelSchema.parse({ ...base, id: "channel_1", serverId: "server_1", type: "forum", muted: false, tags: [], pending: false }),
      channelSchema.parse({ ...base, id: "child_1", serverId: "server_1", type: "thread", parentChannelId: "channel_1", parentMessageId: "opener_1", muted: false, tags: [], pending: false }),
    ])
    mockBreakpoint.value = "mobile"
    mockSearchParams.value = ""
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const view = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    mockedUseChannelMemberViewModel.mockClear()
    mockCurrentChannelId.value = "child_1"
    view.rerender(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "child_1" }))
    const parentCall = mockedUseChannelMemberViewModel.mock.calls.find(([arg]) => arg.channelId === "channel_1")?.[0]
    expect(parentCall).toEqual(expect.objectContaining({
      channelId: "channel_1",
      accessAllowed: false,
      roleDisplayAllowed: true,
    }))
    view.unmount()
  })

  it("keeps the operational opener gate outside pending child content", async () => {
    configureThreadRoute()
    mockRouteModel.routeLifecycle = "pending"
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    await act(async () => {
      render(React.createElement(ChannelRoute, {
        serverId: "server_1",
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })
    expect(mockOpenerGate).not.toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
  })

  it("retires a cancelled target and consumes each Back/Forward child and query together", () => {
    configureThreadRoute()
    mockSearchParams.value = "seq=10&inboxThreadOpener=nonceA"
    mockedUseChannelMessageFeed.mockReturnValue(feed({ anchorInCache: true }))
    const node = () => React.createElement(ServerLayout, null)
    const renderer = render(node())
    mockNavigation.navigationPending = true
    mockNavigation.pendingHref = "/c/channels/server_1/channel_2?seq=99&inboxThreadOpener=cancelled"
    mockCurrentChannelId.value = "channel_2"
    mockRouteModel.currentChannelMeta!.id = "channel_2"
    mockedUseChannelMessageFeed.mockClear()
    mockOpenerGate.mockClear()
    renderer.rerender(node())
    expect(mockedUseChannelMessageFeed).toHaveBeenLastCalledWith(expect.objectContaining({channelId: "channel_2", anchorSeq: 99}))
    expect(mockOpenerGate).toHaveBeenLastCalledWith(expect.objectContaining({childChannelId: "channel_2", lifecycle: "pending"}))
    expect(mockRouter.replace).not.toHaveBeenCalledWith(expect.stringContaining("cancelled"), expect.anything())
    mockedUseChannelMessageFeed.mockClear()
    mockNavigation.navigationPending = false
    mockNavigation.pendingHref = null
    mockCurrentChannelId.value = "channel_1"
    mockRouteModel.currentChannelMeta!.id = "channel_1"
    renderer.rerender(node())
    expect(mockedUseChannelMessageFeed).toHaveBeenLastCalledWith(expect.objectContaining({
      channelId: "channel_1", anchorSeq: 10,
    }))
    for (const [child, anchorSeq, nonce] of [["channel_2", 21, "forward"], ["channel_1", 11, "back"]] as const) {
      mockPathname.value = `/c/channels/server_1/${child}`
      mockSearchParams.value = `seq=${anchorSeq}&inboxThreadOpener=${nonce}`
      mockCurrentChannelId.value = child
      mockRouteModel.currentChannelMeta!.id = child
      renderer.rerender(node())
      expect(mockedUseChannelMessageFeed).toHaveBeenLastCalledWith(expect.objectContaining({
        channelId: child, anchorSeq,
      }))
      expect(mockOpenerGate).toHaveBeenLastCalledWith(expect.objectContaining({ childChannelId: child }))
    }
    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalledWith(expect.objectContaining({ anchorSeq: 99 }))
    renderer.unmount()
  })

  it("uses pending seq parameters without entering the old committed opener gate", () => {
    configureThreadRoute()
    mockSearchParams.value = "seq=5&inboxThreadOpener=old"
    const renderer = render(React.createElement(ChannelRoute, {
      serverParam: "server_1", channelId: "channel_1",
      targetHref: "/c/channels/server_1/channel_1?seq=12&inboxThreadOpener=new",
      routeCommitted: false,
    }))
    expect(mockOpenerGate).toHaveBeenLastCalledWith(expect.objectContaining({lifecycle: "pending"}))
    expect(mockedUseChannelMessageFeed).toHaveBeenLastCalledWith(expect.objectContaining({channelId: "channel_1", anchorSeq: 12}))
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
    expect(mockRouter.replace).not.toHaveBeenCalled()
    expect(screen.getByTestId("community-thread-split")).toHaveAttribute("data-layout", "full")
    renderer.unmount()
  })

  it("keeps one cold loading target when mobile adopts its Drawer container", () => {
    configureThreadRoute()
    Object.assign(mockRouteModel, { currentChannelMeta: null, routeHydrated: false, routeLifecycle: "pending",
      layoutHint: { subtype: "thread", parentChannelId: null, parentSubtype: "unknown" } })
    mockBreakpoint.value = "unknown"
    const props = { serverParam: "server_1", channelId: "channel_1" }
    const renderer = render(React.createElement(ChannelRoute, props))
    const pane = screen.getByTestId("community-thread-split-panel")
    const skeleton = pane.querySelector("[data-message-list-skeleton]")
    expect(skeleton).not.toBeNull()
    expect(renderer.container.querySelector('[data-community-conversation-subtype="unknown"]')).toBeNull()
    mockRouteModel.layoutHint = { subtype: "thread", parentChannelId: "parent_1", parentSubtype: "text" }
    mockBreakpoint.value = "mobile"
    renderer.rerender(React.createElement(ChannelRoute, props))
    const mobilePane = screen.getByTestId("community-thread-split-panel")
    expect(mobilePane.closest('[data-slot="mobile-page"]')).not.toBeNull()
    expect(mobilePane.querySelector("[data-message-list-skeleton]")).not.toBeNull()
    expect(screen.getAllByTestId("community-thread-split-panel")).toHaveLength(1)
    expect(mockUseChannelMetadata).not.toHaveBeenCalled()
    expect(mockClaimSecondary).not.toHaveBeenCalled()
    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalled()
    renderer.unmount()
  })

  it.each(["full", "non-thread"] as const)("starts no parent resources for a ready %s target", (kind) => {
    configureThreadRoute()
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    if (kind === "full") mockSearchParams.value = "threadView=full"
    if (kind === "non-thread") Object.assign(mockRouteModel, {
      isChild: false, currentChannelMeta: null, skeletonSubtype: "text",
      channel: { id: "channel_1", name: "general", type: "text" },
      layoutHint: { subtype: "text", parentChannelId: null, parentSubtype: "unknown" },
    })
    const renderer = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(mockUseChannelMetadata).not.toHaveBeenCalled()
    expect(mockClaimSecondary).not.toHaveBeenCalled()
    expect(mockedUseChannelMessageFeed).toHaveBeenCalledWith(expect.objectContaining({ channelId: "channel_1" }))
    expect(renderer.container.querySelector('[data-community-conversation-subtype="unknown"]')).toBeNull()
    renderer.unmount()
  })

  it.each([
    ["pending", true],
    ["ready", false],
  ] as const)("keeps %s metadata on its known forum skeleton while access=%s", async (routeLifecycle, accessAllowed) => {
    Object.assign(mockRouteModel, {
      channel: { id: "channel_1", name: "cached-forum", type: "forum" },
      isForum: true,
      routeLifecycle,
      skeletonSubtype: "forum",
    })
    mockRouteModel.routeHydrated = accessAllowed
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })

    expect(renderer.container.querySelector(
      '[data-community-conversation-subtype="forum"]',
    )).not.toBeNull()
    expect(screen.getByTestId("forum-view-skeleton")).not.toBeNull()
    expect(mockedForumChannelSurface).not.toHaveBeenCalled()
    expect(mockedMessageList).not.toHaveBeenCalled()
  })

  it("uses a structural forum hint for skeleton shape without mounting or remembering content", () => {
    Object.assign(mockRouteModel, {
      server: null,
      channel: null,
      parent: null,
      currentChannelMeta: null,
      isForum: false,
      isChild: false,
      isForumPostChild: false,
      routeHydrated: false,
      routeLifecycle: "pending",
      skeletonSubtype: "forum",
    })
    mockRouteModel.routeHydrated = false
    mockCurrentChannelId.value = null

    render(React.createElement(ChannelRoute, {
      serverParam: "server_1",
      channelId: "channel_1",
    }))

    expect(screen.getByTestId("channel-header-skeleton").getAttribute("data-kind")).toBe("forum")
    expect(screen.getByTestId("forum-view-skeleton")).not.toBeNull()
    expect(screen.getByTestId("forum-view-skeleton").closest(
      '[data-community-conversation-subtype="forum"]',
    )).not.toBeNull()
    expect(mockedForumChannelSurface).not.toHaveBeenCalled()
    expect(mockedMessageList).not.toHaveBeenCalled()
    expect(mockSetLastChannel).not.toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
  })

  it("uses a structural text hint without mounting the live MessageList", () => {
    Object.assign(mockRouteModel, {
      server: null,
      channel: null,
      parent: null,
      currentChannelMeta: null,
      isForum: false,
      isChild: false,
      isForumPostChild: false,
      routeHydrated: false,
      routeLifecycle: "pending",
      skeletonSubtype: "text",
    })
    mockRouteModel.routeHydrated = false
    mockCurrentChannelId.value = null

    const renderer = render(React.createElement(ChannelRoute, {
      serverParam: "server_1",
      channelId: "channel_1",
    }))

    expect(renderer.container.querySelector("[data-message-list-skeleton]")).not.toBeNull()
    expect(renderer.container.querySelector(
      '[data-community-conversation-subtype="text"]',
    )).not.toBeNull()
    expect(mockedMessageList).not.toHaveBeenCalled()
    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
  })

  it("renders pending forum post child directly in full layout without mounting a forum parent", () => {
    Object.assign(mockRouteModel, {
      server: null, channel: null, parent: null, currentChannelMeta: null,
      routeLifecycle: "pending", routeHydrated: false, skeletonSubtype: "thread",
      layoutHint: { subtype: "thread", parentChannelId: "forum_1", parentSubtype: "forum" },
    })
    mockRouteModel.routeHydrated = false
    mockCurrentChannelId.value = null
    render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(screen.getByTestId("community-thread-split")).toHaveAttribute("data-layout", "full")
    expect(screen.queryByTestId("forum-view-skeleton")).not.toBeInTheDocument()
    expect(screen.getByTestId("community-thread-split-panel").querySelector("[data-message-list-skeleton]")).not.toBeNull()
    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
    expect(mockDismissConversation).toHaveBeenLastCalledWith("viewer_1", {
      kind: "server", serverId: "server_1", channelId: "channel_1",
    }, false)
  })

  it.each(["Post title", "Post"])("keeps direct full-channel forum post mounted while the Forum title waits for %s", title => {
    configureThreadRoute()
    mockRouteModel.isForumPostChild = true
    mockForumOpener.isLoading = true
    const props = { serverParam: "server_1", channelId: "channel_1" }
    const renderer = render(React.createElement(ChannelRoute, props))
    const split = screen.getByTestId("community-thread-split")
    expect(split).toHaveAttribute("data-layout", "full")
    expect(screen.getByTestId("community-message-header-title-loading")).toBeInTheDocument()
    expect(screen.queryByTestId("resolved-header-title")).toBeNull()
    expect(mockedUseChannelMessageFeed).toHaveBeenCalledWith(expect.objectContaining({ channelId: "channel_1" }))
    Object.assign(mockForumOpener, { data: { content: title }, isLoading: false })
    renderer.rerender(React.createElement(ChannelRoute, props))
    expect(screen.getByTestId("community-thread-split")).toBe(split)
    expect(screen.queryByTestId("community-message-header-title-loading")).toBeNull()
    expect(screen.getByTestId("resolved-header-title")).toHaveTextContent(title)
    expect(mockCommitLastCommunityRoute).toHaveBeenCalled()
    renderer.unmount()
  })

  it("pre-seeds a verified forum post title from canonical messages while windowReady is pending", async () => {
    configureThreadRoute()
    mockRouteModel.isForumPostChild = true
    mockRouteModel.windowReady = false
    mockForumOpener.data = null
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const opener = {
      ...conversationEntryFixture().messages[0]!,
      id: "opener_1",
      channelId: "parent_1",
      content: "Cached Forum Post Title",
    }
    await act(async () => {
      registry.collections.messages.utils.writeUpsert(opener)
    })
    const view = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(screen.queryByTestId("community-message-header-title-loading")).toBeNull()
    expect(screen.getByTestId("resolved-header-title")).toHaveTextContent("Cached Forum Post Title")
    view.unmount()
  })

  it("keeps the qualified child mounted through a failed title hint and its recovery", () => {
    configureThreadRoute()
    mockRouteModel.isForumPostChild = true
    Object.assign(mockForumOpener, { isError: true, error: new Error("deadline") })
    const props = { serverParam: "server_1", channelId: "channel_1" }
    const renderer = render(React.createElement(ChannelRoute, props))
    expect(mockedUseChannelMessageFeed).toHaveBeenCalledWith(expect.objectContaining({ channelId: "channel_1" }))
    expect(screen.getByTestId("community-message-header-title-loading")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.getByTestId("community-message-header-title-loading")).toHaveAttribute("data-title-state", "unavailable")
    fireEvent.click(screen.getByRole("button", { name: "Retry title" }))
    expect(mockForumOpener.refetch).toHaveBeenCalledWith({ cancelRefetch: false })
    Object.assign(mockForumOpener, { data: { content: "Recovered title" }, isError: false, error: null, isFetching: false, isLoading: false })
    renderer.rerender(React.createElement(ChannelRoute, props))
    expect(screen.getByTestId("resolved-header-title")).toHaveTextContent("Recovered title")
    expect(screen.queryByRole("alert")).toBeNull()
    renderer.unmount()
  })

  it("keeps a real Forum title visible through a secondary opener refetch error", () => {
    configureThreadRoute()
    mockRouteModel.isForumPostChild = true
    Object.assign(mockForumOpener, { data: { content: "Post" }, isError: true, isFetching: true, error: new Error("refetch") })
    const view = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(screen.queryByTestId("community-message-header-title-loading")).toBeNull()
    expect(screen.getByTestId("resolved-header-title")).toHaveTextContent("Post")
    expect(screen.queryByRole("button", { name: "Retry title" })).toBeNull()
    view.unmount()
  })

  it("treats a missing Post opener as unavailable instead of an in-flight read", () => {
    configureThreadRoute()
    mockRouteModel.isForumPostChild = true
    mockRouteModel.currentChannelMeta!.parentMessageId = null
    const view = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(screen.getByTestId("community-message-header-title-loading")).toHaveAttribute("data-title-state", "unavailable")
    expect(screen.queryByRole("button", { name: "Retry title" })).toBeNull()
    expect(mockForumOpener.refetch).not.toHaveBeenCalled()
    expect(mockedUseChannelMessageFeed).toHaveBeenCalled()
    view.unmount()
  })

  it.each(["text", "forum", "thread"] as const)("uses the current %s name resource to distinguish known absence from a ready literal name", async kind => {
    if (kind === "thread") configureThreadRoute()
    else {
      mockRouteModel.isForum = kind === "forum"
      mockRouteModel.channel!.type = kind
    }
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const base = { ...conversationEntryFixture().channel, id: "channel_1", serverId: "server_1", type: kind, muted: false, tags: [], pending: false }
    registry.collections.channels.utils.writeUpsert(channelSchema.parse({ ...base, name: null }))
    const view = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    if (kind === "forum") await act(async () => {})
    if (kind === "forum") expect(mockedForumChannelSurface.mock.lastCall![0].channelTitleState).toBe("unavailable")
    else expect(screen.getByTestId("community-message-header-title-loading")).toHaveAttribute("data-title-state", "unavailable")
    if (kind === "thread") mockRouteModel.currentChannelMeta = { ...mockRouteModel.currentChannelMeta!, name: "Post" }
    else mockRouteModel.channel = { ...mockRouteModel.channel!, name: "Post" }
    await act(async () => registry.collections.channels.utils.writeUpsert(channelSchema.parse({ ...base, name: "Post" })))
    if (kind === "forum") expect(mockedForumChannelSurface.mock.lastCall![0]).toEqual(expect.objectContaining({ channelTitleState: "ready", channelName: "Post" }))
    else {
      expect(screen.queryByTestId("community-message-header-title-loading")).toBeNull()
      expect(screen.getByTestId("resolved-header-title")).toHaveTextContent("Post")
    }
    view.unmount()
  })

  it("keeps a qualified target readable while the secondary server directory fails", () => {
    Object.assign(mockRouteModel, { server: null, serverError: true })
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const renderer = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(mockedUseChannelMessageFeed).toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    renderer.unmount()
  })

  it("renders the terminal metadata error without opening a feed and forwards Retry", async () => {
    Object.assign(mockRouteModel, {
      isChild: true, routeLifecycle: "terminal-error", routeHydrated: false,
      metadataError: true, retryingMetadata: false,
    })
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(React.createElement(ChannelRoute, {
        serverParam: "server_1", channelId: "channel_1",
      }))
    })
    expect(screen.getByRole("button", { name: "Retry" })).not.toBeDisabled()
    expect(renderer.container.querySelector(
      '[data-community-conversation-subtype="unknown"]',
    )).toBeNull()
    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(mockRouteModel.retryMetadata).toHaveBeenCalledTimes(1)
    Object.assign(mockRouteModel, { routeLifecycle: "pending", retryingMetadata: true })
    await act(async () => {
      renderer.rerender(React.createElement(ChannelRoute, {
        serverParam: "server_1", channelId: "channel_1",
      }))
    })
    expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled()
    await act(async () => renderer.unmount())
  })

  it.each(["desktop", "mobile"] as const)("keeps unknown %s route resolution outside the changing panel without hiding terminal Retry", breakpoint => {
    mockBreakpoint.value = breakpoint
    Object.assign(mockRouteModel, {
      server: null, channel: null, parent: null, currentChannelMeta: null,
      routeLifecycle: "pending", routeHydrated: false, skeletonSubtype: "unknown",
    })
    const node = () => React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" })
    const view = render(node())
    expect(screen.getByLabelText("Resolving conversation")).toBeInTheDocument()
    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalled()
    Object.assign(mockRouteModel, { routeLifecycle: "terminal-error", metadataError: true })
    view.rerender(node())
    expect(screen.queryByLabelText("Resolving conversation")).toBeNull()
    expect(screen.getByRole("button", { name: "Retry" })).not.toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(mockRouteModel.retryMetadata).toHaveBeenCalledTimes(1)
    Object.assign(mockRouteModel, { routeLifecycle: "pending", retryingMetadata: true })
    view.rerender(node())
    expect(screen.queryByLabelText("Resolving conversation")).toBeNull()
    expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled()
    view.unmount()
  })

  it("shows an authoritative full-width thread target before the effect-owned pointer commits", async () => {
    configureThreadRoute()
    mockCurrentChannelId.value = null
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })

    expect(screen.getByTestId("community-thread-split")).toHaveAttribute("data-layout", "full")
    expect(screen.queryByTestId("community-thread-split-parent")).not.toBeInTheDocument()
    expect(screen.getByTestId("community-thread-split-panel")).toBeInTheDocument()
    expect(mockedUseChannelMessageFeed).toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
    expect(mockDismissConversation).toHaveBeenLastCalledWith("viewer_1", expect.objectContaining({ channelId: "channel_1" }), false)
    renderer.unmount()
  })

  it("shows a qualified target while the previous pointer still fences client commit", () => {
    mockCurrentChannelId.value = "previous_channel"
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    const renderer = render(React.createElement(ChannelRoute, {
      serverParam: "server_1",
      channelId: "channel_1",
    }))

    expect(renderer.container.querySelector("[data-message-list-skeleton]")).toBeNull()
    expect(mockedUseChannelMessageFeed).toHaveBeenCalled()
    expect(mockSetLastChannel).not.toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
  })

  it("keeps qualified content with a cleared pointer without re-committing route memory", () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const renderer = render(React.createElement(ChannelRoute, {
      serverParam: "server_1",
      channelId: "channel_1",
    }))
    expect(mockedUseChannelMessageFeed).toHaveBeenCalledOnce()
    expect(mockCommitLastCommunityRoute).toHaveBeenCalledOnce()

    mockedUseChannelMessageFeed.mockClear()
    mockCommitLastCommunityRoute.mockClear()
    mockSetLastChannel.mockClear()
    mockCurrentChannelId.value = null
    act(() => {
      renderer.rerender(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })

    expect(renderer.container.querySelector("[data-message-list-skeleton]")).toBeNull()
    expect(mockedUseChannelMessageFeed).toHaveBeenCalled()
    expect(mockSetLastChannel).not.toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
  })

  it("does not infer a target deletion from a secondary directory omission", () => {
    mockSearchParams.value = ""
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const renderer = render(React.createElement(ChannelRoute, {
      serverParam: "server_1",
      channelId: "channel_1",
    }))

    Object.assign(mockRouteModel, {
      channel: null,
      isChild: true,
      routeHydrated: false,
      routeLifecycle: "pending",
      server: {
        ...mockRouteModel.server,
        categories: [{ channels: [{ id: "channel_2", name: "survivor", type: "text" }] }],
      },
    })
    mockDismissConversation.mockClear()
    act(() => {
      renderer.rerender(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })

    expect(mockClearLastChannel).not.toHaveBeenCalled()
    expect(mockRouter.replace).not.toHaveBeenCalled()
    expect(mockDismissConversation).toHaveBeenCalledWith(
      "viewer_1",
      { kind: "server", serverId: "server_1", channelId: "channel_1" },
      false,
    )
    expect(mockDismissConversation).not.toHaveBeenCalledWith(
      "viewer_1",
      { kind: "server", serverId: "server_1", channelId: "channel_1" },
      true,
    )
  })

  it("keeps server ejection when revocation removes the former top-level channel", () => {
    mockSearchParams.value = ""
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    let runtime!: ReturnType<typeof useCommunityRuntime>
    function Route() {
      const current = useCommunityRuntime()
      React.useLayoutEffect(() => { runtime = current }, [current])
      return React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" })
    }
    const renderer = render(React.createElement(Route))
    mockRouter.replace.mockClear()
    mockedUseChannelMessageFeed.mockClear()

    act(() => {
      runtime.ws.actions.revokeServerAccess("server_1")
      expect(runAuthoritativeServerEject({
        serverId: "server_1", servers: [], isSuccess: true, isFetching: false,
        consumeVoluntaryLeave: () => false, clearLastChannel: mockClearLastChannel,
        toast: vi.fn(), replace: mockRouter.replace,
      })).toBe(true)
      Object.assign(mockRouteModel, { server: null, channel: null, isChild: false,
        routeHydrated: false, routeLifecycle: "pending" })
      renderer.rerender(React.createElement(Route))
    })

    expect(mockRouter.replace).toHaveBeenCalledExactlyOnceWith("/c/me")
    expect(mockClearLastChannel).toHaveBeenCalledExactlyOnceWith("server_1")
    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalled()
  })

  it("mounts a qualified child composer while window-dependent read actions remain pending", () => {
    configureThreadRoute()
    mockRouteModel.windowReady = false
    mockedUseChannelMessageFeed.mockReturnValue(feed({ isLoading: true, navigationBlocked: true, messages: [] }))
    const view = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(view.container.querySelector('textarea[data-draft-key="server_1/channel_1"]')).not.toBeNull()
    expect(mockDismissConversation).toHaveBeenCalledExactlyOnceWith("viewer_1", { kind: "server", serverId: "server_1", channelId: "channel_1" }, false)
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
    expect(mockOpenerGate).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: "pending" }))
  })

  it("commits and dismisses only a ready top-level channel for the active account", async () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    await act(async () => {
      render(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })
    expect(mockCommitLastCommunityRoute).toHaveBeenCalledWith(
      "viewer_1",
      "/c/channels/server_1/channel_1",
    )
    expect(mockDismissConversation).toHaveBeenCalledExactlyOnceWith(
      "viewer_1",
      { kind: "server", serverId: "server_1", channelId: "channel_1" },
      true,
    )
  })

  it.each([
    ["thread", () => configureThreadRoute()],
    ["forum", () => Object.assign(mockRouteModel, {
      channel: { id: "channel_1", name: "forum", type: "forum" },
      isForum: true,
    })],
  ] as const)("dismisses a ready %s surface with the exact viewer and target", (_surface, setup) => {
    setup()
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    render(React.createElement(ChannelRoute, {
      serverParam: "server_1",
      channelId: "channel_1",
    }))

    expect(mockDismissConversation).toHaveBeenCalledExactlyOnceWith(
      "viewer_1",
      { kind: "server", serverId: "server_1", channelId: "channel_1" },
      true,
    )
  })

  it.each([
    ["denied", () => { mockRouteModel.routeHydrated = false }],
    ["pending", () => {
      mockRouteModel.routeLifecycle = "pending"
      mockRouteModel.routeHydrated = false
    }],
    ["redirect", () => { mockCurrentChannelId.value = "previous_channel" }],
  ] as const)("does not dismiss while the server surface is %s", (_state, setup) => {
    setup()
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    render(React.createElement(ChannelRoute, {
      serverParam: "server_1",
      channelId: "channel_1",
    }))

    expect(mockDismissConversation).toHaveBeenCalledExactlyOnceWith(
      "viewer_1",
      { kind: "server", serverId: "server_1", channelId: "channel_1" },
      false,
    )
  })

  it.each([
    ["owner", true],
    ["admin", true],
    ["member", false],
  ] as const)("maps the %s role to the live text-channel Pin capability", async (role, allowed) => {
    mockMemberViewModel.myRole = role
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    await act(async () => {
      render(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })

    expect(mockCanManageServer).toHaveBeenCalledWith(role)
    const onPin = mockedMessageList.mock.calls.at(-1)?.[0].onPin
    if (allowed) expect(onPin).toEqual(expect.any(Function))
    else expect(onPin).toBeUndefined()
  })

  it("defers child seq cleanup until the handoff nonce has its own cleanup", async () => {
    mockSearchParams.value = "inboxThreadOpener=nonce-1&seq=42&keep=1"
    mockedUseChannelMessageFeed.mockReturnValue(feed({ resolvedAnchorMessageId: "m_target", initialDisplayReady: true }))
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })
    expect(mockRouter.replace).not.toHaveBeenCalled()

    mockSearchParams.value = "seq=42&keep=1"
    act(() => {
      renderer.rerender(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })
    expect(mockRouter.replace).toHaveBeenCalledWith(
      "/c/channels/server_1/channel_1?keep=1",
      { scroll: false },
    )
  })

  it.each(["text", "forum"] as const)("opens a %s child thread directly into a full-width channel with Back navigation and zero split parent", async (parentType) => {
    configureThreadRoute()
    mockRouteModel.parent = { id: "parent_1", name: parentType === "forum" ? "questions" : "general", type: parentType }
    mockRouteModel.isForumPostChild = parentType === "forum"
    mockRouteModel.layoutHint = { subtype: "thread", parentChannelId: "parent_1", parentSubtype: parentType }
    mockRouteModel.server.categories = [{
      channels: [{ id: "parent_1", name: parentType === "forum" ? "questions" : "general", type: parentType }],
    }]
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    await act(async () => {
      render(React.createElement(ChannelRoute, {
        serverParam: "server_1",
        channelId: "channel_1",
      }))
    })

    expect(screen.getByTestId("community-thread-split")).toHaveAttribute("data-layout", "full")
    expect(screen.queryByTestId("community-thread-split-parent")).not.toBeInTheDocument()
    expect(mockHeaderParentNavigate.current).toBeTypeOf("function")
    act(() => mockHeaderParentNavigate.current?.())
    expect(mockUiHandlers.goBackMobile).toHaveBeenCalledWith("/c/channels/server_1/parent_1")
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it.each(["text", "thread"])("carries a Marked %s anchor through the existing navigation intent after URL cleanup", kind => {
    if (kind === "thread") configureThreadRoute()
    mockSearchParams.value = "keep=1"
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const route = () => React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" })
    const renderer = render(route())
    for (const seq of [7, 19]) {
      mockNavigation.entryIntent = { href: `/c/channels/server_1/channel_1?seq=${seq}` }
      renderer.rerender(route())
      expect(mockedUseChannelMessageFeed.mock.lastCall?.[0].anchorSeq).toBe(seq)
      renderer.rerender(route())
      expect(mockedUseChannelMessageFeed.mock.lastCall?.[0].anchorSeq).toBe(seq)
    }
    mockNavigation.entryIntent = { href: "/c/channels/server_1/channel_1" }
    renderer.rerender(route())
    expect(mockedUseChannelMessageFeed.mock.lastCall?.[0].anchorSeq).toBeNull()
    expect(mockRouter.replace).not.toHaveBeenCalled()
  })

  it("renders a qualified server target before the client subscription effect while retaining client readiness fences", () => {
    mockCurrentChannelId.value = null
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    renderToString(React.createElement(QueryClientProvider, { client: registry.queryClient },
      React.createElement(CommunityDbProvider, { registry }, React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))))
    expect(mockedMessageList).toHaveBeenCalled()
    expect(mockCommitLastCommunityRoute).not.toHaveBeenCalled()
    expect(mockDismissConversation).toHaveBeenLastCalledWith("viewer_1", { kind: "server", serverId: "server_1", channelId: "channel_1" }, false)
  })

  it("keeps cold document metadata and body on the same explicit target after URL cleanup", async () => {
    const view = render(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(vi.mocked(useChannelRouteModel).mock.lastCall?.[4]).toBe(42)
    mockSearchParams.value = "keep=1"
    view.rerender(React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }))
    expect(vi.mocked(useChannelRouteModel).mock.lastCall?.[4]).toBe(42)
    expect(mockedUseChannelMessageFeed.mock.lastCall?.[0].anchorSeq).toBe(42)
  })

  it("keeps the route anchor until MessageList reports a successful jump", async () => {
    let surfaceFeed = feed({ messages: [{ id: "m_unrelated" }], resolvedAnchorMessageId: "m_target", initialDisplayReady: true })
    mockedUseChannelMessageFeed.mockImplementation(() => surfaceFeed)
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })

    expect(mockedUseChannelMessageFeed).toHaveBeenCalledTimes(1)
    expect(mockRouter.replace).toHaveBeenCalledWith(
      "/c/channels/server_1/channel_1?keep=1",
      { scroll: false },
    )
    expect(mockedUseChannelMessageFeed).toHaveBeenCalledWith(expect.objectContaining({ channelId: "channel_1" }))
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBe("m_target")

    surfaceFeed = feed({ messages: [{ id: "m_target", seq: 42 }], resolvedAnchorMessageId: "m_target", initialDisplayReady: true })
    act(() => {
      renderer!.rerender(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })

    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBe("m_target")
    act(() => vi.advanceTimersByTime(5000))
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBe("m_target")
    act(() => mockedMessageList.mock.calls.at(-1)?.[0].onScrollTargetConsumed?.("m_target"))
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBeNull()
  })

  it("clears the route anchor only after the authoritative anchor request errors", async () => {
    let surfaceFeed = feed({ messages: [{ id: "m_unrelated" }], resolvedAnchorMessageId: "m_target", initialDisplayReady: true })
    mockedUseChannelMessageFeed.mockImplementation(() => surfaceFeed)
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })

    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBe("m_target")
    surfaceFeed = feed({ messages: [{ id: "m_unrelated" }], resolvedAnchorMessageId: "m_target", isError: true })
    act(() => {
      renderer!.rerender(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBeNull()
  })

  it("does not initialize an active message feed for a forum route", async () => {
    Object.assign(mockRouteModel, {
      channel: { id: "channel_1", name: "forum", type: "forum" },
      isForum: true,
    })
    mockedUseChannelMessageFeed.mockImplementation(() => feed())

    await act(async () => {
      render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })

    expect(mockedUseChannelMessageFeed).not.toHaveBeenCalled()
    expect(mockedUseChannelMemberViewModel).toHaveBeenCalledTimes(1)
    expect(mockedForumChannelSurface).toHaveBeenCalledTimes(1)
    expect(mockedForumChannelSurface).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "channel_1",
      serverId: "server_1",
    }), undefined)
  })

  it("initializes only the child feed for a thread route", async () => {
    configureThreadRoute()
    mockedUseChannelMessageFeed.mockImplementation(() => feed({ anchorInCache: true, resolvedAnchorMessageId: "m_target", initialDisplayReady: true }))

    await act(async () => {
      render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })

    expect(mockedUseChannelMessageFeed).toHaveBeenCalledTimes(1)
    expect(mockedUseChannelMessageFeed).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "channel_1",
    }))
    expect(mockRouter.replace).toHaveBeenLastCalledWith(
      "/c/channels/server_1/channel_1?keep=1",
      { scroll: false },
    )
  })

  it("requests the verified parent through the shared Back control", async () => {
    configureThreadRoute()
    mockBreakpoint.value = "mobile"
    mockedUseChannelMessageFeed.mockImplementation(() => feed({ anchorInCache: true }))

    await act(async () => {
      render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })
    act(() => mockHeaderParentNavigate.current?.())

    expect(mockUiHandlers.goBackMobile).toHaveBeenCalledWith(
      "/c/channels/server_1/parent_1",
    )
    expect(mockUiHandlers.replacePath).not.toHaveBeenCalled()
  })

  it("requests the canonical server root through the shared Back control", async () => {
    mockBreakpoint.value = "mobile"
    mockedUseChannelMessageFeed.mockImplementation(() => feed())

    await act(async () => {
      render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })
    act(() => mockHeaderServerNavigate.current?.())

    expect(mockUiHandlers.goBackMobile).toHaveBeenCalledWith(
      "/c/channels/server_1",
    )
    expect(mockUiHandlers.replacePath).not.toHaveBeenCalled()
  })

  it("keeps a child target through warm cache and 5000ms until MessageList consumes it", async () => {
    configureThreadRoute()
    let childFeed = feed({ messages: [{ id: "m_unrelated" }], resolvedAnchorMessageId: "m_target", anchorInCache: true, initialDisplayReady: true })
    mockedUseChannelMessageFeed.mockImplementation(() => childFeed)
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })

    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBe("m_target")
    childFeed = feed({ messages: [{ id: "m_target", seq: 42 }], resolvedAnchorMessageId: "m_target", anchorInCache: true, initialDisplayReady: true })
    act(() => {
      renderer!.rerender(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })
    act(() => vi.advanceTimersByTime(5000))
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBe("m_target")
    act(() => mockedMessageList.mock.calls.at(-1)?.[0].onScrollTargetConsumed?.("m_target"))
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBeNull()
  })

  it("clears a missing child target only after the child feed errors", async () => {
    configureThreadRoute()
    let childFeed = feed({ messages: [{ id: "m_unrelated" }], resolvedAnchorMessageId: "m_target", anchorInCache: true, initialDisplayReady: true })
    mockedUseChannelMessageFeed.mockImplementation(() => childFeed)
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBe("m_target")

    childFeed = feed({ messages: [{ id: "m_unrelated" }], resolvedAnchorMessageId: "m_target", isError: true, anchorInCache: true })
    act(() => {
      renderer!.rerender(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
      )
    })
    expect(mockedMessageList.mock.calls.at(-1)?.[0].scrollToMessageId).toBeNull()
  })

  it("preserves the outer ChannelRouteFrame main split shell across warm server switches", () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const renderer = render(
      React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
    )
    const mainBefore = renderer.container.querySelector("main")
    expect(mainBefore).not.toBeNull()

    Object.assign(mockRouteModel, {
      server: {
        id: "server_2",
        name: "Server Two",
        categories: [{ id: "cat_2", name: "Text", channels: [{ id: "channel_2", name: "beta", type: "text" }] }],
      },
      channel: { id: "channel_2", name: "beta", type: "text" },
    })
    act(() => {
      renderer.rerender(
        React.createElement(ChannelRoute, { serverParam: "server_2", channelId: "channel_2" }),
      )
    })

    expect(renderer.container.querySelector("main")).toBe(mainBefore)
    renderer.unmount()
  })

  it("preserves the primary ChannelTargetPane and composer DOM across mobile <-> desktop breakpoint transitions", () => {
    mockBreakpoint.value = "mobile"
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    Object.assign(mockRouteModel, {
      server: {
        id: "server_1",
        name: "Server",
        categories: [{ id: "cat_1", name: "Text", channels: [{ id: "parent_1", name: "general", type: "text" }] }],
      },
      channel: { id: "parent_1", name: "general", type: "text" },
      parent: null,
      isChild: false,
      isForum: false,
      routeLifecycle: "ready",
      routeHydrated: true,
      skeletonSubtype: "text",
      layoutHint: { parentChannelId: null, kind: "text" },
    })
    const renderer = render(
      React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "parent_1" }),
    )
    const composer = renderer.container.querySelector<HTMLTextAreaElement>('[data-draft-key="server_1/parent_1"]')!
    expect(composer).not.toBeNull()
    fireEvent.change(composer, { target: { value: "Survive 640px resize" } })

    mockBreakpoint.value = "desktop"
    act(() => {
      renderer.rerender(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "parent_1" }),
      )
    })
    expect(renderer.container.querySelector('[data-draft-key="server_1/parent_1"]')).toBe(composer)
    expect(composer).toHaveValue("Survive 640px resize")

    mockBreakpoint.value = "mobile"
    act(() => {
      renderer.rerender(
        React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "parent_1" }),
      )
    })
    expect(renderer.container.querySelector('[data-draft-key="server_1/parent_1"]')).toBe(composer)
    expect(composer).toHaveValue("Survive 640px resize")
    renderer.unmount()
  })

  it("forwards server cold-boot error and retry controls into useChannelMemberViewModel", () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    Object.assign(mockRouteModel, {
      server: null,
      serverError: true,
      retryingServer: true,
      routeLifecycle: "ready",
      routeHydrated: true,
      skeletonSubtype: "text",
    })
    const renderer = render(
      React.createElement(ChannelRoute, { serverParam: "server_1", channelId: "channel_1" }),
    )
    expect(mockedUseChannelMemberViewModel).toHaveBeenLastCalledWith(expect.objectContaining({
      serverId: "server_1",
      currentServer: null,
      serverError: true,
      retryingServer: true,
      onRetryServer: mockRouteModel.retryServer,
    }))
    renderer.unmount()
  })
})
