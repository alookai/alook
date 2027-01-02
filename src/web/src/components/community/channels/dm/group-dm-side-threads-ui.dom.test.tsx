import React, { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { CurrentUserProvider } from "@/contexts/community/current-user"

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  pathname: "/c/me/th_gdm_1",
  searchParams: new URLSearchParams("seq=5"),
  useMessage: vi.fn(),
  useChannelMessageFeed: vi.fn(),
  hoverCapable: false,
  capturedScrollToId: null as string | null,
}))

vi.mock("@/contexts/community/module-route", () => ({
  useCommunityRouter: () => ({ push: routerMocks.push, replace: routerMocks.replace }),
}))
vi.mock("@/lib/community/navigation/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community/navigation/navigation")>()),
  useCommunityHistoryRouter: () => ({ push: routerMocks.push, replace: routerMocks.replace }),
}))
vi.mock("next/navigation", () => ({
  usePathname: () => routerMocks.pathname,
  useSearchParams: () => routerMocks.searchParams,
}))
vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => routerMocks.hoverCapable,
}))
vi.mock("@/hooks/community/use-message", () => ({
  useMessage: (...args: unknown[]) => routerMocks.useMessage(...args),
}))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: (...args: unknown[]) => routerMocks.useChannelMessageFeed(...args),
}))
vi.mock("../channel-following-bots", () => ({
  useConversationFollowingBots: () => ({ toggle: null, tray: null }),
}))
vi.mock("../conversation-surface", () => ({
  ConversationSurface: ({
    header,
    messageListProps,
  }: {
    header: React.ReactNode
    messageListProps?: {
      hero?: React.ReactNode
      scrollToMessageId?: string | null
      typingScope?: string
      messages?: Array<{ id: string; content?: string }>
    }
  }) => {
    routerMocks.capturedScrollToId = messageListProps?.scrollToMessageId ?? null
    return React.createElement(
      "div",
      {
        "data-testid": "mock-surface",
        "data-scroll-to": messageListProps?.scrollToMessageId ?? "",
        "data-typing-scope": messageListProps?.typingScope ?? "",
      },
      header,
      messageListProps?.hero,
      ...(messageListProps?.messages ?? []).map((m) =>
        React.createElement("div", { key: m.id, "data-message-id": m.id }, m.content ?? ""),
      ),
    )
  },
}))

import { openMessageContextThread } from "../../messages/message-context-sheet"
import { GroupDmHeader, GroupDmSidePanel } from "./group-dm-chrome"
import { ThreadChannelSurface } from "../thread-channel-surface"
import { useInboxAttention } from "@/hooks/community/use-inbox"

beforeEach(() => {
  vi.clearAllMocks()
  routerMocks.pathname = "/c/me/th_gdm_1"
  routerMocks.searchParams = new URLSearchParams("seq=5")
  routerMocks.hoverCapable = false
  routerMocks.capturedScrollToId = null
})

describe("group_dm side threads Web UI, 1:1 DM guard, and mobile fresh-tab deep-link flow", () => {
  it("enables threads on group_dm chrome and context sheet while keeping 1:1 DM threads disabled", async () => {
    const push = vi.fn()
    const close = vi.fn()

    // 1:1 DM stays blocked.
    expect(openMessageContextThread({ type: "dm", isGroupDm: false, threadId: "th_1", push, close })).toBe(false)
    expect(push).not.toHaveBeenCalled()

    // group_dm navigates to flat /c/me/<threadId> URL.
    expect(openMessageContextThread({ type: "dm", isGroupDm: true, threadId: "th_gdm_1", push, close })).toBe(true)
    expect(push).toHaveBeenCalledWith("/c/me/th_gdm_1")
    expect(close).toHaveBeenCalledOnce()

    const onOpenThread = vi.fn()
    const toggleRightPanel = vi.fn()
    const group = {
      rightPanel: "threads" as const,
      setRightPanel: vi.fn(),
      toggleRightPanel,
      inviteOpen: false,
      setInviteOpen: vi.fn(),
      rawName: "Launch Crew",
      displayName: "Launch Crew",
      memberPreviews: [],
      memberCount: 3,
      existingMemberIds: new Set(["viewer", "alice", "bob"]),
      composerMembers: [],
      panelMembers: [],
      setMemberSearchQuery: vi.fn(),
      membersLoading: false,
      membersKnown: true,
      membersFailed: false,
      refetchMembers: vi.fn(),
      threads: [{
        id: "th_gdm_1",
        name: "Release notes",
        messageCount: 5,
        lastMessageAt: "2026-12-07T00:05:00.000Z",
        parent: { authorName: "Alice", text: "Kickoff post" },
      }],
      threadsLoading: false,
      threadsKnown: true,
      threadsError: false,
      retryThreads: vi.fn(),
      isCreator: true,
      isLastHumanCreator: false,
      isFull: false,
      resolveMemberName: () => undefined,
      onRename: undefined,
      onLeave: undefined,
      leaveGroup: vi.fn(async () => {}),
      onRemoveMember: vi.fn(async () => {}),
      onDissolve: undefined,
    }

    // Render header with no panel open first to verify the overflow menu exposes Threads.
    const headerView = render(
      <GroupDmHeader group={{ ...group, rightPanel: null }} notifLevel="All Messages" onSetNotifLevel={vi.fn()} onBack={vi.fn()} />,
    )
    const moreBtn = screen.getByRole("button", { name: /more|actions|options/i })
    fireEvent.pointerDown(moreBtn)
    fireEvent.click(moreBtn)
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /threads/i }))
    expect(toggleRightPanel).toHaveBeenCalledWith("threads")
    headerView.unmount()

    render(
      <GroupDmSidePanel
        dmId="gdm_1"
        viewerUserId="viewer"
        historyAllowed
        group={group}
        onOpenThread={onOpenThread}
        onOpenProfile={vi.fn()}
      />,
    )

    expect(await screen.findByRole("heading", { name: "Threads" })).toBeInTheDocument()
    fireEvent.click(screen.getByText("Release notes"))
    expect(onOpenThread).toHaveBeenCalledWith("th_gdm_1")
  })

  it("projects Inbox mention on an older reply in a group_dm side thread, scrolls exact reply into view on fresh mobile tab, and jumps via ThreadOpener to parent group_dm root message", async () => {
    // 1. Fresh-tab Inbox projection retains group_dm side thread unread + older mention without dropping !serverId threads.
    const owner = await createCommunityQueryOwner("viewer")
    await owner.registry.collections.profiles.utils.writeInsert([
      { id: "viewer", name: "Viewer", discriminator: "0001", avatar: "", avatarVersion: 0 },
      { id: "alice", name: "Alice", discriminator: "0002", avatar: "", avatarVersion: 0 },
    ])
    await owner.registry.collections.channels.utils.writeInsert([
      {
        id: "gdm_1",
        serverId: null,
        categoryId: null,
        name: "Launch Crew",
        type: "group_dm",
        topic: "",
        position: 0,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: "alice",
        messageCount: 10,
        archived: false,
        muted: false,
        lastMessageAt: "2026-12-07T00:02:00.000Z",
        createdAt: "2026-12-07T00:00:00.000Z",
        tags: [],
        pending: false,
        memberCount: 2,
        memberPreviewIds: ["viewer", "alice"],
      },
      {
        id: "th_gdm_1",
        serverId: null,
        categoryId: null,
        name: "Release notes",
        type: "thread",
        topic: "",
        position: 0,
        parentChannelId: "gdm_1",
        parentMessageId: "op_1",
        creatorId: "alice",
        messageCount: 25,
        archived: false,
        muted: false,
        lastMessageAt: "2026-12-07T00:25:00.000Z",
        createdAt: "2026-12-07T00:03:00.000Z",
        tags: [],
        pending: false,
        openerSeq: 2,
        openerUnread: false,
      },
    ])
    await owner.registry.collections.channelMemberships.utils.writeInsert([
      { id: channelMembershipKey("gdm_1", "viewer", "access"), channelId: "gdm_1", userId: "viewer", relation: "access", source: "explicit" },
      { id: channelMembershipKey("th_gdm_1", "viewer", "access"), channelId: "th_gdm_1", userId: "viewer", relation: "access", source: "explicit" },
    ])
    await owner.registry.collections.messages.utils.writeInsert({
      id: "msg_5",
      channelId: "th_gdm_1",
      authorId: "alice",
      authorName: "Alice",
      type: "chat",
      seq: 5,
      content: "Older reply mentioning @Viewer#0001",
      replyToId: null,
      clientNonce: null,
      createdAt: "2026-12-07T00:05:00.000Z",
      reactions: [],
      attachments: [],
    })
    await owner.registry.collections.attentionScopes.utils.writeInsert({
      scopeId: "th_gdm_1",
      channelId: "th_gdm_1",
      serverId: null,
      parentChannelId: "gdm_1",
      ordinaryUnread: true,
      lastUnreadSeq: 25,
      unreadCount: 20,
      lastAttentionSeq: 5,
      attentionCount: 1,
    })
    await owner.registry.collections.attentionItems.utils.writeInsert({
      id: "mention:men_5",
      kind: "mention",
      sourceId: "men_5",
      scopeId: "th_gdm_1",
      messageId: "msg_5",
      actorUserId: "alice",
      createdAt: "2026-12-07T00:05:00.000Z",
    })

    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client, userId: "viewer" }, children)
    const inboxHook = renderHook(() => useInboxAttention(), { wrapper })
    await waitFor(() => {
      expect(inboxHook.result.current.dms).toHaveLength(1)
      expect(inboxHook.result.current.mentions).toHaveLength(1)
    })
    expect(inboxHook.result.current.dms[0]).toMatchObject({
      channelId: "th_gdm_1",
      kind: "group_dm_thread",
      parentChannelId: "gdm_1",
      threadName: "Release notes",
      otherUserName: "Launch Crew",
    })
    expect(inboxHook.result.current.mentions[0]).toMatchObject({
      channelId: "th_gdm_1",
      server: "Launch Crew",
      m: expect.objectContaining({ id: "msg_5", seq: 5 }),
    })

    // 2. Fresh mobile tab opens /c/me/th_gdm_1?seq=5: exact older reply msg_5 is targeted for scroll-into-view.
    routerMocks.useMessage.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
      message: {
        id: "op_1",
        seq: 2,
        type: "chat",
        authorId: "alice",
        authorName: "Alice",
        createdAt: "2026-12-07T00:02:00.000Z",
        content: "Original group DM root message",
      },
    })
    routerMocks.useChannelMessageFeed.mockReturnValue({
      messages: [
        { id: "msg_4", seq: 4, authorId: "alice", authorName: "Alice", content: "Earlier reply", createdAt: "2026-12-07T00:04:00.000Z" },
        { id: "msg_5", seq: 5, authorId: "alice", authorName: "Alice", content: "Older reply mentioning @Viewer#0001", createdAt: "2026-12-07T00:05:00.000Z" },
        { id: "msg_6", seq: 6, authorId: "alice", authorName: "Alice", content: "Later reply", createdAt: "2026-12-07T00:06:00.000Z" },
      ],
      resolvedAnchorMessageId: "msg_5",
      positionEntry: { key: "th_gdm_1:seq=5" },
      targetPositionDataState: "ready",
      initialDisplayReady: true,
      retryingInitialLoad: false,
      isLoading: false,
      isFetching: false,
      isError: false,
      targetLoadError: null,
      navigationBlocked: false,
      hasMoreNewer: true,
      jumpToPresent: vi.fn(),
      pinned: [],
      pinnedKnown: true,
      pinnedLoading: false,
      pinnedError: false,
      retryPinned: vi.fn(),
      threads: [],
      threadsKnown: true,
      threadsLoading: false,
      threadsError: false,
      retryThreads: vi.fn(),
    })

    render(
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001", avatar: "", avatarVersion: 0 }}>
      <CommunityRouteContext.Provider value={{
        breakpoint: "mobile",
        frame: { href: "/c/me/th_gdm_1?seq=5", pathname: "/c/me/th_gdm_1", search: "?seq=5", leafKey: "dm:th_gdm_1" },
        navigation: {
          publishedHref: "/c/me/th_gdm_1?seq=5",
          pendingHref: null,
          navigationPending: false,
          entryIntent: null,
          push: routerMocks.push,
          replace: routerMocks.replace,
          captureIntent: () => () => true,
        },
        openInbox: vi.fn(),
      } as never}>
        <ThreadChannelSurface
          channelId="th_gdm_1"
          serverId={null}
          serverParam={null}
          channelName="Release notes"
          viewer={{ id: "viewer", name: "Viewer", avatar: "" }}
          canManagePins={false}
          anchorSeq={5}
          parentChannelId="gdm_1"
          parentMessageId="op_1"
          parentIsForum={false}
          canRenameThread={false}
          onNavigateParent={vi.fn()}
          notificationLevel="All Messages"
          onSetNotificationLevel={vi.fn()}
          composerMembers={[]}
          composerMentionCandidates={undefined}
          channelRefCandidates={[]}
          memberPanelProps={{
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
          }}
          manageMembersDialog={null}
          uiHandlers={{ cancelPendingNavigation: vi.fn(), navigatePath: routerMocks.push }}
          onOpenChild={vi.fn()}
          onOpenProfile={vi.fn()}
          resolveUserName={() => "Alice"}
        />
      </CommunityRouteContext.Provider>
      </CurrentUserProvider>,
    )

    const surface = screen.getByTestId("mock-surface")
    expect(surface).toHaveAttribute("data-scroll-to", "msg_5")
    expect(surface).toHaveAttribute("data-typing-scope", "ch:th_gdm_1")
    expect(screen.getByText("Older reply mentioning @Viewer#0001")).toBeInTheDocument()

    // 3. ThreadOpener renders root message and Jump button is visible on mobile touch (!hoverCapable) and jumps to parent group_dm?seq=2.
    expect(screen.getByText("Original group DM root message")).toBeInTheDocument()
    const jumpButton = screen.getByRole("button", { name: "Jump to message" })
    expect(jumpButton.className).toContain("opacity-100")
    fireEvent.click(jumpButton)
    expect(routerMocks.push).toHaveBeenCalledWith("/c/me/gdm_1?seq=2")
  })
})
