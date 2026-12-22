import React, { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture, messageResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import {
  captureCommunityLiveSnapshotToken,
  publishCommunityChannelMetadata,
  publishCommunityFriendships,
  publishCommunityMessages,
  purgeCommunityServer,
} from "@/lib/community-db/sync"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import { projectCommunityWsEventToDb } from "@/lib/community-db/sync-ws-project"
import { reconcileCommunityWsReconnect } from "@/lib/community/ws/reconnect"
import { communityWsReconnectPolicies } from "@/lib/community/ws/registry"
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

  it("folds visible server bots on Render 1 from publishCommunityMessages before members(serverId) loads, isolates cross-server Hide My Bots, and clears on revoke/retire/logout", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    const token = captureCommunityLiveSnapshotToken(client)

    await act(async () => {
      await publishCommunityChannelMetadata(client, {
        metadata: channelResourceFixture({ id: "ch_srv_a", serverId: "srv_a", name: "alpha", type: "text" }),
        proof: { token },
      })
      await publishCommunityChannelMetadata(client, {
        metadata: channelResourceFixture({ id: "ch_srv_b", serverId: "srv_b", name: "beta", type: "text" }),
        proof: { token },
      })
      // Server A messages publish bot_ext with kind="bot" (Hide My Bots OFF in srv_a).
      // members("srv_a") has NOT loaded yet!
      await publishCommunityMessages(client, {
        channelId: "ch_srv_a",
        messages: [
          messageResourceFixture({ id: "a-1", channelId: "ch_srv_a", seq: 1, authorId: "bot_ext", authorName: "ExtBot", content: "step 1", createdAt: atSec(0) }),
          messageResourceFixture({ id: "a-2", channelId: "ch_srv_a", seq: 2, authorId: "bot_ext", authorName: "ExtBot", content: "step 2", createdAt: atSec(10) }),
          messageResourceFixture({ id: "a-3", channelId: "ch_srv_a", seq: 3, authorId: "bot_ext", authorName: "ExtBot", content: "final", createdAt: atSec(20) }),
        ],
        profiles: [
          profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" }),
        ],
        proof: { token: captureCommunityLiveSnapshotToken(client, "ch_srv_a") },
      })
      // Server B messages mask bot_ext with kind="human" (Hide My Bots ON in srv_b).
      await publishCommunityMessages(client, {
        channelId: "ch_srv_b",
        messages: [
          messageResourceFixture({ id: "b-1", channelId: "ch_srv_b", seq: 1, authorId: "bot_ext", authorName: "ExtBot", content: "step 1", createdAt: atSec(0) }),
          messageResourceFixture({ id: "b-2", channelId: "ch_srv_b", seq: 2, authorId: "bot_ext", authorName: "ExtBot", content: "step 2", createdAt: atSec(10) }),
          messageResourceFixture({ id: "b-3", channelId: "ch_srv_b", seq: 3, authorId: "bot_ext", authorName: "ExtBot", content: "final", createdAt: atSec(20) }),
        ],
        profiles: [
          profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "human" }),
        ],
        proof: { token: captureCommunityLiveSnapshotToken(client, "ch_srv_b") },
      })
    })

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client, registry, userId: "u_viewer", retainOwner: true }, children)

    const baseProps = (channelId: string, messages: Msg[]): ResolvedMessageListProps => ({
      channelId,
      channel: "general",
      messages,
      viewerUserId: "u_viewer",
      variant: "channel",
      initialScrollReady: true,
      hoverCapable: true,
      historyStartKnown: true,
      onOpenThread: vi.fn(),
    })

    const srvAMsgs = makeBotStreak("a", "bot_ext", "ExtBot")
    const srvBMsgs = makeBotStreak("b", "bot_ext", "ExtBot")

    // Render 1 in Server A folds IMMEDIATELY before members("srv_a") ever resolves (0 unfolded->collapsed flash!).
    const srvAHook = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_srv_a", srvAMsgs),
      wrapper,
    })
    expect(srvAHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)

    // Render 1 in Server B NEVER leaks bot_ext from Server A!
    const srvBHook = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: baseProps("ch_srv_b", srvBMsgs),
      wrapper,
    })
    expect(srvBHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    srvBHook.unmount()

    // Observed members("srv_a") refresh masking bot_ext (isBot omitted) overrides channel-scoped visibility immediately.
    act(() => {
      client.setQueryData(communityKeys.members("srv_a"), {
        pages: [{
          members: [{ id: "mem_ext", userId: "bot_ext" }],
          hasMore: false,
          limit: 50,
          observed: true,
        }],
        pageParams: [undefined],
      })
    })
    expect(srvAHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)

    // Restore visible member and verify WS community:profile.update (kind: "human") revokes immediately.
    act(() => {
      client.removeQueries({ queryKey: communityKeys.members("srv_a") })
    })
    expect(srvAHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:profile.update",
        userId: "bot_ext",
        name: "ExtBot",
        discriminator: "6020",
        aboutMe: "",
        bannerColor: null,
        kind: "human",
        ownerUserId: null,
      })
    })
    expect(srvAHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)

    // WS community:message.create restores scoped bot visibility; purgeCommunityServer clears it.
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:message.create",
        channelId: "ch_srv_a",
        message: { ...messageResourceFixture({ id: "a-4", channelId: "ch_srv_a", seq: 4, authorId: "bot_ext", content: "follow-up", createdAt: atSec(30) }), authorName: "ExtBot", authorAvatar: null, authorAvatarVersion: 0 },
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
      })
    })
    expect(srvAHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)

    act(() => {
      purgeCommunityServer(registry, "srv_a")
    })
    expect(srvAHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)

    // Re-publish channel metadata for srv_a & test server-scoped MEMBER_UPDATE (P0-2a), member.leave (P1-1), WS reconnect (P0-2b), and account retirement.
    await act(async () => {
      await publishCommunityChannelMetadata(client, {
        metadata: channelResourceFixture({ id: "ch_srv_a", serverId: "srv_a", name: "alpha", type: "text" }),
        proof: { token: captureCommunityLiveSnapshotToken(client) },
      })
      await publishCommunityMessages(client, {
        channelId: "ch_srv_a",
        messages: [
          messageResourceFixture({ id: "a-5", channelId: "ch_srv_a", seq: 5, authorId: "bot_ext", authorName: "ExtBot", content: "again", createdAt: atSec(40) }),
        ],
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
        proof: { token: captureCommunityLiveSnapshotToken(client, "ch_srv_a") },
      })
      await publishCommunityMessages(client, {
        channelId: "ch_srv_b",
        messages: [
          messageResourceFixture({ id: "b-4", channelId: "ch_srv_b", seq: 4, authorId: "bot_ext", authorName: "ExtBot", content: "visible in b", createdAt: atSec(45) }),
        ],
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
        proof: { token: captureCommunityLiveSnapshotToken(client, "ch_srv_b") },
      })
    })
    expect(srvAHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)

    // P0-2a: Multi-server/friend Hide My Bots = ON sends server-scoped community:member.update(changes: {})
    // -> revokes bot_ext ONLY in srv_a, masks cached srv_a member queries, and preserves srv_b + global profile kind="bot"!
    act(() => {
      client.setQueryData(communityKeys.members("srv_a"), {
        pages: [{
          members: [{ id: "mem_ext", userId: "bot_ext", isBot: true, ownerUserId: "u_other" }],
          hasMore: false,
          limit: 50,
          observed: true,
        }],
        pageParams: [undefined],
      })
      client.setQueryData(communityKeys.members("srv_b"), {
        pages: [{
          members: [{ id: "mem_ext_b", userId: "bot_ext", isBot: true, ownerUserId: "u_other" }],
          hasMore: false,
          limit: 50,
          observed: true,
        }],
        pageParams: [undefined],
      })
      client.setQueryData(communityKeys.channelMembers("ch_srv_a"), {
        members: [{ id: "mem_ext", userId: "bot_ext", isBot: true, ownerUserId: "u_other" }],
      })
      client.setQueryData(communityKeys.channelMembers("ch_srv_b"), {
        members: [{ id: "mem_ext_b", userId: "bot_ext", isBot: true, ownerUserId: "u_other" }],
      })
      registry.runtime.ws.actions.observeChannelScope("srv_a", "ch_scope_only_a")
      client.setQueryData(communityKeys.channelMembers("ch_scope_only_a"), {
        members: [{ id: "mem_ext_s", userId: "bot_ext", isBot: true, ownerUserId: "u_other" }],
      })
    })
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:member.update",
        serverId: "srv_a",
        memberId: "",
        userId: "bot_ext",
        changes: {},
      })
    })
    expect(srvAHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    expect(registry.runtime.serverBotVisibility.get().get("srv_a")?.has("bot_ext") ?? false).toBe(false)
    expect(registry.runtime.serverBotVisibility.get().get("srv_b")?.has("bot_ext")).toBe(true)
    expect(registry.collections.profiles.get("bot_ext")?.kind).toBe("bot")
    const maskedServerMembers = client.getQueryData<{ pages: Array<{ members: Array<{ userId: string; isBot?: boolean }> }> }>(communityKeys.members("srv_a"))
    expect(maskedServerMembers?.pages[0]?.members[0]?.isBot).toBe(false)
    const untouchedSrvBMembers = client.getQueryData<{ pages: Array<{ members: Array<{ userId: string; isBot?: boolean }> }> }>(communityKeys.members("srv_b"))
    expect(untouchedSrvBMembers?.pages[0]?.members[0]?.isBot).toBe(true)
    const maskedChannelMembers = client.getQueryData<{ members: Array<{ userId: string; isBot?: boolean }> }>(communityKeys.channelMembers("ch_srv_a"))
    expect(maskedChannelMembers?.members[0]?.isBot).toBe(false)
    const maskedScopeOnlyMembers = client.getQueryData<{ members: Array<{ userId: string; isBot?: boolean }> }>(communityKeys.channelMembers("ch_scope_only_a"))
    expect(maskedScopeOnlyMembers?.members[0]?.isBot).toBe(false)
    const untouchedSrvBChannelMembers = client.getQueryData<{ members: Array<{ userId: string; isBot?: boolean }> }>(communityKeys.channelMembers("ch_srv_b"))
    expect(untouchedSrvBChannelMembers?.members[0]?.isBot).toBe(true)
    act(() => {
      client.removeQueries({ queryKey: communityKeys.members("srv_a") })
      client.removeQueries({ queryKey: communityKeys.members("srv_b") })
      client.removeQueries({ queryKey: communityKeys.channelMembers("ch_srv_a") })
      client.removeQueries({ queryKey: communityKeys.channelMembers("ch_scope_only_a") })
      client.removeQueries({ queryKey: communityKeys.channelMembers("ch_srv_b") })
    })

    // P1-1: community:member.leave clears only the departed server's scoped bot visibility.
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:message.create",
        channelId: "ch_srv_a",
        message: { ...messageResourceFixture({ id: "a-5b", channelId: "ch_srv_a", seq: 6, authorId: "bot_ext", content: "reseeded", createdAt: atSec(46) }), authorName: "ExtBot", authorAvatar: null, authorAvatarVersion: 0 },
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
      })
    })
    expect(srvAHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:member.leave",
        serverId: "srv_a",
        userId: "u_other",
      })
    })
    expect(srvAHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    expect(registry.runtime.serverBotVisibility.get().get("srv_b")?.has("bot_ext")).toBe(true)

    // P0-2b: WS reconnect immediately clears serverBotVisibility across all servers (even when afterSeq returns profiles: []).
    await act(async () => {
      await reconcileCommunityWsReconnect(client, 0, { excludePolicies: communityWsReconnectPolicies })
    })
    expect(registry.runtime.serverBotVisibility.get().size).toBe(0)

    // A subsequent publishCommunityMessages masking bot_ext back to kind="human" immediately clears it for srv_a.
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:message.create",
        channelId: "ch_srv_a",
        message: { ...messageResourceFixture({ id: "a-6a", channelId: "ch_srv_a", seq: 7, authorId: "bot_ext", content: "visible", createdAt: atSec(48) }), authorName: "ExtBot", authorAvatar: null, authorAvatarVersion: 0 },
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
      })
    })
    expect(srvAHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)
    await act(async () => {
      await publishCommunityMessages(client, {
        channelId: "ch_srv_a",
        messages: [
          messageResourceFixture({ id: "a-6", channelId: "ch_srv_a", seq: 8, authorId: "bot_ext", authorName: "ExtBot", content: "masked", createdAt: atSec(50) }),
        ],
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "human" })],
        proof: { token: captureCommunityLiveSnapshotToken(client, "ch_srv_a") },
      })
    })
    expect(srvAHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)

    // Re-seed once more and verify account retirement clears scoped visibility on logout / account switch.
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:message.create",
        channelId: "ch_srv_a",
        message: { ...messageResourceFixture({ id: "a-7", channelId: "ch_srv_a", seq: 9, authorId: "bot_ext", content: "reseeded", createdAt: atSec(60) }), authorName: "ExtBot", authorAvatar: null, authorAvatarVersion: 0 },
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
      })
    })
    expect(srvAHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)
    act(() => {
      retireCommunityAccount(registry)
    })
    expect(srvAHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    srvAHook.unmount()
  })

  it("P0-1 & P0-3: Group DM never writes/reads serverBotVisibility on friend.remove/block, and undefined resolvedServerId fails closed", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    const token = captureCommunityLiveSnapshotToken(client)

    await act(async () => {
      await publishCommunityChannelMetadata(client, {
        metadata: channelResourceFixture({ id: "ch_group_1", serverId: null, name: "Group", type: "group_dm" }),
        proof: { token },
      })
      await publishCommunityFriendships(client, [
        { id: "f_bot_group", userId: "bot_ext", kind: "accepted" },
      ], { token })
      // Publishing Group DM messages with bot_ext MUST NOT write to serverBotVisibility (serverId === null).
      await publishCommunityMessages(client, {
        channelId: "ch_group_1",
        messages: [
          messageResourceFixture({ id: "g-1", channelId: "ch_group_1", seq: 1, authorId: "bot_ext", authorName: "ExtBot", content: "step 1", createdAt: atSec(0) }),
          messageResourceFixture({ id: "g-2", channelId: "ch_group_1", seq: 2, authorId: "bot_ext", authorName: "ExtBot", content: "step 2", createdAt: atSec(10) }),
          messageResourceFixture({ id: "g-3", channelId: "ch_group_1", seq: 3, authorId: "bot_ext", authorName: "ExtBot", content: "final", createdAt: atSec(20) }),
        ],
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
        proof: { token: captureCommunityLiveSnapshotToken(client, "ch_group_1") },
      })
    })
    expect(registry.runtime.serverBotVisibility.get().size).toBe(0)

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client, registry, userId: "u_viewer", retainOwner: true }, children)

    const groupMsgs = makeBotStreak("g", "bot_ext", "ExtBot")
    const groupHook = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: {
        channelId: "ch_group_1",
        channel: "Group",
        messages: groupMsgs,
        viewerUserId: "u_viewer",
        variant: "dm",
        initialScrollReady: true,
        hoverCapable: true,
        historyStartKnown: true,
        onOpenThread: vi.fn(),
      },
      wrapper,
    })
    // While friends, Group DM folds immediately on Render 1 via friendships.
    expect(groupHook.result.current.items.filter((i) => i.kind === "message_chain_fold")).toHaveLength(1)

    // Unfriending bot_ext via community:friend.remove immediately stops folding — zero stale serverBotVisibility leak!
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:friend.remove",
        friendshipId: "f_bot_group",
      })
    })
    expect(groupHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    groupHook.unmount()

    // P0-3: Unloaded channel metadata (resolvedServerId === undefined) MUST fail closed even if serverBotVisibility has entries!
    await act(async () => {
      await publishCommunityChannelMetadata(client, {
        metadata: channelResourceFixture({ id: "ch_known", serverId: "srv_a", name: "known", type: "text" }),
        proof: { token: captureCommunityLiveSnapshotToken(client) },
      })
      await publishCommunityMessages(client, {
        channelId: "ch_known",
        messages: [
          messageResourceFixture({ id: "k-1", channelId: "ch_known", seq: 1, authorId: "bot_ext", authorName: "ExtBot", content: "hi", createdAt: atSec(0) }),
        ],
        profiles: [profileResourceFixture({ id: "bot_ext", name: "ExtBot", discriminator: "6020", kind: "bot", ownerUserId: "u_other" })],
        proof: { token: captureCommunityLiveSnapshotToken(client, "ch_known") },
      })
    })
    expect(registry.runtime.serverBotVisibility.get().get("srv_a")?.has("bot_ext")).toBe(true)

    const unknownHook = renderHook((p: ResolvedMessageListProps) => useMessageListController(p), {
      initialProps: {
        channelId: "ch_unloaded_meta",
        channel: "unknown",
        messages: makeBotStreak("u", "bot_ext", "ExtBot"),
        viewerUserId: "u_viewer",
        variant: "channel",
        initialScrollReady: true,
        hoverCapable: true,
        historyStartKnown: true,
        onOpenThread: vi.fn(),
      },
      wrapper,
    })
    expect(unknownHook.result.current.items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    unknownHook.unmount()
  })
})
