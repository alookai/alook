import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import {
  setMessageChainFoldEnabled,
  syncMessageChainFoldFromStorage,
} from "@/lib/community/messages/message-chain-fold-preference"
import { communityKeys } from "@/lib/query-keys"
import { tid } from "@/lib/community/testids"
import type { Msg } from "@/lib/community/models/message"
import { InboxUnreadMessages } from "./inbox-unread-messages"

const mocks = vi.hoisted(() => ({
  messages: [] as Msg[],
  profiles: new Map<string, { id: string; name: string; kind: "human" | "bot" }>(),
  channels: new Map<string, { id: string; serverId: string | null; type: "text" | "dm" }>(),
}))

vi.mock("@/hooks/community/use-inbox-channel-messages", () => ({
  useInboxChannelMessages: () => ({
    messages: mocks.messages,
    loading: false,
    failed: false,
    empty: mocks.messages.length === 0,
    accessAllowed: true,
    hasEarlierUnread: false,
    retry: vi.fn(),
  }),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/projections")>()
  return {
    ...actual,
    useCanonicalIdentitiesByUserId: () => mocks.profiles,
    useCanonicalCommunityIdentity: (userId?: string) => (userId ? mocks.profiles.get(userId) : undefined),
    useChannelsByIds: () => mocks.channels,
    useCanonicalMessagesById: () => new Map(),
    useFriendshipRows: () => [],
  }
})

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function makeInboxTopicBursts(): Msg[] {
  return [
    { id: "ia1", type: "chat", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Fix export overflow", createdAt: atSec(0) },
    { id: "ib1", type: "chat", seq: 2, authorId: "human-tracy", authorName: "Tracy", content: "Refresh release screenshots", createdAt: atSec(5) },
    { id: "ia2", type: "chat", seq: 3, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "ia1", authorId: "human-gus", authorName: "Gus", text: "Fix export overflow" }, content: "Checked export-sheet", createdAt: atSec(15) },
    { id: "ia3", type: "chat", seq: 4, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "ia2", authorId: "bot-alli", authorName: "Alli", text: "Checked export-sheet" }, content: "Switched footer layout", createdAt: atSec(25) },
    { id: "ia4", type: "chat", seq: 5, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "ia3", authorId: "bot-claudette", authorName: "Claudette", text: "Switched footer layout" }, content: "Verified dark mode contrast", createdAt: atSec(35) },
    { id: "ia5", type: "chat", seq: 6, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "ia4", authorId: "bot-claudette", authorName: "Claudette", text: "Verified dark mode contrast" }, content: "Export overflow fixed", createdAt: atSec(45) },
    { id: "ib2", type: "chat", seq: 7, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "ib1", authorId: "human-tracy", authorName: "Tracy", text: "Refresh release screenshots" }, content: "Audited release draft", createdAt: atSec(50) },
    { id: "ib3", type: "chat", seq: 8, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "ib2", authorId: "bot-maya", authorName: "Maya", text: "Audited release draft" }, content: "Captured fresh 390px previews", createdAt: atSec(55) },
    { id: "ib4", type: "chat", seq: 9, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "ib3", authorId: "bot-maya", authorName: "Maya", text: "Captured fresh 390px previews" }, content: "Release notes ready", createdAt: atSec(60) },
  ]
}

function makeQueryClientWithVisibleBots(): QueryClient {
  const qc = new QueryClient()
  qc.setQueryData(communityKeys.members("srv-1"), {
    pages: [{
      members: [
        { id: "m-alli", userId: "bot-alli", isBot: true },
        { id: "m-claudette", userId: "bot-claudette", isBot: true },
        { id: "m-maya", userId: "bot-maya", isBot: true },
      ],
    }],
    pageParams: [undefined],
  })
  return qc
}

beforeEach(() => {
  window.localStorage.clear()
  clearAccountLocalStorage()
  syncMessageChainFoldFromStorage(null, null)
  mocks.messages = makeInboxTopicBursts()
  mocks.profiles = new Map([
    ["human-gus", { id: "human-gus", name: "Gus", kind: "human" }],
    ["human-tracy", { id: "human-tracy", name: "Tracy", kind: "human" }],
    ["bot-alli", { id: "bot-alli", name: "Alli", kind: "bot" }],
    ["bot-claudette", { id: "bot-claudette", name: "Claudette", kind: "bot" }],
    ["bot-maya", { id: "bot-maya", name: "Maya", kind: "bot" }],
  ])
  mocks.channels = new Map([
    ["ch-inbox-chain-1", { id: "ch-inbox-chain-1", serverId: "srv-1", type: "text" }],
    ["ch-inbox-chain-cont", { id: "ch-inbox-chain-cont", serverId: "srv-1", type: "text" }],
    ["ch-inbox-chain-mention", { id: "ch-inbox-chain-mention", serverId: "srv-1", type: "text" }],
  ])
})

afterEach(() => {
  window.localStorage.clear()
  clearAccountLocalStorage()
  syncMessageChainFoldFromStorage(null, null)
})

describe("InboxUnreadMessages message-chain folding", () => {
  it("folds concurrent bot bursts with 32px avatar alignment, single-open accordion, click isolation, account-switch reset, and Appearance toggle", () => {
    const qc = makeQueryClientWithVisibleBots()
    const onCardClick = vi.fn()
    const onOpenReplyTarget = vi.fn()
    const { container, unmount } = render(
      <QueryClientProvider client={qc}>
        <div onClick={onCardClick}>
          <InboxUnreadMessages
            channelId="ch-inbox-chain-1"
            channelType="text"
            throughSeq={9}
            mentions={[]}
            viewerUserId="human-gus"
            onOpenReplyTarget={onOpenReplyTarget}
          />
        </div>
      </QueryClientProvider>,
    )

    const foldButtons = screen.getAllByTestId(tid.messageChainFold)
    expect(foldButtons.map((b) => b.textContent)).toEqual(["3 hidden messages", "2 hidden messages"])
    const connectors = container.querySelectorAll<HTMLElement>('[data-slot="message-chain-fold-connector"]')
    expect(connectors[0]?.style.left).toBe("15px")
    expect(connectors[0]?.style.borderTopLeftRadius).toBe("18px 20px")

    // Clicking Topic A expands ONLY Topic A without triggering outer card click.
    fireEvent.click(foldButtons[0]!)
    expect(onCardClick).not.toHaveBeenCalled()
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["Hide 3 messages", "2 hidden messages"])
    expect(container.querySelectorAll('[data-slot="message-chain-rail"]')).toHaveLength(3)
    expect(container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).not.toBeNull()
    expect(container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).toBeNull()

    // Clicking root quote header jumps to root without triggering outer card click.
    fireEvent.click(container.querySelectorAll<HTMLButtonElement>('[data-slot="message-chain-reply-quote"]')[0]!)
    expect(onOpenReplyTarget).toHaveBeenCalledWith("ia1")
    expect(onCardClick).not.toHaveBeenCalled()

    // Remounting same channel remembers Topic A's expanded state.
    unmount()
    const remounted = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-1" channelType="text" throughSeq={9} mentions={[]} viewerUserId="human-gus" />
      </QueryClientProvider>,
    )
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["Hide 3 messages", "2 hidden messages"])

    // Strict single-open accordion: opening Topic B collapses Topic A.
    fireEvent.click(screen.getAllByTestId(tid.messageChainFold)[1]!)
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["3 hidden messages", "Hide 2 messages"])
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).toBeNull()
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).not.toBeNull()

    // P2-2: Account switch clears remembered fold state so a different account starts collapsed.
    remounted.unmount()
    act(() => {
      clearAccountLocalStorage()
    })
    const switchedAccount = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-1" channelType="text" throughSeq={9} mentions={[]} viewerUserId="human-other" />
      </QueryClientProvider>,
    )
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["3 hidden messages", "2 hidden messages"])

    // Disabling Hide intermediate bot messages unfolds every chain immediately.
    act(() => {
      setMessageChainFoldEnabled(false, "human-other")
    })
    expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)
    expect(switchedAccount.container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).not.toBeNull()
    switchedAccount.unmount()
  })

  it("omits avatar gutter connectors in continuation cards, protects direct mentions, and fails closed when channel metadata is unloaded", () => {
    const qc = makeQueryClientWithVisibleBots()
    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-cont" channelType="text" throughSeq={9} continuation mentions={[]} viewerUserId="human-gus" />
      </QueryClientProvider>,
    )
    expect(screen.getAllByTestId(tid.messageChainFold)).toHaveLength(2)
    expect(container.querySelectorAll('[data-slot="message-chain-fold-connector"]')).toHaveLength(0)

    const mentionedStep = mocks.messages.find((m) => m.id === "ib2")!
    rerender(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages
          channelId="ch-inbox-chain-mention"
          channelType="text"
          throughSeq={9}
          mentions={[{ id: "mention-ib2", channelId: "ch-inbox-chain-mention", channel: "design-review", serverId: "srv-1", server: "Studio", m: mentionedStep }]}
          viewerUserId="human-gus"
        />
      </QueryClientProvider>,
    )
    expect(container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).not.toBeNull()
    expect(screen.getAllByTestId(tid.messageChainFold)).toHaveLength(1)

    // P0-1 fail-closed: when channels map lacks the channel row, non-owned bots MUST NOT fold.
    mocks.channels = new Map()
    rerender(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-unloaded" channelType="text" throughSeq={9} mentions={[]} viewerUserId="human-gus" />
      </QueryClientProvider>,
    )
    expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)
  })

  it("folds 1-by-1 interleaved replyTo chains with external link embeds and reactions in Inbox cards with single-open accordion", () => {
    const qc = makeQueryClientWithVisibleBots()
    mocks.messages = [
      { id: "ix-a1", type: "chat", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Topic A", createdAt: atSec(0) },
      { id: "ix-b1", type: "chat", seq: 2, authorId: "human-tracy", authorName: "Tracy", content: "Topic B", createdAt: atSec(5) },
      {
        id: "ix-a2", type: "chat", seq: 3, authorId: "bot-alli", authorName: "Alli",
        replyTo: { id: "ix-a1", authorId: "human-gus", authorName: "Gus", text: "Topic A" },
        embeds: [{ title: "PR #2513", url: "https://github.com/alookai/alook/pull/2513" }],
        content: "PR opened", createdAt: atSec(10),
      },
      {
        id: "ix-b2", type: "chat", seq: 4, authorId: "bot-maya", authorName: "Maya",
        replyTo: { id: "ix-b1", authorId: "human-tracy", authorName: "Tracy", text: "Topic B" },
        reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["human-tracy"] }],
        content: "Draft updated", createdAt: atSec(15),
      },
      {
        id: "ix-a3", type: "chat", seq: 5, authorId: "bot-claudette", authorName: "Claudette",
        replyTo: { id: "ix-a2", authorId: "bot-alli", authorName: "Alli", text: "PR opened" },
        content: "CI green", createdAt: atSec(20),
      },
      {
        id: "ix-b3", type: "chat", seq: 6, authorId: "bot-maya", authorName: "Maya",
        replyTo: { id: "ix-b2", authorId: "bot-maya", authorName: "Maya", text: "Draft updated" },
        content: "Captures refreshed", createdAt: atSec(25),
      },
      {
        id: "ix-a4", type: "chat", seq: 7, authorId: "bot-alli", authorName: "Alli",
        replyTo: { id: "ix-a3", authorId: "bot-claudette", authorName: "Claudette", text: "CI green" },
        content: "Topic A done", createdAt: atSec(30),
      },
      {
        id: "ix-b4", type: "chat", seq: 8, authorId: "bot-maya", authorName: "Maya",
        replyTo: { id: "ix-b3", authorId: "bot-maya", authorName: "Maya", text: "Captures refreshed" },
        content: "Topic B done", createdAt: atSec(35),
      },
    ]
    const { container } = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-1" channelType="text" throughSeq={8} mentions={[]} viewerUserId="human-gus" />
      </QueryClientProvider>,
    )
    const buttons = screen.getAllByTestId(tid.messageChainFold)
    expect(buttons.map((b) => b.textContent)).toEqual(["2 hidden messages", "2 hidden messages"])
    expect(container.querySelector('[data-inbox-message-key="msg:id:ix-a2"]')).toBeNull()
    expect(container.querySelector('[data-inbox-message-key="msg:id:ix-b2"]')).toBeNull()

    fireEvent.click(buttons[0]!)
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["Hide 2 messages", "2 hidden messages"])
    expect(container.querySelector('[data-inbox-message-key="msg:id:ix-a2"]')).not.toBeNull()

    fireEvent.click(screen.getAllByTestId(tid.messageChainFold)[1]!)
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["2 hidden messages", "Hide 2 messages"])
    expect(container.querySelector('[data-inbox-message-key="msg:id:ix-a2"]')).toBeNull()
    expect(container.querySelector('[data-inbox-message-key="msg:id:ix-b2"]')).not.toBeNull()
  })
})
