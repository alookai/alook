import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { screen } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { ConversationActivityContext } from "@/contexts/view-activity"

const mocks = vi.hoisted(() => ({
  pathname: "/c/me/th_gdm_1",
  searchParams: new URLSearchParams("seq=5"),
  push: vi.fn(),
  replace: vi.fn(),
  wsSubscribe: vi.fn(),
  wsUnsubscribe: vi.fn(),
  wsClaimSecondary: vi.fn(),
  wsReleaseSecondary: vi.fn(),
  useDmMessages: vi.fn(),
  useChannelMetadata: vi.fn(),
  useGroupDmView: vi.fn(),
  registerUiHandlers: vi.fn(),
  setCurrentChannelId: vi.fn(),
  threadSurfaceRender: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useSearchParams: () => mocks.searchParams,
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}))
vi.mock("@/lib/community/navigation/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community/navigation/navigation")>()),
  useCommunityHistoryRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "mobile",
  useIsMobile: () => true,
}))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSubscribe: (...args: unknown[]) => mocks.wsSubscribe(...args),
  communityWsUnsubscribe: (...args: unknown[]) => mocks.wsUnsubscribe(...args),
  communityWsClaimSecondaryChannel: (...args: unknown[]) => mocks.wsClaimSecondary(...args),
  communityWsReleaseSecondaryChannel: (...args: unknown[]) => mocks.wsReleaseSecondary(...args),
  communityWsSendTyping: vi.fn(),
  communityWsEndTyping: vi.fn(),
}))
vi.mock("@/stores/community/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community/runtime")>()
  return {
    ...actual,
    useCommunityRuntime: () => {
      const runtime = actual.useCommunityRuntime()
      return {
        ...runtime,
        ui: {
          ...runtime.ui,
          actions: {
            ...runtime.ui.actions,
            registerUiHandlers: (...args: unknown[]) => {
              mocks.registerUiHandlers(...args)
              return runtime.ui.actions.registerUiHandlers(...(args as Parameters<typeof runtime.ui.actions.registerUiHandlers>))
            },
            setCurrentChannelId: (...args: unknown[]) => {
              mocks.setCurrentChannelId(...args)
              return runtime.ui.actions.setCurrentChannelId(...(args as Parameters<typeof runtime.ui.actions.setCurrentChannelId>))
            },
          },
        },
      }
    },
  }
})
vi.mock("@/hooks/community/use-channel-metadata", () => ({
  useChannelMetadata: (...args: unknown[]) => mocks.useChannelMetadata(...args),
}))
vi.mock("@/hooks/community/use-messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/community/use-messages")>()),
  useDmMessages: (...args: unknown[]) => mocks.useDmMessages(...args),
}))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => ({
    dms: [{
      id: "gdm_1",
      kind: "group_dm",
      name: "Launch Crew",
      memberCount: 2,
      memberPreviews: [],
      userId: "",
      avatar: "",
      status: "online",
      preview: "",
    }],
    isLoading: false,
    isError: false,
    isSuccess: true,
    isFetching: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({ friends: [], blocked: [] }),
}))
vi.mock("@/hooks/community/use-notification-settings", () => ({
  useNotificationSettings: () => ({ channel: {}, server: {} }),
}))
vi.mock("@/hooks/community/use-read-state", () => ({
  useReadState: () => ({ data: undefined, isFetching: false }),
}))
vi.mock("@/hooks/community/use-timeline-read-observer", () => ({
  useTimelineReadObserver: () => {},
}))
vi.mock("@/hooks/community/use-message-unread-count", () => ({
  useMessageUnreadCount: () => 0,
}))
vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: () => ({
    directory: [],
    isResolved: true,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useCrossServerChannelRefCandidates: () => ({
    channelRefCandidates: [],
    channelRefCandidateSource: { loading: false, failed: false },
    onChannelRefIntent: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-dm-message-sender", () => ({
  useDmMessageSender: () => ({ accept: vi.fn(), retry: vi.fn() }),
}))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({
  useNativeSystemNotificationConversationDismissal: () => {},
}))
vi.mock("@/hooks/community/mutations", () => ({
  useAddReactionApi: () => vi.fn(),
  useToggleReactionApi: () => vi.fn(),
  useToggleMark: () => vi.fn(),
  useSetChannelNotif: () => ({ mutate: vi.fn() }),
  useSendDmMessage: () => ({ mutateAsync: vi.fn() }),
  useCreateThread: () => ({ mutateAsync: vi.fn() }),
  useDeleteMessage: () => ({ mutateAsync: vi.fn() }),
  usePinDm: () => ({ mutate: vi.fn() }),
  useUnblockUser: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock("@/components/community/channels/channel-following-bots", () => ({
  useConversationFollowingBots: () => ({ toggle: null, tray: null }),
}))
vi.mock("@/components/community/channels/dm/use-group-dm-view", () => ({
  useGroupDmView: (...args: unknown[]) => mocks.useGroupDmView(...args),
}))
vi.mock("@/components/community/channels/conversation-surface", () => ({
  ConversationSurface: ({ channelId, embedded }: { channelId: string; embedded?: boolean }) =>
    React.createElement("div", {
      "data-testid": `dm-surface-${channelId}`,
      "data-embedded": String(Boolean(embedded)),
    }),
}))
vi.mock("@/components/community/channels/thread-channel-surface", () => ({
  ThreadChannelSurface: (props: { channelId: string; anchorSeq: number | null }) => {
    mocks.threadSurfaceRender(props)
    return React.createElement("div", {
      "data-testid": `thread-surface-${props.channelId}`,
      "data-anchor-seq": String(props.anchorSeq ?? ""),
    })
  },
}))
vi.mock("@/components/community/members/channel-member-view-model", () => ({
  useChannelMemberViewModel: () => ({
    composerMembers: [],
    composerMentionCandidates: undefined,
    memberPanelProps: {
      memberScopeId: "dm:th_gdm_1",
      members: [],
      membersLoading: false,
      membersKnown: true,
      memberActionsEnabled: true,
      membersFailed: false,
      membersRefreshing: false,
      onRetryMembers: vi.fn(),
      membersLoadingMore: false,
      membersHasMore: false,
      onLoadMoreMembers: vi.fn(),
      onSearchMembers: vi.fn(),
    },
    manageMembersDialog: null,
    canAddMembers: false,
    openManageMembers: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useChannelPresence: () => ({ members: [] }),
}))

import { DmRoute } from "./dm-route"
import { DmView } from "./dm-view"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"

function routeContextValue(href: string) {
  return {
    breakpoint: "mobile" as const,
    frame: { ...normalizeCommunityHref(href), revision: 1 },
    navigation: {
      publishedHref: href,
      pendingHref: null,
      navigationPending: false,
      entryIntent: null,
      push: mocks.push,
      pushImmediate: mocks.push,
      replace: mocks.replace,
      resolveAndPush: vi.fn(async () => true),
      cancelPendingNavigation: vi.fn(),
      captureIntent: () => () => true,
    },
    openInbox: vi.fn(),
    ownerDeleteRouteScope: undefined,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pathname = "/c/me/th_gdm_1"
  mocks.searchParams = new URLSearchParams("seq=5")
  mocks.useChannelMetadata.mockImplementation((_serverId: string | null, channelId: string) => {
    if (channelId === "th_gdm_1") {
      return {
        status: "readable",
        canRead: true,
        denied: false,
        revoked: false,
        identityKnown: true,
        denialCode: null,
        data: {
          id: "th_gdm_1",
          serverId: null,
          type: "thread",
          name: "Release notes",
          parentChannelId: "gdm_1",
          parentMessageId: "op_1",
          creatorId: "alice",
        },
        retry: vi.fn(),
        retrying: false,
      }
    }
    return {
      status: "readable",
      canRead: true,
      denied: false,
      revoked: false,
      identityKnown: true,
      denialCode: null,
      data: {
        id: "gdm_1",
        serverId: null,
        type: "group_dm",
        name: "Launch Crew",
        parentChannelId: null,
        parentMessageId: null,
        creatorId: "alice",
      },
      retry: vi.fn(),
      retrying: false,
    }
  })
  mocks.useDmMessages.mockReturnValue({
    messages: [],
    privateEvents: [],
    isLoading: false,
    isPending: false,
    isFetching: false,
    isError: false,
    initialLoadError: null,
    initialDisplayReady: true,
    retryingInitialLoad: false,
    retryInitialLoad: vi.fn(),
    navigationBlocked: false,
    resolvedAnchorMessageId: null,
    targetPositionDataState: "ready",
    targetLoadError: null,
    newBoundary: null,
    latestSeq: 10,
    historyStartKnown: true,
    hasMoreOlder: false,
    hasMoreNewer: false,
    isFetchingOlder: false,
    isFetchingNewer: false,
    fetchOlder: vi.fn(),
    fetchNewer: vi.fn(),
    jumpToPresent: vi.fn(),
    refetch: vi.fn(),
  })
  mocks.useGroupDmView.mockReturnValue({
    rightPanel: null,
    setRightPanel: vi.fn(),
    toggleRightPanel: vi.fn(),
    inviteOpen: false,
    setInviteOpen: vi.fn(),
    rawName: "Launch Crew",
    displayName: "Launch Crew",
    memberPreviews: [],
    memberCount: 2,
    existingMemberIds: new Set(["viewer", "alice"]),
    composerMembers: [],
    panelMembers: [],
    setMemberSearchQuery: vi.fn(),
    membersLoading: false,
    membersKnown: true,
    membersFailed: false,
    refetchMembers: vi.fn(),
    threads: [],
    threadsLoading: false,
    threadsKnown: true,
    threadsError: false,
    retryThreads: vi.fn(),
    isCreator: false,
    isLastHumanCreator: false,
    isFull: false,
    resolveMemberName: () => undefined,
    onRename: undefined,
    onLeave: undefined,
    leaveGroup: vi.fn(async () => {}),
    onRemoveMember: vi.fn(async () => {}),
    onDissolve: undefined,
  })
})

describe("group_dm side-thread mobile focus and anchor isolation", () => {
  it("keeps mobile background parent DmView embedded and prevents clobbering thread WS focus, handlers, or anchorSeq", () => {
    const view = render(
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", email: "viewer@example.test", avatar: "" }}>
        <CommunityRouteContext.Provider value={routeContextValue("/c/me/th_gdm_1?seq=5")}>
          <DmRoute dmId="th_gdm_1" targetHref="/c/me/th_gdm_1?seq=5" routeCommitted />
        </CommunityRouteContext.Provider>
      </CurrentUserProvider>,
    )

    // Both background parent group_dm (embedded) and foreground thread are mounted on mobile.
    expect(screen.getByTestId("dm-surface-gdm_1")).toHaveAttribute("data-embedded", "true")
    expect(screen.getByTestId("thread-surface-th_gdm_1")).toHaveAttribute("data-anchor-seq", "5")

    // Parent group_dm must NOT borrow the thread's ?seq=5 anchor.
    expect(mocks.useDmMessages).toHaveBeenCalledWith(
      "gdm_1",
      expect.objectContaining({ anchorSeq: null }),
    )

    // Only the foreground thread claims currentChannelId and WS subscription.
    expect(mocks.setCurrentChannelId).toHaveBeenCalledWith("th_gdm_1")
    expect(mocks.setCurrentChannelId).not.toHaveBeenCalledWith("gdm_1")
    expect(mocks.wsSubscribe).toHaveBeenCalledTimes(1)
    expect(mocks.wsSubscribe).toHaveBeenCalledWith(expect.anything(), { channelId: "th_gdm_1" })
    expect(mocks.wsClaimSecondary).not.toHaveBeenCalled()
    expect(mocks.registerUiHandlers).not.toHaveBeenCalled()

    // Unmounting must only unsubscribe the thread once (background parent DmView must not double-unsubscribe).
    view.unmount()
    expect(mocks.wsUnsubscribe).toHaveBeenCalledTimes(1)
  })

  it("guards DmView WS focus on conversationActive and scopes useDmAnchorSeq strictly to !embedded && pathname === dmHref(dmId)", () => {
    // 1. Inactive standalone DmView on thread URL: no WS focus, no handlers, anchorSeq=null.
    const inactiveView = render(
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", email: "viewer@example.test", avatar: "" }}>
        <ConversationActivityContext value={false}>
          <DmView dmId="gdm_1" routeCommitted />
        </ConversationActivityContext>
      </CurrentUserProvider>,
    )
    expect(mocks.useDmMessages).toHaveBeenCalledWith("gdm_1", expect.objectContaining({ anchorSeq: null }))
    expect(mocks.setCurrentChannelId).not.toHaveBeenCalled()
    expect(mocks.wsSubscribe).not.toHaveBeenCalled()
    expect(mocks.registerUiHandlers).not.toHaveBeenCalled()
    inactiveView.unmount()
    expect(mocks.wsUnsubscribe).not.toHaveBeenCalled()

    vi.clearAllMocks()

    // 2. Active standalone DmView on its own /c/me/gdm_1?seq=2 URL: captures anchorSeq=2 and subscribes.
    mocks.pathname = "/c/me/gdm_1"
    mocks.searchParams = new URLSearchParams("seq=2")
    const activeView = render(
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", email: "viewer@example.test", avatar: "" }}>
        <DmView dmId="gdm_1" routeCommitted />
      </CurrentUserProvider>,
    )
    expect(mocks.useDmMessages).toHaveBeenCalledWith("gdm_1", expect.objectContaining({ anchorSeq: 2 }))
    expect(mocks.setCurrentChannelId).toHaveBeenCalledWith("gdm_1")
    expect(mocks.wsSubscribe).toHaveBeenCalledWith(expect.anything(), { dmConversationId: "gdm_1" })
    expect(mocks.registerUiHandlers).toHaveBeenCalledWith(expect.objectContaining({ jumpToSeq: expect.any(Function) }))
    activeView.unmount()
    expect(mocks.wsUnsubscribe).toHaveBeenCalledTimes(1)
  })
})
