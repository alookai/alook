import React from "react"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { act, fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ThreadChannelSurface } from "./thread-channel-surface"
import { ChannelHeader, ChannelHeaderSkeleton } from "./channel-header"
import { CommunityPanel } from "../shell/community-panel"
import { Composer } from "../messages/composer/composer"
import { ConversationFooterShell } from "../messages/composer/conversation-footer-shell"
import { MessageContextSheet } from "../messages/message-context-sheet"
import { MessageList } from "../messages/list/message-list"
import { ThreadOpener } from "../messages/thread-opener"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import { useClaimThreadOpenerReadHandoff } from "@/hooks/community/thread-opener-read-handoff"
import type { MessageChannelControllerValue } from "../messages/list/message-channel-controller"

const mocks = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  apiFetch: vi.fn(),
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
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  useClaimThreadOpenerReadHandoff: vi.fn(),
}))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: vi.fn(),
}))
vi.mock("@/hooks/community/mutations", () => ({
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
    onSheetReply: vi.fn(),
    jumpToSeq: mocks.jumpToSeq,
    messageActions: {
      onToggleReaction: vi.fn(),
      onReact: vi.fn(),
      onReply: vi.fn(),
      onPin: vi.fn(),
      onMark: vi.fn(),
      onCreateThread: vi.fn(),
      onCopy: vi.fn(),
      onRetry: vi.fn(),
      onPreviewImage: vi.fn(),
    },
    threadActions: {
      onToggleReaction: vi.fn(),
      onReact: vi.fn(),
      onReply: vi.fn(),
      onPin: vi.fn(),
      onMark: vi.fn(),
      onCreateThread: undefined,
      onCopy: vi.fn(),
      onRetry: vi.fn(),
      onPreviewImage: vi.fn(),
    },
    acceptMessage: mocks.acceptMessage,
    localSubmitVersion: 0,
    handleTyping: mocks.handleTyping,
    typingUsers: ["Alice"],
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
    pinned: [{ id: "pinned_1", type: "chat" }],
    pinnedLoading: false,
    ...overrides,
  } as ReturnType<typeof useChannelMessageFeed>
}

function surfaceProps(overrides: Record<string, unknown> = {}) {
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
    notificationLevel: "default" as const,
    onSetNotificationLevel: vi.fn(),
    composerMembers: [{
      id: "member_1",
      userId: "member_1",
      name: "Alice",
      discriminator: "0042",
      avatar: "A",
      status: "online",
      sub: "",
      role: "member",
    }],
    composerMentionCandidates: undefined,
    channelRefCandidates: [{ id: "parent_1", name: "general", serverId: "server_1", serverName: "Server", serverDiscriminator: "0001" }],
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

function renderSurface(overrides: Record<string, unknown> = {}) {
  return React.createElement(ThreadChannelSurface, surfaceProps(overrides))
}

describe("ThreadChannelSurface ownership", () => {
  beforeEach(() => {
    mockedUseClaimThreadOpenerReadHandoff.mockReset()
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    mocks.apiFetch.mockResolvedValue({})
    mocks.renameChannel.mockReset().mockResolvedValue({})
  })

  it.each([false, true])("passes the complete child cache to local placement before reading, forum parent=%s", parentIsForum => {
    mockedUseChannelMessageFeed.mockReturnValue(feed({ readSnapshotFetching: true, positionDataState: "pending", navigationBlocked: true }))
    render(renderSurface({ parentIsForum }))
    expect(mockedMessageList.mock.calls.at(-1)?.[0]).toMatchObject({ initialScrollReady: true, positionDataState: "pending" })
    expect(mockedConversationFooterShell.mock.calls.at(-1)?.[0].inert).toBe(true)
  })

  it("keeps full header fallback while split actions await layout measurement", () => {
    const splitActions = { onFullscreen: vi.fn(), onClose: vi.fn() }
    const props = surfaceProps({ splitActions, layoutPending: true, parentIsForum: true })
    const renderer = render(React.createElement(ThreadChannelSurface, props))
    expect(mockedChannelHeader).toHaveBeenLastCalledWith(expect.objectContaining({
      mobileBack: props.onNavigateParent, compactActions: false, onRename: undefined,
      endActions: expect.anything(),
    }), undefined)
    renderer.rerender(React.createElement(ThreadChannelSurface, { ...props, layoutPending: false }))
    expect(mockedChannelHeader).toHaveBeenLastCalledWith(expect.objectContaining({
      mobileBack: undefined, compactActions: true, onRename: undefined, endActions: expect.anything(),
    }), undefined)
    renderer.rerender(React.createElement(ThreadChannelSurface, { ...props, layoutPending: false, splitActions: undefined }))
    expect(mockedChannelHeader).toHaveBeenLastCalledWith(expect.objectContaining({
      mobileBack: props.onNavigateParent, compactActions: false, onRename: undefined,
      endActions: undefined,
    }), undefined)
    renderer.unmount()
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

  it("omits Back in the split thread header", async () => {
    const { ChannelHeader: RealChannelHeader } = await vi.importActual<typeof import("./channel-header")>("./channel-header")
    mockedChannelHeader.mockImplementationOnce(RealChannelHeader)
    const view = render(renderSurface({ splitActions: { onFullscreen: vi.fn(), onClose: vi.fn() } }))

    expect(view.queryByRole("button", { name: "Back" })).toBeNull()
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
    act(() => opener.props.onPreviewImage?.("https://example.test/image.png"))
    expect(props.uiHandlers.previewImage).toHaveBeenCalledWith("https://example.test/image.png")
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
      notifLevel: "default",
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
    const panelProps = mockedCommunityPanel.mock.calls.at(-1)![0]
    expect(panelProps).toEqual(expect.objectContaining({
      kind: "pinned",
      pinned: expect.arrayContaining([expect.objectContaining({ id: "pinned_1" })]),
      onOpenThread: props.onOpenChild,
      onJumpToMessage: mocks.jumpToSeq,
    }))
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

  view.rerender(renderSurface({
    canShowLeaveChannel: true,
    onLeaveChannel,
    onNavigateParent,
    splitActions: { onFullscreen: vi.fn(), onClose: vi.fn() },
  }))
  expect(mockedChannelHeader.mock.calls.at(-1)![0].showLeave).toBe(false)
  expect(mockedChannelHeader.mock.calls.at(-1)![0].onLeave).toBeUndefined()
  view.unmount()
})

it("passes the personal pin IconButton in extraActions for full view and in endActions for compact split view", () => {
  const onTogglePin = vi.fn()
  const view = render(renderSurface({ parentIsForum: true, isPinned: true, onTogglePin }))
  const fullHeaderProps = mockedChannelHeader.mock.calls.at(-1)![0]
  const fullActions = render(React.createElement(React.Fragment, null, fullHeaderProps.extraActions))
  const fullPinBtn = fullActions.getByTestId("community-thread-header-pin-toggle")
  expect(fullPinBtn).toHaveAttribute("aria-pressed", "true")
  expect(fullPinBtn).toHaveAttribute("aria-label", "Unpin post")
  fireEvent.click(fullPinBtn)
  expect(onTogglePin).toHaveBeenCalledTimes(1)
  fullActions.unmount()

  view.rerender(renderSurface({
    parentIsForum: false,
    isPinned: false,
    onTogglePin,
    splitActions: { onFullscreen: vi.fn(), onClose: vi.fn() },
  }))
  const splitHeaderProps = mockedChannelHeader.mock.calls.at(-1)![0]
  const splitActions = render(React.createElement(React.Fragment, null, splitHeaderProps.endActions))
  const splitPinBtn = splitActions.getByTestId("community-thread-header-pin-toggle")
  expect(splitPinBtn).toHaveAttribute("aria-pressed", "false")
  expect(splitPinBtn).toHaveAttribute("aria-label", "Pin thread to top")
  fireEvent.click(splitPinBtn)
  expect(onTogglePin).toHaveBeenCalledTimes(2)
  splitActions.unmount()
  view.unmount()
})
