import { createElement, type ReactNode } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { render } from "@/test/react-dom-harness"
import { USE_SERVER_DEFAULT } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  capturedSurfaceProps: [] as Array<Record<string, unknown>>,
  capturedOpenerProps: [] as Array<Record<string, unknown>>,
  onReply: vi.fn(),
  onCreateThread: vi.fn(),
  onQuote: vi.fn(),
  onQuoteBlock: vi.fn(),
  onPin: vi.fn(),
  onToggleReaction: vi.fn(),
  onReact: vi.fn(),
  sendDecisionReply: vi.fn(),
  onSheetReply: vi.fn(),
  insertMentionText: vi.fn(),
}))

vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/contexts/view-activity", () => ({ useConversationActivity: () => true }))
vi.mock("@/contexts/community/module-route", () => ({
  useCommunityRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: () => ({
    messages: [],
    isLoading: false,
    navigationBlocked: false,
    pinned: [],
    pinnedLoading: false,
    pinnedKnown: true,
    pinnedError: false,
    retryPinned: vi.fn(),
    threads: [],
    threadsLoading: false,
    threadsKnown: true,
    threadsError: false,
    retryThreads: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useDeleteChannel: () => ({ mutateAsync: vi.fn() }),
  useRenameChannel: () => ({ mutateAsync: vi.fn() }),
  useToggleReactionApi: () => vi.fn(),
}))
vi.mock("@/hooks/community/use-community-view-source", () => ({
  useCommunityViewSource: () => ({ capture: () => () => {} }),
}))
vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  useClaimThreadOpenerReadHandoff: vi.fn(),
}))
vi.mock("@/components/community/channels/channel-following-bots", () => ({
  useConversationFollowingBots: () => ({ toggle: null, tray: null }),
}))
vi.mock("@/components/community/messages/use-author-mention-insertion", () => ({
  useAuthorMentionInsertion: () => ({
    composerRef: { current: null },
    resolveAuthorMentionText: () => "@alice",
    insertMentionText: mocks.insertMentionText,
  }),
}))
vi.mock("@/components/community/messages/list/message-channel-controller", () => ({
  MessageChannelController: ({ children, feed }: { children: (controller: unknown) => ReactNode; feed: unknown }) => {
    const messageActions = {
      onToggleReaction: mocks.onToggleReaction,
      onReact: mocks.onReact,
      onReply: mocks.onReply,
      onQuote: mocks.onQuote,
      onQuoteBlock: mocks.onQuoteBlock,
      onPin: mocks.onPin,
      onUnpin: vi.fn(),
      onMark: vi.fn(),
      onCreateThread: mocks.onCreateThread,
      onCopy: vi.fn(),
      onRetry: vi.fn(),
      onDismiss: vi.fn(),
      onPreviewImage: vi.fn(),
      onPreviewAttachment: vi.fn(),
    }
    const controller = {
      feed,
      pinnedIds: new Set<string>(),
      replyTo: null,
      setReplyTo: vi.fn(),
      scrollTargetId: null,
      consumeScrollTarget: vi.fn(),
      contextTarget: null,
      setContextTarget: vi.fn(),
      openContextId: vi.fn(),
      openContextSeq: vi.fn(),
      onSheetReply: mocks.onSheetReply,
      jumpToSeq: vi.fn(),
      jumpToQuote: vi.fn(),
      messageActions,
      threadActions: { ...messageActions, onCreateThread: undefined },
      acceptMessage: vi.fn(),
      sendDecisionReply: mocks.sendDecisionReply,
      localSubmitVersion: 0,
      handleTyping: vi.fn(),
      typingScope: "ch_1",
      typingUsers: [],
    }
    return children(controller)
  },
}))
vi.mock("@/components/community/channels/conversation-surface", () => ({
  ConversationSurface: (props: Record<string, unknown>) => {
    mocks.capturedSurfaceProps.push(props)
    return createElement("div", { "data-testid": "captured-surface" }, props.footer as ReactNode)
  },
}))
vi.mock("@/components/community/messages/thread-opener", () => ({
  ThreadOpener: (props: Record<string, unknown>) => {
    mocks.capturedOpenerProps.push(props)
    return null
  },
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: () => createElement("div", { "data-testid": "mock-composer" }),
}))
vi.mock("@/components/community/shell/community-panel", () => ({
  CommunityPanel: () => null,
}))
vi.mock("@/components/community/messages/message-context-sheet", () => ({
  MessageContextSheet: () => null,
}))
vi.mock("@/components/community/channels/channel-header", () => ({
  ChannelHeader: () => null,
}))

import { TextChannelSurface } from "./text-channel-surface"
import { ThreadChannelSurface } from "./thread-channel-surface"

const baseMemberPanelProps = {
  members: [],
  memberScopeId: "srv_1:ch_1",
  membersLoading: false,
  membersKnown: true,
  memberActionsEnabled: false,
  membersFailed: false,
  membersRefreshing: false,
  onRetryMembers: vi.fn(),
  membersLoadingMore: false,
  membersHasMore: false,
  onLoadMoreMembers: vi.fn(),
  onSearchMembers: vi.fn(),
  manageContext: undefined,
  myRole: "member" as const,
  currentUserId: "u_member",
}

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return function Wrapper({ children }: { children?: ReactNode }) {
    return createElement(CommunityTestProvider, { client }, children)
  }
}

describe("Read-only channel message-row action gating", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.capturedSurfaceProps.length = 0
    mocks.capturedOpenerProps.length = 0
  })

  it("strips write message-row actions while preserving reactions on read-only TextChannelSurface for non-writers", () => {
    const wrapper = makeWrapper()
    const view = render(
      <TextChannelSurface
        channelId="ch_1"
        serverId="srv_1"
        serverParam="srv_1"
        channelName="announcements"
        viewer={{ id: "u_member", name: "Bob", avatar: "B" }}
        canManagePins={false}
        isReadOnly
        canPost={false}
        notificationLevel={USE_SERVER_DEFAULT}
        onSetNotificationLevel={vi.fn()}
        composerMembers={[]}
        composerMentionCandidates={undefined}
        channelRefCandidates={[]}
        memberPanelProps={baseMemberPanelProps}
        manageMembersDialog={null}
        uiHandlers={{}}
        onOpenThread={vi.fn()}
        onOpenProfile={vi.fn()}
        resolveUserName={(id) => id}
      />,
      { wrapper },
    )

    const surface = mocks.capturedSurfaceProps.at(-1)!
    const listProps = surface.messageListProps as Record<string, unknown>
    expect(listProps.onReply).toBeUndefined()
    expect(listProps.onCreateThread).toBeUndefined()
    expect(listProps.onSubmitDecisionCard).toBeUndefined()
    expect(listProps.onQuote).toBeUndefined()
    expect(listProps.onQuoteBlock).toBeUndefined()
    expect(listProps.onInsertMentionText).toBeUndefined()
    expect(listProps.onToggleReaction).toBe(mocks.onToggleReaction)
    expect(listProps.onReact).toBe(mocks.onReact)
    view.unmount()
  })

  it("preserves write message-row actions on read-only TextChannelSurface for admins/owners (canPost=true)", () => {
    const wrapper = makeWrapper()
    const view = render(
      <TextChannelSurface
        channelId="ch_1"
        serverId="srv_1"
        serverParam="srv_1"
        channelName="announcements"
        viewer={{ id: "u_admin", name: "Alice", avatar: "A" }}
        canManagePins
        isReadOnly
        canPost
        notificationLevel={USE_SERVER_DEFAULT}
        onSetNotificationLevel={vi.fn()}
        composerMembers={[]}
        composerMentionCandidates={undefined}
        channelRefCandidates={[]}
        memberPanelProps={baseMemberPanelProps}
        manageMembersDialog={null}
        uiHandlers={{}}
        onOpenThread={vi.fn()}
        onOpenProfile={vi.fn()}
        resolveUserName={(id) => id}
      />,
      { wrapper },
    )

    const surface = mocks.capturedSurfaceProps.at(-1)!
    const listProps = surface.messageListProps as Record<string, unknown>
    expect(listProps.onReply).toBe(mocks.onReply)
    expect(listProps.onCreateThread).toBe(mocks.onCreateThread)
    expect(listProps.onSubmitDecisionCard).toBe(mocks.sendDecisionReply)
    expect(listProps.onInsertMentionText).toBe(mocks.insertMentionText)
    view.unmount()
  })

  it("strips write message-row actions while preserving reactions on read-only ThreadChannelSurface for non-writers", () => {
    const wrapper = makeWrapper()
    const view = render(
      <ThreadChannelSurface
        channelId="th_1"
        serverId="srv_1"
        serverParam="srv_1"
        channelName="release-notes"
        viewer={{ id: "u_member", name: "Bob", avatar: "B" }}
        canManagePins={false}
        parentChannelId="ch_1"
        parentMessageId="msg_1"
        parentIsForum={false}
        canRenameThread={false}
        onNavigateParent={vi.fn()}
        isReadOnly
        canPost={false}
        notificationLevel={USE_SERVER_DEFAULT}
        onSetNotificationLevel={vi.fn()}
        composerMembers={[]}
        composerMentionCandidates={undefined}
        channelRefCandidates={[]}
        memberPanelProps={baseMemberPanelProps}
        manageMembersDialog={null}
        uiHandlers={{}}
        onOpenChild={vi.fn()}
        onOpenProfile={vi.fn()}
        resolveUserName={(id) => id}
      />,
      { wrapper },
    )

    const surface = mocks.capturedSurfaceProps.at(-1)!
    const listProps = surface.messageListProps as Record<string, unknown>
    expect(listProps.onReply).toBeUndefined()
    expect(listProps.onCreateThread).toBeUndefined()
    expect(listProps.onSubmitDecisionCard).toBeUndefined()
    expect(listProps.onQuote).toBeUndefined()
    expect(listProps.onQuoteBlock).toBeUndefined()
    expect(listProps.onInsertMentionText).toBeUndefined()
    expect(listProps.onToggleReaction).toBe(mocks.onToggleReaction)
    expect(listProps.onReact).toBe(mocks.onReact)
    view.unmount()
  })

  it("gates Composer and write actions when isReadOnly is false and canPost is false (per-member perm_read override)", () => {
    const wrapper = makeWrapper()
    const textView = render(
      <TextChannelSurface
        channelId="ch_1"
        serverId="srv_1"
        serverParam="srv_1"
        channelName="general"
        viewer={{ id: "u_member", name: "Bob", avatar: "B" }}
        canManagePins={false}
        isReadOnly={false}
        canPost={false}
        notificationLevel={USE_SERVER_DEFAULT}
        onSetNotificationLevel={vi.fn()}
        composerMembers={[]}
        composerMentionCandidates={undefined}
        channelRefCandidates={[]}
        memberPanelProps={baseMemberPanelProps}
        manageMembersDialog={null}
        uiHandlers={{}}
        onOpenThread={vi.fn()}
        onOpenProfile={vi.fn()}
        resolveUserName={(id) => id}
      />,
      { wrapper },
    )

    const textSurface = mocks.capturedSurfaceProps.at(-1)!
    const textListProps = textSurface.messageListProps as Record<string, unknown>
    expect(textSurface.inputActive).toBe(false)
    expect(textListProps.onReply).toBeUndefined()
    expect(textListProps.onCreateThread).toBeUndefined()
    expect(textListProps.onSubmitDecisionCard).toBeUndefined()
    expect(textListProps.onQuote).toBeUndefined()
    expect(textListProps.onInsertMentionText).toBeUndefined()
    textView.unmount()

    const threadView = render(
      <ThreadChannelSurface
        channelId="th_1"
        serverId="srv_1"
        serverParam="srv_1"
        channelName="side-thread"
        viewer={{ id: "u_member", name: "Bob", avatar: "B" }}
        canManagePins={false}
        parentChannelId="ch_1"
        parentMessageId="msg_1"
        parentIsForum={false}
        canRenameThread={false}
        onNavigateParent={vi.fn()}
        isReadOnly={false}
        canPost={false}
        notificationLevel={USE_SERVER_DEFAULT}
        onSetNotificationLevel={vi.fn()}
        composerMembers={[]}
        composerMentionCandidates={undefined}
        channelRefCandidates={[]}
        memberPanelProps={baseMemberPanelProps}
        manageMembersDialog={null}
        uiHandlers={{}}
        onOpenChild={vi.fn()}
        onOpenProfile={vi.fn()}
        resolveUserName={(id) => id}
      />,
      { wrapper },
    )

    const threadSurface = mocks.capturedSurfaceProps.at(-1)!
    const threadListProps = threadSurface.messageListProps as Record<string, unknown>
    expect(threadSurface.inputActive).toBe(false)
    expect(threadListProps.onReply).toBeUndefined()
    expect(threadListProps.onSubmitDecisionCard).toBeUndefined()
    expect(threadListProps.onQuote).toBeUndefined()
    expect(threadListProps.onInsertMentionText).toBeUndefined()
    threadView.unmount()
  })
})
