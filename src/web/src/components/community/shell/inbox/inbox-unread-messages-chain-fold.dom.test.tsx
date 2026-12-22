import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import {
  setMessageChainFoldEnabled,
  syncMessageChainFoldFromStorage,
} from "@/lib/community/messages/message-chain-fold-preference"
import { tid } from "@/lib/community/testids"
import type { Msg } from "@/lib/community/models/message"
import { InboxUnreadMessages } from "./inbox-unread-messages"

const mocks = vi.hoisted(() => ({
  messages: [] as Msg[],
  profiles: new Map<string, { id: string; name: string; kind: "human" | "bot" }>(),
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
    useChannelsByIds: () => new Map(),
    useCanonicalMessagesById: () => new Map(),
  }
})

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function makeInterleavedInboxMessages(): Msg[] {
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

beforeEach(() => {
  window.localStorage.clear()
  syncMessageChainFoldFromStorage(null, null)
  mocks.messages = makeInterleavedInboxMessages()
  mocks.profiles = new Map([
    ["human-gus", { id: "human-gus", name: "Gus", kind: "human" }],
    ["human-tracy", { id: "human-tracy", name: "Tracy", kind: "human" }],
    ["bot-alli", { id: "bot-alli", name: "Alli", kind: "bot" }],
    ["bot-claudette", { id: "bot-claudette", name: "Claudette", kind: "bot" }],
    ["bot-maya", { id: "bot-maya", name: "Maya", kind: "bot" }],
  ])
})

afterEach(() => {
  window.localStorage.clear()
  syncMessageChainFoldFromStorage(null, null)
})

describe("InboxUnreadMessages message-chain folding", () => {
  it("folds concurrent bot chains with 32px avatar alignment, isolates card clicks, remembers state per channel, and honors the Appearance toggle", () => {
    const onCardClick = vi.fn()
    const onOpenReplyTarget = vi.fn()
    const { container, unmount } = render(
      <div onClick={onCardClick}>
        <InboxUnreadMessages
          channelId="ch-inbox-chain-1"
          channelType="text"
          throughSeq={9}
          mentions={[]}
          viewerUserId="human-gus"
          onOpenReplyTarget={onOpenReplyTarget}
        />
      </div>,
    )

    // Both concurrent interleaved chains start collapsed with 32px avatar connector geometry (left: 15px).
    const foldButtons = screen.getAllByTestId(tid.messageChainFold)
    expect(foldButtons).toHaveLength(2)
    expect(foldButtons.map((button) => button.textContent)).toEqual([
      "3 hidden messages",
      "2 hidden messages",
    ])
    const connectors = container.querySelectorAll<HTMLElement>('[data-slot="message-chain-fold-connector"]')
    expect(connectors).toHaveLength(2)
    expect(connectors[0]?.style.left).toBe("15px")
    expect(connectors[0]?.style.borderTopLeftRadius).toBe("18px 20px")

    // Clicking the fold pill expands ONLY Topic A and stops propagation so the outer card click never fires.
    fireEvent.click(foldButtons[0]!)
    expect(onCardClick).not.toHaveBeenCalled()
    expect(screen.getAllByTestId(tid.messageChainFold).map((button) => button.textContent)).toEqual([
      "Hide 3 messages",
      "2 hidden messages",
    ])
    expect(container.querySelectorAll('[data-slot="message-chain-rail"]')).toHaveLength(3)
    expect(container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).not.toBeNull()
    expect(container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).toBeNull()

    // Clicking the root reply quote header jumps to the root message without triggering the outer card click.
    const quotes = container.querySelectorAll<HTMLButtonElement>('[data-slot="message-chain-reply-quote"]')
    fireEvent.click(quotes[0]!)
    expect(onOpenReplyTarget).toHaveBeenCalledWith("ia1")
    expect(onCardClick).not.toHaveBeenCalled()

    // Unmounting and remounting the same channel remembers Topic A's expanded state.
    unmount()
    const remounted = render(
      <InboxUnreadMessages
        channelId="ch-inbox-chain-1"
        channelType="text"
        throughSeq={9}
        mentions={[]}
        viewerUserId="human-gus"
      />,
    )
    expect(screen.getAllByTestId(tid.messageChainFold).map((button) => button.textContent)).toEqual([
      "Hide 3 messages",
      "2 hidden messages",
    ])

    // Strict single-open accordion inside Inbox card: opening Topic B automatically collapses Topic A.
    fireEvent.click(screen.getAllByTestId(tid.messageChainFold)[1]!)
    expect(screen.getAllByTestId(tid.messageChainFold).map((button) => button.textContent)).toEqual([
      "3 hidden messages",
      "Hide 2 messages",
    ])
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).toBeNull()
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).not.toBeNull()

    // Re-collapsing Topic B clears remembered state cleanly.
    fireEvent.click(screen.getAllByTestId(tid.messageChainFold)[1]!)
    expect(screen.getAllByTestId(tid.messageChainFold).map((button) => button.textContent)).toEqual([
      "3 hidden messages",
      "2 hidden messages",
    ])

    // Disabling Collapse bot updates unfolds every chain immediately with zero fold rows.
    act(() => {
      setMessageChainFoldEnabled(false, "human-gus")
    })
    expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).not.toBeNull()
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).not.toBeNull()
    remounted.unmount()
  })

  it("omits avatar gutter connectors in continuation cards and never folds direct mentions", () => {
    const { container, rerender } = render(
      <InboxUnreadMessages
        channelId="ch-inbox-chain-cont"
        channelType="dm"
        throughSeq={9}
        continuation
        mentions={[]}
        viewerUserId="human-gus"
      />,
    )

    expect(screen.getAllByTestId(tid.messageChainFold)).toHaveLength(2)
    expect(container.querySelectorAll('[data-slot="message-chain-fold-connector"]')).toHaveLength(0)

    // Protect a middle Bot step when it directly mentions the viewer.
    const mentionedStep = mocks.messages.find((message) => message.id === "ib2")!
    rerender(
      <InboxUnreadMessages
        channelId="ch-inbox-chain-mention"
        channelType="text"
        throughSeq={9}
        mentions={[
          {
            id: "mention-ib2",
            channelId: "ch-inbox-chain-mention",
            channel: "design-review",
            serverId: "srv-1",
            server: "Studio",
            m: mentionedStep,
          },
        ]}
        viewerUserId="human-gus"
      />,
    )
    // Topic B had only 2 middle steps (ib2, ib3); protecting ib2 leaves < 2 foldable steps so ib2 stays visible.
    expect(container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).not.toBeNull()
    expect(screen.getAllByTestId(tid.messageChainFold)).toHaveLength(1)
  })
})
