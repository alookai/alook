import React, { type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { fireEvent, render } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { DmView } from "./dm-view"

type CapturedMessageListProps = {
  onCopy?: (id: string, selectedText?: string) => void
  onDelete?: (id: string) => Promise<void>
  onSubmitDecisionCard?: (messageId: string, answer: string) => Promise<unknown>
  onCreateThread?: (id: string) => void
}

const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  toastApiError: vi.fn(),
  copyTextWithFeedback: vi.fn(),
  deleteMessageAsync: vi.fn(),
  createThreadAsync: vi.fn(),
  setChannelNotifMutate: vi.fn(),
  unblockUserMutate: vi.fn(),
  acceptDmMessage: vi.fn(),
  isGroupDm: false,
  blocked: false,
  listProps: null as CapturedMessageListProps | null,
  dmHeaderSetNotif: null as ((level: string) => void) | null,
  groupHeaderSetNotif: null as ((level: string) => void) | null,
}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", async (orig) => ({
  ...await orig<typeof import("@/lib/api/client")>(),
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/lib/clipboard", () => ({ copyTextWithFeedback: mocks.copyTextWithFeedback }))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "u_me", name: "Me", avatar: "M" }),
  useOptionalCurrentUserId: () => "u_me",
}))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => ({
    dms: [{
      id: "dm_1",
      userId: "peer",
      kind: mocks.isGroupDm ? "group_dm" : "dm",
      name: "Peer",
      avatar: "P",
    }],
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({
    friends: [],
    blocked: mocks.blocked ? [{ id: "peer", userId: "peer", name: "Peer" }] : [],
  }),
}))
vi.mock("@/hooks/community/use-messages", () => ({
  useDmMessages: () => ({
    messages: [{ id: "msg_1", authorId: "u_me", authorName: "Me", type: "chat", content: "hello" }],
    positionEntry: null,
    initialDisplayReady: true,
    readSnapshotFetching: false,
    positionDataState: "ready",
    isLoading: false,
    isPending: false,
    isError: false,
    latestSeq: 1,
    navigationBlocked: false,
  }),
}))
vi.mock("@/hooks/community/use-channel-metadata", () => ({
  useChannelMetadata: () => ({
    canRead: true,
    status: "readable",
    denied: false,
    revoked: false,
    data: { id: "dm_1", type: mocks.isGroupDm ? "group_dm" : "dm", name: "Peer" },
  }),
}))
vi.mock("@/hooks/community/use-channel-following-bots", async (orig) => ({
  ...await orig<typeof import("@/hooks/community/use-channel-following-bots")>(),
  useChannelFollowingBots: () => ({
    bots: [],
    runningCount: 0,
    isPending: false,
    isError: false,
    data: { bots: [] },
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-dm-watermark", () => ({ useDmWatermark: vi.fn() }))
vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: () => ({ directory: [], isResolved: true }),
  useCrossServerChannelRefCandidates: () => ({
    channelRefCandidates: [],
    channelRefCandidateSource: { loading: false, failed: false },
    onChannelRefIntent: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({
  useNativeSystemNotificationConversationDismissal: vi.fn(),
}))
vi.mock("./use-dm-seq-context", () => ({
  useDmSeqContext: () => ({
    contextSeq: null,
    setContextSeq: vi.fn(),
    openContextId: vi.fn(),
    jumpToPresent: vi.fn(),
  }),
}))
vi.mock("@/lib/community/navigation/last-community-route", () => ({ commitCommunityChannelRoute: vi.fn() }))
vi.mock("@/hooks/community/use-notification-settings", () => ({ useNotificationSettings: () => ({ channel: {} }) }))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSubscribe: vi.fn(),
  communityWsUnsubscribe: vi.fn(),
  communityWsSendTyping: vi.fn(),
  communityWsEndTyping: vi.fn(),
}))
vi.mock("@/hooks/community/use-dm-message-sender", () => ({
  useDmMessageSender: () => ({ accept: mocks.acceptDmMessage, retry: vi.fn() }),
}))
vi.mock("@/hooks/community/mutations", async (orig) => ({
  ...await orig<typeof import("@/hooks/community/mutations")>(),
  useDeleteMessage: () => ({ mutateAsync: mocks.deleteMessageAsync }),
  useCreateThread: () => ({ mutateAsync: mocks.createThreadAsync }),
  useAddReactionApi: () => vi.fn(),
  useToggleReactionApi: () => vi.fn(),
  useToggleMark: () => vi.fn(),
  useSetChannelNotif: () => ({ mutate: mocks.setChannelNotifMutate }),
  useUnblockUser: () => ({ mutate: mocks.unblockUserMutate, isPending: false }),
}))
vi.mock("./dm-header", () => ({
  DmHeaderSkeleton: () => null,
  DmHeader: ({ onSetNotifLevel }: { onSetNotifLevel?: (level: string) => void }) => {
    mocks.dmHeaderSetNotif = onSetNotifLevel ?? null
    return null
  },
}))
vi.mock("./group-dm-chrome", () => ({
  GroupDmHeader: ({ onSetNotifLevel }: { onSetNotifLevel?: (level: string) => void }) => {
    mocks.groupHeaderSetNotif = onSetNotifLevel ?? null
    return null
  },
  GroupDmHero: () => null,
  GroupDmPanels: () => null,
  GroupDmSidePanel: () => null,
}))
vi.mock("@/components/community/messages/message-context-sheet", () => ({ MessageContextSheet: () => null }))
vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({
  ConversationFooterSlotProvider: ({ children }: PropsWithChildren) => children,
  ConversationFooterShell: ({ children }: PropsWithChildren) => children,
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  ComposerSkeleton: () => null,
  Composer: () => null,
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: (props: CapturedMessageListProps) => {
    mocks.listProps = props
    return null
  },
}))

describe("DmView localized action toasts and errors", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isGroupDm = false
    mocks.blocked = false
    mocks.listProps = null
    mocks.dmHeaderSetNotif = null
    mocks.groupHeaderSetNotif = null
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("emits localized toasts across copy, delete, answer, thread, notification, and unblock actions", async () => {
    setLocale("zh-CN", { reload: false })
    const { client, registry } = await createCommunityQueryOwner("u_me")
    const wrapper = ({ children }: PropsWithChildren) => (
      <CommunityTestProvider client={client} registry={registry} userId="u_me" retainOwner>
        {children}
      </CommunityTestProvider>
    )

    const boom = new Error("boom")
    const view = render(<DmView dmId="dm_1" />, { wrapper })
    const lp = mocks.listProps!
    expect(lp).not.toBeNull()

    // 1. Copy success & error
    lp.onCopy?.("msg_1")
    const copyOpts = mocks.copyTextWithFeedback.mock.calls.at(-1)?.[1] as {
      onSuccess: () => void
      onError: () => void
    }
    copyOpts.onSuccess()
    expect(mocks.toast).toHaveBeenCalledWith(m.tools_shell_copied_sr())
    copyOpts.onError()
    expect(mocks.toast.error).toHaveBeenCalledWith(m.community_shell_inbox_copy_failed())

    // 2. Delete success & error
    mocks.deleteMessageAsync.mockResolvedValueOnce({})
    await lp.onDelete?.("msg_1")
    expect(mocks.toast).toHaveBeenCalledWith(m.community_schedule_source_deleted_badge())
    mocks.deleteMessageAsync.mockRejectedValueOnce(boom)
    await expect(lp.onDelete?.("msg_1")).rejects.toThrow("boom")
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_channels_dm_delete_message_failed(),
      expect.any(Function),
    )

    // 3. Send answer rejected receipt
    mocks.acceptDmMessage.mockReturnValueOnce({ accepted: false })
    await expect(lp.onSubmitDecisionCard?.("msg_1", "Yes")).rejects.toThrow(
      m.community_channels_dm_send_answer_failed(),
    )

    // 4. 1:1 DM notif update error
    mocks.dmHeaderSetNotif?.("Nothing")
    const dmNotifOpts = mocks.setChannelNotifMutate.mock.calls.at(-1)?.[1] as { onError: (e: unknown) => void }
    dmNotifOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_notif_update_failed(),
    )

    // 5. Blocked DM unblock error
    mocks.blocked = true
    view.rerender(<DmView dmId="dm_1" />)
    fireEvent.click(view.getByRole("button", { name: m.community_social_friends_unblock() }))
    const unblockOpts = mocks.unblockUserMutate.mock.calls.at(-1)?.[1] as { onError: (e: unknown) => void }
    unblockOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_channels_dm_unblock_failed(),
    )

    // 6. Group DM notif error + create thread error
    mocks.blocked = false
    mocks.isGroupDm = true
    view.rerender(<DmView dmId="dm_1" />)
    mocks.groupHeaderSetNotif?.("Nothing")
    const grpNotifOpts = mocks.setChannelNotifMutate.mock.calls.at(-1)?.[1] as { onError: (e: unknown) => void }
    grpNotifOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_notif_update_failed(),
    )

    mocks.createThreadAsync.mockRejectedValueOnce(boom)
    mocks.listProps?.onCreateThread?.("msg_1")
    await Promise.resolve()
    await Promise.resolve()
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_channels_dm_create_thread_failed(),
      expect.any(Function),
    )

    view.unmount()
  })
})
