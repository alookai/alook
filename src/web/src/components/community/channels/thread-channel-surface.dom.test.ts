import React from "react"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { DesktopSlotContext, DesktopTabsActionsContext, desktopSlotId } from "@/contexts/community/desktop-tabs"
import { useDesktopTabs } from "@/hooks/community/use-desktop-tabs"
import { desktopTabsStorageKey } from "@/lib/community/navigation/desktop-tabs-store"
import { clearNavigationMemory } from "@/lib/community/navigation/navigation-memory"
import { createStaticDesktopChromeAdapter } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { act, fireEvent, renderHook } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { consumeVoluntaryGroupDmExit } from "@/hooks/community/use-group-dm-mutations"
import { tid } from "@/lib/community/testids"
import { ThreadChannelSurface } from "./thread-channel-surface"
import { ChannelHeader, ChannelHeaderSkeleton } from "./channel-header"
import { CommunityPanel } from "../shell/community-panel"
import { Composer } from "../messages/composer/composer"
import { ConversationFooterShell } from "../messages/composer/conversation-footer-shell"
import { MessageContextSheet } from "../messages/message-context-sheet"
import { preloadMessageContextSheet } from "../messages/message-context-sheet-lazy"
import { preloadChannelPinnedBar } from "./channel-message-surface"
import { MessageList } from "../messages/list/message-list"
import { ThreadOpener } from "../messages/thread-opener"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import { useClaimThreadOpenerReadHandoff } from "@/hooks/community/thread-opener-read-handoff"
import type { MessageChannelControllerValue } from "../messages/list/message-channel-controller"

const mocks = vi.hoisted(() => ({
  breakpoint: "desktop" as "desktop" | "mobile",
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  apiFetch: vi.fn(),
  deleteChannel: vi.fn(),
  renameChannel: vi.fn(),
  toastApiError: vi.fn(),
  toggleReaction: vi.fn(),
  acceptMessage: vi.fn(() => true),
  handleTyping: vi.fn(),
  setReplyTo: vi.fn(),
  jumpToSeq: vi.fn(),
  setContextTarget: vi.fn(),
}))

vi.mock("next/navigation", () => ({ useRouter: () => mocks.router }))
vi.mock("@/lib/api/client", () => ({
  apiFetch: mocks.apiFetch,
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => mocks.breakpoint,
  useIsMobile: () => mocks.breakpoint === "mobile",
}))
vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  useClaimThreadOpenerReadHandoff: vi.fn(),
}))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: vi.fn(),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useDeleteChannel: () => ({ mutateAsync: mocks.deleteChannel }),
  useRenameChannel: () => ({ mutateAsync: mocks.renameChannel }),
  useToggleReactionApi: () => mocks.toggleReaction,
}))
vi.mock("@/components/community/channels/channel-header", () => ({
  ChannelHeader: vi.fn(() => null),
  ChannelHeaderSkeleton: vi.fn(() => null),
}))
vi.mock("@/components/community/shell/community-panel", () => ({
  CommunityPanel: vi.fn(() => null),
}))
vi.mock("@/components/community/shell/shell-overlays-bundle", async () => ({
  MessageContextSheet: (await import("@/components/community/messages/message-context-sheet")).MessageContextSheet,
}))
beforeAll(async () => {
  await Promise.all([preloadMessageContextSheet(), preloadChannelPinnedBar()])
})
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: vi.fn(function ComposerProbe() {
    const active = React.useContext(ConversationActivityContext)
    return React.createElement("div", { "data-testid": "community-composer-input", "data-composer-active": String(active) })
  }),
  ComposerSkeleton: vi.fn(() => null),
}))
vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({
  ConversationFooterSlotProvider: ({ children }: { children: React.ReactNode }) => children,
  ConversationFooterShell: vi.fn(({ children, ...props }: {
    children: React.ReactNode
  }) => React.createElement("div", props, children)),
}))
vi.mock("@/components/community/messages/message-context-sheet", () => ({
  MessageContextSheet: vi.fn(() => null),
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: vi.fn(() => null),
}))
vi.mock("@/components/community/messages/thread-opener", () => ({
  ThreadOpener: vi.fn(() => null),
}))
vi.mock("@/components/community/messages/list/message-channel-controller", () => ({
  MessageChannelController: ({
    feed: messageFeed,
    children,
  }: {
    feed: ReturnType<typeof useChannelMessageFeed>
    children: (controller: MessageChannelControllerValue) => React.ReactNode
  }) => children({
    feed: messageFeed,
    pinnedIds: new Set(["pinned_1"]),
    replyTo: { id: "reply_1", authorName: "Alice", text: "hello" },
    setReplyTo: mocks.setReplyTo,
    scrollTargetId: "m_target",
    setScrollTargetId: vi.fn(),
    consumeScrollTarget: vi.fn(),
    contextTarget: { serverId: "server_1", channelId: "source_1", label: "source", seq: 4 },
    setContextTarget: mocks.setContextTarget,
    openContextSeq: vi.fn(),
    openContextId: vi.fn(),
    onSheetReply: vi.fn(),
    jumpToSeq: mocks.jumpToSeq,
    jumpToQuote: vi.fn(),
    sendDecisionReply: vi.fn(),
    messageActions: {
      onToggleReaction: vi.fn(),
      onReact: vi.fn(),
      onReply: vi.fn(),
      onQuote: vi.fn(),
      onQuoteBlock: vi.fn(),
      onPin: vi.fn(),
      onUnpin: vi.fn(),
      onMark: vi.fn(),
      onCreateThread: vi.fn(),
      onDelete: vi.fn(),
      onDismiss: vi.fn(),
      onCopy: vi.fn(),
      onRetry: vi.fn(),
      onPreviewImage: vi.fn(),
      onPreviewAttachment: vi.fn(),
    },
    threadActions: {
      onToggleReaction: vi.fn(),
      onReact: vi.fn(),
      onReply: vi.fn(),
      onQuote: vi.fn(),
      onQuoteBlock: vi.fn(),
      onPin: vi.fn(),
      onUnpin: vi.fn(),
      onMark: vi.fn(),
      onCreateThread: undefined,
      onDelete: vi.fn(),
      onDismiss: vi.fn(),
      onCopy: vi.fn(),
      onRetry: vi.fn(),
      onPreviewImage: vi.fn(),
      onPreviewAttachment: vi.fn(),
    },
    acceptMessage: mocks.acceptMessage,
    localSubmitVersion: 0,
    handleTyping: mocks.handleTyping,
    typingUsers: ["Alice"],
    typingScope: "ch:thread_1",
  }),
}))

const mockedChannelHeader = vi.mocked(ChannelHeader)
const mockedChannelHeaderSkeleton = vi.mocked(ChannelHeaderSkeleton)
const mockedCommunityPanel = vi.mocked(CommunityPanel)
const mockedComposer = vi.mocked(Composer)
const mockedConversationFooterShell = vi.mocked(ConversationFooterShell)
const mockedMessageContextSheet = vi.mocked(MessageContextSheet)
const mockedMessageList = vi.mocked(MessageList)
const mockedUseChannelMessageFeed = vi.mocked(useChannelMessageFeed)
const mockedUseClaimThreadOpenerReadHandoff = vi.mocked(useClaimThreadOpenerReadHandoff)

function feed(overrides: Record<string, unknown> = {}) {
  return {
    navigationBlocked: false,
    messages: [{ id: "message_1", type: "chat" }],
    isLoading: false,
    isError: false,
    isFetchingOlder: false,
    isFetchingNewer: false,
    hasMoreOlder: false,
    hasMoreNewer: false,
    fetchOlder: vi.fn(),
    fetchNewer: vi.fn(),
    jumpToPresent: vi.fn(),
    readSnapshotFetching: false,
    anchorInCache: true,
    initialPositionKnown: true,
    initialDisplayReady: true,
    newDividerBefore: undefined,
    unreadCount: 0,
    setScrollRootEl: vi.fn(),
    threads: [{ id: "child_2" }],
    threadsLoading: false,
    pinned: [{ id: "pinned_1", type: "chat", seq: 4, content: "Pinned note" }],
    pinnedLoading: false,
    ...overrides,
  } as unknown as ReturnType<typeof useChannelMessageFeed>
}

function surfaceProps(
  overrides: Partial<Omit<React.ComponentProps<typeof ThreadChannelSurface>, "uiHandlers">> = {},
) {
  return {
    channelId: "thread_1",
    serverId: "server_1",
    serverParam: "server_1",
    channelName: "Thread name",
    viewer: { id: "viewer_1", name: "Viewer", discriminator: "1111", avatar: "V" },
    canManagePins: true,
    anchorMessageId: "m_target",
    parentChannelId: "parent_1",
    parentMessageId: "opener_1",
    parentIsForum: false,
    canRenameThread: true,
    onNavigateParent: vi.fn(),
    notificationLevel: USE_SERVER_DEFAULT,
    onSetNotificationLevel: vi.fn(),
    composerMembers: [{
      id: "member_1",
      userId: "member_1",
      name: "Alice",
      discriminator: "0042",
      avatar: "A",
      avatarVersion: 0,
      status: "online" as const,
      sub: "",
      role: "member" as const,
    }],
    composerMentionCandidates: undefined,
    channelRefCandidates: [{
      id: "parent_1",
      name: "general",
      serverId: "server_1",
      serverName: "Server",
      serverDiscriminator: "0001",
    }],
    memberPanelProps: {
      members: [],
      membersLoading: false,
      membersLoadingMore: false,
      membersHasMore: false,
    },
    manageMembersDialog: React.createElement("span", { "data-manage-dialog": true }),
    uiHandlers: { previewImage: vi.fn(), cancelPendingNavigation: vi.fn() },
    onOpenChild: vi.fn(),
    onOpenProfile: vi.fn(),
    resolveUserName: (userId: string) => userId,
    ...overrides,
  }
}

function renderSurface(
  overrides: Partial<Omit<React.ComponentProps<typeof ThreadChannelSurface>, "uiHandlers">> = {},
) {
  return React.createElement(ThreadChannelSurface, surfaceProps(overrides))
}

describe("ThreadChannelSurface ownership", () => {
  beforeEach(() => {
    mocks.breakpoint = "desktop"
    mockedUseClaimThreadOpenerReadHandoff.mockReset()
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    mocks.apiFetch.mockResolvedValue({})
    mocks.deleteChannel.mockReset().mockResolvedValue(undefined)
    mocks.renameChannel.mockReset().mockResolvedValue({})
  })

  it.each([false, true])("passes the complete child cache to local placement before reading, forum parent=%s", parentIsForum => {
    mockedUseChannelMessageFeed.mockReturnValue(feed({ readSnapshotFetching: true, positionDataState: "pending", navigationBlocked: true }))
    render(renderSurface({ parentIsForum }))
    expect(mockedMessageList.mock.calls.at(-1)?.[0]).toMatchObject({ initialScrollReady: true, positionDataState: "pending" })
    expect(mockedConversationFooterShell.mock.calls.at(-1)?.[0].inert).toBe(true)
  })

  it("installs the parent-opener claim hook before initializing the child feed", () => {
    const order: string[] = []
    const handoff = { nonce: "nonce-1" } as never
    mockedUseClaimThreadOpenerReadHandoff.mockImplementation(() => { order.push("claim") })
    mockedUseChannelMessageFeed.mockImplementation(() => {
      order.push("feed")
      return feed()
    })

    act(() => {
      render(renderSurface({ threadOpenerHandoff: handoff, parentIsForum: true }))
    })

    expect(order.slice(0, 2)).toEqual(["claim", "feed"])
    expect(mockedUseClaimThreadOpenerReadHandoff).toHaveBeenCalledWith(handoff)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it.each([
    { parentIsForum: false },
    { parentIsForum: true },
  ])("renders one Back control on desktop and returns to the parent for %o", async (overrides) => {
    const { ChannelHeader: RealChannelHeader } = await vi.importActual<typeof import("./channel-header")>("./channel-header")
    mockedChannelHeader.mockImplementationOnce(RealChannelHeader)
    const onNavigateParent = vi.fn()
    const view = render(renderSurface({ ...overrides, onNavigateParent }))

    const back = view.getByRole("button", { name: "Back" })
    expect(view.getAllByRole("button", { name: "Back" })).toHaveLength(1)
    expect(back).toHaveClass("size-11")
    expect(back).not.toHaveClass("sm:hidden")
    fireEvent.click(back)
    expect(onNavigateParent).toHaveBeenCalledOnce()
  })

  it.each([false, true])("hides Back only on focused desktop, forum parent=%s", async parentIsForum => {
    const { ChannelHeader: RealChannelHeader } = await vi.importActual<typeof import("./channel-header")>("./channel-header")
    const onNavigateParent = vi.fn()
    const focused = () => React.createElement(DesktopSlotContext, { value: JSON.stringify(["account", "tab"]) },
      renderSurface({ parentIsForum, onNavigateParent }))
    mockedChannelHeader.mockImplementationOnce(RealChannelHeader)
    const view = render(focused())
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0]).toMatchObject({ mobileBack: undefined })
    expect(view.queryByRole("button", { name: "Back" })).toBeNull()
    expect(onNavigateParent).not.toHaveBeenCalled()

    mocks.breakpoint = "mobile"
    mockedChannelHeader.mockImplementationOnce(RealChannelHeader)
    view.rerender(focused())
    fireEvent.click(view.getByRole("button", { name: "Back" }))
    expect(onNavigateParent).toHaveBeenCalledOnce()
  })

  describe.each([
    { kind: "text", server: "server_1", base: "/c/channels/server_1/" },
    { kind: "group DM", server: null, base: "/c/me/" },
  ])("starter Jump from a $kind thread", ({ server, base }) => {
    const accountId = "viewer_1"
    const main = "/c/me/bots"
    const parent = base + "parent_1"
    const thread = base + "thread_1"
    afterEach(() => clearNavigationMemory(desktopTabsStorageKey(accountId)))

    function mountJump(mode: "focused" | "refused" | "main" | "mobile") {
      const onNavigate = vi.fn()
      const adapter = createStaticDesktopChromeAdapter({
        chromeMode: "native-frame-strip", insets: { left: 0, right: 0, height: 36 },
        isFullscreen: false, isMaximized: false, isWindowFocused: true, supportsSnapHover: false,
        maximizeButtonState: "idle",
      })
      const { result } = renderHook(() => useDesktopTabs({
        accountId, frameHref: main, enabled: true, adapter, onNavigate,
      }))
      act(() => {
        result.current.bridge.openInTab(parent, { activate: true })
        result.current.bridge.openInTab(thread, { activate: true })
      })
      const [parentTab, threadTab] = result.current.state.tabs
      expect(result.current.state.activeTabId).toBe(threadTab!.id)
      onNavigate.mockClear()
      const openInTab = vi.fn(mode === "refused" ? () => false : result.current.bridge.openInTab)
      const bridge = { ...result.current.bridge, openInTab }
      const slot = mode === "main" ? null : desktopSlotId(accountId, threadTab!.id)
      if (mode === "mobile") mocks.breakpoint = "mobile"
      const props = surfaceProps({ serverId: server, serverParam: server })
      render(React.createElement(DesktopTabsActionsContext, { value: bridge },
        React.createElement(DesktopSlotContext, { value: slot }, React.createElement(ThreadChannelSurface, props))))
      const opener = mockedMessageList.mock.lastCall![0].hero as React.ReactElement<React.ComponentProps<typeof ThreadOpener>>
      expect(opener.type).toBe(ThreadOpener)
      const jump = () => act(() => opener.props.onJump!(14))
      return { result, jump, openInTab, onNavigate, cancel: props.uiHandlers.cancelPendingNavigation,
        parentId: parentTab!.id, threadId: threadTab!.id }
    }

    it("reuses the parent slot, consumes seq once and returns to the original main", () => {
      const { result, jump, openInTab, onNavigate, cancel, parentId, threadId } = mountJump("focused")
      jump()
      expect(openInTab).toHaveBeenCalledExactlyOnceWith(parent + "?seq=14", { activate: true })
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith(parent + "?seq=14", { accountId, tabId: parentId })
      expect(result.current.state.tabs.map(tab => tab.id)).toEqual([parentId, threadId])
      expect(result.current.state.activeTabId).toBe(parentId)
      expect(cancel).not.toHaveBeenCalled()
      expect(mocks.router.push).not.toHaveBeenCalled()
      act(() => result.current.selectTab(threadId))
      act(() => result.current.selectTab(parentId))
      expect(onNavigate).toHaveBeenLastCalledWith(parent, { accountId, tabId: parentId })
      act(() => result.current.selectHome())
      expect(onNavigate).toHaveBeenLastCalledWith(main, null)
    })

    it("leaves the current thread and pending navigation intact on refusal", () => {
      const { result, jump, openInTab, onNavigate, cancel, threadId } = mountJump("refused")
      jump()
      expect(cancel).not.toHaveBeenCalled()
      expect(mocks.router.push).not.toHaveBeenCalled()
      expect(openInTab).toHaveBeenCalledExactlyOnceWith(parent + "?seq=14", { activate: true })
      expect(onNavigate).not.toHaveBeenCalled()
      expect(result.current.state.activeTabId).toBe(threadId)
      expect(result.current.state.home.lastHref).toBe(main)
    })

    it.each(["main", "mobile"] as const)("retains ordinary %s navigation", mode => {
      const { jump, openInTab, cancel } = mountJump(mode)
      jump()
      expect(openInTab).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
      expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(mocks.router.push.mock.invocationCallOrder[0]!)
      expect(mocks.router.push).toHaveBeenCalledExactlyOnceWith(parent + "?seq=14")
    })
  })

  it("owns the child feed and preserves opener, message-list, and composer wiring", () => {
    const props = surfaceProps()

    act(() => {
      render(React.createElement(ThreadChannelSurface, props))
    })

    expect(mockedUseChannelMessageFeed).toHaveBeenCalledTimes(1)
    expect(mockedUseChannelMessageFeed).toHaveBeenCalledWith({
      channelId: "thread_1",
      serverId: "server_1",
      viewerUserId: "viewer_1",
      anchorMessageId: "m_target",
      anchorSeq: null,
      threadsEnabled: false,
    })
    const messageListProps = mockedMessageList.mock.calls.at(-1)![0]
    const opener = messageListProps.hero as React.ReactElement<React.ComponentProps<typeof ThreadOpener>>
    expect(opener.type).toBe(ThreadOpener)
    expect(opener.props).toEqual(expect.objectContaining({
      parentMessageId: "opener_1",
      parentChannelId: "parent_1",
      serverId: "server_1",
      viewerUserId: "viewer_1",
      onOpenProfile: props.onOpenProfile,
      onToggleReaction: expect.any(Function),
      resolveUserName: props.resolveUserName,
      resolveAuthorMentionText: expect.any(Function),
      onInsertMentionText: expect.any(Function),
    }))
    act(() => opener.props.onToggleReaction?.("🔥"))
    expect(mocks.toggleReaction).toHaveBeenCalledWith({
      serverId: "server_1",
      channelId: "parent_1",
      messageId: "opener_1",
      emoji: "🔥",
      userId: "viewer_1",
    })
    act(() => opener.props.onJump?.(14))
    expect(props.uiHandlers.cancelPendingNavigation).toHaveBeenCalledOnce()
    expect(props.uiHandlers.cancelPendingNavigation.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.router.push.mock.invocationCallOrder[0]!)
    expect(mocks.router.push).toHaveBeenCalledWith("/c/channels/server_1/parent_1?seq=14")
    const imagePreview = { originalUrl: "https://example.test/image.png", name: "image.png" }
    act(() => opener.props.onPreviewImage?.(imagePreview))
    expect(props.uiHandlers.previewImage).toHaveBeenCalledWith(imagePreview)
    expect(props.uiHandlers.cancelPendingNavigation).toHaveBeenCalledOnce()
    expect(mockedMessageList).toHaveBeenCalledWith(expect.objectContaining({
      channel: "Thread name",
      messages: expect.arrayContaining([expect.objectContaining({ id: "message_1" })]),
      scrollToMessageId: "m_target",
      initialScrollReady: true,
      onCreateThread: undefined,
      hero: expect.anything(),
    }), undefined)
    expect(messageListProps.resolveAuthorMentionText?.("member_1")).toBe("@Alice#0042")
    expect(messageListProps.resolveAuthorMentionText?.("viewer_1")).toBeNull()
    expect(opener.props.resolveAuthorMentionText?.("member_1")).toBe("@Alice#0042")
    expect(opener.props.resolveAuthorMentionText?.("viewer_1")).toBeNull()
    expect(messageListProps.onInsertMentionText).toEqual(expect.any(Function))
    const composerProps = mockedComposer.mock.calls.at(-1)![0]
    expect(composerProps).toEqual(expect.objectContaining({
      channel: "Thread name",
      context: "thread",
      members: props.composerMembers,
      mentionCandidates: props.composerMentionCandidates,
      channelRefCandidates: props.channelRefCandidates,
      replyingTo: { id: "reply_1", authorName: "Alice", text: "hello" },
      autoFocus: true,
      draftKey: "server_1/thread_1",
      sendContract: "accepted",
      onAcceptSend: mocks.acceptMessage,
      onTyping: mocks.handleTyping,
    }))
    act(() => composerProps.onCancelReply?.())
    expect(mocks.setReplyTo).toHaveBeenCalledWith(null)
  })

  it("keeps the composer in the shared normal-flow footer", () => {
    const renderer = render(React.createElement(ThreadChannelSurface, surfaceProps()))

    expect(mockedConversationFooterShell).toHaveBeenCalled()
    expect(renderer.container.querySelector('[data-slot="community-conversation-surface"]'))
      .toHaveAttribute("data-channel-id", "thread_1")
    expect(mockedMessageList.mock.calls.at(-1)?.[0]).not.toHaveProperty("composerOverlap")
  })

  it("gates live and preview Pin actions without removing the pinned panel control", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(renderSurface({ canManagePins: true }))
    })
    expect(mockedMessageList.mock.calls.at(-1)?.[0].onPin).toEqual(expect.any(Function))
    expect(mockedMessageContextSheet.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      canManagePins: true,
      onOpenPinned: expect.any(Function),
    }))
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0].onToggle).toEqual(expect.any(Function))

    act(() => renderer!.rerender(renderSurface({ canManagePins: false })))
    expect(mockedMessageList.mock.calls.at(-1)?.[0].onPin).toBeUndefined()
    expect(mockedMessageContextSheet.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      canManagePins: false,
      onOpenPinned: expect.any(Function),
    }))
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0].onToggle).toEqual(expect.any(Function))
  })

  it("keeps authoritative thread chrome mounted across body loading and error", () => {
    const props = surfaceProps()
    mockedUseChannelMessageFeed.mockReturnValue(feed({ isLoading: true }))
    let renderer!: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(ThreadChannelSurface, props))
    })
    expect(mockedChannelHeaderSkeleton).not.toHaveBeenCalled()
    expect(mockedChannelHeader).toHaveBeenCalledWith(expect.objectContaining({
      channel: "Thread name",
      kind: "thread",
      mobileBack: props.onNavigateParent,
    }), undefined)
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0]).not.toHaveProperty("typingUsers")
    expect(mockedMessageList).toHaveBeenCalledWith(expect.objectContaining({
      channel: "Thread name",
      loading: true,
    }), undefined)
    expect(mockedMessageList.mock.calls.at(-1)?.[0].typingUsers).toEqual(["Alice"])
    expect(mockedComposer).toHaveBeenCalled()

    mockedUseChannelMessageFeed.mockReturnValue(feed({ isLoading: false, isError: true }))
    act(() => renderer.rerender(React.createElement(ThreadChannelSurface, props)))
    const headerProps = mockedChannelHeader.mock.calls.at(-1)![0]
    expect(headerProps.mobileBack).toBe(props.onNavigateParent)
    expect(headerProps).toEqual(expect.objectContaining({
      channel: "Thread name",
      kind: "thread",
    }))
  })

  it("preserves regular-thread identity, rename, panel, and dialog wiring", async () => {
    const props = surfaceProps()
    let renderer: ReturnType<typeof render>

    act(() => {
      renderer = render(React.createElement(ThreadChannelSurface, props))
    })
    let headerProps = mockedChannelHeader.mock.calls.at(-1)![0]
    expect(headerProps).toEqual(expect.objectContaining({ channel: "Thread name", kind: "thread" }))
    expect(headerProps).toEqual(expect.objectContaining({
      notifLevel: USE_SERVER_DEFAULT,
      onSetNotifLevel: props.onSetNotificationLevel,
      mobileBack: props.onNavigateParent,
    }))
    expect(headerProps).toEqual(expect.objectContaining({
      onRename: expect.any(Function),
    }))

    await act(async () => {
      await headerProps.onRename?.("Renamed thread")
    })
    expect(mocks.renameChannel).toHaveBeenCalledWith({ serverId: "server_1", channelId: "thread_1", name: "Renamed thread" })
    expect(mockedChannelHeader.mock.calls.at(-1)![0].channel).toBe("Thread name")
    act(() => renderer!.rerender(React.createElement(ThreadChannelSurface, { ...props, channelName: "Renamed thread" })))
    headerProps = mockedChannelHeader.mock.calls.at(-1)![0]
    expect(headerProps.channel).toBe("Renamed thread")
    act(() => headerProps.mobileBack?.())
    expect(props.onNavigateParent).toHaveBeenCalledOnce()

    act(() => headerProps.onToggle("pinned"))
    expect(mockedCommunityPanel.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({
      open: false,
      kind: null,
      onOpenThread: props.onOpenChild,
    }))
    const pinnedDialog = renderer!.getByRole("dialog", { name: "Pinned messages" })
    expect(pinnedDialog).toBeVisible()
    expect(pinnedDialog).toHaveTextContent("Pinned note")
    fireEvent.click(renderer!.getByRole("button", { name: "Jump" }))
    expect(mocks.jumpToSeq).toHaveBeenCalledWith(4)
    expect(renderer!.queryByRole("dialog", { name: "Pinned messages" })).toBeNull()
    const contextProps = mockedMessageContextSheet.mock.calls.at(-1)![0]
    expect(contextProps).toEqual(expect.objectContaining({
      open: true,
      channelId: "source_1",
      channelLabel: "source",
      targetSeq: 4,
      onOpenProfile: props.onOpenProfile,
    }))
    act(() => contextProps.onOpenChange(false))
    expect(mocks.setContextTarget).toHaveBeenCalledWith(null)
    expect(renderer!.container.querySelector('[data-manage-dialog="true"]')).toBeInTheDocument()
  })

  it("keeps forum title editing absent even for the post creator", () => {
    act(() => { render(renderSurface({ parentIsForum: true, channelName: "Post title" })) })
    expect(mockedChannelHeader.mock.calls.at(-1)![0].onRename).toBeUndefined()
  })

  it("preserves rename errors for regular threads", async () => {
    const threadError = new Error("thread rename failed")
    mocks.renameChannel.mockRejectedValueOnce(threadError)
    act(() => {
      render(renderSurface())
    })
    const threadRename = mockedChannelHeader.mock.calls.at(-1)![0].onRename
    await expect(threadRename?.("Broken thread")).rejects.toBe(threadError)
    expect(mocks.toastApiError).toHaveBeenCalledWith(threadError, "Failed to rename")


  })
})

it.each([false, true])("projects current pending on the existing thread surface and keeps embedded=%s ownership", async embedded => {
  let renderer: ReturnType<typeof render> | undefined
  let original: Element | null = null
  for (const state of ["pending", "ready", "empty", "error"] as const) {
    mockedUseChannelMessageFeed.mockReturnValue(feed({ positionDataState: state, targetPositionDataState: state, isLoading: state === "pending" }))
    await act(async () => {
      if (renderer) renderer.rerender(renderSurface({ embedded }))
      else renderer = render(renderSurface({ embedded }))
    })
    const body = renderer!.container.querySelector('[data-slot="community-conversation-surface"]')!
    if (original) expect(body).toBe(original)
    original = body
    expect(body.tagName).toBe(embedded ? "DIV" : "MAIN")
    expect(body).toHaveAttribute("data-channel-id", "thread_1")
    expect(body).toHaveAttribute("data-community-conversation-subtype", "thread")
    if (!embedded && state === "pending") {
      expect(body).toHaveAttribute("aria-busy", "true")
      expect(body).toHaveAttribute("aria-label", "Loading thread")
      if (!embedded) expect(body).toHaveAttribute("data-testid", "community-conversation-resolution-pending")
    } else {
      expect(body).not.toHaveAttribute("aria-busy")
      expect(body).not.toHaveAttribute("aria-label")
    }
    if (embedded || state !== "pending") expect(body).not.toHaveAttribute("data-testid")
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "thread" })
    expect(mockedConversationFooterShell).toHaveBeenCalled()
  }
  renderer!.unmount()
})

it.each([false, true])("retains the held child composer shell while qualifying input activity (embedded=%s)", async embedded => {
  let view: ReturnType<typeof render> | undefined
  let original: Element | null = null
  for (const [routeActive, navigationBlocked] of [[true, true], [true, false], [false, false], [true, true], [true, false]]) {
    mockedUseChannelMessageFeed.mockReturnValue(feed({ navigationBlocked }))
    const node = React.createElement(ConversationActivityContext.Provider, { value: routeActive }, renderSurface({ embedded }))
    await act(async () => { if (view) view.rerender(node); else view = render(node) })
    const shell = view!.getByTestId("community-composer-shell")
    const input = view!.getByTestId("community-composer-input")
    if (original) expect(input).toBe(original)
    original = input
    expect(input).toBeVisible()
    expect(input).toHaveAttribute("data-composer-active", String(routeActive && !navigationBlocked))
    expect(shell.hasAttribute("inert")).toBe(!routeActive || navigationBlocked)
  }
  view!.unmount()
})

it("forwards onLeaveChannel and canShowLeaveChannel in full thread view and omits both in compact split mode", async () => {
  const onLeaveChannel = vi.fn().mockResolvedValue(undefined)
  const onNavigateParent = vi.fn()
  const view = render(renderSurface({ canShowLeaveChannel: true, onNavigateParent }))
  expect(mockedChannelHeader.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({
    showLeave: true,
    onLeave: undefined,
  }))

  view.rerender(renderSurface({ canShowLeaveChannel: true, onLeaveChannel, onNavigateParent }))
  expect(mockedChannelHeader.mock.calls.at(-1)![0].showLeave).toBe(true)
  await mockedChannelHeader.mock.calls.at(-1)![0].onLeave?.()
  expect(onLeaveChannel).toHaveBeenCalledOnce()
  expect(onNavigateParent).toHaveBeenCalledOnce()
  view.unmount()
})

it("keeps thread headers free of personal pin buttons", async () => {
  const { ChannelHeader: RealChannelHeader } = await vi.importActual<typeof import("./channel-header")>("./channel-header")
  mockedChannelHeader.mockImplementationOnce(RealChannelHeader)
  const view = render(renderSurface({ parentIsForum: true }))
  expect(view.queryByTestId("community-thread-header-pin-toggle")).toBeNull()
  view.unmount()
})

describe("ThreadChannelSurface DM chat header delete", () => {
  beforeEach(() => {
    mocks.breakpoint = "desktop"
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    mocks.deleteChannel.mockReset().mockResolvedValue(undefined)
  })

  it("omits onDelete for regular server threads and wires Delete chat for DM child chats", async () => {
    const onNavigateParent = vi.fn()
    const regularView = render(renderSurface({ onNavigateParent }))
    expect(mockedChannelHeader.mock.calls.at(-1)![0].onDelete).toBeUndefined()
    regularView.unmount()

    const dmView = render(renderSurface({
      channelId: "chat_1",
      serverId: null,
      serverParam: null,
      parentChannelId: "dm_1",
      isDmSidechat: true,
      sidechatPeer: { userId: "bot_1", name: "Evan You", avatar: "EY", presence: "online" },
      onNavigateParent,
    }))
    const headerProps = mockedChannelHeader.mock.calls.at(-1)![0]
    expect(headerProps).toMatchObject({
      deleteLabel: "Delete chat",
      deleteTitle: "Delete chat?",
      deleteTestId: tid.dmBotSidechatHeaderDelete,
    })
    await act(async () => { await headerProps.onDelete?.() })
    expect(mocks.deleteChannel).toHaveBeenCalledWith({ serverId: null, channelId: "chat_1", parentChannelId: "dm_1" })
    expect(consumeVoluntaryGroupDmExit("chat_1")).toBe(true)
    expect(onNavigateParent).toHaveBeenCalledOnce()
    dmView.unmount()
  })

  it("closes active focused desktop tab on DM chat delete and rolls back voluntary exit flag on failure", async () => {
    const closeActiveTab = vi.fn()
    const onNavigateParent = vi.fn()
    const err = new Error("delete failed")
    mocks.deleteChannel.mockRejectedValueOnce(err)
    const view = render(
      React.createElement(DesktopTabsActionsContext, { value: { closeActiveTab } as never },
        React.createElement(DesktopSlotContext, { value: JSON.stringify(["viewer_1", "tab_1"]) },
          renderSurface({
            channelId: "chat_2",
            serverId: null,
            serverParam: null,
            parentChannelId: "dm_1",
            isDmSidechat: true,
            sidechatPeer: { userId: "bot_1", name: "Evan You", avatar: "EY", presence: "online" },
            onNavigateParent,
          }),
        ),
      ),
    )

    const onDelete = mockedChannelHeader.mock.calls.at(-1)![0].onDelete!
    await expect(onDelete()).rejects.toBe(err)
    expect(consumeVoluntaryGroupDmExit("chat_2")).toBe(false)
    expect(mocks.toastApiError).toHaveBeenCalledWith(err, "Failed to delete chat")
    expect(closeActiveTab).not.toHaveBeenCalled()

    await act(async () => { await onDelete() })
    expect(consumeVoluntaryGroupDmExit("chat_2")).toBe(true)
    expect(closeActiveTab).toHaveBeenCalledWith({ force: true })
    expect(onNavigateParent).not.toHaveBeenCalled()
    view.unmount()
  })

  it("uses idempotent closeTab by slot id and skips double close when DmRoute already closed the tab mid-delete", async () => {
    const closeTab = vi.fn()
    const closeActiveTab = vi.fn()
    const onNavigateParent = vi.fn()
    let tabOwned = true
    const ownsTab = vi.fn(() => tabOwned)
    let resolveDelete!: () => void
    mocks.deleteChannel.mockImplementation(() => new Promise<void>((res) => { resolveDelete = res }))
    const bridge = { closeTab, closeActiveTab, ownsTab } as never
    const view = render(
      React.createElement(DesktopTabsActionsContext, { value: bridge },
        React.createElement(DesktopSlotContext, { value: JSON.stringify(["viewer_1", "tab_chat"]) },
          renderSurface({
            channelId: "chat_3",
            serverId: null,
            serverParam: null,
            parentChannelId: "dm_1",
            isDmSidechat: true,
            sidechatPeer: { userId: "bot_1", name: "Evan You", avatar: "EY", presence: "online" },
            onNavigateParent,
          }),
        ),
      ),
    )

    const onDelete = mockedChannelHeader.mock.calls.at(-1)![0].onDelete!
    let pending: void | Promise<void>
    act(() => { pending = onDelete() })
    // Simulate WS / DmRoute closing tab_chat before mutateAsync resolves.
    tabOwned = false
    await act(async () => {
      resolveDelete()
      await pending
    })
    expect(closeTab).not.toHaveBeenCalled()
    expect(closeActiveTab).not.toHaveBeenCalled()
    expect(onNavigateParent).not.toHaveBeenCalled()
    expect(consumeVoluntaryGroupDmExit("chat_3")).toBe(true)

    // When tab_chat is still owned on resolve, closeTab targets tab_chat specifically (never closeActiveTab).
    tabOwned = true
    act(() => { pending = onDelete() })
    await act(async () => {
      resolveDelete()
      await pending
    })
    expect(closeTab).toHaveBeenCalledExactlyOnceWith("tab_chat", { force: true })
    expect(closeActiveTab).not.toHaveBeenCalled()
    expect(consumeVoluntaryGroupDmExit("chat_3")).toBe(true)

    // If the surface unmounts mid-flight (DmRoute exited before resolve), skip navigation cleanly.
    act(() => { pending = onDelete() })
    view.unmount()
    await act(async () => {
      resolveDelete()
      await pending
    })
    expect(closeTab).toHaveBeenCalledTimes(1)
    expect(onNavigateParent).not.toHaveBeenCalled()
    expect(consumeVoluntaryGroupDmExit("chat_3")).toBe(true)
  })
})

describe("ThreadChannelSurface archived forum post pill", () => {
  it("mounts ArchivedForumPostNotice in composerAccessoryEnd when archived and removes it when unarchived", () => {
    const view = render(
      React.createElement(
        ThreadChannelSurface,
        surfaceProps({
          parentIsForum: true,
          isArchivedForumPost: true,
          canRestoreArchivedPost: true,
          forumPostTags: ["archived", "roadmap"],
        }),
      ),
    )
    const lastCall = vi.mocked(MessageList).mock.calls.at(-1)?.[0] as {
      composerAccessoryEnd?: React.ReactElement
    }
    expect(lastCall?.composerAccessoryEnd).toBeDefined()

    // When both archived and read-only, wraps both accessories cleanly in a flex container.
    view.rerender(
      React.createElement(
        ThreadChannelSurface,
        surfaceProps({
          parentIsForum: true,
          isArchivedForumPost: true,
          canRestoreArchivedPost: true,
          isReadOnly: true,
          forumPostTags: ["archived", "roadmap"],
        }),
      ),
    )
    const combinedCall = vi.mocked(MessageList).mock.calls.at(-1)?.[0] as {
      composerAccessoryEnd?: React.ReactElement
    }
    expect(combinedCall?.composerAccessoryEnd).toBeDefined()

    view.rerender(
      React.createElement(
        ThreadChannelSurface,
        surfaceProps({
          parentIsForum: true,
          isArchivedForumPost: false,
          canRestoreArchivedPost: false,
          forumPostTags: ["roadmap"],
        }),
      ),
    )
    const afterRestoreCall = vi.mocked(MessageList).mock.calls.at(-1)?.[0] as {
      composerAccessoryEnd?: React.ReactElement
    }
    expect(afterRestoreCall?.composerAccessoryEnd).toBeUndefined()
    view.unmount()
  })
})
