import React, { createElement, useEffect, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { dmConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { messageProfilesFixture, messageResourceFixture } from "@/test/community-resource-fixtures"
import { dispatchCommunityWsEvent } from "@/lib/community/ws/registry"
import { tid } from "@/lib/community/testids"
import { resetNavigationMemoryCache } from "@/lib/community/navigation/navigation-memory"
import type { DM, Friend, Member } from "@/lib/community/models/people"
import type { SendAttachment } from "@/lib/community/models/message"
import type { ComposerSendMeta } from "@/components/community/messages/composer/composer-types"
import { DmMentionGroupDialog } from "./dm-mention-group-dialog"
import { dmMentionGroupMutedKey, muteDmMentionGroupPrompt } from "./dm-mention-group"
import { DmView } from "./dm-view"

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  toastApiError: vi.fn(),
  navigatePath: vi.fn(),
  cancelPendingNavigation: vi.fn(),
  endTyping: vi.fn(),
  useFriendsCalls: [] as unknown[],
  useBotsCalls: [] as unknown[],
  composerProps: null as Record<string, unknown> | null,
  messageListProps: null as Record<string, unknown> | null,
  resetAfterSubmit: vi.fn(),
  friends: [] as Friend[],
  dms: [] as DM[],
  messages: [] as Array<{ id: string; seq: number; authorId: string; authorName: string; content: string; type: "chat" }>,
  metadataType: "dm" as "dm" | "group_dm",
  navigationBlocked: false,
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: mocks.api,
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop", useIsMobile: () => false }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "u_me", name: "Gus", avatar: "G" }),
}))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => ({
    dms: mocks.dms,
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: (opts?: unknown) => {
    mocks.useFriendsCalls.push(opts)
    return { friends: mocks.friends, blocked: [] }
  },
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: (opts?: unknown) => {
    mocks.useBotsCalls.push(opts)
    return { bots: [], profilesPending: false }
  },
}))
vi.mock("@/hooks/community/use-messages", () => ({
  useDmMessages: () => ({
    messages: mocks.messages,
    positionEntry: null,
    initialDisplayReady: true,
    readSnapshotFetching: false,
    positionDataState: "ready",
    isLoading: false,
    isPending: false,
    isError: false,
    latestSeq: mocks.messages.length,
    navigationBlocked: mocks.navigationBlocked,
    onUserTakeover: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-channel-metadata", () => ({
  useChannelMetadata: (_serverId: unknown, channelId: string) => ({
    canRead: true,
    status: "readable",
    data: { id: channelId, type: mocks.metadataType, name: null, creatorId: "u_me" },
  }),
}))
vi.mock("@/hooks/community/use-channel-following-bots", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/community/use-channel-following-bots")>()),
  useChannelFollowingBots: () => ({ bots: [], runningCount: 0, isPending: false, isError: false, data: { bots: [] }, refetch: vi.fn() }),
}))
vi.mock("@/hooks/community/use-bot-audit-log", () => ({ useBotPrivateEvents: () => [] }))
vi.mock("@/hooks/community/use-dm-watermark", () => ({ useDmWatermark: vi.fn() }))
vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: () => ({ directory: [], isResolved: true }),
  useCrossServerChannelRefCandidates: () => ({
    channelRefCandidates: [],
    channelRefCandidateSource: { loading: false, failed: false },
    onChannelRefIntent: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({ useNativeSystemNotificationConversationDismissal: vi.fn() }))
vi.mock("./use-dm-seq-context", () => ({ useDmSeqContext: vi.fn() }))
vi.mock("@/lib/community/navigation/last-community-route", () => ({ commitCommunityChannelRoute: vi.fn() }))
vi.mock("@/hooks/community/use-notification-settings", () => ({ useNotificationSettings: () => ({ channel: {} }) }))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSubscribe: vi.fn(),
  communityWsUnsubscribe: vi.fn(),
  communityWsClaimSecondaryChannel: vi.fn(),
  communityWsReleaseSecondaryChannel: vi.fn(),
  communityWsSendTyping: vi.fn(),
  communityWsEndTyping: mocks.endTyping,
}))
vi.mock("@/hooks/community/mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/community/mutations")>()),
  useAddReactionApi: () => vi.fn(),
  useToggleReactionApi: () => vi.fn(),
  useToggleMark: () => vi.fn(),
  useSetChannelNotif: () => ({ mutate: vi.fn() }),
  useUploadFile: () => ({
    mutateAsync: vi.fn(async ({ file }: { file: File }) => ({
      id: "att_1",
      url: "https://example.test/att_1",
      filename: file.name,
      contentType: file.type || "application/octet-stream",
      size: file.size,
      kind: "file",
    })),
  }),
}))
vi.mock("./dm-header", () => ({ DmHeaderSkeleton: () => null, DmHeader: () => null }))
vi.mock("@/components/community/messages/message-context-sheet", () => ({ MessageContextSheet: () => null }))
vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({
  ConversationFooterSlotProvider: ({ children }: PropsWithChildren) => children,
  ConversationFooterShell: ({ children }: PropsWithChildren) => children,
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: (props: Record<string, unknown>) => {
    useEffect(() => {
      mocks.messageListProps = props
    })
    const onReply = props.onReply as ((id: string) => void) | undefined
    return onReply ? <button type="button" onClick={() => onReply("msg_reply_target")}>StartReply</button> : null
  },
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  ComposerSkeleton: () => null,
  Composer: React.forwardRef(function MockComposer(props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) {
    const onAcceptSend = props.onAcceptSend as (
      text: string,
      attachments?: SendAttachment[],
      mentionType?: unknown,
      meta?: ComposerSendMeta,
    ) => boolean
    useEffect(() => {
      mocks.composerProps = props
    })
    React.useImperativeHandle(ref, () => ({
      resetAfterSubmit: mocks.resetAfterSubmit,
      focusEditor: vi.fn(),
      insertMentionAtCaret: vi.fn(),
      submitNow: vi.fn(),
    }))
    return (
      <div>
        <button type="button" onClick={() => onAcceptSend("Loop in @Evan You#6524 and @Cecilia#7971")}>
          SendWithMentions
        </button>
        <button
          type="button"
          onClick={() => onAcceptSend("Check this @Evan You#6524", [{ file: new File(["hi"], "spec.txt", { type: "text/plain" }) }])}
        >
          SendWithAttachment
        </button>
        <button
          type="button"
          onClick={() => onAcceptSend("[[> @Evan You#6524 said hi]]\nJust agreeing", undefined, undefined, { nonQuoteMarkdown: "Just agreeing" })}
        >
          SendQuotedMention
        </button>
        <button type="button" onClick={() => onAcceptSend("Hey @Alli#6011 and @Unknown#9999")}>
          SendPeerAndUnknown
        </button>
      </div>
    )
  }),
}))

function createdGroupPayload(memberIds: string[]) {
  const now = "2026-12-21T14:30:00.000Z"
  return {
    conversation: {
      id: "grp_created_1",
      kind: "group_dm",
      name: null,
      creatorId: "u_me",
      channel: {
        id: "grp_created_1",
        type: "group_dm",
        name: null,
        serverId: null,
        categoryId: null,
        topic: "",
        parentChannelId: null,
        parentMessageId: null,
        creatorId: "u_me",
        position: 0,
        archived: false,
        createdAt: now,
        lastMessageAt: now,
        messageCount: 1,
        memberCount: memberIds.length + 1,
      },
      memberCount: memberIds.length + 1,
      memberPreviews: [
        { id: "u_me", name: "Gus", discriminator: "1813", avatar: "G", avatarVersion: 0, kind: "human" },
        { id: "u_alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, kind: "bot" },
        { id: "u_evan", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 0, kind: "bot" },
      ],
      preview: "Created the group",
      activityAt: now,
      unread: false,
    },
  }
}

async function seedDmChannel(
  owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>,
  dmId: string,
  peer: { id: string; name: string; discriminator: string; kind: "bot" | "human"; ownerUserId: string | null },
  type: "dm" | "group_dm" = "dm",
) {
  const entry = dmConversationEntryFixture()
  entry.viewerId = "u_me"
  entry.channelId = dmId
  entry.channel = { ...entry.channel, id: dmId, type }
  entry.peer = type === "group_dm" ? null : { ...peer, avatar: peer.name[0]!, avatarVersion: 0 }
  entry.profiles = [
    { id: "u_me", name: "Gus", discriminator: "1813", avatar: "G", avatarVersion: 0, kind: "human", ownerUserId: null },
    ...(entry.peer ? [entry.peer] : []),
  ]
  entry.access = { ...entry.access, channelId: dmId }
  entry.readState = { ...entry.readState, channelId: dmId, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
  entry.surfaceReceipt = { channelId: dmId, surfaceKind: type }
  entry.messages = []
  entry.selection = { reason: "tail", anchorMessageId: null }
  entry.newBoundary = { afterSeq: 0, target: null }
  entry.page = { ...entry.page, olderCursor: null, hasMoreOlder: false, latestSeq: 0 }
  await seedConversationEntry(owner.client, entry)
}

async function renderDmView(opts?: {
  dmId?: string
  peerKind?: "bot" | "human"
  peerOwnerUserId?: string | null
  type?: "dm" | "group_dm"
}) {
  const dmId = opts?.dmId ?? "dm_alli"
  const type = opts?.type ?? "dm"
  const owner = await createCommunityQueryOwner("u_me", {
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  owner.registry.runtime.ui.actions.registerUiHandlers({
    navigatePath: mocks.navigatePath,
    cancelPendingNavigation: mocks.cancelPendingNavigation,
  })
  await seedDmChannel(owner, dmId, {
    id: "u_alli",
    name: "Alli",
    discriminator: "6011",
    kind: opts?.peerKind ?? "bot",
    ownerUserId: opts?.peerOwnerUserId === undefined ? "u_me" : opts.peerOwnerUserId,
  }, type)
  await seedDmChannel(owner, "dm_evan", {
    id: "u_evan",
    name: "Evan You",
    discriminator: "6524",
    kind: "bot",
    ownerUserId: "u_me",
  }, "dm")

  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)

  const view = render(<DmView dmId={dmId} />, { wrapper })
  return { view, owner, wrapper }
}

beforeEach(() => {
  localStorage.clear()
  resetNavigationMemoryCache()
  mocks.api.mockReset()
  mocks.toastApiError.mockReset()
  mocks.navigatePath.mockReset()
  mocks.cancelPendingNavigation.mockReset()
  mocks.endTyping.mockReset()
  mocks.resetAfterSubmit.mockReset()
  mocks.useFriendsCalls = []
  mocks.useBotsCalls = []
  mocks.composerProps = null
  mocks.messageListProps = null
  mocks.metadataType = "dm"
  mocks.navigationBlocked = false
  mocks.messages = [
    { id: "msg_reply_target", seq: 1, authorId: "u_alli", authorName: "Alli", content: "Original message", type: "chat" },
  ]
  mocks.friends = [
    { id: "selfbot:u_alli", userId: "u_alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, status: "online", sub: "" },
    { id: "selfbot:u_evan", userId: "u_evan", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 0, status: "online", sub: "" },
    { id: "selfbot:u_cecilia", userId: "u_cecilia", name: "Cecilia", discriminator: "7971", avatar: "C", avatarVersion: 0, status: "online", sub: "" },
    { id: "rel:u_gener", userId: "u_gener", name: "Gener", discriminator: "0001", avatar: "G", avatarVersion: 0, status: "offline", sub: "" },
  ]
  mocks.dms = [
    { id: "dm_alli", userId: "u_alli", kind: "dm", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, status: "online", preview: "", activityAt: "2026-12-21T13:52:00.000Z" },
    { id: "dm_cecilia", userId: "u_cecilia", kind: "dm", name: "Cecilia", discriminator: "7971", avatar: "C", avatarVersion: 0, status: "online", preview: "", activityAt: "2026-12-21T13:20:00.000Z" },
    { id: "dm_evan", userId: "u_evan", kind: "dm", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 0, status: "online", preview: "", activityAt: "2026-12-21T13:50:00.000Z" },
  ]
})

describe("DmMentionGroupDialog", () => {
  it("renders AvatarGroup with +N overflow, plain copy, pending state, and error alert", () => {
    const members = Array.from({ length: 7 }, (_, i) => ({
      userId: `u_${i}`,
      name: `Member${i}`,
      avatar: `M${i}`,
    }))
    const view = render(
      <DmMentionGroupDialog
        open
        members={members}
        pending
        error="Couldn’t create group chat."
        onOpenChange={vi.fn()}
        onAccept={vi.fn()}
        onDismiss={vi.fn()}
        onMute={vi.fn()}
      />,
    )

    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()
    expect(screen.getByText("Start a group chat?")).toBeInTheDocument()
    expect(screen.getByText("+2")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t create group chat.")
    expect(screen.getByTestId(tid.dmMentionGroupAccept)).toBeDisabled()
    expect(screen.getByTestId(tid.dmMentionGroupAccept)).toHaveTextContent("Creating…")
    expect(screen.getByTestId(tid.dmMentionGroupDismiss)).toBeDisabled()
    expect(screen.getByTestId(tid.dmMentionGroupMute)).toBeDisabled()
    view.unmount()
  })
})

describe("DmView 1:1 DM @mention and create-group-chat interception", () => {
  it("keeps stable dm-contacts context across hydration, sorts by recent activityAt with zero boot fetches, and ignores peer/unknown/quoted handles", async () => {
    mocks.api.mockResolvedValue({ message: { id: "m_1", seq: 1 }, profiles: [] })
    const { view } = await renderDmView()

    expect(mocks.useFriendsCalls.every((arg) => (arg as { enabled?: boolean })?.enabled === false)).toBe(true)
    expect(mocks.useBotsCalls.every((arg) => (arg as { enabled?: boolean })?.enabled === false)).toBe(true)
    expect(mocks.composerProps?.context).toBe("dm-contacts")
    expect((mocks.composerProps?.members as Member[]).map((m) => m.userId)).toEqual(["u_evan", "u_cecilia", "u_gener"])

    fireEvent.click(screen.getByRole("button", { name: "SendPeerAndUnknown" }))
    fireEvent.click(screen.getByRole("button", { name: "SendQuotedMention" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.filter((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toHaveLength(2)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    view.unmount()
  })

  it("intercepts send, blocks same-tick double-click Yes, transfers attachment files, strips active 1:1 replyTo, ends 1:1 typing, and navigates", async () => {
    mocks.api.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
      if (url.includes("/users/me/group-dms") && options?.method === "POST") {
        const parsed = JSON.parse(options.body ?? "{}") as { memberIds: string[] }
        return createdGroupPayload(parsed.memberIds)
      }
      if (url.includes("/channels/grp_created_1/messages") && options?.method === "POST") {
        return { message: { id: "m_grp_1", seq: 2 }, profiles: [] }
      }
      return {}
    })

    const { view } = await renderDmView()
    fireEvent.click(screen.getByRole("button", { name: "StartReply" }))
    fireEvent.click(screen.getByRole("button", { name: "SendWithAttachment" }))

    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()
    expect(screen.getByText("Create a group with Alli and Evan You, and send your message there?")).toBeInTheDocument()
    expect(mocks.api).not.toHaveBeenCalled()

    // Same-tick double-click Yes (before React re-renders) must only POST /users/me/group-dms once
    const yesButton = screen.getByTestId(tid.dmMentionGroupAccept)
    act(() => {
      yesButton.click()
      yesButton.click()
    })

    await waitFor(() => {
      expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/grp_created_1")
    })

    const createCalls = mocks.api.mock.calls.filter((call) => String(call[0]).includes("/users/me/group-dms"))
    expect(createCalls).toHaveLength(1)
    expect(JSON.parse(createCalls[0]![1].body as string)).toEqual({ memberIds: ["u_alli", "u_evan"], name: null })

    const groupMsgCall = mocks.api.mock.calls.find((call) => String(call[0]).includes("/channels/grp_created_1/messages"))
    expect(JSON.parse(groupMsgCall![1].body as string)).toMatchObject({
      content: "Check this @Evan You#6524",
      attachments: ["att_1"],
    })
    expect(JSON.parse(groupMsgCall![1].body as string).replyToId).toBeUndefined()
    expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toBe(false)
    expect(mocks.endTyping).toHaveBeenCalledWith(expect.anything(), { channelId: "dm_alli" })
    expect(mocks.resetAfterSubmit).toHaveBeenCalledExactlyOnceWith({ transferFiles: true })
    view.unmount()
  })

  it("isolates cross-DM mid-create rejections, unlocks reopened dialogs on return, and clears dialog cleanly on AbortError", async () => {
    const firstCreate: { resolve: ((v: unknown) => void) | null; reject: ((e: unknown) => void) | null } = {
      resolve: null,
      reject: null,
    }
    const secondCreate: { resolve: ((v: unknown) => void) | null } = { resolve: null }
    let createCall = 0
    mocks.api.mockImplementation((url: string, options?: { method?: string }) => {
      if (url.includes("/users/me/group-dms") && options?.method === "POST") {
        createCall += 1
        if (createCall === 1) {
          return new Promise((resolve, reject) => {
            firstCreate.resolve = resolve
            firstCreate.reject = reject
          })
        }
        if (createCall === 2) {
          return new Promise((resolve) => {
            secondCreate.resolve = resolve
          })
        }
        return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
      }
      if (url.includes("/channels/grp_created_1/messages") && options?.method === "POST") {
        return Promise.resolve({ message: { id: "m_grp_2", seq: 2 }, profiles: [] })
      }
      return Promise.resolve({})
    })

    const { view } = await renderDmView({ dmId: "dm_alli" })
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
    expect(screen.getByTestId(tid.dmMentionGroupAccept)).toHaveTextContent("Creating…")

    // Switch to dm_evan mid-create and open a fresh dialog there
    view.rerender(<DmView dmId="dm_evan" />)
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()

    // Stale dm_alli rejection must NOT leak an error alert into dm_evan's open dialog
    firstCreate.reject?.(new Error("Stale dm_alli failure"))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    // Start a create in dm_alli (pending), switch away and back while STILL pending,
    // then reopen in dm_alli: Esc/Close and Yes must work immediately (not locked by stale ref)
    view.rerender(<DmView dmId="dm_alli" />)
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
    expect(screen.getByTestId(tid.dmMentionGroupAccept)).toHaveTextContent("Creating…")

    view.rerender(<DmView dmId="dm_evan" />)
    view.rerender(<DmView dmId="dm_alli" />)
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()

    // Reopen while secondCreate (old dm_alli request) is still pending -> Close works immediately
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    expect(screen.getByTestId(tid.dmMentionGroupAccept)).not.toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    await waitFor(() => {
      expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    })

    // Reopen and hit AbortError on Yes -> dialog clears cleanly instead of locking on Creating…
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
    await waitFor(() => {
      expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    })

    // Resolving the abandoned secondCreate afterwards must not navigate or pop errors
    secondCreate.resolve?.(createdGroupPayload(["u_alli", "u_evan"]))
    await Promise.resolve()
    expect(mocks.navigatePath).not.toHaveBeenCalled()
    view.unmount()
  })

  it("shows inline error on create failure and avoids duplicate toast if initial group message fails", async () => {
    mocks.api.mockRejectedValueOnce(new Error("Group limit reached"))
    const { view } = await renderDmView()

    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Group limit reached")
    })
    expect(mocks.resetAfterSubmit).not.toHaveBeenCalled()
    expect(mocks.navigatePath).not.toHaveBeenCalled()

    // Retry succeeds on group creation, but posting to new group fails -> no duplicate toastApiError
    mocks.api.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
      if (url.includes("/users/me/group-dms") && options?.method === "POST") {
        const parsed = JSON.parse(options.body ?? "{}") as { memberIds: string[] }
        return createdGroupPayload(parsed.memberIds)
      }
      if (url.includes("/channels/grp_created_1/messages") && options?.method === "POST") {
        throw new Error("Transient send error")
      }
      return {}
    })
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
    await waitFor(() => {
      expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/grp_created_1")
    })
    expect(mocks.toastApiError).toHaveBeenCalledTimes(1)
    expect(mocks.toastApiError).toHaveBeenCalledWith(expect.any(Error), "Failed to send message", expect.any(Function))
    expect(mocks.resetAfterSubmit).toHaveBeenCalledExactlyOnceWith({ transferFiles: true })
    view.unmount()
  })

  it("sends with active replyTo on No, never gets stuck if direct send is rejected, and mutes per-account on Don't remind me", async () => {
    mocks.api.mockResolvedValue({ message: { id: "m_dm_1", seq: 1 }, profiles: [] })
    const { view } = await renderDmView()

    // First verify same-tick double-click on No (before React unmounts dialog) sends ONLY ONCE
    fireEvent.click(screen.getByRole("button", { name: "StartReply" }))
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    const noButton = screen.getByTestId(tid.dmMentionGroupDismiss)
    act(() => {
      noButton.click()
      noButton.click()
    })

    await waitFor(() => {
      const dmPosts = mocks.api.mock.calls.filter((call) => String(call[0]).includes("/channels/dm_alli/messages"))
      expect(dmPosts).toHaveLength(1)
      expect(JSON.parse(dmPosts[0]![1].body as string)).toMatchObject({
        content: "Loop in @Evan You#6524 and @Cecilia#7971",
        replyToId: "msg_reply_target",
      })
    })
    expect(mocks.resetAfterSubmit).toHaveBeenCalledExactlyOnceWith({ transferFiles: true })

    // If send is temporarily rejected during No (navigationBlocked), next @mention send still prompts!
    mocks.api.mockClear()
    mocks.resetAfterSubmit.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()
    mocks.navigationBlocked = true
    view.rerender(<DmView dmId="dm_alli" />)
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupDismiss))
    expect(mocks.resetAfterSubmit).not.toHaveBeenCalled()
    mocks.navigationBlocked = false
    view.rerender(<DmView dmId="dm_alli" />)
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()

    // Same-tick double-click on Don't remind me (before React unmounts dialog) persists mute and sends ONLY ONCE
    const muteButton = screen.getByTestId(tid.dmMentionGroupMute)
    act(() => {
      muteButton.click()
      muteButton.click()
    })
    await waitFor(() => {
      expect(localStorage.getItem(dmMentionGroupMutedKey("u_me"))).toBe("1")
      expect(mocks.api.mock.calls.filter((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toHaveLength(1)
    })
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.filter((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toHaveLength(2)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    view.unmount()
  })

  it("keeps group_dm on channel context, closes on Close without sending, and hides candidates for ineligible non-friend peers", async () => {
    mocks.api.mockResolvedValue({ message: { id: "m_dm_3", seq: 3 }, profiles: [] })

    // 1. Close button dismisses dialog without sending or clearing draft
    const { view } = await renderDmView()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    await waitFor(() => {
      expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    })
    expect(mocks.api).not.toHaveBeenCalled()
    expect(mocks.resetAfterSubmit).not.toHaveBeenCalled()
    view.unmount()

    // 2. group_dm stays on channel context and never triggers 1:1 create-group dialog
    mocks.metadataType = "group_dm"
    const { view: grpView } = await renderDmView({ type: "group_dm" })
    expect(mocks.composerProps?.context).toBe("channel")
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toBe(true)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    grpView.unmount()

    // 3. Non-friend co-member 1:1 DM exposes empty candidates and never pops create-group dialog
    mocks.metadataType = "dm"
    mocks.api.mockClear()
    mocks.friends = mocks.friends.filter((f) => f.userId !== "u_alli")
    const { view: ineligibleView } = await renderDmView({ peerKind: "human", peerOwnerUserId: null })
    expect(mocks.composerProps?.context).toBe("dm-contacts")
    expect(mocks.composerProps?.members).toEqual([])
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toBe(true)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    ineligibleView.unmount()

    // 4. Pre-muted account bypasses popup
    muteDmMentionGroupPrompt("u_me")
    mocks.api.mockClear()
    const { view: mutedView } = await renderDmView()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toBe(true)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    mutedView.unmount()
  })

  it("commits the initial group message and navigates across both WS-before-HTTP and WS-after-HTTP membership races", async () => {
    const dispatchMembership = (owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>, present: boolean) =>
      dispatchCommunityWsEvent(
        { type: "community:channel.membership.change", relation: "access", present, serverId: null, channelId: "grp_created_1", userId: "u_me" },
        { deliveryMode: "single", queryClient: owner.client, communityStore: owner.runtime.ui, wsStore: owner.runtime.ws, sub: {}, viewerUserIdRef: { current: "u_me" }, matchesFocus: () => false },
      )
    const postedMessage = (id: string, content: string, nonce: string) => {
      const msg = messageResourceFixture({ id, seq: 2, channelId: "grp_created_1", content, authorId: "u_me", authorName: "Gus", authorAvatar: "G", authorAvatarVersion: 0, clientNonce: nonce, createdAt: "2026-12-22T12:00:00.000Z", embeds: [] })
      return { message: msg, profiles: messageProfilesFixture([msg]) }
    }

    // Repro 1: WS CHANNEL_MEMBERSHIP_CHANGE (present: true) arrives BEFORE createGroupDm resolves
    let resolveCreate!: (value: unknown) => void
    mocks.api.mockImplementation((url: string, options?: { method?: string; body?: string }) => {
      if (url.includes("/users/me/group-dms") && options?.method === "POST") return new Promise((resolve) => { resolveCreate = resolve })
      if (url.includes("/channels/grp_created_1/messages") && options?.method === "POST") {
        const body = JSON.parse(options.body ?? "{}") as { content: string; nonce: string }
        return Promise.resolve(postedMessage("m_ws_before", body.content, body.nonce))
      }
      return Promise.resolve({})
    })
    const first = await renderDmView()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
    await waitFor(() => expect(resolveCreate).toBeTypeOf("function"))
    await act(async () => { await dispatchMembership(first.owner, true) })
    await act(async () => { resolveCreate(createdGroupPayload(["u_alli", "u_evan", "u_cecilia"])) })
    await waitFor(() => expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/grp_created_1"))
    expect(first.owner.registry.collections.messages.get("m_ws_before")).toMatchObject({ channelId: "grp_created_1", content: "Loop in @Evan You#6524 and @Cecilia#7971" })
    expect(mocks.toastApiError).not.toHaveBeenCalled()
    expect(mocks.resetAfterSubmit).toHaveBeenCalledExactlyOnceWith({ transferFiles: true })
    first.view.unmount()

    // Repro 2: WS observeChannelScope + CHANNEL_MEMBERSHIP_CHANGE (present: true) arrive AFTER HTTP 201 while send is in-flight
    mocks.navigatePath.mockReset()
    mocks.resetAfterSubmit.mockReset()
    mocks.toastApiError.mockReset()
    let resolvePost!: (value: unknown) => void
    let postBody!: { content: string; nonce: string }
    mocks.api.mockImplementation((url: string, options?: { method?: string; body?: string }) => {
      if (url.includes("/users/me/group-dms") && options?.method === "POST") {
        return Promise.resolve(createdGroupPayload((JSON.parse(options.body ?? "{}") as { memberIds: string[] }).memberIds))
      }
      if (url.includes("/channels/grp_created_1/messages") && options?.method === "POST") {
        postBody = JSON.parse(options.body ?? "{}") as { content: string; nonce: string }
        return new Promise((resolve) => { resolvePost = resolve })
      }
      return Promise.resolve({})
    })
    const second = await renderDmView()
    second.owner.runtime.ws.actions.observeChannelScope(null, "grp_created_1")
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
    await waitFor(() => expect(resolvePost).toBeTypeOf("function"))
    await act(async () => { await dispatchMembership(second.owner, true) })
    await act(async () => { resolvePost(postedMessage("m_ws_after", postBody.content, postBody.nonce)) })
    await waitFor(() => expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/grp_created_1"))
    expect(second.owner.registry.collections.messages.get("m_ws_after")).toMatchObject({ channelId: "grp_created_1", content: "Loop in @Evan You#6524 and @Cecilia#7971" })
    expect(mocks.toastApiError).not.toHaveBeenCalled()
    expect(mocks.resetAfterSubmit).toHaveBeenCalledExactlyOnceWith({ transferFiles: true })
    second.view.unmount()
  })

  it("still aborts cleanly without sending or navigating on channel revocation, unmount, or account switch", async () => {
    const dispatchRevoke = (owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>) =>
      dispatchCommunityWsEvent(
        { type: "community:channel.membership.change", relation: "access", present: false, serverId: null, channelId: "grp_created_1", userId: "u_me" },
        { deliveryMode: "single", queryClient: owner.client, communityStore: owner.runtime.ui, wsStore: owner.runtime.ws, sub: {}, viewerUserIdRef: { current: "u_me" }, matchesFocus: () => false },
      )
    const postedToGroup = () => mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/grp_created_1/messages") && call[1]?.method === "POST")

    // 1. Revocation mid-send aborts without navigating or clearing draft
    let resolvePost!: (value: unknown) => void
    mocks.api.mockImplementation((url: string, options?: { method?: string }) => {
      if (url.includes("/users/me/group-dms") && options?.method === "POST") return Promise.resolve(createdGroupPayload(["u_alli", "u_evan", "u_cecilia"]))
      if (url.includes("/channels/grp_created_1/messages") && options?.method === "POST") return new Promise((resolve) => { resolvePost = resolve })
      return Promise.resolve({})
    })
    const midSend = await renderDmView()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
    await waitFor(() => expect(resolvePost).toBeTypeOf("function"))
    await act(async () => { await dispatchRevoke(midSend.owner) })
    await act(async () => { resolvePost({ message: messageResourceFixture({ id: "m_revoked", seq: 2, channelId: "grp_created_1" }), profiles: [] }) })
    await waitFor(() => expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument())
    expect(mocks.navigatePath).not.toHaveBeenCalled()
    expect(mocks.resetAfterSubmit).not.toHaveBeenCalled()
    midSend.view.unmount()

    // 2. Revocation, unmount, or account switch mid-create aborts before sending or navigating
    for (const mode of ["revoke", "unmount", "account-switch"] as const) {
      mocks.api.mockClear()
      let resolveCreate!: (value: unknown) => void
      mocks.api.mockImplementation((url: string, options?: { method?: string }) =>
        url.includes("/users/me/group-dms") && options?.method === "POST"
          ? new Promise((resolve) => { resolveCreate = resolve })
          : Promise.resolve({}),
      )
      const { view, owner } = await renderDmView()
      fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
      fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))
      await waitFor(() => expect(resolveCreate).toBeTypeOf("function"))
      if (mode === "revoke") await act(async () => { await dispatchRevoke(owner) })
      else if (mode === "unmount") view.unmount()
      else await act(async () => { owner.runtime.ws.actions.activateProfileAccount("u_other") })
      await act(async () => { resolveCreate(createdGroupPayload(["u_alli", "u_evan", "u_cecilia"])) })
      expect(postedToGroup()).toBe(false)
      expect(mocks.navigatePath).not.toHaveBeenCalled()
      expect(mocks.resetAfterSubmit).not.toHaveBeenCalled()
      if (mode !== "unmount") view.unmount()
    }
  })
})
