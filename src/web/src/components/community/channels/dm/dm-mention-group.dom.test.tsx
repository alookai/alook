import React, { createElement, useEffect, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { dmConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { tid } from "@/lib/community/testids"
import { resetNavigationMemoryCache } from "@/lib/community/navigation/navigation-memory"
import type { DM, Friend, Member } from "@/lib/community/models/people"
import type { SendAttachment } from "@/lib/community/models/message"
import { DmMentionGroupDialog } from "./dm-mention-group-dialog"
import { dmMentionGroupMutedKey, muteDmMentionGroupPrompt } from "./dm-mention-group"
import { DmView } from "./dm-view"

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  toastApiError: vi.fn(),
  navigatePath: vi.fn(),
  cancelPendingNavigation: vi.fn(),
  useFriendsCalls: [] as unknown[],
  useBotsCalls: [] as unknown[],
  composerProps: null as Record<string, unknown> | null,
  lastSubmitPayload: {
    text: "",
    attachments: undefined as SendAttachment[] | undefined,
  },
  resetAfterSubmit: vi.fn(),
  friends: [] as Friend[],
  dms: [] as DM[],
  metadataType: "dm" as "dm" | "group_dm",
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
    return {
      friends: mocks.friends,
      blocked: [],
      isLoading: false,
      isFetching: false,
      isError: false,
      refetch: vi.fn(async () => undefined),
    }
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
    messages: [],
    positionEntry: null,
    initialDisplayReady: true,
    readSnapshotFetching: false,
    positionDataState: "ready",
    isLoading: false,
    isPending: false,
    isError: false,
    latestSeq: 0,
    navigationBlocked: false,
    onUserTakeover: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-channel-metadata", () => ({
  useChannelMetadata: () => ({
    canRead: true,
    status: "readable",
    data: { id: "dm_alli", type: mocks.metadataType, name: null, creatorId: "u_me" },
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
  communityWsEndTyping: vi.fn(),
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
vi.mock("./dm-header", () => ({
  DmHeaderSkeleton: () => null,
  DmHeader: () => null,
}))
vi.mock("@/components/community/messages/message-context-sheet", () => ({ MessageContextSheet: () => null }))
vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({
  ConversationFooterSlotProvider: ({ children }: PropsWithChildren) => children,
  ConversationFooterShell: ({ children }: PropsWithChildren) => children,
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: () => null,
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  ComposerSkeleton: () => null,
  Composer: React.forwardRef(function MockComposer(props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) {
    const onAcceptSend = props.onAcceptSend as (text: string, attachments?: SendAttachment[]) => boolean
    useEffect(() => {
      mocks.composerProps = props
    })
    React.useImperativeHandle(ref, () => ({
      submitNow: () => {
        onAcceptSend(mocks.lastSubmitPayload.text, mocks.lastSubmitPayload.attachments)
      },
      resetAfterSubmit: mocks.resetAfterSubmit,
      focusEditor: vi.fn(),
      insertMentionAtCaret: vi.fn(),
    }))
    return (
      <div>
        <button
          type="button"
          onClick={() => {
            mocks.lastSubmitPayload = { text: "Loop in @Evan You#6524 and @Cecilia#7971", attachments: undefined }
            onAcceptSend(mocks.lastSubmitPayload.text, mocks.lastSubmitPayload.attachments)
          }}
        >
          SendWithMentions
        </button>
        <button
          type="button"
          onClick={() => {
            const attachment: SendAttachment = {
              file: new File(["hello"], "spec.txt", { type: "text/plain" }),
            }
            mocks.lastSubmitPayload = { text: "Check this @Evan You#6524", attachments: [attachment] }
            onAcceptSend(mocks.lastSubmitPayload.text, mocks.lastSubmitPayload.attachments)
          }}
        >
          SendWithAttachment
        </button>
        <button
          type="button"
          onClick={() => {
            mocks.lastSubmitPayload = { text: "Hey @Alli#6011 and @Unknown#9999", attachments: undefined }
            onAcceptSend(mocks.lastSubmitPayload.text)
          }}
        >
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

async function renderDmView(peerKind: "bot" | "human" = "bot", peerOwnerUserId: string | null = "u_me") {
  const owner = await createCommunityQueryOwner("u_me", {
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  owner.registry.runtime.ui.actions.registerUiHandlers({
    navigatePath: mocks.navigatePath,
    cancelPendingNavigation: mocks.cancelPendingNavigation,
  })
  const entry = dmConversationEntryFixture()
  entry.viewerId = "u_me"
  entry.channelId = "dm_alli"
  entry.channel = { ...entry.channel, id: "dm_alli", type: "dm" }
  entry.peer = { id: "u_alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, kind: peerKind, ownerUserId: peerOwnerUserId }
  entry.profiles = [
    { id: "u_me", name: "Gus", discriminator: "1813", avatar: "G", avatarVersion: 0, kind: "human", ownerUserId: null },
    entry.peer,
  ]
  entry.access = { ...entry.access, channelId: "dm_alli" }
  entry.readState = { ...entry.readState, channelId: "dm_alli", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
  entry.surfaceReceipt = { channelId: "dm_alli", surfaceKind: "dm" }
  entry.messages = []
  entry.selection = { reason: "tail", anchorMessageId: null }
  entry.newBoundary = { afterSeq: 0, target: null }
  entry.page = { ...entry.page, olderCursor: null, hasMoreOlder: false, latestSeq: 0 }
  await seedConversationEntry(owner.client, entry)

  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)

  return render(<DmView dmId="dm_alli" />, { wrapper })
}

beforeEach(() => {
  localStorage.clear()
  resetNavigationMemoryCache()
  mocks.api.mockReset()
  mocks.toastApiError.mockReset()
  mocks.navigatePath.mockReset()
  mocks.cancelPendingNavigation.mockReset()
  mocks.resetAfterSubmit.mockReset()
  mocks.useFriendsCalls = []
  mocks.useBotsCalls = []
  mocks.composerProps = null
  mocks.metadataType = "dm"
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
  it("renders proposed avatars with +N overflow, plain copy, pending state, and error alert", () => {
    const onOpenChange = vi.fn()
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
        onOpenChange={onOpenChange}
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
  it("wires dm-contacts sorted by recent DM activityAt with zero extra boot fetches and bypasses popup for current peer or unknown handles", async () => {
    mocks.api.mockResolvedValue({ message: { id: "m_1", seq: 1 }, profiles: [] })
    const view = await renderDmView()

    expect(mocks.useFriendsCalls.every((arg) => (arg as { enabled?: boolean })?.enabled === false)).toBe(true)
    expect(mocks.useBotsCalls.every((arg) => (arg as { enabled?: boolean })?.enabled === false)).toBe(true)
    expect(mocks.composerProps?.context).toBe("dm-contacts")
    const members = mocks.composerProps?.members as Member[]
    expect(members.map((m) => m.userId)).toEqual(["u_evan", "u_cecilia", "u_gener"])

    fireEvent.click(screen.getByRole("button", { name: "SendPeerAndUnknown" }))
    await waitFor(() => {
      const postCall = mocks.api.mock.calls.find((call) => String(call[0]).includes("/channels/dm_alli/messages"))
      expect(postCall).toBeDefined()
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    view.unmount()
  })

  it("intercepts send without waking the 1:1 DM, creates group on Yes, sends message + attachments to the new group, clears composer, and navigates", async () => {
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

    const view = await renderDmView()
    fireEvent.click(screen.getByRole("button", { name: "SendWithAttachment" }))

    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()
    expect(screen.getByText("Create a group with Alli and Evan You, and send your message there?")).toBeInTheDocument()
    expect(mocks.api).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))

    await waitFor(() => {
      expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/grp_created_1")
    })

    const createCall = mocks.api.mock.calls.find((call) => String(call[0]).includes("/users/me/group-dms"))
    expect(JSON.parse(createCall![1].body as string)).toEqual({
      memberIds: ["u_alli", "u_evan"],
      name: null,
    })

    const groupMsgCall = mocks.api.mock.calls.find((call) => String(call[0]).includes("/channels/grp_created_1/messages"))
    expect(groupMsgCall).toBeDefined()
    expect(JSON.parse(groupMsgCall![1].body as string)).toMatchObject({
      content: "Check this @Evan You#6524",
      attachments: ["att_1"],
    })
    expect(JSON.parse(groupMsgCall![1].body as string).replyToId).toBeUndefined()
    expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toBe(false)
    expect(mocks.resetAfterSubmit).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("shows inline error and keeps draft intact when group creation fails on Yes", async () => {
    mocks.api.mockRejectedValueOnce(new Error("Group limit reached"))
    const view = await renderDmView()

    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Group limit reached")
    })
    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()
    expect(mocks.resetAfterSubmit).not.toHaveBeenCalled()
    expect(mocks.navigatePath).not.toHaveBeenCalled()
    view.unmount()
  })

  it("still clears composer and navigates with a toast if group creation succeeds but initial message send fails", async () => {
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
    const view = await renderDmView()

    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupAccept))

    await waitFor(() => {
      expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/grp_created_1")
    })
    expect(mocks.toastApiError).toHaveBeenCalledWith(expect.any(Error), "Group created, but message failed to send")
    expect(mocks.resetAfterSubmit).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("dismisses on No and sends in the current 1:1 DM without creating a group", async () => {
    mocks.api.mockResolvedValue({ message: { id: "m_dm_1", seq: 1 }, profiles: [] })
    const view = await renderDmView()

    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.dmMentionGroupDismiss))

    await waitFor(() => {
      const dmPost = mocks.api.mock.calls.find((call) => String(call[0]).includes("/channels/dm_alli/messages"))
      expect(dmPost).toBeDefined()
      expect(JSON.parse(dmPost![1].body as string).content).toBe("Loop in @Evan You#6524 and @Cecilia#7971")
    })
    expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/users/me/group-dms"))).toBe(false)
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    view.unmount()
  })

  it("persists per-account mute on Don't remind me, sends in 1:1 DM, and skips dialog on subsequent sends", async () => {
    mocks.api.mockResolvedValue({ message: { id: "m_dm_2", seq: 2 }, profiles: [] })
    const view = await renderDmView()

    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    fireEvent.click(screen.getByTestId(tid.dmMentionGroupMute))

    await waitFor(() => {
      expect(localStorage.getItem(dmMentionGroupMutedKey("u_me"))).toBe("1")
      expect(mocks.api.mock.calls.filter((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toHaveLength(1)
    })

    // Subsequent send with mentions bypasses popup immediately
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.filter((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toHaveLength(2)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    view.unmount()
  })

  it("closes on Escape/Close without sending or clearing draft, and skips dialog when peer is ineligible or already muted", async () => {
    mocks.api.mockResolvedValue({ message: { id: "m_dm_3", seq: 3 }, profiles: [] })
    const view = await renderDmView()

    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    expect(screen.getByTestId(tid.dmMentionGroupDialog)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    await waitFor(() => {
      expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    })
    expect(mocks.api).not.toHaveBeenCalled()
    expect(mocks.resetAfterSubmit).not.toHaveBeenCalled()
    view.unmount()

    // Non-friend co-member peer (not in friends list, not an owned bot) never pops an invalid create-group dialog
    mocks.friends = mocks.friends.filter((f) => f.userId !== "u_alli")
    const view2 = await renderDmView("human", null)
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toBe(true)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    view2.unmount()

    // Pre-muted account also bypasses popup
    muteDmMentionGroupPrompt("u_me")
    mocks.api.mockClear()
    const view3 = await renderDmView()
    fireEvent.click(screen.getByRole("button", { name: "SendWithMentions" }))
    await waitFor(() => {
      expect(mocks.api.mock.calls.some((call) => String(call[0]).includes("/channels/dm_alli/messages"))).toBe(true)
    })
    expect(screen.queryByTestId(tid.dmMentionGroupDialog)).not.toBeInTheDocument()
    view3.unmount()
  })
})
