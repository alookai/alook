import React from "react"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { TextChannelSurface } from "./text-channel-surface"
import { Composer } from "../messages/composer/composer"
import type { MessageChannelControllerValue } from "../messages/list/message-channel-controller"

const mocks = vi.hoisted(() => ({
  replyTarget: {
    id: "reply_1",
    authorName: "Alice",
    text: "Exact channel target",
  },
}))

vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "mobile" }))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: () => ({
    messages: [],
    isLoading: false,
    isFetchingOlder: false,
    isFetchingNewer: false,
    hasMoreOlder: false,
    hasMoreNewer: false,
    fetchOlder: vi.fn(),
    fetchNewer: vi.fn(),
    jumpToPresent: vi.fn(),
    readSnapshotFetching: false,
    anchorInCache: true,
    setScrollRootEl: vi.fn(),
    threads: [],
    pinned: [],
  }),
}))
vi.mock("@/components/community/channels/channel-header", () => ({
  ChannelHeader: () => null,
}))
vi.mock("@/components/community/channels/channel-following-bots", () => ({
  useConversationFollowingBots: () => ({ toggle: null, tray: null }),
}))
vi.mock("@/components/community/channels/channel-shell", () => ({
  ChannelShell: ({ body }: { body: React.ReactNode }) => body,
}))
vi.mock("@/components/community/shell/community-panel", () => ({
  CommunityPanel: () => null,
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: vi.fn(() => null),
}))
vi.mock("@/components/community/messages/message-context-sheet", () => ({
  MessageContextSheet: () => null,
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: () => null,
}))
vi.mock("@/components/community/messages/use-author-mention-insertion", () => ({
  useAuthorMentionInsertion: () => ({
    composerRef: { current: null },
    resolveAuthorMentionText: vi.fn(),
    insertMentionText: vi.fn(),
  }),
}))
vi.mock("@/components/community/messages/list/message-channel-controller", () => ({
  MessageChannelController: ({ children }: {
    children: (value: MessageChannelControllerValue) => React.ReactNode
  }) => children({
    feed: {} as MessageChannelControllerValue["feed"],
    pinnedIds: new Set(),
    replyTo: mocks.replyTarget,
    setReplyTo: vi.fn(),
    scrollTargetId: null,
    setScrollTargetId: vi.fn(),
    consumeScrollTarget: vi.fn(),
    contextTarget: null,
    setContextTarget: vi.fn(),
    openContextSeq: vi.fn(),
    openContextId: vi.fn(),
    onSheetReply: vi.fn(),
    jumpToSeq: vi.fn(),
    jumpToQuote: vi.fn(),
    sendDecisionReply: vi.fn(),
    messageActions: {} as MessageChannelControllerValue["messageActions"],
    threadActions: {} as MessageChannelControllerValue["threadActions"],
    localSubmitVersion: 0,
    acceptMessage: vi.fn(() => true),
    handleTyping: vi.fn(),
    typingUsers: [],
    typingScope: "ch:channel_1",
  }),
}))

const mockedComposer = vi.mocked(Composer)

describe("TextChannelSurface reply target wiring", () => {
  it("passes the controller's exact reply target to Composer", () => {
    render(React.createElement(TextChannelSurface, {
      channelId: "channel_1",
      serverId: "server_1",
      serverParam: "server_1",
      channelName: "general",
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
      canManagePins: false,
      anchorMessageId: null,
      notificationLevel: USE_SERVER_DEFAULT,
      onSetNotificationLevel: vi.fn(),
      composerMembers: [],
      composerMentionCandidates: undefined,
      channelRefCandidates: [],
      memberPanelProps: {
        members: [],
        membersLoading: false,
        membersLoadingMore: false,
        membersHasMore: false,
      },
      manageMembersDialog: null,
      uiHandlers: {},
      onOpenThread: vi.fn(),
      onOpenProfile: vi.fn(),
      resolveUserName: (id: string) => id,
    }))

    expect(mockedComposer.mock.calls.at(-1)?.[0].replyingTo).toBe(mocks.replyTarget)
  })
})
