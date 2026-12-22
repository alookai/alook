import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import React, { useState } from "react"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "@alook/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { TiptapEditorHTMLElement } from "@tiptap/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, mockElementGeometry, render, waitFor } from "@/test/react-dom-harness"
import { SwipePortal, SwipePopup, SwipeRoot, SwipeViewport } from "@/components/ui/swipe-container"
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
import { resolveMarkableUnreadTarget } from "./inbox-unread-deck-entries"

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  {
    clientX,
    clientY,
    pointerId = 1,
    pointerType = "touch",
    isPrimary = true,
  }: { clientX: number; clientY: number; pointerId?: number; pointerType?: string; isPrimary?: boolean },
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
    isPrimary: { value: isPrimary },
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

  it("tracks finger upward on non-message header/footer chrome, respects exact 87px vs 88px boundary, commits on release, and cancels below threshold", () => {
    const onTrigger = vi.fn()
    const onHeaderClick = vi.fn()
    const onActiveIndexChange = vi.fn()
    const view = render(
      <InboxUnreadCardDeck
        items={[{ id: "single-1", label: "general" }]}
        getKey={(item) => item.id}
        activeIndex={0}
        onActiveIndexChange={onActiveIndexChange}
        onSwipeUpAction={onTrigger}
        renderCard={(item) => (
          <article data-testid={`card-${item.id}`} data-slot="inbox-deck-card">
            <header data-slot="inbox-card-header">
              <button type="button" data-testid="card-header-btn" onClick={onHeaderClick}>
                {item.label}
              </button>
            </header>
            <div data-slot="inbox-card-preview">
              <div data-testid="card-messages">Unread body</div>
            </div>
            <div data-slot="inbox-card-footer">
              <div data-slot="inbox-reply-composer" data-swipe-ignore="">
                <div data-testid="card-composer-input" contentEditable suppressContentEditableWarning>
                  Reply
                </div>
              </div>
            </div>
          </article>
        )}
      />,
    )

    const deck = view.getByTestId(tid.inboxUnreadDeck)
    const viewport = deck.querySelector<HTMLElement>("[data-deck-phase]")!
    const headerBtn = view.getByTestId("card-header-btn")
    const footerComposer = view.getByTestId("card-composer-input")

    // Single-card deck still renders the swipe-up cue and supports upward drag.
    expect(viewport.querySelector('[data-slot="inbox-swipe-up-cue"]')).not.toBeNull()

    // Exact boundary: 87px stays unarmed and cancels on release.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 10 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 213, pointerId: 10 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-87px")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 213, pointerId: 10 })
    expect(onTrigger).not.toHaveBeenCalled()
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Exact boundary: 88px arms and commits on release.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 11 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 212, pointerId: 11 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "true")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-88px")
    expect(viewport.style.getPropertyValue("--deck-up-p")).toBe("1")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 212, pointerId: 11 })
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // 1) Dragging up past 88px then pulling back below 88px disarms and cancels without committing.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 1 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 250, pointerId: 1 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-50px")

    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 190, pointerId: 1 })
    expect(viewport).toHaveAttribute("data-deck-up-armed", "true")
    expect(Number.parseFloat(viewport.style.getPropertyValue("--deck-front-y"))).toBeLessThan(-88)
    expect(viewport.style.getPropertyValue("--deck-up-p")).toBe("1")

    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 245, pointerId: 1 })
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    // Pulling back below startY while locked in vertical-up clamps frontY cleanly at 0px.
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 320, pointerId: 1 })
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 320, pointerId: 1 })
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Trailing click after upward drag must be suppressed so header links do not navigate.
    fireEvent.click(headerBtn)
    expect(onHeaderClick).not.toHaveBeenCalled()

    // 2) Unfocused non-overflowing footer chrome tracks upward and commits past 88px.
    dispatchPointer(footerComposer, "pointerdown", { clientX: 180, clientY: 500, pointerId: 2 })
    dispatchPointer(footerComposer, "pointermove", { clientX: 180, clientY: 400, pointerId: 2 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "true")
    dispatchPointer(footerComposer, "pointerup", { clientX: 180, clientY: 400, pointerId: 2 })
    expect(onTrigger).toHaveBeenCalledTimes(2)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
  })

  it("animates upward exit commit, guards mid-drag activeKey mutation, handles 190ms exit races/unmount, multi-touch, lostpointercapture, and cleans up blur/visibility listeners", () => {
    vi.useFakeTimers()
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
      matches: false,
      media,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList)
    const addWinSpy = vi.spyOn(window, "addEventListener")
    const removeWinSpy = vi.spyOn(window, "removeEventListener")
    const addDocSpy = vi.spyOn(document, "addEventListener")
    const removeDocSpy = vi.spyOn(document, "removeEventListener")

    const fireNativeTouch = (
      target: HTMLElement,
      type: "touchstart" | "touchmove" | "touchend",
      touches: Array<{ clientX: number; clientY: number }>,
    ) => {
      const ev = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(ev, "touches", { value: touches })
      target.dispatchEvent(ev)
      return ev
    }

    try {
      const onTrigger = vi.fn()
      let externalRemoveFirst: (() => void) | null = null
      let setSwipeUpEnabledExternal: ((enabled: boolean) => void) | null = null
      function StatefulDeck() {
        const [deckItems, setDeckItems] = useState([
          { id: "c1", label: "general" },
          { id: "c2", label: "design-review" },
          { id: "c3", label: "random" },
          { id: "c4", label: "ops" },
          { id: "c5", label: "alerts" },
        ])
        const [idx, setIdx] = useState(0)
        const [swipeUpEnabled, setSwipeUpEnabled] = useState(true)
        externalRemoveFirst = () => setDeckItems((prev) => prev.slice(1))
        setSwipeUpEnabledExternal = setSwipeUpEnabled
        const activeId = deckItems[idx]?.id
        return (
          <InboxUnreadCardDeck
            items={deckItems}
            getKey={(item) => item.id}
            activeIndex={idx}
            onActiveIndexChange={setIdx}
            onSwipeUpAction={swipeUpEnabled && activeId
              ? () => {
                  onTrigger(activeId)
                  setDeckItems((prev) => prev.filter((item) => item.id !== activeId))
                }
              : null}
            renderCard={(item) => (
              <article data-testid={`card-${item.id}`} data-slot="inbox-deck-card">
                <header data-slot="inbox-card-header" data-testid={`header-${item.id}`}>
                  {item.label}
                </header>
                <div data-slot="inbox-card-preview">{item.label} body</div>
              </article>
            )}
          />
        )
      }

      const view = render(<StatefulDeck />)
      const viewport = view.getByTestId(tid.inboxUnreadDeck).querySelector<HTMLElement>("[data-deck-phase]")!
      const restoreGeom = mockElementGeometry(viewport, { clientWidth: 358, offsetWidth: 358 })

      try {
        // Zero idle blur/visibilitychange listeners at rest.
        expect(addWinSpy.mock.calls.filter(([t]) => String(t) === "blur")).toHaveLength(0)
        expect(addDocSpy.mock.calls.filter(([t]) => String(t) === "visibilitychange")).toHaveLength(0)

        const header1 = view.getByTestId("header-c1")

        // 1) Active drag attaches blur/visibilitychange guards; window blur aborts & detaches them.
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 1 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 230, pointerId: 1 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        expect(addWinSpy.mock.calls.filter(([t]) => String(t) === "blur")).toHaveLength(1)
        expect(addDocSpy.mock.calls.filter(([t]) => String(t) === "visibilitychange")).toHaveLength(1)

        act(() => {
          window.dispatchEvent(new Event("blur"))
        })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(removeWinSpy.mock.calls.filter(([t]) => String(t) === "blur")).toHaveLength(1)
        expect(removeDocSpy.mock.calls.filter(([t]) => String(t) === "visibilitychange")).toHaveLength(1)

        // 2) Multi-touch mid-drag (non-primary pointerdown and 2-finger touchstart/touchmove) cancels active drag.
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 12 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 190, pointerId: 12 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        dispatchPointer(header1, "pointerdown", { clientX: 210, clientY: 300, pointerId: 13, isPrimary: false })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        act(() => { vi.advanceTimersByTime(320) })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        dispatchPointer(header1, "pointerup", { clientX: 180, clientY: 190, pointerId: 12 })
        expect(onTrigger).not.toHaveBeenCalled()

        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 14 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 190, pointerId: 14 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        act(() => {
          fireNativeTouch(header1, "touchstart", [
            { clientX: 180, clientY: 190 },
            { clientX: 230, clientY: 200 },
          ])
        })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        act(() => { vi.advanceTimersByTime(320) })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(onTrigger).not.toHaveBeenCalled()

        // 3) Child-bubbled lostpointercapture is ignored during vertical-up, while direct viewport lostpointercapture cancels cleanly.
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 15 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 190, pointerId: 15 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        const childLost = new Event("lostpointercapture", { bubbles: true })
        Object.defineProperty(childLost, "pointerId", { value: 15 })
        act(() => { header1.dispatchEvent(childLost) })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")

        const directLost = new Event("lostpointercapture", { bubbles: true })
        Object.defineProperty(directLost, "pointerId", { value: 15 })
        act(() => { viewport.dispatchEvent(directLost) })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        act(() => { vi.advanceTimersByTime(320) })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(onTrigger).not.toHaveBeenCalled()

        // 4) [P0-1] Mid-drag onSwipeUpAction flipping to null aborts immediately on move AND on release without moving.
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 16 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 190, pointerId: 16 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        act(() => { setSwipeUpEnabledExternal?.(false) })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 185, pointerId: 16 })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        dispatchPointer(header1, "pointerup", { clientX: 180, clientY: 185, pointerId: 16 })
        expect(onTrigger).not.toHaveBeenCalled()
        act(() => { setSwipeUpEnabledExternal?.(true) })

        // Release directly after onSwipeUpAction flips null (no intermediate pointermove).
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 161 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 190, pointerId: 161 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        act(() => { setSwipeUpEnabledExternal?.(false) })
        dispatchPointer(header1, "pointerup", { clientX: 180, clientY: 190, pointerId: 161 })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(onTrigger).not.toHaveBeenCalled()
        act(() => { setSwipeUpEnabledExternal?.(true) })

        // Pending-axis invalidation when onSwipeUpAction flips null before axis locks.
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 162 })
        act(() => { setSwipeUpEnabledExternal?.(false) })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 280, pointerId: 162 })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        dispatchPointer(header1, "pointerup", { clientX: 180, clientY: 280, pointerId: 162 })
        act(() => { setSwipeUpEnabledExternal?.(true) })

        // Native 2-finger touchmove mid-drag cancels active gesture cleanly.
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 163 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 190, pointerId: 163 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        act(() => {
          fireNativeTouch(header1, "touchmove", [
            { clientX: 180, clientY: 190 },
            { clientX: 220, clientY: 200 },
          ])
        })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        act(() => { vi.advanceTimersByTime(320) })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")

        // Native touchmove vertical-up followed by onSwipeUpAction null drops touch lock cleanly.
        fireNativeTouch(header1, "touchstart", [{ clientX: 180, clientY: 300 }])
        const lockedUp = fireNativeTouch(header1, "touchmove", [{ clientX: 180, clientY: 280 }])
        expect(lockedUp.defaultPrevented).toBe(true)
        act(() => { setSwipeUpEnabledExternal?.(false) })
        const postInvalidMove = fireNativeTouch(header1, "touchmove", [{ clientX: 180, clientY: 260 }])
        expect(postInvalidMove.defaultPrevented).toBe(false)
        fireNativeTouch(header1, "touchend", [])
        act(() => { setSwipeUpEnabledExternal?.(true) })

        // 5) [P0-1] Mid-drag activeKey removal promotes c2, aborts c1's drag immediately, and NEVER marks c2 read.
        dispatchPointer(header1, "pointerdown", { clientX: 180, clientY: 300, pointerId: 17 })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 190, pointerId: 17 })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        act(() => { externalRemoveFirst?.() })
        expect(view.getByTestId("card-c2")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        dispatchPointer(viewport, "pointerup", { clientX: 180, clientY: 190, pointerId: 17 })
        expect(onTrigger).not.toHaveBeenCalled()

        // 6) [P0-2] External removal of c2 during 190ms exit promotes c3 immediately at idle and SKIPS stale onTrigger.
        const header2 = view.getByTestId("header-c2")
        dispatchPointer(header2, "pointerdown", { clientX: 180, clientY: 300, pointerId: 18 })
        dispatchPointer(header2, "pointermove", { clientX: 180, clientY: 195, pointerId: 18 })
        dispatchPointer(header2, "pointerup", { clientX: 180, clientY: 195, pointerId: 18 })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        expect(viewport).toHaveAttribute("data-deck-commit", "up")
        act(() => {
          vi.advanceTimersByTime(50)
          externalRemoveFirst?.()
        })
        expect(view.getByTestId("card-c3")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")
        act(() => { vi.advanceTimersByTime(300) })
        expect(onTrigger).not.toHaveBeenCalled()

        // 7) [P0-2] Rapid re-touch during 190ms exit is ignored (no double-fire), and transitionend completes cleanly.
        const header3 = view.getByTestId("header-c3")
        dispatchPointer(header3, "pointerdown", { clientX: 180, clientY: 300, pointerId: 19 })
        dispatchPointer(header3, "pointermove", { clientX: 180, clientY: 195, pointerId: 19 })
        dispatchPointer(header3, "pointerup", { clientX: 180, clientY: 195, pointerId: 19 })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        expect(viewport).toHaveAttribute("data-deck-commit", "up")
        expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-172px")

        // Re-touching while exiting must be rejected.
        dispatchPointer(header3, "pointerdown", { clientX: 180, clientY: 300, pointerId: 20 })
        dispatchPointer(header3, "pointermove", { clientX: 180, clientY: 190, pointerId: 20 })
        dispatchPointer(header3, "pointerup", { clientX: 180, clientY: 190, pointerId: 20 })
        expect(viewport).toHaveAttribute("data-deck-commit", "up")

        const activeSlot3 = viewport.querySelector<HTMLElement>('[data-deck-slot="0"]')!
        const transitionEnd = new Event("transitionend", { bubbles: true })
        Object.defineProperty(transitionEnd, "propertyName", { value: "transform" })
        act(() => { activeSlot3.dispatchEvent(transitionEnd) })
        expect(onTrigger).toHaveBeenCalledTimes(1)
        expect(onTrigger).toHaveBeenCalledWith("c3")
        expect(view.getByTestId("card-c4")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(viewport).not.toHaveAttribute("data-deck-commit")
        expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")

        // 8) [P0-2] ArrowRight during 190ms exit flushes c4's committed mark-read once without skipping c5.
        const header4 = view.getByTestId("header-c4")
        dispatchPointer(header4, "pointerdown", { clientX: 180, clientY: 300, pointerId: 21 })
        dispatchPointer(header4, "pointermove", { clientX: 180, clientY: 195, pointerId: 21 })
        dispatchPointer(header4, "pointerup", { clientX: 180, clientY: 195, pointerId: 21 })
        expect(viewport).toHaveAttribute("data-deck-commit", "up")
        fireEvent.keyDown(view.getByTestId(tid.inboxUnreadDeck), { key: "ArrowRight" })
        expect(onTrigger).toHaveBeenCalledTimes(2)
        expect(onTrigger).toHaveBeenLastCalledWith("c4")
        expect(view.getByTestId("card-c5")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")

        // 9) [P0-2] Unmounting deck during 190ms exit flushes committed mark-read once (never drops it).
        const unmountTrigger = vi.fn()
        const unmountView = render(
          <InboxUnreadCardDeck
            items={[{ id: "u1", label: "unmount-test" }]}
            getKey={(item) => item.id}
            activeIndex={0}
            onActiveIndexChange={vi.fn()}
            onSwipeUpAction={unmountTrigger}
            renderCard={(item) => (
              <article data-testid={`card-${item.id}`} data-slot="inbox-deck-card">
                <header data-slot="inbox-card-header" data-testid={`header-${item.id}`}>
                  {item.label}
                </header>
              </article>
            )}
          />,
        )
        const unmountViewport = unmountView.container.querySelector<HTMLElement>("[data-deck-phase]")!
        const restoreUnmountGeom = mockElementGeometry(unmountViewport, { clientWidth: 358, offsetWidth: 358 })
        try {
          const unmountHeader = unmountView.getByTestId("header-u1")
          dispatchPointer(unmountHeader, "pointerdown", { clientX: 180, clientY: 300, pointerId: 22 })
          dispatchPointer(unmountHeader, "pointermove", { clientX: 180, clientY: 190, pointerId: 22 })
          dispatchPointer(unmountHeader, "pointerup", { clientX: 180, clientY: 190, pointerId: 22 })
          expect(unmountTrigger).not.toHaveBeenCalled()
          unmountView.unmount()
          expect(unmountTrigger).toHaveBeenCalledTimes(1)
        } finally {
          restoreUnmountGeom()
        }

        // 10) If onTrigger does not remove the active card (e.g. pending/rolled-back), the fallback reset timer returns deck to idle.
        const stayTrigger = vi.fn()
        const stayView = render(
          <InboxUnreadCardDeck
            items={[{ id: "stay-1", label: "stay" }]}
            getKey={(item) => item.id}
            activeIndex={0}
            onActiveIndexChange={vi.fn()}
            onSwipeUpAction={stayTrigger}
            renderCard={(item) => (
              <article data-testid={`card-${item.id}`} data-slot="inbox-deck-card">
                <header data-slot="inbox-card-header" data-testid={`header-${item.id}`}>
                  {item.label}
                </header>
              </article>
            )}
          />,
        )
        const stayViewport = stayView.container.querySelector<HTMLElement>("[data-deck-phase]")!
        const restoreStayGeom = mockElementGeometry(stayViewport, { clientWidth: 358, offsetWidth: 358 })
        try {
          const stayHeader = stayView.getByTestId("header-stay-1")
          dispatchPointer(stayHeader, "pointerdown", { clientX: 180, clientY: 300, pointerId: 23 })
          dispatchPointer(stayHeader, "pointermove", { clientX: 180, clientY: 190, pointerId: 23 })
          dispatchPointer(stayHeader, "pointerup", { clientX: 180, clientY: 190, pointerId: 23 })
          expect(stayViewport).toHaveAttribute("data-deck-phase", "settling")
          expect(stayViewport).toHaveAttribute("data-deck-commit", "up")
          const staySlot = stayViewport.querySelector<HTMLElement>('[data-deck-slot="0"]')!
          const stayEnd = new Event("transitionend", { bubbles: true })
          Object.defineProperty(stayEnd, "propertyName", { value: "transform" })
          act(() => { staySlot.dispatchEvent(stayEnd) })
          expect(stayTrigger).toHaveBeenCalledTimes(1)
          act(() => { vi.advanceTimersByTime(150) })
          expect(stayViewport).toHaveAttribute("data-deck-phase", "idle")
        } finally {
          restoreStayGeom()
          stayView.unmount()
        }
      } finally {
        restoreGeom()
      }
    } finally {
      matchMediaSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("isolates card message area scrolling, allowlists header/footer handles, guards focused inputs/isContentEditable/async-focus/overlays/protected controls, yields downward drags, and handles native touch prevention", () => {
    const onTrigger = vi.fn()
    const onActiveIndexChange = vi.fn()
    const view = render(
      <div data-testid="outer-host">
        <InboxUnreadCardDeck
          items={ITEMS.slice(0, 2)}
          getKey={(item) => item.id}
          activeIndex={0}
          onActiveIndexChange={onActiveIndexChange}
          onSwipeUpAction={onTrigger}
          renderCard={(item) => (
            <article data-testid={`card-${item.id}`} data-slot="inbox-deck-card">
              <header data-slot="inbox-card-header" data-testid={`header-${item.id}`}>
                <span data-testid={`title-${item.id}`}>{item.label}</span>
                <select data-testid={`select-${item.id}`} aria-label="Scope">
                  <option value="a">A</option>
                </select>
              </header>
              <div role="alert" data-testid={`alert-${item.id}`}>
                Couldn&apos;t update read status
              </div>
              <div data-slot="inbox-card-preview" data-testid={`preview-${item.id}`}>
                <div data-slot="scroll-area-viewport" data-testid={`scroller-${item.id}`}>
                  Message line
                </div>
              </div>
              <div data-slot="inbox-card-footer">
                <div data-testid={`draft-scroll-${item.id}`} style={{ overflowY: "auto" }}>
                  <input data-testid={`input-${item.id}`} aria-label="Reply" />
                </div>
                <div tabIndex={0} data-testid={`editable-host-${item.id}`}>
                  Editable host
                </div>
              </div>
            </article>
          )}
        />
      </div>,
    )

    const viewport = view.getByTestId(tid.inboxUnreadDeck).querySelector<HTMLElement>("[data-deck-phase]")!
    const header = view.getByTestId("header-c1")
    const alertBanner = view.getByTestId("alert-c1")
    const previewScroller = view.getByTestId("scroller-c1")
    const input = view.getByTestId("input-c1")
    const editableHost = view.getByTestId("editable-host-c1")
    const draftScroll = view.getByTestId("draft-scroll-c1")
    const select = view.getByTestId("select-c1")

    // 1) Vertical drags starting inside [data-slot="inbox-card-preview"] or non-allowlisted role="alert" never start swipe-up.
    dispatchPointer(previewScroller, "pointerdown", { clientX: 180, clientY: 400, pointerId: 1 })
    dispatchPointer(previewScroller, "pointermove", { clientX: 180, clientY: 260, pointerId: 1 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("")
    dispatchPointer(previewScroller, "pointerup", { clientX: 180, clientY: 260, pointerId: 1 })

    dispatchPointer(alertBanner, "pointerdown", { clientX: 180, clientY: 240, pointerId: 101 })
    dispatchPointer(alertBanner, "pointermove", { clientX: 180, clientY: 120, pointerId: 101 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(alertBanner, "pointerup", { clientX: 180, clientY: 120, pointerId: 101 })
    expect(onTrigger).not.toHaveBeenCalled()

    // 2) Protected control (select) inside header does not start swipe-up.
    dispatchPointer(select, "pointerdown", { clientX: 180, clientY: 200, pointerId: 2 })
    dispatchPointer(select, "pointermove", { clientX: 180, clientY: 90, pointerId: 2 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(select, "pointerup", { clientX: 180, clientY: 90, pointerId: 2 })

    // 3) Vertically overflowing footer scroller does not start swipe-up.
    const restoreScroll = mockElementGeometry(draftScroll, { clientHeight: 40, scrollHeight: 140 })
    try {
      dispatchPointer(input, "pointerdown", { clientX: 180, clientY: 500, pointerId: 3 })
      dispatchPointer(input, "pointermove", { clientX: 180, clientY: 380, pointerId: 3 })
      expect(viewport).toHaveAttribute("data-deck-phase", "idle")
      dispatchPointer(input, "pointerup", { clientX: 180, clientY: 380, pointerId: 3 })
    } finally {
      restoreScroll()
    }

    // 4) Focused input and focused isContentEditable element disable swipe-up even from card header.
    input.focus()
    dispatchPointer(header, "pointerdown", { clientX: 180, clientY: 200, pointerId: 4 })
    dispatchPointer(header, "pointermove", { clientX: 180, clientY: 80, pointerId: 4 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(header, "pointerup", { clientX: 180, clientY: 80, pointerId: 4 })
    input.blur()

    Object.defineProperty(editableHost, "isContentEditable", { value: true, configurable: true })
    editableHost.focus()
    dispatchPointer(header, "pointerdown", { clientX: 180, clientY: 200, pointerId: 41 })
    dispatchPointer(header, "pointermove", { clientX: 180, clientY: 80, pointerId: 41 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(header, "pointerup", { clientX: 180, clientY: 80, pointerId: 41 })
    editableHost.blur()

    // 4b) Async focus moving into input AFTER pointerdown but BEFORE vertical-up lock blocks lock in onPointerMove.
    dispatchPointer(header, "pointerdown", { clientX: 180, clientY: 200, pointerId: 42 })
    input.focus()
    dispatchPointer(header, "pointermove", { clientX: 180, clientY: 80, pointerId: 42 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(header, "pointerup", { clientX: 180, clientY: 80, pointerId: 42 })
    input.blur()

    // 5) Keyboard-expanded ancestor disables swipe-up.
    const host = view.getByTestId("outer-host")
    host.setAttribute("data-inbox-keyboard-expanded", "true")
    dispatchPointer(header, "pointerdown", { clientX: 180, clientY: 200, pointerId: 5 })
    dispatchPointer(header, "pointermove", { clientX: 180, clientY: 80, pointerId: 5 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(header, "pointerup", { clientX: 180, clientY: 80, pointerId: 5 })
    host.removeAttribute("data-inbox-keyboard-expanded")

    // 6) Open portaled child overlay disables swipe-up.
    const dialog = document.createElement("div")
    dialog.setAttribute("data-slot", "dialog-content")
    document.body.appendChild(dialog)
    try {
      dispatchPointer(header, "pointerdown", { clientX: 180, clientY: 200, pointerId: 6 })
      dispatchPointer(header, "pointermove", { clientX: 180, clientY: 80, pointerId: 6 })
      expect(viewport).toHaveAttribute("data-deck-phase", "idle")
      dispatchPointer(header, "pointerup", { clientX: 180, clientY: 80, pointerId: 6 })
    } finally {
      dialog.remove()
    }

    // 7) Downward drag on header yields (leaves phase idle for outer drawer dismiss),
    //    and horizontal edge swipe on first card rubber-bands without advancing.
    dispatchPointer(header, "pointerdown", { clientX: 180, clientY: 200, pointerId: 7 })
    dispatchPointer(header, "pointermove", { clientX: 180, clientY: 340, pointerId: 7 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(header, "pointerup", { clientX: 180, clientY: 340, pointerId: 7 })

    dispatchPointer(header, "pointerdown", { clientX: 120, clientY: 200, pointerId: 8 })
    dispatchPointer(header, "pointermove", { clientX: 220, clientY: 202, pointerId: 8 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging")
    expect(Number.parseFloat(viewport.style.getPropertyValue("--deck-front-x"))).toBeGreaterThan(0)
    dispatchPointer(header, "pointermove", { clientX: 120, clientY: 202, pointerId: 8 })
    expect(viewport).not.toHaveAttribute("data-deck-dir")
    expect(viewport.style.getPropertyValue("--deck-front-x")).toBe("0px")
    dispatchPointer(header, "pointerup", { clientX: 120, clientY: 202, pointerId: 8 })

    // 8) Native touchmove calls preventDefault on vertical-up from header, never inside preview/alert or on downward drag.
    const fireNativeTouch = (
      target: HTMLElement,
      type: "touchstart" | "touchmove" | "touchend",
      touches: Array<{ clientX: number; clientY: number }>,
    ) => {
      const ev = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(ev, "touches", { value: touches })
      target.dispatchEvent(ev)
      return ev
    }
    fireNativeTouch(header, "touchstart", [{ clientX: 180, clientY: 220 }])
    const earlyHorizMove = fireNativeTouch(header, "touchmove", [{ clientX: 175, clientY: 220 }])
    expect(earlyHorizMove.defaultPrevented).toBe(true)
    fireNativeTouch(header, "touchend", [])

    fireNativeTouch(header, "touchstart", [{ clientX: 180, clientY: 220 }])
    const upMove = fireNativeTouch(header, "touchmove", [{ clientX: 180, clientY: 200 }])
    expect(upMove.defaultPrevented).toBe(true)
    fireNativeTouch(header, "touchend", [])

    fireNativeTouch(header, "touchstart", [{ clientX: 180, clientY: 220 }])
    const downMove = fireNativeTouch(header, "touchmove", [{ clientX: 180, clientY: 250 }])
    expect(downMove.defaultPrevented).toBe(false)
    fireNativeTouch(header, "touchend", [])

    fireNativeTouch(previewScroller, "touchstart", [{ clientX: 180, clientY: 400 }])
    const previewUpMove = fireNativeTouch(previewScroller, "touchmove", [{ clientX: 180, clientY: 360 }])
    expect(previewUpMove.defaultPrevented).toBe(false)
    fireNativeTouch(previewScroller, "touchend", [])

    expect(onTrigger).not.toHaveBeenCalled()
    expect(onActiveIndexChange).not.toHaveBeenCalled()
  })

  it("wires InboxPopover swipe-up mark-read strictly for mobile markable unread cards, proves real exit-ghost suppression across non-removal re-renders & error rollback, and disables on desktop, needsInput, Todo, and Marked", async () => {
    let mobileMatches = true
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
      matches: media.includes("max-width: 639px") ? mobileMatches : false,
      media,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList)

    const origAnimate = HTMLElement.prototype.animate
    const animateCalls: Array<{ element: HTMLElement; animation: { onfinish: (() => void) | null; oncancel: (() => void) | null } }> = []
    HTMLElement.prototype.animate = vi.fn(function (this: HTMLElement) {
      const animation = { onfinish: null as (() => void) | null, oncancel: null as (() => void) | null }
      animateCalls.push({ element: this, animation })
      return animation as unknown as Animation
    })
    const origGetRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.getAttribute("data-testid") === tid.inboxTabScroll("unreads")) {
        return { left: 0, top: 0, right: 390, bottom: 700, width: 390, height: 700, x: 0, y: 0, toJSON: () => ({}) }
      }
      if (this.hasAttribute("data-deck-slot")) {
        return { left: 16, top: 200, right: 374, bottom: 640, width: 358, height: 440, x: 16, y: 200, toJSON: () => ({}) }
      }
      return origGetRect.call(this)
    }

    const onMarkChannelRead = vi.fn(async (_channelId: string, _throughSeq: number) => undefined)
    const makeChannel = (channelId: string, channelName: string, lastUnreadSeq: number) => ({
      channelId,
      channelName,
      type: "text" as const,
      lastMessageAt: "2026-10-21T09:00:00Z",
      unreadCount: 2,
      lastUnreadSeq,
      mentionCount: 0,
      children: [],
    })
    const serverFixture = {
      serverId: "s1",
      serverName: "Alook",
      serverIcon: null,
      channels: [makeChannel("ch1", "general", 12)],
    }
    const todoFixture = {
      id: "todo:m-todo-1",
      messageId: "m-todo-1",
      channelId: "ch-todo",
      channel: "design",
      serverId: "s1",
      server: "Alook",
      parentChannelId: null,
      createdAt: "2026-10-21T09:00:00Z",
      m: {
        id: "m-todo-1",
        type: "question" as const,
        seq: 3,
        authorId: "u1",
        authorName: "Alice",
        content: "Pick an option",
        createdAt: "2026-10-21T09:00:00Z",
        decisionCard: buildDecisionCardEmbed(
          DecisionCardInputSchema.parse({
            summary: "Ship today?",
            questions: [{
              id: "q1",
              question: "Ship today?",
              options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
            }],
          }),
          [{ userId: "u1", handle: "alice#0001" }],
        ),
      },
    }

    try {
      // A) Real exit-ghost proof:
      //    1) Clicking checkmark SPAWNS [data-inbox-exit-ghost="true"].
      //    2) Swiping up suppresses the ghost EVEN AFTER a non-removal items re-render before removal.
      //    3) When swipe-up mark-read REJECTS without removing the card, suppressExitKeyRef clears so
      //       a subsequent checkmark click DOES spawn [data-inbox-exit-ghost="true"].
      let rejectNextMark = false
      let triggerNonRemovalRerender: (() => void) | null = null
      let removeActiveNow: (() => void) | null = null
      let deferRemoval = false

      function StatefulMobileInbox() {
        const [channels, setChannels] = useState([
          makeChannel("ch1", "general", 12),
          makeChannel("ch2", "design", 8),
          makeChannel("ch3", "ops", 5),
        ])
        triggerNonRemovalRerender = () => {
          setChannels((prev) => [...prev, makeChannel("ch4", "extra", 2)])
        }
        removeActiveNow = () => {
          setChannels((prev) => prev.slice(1))
        }
        const unreads = channels.length > 0 ? [{ ...serverFixture, channels }] : []
        return (
          <SwipeRoot open swipeDirection="down" modal={false} disablePointerDismissal>
            <SwipePortal inline>
              <SwipeViewport>
                <SwipePopup>
                  <InboxPopover
                    unreads={unreads}
                    unreadDms={[]}
                    mentions={[]}
                    marked={[]}
                    hasProjectedUnreads={channels.length > 0}
                    hasProjectedMentions={false}
                    onMarkChannelRead={async (channelId, seq) => {
                      await onMarkChannelRead(channelId, seq)
                      if (rejectNextMark) {
                        rejectNextMark = false
                        throw new Error("network failed")
                      }
                      if (!deferRemoval) {
                        setChannels((prev) => prev.filter((c) => c.channelId !== channelId))
                      }
                    }}
                    renderUnreadMessages={() => <div>Unread body</div>}
                  />
                </SwipePopup>
              </SwipeViewport>
            </SwipePortal>
          </SwipeRoot>
        )
      }

      const mobileView = render(<StatefulMobileInbox />)
      // Let useInboxCardExit's rAF measureNow cache the card box.
      await act(async () => {
        await new Promise((resolveTimer) => window.setTimeout(resolveTimer, 20))
      })
      expect(mobileView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).not.toBeNull()

      // 1) Checkmark click on ch1 MUST actually spawn [data-inbox-exit-ghost="true"].
      await act(async () => {
        fireEvent.click(mobileView.getByTestId(tid.inboxMarkChannelRead("ch1")))
      })
      expect(onMarkChannelRead).toHaveBeenCalledWith("ch1", 12)
      expect(mobileView.container.querySelector('[data-inbox-exit-ghost="true"]')).not.toBeNull()
      act(() => { animateCalls.pop()?.animation.onfinish?.() })
      expect(mobileView.container.querySelector('[data-inbox-exit-ghost="true"]')).toBeNull()

      // Measure ch2 box.
      await act(async () => {
        await new Promise((resolveTimer) => window.setTimeout(resolveTimer, 20))
      })

      // 2) Swipe up on ch2 with deferred removal + non-removal re-render in between -> STILL suppresses ghost!
      deferRemoval = true
      const ch2Header = mobileView.container.querySelector<HTMLElement>('[data-deck-slot="0"] [data-slot="inbox-card-header"]')!
      dispatchPointer(ch2Header, "pointerdown", { clientX: 180, clientY: 260, pointerId: 1 })
      dispatchPointer(ch2Header, "pointermove", { clientX: 180, clientY: 150, pointerId: 1 })
      await act(async () => {
        dispatchPointer(ch2Header, "pointerup", { clientX: 180, clientY: 150, pointerId: 1 })
      })
      expect(onMarkChannelRead).toHaveBeenCalledWith("ch2", 8)
      // Non-removal items update while ch2 is still active must NOT prematurely clear suppressExitKeyRef.
      act(() => { triggerNonRemovalRerender?.() })
      act(() => { removeActiveNow?.() })
      expect(mobileView.container.querySelector('[data-inbox-exit-ghost="true"]')).toBeNull()
      deferRemoval = false

      // Measure ch3 box.
      await act(async () => {
        await new Promise((resolveTimer) => window.setTimeout(resolveTimer, 20))
      })

      // 3) Rejected swipe-up on ch3 clears suppressExitKeyRef so a subsequent checkmark click STILL spawns the ghost.
      rejectNextMark = true
      const ch3Header = mobileView.container.querySelector<HTMLElement>('[data-deck-slot="0"] [data-slot="inbox-card-header"]')!
      dispatchPointer(ch3Header, "pointerdown", { clientX: 180, clientY: 260, pointerId: 2 })
      dispatchPointer(ch3Header, "pointermove", { clientX: 180, clientY: 150, pointerId: 2 })
      await act(async () => {
        dispatchPointer(ch3Header, "pointerup", { clientX: 180, clientY: 150, pointerId: 2 })
      })
      expect(onMarkChannelRead).toHaveBeenCalledWith("ch3", 5)
      const markCh3Btn = mobileView.getByTestId(tid.inboxMarkChannelRead("ch3"))
      dispatchPointer(markCh3Btn, "pointerdown", { clientX: 340, clientY: 220, pointerId: 3 })
      dispatchPointer(markCh3Btn, "pointerup", { clientX: 340, clientY: 220, pointerId: 3 })
      await act(async () => {
        fireEvent.click(markCh3Btn)
      })
      expect(mobileView.container.querySelector('[data-inbox-exit-ghost="true"]')).not.toBeNull()
      act(() => { animateCalls.pop()?.animation.onfinish?.() })

      // B) Mobile + Todo card -> no swipe-up cue.
      mobileView.rerender(
        <InboxPopover
          unreads={[]}
          unreadDms={[]}
          todos={[todoFixture]}
          mentions={[]}
          marked={[]}
          hasProjectedUnreads
          hasProjectedMentions={false}
          onMarkChannelRead={onMarkChannelRead}
          renderUnreadMessages={() => <div>Todo body</div>}
        />,
      )
      expect(mobileView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).toBeNull()

      // C) Mobile + work_thread needsInput -> no swipe-up cue.
      mobileView.rerender(
        <InboxPopover
          unreads={[]}
          unreadDms={[]}
          unreadWorkThreads={[{
            channelId: "wt1",
            title: "Needs decision",
            status: "idle",
            lastMessageAt: "2026-10-21T09:00:00Z",
            lastUnreadSeq: 5,
            unreadCount: 1,
            needsInput: true,
          }]}
          mentions={[]}
          marked={[]}
          hasProjectedUnreads
          hasProjectedMentions={false}
          onMarkChannelRead={onMarkChannelRead}
          renderUnreadMessages={() => <div>Work body</div>}
        />,
      )
      expect(mobileView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).toBeNull()

      // D) Mobile + Marked tab -> no swipe-up cue.
      mobileView.rerender(
        <InboxPopover
          activeTab="marked"
          unreads={[serverFixture]}
          unreadDms={[]}
          mentions={[]}
          marked={[{
            id: "mk1",
            channelId: "ch1",
            channel: "general",
            serverId: "s1",
            server: "Alook",
            m: {
              id: "m1",
              type: "chat",
              seq: 1,
              authorId: "u1",
              authorName: "Alice",
              content: "Saved message",
              createdAt: "2026-10-21T09:00:00Z",
            },
          }]}
          hasProjectedUnreads
          hasProjectedMentions={false}
          onMarkChannelRead={onMarkChannelRead}
          renderUnreadMessages={() => <div>Unread body</div>}
        />,
      )
      expect(mobileView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).toBeNull()

      // E) Pure projection coverage for all UnreadDeckEntry kinds (including todo).
      expect(resolveMarkableUnreadTarget(null)).toBeNull()
      expect(resolveMarkableUnreadTarget({ kind: "triage", key: "triage", unreadCount: 5 })).toBeNull()
      expect(resolveMarkableUnreadTarget({ kind: "todo", key: todoFixture.id, todo: todoFixture })).toBeNull()
      expect(resolveMarkableUnreadTarget({
        kind: "dm",
        key: "dm:d1",
        dm: { channelId: "d1", otherUserId: "u2", otherUserName: "Bob", otherUserDiscriminator: "0001", otherUserAvatar: "B", otherUserAvatarVersion: 0, lastMessageAt: "2026-10-21T09:00:00Z", unreadCount: 1, lastUnreadSeq: 9 },
      })).toEqual({ channelId: "d1", throughSeq: 9 })
      expect(resolveMarkableUnreadTarget({
        kind: "child",
        key: "child:th1",
        server: serverFixture,
        channel: serverFixture.channels[0]!,
        child: { channelId: "th1", channelName: "thread", type: "thread", lastMessageAt: "2026-10-21T09:00:00Z", unreadCount: 1, lastUnreadSeq: 4, mentionCount: 0 },
      })).toEqual({ channelId: "th1", throughSeq: 4 })
      expect(resolveMarkableUnreadTarget({
        kind: "work_thread",
        key: "wt:w1",
        workThread: { channelId: "w1", title: "Done", status: "idle", lastMessageAt: "2026-10-21T09:00:00Z", lastUnreadSeq: 7, unreadCount: 1, needsInput: false },
      })).toEqual({ channelId: "w1", throughSeq: 7 })
      expect(resolveMarkableUnreadTarget({
        kind: "work_thread",
        key: "wt:w2",
        workThread: { channelId: "w2", title: "Needs input", status: "idle", lastMessageAt: "2026-10-21T09:00:00Z", lastUnreadSeq: 7, unreadCount: 1, needsInput: true },
      })).toBeNull()

      // F) Desktop (>= 640px) -> no swipe-up cue even on markable unread card.
      mobileMatches = false
      const desktopView = render(
        <InboxPopover
          unreads={[serverFixture]}
          unreadDms={[]}
          mentions={[]}
          marked={[]}
          hasProjectedUnreads
          hasProjectedMentions={false}
          onMarkChannelRead={onMarkChannelRead}
          renderUnreadMessages={() => <div>Unread body</div>}
        />,
      )
      expect(desktopView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).toBeNull()
    } finally {
      HTMLElement.prototype.animate = origAnimate
      HTMLElement.prototype.getBoundingClientRect = origGetRect
      matchMediaSpy.mockRestore()
    }
  })
})
