import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { preloadMessageRichBlocks } from "@/components/community/messages/message-rich-blocks-lazy"
import { tid } from "@/lib/community/testids"
import type { Msg } from "@/lib/community/models/message"
import { InboxUnreadMessages } from "./inbox-unread-messages"

beforeAll(async () => {
  await preloadMessageRichBlocks()
})

const VIEWER_ID = "viewer-1"

const mocks = vi.hoisted(() => ({
  messages: [] as Msg[],
  accessAllowed: true,
  profiles: new Map<string, { id: string; name: string; kind: "human" | "bot" }>(),
  channels: new Map<string, { id: string; serverId: string | null; type: "text" | "dm" }>(),
}))

vi.mock("@/hooks/community/use-inbox-channel-messages", () => ({
  useInboxChannelMessages: () => ({
    messages: mocks.messages,
    loading: false,
    failed: false,
    empty: mocks.messages.length === 0,
    accessAllowed: mocks.accessAllowed,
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
  }
})

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function makeInboxTopicBursts(): Msg[] {
  return [
    { id: "ia1", type: "chat", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Fix export overflow", createdAt: atSec(0) },
    { id: "ib1", type: "chat", seq: 2, authorId: "member-d", authorName: "Taylor", content: "Refresh release screenshots", createdAt: atSec(5) },
    { id: "ia2", type: "chat", seq: 3, authorId: "member-a", authorName: "Alex", replyTo: { id: "ia1", authorId: VIEWER_ID, authorName: "Viewer", text: "Fix export overflow" }, content: "Checked export-sheet", createdAt: atSec(15) },
    { id: "ia3", type: "chat", seq: 4, authorId: "member-b", authorName: "Sam", replyTo: { id: "ia2", authorId: "member-a", authorName: "Alex", text: "Checked export-sheet" }, content: "Switched footer layout", createdAt: atSec(25) },
    { id: "ia4", type: "chat", seq: 5, authorId: "member-b", authorName: "Sam", replyTo: { id: "ia3", authorId: "member-b", authorName: "Sam", text: "Switched footer layout" }, content: "Verified dark mode contrast", createdAt: atSec(35) },
    { id: "ia5", type: "chat", seq: 6, authorId: "member-a", authorName: "Alex", replyTo: { id: "ia4", authorId: "member-b", authorName: "Sam", text: "Verified dark mode contrast" }, content: "Export overflow fixed", createdAt: atSec(45) },
    { id: "ib2", type: "chat", seq: 7, authorId: "member-c", authorName: "Maya", replyTo: { id: "ib1", authorId: "member-d", authorName: "Taylor", text: "Refresh release screenshots" }, content: "Audited release draft", createdAt: atSec(50) },
    { id: "ib3", type: "chat", seq: 8, authorId: "member-d", authorName: "Taylor", replyTo: { id: "ib2", authorId: "member-c", authorName: "Maya", text: "Audited release draft" }, content: "Captured fresh 390px previews", createdAt: atSec(55) },
    { id: "ib4", type: "chat", seq: 9, authorId: "member-c", authorName: "Maya", replyTo: { id: "ib3", authorId: "member-d", authorName: "Taylor", text: "Captured fresh 390px previews" }, content: "Release notes ready", createdAt: atSec(60) },
  ]
}

beforeEach(() => {
  window.localStorage.clear()
  clearAccountLocalStorage()
  mocks.accessAllowed = true
  mocks.messages = makeInboxTopicBursts()
  mocks.profiles = new Map([
    [VIEWER_ID, { id: VIEWER_ID, name: "Viewer", kind: "human" }],
    ["member-d", { id: "member-d", name: "Taylor", kind: "human" }],
    ["member-a", { id: "member-a", name: "Alex", kind: "bot" }],
    ["member-b", { id: "member-b", name: "Sam", kind: "bot" }],
    ["member-c", { id: "member-c", name: "Maya", kind: "bot" }],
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
})

describe("InboxUnreadMessages viewer-centric reply-chain folding", () => {
  it("folds mixed replyTo chains always-on with 32px alignment, single-open accordion, no Turn off button, click isolation, and account-switch reset", () => {
    const qc = new QueryClient()
    const registry = createCommunityDbRegistry(qc, VIEWER_ID)
    const openUserSettings = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ openUserSettings })
    const onCardClick = vi.fn()
    const onOpenReplyTarget = vi.fn()

    const { container, unmount } = render(
      <QueryClientProvider client={qc}>
        <CommunityDbProvider registry={registry}>
          <div onClick={onCardClick}>
            <InboxUnreadMessages
              channelId="ch-inbox-chain-1"
              channelType="text"
              throughSeq={9}
              mentions={[]}
              viewerUserId={VIEWER_ID}
              onOpenReplyTarget={onOpenReplyTarget}
            />
          </div>
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    const foldButtons = screen.getAllByTestId(tid.messageChainFold)
    expect(foldButtons.map((b) => b.textContent)).toEqual(["3 hidden messages", "2 hidden messages"])
    const connectors = container.querySelectorAll<HTMLElement>('[data-slot="message-chain-fold-connector"]')
    expect(connectors[0]?.style.left).toBe("15px")
    expect(connectors[0]?.style.borderTopLeftRadius).toBe("18px 20px")
    // Collapsed rows never show Turn off.
    expect(container.querySelector('[data-slot="message-chain-fold-turn-off"]')).toBeNull()

    // Clicking Topic A expands ONLY Topic A without triggering outer card click.
    fireEvent.click(foldButtons[0]!)
    expect(onCardClick).not.toHaveBeenCalled()
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["Hide 3 messages", "2 hidden messages"])
    expect(container.querySelectorAll('[data-slot="message-chain-rail"]')).toHaveLength(3)
    expect(container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).not.toBeNull()
    expect(container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).toBeNull()

    // Expanded rows never render a dead Turn off button even when shell handlers are registered.
    expect(container.querySelector('[data-slot="message-chain-fold-turn-off"]')).toBeNull()
    expect(openUserSettings).not.toHaveBeenCalled()

    // Clicking root quote header jumps to root without triggering outer card click.
    fireEvent.click(container.querySelectorAll<HTMLButtonElement>('[data-slot="message-chain-reply-quote"]')[0]!)
    expect(onOpenReplyTarget).toHaveBeenCalledWith("ia1")
    expect(onCardClick).not.toHaveBeenCalled()

    // Remounting same channel remembers Topic A's expanded state.
    unmount()
    const remounted = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-1" channelType="text" throughSeq={9} mentions={[]} viewerUserId={VIEWER_ID} />
      </QueryClientProvider>,
    )
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["Hide 3 messages", "2 hidden messages"])
    // Without a registered shell handler, expanded Turn off is omitted cleanly.
    expect(remounted.container.querySelector('[data-slot="message-chain-fold-turn-off"]')).toBeNull()

    // Strict single-open accordion: opening Topic B collapses Topic A.
    fireEvent.click(screen.getAllByTestId(tid.messageChainFold)[1]!)
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["3 hidden messages", "Hide 2 messages"])
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ia2"]')).toBeNull()
    expect(remounted.container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).not.toBeNull()

    // Account switch clears remembered fold state and scrubs legacy messageChainFold keys.
    remounted.unmount()
    window.localStorage.setItem("community:messageChainFold:viewer-2", "0")
    act(() => {
      clearAccountLocalStorage()
    })
    expect(window.localStorage.getItem("community:messageChainFold:viewer-2")).toBeNull()

    // Even if a legacy opt-out key exists in localStorage, folding stays always-on.
    window.localStorage.setItem("community:messageChainFold:viewer-2", "0")
    const switchedAccount = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-1" channelType="text" throughSeq={9} mentions={[]} viewerUserId="viewer-2" />
      </QueryClientProvider>,
    )
    expect(screen.getAllByTestId(tid.messageChainFold).map((b) => b.textContent)).toEqual(["3 hidden messages", "2 hidden messages"])
    switchedAccount.unmount()
  })

  it("omits avatar gutter connectors in continuation cards, protects direct mentions, keeps plain streaks unfolded, and fails closed without viewerUserId", () => {
    const qc = new QueryClient()
    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-cont" channelType="text" throughSeq={9} continuation mentions={[]} viewerUserId={VIEWER_ID} />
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
          viewerUserId={VIEWER_ID}
        />
      </QueryClientProvider>,
    )
    expect(container.querySelector('[data-inbox-message-key="msg:id:ib2"]')).not.toBeNull()
    expect(screen.getAllByTestId(tid.messageChainFold)).toHaveLength(1)

    // Missing viewerUserId fails closed.
    rerender(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-chain-1" channelType="text" throughSeq={9} mentions={[]} />
      </QueryClientProvider>,
    )
    expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)

    // Plain non-replyTo messages never fold.
    mocks.messages = [
      { id: "p1", type: "chat", seq: 1, authorId: "member-a", authorName: "Alex", content: "Plain 1", createdAt: atSec(0) },
      { id: "p2", type: "chat", seq: 2, authorId: "member-b", authorName: "Sam", content: "Plain 2", createdAt: atSec(10) },
      { id: "p3", type: "chat", seq: 3, authorId: "member-c", authorName: "Maya", content: "Plain 3", createdAt: atSec(20) },
      { id: "p4", type: "chat", seq: 4, authorId: "member-a", authorName: "Alex", content: "Plain 4", createdAt: atSec(30) },
    ]
    rerender(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages channelId="ch-inbox-plain" channelType="text" throughSeq={4} mentions={[]} viewerUserId={VIEWER_ID} />
      </QueryClientProvider>,
    )
    expect(screen.queryAllByTestId(tid.messageChainFold)).toHaveLength(0)
  })

  it("surfaces folded image and file attachments in Inbox unread cards and forwards preview callbacks", () => {
    const qc = new QueryClient()
    const onPreviewImage = vi.fn()
    const onPreviewAttachment = vi.fn()
    const fileAtt = {
      kind: "file" as const,
      id: "inbox-f-1",
      name: "inbox-notes.md",
      url: "/files/inbox-notes.md",
      size: "8 KB",
      contentType: "text/markdown",
    }
    mocks.messages = [
      {
        id: "if-0", type: "chat", seq: 1, authorId: VIEWER_ID, authorName: "Viewer",
        content: "Share inbox QA artifacts", createdAt: atSec(0),
      },
      {
        id: "if-1", type: "chat", seq: 2, authorId: "member-a", authorName: "Alex",
        replyTo: { id: "if-0", authorId: VIEWER_ID, authorName: "Viewer", text: "Share inbox QA artifacts" },
        content: "Uploaded capture",
        attachments: [{ kind: "image", id: "inbox-i-1", name: "cap.webp", url: "/cap.webp", width: 800, height: 600 }],
        createdAt: atSec(10),
      },
      {
        id: "if-2", type: "chat", seq: 3, authorId: "member-b", authorName: "Sam",
        replyTo: { id: "if-1", authorId: "member-a", authorName: "Alex", text: "Uploaded capture" },
        content: "Uploaded notes",
        attachments: [fileAtt],
        createdAt: atSec(20),
      },
      {
        id: "if-3", type: "chat", seq: 4, authorId: "member-a", authorName: "Alex",
        replyTo: { id: "if-2", authorId: "member-b", authorName: "Sam", text: "Uploaded notes" },
        content: "Ready for review", createdAt: atSec(30),
      },
    ]

    const view = renderCommunity(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages
          channelId="ch-inbox-folded-attachments"
          channelType="text"
          throughSeq={4}
          mentions={[]}
          viewerUserId={VIEWER_ID}
          onPreviewImage={onPreviewImage}
          onPreviewAttachment={onPreviewAttachment}
        />
      </QueryClientProvider>,
    )

    expect(view.container.querySelector('[data-slot="message-chain-fold-attachments"]')).not.toBeNull()
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('button[aria-label="Open cap.webp"]')!)
    expect(onPreviewImage).toHaveBeenCalledWith(expect.objectContaining({
      key: "if-1:0",
      originalUrl: "/cap.webp",
      name: "cap.webp",
    }))
    fireEvent.click(screen.getByTestId(tid.attachmentCard("inbox-notes.md")))
    expect(onPreviewAttachment).toHaveBeenCalledWith(fileAtt)
    expect(screen.getByTestId(tid.messageChainFold)).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(screen.getByTestId(tid.messageChainFold))
    expect(view.container.querySelector('[data-slot="message-chain-fold-attachments"]')).toBeNull()
    view.unmount()
  })

  it("renders unavailable and empty unread message states", () => {
    const qc = new QueryClient()
    mocks.accessAllowed = false
    const unavailable = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages
          channelId="ch-inbox-chain-1"
          channelType="text"
          throughSeq={1}
          mentions={[]}
          viewerUserId={VIEWER_ID}
        />
      </QueryClientProvider>,
    )
    expect(unavailable.getByText("This conversation is unavailable")).toBeTruthy()
    unavailable.unmount()

    mocks.accessAllowed = true
    mocks.messages = []
    const empty = render(
      <QueryClientProvider client={qc}>
        <InboxUnreadMessages
          channelId="ch-inbox-chain-1"
          channelType="text"
          throughSeq={1}
          mentions={[]}
          viewerUserId={VIEWER_ID}
        />
      </QueryClientProvider>,
    )
    expect(empty.getByText("No unread messages")).toBeTruthy()
    empty.unmount()
  })

  it("forwards message seq on InboxUnreadMessages decision card submit and quick reply", async () => {
    const prevMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes("hover: hover"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList) as typeof window.matchMedia
    const qc = new QueryClient()
    const onSubmitDecisionCard = vi.fn(async () => ({ replyToId: "m_dc_u" }))
    const onReplyMessage = vi.fn()
    mocks.accessAllowed = true
    mocks.messages = [
      {
        id: "m_dc_u",
        type: "question",
        seq: 9,
        authorId: "bot-a",
        authorName: "BotA",
        content: "Approve?",
        createdAt: atSec(0),
        decisionCard: {
          kind: "decision_card",
          version: 1,
          summary: "Approve?",
          assignees: [],
          respondedUserIds: [],
          questions: [{
            id: "q1",
            header: "Check",
            question: "Proceed?",
            multiSelect: false,
            allowOther: false,
            options: [{ id: "yes", label: "Yes", recommended: true }, { id: "no", label: "No" }],
          }],
        },
      },
    ]
    try {
      const view = renderCommunity(
        <QueryClientProvider client={qc}>
          <InboxUnreadMessages
            channelId="ch-inbox-seq"
            channelType="text"
            throughSeq={9}
            mentions={[]}
            viewerUserId={VIEWER_ID}
            onSubmitDecisionCard={onSubmitDecisionCard}
            onReplyMessage={onReplyMessage}
          />
        </QueryClientProvider>,
      )
      fireEvent.click(view.getByText("Yes"))
      fireEvent.click(view.getByRole("button", { name: "Send answer" }))
      await vi.waitFor(() => expect(onSubmitDecisionCard).toHaveBeenCalledTimes(1))
      expect(onSubmitDecisionCard).toHaveBeenCalledWith(
        "ch-inbox-seq",
        "m_dc_u",
        "Approve?: Yes",
        expect.any(String),
        9,
      )
      const msgRow = view.container.querySelector<HTMLElement>("[data-message-context-menu]")!
      fireEvent.pointerEnter(msgRow, { pointerType: "mouse" })
      fireEvent.click(await view.findByRole("button", { name: "Reply" }))
      expect(onReplyMessage).toHaveBeenCalledWith(expect.objectContaining({
        id: "m_dc_u",
        seq: 9,
      }))
      view.unmount()
    } finally {
      window.matchMedia = prevMatchMedia
    }
  })
})
