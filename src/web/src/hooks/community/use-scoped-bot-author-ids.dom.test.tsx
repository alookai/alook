import React, { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import {
  captureCommunityLiveSnapshotToken,
  publishCommunityChannelMetadata,
  publishCommunityFriendships,
} from "@/lib/community-db/sync"
import { projectCommunityWsEventToDb } from "@/lib/community-db/sync-ws-project"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { syncMessageChainFoldFromStorage } from "@/lib/community/messages/message-chain-fold-preference"
import { communityKeys } from "@/lib/query-keys"
import { tid } from "@/lib/community/testids"
import type { Msg } from "@/lib/community/models/message"
import { useMessageListController } from "@/components/community/messages/list/message-list-controller"
import type { ResolvedMessageListProps } from "@/components/community/messages/list/message-list-types"
import { InboxUnreadMessages } from "@/components/community/shell/inbox/inbox-unread-messages"

const inboxMocks = vi.hoisted(() => ({
  messages: [] as Msg[],
}))

vi.mock("@/hooks/community/use-inbox-channel-messages", () => ({
  useInboxChannelMessages: () => ({
    messages: inboxMocks.messages,
    loading: false,
    failed: false,
    empty: inboxMocks.messages.length === 0,
    accessAllowed: true,
    hasEarlierUnread: false,
    retry: vi.fn(),
  }),
}))

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function makeBotStreak(prefix: string, authorId: string, authorName: string, startSeq = 1, startSec = 0): Msg[] {
  return [
    { id: `${prefix}-1`, type: "chat", seq: startSeq, authorId, authorName, content: `${prefix} step 1`, createdAt: atSec(startSec) },
    { id: `${prefix}-2`, type: "chat", seq: startSeq + 1, authorId, authorName, content: `${prefix} step 2`, createdAt: atSec(startSec + 10) },
    { id: `${prefix}-3`, type: "chat", seq: startSeq + 2, authorId, authorName, content: `${prefix} final`, createdAt: atSec(startSec + 20) },
  ]
}

beforeEach(() => {
  window.localStorage.clear()
  syncMessageChainFoldFromStorage(null, null)
  inboxMocks.messages = []
})

afterEach(() => {
  window.localStorage.clear()
  syncMessageChainFoldFromStorage(null, null)
  inboxMocks.messages = []
})

describe("Hide My Bots privacy & scoped resolution for message-chain folding", () => {
  it("P0-1, P0-2, P1-1 & P1-3: enforces fail-closed privacy across unloaded channels, hidden servers, Group DMs, 1:1 DMs, channel-only rosters, and async deep links", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    const token = captureCommunityLiveSnapshotToken(client)

    await act(async () => {
      for (const meta of [
        channelResourceFixture({ id: "ch_srv_b", serverId: "srv_hidden", name: "general", type: "text" }),
        channelResourceFixture({ id: "ch_chan_only", serverId: "srv_chan_only", name: "private-room", type: "text" }),
        channelResourceFixture({ id: "ch_dm", serverId: null, name: null, type: "dm" }),
        channelResourceFixture({ id: "ch_group", serverId: null, name: "Group", type: "group_dm" }),
        channelResourceFixture({ id: "ch_group_thread", serverId: null, name: "Side thread", type: "thread", parentChannelId: "ch_group" }),
      ]) {
        await publishCommunityChannelMetadata(client, { metadata: meta, proof: { token } })
      }
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_other", profileResourceFixture({ id: "bot_other", name: "StealthBot", discriminator: "6011", kind: "bot", ownerUserId: "u_bob" })),
        communityUserProfilePatch("bot_mine", profileResourceFixture({ id: "bot_mine", name: "MyBot", discriminator: "6012", kind: "bot", ownerUserId: "u_viewer", ownedByViewer: true })),
        communityUserProfilePatch("bot_visible", profileResourceFixture({ id: "bot_visible", name: "PublicBot", discriminator: "6013", kind: "bot", ownerUserId: "u_carol" })),
        communityUserProfilePatch("bot_friend", profileResourceFixture({ id: "bot_friend", name: "FriendBot", discriminator: "6014", kind: "bot", ownerUserId: "u_dave" })),
        communityUserProfilePatch("bot_chan_only", profileResourceFixture({ id: "bot_chan_only", name: "RoomBot", discriminator: "6015", kind: "bot", ownerUserId: "u_eve" })),
      ], registry)
      await publishCommunityFriendships(client, [
        { id: "fr-1", userId: "bot_friend", kind: "accepted" },
      ], { token })
    })

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client, registry, userId: "u_viewer", retainOwner: true }, children)

    const baseProps = (channelId: string, messages: Msg[], extra: Partial<ResolvedMessageListProps> = {}): ResolvedMessageListProps => ({
      channelId,
      channel: "general",
      messages,
      viewerUserId: "u_viewer",
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: true,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
      ...extra,
    })

    const otherMsgs = makeBotStreak("other", "bot_other", "StealthBot")
    const ownMsgs = makeBotStreak("mine", "bot_mine", "MyBot")
    const friendMsgs = makeBotStreak("fr", "bot_friend", "FriendBot")
    const chanOnlyMsgs = makeBotStreak("co", "bot_chan_only", "RoomBot")

    // P0-1: Unloaded / missing channel metadata MUST fail closed for non-owned warm-cached bots (MessageList + Inbox).
    const unloadedHook = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_unloaded_meta", otherMsgs),
      wrapper,
    })
    expect(unloadedHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    unloadedHook.unmount()

    inboxMocks.messages = otherMsgs
    const unloadedInbox = render(
      createElement(InboxUnreadMessages, { channelId: "ch_unloaded_meta", channelType: "text", throughSeq: 3, mentions: [], viewerUserId: "u_viewer" }),
      { wrapper },
    )
    expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)
    unloadedInbox.unmount()

    // Even when channel metadata is unloaded, viewer's OWN bot still folds safely.
    const unloadedOwn = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_unloaded_meta", ownMsgs),
      wrapper,
    })
    expect(unloadedOwn.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)
    unloadedOwn.unmount()

    // P0-2: Non-friend warm-cached bot MUST NOT fold in 1:1 DM, Group DM, or Group DM side thread (MessageList + Inbox).
    for (const dmChan of ["ch_dm", "ch_group", "ch_group_thread"]) {
      const dmOther = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
        initialProps: baseProps(dmChan, otherMsgs),
        wrapper,
      })
      expect(dmOther.result.current.items.some((i) => i.kind === "message_chain_fold"), `no leak in ${dmChan}`).toBe(false)
      dmOther.unmount()

      inboxMocks.messages = otherMsgs
      const dmInbox = render(
        createElement(InboxUnreadMessages, { channelId: dmChan, channelType: dmChan === "ch_dm" ? "dm" : "group_dm", throughSeq: 3, mentions: [], viewerUserId: "u_viewer" }),
        { wrapper },
      )
      expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)
      dmInbox.unmount()
    }

    // Accepted friend bot & viewer-owned bot DO fold in Group DM / 1:1 DM.
    const dmFriend = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_group", friendMsgs),
      wrapper,
    })
    expect(dmFriend.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)
    dmFriend.unmount()

    // P1-1: Channel-only `communityKeys.channelMembers(channelId)` (WITHOUT `members(serverId)`) folds visible bot & updates live!
    client.setQueryData(communityKeys.channelMembers("ch_chan_only", "access"), {
      serverId: "srv_chan_only",
      relation: "access",
      creatorIds: [],
      members: [{ id: "mem_co", userId: "bot_chan_only", isBot: true }],
    })
    const chanOnlyHook = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_chan_only", chanOnlyMsgs),
      wrapper,
    })
    expect(chanOnlyHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:profile.update",
        userId: "bot_chan_only",
        name: "RoomBot",
        discriminator: "6015",
        aboutMe: "",
        bannerColor: null,
        kind: "human",
        ownerUserId: null,
      })
    })
    expect(chanOnlyHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    chanOnlyHook.unmount()

    // P1-3(a): Deep link arriving BEFORE `members("srv_hidden")` loads stays uncollapsed once members load asynchronously!
    const visibleMsgs = makeBotStreak("vis", "bot_visible", "PublicBot")
    const asyncDeepLink = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_srv_b", visibleMsgs, { scrollToMessageId: "vis-2" }),
      wrapper,
    })
    // Before members load, fail-closed renders all 3 messages; simulate scrollToMessageId consumed.
    expect(asyncDeepLink.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    act(() => {
      asyncDeepLink.result.current.jumpTo("vis-2")
    })
    asyncDeepLink.rerender(baseProps("ch_srv_b", visibleMsgs, { scrollToMessageId: null }))

    // Now members("srv_hidden") arrives with bot_other masked (isBot: false) and bot_visible visible (isBot: true).
    act(() => {
      client.setQueryData(communityKeys.members("srv_hidden"), {
        pages: [{
          members: [
            { id: "mem_other", userId: "bot_other", isBot: false },
            { id: "mem_visible", userId: "bot_visible", isBot: true },
          ],
          hasMore: false,
          limit: 50,
          liveRevision: 1,
        }],
        pageParams: [undefined],
      })
    })
    // The deep-linked hidden step ("vis-2") MUST remain expanded instead of spontaneously collapsing!
    expect(asyncDeepLink.result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => f.expanded)).toEqual([true])
    expect(asyncDeepLink.result.current.items.some((i) => i.kind === "message" && i.m.id === "vis-2")).toBe(true)
    asyncDeepLink.unmount()

    // Server B with masked bot_other MUST NOT fold bot_other in MessageList or Inbox.
    const srvOther = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_srv_b", otherMsgs),
      wrapper,
    })
    expect(srvOther.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    srvOther.unmount()

    // P1-3(b): Deep-linking to an already-visible Bot conclusion MUST NOT collapse an unrelated open chain!
    const twoChains = [
      ...makeBotStreak("c1", "bot_mine", "MyBot", 1, 0),
      { id: "h-sep", type: "chat" as const, seq: 4, authorId: "u_viewer", authorName: "Viewer", content: "hi", createdAt: atSec(30) },
      ...makeBotStreak("c2", "bot_visible", "PublicBot", 5, 40),
    ]
    const preserveOpen = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_srv_b", twoChains),
      wrapper,
    })
    act(() => {
      preserveOpen.result.current.toggleMessageChainGroup("c1-1", ["c1-1", "c1-2"])
    })
    expect(preserveOpen.result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["c1-1", true],
      ["c2-1", false],
    ])
    // Jump to visible conclusion "c2-3" -> c1-1 MUST stay open!
    act(() => {
      preserveOpen.result.current.jumpTo("c2-3")
    })
    expect(preserveOpen.result.current.items.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["c1-1", true],
      ["c2-1", false],
    ])
    preserveOpen.unmount()
  })
})
