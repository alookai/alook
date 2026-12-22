import React, { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { captureCommunityLiveSnapshotToken, publishCommunityChannelMetadata } from "@/lib/community-db/sync"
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

function makeBotStreak(prefix: string, authorId: string, authorName: string): Msg[] {
  return [
    { id: `${prefix}-1`, type: "chat", seq: 1, authorId, authorName, content: `${prefix} step 1`, createdAt: atSec(0) },
    { id: `${prefix}-2`, type: "chat", seq: 2, authorId, authorName, content: `${prefix} step 2`, createdAt: atSec(10) },
    { id: `${prefix}-3`, type: "chat", seq: 3, authorId, authorName, content: `${prefix} final`, createdAt: atSec(20) },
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

describe("Hide My Bots privacy boundary for message-chain folding", () => {
  it("never folds another user's masked bot in a hidden server even when global profile cache is warm, while still folding own bot and visible server bots", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")

    // Seed Server B channel and DM channel into canonical Dexie collection.
    const token = captureCommunityLiveSnapshotToken(client)
    await act(async () => {
      await publishCommunityChannelMetadata(client, {
        metadata: channelResourceFixture({
          id: "ch_srv_b",
          serverId: "srv_hidden",
          name: "general",
          type: "text",
        }),
        proof: { token },
      })
      await publishCommunityChannelMetadata(client, {
        metadata: channelResourceFixture({
          id: "ch_dm",
          serverId: null,
          name: null,
          type: "dm",
        }),
        proof: { token },
      })
    })

    // Warm global cache: bot_other (from Server A where Hide My Bots = OFF), bot_mine (viewer-owned), bot_visible (unmasked in Server B).
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_other", profileResourceFixture({
          id: "bot_other",
          name: "StealthBot",
          discriminator: "6011",
          kind: "bot",
          ownerUserId: "u_bob",
        })),
        communityUserProfilePatch("bot_mine", profileResourceFixture({
          id: "bot_mine",
          name: "MyBot",
          discriminator: "6012",
          kind: "bot",
          ownerUserId: "u_viewer",
          ownedByViewer: true,
        })),
        communityUserProfilePatch("bot_visible", profileResourceFixture({
          id: "bot_visible",
          name: "PublicBot",
          discriminator: "6013",
          kind: "bot",
          ownerUserId: "u_carol",
        })),
      ], registry)
    })

    // Server B member window masks bot_other as isBot: false, keeps bot_visible as isBot: true.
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
    // Also populate channelMembers for ch_srv_b to verify channel-scoped member cache inspection.
    client.setQueryData(communityKeys.channelMembers("ch_srv_b", "access"), {
      serverId: "srv_hidden",
      relation: "access",
      creatorIds: [],
      members: [
        { id: "mem_other", userId: "bot_other", isBot: false },
        { id: "mem_visible", userId: "bot_visible", isBot: true },
      ],
    })

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client, registry, userId: "u_viewer", retainOwner: true }, children)

    const baseControllerProps = (channelId: string, messages: Msg[]): ResolvedMessageListProps => ({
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

    // 1. Server B MessageList MUST NOT fold bot_other (zero Hide My Bots side-channel bypass).
    const otherMessages = makeBotStreak("other", "bot_other", "StealthBot")
    const otherHook = renderHook(
      (props: ResolvedMessageListProps) => useMessageListController(props),
      { initialProps: baseControllerProps("ch_srv_b", otherMessages), wrapper },
    )
    expect(otherHook.result.current.items.some((item) => item.kind === "message_chain_fold")).toBe(false)
    expect(otherHook.result.current.items.filter((item) => item.kind === "message")).toHaveLength(3)
    otherHook.unmount()

    // 2. Server B InboxUnreadMessages MUST NOT fold bot_other either.
    inboxMocks.messages = otherMessages
    const inboxOther = render(
      createElement(InboxUnreadMessages, {
        channelId: "ch_srv_b",
        channelType: "text",
        throughSeq: 3,
        mentions: [],
        viewerUserId: "u_viewer",
      }),
      { wrapper },
    )
    expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)
    inboxOther.unmount()

    // 3. Viewer's OWN bot STILL folds in Server B.
    const ownMessages = makeBotStreak("mine", "bot_mine", "MyBot")
    const ownHook = renderHook(
      (props: ResolvedMessageListProps) => useMessageListController(props),
      { initialProps: baseControllerProps("ch_srv_b", ownMessages), wrapper },
    )
    expect(ownHook.result.current.items.filter((item) => item.kind === "message_chain_fold")).toHaveLength(1)
    ownHook.unmount()

    // 4. Visible bot (isBot: true in Server B) folds, then IMMEDIATELY unfolds on live hide_my_bots 0 -> 1 PROFILE_UPDATE.
    const visibleMessages = makeBotStreak("vis", "bot_visible", "PublicBot")
    const visibleHook = renderHook(
      (props: ResolvedMessageListProps) => useMessageListController(props),
      { initialProps: baseControllerProps("ch_srv_b", visibleMessages), wrapper },
    )
    expect(visibleHook.result.current.items.filter((item) => item.kind === "message_chain_fold")).toHaveLength(1)

    // Unrelated cache updates do not affect scoped bot resolution.
    act(() => {
      client.setQueryData(["unrelated", "cache"], { ok: true })
    })
    expect(visibleHook.result.current.items.filter((item) => item.kind === "message_chain_fold")).toHaveLength(1)

    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:profile.update",
        userId: "bot_visible",
        name: "PublicBot",
        discriminator: "6013",
        aboutMe: "",
        bannerColor: null,
        kind: "human",
        ownerUserId: null,
      })
    })
    expect(visibleHook.result.current.items.some((item) => item.kind === "message_chain_fold")).toBe(false)
    expect(visibleHook.result.current.items.filter((item) => item.kind === "message")).toHaveLength(3)
    visibleHook.unmount()

    // 5. In a DM (no serverId), global viewer-scoped bot identity folds normally.
    const dmHook = renderHook(
      (props: ResolvedMessageListProps) => useMessageListController(props),
      { initialProps: baseControllerProps("ch_dm", otherMessages), wrapper },
    )
    expect(dmHook.result.current.items.filter((item) => item.kind === "message_chain_fold")).toHaveLength(1)
    dmHook.unmount()
  })
})
