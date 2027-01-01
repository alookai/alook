import React, { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { canonicalChannelMembershipRow, canonicalChannelRow, profileSchema } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { useGroupDmView } from "./use-group-dm-view"
import { GroupDmSidePanel } from "./group-dm-chrome"
import { MemberList } from "../../members/member-list"
import { DmView } from "./dm-view"
import { tid } from "@/lib/community/testids"
import { dmConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import type { MentionType } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  toastApiError: vi.fn(),
  toast: vi.fn(),
  composerProps: null as Record<string, unknown> | null,
  messageListProps: null as Record<string, unknown> | null,
  footerShellProps: null as Record<string, unknown> | null,
  insertMentionAtCaret: vi.fn(),
  onUserTakeover: vi.fn(),
  metadataType: "group_dm" as "dm" | "group_dm",
  navigationBlocked: false,
}))

vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.api, toastApiError: mocks.toastApiError }))
vi.mock("../../shell/shell-overlays-bundle", async () => ({
  MemberList: (await import("../../members/member-list")).MemberList,
}))
vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop", useIsMobile: () => false }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "u_me", name: "Me", avatar: "M" }),
  useOptionalCurrentUserId: () => "u_me",
}))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => ({
    dms: [{
      id: "grp_1",
      userId: "",
      kind: mocks.metadataType,
      name: "Squad",
      avatar: "S",
      avatarVersion: 0,
      discriminator: "0000",
      status: "online",
      preview: "",
    }],
    isLoading: false,
    isFetching: false,
    isError: false,
    isSuccess: true,
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({ useFriends: () => ({ friends: [], blocked: [] }) }))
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
    navigationBlocked: mocks.navigationBlocked,
    onUserTakeover: mocks.onUserTakeover,
  }),
}))
vi.mock("@/hooks/community/use-channel-metadata", () => ({
  useChannelMetadata: () => ({
    canRead: true,
    status: "readable",
    data: { id: "grp_1", type: mocks.metadataType, name: "Squad", creatorId: "u_me" },
  }),
}))
vi.mock("@/hooks/community/use-channel-following-bots", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/community/use-channel-following-bots")>()),
  useChannelFollowingBots: () => ({ bots: [], runningCount: 0, isPending: false, isError: false, data: { bots: [] }, refetch: vi.fn() }),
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
}))
vi.mock("./dm-header", () => ({
  DmHeaderSkeleton: () => null,
  DmHeader: () => null,
}))
vi.mock("@/components/community/community-avatar", () => ({ Avatar: () => null }))
vi.mock("@/components/community/messages/message-context-sheet", () => ({ MessageContextSheet: () => null }))
vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({
  ConversationFooterSlotProvider: ({ children }: PropsWithChildren) => children,
  ConversationFooterShell: ({ children, ...props }: PropsWithChildren<Record<string, unknown>>) => {
    mocks.footerShellProps = props
    return children
  },
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: (props: Record<string, unknown>) => {
    mocks.messageListProps = props
    return null
  },
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  ComposerSkeleton: () => null,
  Composer: React.forwardRef(function MockComposer(props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) {
    mocks.composerProps = props
    React.useImperativeHandle(ref, () => ({
      insertMentionAtCaret: mocks.insertMentionAtCaret,
      focus: vi.fn(),
    }))
    const onAcceptSend = props.onAcceptSend as (text: string, attachments?: unknown, mentionType?: MentionType) => boolean
    return React.createElement(
      "button",
      { type: "button", onClick: () => onAcceptSend("@everyone hello", undefined, "everyone") },
      "SendEveryone",
    )
  }),
}))

beforeEach(() => {
  mocks.api.mockReset()
  mocks.composerProps = null
  mocks.messageListProps = null
  mocks.footerShellProps = null
  mocks.insertMentionAtCaret.mockReset()
  mocks.onUserTakeover.mockReset()
  mocks.metadataType = "group_dm"
  mocks.navigationBlocked = false
})

describe("group_dm MemberList custom status, self exclusion, mentionCandidates, and @everyone send", () => {
  it("preserves custom status in group_dm MemberList and excludes self from composerMembers while keeping self in panelMembers", async () => {
    const owner = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow({
        id: "grp_1",
        serverId: null,
        name: "Squad",
        type: "group_dm",
        topic: "",
        position: 0,
        creatorId: "u_me",
        parentChannelId: null,
        parentMessageId: null,
        categoryId: null,
        archived: false,
        messageCount: 0,
        createdAt: "2026-12-07T00:00:00.000Z",
        lastMessageAt: null,
      }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "profiles", [
      profileSchema.parse({ id: "u_me", name: "Me", discriminator: "0001", avatar: "M", avatarVersion: 1, statusEmoji: "🎯", statusText: "Focusing" }),
      profileSchema.parse({ id: "u_alice", name: "Alice", discriminator: "0002", avatar: "A", avatarVersion: 1, statusEmoji: "🚀", statusText: "Shipping" }),
      profileSchema.parse({ id: "u_bot", name: "Alli", discriminator: "0003", avatar: "L", avatarVersion: 1, kind: "bot", statusEmoji: "⚡", statusText: "Running" }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "channelMemberships", [
      canonicalChannelMembershipRow("grp_1", "u_me", "access", { source: "explicit" }),
      canonicalChannelMembershipRow("grp_1", "u_alice", "access", { source: "explicit", addedBy: "u_me" }),
      canonicalChannelMembershipRow("grp_1", "u_bot", "access", { source: "explicit", addedBy: "u_me" }),
    ], (row) => row.id)
    owner.client.setQueryData(communityKeys.channelMembers("grp_1", "access"), {
      serverId: null,
      relation: "access",
      creatorIds: ["u_me"],
      members: [
        { id: "u_me", userId: "u_me" },
        { id: "u_alice", userId: "u_alice" },
        { id: "u_bot", userId: "u_bot", isBot: true },
      ],
      observed: true,
    })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)

    const hook = renderHook(() => useGroupDmView({
      dmId: "grp_1",
      isGroupDm: true,
      readDenied: false,
      currentUserId: "u_me",
    }), { wrapper })

    await waitFor(() => {
      expect(hook.result.current.panelMembers).toHaveLength(3)
      expect(hook.result.current.composerMembers).toHaveLength(2)
    })

    // Self is excluded from @ autocomplete candidates, but still present in panelMembers
    expect(hook.result.current.composerMembers.map((m) => m.userId)).toEqual(["u_alice", "u_bot"])
    expect(hook.result.current.panelMembers.map((m) => m.userId)).toEqual(["u_alice", "u_bot", "u_me"])
    expect(hook.result.current.panelMembers.find((m) => m.userId === "u_alice")).toMatchObject({
      statusEmoji: "🚀",
      statusText: "Shipping",
    })

    const listView = render(<MemberList members={hook.result.current.panelMembers} scopeId="grp_1" />, { wrapper })
    expect(listView.getByText("🚀 Shipping")).toBeInTheDocument()
    expect(listView.getByText("⚡ Running")).toBeInTheDocument()
    listView.unmount()
    hook.unmount()
  })

  it("wires mentionCandidates state and forwards mentionType='everyone' in group_dm while dropping it in 1:1 DM", async () => {
    const owner = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const entry = dmConversationEntryFixture()
    entry.viewerId = "u_me"
    entry.channelId = "grp_1"
    entry.channel = { ...entry.channel, id: "grp_1", type: "group_dm", name: "Squad", creatorId: "u_me" }
    entry.peer = null
    entry.access = { ...entry.access, channelId: "grp_1" }
    entry.readState = { ...entry.readState, channelId: "grp_1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
    entry.surfaceReceipt = { channelId: "grp_1", surfaceKind: "group_dm" }
    entry.messages = []
    entry.selection = { reason: "tail", anchorMessageId: null }
    entry.newBoundary = { afterSeq: 0, target: null }
    entry.page = { ...entry.page, olderCursor: null, hasMoreOlder: false, latestSeq: 0 }
    await seedConversationEntry(owner.client, entry)

    mocks.api.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
      if (url.includes("/presence")) return { online: [] }
      if (url.includes("/members")) throw new Error("roster down")
      if (options?.method === "POST" && url.includes("/messages")) {
        return { message: { id: "m_1", seq: 1 }, profiles: [] }
      }
      return {}
    })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)

    const view = render(<DmView dmId="grp_1" />, { wrapper })

    await waitFor(() => {
      expect(mocks.composerProps?.mentionCandidates).toMatchObject({
        failed: true,
        loading: false,
        retry: expect.any(Function),
      })
    })

    // Sending @everyone in group_dm forwards mentionType="everyone" in POST body
    fireEvent.click(screen.getByRole("button", { name: "SendEveryone" }))
    await waitFor(() => {
      const postCall = mocks.api.mock.calls.find((call) => String(call[0]).includes("/messages"))
      expect(postCall).toBeDefined()
      expect(JSON.parse(postCall![1].body as string)).toMatchObject({
        content: "@everyone hello",
        mentionType: "everyone",
      })
    })

    view.unmount()

    // Now verify 1:1 DM omits mentionCandidates and never forwards mentionType
    mocks.api.mockClear()
    mocks.metadataType = "dm"
    const dmOwner = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const dmEntry = dmConversationEntryFixture()
    dmEntry.viewerId = "u_me"
    dmEntry.channelId = "grp_1"
    dmEntry.channel = { ...dmEntry.channel, id: "grp_1", type: "dm" }
    dmEntry.access = { ...dmEntry.access, channelId: "grp_1" }
    dmEntry.readState = { ...dmEntry.readState, channelId: "grp_1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
    dmEntry.surfaceReceipt = { channelId: "grp_1", surfaceKind: "dm" }
    dmEntry.messages = []
    dmEntry.selection = { reason: "tail", anchorMessageId: null }
    dmEntry.newBoundary = { afterSeq: 0, target: null }
    dmEntry.page = { ...dmEntry.page, olderCursor: null, hasMoreOlder: false, latestSeq: 0 }
    await seedConversationEntry(dmOwner.client, dmEntry)

    const dmWrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: dmOwner.client, registry: dmOwner.registry, userId: "u_me", retainOwner: true }, children)
    const dmView = render(<DmView dmId="grp_1" />, { wrapper: dmWrapper })
    expect(mocks.composerProps?.mentionCandidates).toBeUndefined()
    fireEvent.click(screen.getByRole("button", { name: "SendEveryone" }))
    await waitFor(() => {
      const postCall = mocks.api.mock.calls.find((call) => String(call[0]).includes("/messages"))
      expect(postCall).toBeDefined()
      expect(JSON.parse(postCall![1].body as string).mentionType).toBeUndefined()
    })
    dmView.unmount()
  })

  it("wires Group DM message-area parity props with canonical mention fallback and inert footer while keeping Pin off", async () => {
    const owner = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const entry = dmConversationEntryFixture()
    entry.viewerId = "u_me"
    entry.channelId = "grp_1"
    entry.channel = { ...entry.channel, id: "grp_1", type: "group_dm", name: "Squad", creatorId: "u_me" }
    entry.peer = null
    entry.access = { ...entry.access, channelId: "grp_1" }
    entry.readState = { ...entry.readState, channelId: "grp_1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
    entry.surfaceReceipt = { channelId: "grp_1", surfaceKind: "group_dm" }
    entry.messages = []
    entry.selection = { reason: "tail", anchorMessageId: null }
    entry.newBoundary = { afterSeq: 0, target: null }
    entry.page = { ...entry.page, olderCursor: null, hasMoreOlder: false, latestSeq: 0 }
    await seedConversationEntry(owner.client, entry)
    await writeCommunityCollectionRows(owner.registry, "profiles", [
      profileSchema.parse({ id: "u_me", name: "Me", discriminator: "0001", avatar: "M", avatarVersion: 1 }),
      profileSchema.parse({ id: "u_alice", name: "Alice", discriminator: "0002", avatar: "A", avatarVersion: 1 }),
    ], (row) => row.id)

    mocks.api.mockImplementation(async (url: string) => {
      if (url.includes("/presence")) return { online: [] }
      if (url.includes("/members")) throw new Error("roster unavailable")
      return {}
    })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)

    const view = render(<DmView dmId="grp_1" embedded />, { wrapper })

    expect(mocks.messageListProps?.embedded).toBe(true)
    expect(mocks.messageListProps?.onUserTakeover).toBe(mocks.onUserTakeover)
    expect(mocks.messageListProps?.onPin).toBeUndefined()
    expect(mocks.messageListProps?.pinnedIds).toBeUndefined()
    expect(mocks.footerShellProps?.inert).toBe(false)

    const resolveAuthorMentionText = mocks.messageListProps?.resolveAuthorMentionText as ((authorId: string) => string | null) | undefined
    const onInsertMentionText = mocks.messageListProps?.onInsertMentionText as ((mentionText: string) => void) | undefined
    expect(resolveAuthorMentionText?.("u_alice")).toBe("@Alice#0002")
    expect(resolveAuthorMentionText?.("u_me")).toBeNull()
    onInsertMentionText?.("@Alice#0002")
    expect(mocks.insertMentionAtCaret).toHaveBeenCalledWith({ id: "u_alice", label: "Alice#0002" })

    mocks.navigationBlocked = true
    view.rerender(<DmView dmId="grp_1" embedded />)
    expect(mocks.footerShellProps?.inert).toBe(true)
    mocks.navigationBlocked = false
    view.unmount()

    // 1:1 DM omits mention insertion callbacks and keeps Pin off.
    mocks.metadataType = "dm"
    const dmOwner = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const dmEntry = dmConversationEntryFixture()
    dmEntry.viewerId = "u_me"
    dmEntry.channelId = "grp_1"
    dmEntry.channel = { ...dmEntry.channel, id: "grp_1", type: "dm" }
    dmEntry.access = { ...dmEntry.access, channelId: "grp_1" }
    dmEntry.readState = { ...dmEntry.readState, channelId: "grp_1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
    dmEntry.surfaceReceipt = { channelId: "grp_1", surfaceKind: "dm" }
    dmEntry.messages = []
    dmEntry.selection = { reason: "tail", anchorMessageId: null }
    dmEntry.newBoundary = { afterSeq: 0, target: null }
    dmEntry.page = { ...dmEntry.page, olderCursor: null, hasMoreOlder: false, latestSeq: 0 }
    await seedConversationEntry(dmOwner.client, dmEntry)
    const dmWrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: dmOwner.client, registry: dmOwner.registry, userId: "u_me", retainOwner: true }, children)

    const dmView = render(<DmView dmId="grp_1" />, { wrapper: dmWrapper })
    expect(mocks.messageListProps?.resolveAuthorMentionText).toBeUndefined()
    expect(mocks.messageListProps?.onInsertMentionText).toBeUndefined()
    expect(mocks.messageListProps?.onPin).toBeUndefined()
    expect(mocks.messageListProps?.pinnedIds).toBeUndefined()
    dmView.unmount()
  })

  it("announces plain delete copy on group dissolve success and failure", async () => {
    const owner = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const onExitGroupDm = vi.fn()
    mocks.toast.mockClear()
    mocks.toastApiError.mockClear()

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)

    const hook = renderHook(() => useGroupDmView({
      dmId: "grp_1",
      isGroupDm: true,
      readDenied: true,
      currentUserId: "u_me",
      routeChannelCreatorId: "u_me",
      onExitGroupDm,
    }), { wrapper })

    expect(hook.result.current.onDissolve).toBeDefined()

    mocks.api.mockResolvedValueOnce({ deleted: true })
    await act(async () => {
      await hook.result.current.onDissolve?.()
    })
    expect(mocks.toast).toHaveBeenCalledWith("Group chat deleted.")
    expect(onExitGroupDm).toHaveBeenCalledOnce()

    const err = new Error("dissolve failed")
    mocks.api.mockRejectedValueOnce(err)
    await act(async () => {
      await expect(hook.result.current.onDissolve?.()).rejects.toThrow("dissolve failed")
    })
    expect(mocks.toastApiError).toHaveBeenCalledWith(err, "Couldn't delete group", {
      map: CHANNEL_ERROR_MAP,
    })
    hook.unmount()
  })

  it("shows owner-only Group DM HiddenBotBadge without /my-preferences calls and excludes 1:1 DM", async () => {
    const owner = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow({
        id: "grp_1",
        serverId: null,
        name: "Squad",
        type: "group_dm",
        topic: "",
        position: 0,
        creatorId: "u_me",
        parentChannelId: null,
        parentMessageId: null,
        categoryId: null,
        archived: false,
        messageCount: 0,
        createdAt: "2026-12-07T00:00:00.000Z",
        lastMessageAt: null,
      }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "profiles", [
      profileSchema.parse({
        id: "u_me",
        name: "Me",
        discriminator: "0001",
        avatar: "M",
        avatarVersion: 1,
        kind: "human",
      }),
      profileSchema.parse({
        id: "u_alice",
        name: "Alice",
        discriminator: "0002",
        avatar: "A",
        avatarVersion: 1,
        kind: "human",
      }),
      profileSchema.parse({
        id: "u_own_bot",
        name: "Helper",
        discriminator: "0003",
        avatar: "H",
        avatarVersion: 1,
        kind: "bot",
        ownerUserId: "u_me",
        ownedByViewer: true,
      }),
      profileSchema.parse({
        id: "u_friend_bot",
        name: "Buddy",
        discriminator: "0004",
        avatar: "B",
        avatarVersion: 1,
        kind: "bot",
        ownerUserId: "u_alice",
        ownedByViewer: false,
      }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(owner.registry, "channelMemberships", [
      canonicalChannelMembershipRow("grp_1", "u_me", "access", { source: "explicit" }),
      canonicalChannelMembershipRow("grp_1", "u_alice", "access", { source: "explicit", addedBy: "u_me" }),
      canonicalChannelMembershipRow("grp_1", "u_own_bot", "access", { source: "explicit", addedBy: "u_me" }),
      canonicalChannelMembershipRow("grp_1", "u_friend_bot", "access", { source: "explicit", addedBy: "u_alice" }),
    ], (row) => row.id)
    owner.client.setQueryData(communityKeys.channelMembers("grp_1", "access"), {
      serverId: null,
      relation: "access",
      creatorIds: ["u_me"],
      members: [
        { id: "u_me", userId: "u_me" },
        { id: "u_alice", userId: "u_alice" },
        { id: "u_own_bot", userId: "u_own_bot", isBot: true },
        { id: "u_friend_bot", userId: "u_friend_bot", isBot: true },
      ],
      observed: true,
    })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        CommunityTestProvider,
        { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true },
        children,
      )

    const hook = renderHook(() => useGroupDmView({
      dmId: "grp_1",
      isGroupDm: true,
      readDenied: false,
      currentUserId: "u_me",
    }), { wrapper })

    await waitFor(() => expect(hook.result.current.panelMembers).toHaveLength(4))
    expect(hook.result.current.hiddenBotIds).toEqual(new Set(["u_own_bot"]))
    expect(mocks.api.mock.calls.some(([path]) => String(path).includes("/my-preferences"))).toBe(false)

    const onOpenProfile = vi.fn()
    const panelView = render(
      <GroupDmSidePanel
        dmId="grp_1"
        viewerUserId="u_me"
        historyAllowed
        group={{ ...hook.result.current, rightPanel: "members" }}
        onOpenThread={vi.fn()}
        onOpenProfile={onOpenProfile}
      />,
      { wrapper },
    )

    const ownBadge = await waitFor(() => {
      const badge = document.body.querySelector(`[data-testid="${tid.hiddenBotBadge("u_own_bot")}"]`)
      expect(badge).not.toBeNull()
      return badge!
    })
    expect(document.body.querySelector(`[data-testid="${tid.hiddenBotBadge("u_friend_bot")}"]`)).toBeNull()
    expect(document.body.querySelector(`[data-testid="${tid.hiddenBotBadge("u_alice")}"]`)).toBeNull()
    expect(document.body.querySelector(`[data-testid="${tid.hiddenBotBadge("u_me")}"]`)).toBeNull()

    fireEvent.click(ownBadge!)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe("Shown as a normal member to people who aren't your friends. Only you can see it's a bot.")
      expect(tooltip?.getAttribute("data-touch-allowed")).toBe("true")
    })
    expect(onOpenProfile).not.toHaveBeenCalled()
    panelView.unmount()
    hook.unmount()

    // 1:1 DM (isGroupDm: false) never sets hiddenBotIds and makes zero preference requests
    const dmHook = renderHook(() => useGroupDmView({
      dmId: "dm_1",
      isGroupDm: false,
      readDenied: false,
      currentUserId: "u_me",
    }), { wrapper })
    expect(dmHook.result.current.hiddenBotIds).toBeUndefined()
    expect(mocks.api.mock.calls.some(([path]) => String(path).includes("/my-preferences"))).toBe(false)
    dmHook.unmount()
  })
})
