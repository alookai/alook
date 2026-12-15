import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import React, { useState } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { TiptapEditorHTMLElement } from "@tiptap/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { ingestAttentionSnapshot } from "@/lib/community-db/sync"
import { useInboxAttention } from "@/hooks/community/use-inbox"
import { tid } from "@/lib/community/testids"
import {
  channelResourceFixture,
  fullResourceBundleFixture,
  serverResourceFixture,
} from "@/test/community-resource-fixtures"
import { InboxPopover, type InboxTab } from "./community-inbox-popover"
import { InboxUnreadCardDeck } from "./inbox-unread-card-deck"

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  {
    clientX,
    clientY,
    pointerId = 1,
    pointerType = "touch",
  }: { clientX: number; clientY: number; pointerId?: number; pointerType?: string },
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
    isPrimary: { value: true },
    clientX: { value: clientX },
    clientY: { value: clientY },
  })
  fireEvent(target, event)
}

const ITEMS = [
  { id: "c1", label: "general" },
  { id: "c2", label: "design-review" },
  { id: "c3", label: "coffee-map" },
  { id: "c4", label: "alerts" },
]

describe("InboxUnreadCardDeck", () => {
  it("switches cards on horizontal touch swipe and ignores vertical scrolling", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS}
        getKey={(item) => item.id}
        activeIndex={1}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item, meta) => (
          <article data-testid={`card-${item.id}`} data-preview-only={String(meta.isPreviewOnly)}>
            {item.label}
          </article>
        )}
      />,
    )
    const activeCard = view.getByTestId("card-c2")

    // Vertical scroll gesture should not navigate
    dispatchPointer(activeCard, "pointerdown", { clientX: 200, clientY: 200 })
    dispatchPointer(activeCard, "pointermove", { clientX: 212, clientY: 290 })
    dispatchPointer(activeCard, "pointerup", { clientX: 212, clientY: 290 })
    expect(onActiveIndexChange).not.toHaveBeenCalled()

    // Swipe left -> next card (index 2)
    dispatchPointer(activeCard, "pointerdown", { clientX: 240, clientY: 200, pointerId: 2 })
    dispatchPointer(activeCard, "pointermove", { clientX: 130, clientY: 204, pointerId: 2 })
    dispatchPointer(activeCard, "pointerup", { clientX: 130, clientY: 204, pointerId: 2 })
    expect(onActiveIndexChange).toHaveBeenCalledWith(2)

    // Swipe right -> prev card (index 0)
    onActiveIndexChange.mockClear()
    dispatchPointer(activeCard, "pointerdown", { clientX: 100, clientY: 200, pointerId: 3 })
    dispatchPointer(activeCard, "pointermove", { clientX: 210, clientY: 202, pointerId: 3 })
    dispatchPointer(activeCard, "pointerup", { clientX: 210, clientY: 202, pointerId: 3 })
    expect(onActiveIndexChange).toHaveBeenCalledWith(0)
  })

  it("ignores left-edge back swipes, form inputs, and mouse drags", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS}
        getKey={(item) => item.id}
        activeIndex={1}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item) => (
          <div data-testid={`pane-${item.id}`}>
            <input data-testid={`reply-${item.id}`} />
          </div>
        )}
      />,
    )
    const pane = view.getByTestId("pane-c2")
    const input = view.getByTestId("reply-c2")

    // Left edge guard
    dispatchPointer(pane, "pointerdown", { clientX: 12, clientY: 200, pointerId: 1 })
    dispatchPointer(pane, "pointermove", { clientX: 140, clientY: 202, pointerId: 1 })
    dispatchPointer(pane, "pointerup", { clientX: 140, clientY: 202, pointerId: 1 })
    expect(onActiveIndexChange).not.toHaveBeenCalled()

    // Input exclusion
    dispatchPointer(input, "pointerdown", { clientX: 240, clientY: 200, pointerId: 2 })
    dispatchPointer(input, "pointermove", { clientX: 120, clientY: 202, pointerId: 2 })
    dispatchPointer(input, "pointerup", { clientX: 120, clientY: 202, pointerId: 2 })
    expect(onActiveIndexChange).not.toHaveBeenCalled()

    // Mouse drag exclusion (preserve text selection)
    dispatchPointer(pane, "pointerdown", { clientX: 240, clientY: 200, pointerId: 3, pointerType: "mouse" })
    dispatchPointer(pane, "pointermove", { clientX: 120, clientY: 202, pointerId: 3, pointerType: "mouse" })
    dispatchPointer(pane, "pointerup", { clientX: 120, clientY: 202, pointerId: 3, pointerType: "mouse" })
    expect(onActiveIndexChange).not.toHaveBeenCalled()
  })

  it("supports ArrowLeft/ArrowRight navigation outside inputs and marks slot +2 preview-only", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS}
        getKey={(item) => item.id}
        activeIndex={1}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item, meta) => (
          <div data-testid={`card-${item.id}`} data-preview-only={String(meta.isPreviewOnly)}>
            <input data-testid={`input-${item.id}`} />
          </div>
        )}
      />,
    )

    // Slots -1 (c1), 0 (c2), +1 (c3) are full; +2 (c4) is preview-only
    expect(view.getByTestId("card-c1")).toHaveAttribute("data-preview-only", "false")
    expect(view.getByTestId("card-c2")).toHaveAttribute("data-preview-only", "false")
    expect(view.getByTestId("card-c3")).toHaveAttribute("data-preview-only", "false")
    expect(view.getByTestId("card-c4")).toHaveAttribute("data-preview-only", "true")

    fireEvent.keyDown(view.getByTestId("card-c2"), { key: "ArrowRight" })
    expect(onActiveIndexChange).toHaveBeenCalledWith(2)

    onActiveIndexChange.mockClear()
    fireEvent.keyDown(view.getByTestId("card-c2"), { key: "ArrowLeft" })
    expect(onActiveIndexChange).toHaveBeenCalledWith(0)

    // Ignored inside text inputs
    onActiveIndexChange.mockClear()
    fireEvent.keyDown(view.getByTestId("input-c2"), { key: "ArrowRight" })
    expect(onActiveIndexChange).not.toHaveBeenCalled()
  })

  it("caps bottom dot indicator at 7 sliding dots and supports pointer scrubbing across 15 cards", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ id: `ch-${i}`, label: `channel-${i}` }))
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={many}
        getKey={(item) => item.id}
        activeIndex={7}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item) => <div data-testid={`card-${item.id}`}>{item.label}</div>}
      />,
    )

    const dotsHost = view.getByTestId("community-inbox-deck-dots")
    const dots = dotsHost.querySelectorAll("button")
    expect(dots).toHaveLength(7)
    expect(dotsHost).toHaveAttribute("aria-label", "Unread card 8 of 15")

    const pill = dots[0]!.parentElement!
    pill.getBoundingClientRect = () => ({
      left: 100,
      right: 200,
      width: 100,
      top: 0,
      bottom: 20,
      height: 20,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    })

    dispatchPointer(pill, "pointerdown", { clientX: 150, clientY: 10, pointerId: 10 })
    dispatchPointer(pill, "pointermove", { clientX: 195, clientY: 10, pointerId: 10 })
    expect(onActiveIndexChange).toHaveBeenCalledWith(13)
    dispatchPointer(pill, "pointermove", { clientX: 100, clientY: 10, pointerId: 10 })
    expect(onActiveIndexChange).toHaveBeenCalledWith(0)
    dispatchPointer(pill, "pointerup", { clientX: 100, clientY: 10, pointerId: 10 })
  })

  it("cancels native touchmove on horizontal swipe to prevent vertical scroll jitter while preserving vertical scroll", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS}
        getKey={(item) => item.id}
        activeIndex={1}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
      />,
    )
    const viewport = view.getByTestId("community-inbox-unread-deck").querySelector('[data-deck-phase]')!

    const fireTouch = (type: "touchstart" | "touchmove" | "touchend", clientX: number, clientY: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, "touches", {
        value: type === "touchend" ? [] : [{ clientX, clientY }],
      })
      viewport.dispatchEvent(event)
      return event
    }

    // Horizontal swipe -> preventDefault called so Inbox doesn't bounce vertically
    fireTouch("touchstart", 200, 200)
    const horizMove = fireTouch("touchmove", 180, 204)
    expect(horizMove.defaultPrevented).toBe(true)
    fireTouch("touchend", 180, 204)

    // Vertical scroll -> preventDefault NOT called so inner messages scroll natively
    fireTouch("touchstart", 200, 200)
    const vertMove = fireTouch("touchmove", 202, 240)
    expect(vertMove.defaultPrevented).toBe(false)
    fireTouch("touchend", 202, 240)
  })

  it("isolates card swipes from outer drawer swipe-down and tracks drag direction for non-overlapping z-index stacking", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS}
        getKey={(item) => item.id}
        activeIndex={2}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
      />,
    )
    const deck = view.getByTestId("community-inbox-unread-deck")
    expect(deck).toHaveAttribute("data-base-ui-swipe-ignore", "x")

    const viewport = deck.querySelector<HTMLElement>("[data-deck-phase]")!
    // Dragging right sets data-deck-dir="prev" so slot -1 stacks cleanly above slot +1
    dispatchPointer(viewport, "pointerdown", { clientX: 120, clientY: 200, pointerId: 21 })
    dispatchPointer(viewport, "pointermove", { clientX: 200, clientY: 202, pointerId: 21 })
    expect(viewport).toHaveAttribute("data-deck-dir", "prev")
    dispatchPointer(viewport, "pointermove", { clientX: 60, clientY: 202, pointerId: 21 })
    expect(viewport).toHaveAttribute("data-deck-dir", "next")
    dispatchPointer(viewport, "pointercancel", { clientX: 60, clientY: 202, pointerId: 21 })
    expect(viewport).not.toHaveAttribute("data-deck-dir")
  })

  it("ignores bubbling lostpointercapture from child elements during horizontal card swipe", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS}
        getKey={(item) => item.id}
        activeIndex={1}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
      />,
    )
    const deck = view.getByTestId("community-inbox-unread-deck")
    const viewport = deck.querySelector<HTMLElement>("[data-deck-phase]")!
    const activeCard = view.getByTestId("card-c2")

    dispatchPointer(activeCard, "pointerdown", { clientX: 240, clientY: 200, pointerId: 33 })
    dispatchPointer(activeCard, "pointermove", { clientX: 160, clientY: 202, pointerId: 33 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging")
    // iOS WebKit fires implicit lostpointercapture on child targets during touch swipes.
    const lost = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(lost, "pointerId", { value: 33 })
    act(() => {
      activeCard.dispatchEvent(lost)
    })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging")
    dispatchPointer(activeCard, "pointerup", { clientX: 90, clientY: 202, pointerId: 33 })
    expect(onActiveIndexChange).toHaveBeenCalledWith(2)
  })

  it("keeps mounted card slot DOM nodes in place when sibling cards reorder ahead of the active card", () => {
    const onActiveIndexChange = vi.fn()
    const renderDeck = (items: typeof ITEMS, activeIndex: number) => (
      <InboxUnreadCardDeck
        items={items}
        getKey={(item) => item.id}
        activeIndex={activeIndex}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item) => (
          <article data-testid={`card-${item.id}`}>
            <input data-testid={`input-${item.id}`} />
          </article>
        )}
      />
    )

    const initial = [ITEMS[0]!, ITEMS[1]!, ITEMS[2]!]
    const view = render(renderDeck(initial, 0))
    const activeSlot = view.getByTestId("card-c1").closest("[data-deck-slot]")!
    const viewport = activeSlot.parentElement!
    const activeInput = view.getByTestId("input-c1") as HTMLInputElement
    activeInput.value = "draft reply"
    activeInput.focus()

    let activeSlotDetachCount = 0
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const removed of record.removedNodes) {
          if (removed === activeSlot) activeSlotDetachCount += 1
        }
      }
    })
    observer.observe(viewport, { childList: true })

    try {
      // c2 receives a newer unread and jumps ahead of c1 -> [c2, c1, c3], activeIndex moves 0 -> 1.
      view.rerender(renderDeck([ITEMS[1]!, ITEMS[0]!, ITEMS[2]!], 1))
      expect(view.getByTestId("card-c1").closest("[data-deck-slot]")).toBe(activeSlot)
      expect(activeSlot).toHaveAttribute("data-deck-slot", "0")
      expect(view.getByTestId("card-c2").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-1")
      expect(view.getByTestId("card-c3").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "1")
      expect(activeSlotDetachCount).toBe(0)
      expect(document.activeElement).toBe(activeInput)
      expect(activeInput.value).toBe("draft reply")

      // c3 also receives a newer unread and jumps ahead of both -> [c3, c2, c1], activeIndex moves 1 -> 2.
      view.rerender(renderDeck([ITEMS[2]!, ITEMS[1]!, ITEMS[0]!], 2))
      expect(activeSlot).toHaveAttribute("data-deck-slot", "0")
      expect(view.getByTestId("card-c2").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-1")
      expect(view.getByTestId("card-c3").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-2")
      expect(activeSlotDetachCount).toBe(0)
      expect(document.activeElement).toBe(activeInput)
      expect(activeInput.value).toBe("draft reply")
    } finally {
      observer.disconnect()
    }
  })
})

function liveAttentionSnapshot(
  channels: Array<{ id: string; name: string; lastMessageAt: string; seq: number; unreadCount: number }>,
) {
  const server = serverResourceFixture({
    id: "server-1",
    name: "Alook",
    discriminator: "5620",
    ownerId: "viewer",
  })
  const channelResources = channels.map((channel) =>
    channelResourceFixture({
      id: channel.id,
      serverId: "server-1",
      name: channel.name,
      type: "text",
      lastMessageAt: channel.lastMessageAt,
    }),
  )
  return {
    scopes: channels.map((channel) => ({
      scopeId: channel.id,
      channelId: channel.id,
      serverId: "server-1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: channel.seq,
      lastAttentionSeq: null,
      attentionCount: 0,
      unreadCount: channel.unreadCount,
    })),
    items: [],
    limit: 100,
    truncated: false,
    resources: fullResourceBundleFixture("viewer", [server], channelResources),
    included: {
      servers: [],
      channels: channels.map((channel) => ({
        id: channel.id,
        serverId: "server-1",
        name: channel.name,
        type: "text" as const,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: null,
        archived: false,
        lastMessageAt: channel.lastMessageAt,
      })),
      dms: [],
      profiles: [],
      messages: [],
    },
  }
}

describe("Inbox Unreads live reply stability", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it("preserves draft, focus, and slot DOM node across reordered unreads, new unreads, tab switches, and clears draft on send", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const registry = createCommunityDbRegistry(queryClient, "viewer")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    registry.runtime.ws.actions.reset()
    registry.runtime.ws.actions.activateProfileAccount("viewer")

    const onReplyChannel = vi.fn().mockResolvedValue(undefined)
    let setTabRef: ((tab: InboxTab) => void) | null = null

    function Harness() {
      const attention = useInboxAttention()
      const [tab, setTab] = useState<InboxTab>("unreads")
      setTabRef = setTab
      return (
        <InboxPopover
          unreads={attention.servers}
          unreadDms={attention.dms}
          mentions={attention.mentions}
          todos={attention.todos}
          marked={[]}
          hasProjectedUnreads={attention.hasUnread}
          hasProjectedMentions={attention.hasMention}
          activeTab={tab}
          onActiveTabChange={setTab}
          onReplyChannel={onReplyChannel}
        />
      )
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <Harness />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    try {
      act(() => {
        ingestAttentionSnapshot(registry, liveAttentionSnapshot([
          { id: "ch_a", name: "alpha", lastMessageAt: "2026-12-05T05:00:00.000Z", seq: 4, unreadCount: 1 },
          { id: "ch_b", name: "beta", lastMessageAt: "2026-12-05T04:59:00.000Z", seq: 2, unreadCount: 1 },
        ]))
      })

      const editable = await waitFor(() => {
        const wrapper = view.getByTestId(tid.inboxReplyInput("ch_a"))
        const tiptap = wrapper.querySelector<TiptapEditorHTMLElement>(".tiptap")
        expect(tiptap?.editor).toBeDefined()
        return tiptap!
      })

      const activeSlot = view.getByTestId(tid.inboxUnreadCard("ch_a")).closest("[data-deck-slot]")!
      const viewport = activeSlot.parentElement!
      let activeSlotDetachCount = 0
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const removed of record.removedNodes) {
            if (removed === activeSlot) activeSlotDetachCount += 1
          }
        }
      })
      observer.observe(viewport, { childList: true })

      try {
        act(() => {
          editable.focus()
          editable.editor!.commands.insertContent("replying to alpha")
        })
        expect(editable.textContent).toBe("replying to alpha")
        expect(document.activeElement).toBe(editable)

        // Existing channel ch_b behind ch_a receives a newer unread -> [ch_a, ch_b] reorders to [ch_b, ch_a].
        act(() => {
          ingestAttentionSnapshot(registry, liveAttentionSnapshot([
            { id: "ch_a", name: "alpha", lastMessageAt: "2026-12-05T05:00:00.000Z", seq: 4, unreadCount: 1 },
            { id: "ch_b", name: "beta", lastMessageAt: "2026-12-05T05:05:00.000Z", seq: 3, unreadCount: 2 },
          ]))
        })
        await waitFor(() => {
          expect(view.getByTestId(tid.inboxUnreadCard("ch_b")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-1")
        })
        expect(activeSlot).toHaveAttribute("data-deck-slot", "0")
        expect(activeSlotDetachCount).toBe(0)
        expect(editable.textContent).toBe("replying to alpha")
        expect(document.activeElement).toBe(editable)

        // Brand new channel ch_c arrives ahead of ch_b and ch_a.
        act(() => {
          ingestAttentionSnapshot(registry, liveAttentionSnapshot([
            { id: "ch_a", name: "alpha", lastMessageAt: "2026-12-05T05:00:00.000Z", seq: 4, unreadCount: 1 },
            { id: "ch_b", name: "beta", lastMessageAt: "2026-12-05T05:05:00.000Z", seq: 3, unreadCount: 2 },
            { id: "ch_c", name: "gamma", lastMessageAt: "2026-12-05T05:06:00.000Z", seq: 1, unreadCount: 1 },
          ]))
        })
        await waitFor(() => {
          expect(view.getByTestId(tid.inboxUnreadCard("ch_c")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-2")
        })
        expect(activeSlot).toHaveAttribute("data-deck-slot", "0")
        expect(activeSlotDetachCount).toBe(0)
        expect(editable.textContent).toBe("replying to alpha")

        // Same channel ch_a receives another unread message.
        act(() => {
          ingestAttentionSnapshot(registry, liveAttentionSnapshot([
            { id: "ch_a", name: "alpha", lastMessageAt: "2026-12-05T05:07:00.000Z", seq: 5, unreadCount: 2 },
            { id: "ch_b", name: "beta", lastMessageAt: "2026-12-05T05:05:00.000Z", seq: 3, unreadCount: 2 },
            { id: "ch_c", name: "gamma", lastMessageAt: "2026-12-05T05:06:00.000Z", seq: 1, unreadCount: 1 },
          ]))
        })
        await waitFor(() => {
          expect(view.getByTestId(tid.inboxUnreadCard("ch_a")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
          expect(view.getByTestId(tid.inboxUnreadCard("ch_c")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "1")
        })
        expect(activeSlotDetachCount).toBe(0)
        expect(editable.textContent).toBe("replying to alpha")
        expect(document.activeElement).toBe(editable)
      } finally {
        observer.disconnect()
      }

      // Switching tabs unmounts UnreadsTab; returning restores the persisted draft for ch_a.
      act(() => {
        setTabRef?.("marked")
      })
      await waitFor(() => {
        expect(view.queryByTestId(tid.inboxUnreadCard("ch_a"))).toBeNull()
      })
      act(() => {
        setTabRef?.("unreads")
      })
      const restoredEditable = await waitFor(() => {
        const wrapper = view.getByTestId(tid.inboxReplyInput("ch_a"))
        const tiptap = wrapper.querySelector<TiptapEditorHTMLElement>(".tiptap")
        expect(tiptap?.textContent).toBe("replying to alpha")
        return tiptap!
      })

      // Sending clears the composer and persisted draft.
      const sendButton = view.getByTestId(tid.inboxReplySend("ch_a"))
      await act(async () => {
        fireEvent.click(sendButton)
      })
      await waitFor(() => {
        expect(onReplyChannel).toHaveBeenCalledWith("ch_a", "replying to alpha", expect.any(String))
        expect(restoredEditable.textContent).toBe("")
      })
      expect(localStorage.getItem("c-composer-draft:viewer:inbox/ch_a")).toBeNull()
    } finally {
      view.unmount()
      unregister()
    }
  })

  it("renders a non-interactive rear overflow tail card and 1/N counter only when more than 3 cards exist", () => {
    const threeItems = ITEMS.slice(0, 3)
    const sixItems = [
      ...ITEMS,
      { id: "c5", label: "release-room" },
      { id: "c6", label: "web-bugs" },
    ]
    const view = render(
      <InboxUnreadCardDeck
        items={threeItems}
        getKey={(item) => item.id}
        activeIndex={0}
        onActiveIndexChange={vi.fn()}
        renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
      />,
    )

    expect(view.container.querySelector('[data-deck-slot="3"]')).toBeNull()
    expect(view.getByTestId("community-inbox-deck-dots")).not.toHaveTextContent("1/3")

    view.rerender(
      <InboxUnreadCardDeck
        items={sixItems}
        getKey={(item) => item.id}
        activeIndex={0}
        onActiveIndexChange={vi.fn()}
        renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
      />,
    )

    const nextTail = view.container.querySelector('[data-slot="inbox-deck-overflow-next"]')
    expect(nextTail).not.toBeNull()
    expect(nextTail).toHaveTextContent("and 3 more")
    expect(nextTail?.querySelector("button")).toBeNull()
    expect(view.container.querySelector('[data-deck-slot="3"]')).toHaveAttribute("aria-hidden", "true")
    expect(view.getByTestId("community-inbox-deck-dots")).toHaveTextContent("1/6")

    // Move to the end of the stack -> rear overflow shifts to slot -3
    view.rerender(
      <InboxUnreadCardDeck
        items={sixItems}
        getKey={(item) => item.id}
        activeIndex={5}
        onActiveIndexChange={vi.fn()}
        renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
      />,
    )

    const prevTail = view.container.querySelector('[data-slot="inbox-deck-overflow-prev"]')
    expect(prevTail).not.toBeNull()
    expect(prevTail).toHaveTextContent("and 3 more")
    expect(view.container.querySelector('[data-slot="inbox-deck-overflow-next"]')).toBeNull()
    expect(view.getByTestId("community-inbox-deck-dots")).toHaveTextContent("6/6")
  })

  it("makes full exposed back slots (±1 and ±2) hoverable and clickable without dead zones", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS}
        getKey={(item) => item.id}
        activeIndex={0}
        onActiveIndexChange={onActiveIndexChange}
        renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
      />,
    )
    const viewport = view.getByTestId("community-inbox-unread-deck").querySelector<HTMLElement>("[data-deck-phase]")!
    const slot1 = view.container.querySelector<HTMLElement>('[data-deck-slot="1"]')!
    const slot2 = view.container.querySelector<HTMLElement>('[data-deck-slot="2"]')!

    fireEvent.mouseEnter(slot1)
    expect(viewport).toHaveAttribute("data-deck-hover", "next")
    fireEvent.mouseLeave(slot1)
    expect(viewport).not.toHaveAttribute("data-deck-hover")

    fireEvent.mouseEnter(slot2)
    expect(viewport).toHaveAttribute("data-deck-hover", "next-2")
    fireEvent.click(slot2)
    expect(onActiveIndexChange).toHaveBeenCalledWith(2)
  })

  it("flushes an in-flight settle immediately when another keyboard, swipe, or dot input arrives", () => {
    vi.useFakeTimers()
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
      media,
      matches: false,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    try {
      const rafCallbacks: FrameRequestCallback[] = []
      const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        rafCallbacks.push(cb)
        return rafCallbacks.length
      })
      const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

      function ControlledDeck() {
        const [activeIndex, setActiveIndex] = useState(0)
        return (
          <div data-testid="deck-active-index" data-index={String(activeIndex)}>
            <InboxUnreadCardDeck
              items={ITEMS}
              getKey={(item) => item.id}
              activeIndex={activeIndex}
              onActiveIndexChange={setActiveIndex}
              renderCard={(item) => <article data-testid={`card-${item.id}`}>{item.label}</article>}
            />
          </div>
        )
      }

      const view = render(<ControlledDeck />)
      const viewport = view.getByTestId("community-inbox-unread-deck").querySelector<HTMLElement>("[data-deck-phase]")!
      Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 360 })

      // First ArrowRight begins an animated settle from 0 -> 1 (not yet finished).
      fireEvent.keyDown(view.getByTestId("card-c1"), { key: "ArrowRight" })
      expect(viewport).toHaveAttribute("data-deck-phase", "settling")
      expect(view.getByTestId("deck-active-index")).toHaveAttribute("data-index", "0")

      // Second ArrowRight mid-settle flushes 0 -> 1 immediately and starts settling 1 -> 2.
      fireEvent.keyDown(view.getByTestId("card-c1"), { key: "ArrowRight" })
      expect(view.getByTestId("deck-active-index")).toHaveAttribute("data-index", "1")
      expect(viewport).toHaveAttribute("data-deck-phase", "settling")

      // Clicking dot 4 (index 3) mid-settle flushes 1 -> 2 and immediately begins settling 2 -> 3.
      const dots = view.getByTestId("community-inbox-deck-dots").querySelectorAll("button")
      fireEvent.click(dots[3]!)
      expect(view.getByTestId("deck-active-index")).toHaveAttribute("data-index", "2")
      expect(viewport).toHaveAttribute("data-deck-phase", "settling")

      // Interrupting 2 -> 3 with ArrowLeft flushes 2 -> 3 and starts settling 3 -> 2.
      fireEvent.keyDown(view.getByTestId("card-c3"), { key: "ArrowLeft" })
      expect(view.getByTestId("deck-active-index")).toHaveAttribute("data-index", "3")
      expect(viewport).toHaveAttribute("data-deck-phase", "settling")

      // Interrupting 3 -> 2 with a touch swipe right flushes 3 -> 2 and swipes 2 -> 1.
      dispatchPointer(viewport, "pointerdown", { clientX: 100, clientY: 200, pointerId: 41 })
      expect(view.getByTestId("deck-active-index")).toHaveAttribute("data-index", "2")
      dispatchPointer(viewport, "pointermove", { clientX: 220, clientY: 202, pointerId: 41 })
      dispatchPointer(viewport, "pointerup", { clientX: 220, clientY: 202, pointerId: 41 })
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(view.getByTestId("deck-active-index")).toHaveAttribute("data-index", "1")

      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    } finally {
      matchMediaSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("keeps deck commit z-index strictly aligned with post-commit idle order and scopes idle rear transitions to keyboard motion", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "community-inbox-popover.module.css"),
      "utf8",
    )

    const extractZIndex = (selectorPattern: string): number => {
      const escaped = selectorPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const match = css.match(new RegExp(`${escaped}\\s*\\{[^}]*z-index:\\s*(\\d+)`))
      expect(match, `expected z-index rule for ${selectorPattern}`).not.toBeNull()
      return Number(match![1])
    }

    // Idle resting order must be strictly ordered (no equal z-index tie-breaking by DOM order)
    const idleZ = (slot: number) => extractZIndex(`.deckSlot[data-deck-slot="${slot}"]`)
    expect(idleZ(0)).toBeGreaterThan(idleZ(1))
    expect(idleZ(1)).toBeGreaterThan(idleZ(-1))
    expect(idleZ(-1)).toBeGreaterThan(idleZ(2))
    expect(idleZ(2)).toBeGreaterThan(idleZ(-2))
    expect(idleZ(-2)).toBeGreaterThan(idleZ(3))
    expect(idleZ(3)).toBeGreaterThan(idleZ(-3))

    // During commit="next" (a=0->-1, b=1->0, c=2->1, d=3->2, prev=-1->-2, -2->-3),
    // z-index order must already match post-commit idle order so b c a never flashes as b a c.
    const nextZ = (slot: number) =>
      extractZIndex(`.deckViewport[data-deck-commit="next"] .deckSlot[data-deck-slot="${slot}"]`)
    expect(nextZ(1)).toBeGreaterThan(nextZ(2))
    expect(nextZ(2)).toBeGreaterThan(nextZ(0))
    expect(nextZ(0)).toBeGreaterThan(nextZ(3))
    expect(nextZ(3)).toBeGreaterThan(nextZ(-1))
    expect(nextZ(-1)).toBeGreaterThan(nextZ(-2))
    expect(nextZ(-2)).toBeGreaterThan(nextZ(-3))

    // Symmetric parity for commit="prev" (-1->0, 0->1, -2->-1, 1->2, -3->-2, 2->3).
    const prevZ = (slot: number) =>
      extractZIndex(`.deckViewport[data-deck-commit="prev"] .deckSlot[data-deck-slot="${slot}"]`)
    expect(prevZ(-1)).toBeGreaterThan(prevZ(0))
    expect(prevZ(0)).toBeGreaterThan(prevZ(-2))
    expect(prevZ(-2)).toBeGreaterThan(prevZ(1))
    expect(prevZ(1)).toBeGreaterThan(prevZ(-3))
    expect(prevZ(-3)).toBeGreaterThan(prevZ(2))
    expect(prevZ(2)).toBeGreaterThan(prevZ(3))

    // Idle rear-card keyboard transition must be scoped strictly to keyboard transitioning,
    // never active on ordinary idle card-switch commits.
    expect(css).toContain(
      ':global([data-inbox-keyboard-transitioning="true"]) :where(.deckViewport[data-deck-phase="idle"]:not([data-deck-entering="true"])) .deckSlot:where(:not([data-deck-slot="0"]))',
    )
    expect(css).not.toMatch(
      /^:where\(\.deckViewport\[data-deck-phase="idle"\]:not\(\[data-deck-entering="true"\]\)\)\s+\.deckSlot/m,
    )
  })

  it("keeps the dot indicator pill visible when only one unread card is present and keeps dot buttons above the touch hit-area pseudo-element", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={[{ id: "single-1", label: "Single unread card" }]}
        activeIndex={0}
        onActiveIndexChange={onActiveIndexChange}
        getKey={(item) => item.id}
        renderCard={(item) => <article>{item.label}</article>}
      />,
    )
    const dots = view.getByTestId(tid.inboxDeckDots)
    expect(dots).toHaveAttribute("aria-label", "Unread card 1 of 1")
    const pill = dots.firstElementChild as HTMLElement
    expect(pill.className).toContain("isolate")
    expect(pill.className).toContain("after:-z-10")
    const buttons = dots.querySelectorAll("button")
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.className).toContain("relative")
    expect(buttons[0]!.className).toContain("z-10")

    view.rerender(
      <InboxUnreadCardDeck
        items={[
          { id: "c-1", label: "First" },
          { id: "c-2", label: "Second" },
          { id: "c-3", label: "Third" },
        ]}
        activeIndex={0}
        onActiveIndexChange={onActiveIndexChange}
        getKey={(item) => item.id}
        renderCard={(item) => <article>{item.label}</article>}
      />,
    )
    fireEvent.click(view.getByTestId(tid.inboxDeckDots).querySelectorAll("button")[2]!)
    expect(onActiveIndexChange).toHaveBeenCalledWith(2)
  })

  it("exposes stack-size fan depth (0..3) and scales deck top headroom without overriding keyboard expansion", () => {
    const view = render(
      <InboxUnreadCardDeck
        items={ITEMS.slice(0, 1)}
        activeIndex={0}
        onActiveIndexChange={vi.fn()}
        getKey={(item) => item.id}
        renderCard={(item) => <article>{item.label}</article>}
      />,
    )
    const deck = () => view.getByTestId(tid.inboxUnreadDeck)
    expect(deck()).toHaveAttribute("data-fanned", "false")
    expect(deck()).toHaveAttribute("data-fan-depth", "0")

    view.rerender(
      <InboxUnreadCardDeck
        items={ITEMS.slice(0, 2)}
        activeIndex={0}
        onActiveIndexChange={vi.fn()}
        getKey={(item) => item.id}
        renderCard={(item) => <article>{item.label}</article>}
      />,
    )
    expect(deck()).toHaveAttribute("data-fanned", "true")
    expect(deck()).toHaveAttribute("data-fan-depth", "1")

    // Swiping within a 3-card stack keeps stack-size fan depth stable so sibling header rows never jump vertically.
    view.rerender(
      <InboxUnreadCardDeck
        items={ITEMS.slice(0, 3)}
        activeIndex={1}
        onActiveIndexChange={vi.fn()}
        getKey={(item) => item.id}
        renderCard={(item) => <article>{item.label}</article>}
      />,
    )
    expect(deck()).toHaveAttribute("data-fanned", "true")
    expect(deck()).toHaveAttribute("data-fan-depth", "2")

    view.rerender(
      <InboxUnreadCardDeck
        items={ITEMS}
        activeIndex={0}
        onActiveIndexChange={vi.fn()}
        getKey={(item) => item.id}
        renderCard={(item) => <article>{item.label}</article>}
      />,
    )
    expect(deck()).toHaveAttribute("data-fanned", "true")
    expect(deck()).toHaveAttribute("data-fan-depth", "3")

    const css = readFileSync(
      resolve(import.meta.dirname, "community-inbox-popover.module.css"),
      "utf8",
    )
    expect(css).toContain(".deckRoot[data-fanned=\"false\"] {\n  --deck-fan-pad-top: 4px;\n}")
    expect(css).toContain(".deckRoot[data-fan-depth=\"1\"] {\n  --deck-fan-pad-top: 40px;\n}")
    expect(css).toContain(".deckRoot[data-fan-depth=\"2\"] {\n  --deck-fan-pad-top: 62px;\n}")
    expect(css).toContain("padding: var(--deck-fan-pad-top) 16px 0;")
    expect(css).toContain("calc(var(--app-native-window-height, 100lvh) * 0.75 - 6.5rem - var(--deck-fan-pad-top))")
    expect(css).toContain("calc(var(--inbox-max-height, calc(var(--app-overlay-safe-height, 100dvh) - 3.75rem)) - 6.25rem - var(--deck-fan-pad-top))")
    expect(css).toContain(":global([data-inbox-keyboard-expanded=\"true\"]) .deckContainer {\n  padding: 4px 16px 0;\n}")
  })
})
