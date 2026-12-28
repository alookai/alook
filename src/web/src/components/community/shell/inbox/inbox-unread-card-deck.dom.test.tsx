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
import { attachDeckBlurGuard, watchDeckTransformTransition } from "./inbox-deck-gesture"
import { InboxUnreadCardDeck } from "./inbox-unread-card-deck"
import { resolveMarkableUnreadTarget, unreadEntryChannelId } from "./inbox-unread-deck-entries"

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  {
    clientX,
    clientY,
    pointerId = 1,
    pointerType = "touch",
    isPrimary = true,
    timeStamp,
  }: {
    clientX: number
    clientY: number
    pointerId?: number
    pointerType?: string
    isPrimary?: boolean
    timeStamp?: number
  },
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  const props: PropertyDescriptorMap = {
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
    isPrimary: { value: isPrimary },
    clientX: { value: clientX },
    clientY: { value: clientY },
  }
  if (timeStamp !== undefined) {
    props.timeStamp = { value: timeStamp }
  }
  Object.defineProperties(event, props)
  fireEvent(target, event)
}

function startPointerDrag(
  target: Element,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  options: { pointerId?: number; pointerType?: string; startTime?: number; endTime?: number } = {},
) {
  const { startTime, endTime, ...rest } = options
  dispatchPointer(target, "pointerdown", { clientX: fromX, clientY: fromY, timeStamp: startTime, ...rest })
  dispatchPointer(target, "pointermove", { clientX: toX, clientY: toY, timeStamp: endTime, ...rest })
}

function swipePointer(
  target: Element,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  options: { pointerId?: number; pointerType?: string; startTime?: number; endTime?: number } = {},
) {
  const { endTime, ...rest } = options
  startPointerDrag(target, fromX, fromY, toX, toY, options)
  dispatchPointer(target, "pointerup", { clientX: toX, clientY: toY, timeStamp: endTime, ...rest })
}

function fireNativeTouch(
  target: EventTarget,
  type: "touchstart" | "touchmove" | "touchend",
  touches: Array<{ clientX: number; clientY: number }>,
) {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(ev, "touches", { value: touches })
  target.dispatchEvent(ev)
  return ev
}

function mockMatchMedia(matcher: (media: string) => boolean = () => false) {
  return vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
    media,
    matches: matcher(media),
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }) as unknown as MediaQueryList)
}

function getDeckViewport(root: { getByTestId: (id: string) => HTMLElement }): HTMLElement {
  return root.getByTestId(tid.inboxUnreadDeck).querySelector<HTMLElement>("[data-deck-phase]")!
}

function observeNodeDetach(container: Element, target: Node) {
  let count = 0
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const removed of record.removedNodes) {
        if (removed === target) count += 1
      }
    }
  })
  observer.observe(container, { childList: true })
  return { getCount: () => count, disconnect: () => observer.disconnect() }
}

function makeArticleDeck(
  items: Array<{ id: string; label: string }>,
  activeIndex: number,
  onActiveIndexChange: (index: number) => void = vi.fn(),
  extra: Partial<React.ComponentProps<typeof InboxUnreadCardDeck<{ id: string; label: string }>>> = {},
) {
  return (
    <InboxUnreadCardDeck
      items={items}
      getKey={(item) => item.id}
      activeIndex={activeIndex}
      onActiveIndexChange={onActiveIndexChange}
      renderCard={(item, meta) => (
        <article data-testid={`card-${item.id}`} data-preview-only={String(meta.isPreviewOnly)}>
          {item.label}
        </article>
      )}
      {...extra}
    />
  )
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
    const view = render(makeArticleDeck(ITEMS, 1, onActiveIndexChange))
    const activeCard = view.getByTestId("card-c2")

    // Vertical scroll gesture should not navigate
    swipePointer(activeCard, 200, 200, 212, 290)
    expect(onActiveIndexChange).not.toHaveBeenCalled()

    // Swipe left -> next card (index 2)
    swipePointer(activeCard, 240, 200, 130, 204, { pointerId: 2 })
    expect(onActiveIndexChange).toHaveBeenCalledWith(2)

    // Swipe right -> prev card (index 0)
    onActiveIndexChange.mockClear()
    swipePointer(activeCard, 100, 200, 210, 202, { pointerId: 3 })
    expect(onActiveIndexChange).toHaveBeenCalledWith(0)
  })

  it("ignores left-edge back swipes, form inputs, and mouse drags", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(makeArticleDeck(ITEMS, 1, onActiveIndexChange, {
      renderCard: (item) => (
        <div data-testid={`pane-${item.id}`}>
          <input data-testid={`reply-${item.id}`} />
        </div>
      ),
    }))
    const pane = view.getByTestId("pane-c2")
    const input = view.getByTestId("reply-c2")

    // Left edge guard
    swipePointer(pane, 12, 200, 140, 202, { pointerId: 1 })
    expect(onActiveIndexChange).not.toHaveBeenCalled()

    // Input exclusion
    swipePointer(input, 240, 200, 120, 202, { pointerId: 2 })
    expect(onActiveIndexChange).not.toHaveBeenCalled()

    // Mouse drag exclusion (preserve text selection)
    swipePointer(pane, 240, 200, 120, 202, { pointerId: 3, pointerType: "mouse" })
    expect(onActiveIndexChange).not.toHaveBeenCalled()
  })

  it("supports ArrowLeft/ArrowRight navigation outside inputs and keeps all rear cards preview-only", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(makeArticleDeck(ITEMS, 1, onActiveIndexChange, {
      renderCard: (item, meta) => (
        <div data-testid={`card-${item.id}`} data-preview-only={String(meta.isPreviewOnly)}>
          <input data-testid={`input-${item.id}`} />
        </div>
      ),
    }))

    // Only front active slot 0 (c2) mounts full content; rear slots -1 (c1), +1 (c3), +2 (c4) stay preview-only
    expect(view.getByTestId("card-c1")).toHaveAttribute("data-preview-only", "true")
    expect(view.getByTestId("card-c2")).toHaveAttribute("data-preview-only", "false")
    expect(view.getByTestId("card-c3")).toHaveAttribute("data-preview-only", "true")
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
    const view = render(makeArticleDeck(many, 7, onActiveIndexChange))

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
    const view = render(makeArticleDeck(ITEMS, 1))
    const viewport = view.getByTestId("community-inbox-unread-deck").querySelector('[data-deck-phase]')!

    // Horizontal swipe -> preventDefault called so Inbox doesn't bounce vertically
    fireNativeTouch(viewport, "touchstart", [{ clientX: 200, clientY: 200 }])
    const horizMove = fireNativeTouch(viewport, "touchmove", [{ clientX: 180, clientY: 204 }])
    expect(horizMove.defaultPrevented).toBe(true)
    fireNativeTouch(viewport, "touchend", [])

    // Vertical scroll -> preventDefault NOT called so inner messages scroll natively
    fireNativeTouch(viewport, "touchstart", [{ clientX: 200, clientY: 200 }])
    const vertMove = fireNativeTouch(viewport, "touchmove", [{ clientX: 202, clientY: 240 }])
    expect(vertMove.defaultPrevented).toBe(false)
    fireNativeTouch(viewport, "touchend", [])
  })

  it("isolates card swipes from outer drawer swipe-down and tracks drag direction for non-overlapping z-index stacking", () => {
    const view = render(makeArticleDeck(ITEMS, 2))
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
    const view = render(makeArticleDeck(ITEMS, 1, onActiveIndexChange))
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
    const renderDeck = (items: typeof ITEMS, activeIndex: number) =>
      makeArticleDeck(items, activeIndex, onActiveIndexChange, {
        renderCard: (item) => (
          <article data-testid={`card-${item.id}`}>
            <input data-testid={`input-${item.id}`} />
          </article>
        ),
      })

    const initial = [ITEMS[0]!, ITEMS[1]!, ITEMS[2]!]
    const view = render(renderDeck(initial, 0))
    const activeSlot = view.getByTestId("card-c1").closest("[data-deck-slot]")!
    const activeInput = view.getByTestId("input-c1") as HTMLInputElement
    activeInput.value = "draft reply"
    activeInput.focus()

    const detach = observeNodeDetach(activeSlot.parentElement!, activeSlot)

    try {
      // c2 receives a newer unread and jumps ahead of c1 -> [c2, c1, c3], activeIndex moves 0 -> 1.
      view.rerender(renderDeck([ITEMS[1]!, ITEMS[0]!, ITEMS[2]!], 1))
      expect(view.getByTestId("card-c1").closest("[data-deck-slot]")).toBe(activeSlot)
      expect(activeSlot).toHaveAttribute("data-deck-slot", "0")
      expect(view.getByTestId("card-c2").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-1")
      expect(view.getByTestId("card-c3").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "1")
      expect(detach.getCount()).toBe(0)
      expect(document.activeElement).toBe(activeInput)
      expect(activeInput.value).toBe("draft reply")

      // c3 also receives a newer unread and jumps ahead of both -> [c3, c2, c1], activeIndex moves 1 -> 2.
      view.rerender(renderDeck([ITEMS[2]!, ITEMS[1]!, ITEMS[0]!], 2))
      expect(activeSlot).toHaveAttribute("data-deck-slot", "0")
      expect(view.getByTestId("card-c2").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-1")
      expect(view.getByTestId("card-c3").closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "-2")
      expect(detach.getCount()).toBe(0)
      expect(document.activeElement).toBe(activeInput)
      expect(activeInput.value).toBe("draft reply")
    } finally {
      detach.disconnect()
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
      const detach = observeNodeDetach(activeSlot.parentElement!, activeSlot)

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
        expect(detach.getCount()).toBe(0)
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
        expect(detach.getCount()).toBe(0)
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
        expect(detach.getCount()).toBe(0)
        expect(editable.textContent).toBe("replying to alpha")
        expect(document.activeElement).toBe(editable)
      } finally {
        detach.disconnect()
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
    const view = render(makeArticleDeck(threeItems, 0))

    expect(view.container.querySelector('[data-deck-slot="3"]')).toBeNull()
    expect(view.getByTestId("community-inbox-deck-dots")).not.toHaveTextContent("1/3")

    view.rerender(makeArticleDeck(sixItems, 0))

    const nextTail = view.container.querySelector('[data-slot="inbox-deck-overflow-next"]')
    expect(nextTail).not.toBeNull()
    expect(nextTail).toHaveTextContent("and 3 more")
    expect(nextTail?.querySelector("button")).toBeNull()
    expect(view.container.querySelector('[data-deck-slot="3"]')).toHaveAttribute("aria-hidden", "true")
    expect(view.getByTestId("community-inbox-deck-dots")).toHaveTextContent("1/6")

    // Move to the end of the stack -> rear overflow shifts to slot -3
    view.rerender(makeArticleDeck(sixItems, 5))

    const prevTail = view.container.querySelector('[data-slot="inbox-deck-overflow-prev"]')
    expect(prevTail).not.toBeNull()
    expect(prevTail).toHaveTextContent("and 3 more")
    expect(view.container.querySelector('[data-slot="inbox-deck-overflow-next"]')).toBeNull()
    expect(view.getByTestId("community-inbox-deck-dots")).toHaveTextContent("6/6")
  })

  it("makes full exposed back slots (±1 and ±2) hoverable and clickable without dead zones", () => {
    const onActiveIndexChange = vi.fn()
    const view = render(makeArticleDeck(ITEMS, 0, onActiveIndexChange))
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
    const matchMediaSpy = mockMatchMedia()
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
            {makeArticleDeck(ITEMS, activeIndex, setActiveIndex)}
          </div>
        )
      }

      const view = render(<ControlledDeck />)
      const viewport = getDeckViewport(view)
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
    const view = render(makeArticleDeck([{ id: "single-1", label: "Single unread card" }], 0, onActiveIndexChange))
    const dots = view.getByTestId(tid.inboxDeckDots)
    expect(dots).toHaveAttribute("aria-label", "Unread card 1 of 1")
    const pill = dots.firstElementChild as HTMLElement
    expect(pill.className).toContain("isolate")
    expect(pill.className).toContain("after:-z-10")
    const buttons = dots.querySelectorAll("button")
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.className).toContain("relative")
    expect(buttons[0]!.className).toContain("z-10")

    view.rerender(makeArticleDeck([
      { id: "c-1", label: "First" },
      { id: "c-2", label: "Second" },
      { id: "c-3", label: "Third" },
    ], 0, onActiveIndexChange))
    fireEvent.click(view.getByTestId(tid.inboxDeckDots).querySelectorAll("button")[2]!)
    expect(onActiveIndexChange).toHaveBeenCalledWith(2)
  })

  it("exposes stack-size fan depth (0..3) and scales deck top headroom without overriding keyboard expansion", () => {
    const view = render(makeArticleDeck(ITEMS.slice(0, 1), 0))
    const deck = () => view.getByTestId(tid.inboxUnreadDeck)
    expect(deck()).toHaveAttribute("data-fanned", "false")
    expect(deck()).toHaveAttribute("data-fan-depth", "0")

    view.rerender(makeArticleDeck(ITEMS.slice(0, 2), 0))
    expect(deck()).toHaveAttribute("data-fanned", "true")
    expect(deck()).toHaveAttribute("data-fan-depth", "1")

    // Swiping within a 3-card stack keeps stack-size fan depth stable so sibling header rows never jump vertically.
    view.rerender(makeArticleDeck(ITEMS.slice(0, 3), 1))
    expect(deck()).toHaveAttribute("data-fanned", "true")
    expect(deck()).toHaveAttribute("data-fan-depth", "2")

    view.rerender(makeArticleDeck(ITEMS, 0))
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

  it("tracks upward swipe with zero-jump lock, 80px boundary, velocity flick, and footer composer support", () => {
    const onTrigger = vi.fn()
    const onHeaderClick = vi.fn()
    const view = render(makeArticleDeck([{ id: "single-1", label: "general" }], 0, vi.fn(), {
      onSwipeUpAction: onTrigger,
      renderCard: (item) => (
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
      ),
    }))

    const viewport = getDeckViewport(view)
    const headerBtn = view.getByTestId("card-header-btn")
    const footerComposer = view.getByTestId("card-composer-input")

    // Single-card deck still renders the swipe-up cue and supports upward drag.
    expect(viewport.querySelector('[data-slot="inbox-swipe-up-cue"]')).not.toBeNull()

    // Lock frame at -6px re-anchors origin cleanly with 0px jump and survives entering->false re-render.
    expect(viewport).toHaveAttribute("data-deck-entering", "true")
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 9, timeStamp: 1000 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 294, pointerId: 9, timeStamp: 1020 })
    expect(viewport).not.toHaveAttribute("data-deck-entering")
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")
    expect(viewport.style.getPropertyValue("--deck-up-p")).toBe("0")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 294, pointerId: 9, timeStamp: 1300 })
    expect(onTrigger).not.toHaveBeenCalled()

    // Slow drag boundary: 79px past 6px lock stays unarmed and cancels on release.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 10, timeStamp: 2000 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 294, pointerId: 10, timeStamp: 2040 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 215, pointerId: 10, timeStamp: 2350 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-79px")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 215, pointerId: 10, timeStamp: 2400 })
    expect(onTrigger).not.toHaveBeenCalled()
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Slow drag boundary: 80px past 6px lock arms and commits on release.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 11, timeStamp: 3000 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 294, pointerId: 11, timeStamp: 3040 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 214, pointerId: 11, timeStamp: 3350 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "true")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-80px")
    expect(viewport.style.getPropertyValue("--deck-up-p")).toBe("1")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 214, pointerId: 11, timeStamp: 3400 })
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Casual 52px 60fps nudge (46px past 6px lock in 96ms -> ~0.54 px/ms) snaps back safely without committing.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 120, timeStamp: 3800 })
    for (let step = 1; step <= 6; step += 1) {
      dispatchPointer(headerBtn, "pointermove", {
        clientX: 180,
        clientY: 300 - (52 * step) / 6,
        pointerId: 120,
        timeStamp: 3800 + step * 16,
      })
    }
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 248, pointerId: 120, timeStamp: 3912 })
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Fast drag 75px in 20ms then pause/hold 90ms before release -> releaseVelocity 0, cancels cleanly.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 121, timeStamp: 3950 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 219, pointerId: 121, timeStamp: 3970 })
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 219, pointerId: 121, timeStamp: 4060 })
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Slow drag 40px over 1000ms then +10px/10ms release jitter -> low avg velocity, cancels cleanly.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 122, timeStamp: 4100 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 254, pointerId: 122, timeStamp: 5100 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 244, pointerId: 122, timeStamp: 5110 })
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 244, pointerId: 122, timeStamp: 5110 })
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Fast deliberate flick: 56px upward in 64ms (>= 48px & >= 0.72 px/ms) commits even below 80px.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 12, timeStamp: 5200 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 294, pointerId: 12, timeStamp: 5216 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 238, pointerId: 12, timeStamp: 5264 })
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 238, pointerId: 12, timeStamp: 5274 })
    expect(onTrigger).toHaveBeenCalledTimes(2)

    // Final-frame downward reversal on pointerup cancels a fast flick cleanly without committing.
    dispatchPointer(headerBtn, "pointerdown", { clientX: 180, clientY: 300, pointerId: 13, timeStamp: 5400 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 294, pointerId: 13, timeStamp: 5416 })
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 238, pointerId: 13, timeStamp: 5460 })
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 244, pointerId: 13, timeStamp: 5470 })
    expect(onTrigger).toHaveBeenCalledTimes(2)

    // 1) Dragging up past 80px then pulling back below 80px disarms and cancels without committing.
    startPointerDrag(headerBtn, 180, 300, 180, 244, { pointerId: 1, startTime: 6000, endTime: 6250 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-50px")

    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 190, pointerId: 1, timeStamp: 6350 })
    expect(viewport).toHaveAttribute("data-deck-up-armed", "true")
    expect(Number.parseFloat(viewport.style.getPropertyValue("--deck-front-y"))).toBeLessThan(-80)
    expect(viewport.style.getPropertyValue("--deck-up-p")).toBe("1")

    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 245, pointerId: 1, timeStamp: 6450 })
    expect(viewport).toHaveAttribute("data-deck-up-armed", "false")
    // Pulling back below origin while locked in vertical-up clamps frontY cleanly at 0px.
    dispatchPointer(headerBtn, "pointermove", { clientX: 180, clientY: 320, pointerId: 1, timeStamp: 6550 })
    expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")
    dispatchPointer(headerBtn, "pointerup", { clientX: 180, clientY: 320, pointerId: 1, timeStamp: 6600 })
    expect(onTrigger).toHaveBeenCalledTimes(2)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")

    // Trailing click after upward drag must be suppressed so header links do not navigate.
    fireEvent.click(headerBtn)
    expect(onHeaderClick).not.toHaveBeenCalled()

    // 2) Unfocused non-overflowing footer composer tracks upward and commits past 80px.
    startPointerDrag(footerComposer, 180, 500, 180, 400, { pointerId: 2, startTime: 7000, endTime: 7300 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
    expect(viewport).toHaveAttribute("data-deck-up-armed", "true")
    dispatchPointer(footerComposer, "pointerup", { clientX: 180, clientY: 400, pointerId: 2, timeStamp: 7350 })
    expect(onTrigger).toHaveBeenCalledTimes(3)
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
  })

  it("animates upward exit commit, guards mid-drag activeKey mutation, handles 190ms exit races/unmount, multi-touch, lostpointercapture, and cleans up blur/visibility listeners", () => {
    vi.useFakeTimers()
    const matchMediaSpy = mockMatchMedia()
    const addWinSpy = vi.spyOn(window, "addEventListener")
    const removeWinSpy = vi.spyOn(window, "removeEventListener")
    const addDocSpy = vi.spyOn(document, "addEventListener")
    const removeDocSpy = vi.spyOn(document, "removeEventListener")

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
        return makeArticleDeck(deckItems, idx, setIdx, {
          onSwipeUpAction: swipeUpEnabled && activeId
            ? () => {
                onTrigger(activeId)
                setDeckItems((prev) => prev.filter((item) => item.id !== activeId))
              }
            : null,
          renderCard: (item) => (
            <article data-testid={`card-${item.id}`} data-slot="inbox-deck-card">
              <header data-slot="inbox-card-header" data-testid={`header-${item.id}`}>
                {item.label}
              </header>
              <div data-slot="inbox-card-preview">{item.label} body</div>
            </article>
          ),
        })
      }

      const view = render(<StatefulDeck />)
      const viewport = getDeckViewport(view)
      const restoreGeom = mockElementGeometry(viewport, { clientWidth: 358, offsetWidth: 358 })

      try {
        const countCalls = (spy: { mock: { calls: unknown[][] } }, ev: string) =>
          spy.mock.calls.filter(([t]) => String(t) === ev).length
        const expectSettlingToIdle = () => {
          expect(viewport).toHaveAttribute("data-deck-phase", "settling")
          act(() => { vi.advanceTimersByTime(320) })
          expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        }

        // Zero idle blur/visibilitychange listeners at rest.
        expect(countCalls(addWinSpy, "blur")).toBe(0)
        expect(countCalls(addDocSpy, "visibilitychange")).toBe(0)

        const header1 = view.getByTestId("header-c1")
        const beginUpDrag = (pointerId: number, toY = 190) => {
          startPointerDrag(header1, 180, 300, 180, toY, { pointerId })
          expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
        }

        // 1) Active drag attaches blur/visibilitychange guards; window blur aborts & detaches them.
        beginUpDrag(1, 230)
        expect(countCalls(addWinSpy, "blur")).toBe(1)
        expect(countCalls(addDocSpy, "visibilitychange")).toBe(1)

        act(() => { window.dispatchEvent(new Event("blur")) })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(countCalls(removeWinSpy, "blur")).toBe(1)
        expect(countCalls(removeDocSpy, "visibilitychange")).toBe(1)

        // 2) Multi-touch mid-drag (non-primary pointerdown and 2-finger touchstart/touchmove) cancels active drag.
        beginUpDrag(12)
        dispatchPointer(header1, "pointerdown", { clientX: 210, clientY: 300, pointerId: 13, isPrimary: false })
        expectSettlingToIdle()
        dispatchPointer(header1, "pointerup", { clientX: 180, clientY: 190, pointerId: 12 })
        expect(onTrigger).not.toHaveBeenCalled()

        beginUpDrag(14)
        act(() => {
          fireNativeTouch(header1, "touchstart", [
            { clientX: 180, clientY: 190 },
            { clientX: 230, clientY: 200 },
          ])
        })
        expectSettlingToIdle()
        expect(onTrigger).not.toHaveBeenCalled()

        // 3) Child-bubbled lostpointercapture is ignored during vertical-up, while direct viewport lostpointercapture cancels cleanly.
        beginUpDrag(15)
        const childLost = new Event("lostpointercapture", { bubbles: true })
        Object.defineProperty(childLost, "pointerId", { value: 15 })
        act(() => { header1.dispatchEvent(childLost) })
        expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")

        const directLost = new Event("lostpointercapture", { bubbles: true })
        Object.defineProperty(directLost, "pointerId", { value: 15 })
        act(() => { viewport.dispatchEvent(directLost) })
        expectSettlingToIdle()
        expect(onTrigger).not.toHaveBeenCalled()

        // 4) [P0-1] Mid-drag onSwipeUpAction flipping to null aborts immediately on move AND on release without moving.
        beginUpDrag(16)
        act(() => { setSwipeUpEnabledExternal?.(false) })
        dispatchPointer(header1, "pointermove", { clientX: 180, clientY: 185, pointerId: 16 })
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        dispatchPointer(header1, "pointerup", { clientX: 180, clientY: 185, pointerId: 16 })
        expect(onTrigger).not.toHaveBeenCalled()
        act(() => { setSwipeUpEnabledExternal?.(true) })

        // Release directly after onSwipeUpAction flips null (no intermediate pointermove).
        beginUpDrag(161)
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
        beginUpDrag(163)
        act(() => {
          fireNativeTouch(header1, "touchmove", [
            { clientX: 180, clientY: 190 },
            { clientX: 220, clientY: 200 },
          ])
        })
        expectSettlingToIdle()

        // Native touchmove vertical-up followed by onSwipeUpAction null drops touch lock cleanly.
        fireNativeTouch(header1, "touchstart", [{ clientX: 180, clientY: 300 }])
        expect(fireNativeTouch(header1, "touchmove", [{ clientX: 180, clientY: 280 }]).defaultPrevented).toBe(true)
        act(() => { setSwipeUpEnabledExternal?.(false) })
        expect(fireNativeTouch(header1, "touchmove", [{ clientX: 180, clientY: 260 }]).defaultPrevented).toBe(false)
        fireNativeTouch(header1, "touchend", [])
        act(() => { setSwipeUpEnabledExternal?.(true) })

        // 5) [P0-1] Mid-drag activeKey removal promotes c2, aborts c1's drag immediately, and NEVER marks c2 read.
        beginUpDrag(17)
        act(() => { externalRemoveFirst?.() })
        expect(view.getByTestId("card-c2")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        dispatchPointer(viewport, "pointerup", { clientX: 180, clientY: 190, pointerId: 17 })
        expect(onTrigger).not.toHaveBeenCalled()

        // 6) [P0-2] External removal of c2 during 190ms exit promotes c3 immediately at idle and SKIPS stale onTrigger.
        swipePointer(view.getByTestId("header-c2"), 180, 300, 180, 195, { pointerId: 18 })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        expect(viewport).toHaveAttribute("data-deck-commit", "up")
        act(() => { vi.advanceTimersByTime(50); externalRemoveFirst?.() })
        expect(view.getByTestId("card-c3")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")
        act(() => { vi.advanceTimersByTime(300) })
        expect(onTrigger).not.toHaveBeenCalled()

        // 7) [P0-2] Rapid re-touch during 190ms exit is ignored (no double-fire), and transitionend completes cleanly.
        const header3 = view.getByTestId("header-c3")
        swipePointer(header3, 180, 300, 180, 195, { pointerId: 19 })
        expect(viewport).toHaveAttribute("data-deck-phase", "settling")
        expect(viewport).toHaveAttribute("data-deck-commit", "up")
        expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-172px")

        // Re-touching while exiting must be rejected.
        swipePointer(header3, 180, 300, 180, 190, { pointerId: 20 })
        expect(viewport).toHaveAttribute("data-deck-commit", "up")

        const dispatchTransformEnd = (vp: HTMLElement) => {
          const ev = Object.assign(new Event("transitionend", { bubbles: true }), { propertyName: "transform" })
          act(() => { vp.querySelector<HTMLElement>('[data-deck-slot="0"]')!.dispatchEvent(ev) })
        }
        dispatchTransformEnd(viewport)
        expect(onTrigger).toHaveBeenCalledTimes(1)
        expect(onTrigger).toHaveBeenCalledWith("c3")
        expect(view.getByTestId("card-c4")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")
        expect(viewport).not.toHaveAttribute("data-deck-commit")
        expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")

        // 8) [P0-2] ArrowRight during 190ms exit flushes c4's committed mark-read once without skipping c5.
        swipePointer(view.getByTestId("header-c4"), 180, 300, 180, 195, { pointerId: 21 })
        expect(viewport).toHaveAttribute("data-deck-commit", "up")
        fireEvent.keyDown(view.getByTestId(tid.inboxUnreadDeck), { key: "ArrowRight" })
        expect(onTrigger).toHaveBeenCalledTimes(2)
        expect(onTrigger).toHaveBeenLastCalledWith("c4")
        expect(view.getByTestId("card-c5")).toBeInTheDocument()
        expect(viewport).toHaveAttribute("data-deck-phase", "idle")

        const mountSingleSwipeUp = (id: string, label: string, trigger: () => void) => {
          const v = render(makeArticleDeck([{ id, label }], 0, vi.fn(), {
            onSwipeUpAction: trigger,
            renderCard: (item) => (
              <article data-testid={`card-${item.id}`} data-slot="inbox-deck-card">
                <header data-slot="inbox-card-header" data-testid={`header-${item.id}`}>{item.label}</header>
              </article>
            ),
          }))
          const vp = v.container.querySelector<HTMLElement>("[data-deck-phase]")!
          return { v, vp, restore: mockElementGeometry(vp, { clientWidth: 358, offsetWidth: 358 }) }
        }

        // 9) [P0-2] Unmounting deck during 190ms exit flushes committed mark-read once (never drops it).
        const unmountTrigger = vi.fn()
        const u = mountSingleSwipeUp("u1", "unmount-test", unmountTrigger)
        try {
          swipePointer(u.v.getByTestId("header-u1"), 180, 300, 180, 190, { pointerId: 22 })
          expect(unmountTrigger).not.toHaveBeenCalled()
          u.v.unmount()
          expect(unmountTrigger).toHaveBeenCalledTimes(1)
        } finally { u.restore() }

        // 10) If onTrigger does not remove the active card (e.g. pending/rolled-back), the fallback reset timer returns deck to idle.
        const stayTrigger = vi.fn()
        const s = mountSingleSwipeUp("stay-1", "stay", stayTrigger)
        try {
          swipePointer(s.v.getByTestId("header-stay-1"), 180, 300, 180, 190, { pointerId: 23 })
          expect(s.vp).toHaveAttribute("data-deck-phase", "settling")
          expect(s.vp).toHaveAttribute("data-deck-commit", "up")
          dispatchTransformEnd(s.vp)
          expect(stayTrigger).toHaveBeenCalledTimes(1)
          act(() => { vi.advanceTimersByTime(150) })
          expect(s.vp).toHaveAttribute("data-deck-phase", "idle")
        } finally { s.restore(); s.v.unmount() }
      } finally {
        restoreGeom()
      }
    } finally {
      matchMediaSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("hands off preview scroll-bottom to swipe-up and guards protected controls, focus, and scroll", () => {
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
                <div
                  data-slot="scroll-area-viewport"
                  data-testid={`scroller-${item.id}`}
                  style={{ overflowY: "auto" }}
                >
                  <div data-testid={`message-body-${item.id}`}>Message line</div>
                  <div
                    data-streamdown="code-block-body"
                    data-testid={`code-scroll-${item.id}`}
                    style={{ overflowY: "auto" }}
                  >
                    <span data-testid={`code-line-${item.id}`}>const x = 1</span>
                  </div>
                  <div role="slider" aria-valuenow={50} data-testid={`slider-${item.id}`} />
                  <div data-swipe-ignore="" data-testid={`ignored-embed-${item.id}`}>Chart</div>
                  <div data-base-ui-swipe-ignore="" data-testid={`base-ignore-all-${item.id}`}>Swipe ignore</div>
                  <div data-base-ui-swipe-ignore="y" data-testid={`base-ignore-y-${item.id}`}>Swipe ignore Y</div>
                  <div data-genui-surface="" data-testid={`genui-surface-${item.id}`}>GenUI</div>
                  <div data-html-preview="" data-testid={`html-preview-${item.id}`}>HTML preview</div>
                  <iframe title="Preview" data-testid={`preview-iframe-${item.id}`} />
                  <video data-testid={`preview-video-${item.id}`} />
                  <input data-testid={`preview-input-${item.id}`} aria-label="Inline filter" />
                </div>
              </div>
              <div data-slot="inbox-card-footer">
                <div data-slot="inbox-reply-composer" data-swipe-ignore="">
                  <div data-testid={`draft-scroll-${item.id}`} style={{ overflowY: "auto" }}>
                    <input data-testid={`input-${item.id}`} aria-label="Reply" />
                  </div>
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
    const messageBody = view.getByTestId("message-body-c1")
    const codeScroller = view.getByTestId("code-scroll-c1")
    const codeLine = view.getByTestId("code-line-c1")
    const slider = view.getByTestId("slider-c1")
    const ignoredEmbed = view.getByTestId("ignored-embed-c1")
    const baseIgnoreAll = view.getByTestId("base-ignore-all-c1")
    const baseIgnoreY = view.getByTestId("base-ignore-y-c1")
    const genuiSurface = view.getByTestId("genui-surface-c1")
    const htmlPreview = view.getByTestId("html-preview-c1")
    const previewIframe = view.getByTestId("preview-iframe-c1")
    const previewVideo = view.getByTestId("preview-video-c1")
    const previewInput = view.getByTestId("preview-input-c1")
    const input = view.getByTestId("input-c1")
    const editableHost = view.getByTestId("editable-host-c1")
    const draftScroll = view.getByTestId("draft-scroll-c1")
    const select = view.getByTestId("select-c1")

    const expectIdleSwipeUp = (target: Element, startY: number, endY: number, pointerId: number) => {
      dispatchPointer(target, "pointerdown", { clientX: 180, clientY: startY, pointerId, timeStamp: 100 })
      dispatchPointer(target, "pointermove", { clientX: 180, clientY: endY, pointerId, timeStamp: 250 })
      expect(viewport).toHaveAttribute("data-deck-phase", "idle")
      dispatchPointer(target, "pointerup", { clientX: 180, clientY: endY, pointerId, timeStamp: 300 })
    }
    const checkTouchMovePrevented = (
      target: HTMLElement,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      prevented: boolean,
    ) => {
      fireNativeTouch(target, "touchstart", [{ clientX: x1, clientY: y1 }])
      const ev = fireNativeTouch(target, "touchmove", [{ clientX: x2, clientY: y2 }])
      expect(ev.defaultPrevented).toBe(prevented)
      fireNativeTouch(target, "touchend", [])
    }

    // 1a) Non-overflowing preview area starts swipe-up cleanly with 0px jump at lock frame.
    const restoreShort = mockElementGeometry(previewScroller, { clientHeight: 240, scrollHeight: 240 })
    try {
      dispatchPointer(messageBody, "pointerdown", { clientX: 180, clientY: 400, pointerId: 1, timeStamp: 1000 })
      dispatchPointer(messageBody, "pointermove", { clientX: 180, clientY: 394, pointerId: 1, timeStamp: 1020 })
      expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
      expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")
      dispatchPointer(messageBody, "pointermove", { clientX: 180, clientY: 364, pointerId: 1, timeStamp: 1200 })
      expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("-30px")
      dispatchPointer(messageBody, "pointerup", { clientX: 180, clientY: 364, pointerId: 1, timeStamp: 1250 })
      expect(viewport).toHaveAttribute("data-deck-phase", "idle")
      checkTouchMovePrevented(messageBody, 180, 400, 180, 380, true)
      checkTouchMovePrevented(messageBody, 180, 400, 180, 440, false)
    } finally {
      restoreShort()
    }

    // 1b) Overflowing preview scroller (incl. nested code block): yields unless ALL vertical scrollers are at bottom.
    const restoreTall = mockElementGeometry(previewScroller, { clientHeight: 200, scrollHeight: 460 })
    const restoreCode = mockElementGeometry(codeScroller, { clientHeight: 80, scrollHeight: 200 })
    try {
      // Outer scroller not at bottom -> yields to native scroll (idle, touchmove not prevented).
      previewScroller.scrollTop = 100
      expectIdleSwipeUp(messageBody, 400, 320, 102)
      checkTouchMovePrevented(messageBody, 180, 400, 180, 360, false)

      // Nested scrollers: inner code block at bottom while outer preview is NOT at bottom -> stays idle.
      previewScroller.scrollTop = 0
      codeScroller.scrollTop = 120
      expectIdleSwipeUp(codeLine, 400, 300, 105)
      checkTouchMovePrevented(codeLine, 180, 400, 180, 360, false)

      // Outer at bottom while inner code block is NOT at bottom -> stays idle.
      previewScroller.scrollTop = 260
      codeScroller.scrollTop = 0
      expectIdleSwipeUp(codeLine, 400, 300, 106)
      checkTouchMovePrevented(codeLine, 180, 400, 180, 360, false)

      // Both inner and outer scrollers at bottom edge -> transitions into dragging-up from 0px.
      previewScroller.scrollTop = 259
      codeScroller.scrollTop = 120
      dispatchPointer(codeLine, "pointerdown", { clientX: 180, clientY: 400, pointerId: 103, timeStamp: 2000 })
      dispatchPointer(codeLine, "pointermove", { clientX: 180, clientY: 394, pointerId: 103, timeStamp: 2020 })
      expect(viewport).toHaveAttribute("data-deck-phase", "dragging-up")
      expect(viewport.style.getPropertyValue("--deck-front-y")).toBe("0px")
      dispatchPointer(codeLine, "pointerup", { clientX: 180, clientY: 394, pointerId: 103, timeStamp: 2200 })
      checkTouchMovePrevented(codeLine, 180, 400, 180, 380, true)

      // Downward drag from bottom edge still yields (idle, touchmove not prevented).
      expectIdleSwipeUp(messageBody, 400, 460, 104)
      checkTouchMovePrevented(messageBody, 180, 400, 180, 450, false)
    } finally {
      restoreCode()
      restoreTall()
    }

    // 2) Protected controls, embedded media/surfaces, and preview inputs stay fail-closed.
    expectIdleSwipeUp(alertBanner, 240, 120, 101)
    expectIdleSwipeUp(select, 200, 90, 2)
    expectIdleSwipeUp(slider, 360, 240, 201)
    expectIdleSwipeUp(ignoredEmbed, 360, 240, 202)
    expectIdleSwipeUp(baseIgnoreAll, 360, 240, 203)
    expectIdleSwipeUp(baseIgnoreY, 360, 240, 204)
    expectIdleSwipeUp(genuiSurface, 360, 240, 205)
    expectIdleSwipeUp(htmlPreview, 360, 240, 206)
    expectIdleSwipeUp(previewIframe, 360, 240, 207)
    expectIdleSwipeUp(previewVideo, 360, 240, 208)
    expectIdleSwipeUp(previewInput, 360, 240, 209)
    expect(onTrigger).not.toHaveBeenCalled()

    // 3) Vertically overflowing footer scroller not at bottom yields to native scroll.
    const restoreScroll = mockElementGeometry(draftScroll, { clientHeight: 40, scrollHeight: 140 })
    try {
      draftScroll.scrollTop = 0
      expectIdleSwipeUp(input, 500, 380, 3)
    } finally {
      restoreScroll()
    }

    // 4) Focused input and focused isContentEditable element disable swipe-up even from card header.
    input.focus()
    expectIdleSwipeUp(header, 200, 80, 4)
    input.blur()

    Object.defineProperty(editableHost, "isContentEditable", { value: true, configurable: true })
    editableHost.focus()
    expectIdleSwipeUp(header, 200, 80, 41)
    editableHost.blur()

    // 4b) Async focus moving into input AFTER pointerdown but BEFORE vertical-up lock blocks lock in onPointerMove.
    dispatchPointer(header, "pointerdown", { clientX: 180, clientY: 200, pointerId: 42 })
    input.focus()
    dispatchPointer(header, "pointermove", { clientX: 180, clientY: 80, pointerId: 42 })
    expect(viewport).toHaveAttribute("data-deck-phase", "idle")
    dispatchPointer(header, "pointerup", { clientX: 180, clientY: 80, pointerId: 42 })
    input.blur()

    // 4c) Active text selection disables swipe-up.
    const selSpy = vi.spyOn(document, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
    } as unknown as Selection)
    try {
      expectIdleSwipeUp(header, 200, 80, 43)
    } finally {
      selSpy.mockRestore()
    }

    // 5) Keyboard-expanded ancestor disables swipe-up.
    const host = view.getByTestId("outer-host")
    host.setAttribute("data-inbox-keyboard-expanded", "true")
    expectIdleSwipeUp(header, 200, 80, 5)
    host.removeAttribute("data-inbox-keyboard-expanded")

    // 6) Open portaled child overlay disables swipe-up.
    const dialog = document.createElement("div")
    dialog.setAttribute("data-slot", "dialog-content")
    document.body.appendChild(dialog)
    try {
      expectIdleSwipeUp(header, 200, 80, 6)
    } finally {
      dialog.remove()
    }

    // 7) Downward drag on header yields (leaves phase idle for outer drawer dismiss),
    //    and horizontal edge swipe on first card rubber-bands without advancing.
    expectIdleSwipeUp(header, 200, 340, 7)

    dispatchPointer(header, "pointerdown", { clientX: 120, clientY: 200, pointerId: 8 })
    dispatchPointer(header, "pointermove", { clientX: 220, clientY: 202, pointerId: 8 })
    expect(viewport).toHaveAttribute("data-deck-phase", "dragging")
    expect(Number.parseFloat(viewport.style.getPropertyValue("--deck-front-x"))).toBeGreaterThan(0)
    dispatchPointer(header, "pointermove", { clientX: 120, clientY: 202, pointerId: 8 })
    expect(viewport).not.toHaveAttribute("data-deck-dir")
    expect(viewport.style.getPropertyValue("--deck-front-x")).toBe("0px")
    dispatchPointer(header, "pointerup", { clientX: 120, clientY: 202, pointerId: 8 })

    // 8) Native touchmove calls preventDefault on vertical-up from header, never on alert or downward drag.
    checkTouchMovePrevented(header, 180, 220, 175, 220, true)
    checkTouchMovePrevented(header, 180, 220, 180, 200, true)
    checkTouchMovePrevented(header, 180, 220, 180, 250, false)
    checkTouchMovePrevented(alertBanner, 180, 240, 180, 200, false)

    expect(onTrigger).not.toHaveBeenCalled()
    expect(onActiveIndexChange).not.toHaveBeenCalled()
  })

  it("wires InboxPopover swipe-up mark-read strictly for mobile markable unread cards, proves real exit-ghost suppression across non-removal re-renders & error rollback, and disables on desktop, needsInput, Todo, and Marked", async () => {
    let mobileMatches = true
    const matchMediaSpy = mockMatchMedia((media) => (media.includes("max-width: 639px") ? mobileMatches : false))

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
      const waitForMeasure = () =>
        act(async () => {
          await new Promise((resolveTimer) => window.setTimeout(resolveTimer, 20))
        })
      const swipeUpFrontCard = async (pointerId: number) => {
        const hdr = mobileView.container.querySelector<HTMLElement>(
          '[data-deck-slot="0"] [data-slot="inbox-card-header"]',
        )!
        startPointerDrag(hdr, 180, 260, 180, 150, { pointerId })
        await act(async () => {
          dispatchPointer(hdr, "pointerup", { clientX: 180, clientY: 150, pointerId })
        })
      }

      // Let useInboxCardExit's rAF measureNow cache the card box.
      await waitForMeasure()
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
      await waitForMeasure()

      // 2) Swipe up on ch2 with deferred removal + non-removal re-render in between -> STILL suppresses ghost!
      deferRemoval = true
      await swipeUpFrontCard(1)
      expect(onMarkChannelRead).toHaveBeenCalledWith("ch2", 8)
      // Non-removal items update while ch2 is still active must NOT prematurely clear suppressExitKeyRef.
      act(() => { triggerNonRemovalRerender?.() })
      act(() => { removeActiveNow?.() })
      expect(mobileView.container.querySelector('[data-inbox-exit-ghost="true"]')).toBeNull()
      deferRemoval = false

      // Measure ch3 box.
      await waitForMeasure()

      // 3) Rejected swipe-up on ch3 clears suppressExitKeyRef so a subsequent checkmark click STILL spawns the ghost.
      rejectNextMark = true
      await swipeUpFrontCard(2)
      expect(onMarkChannelRead).toHaveBeenCalledWith("ch3", 5)
      const markCh3Btn = mobileView.getByTestId(tid.inboxMarkChannelRead("ch3"))
      dispatchPointer(markCh3Btn, "pointerdown", { clientX: 340, clientY: 220, pointerId: 3 })
      dispatchPointer(markCh3Btn, "pointerup", { clientX: 340, clientY: 220, pointerId: 3 })
      await act(async () => {
        fireEvent.click(markCh3Btn)
      })
      expect(mobileView.container.querySelector('[data-inbox-exit-ghost="true"]')).not.toBeNull()
      act(() => { animateCalls.pop()?.animation.onfinish?.() })

      const popover = (overrides: Partial<React.ComponentProps<typeof InboxPopover>>) => (
        <InboxPopover
          unreads={[]}
          unreadDms={[]}
          mentions={[]}
          marked={[]}
          hasProjectedUnreads
          hasProjectedMentions={false}
          onMarkChannelRead={onMarkChannelRead}
          renderUnreadMessages={() => <div>Unread body</div>}
          {...overrides}
        />
      )

      // B) Mobile + Todo card -> no swipe-up cue.
      mobileView.rerender(popover({ todos: [todoFixture], renderUnreadMessages: () => <div>Todo body</div> }))
      expect(mobileView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).toBeNull()

      // C) Mobile + Marked tab -> no swipe-up cue.
      mobileView.rerender(popover({
        activeTab: "marked",
        unreads: [serverFixture],
        marked: [{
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
        }],
      }))
      expect(mobileView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).toBeNull()

      // D) Pure projection coverage for all UnreadDeckEntry kinds (including todo).
      const dmEntry = {
        kind: "dm" as const,
        key: "dm:d1",
        dm: {
          channelId: "d1",
          otherUserId: "u2",
          otherUserName: "Bob",
          otherUserDiscriminator: "0001",
          otherUserAvatar: "B",
          otherUserAvatarVersion: 0,
          lastMessageAt: "2026-10-21T09:00:00Z",
          unreadCount: 1,
          lastUnreadSeq: 9,
        },
      }
      const childEntry = {
        kind: "child" as const,
        key: "child:th1",
        server: serverFixture,
        channel: serverFixture.channels[0]!,
        child: {
          channelId: "th1",
          channelName: "thread",
          type: "thread" as const,
          lastMessageAt: "2026-10-21T09:00:00Z",
          unreadCount: 1,
          lastUnreadSeq: 4,
          mentionCount: 0,
        },
      }
      const todoEntry = { kind: "todo" as const, key: todoFixture.id, todo: todoFixture }
      expect(resolveMarkableUnreadTarget(null)).toBeNull()
      expect(resolveMarkableUnreadTarget(todoEntry)).toBeNull()
      expect(resolveMarkableUnreadTarget(dmEntry)).toEqual({ channelId: "d1", throughSeq: 9 })
      expect(resolveMarkableUnreadTarget(childEntry)).toEqual({ channelId: "th1", throughSeq: 4 })

      expect(unreadEntryChannelId(dmEntry)).toBe("d1")
      expect(unreadEntryChannelId({
        kind: "channel",
        key: "ch:ch1",
        server: serverFixture,
        channel: serverFixture.channels[0]!,
      })).toBe("ch1")
      expect(unreadEntryChannelId(childEntry)).toBe("th1")
      expect(unreadEntryChannelId(todoEntry)).toBe(todoFixture.channelId)

      // F) Desktop (>= 640px) -> no swipe-up cue even on markable unread card.
      mobileMatches = false
      const desktopView = render(popover({ unreads: [serverFixture] }))
      expect(desktopView.container.querySelector('[data-slot="inbox-swipe-up-cue"]')).toBeNull()
    } finally {
      HTMLElement.prototype.animate = origAnimate
      HTMLElement.prototype.getBoundingClientRect = origGetRect
      matchMediaSpy.mockRestore()
    }
  })

  it("handles null transition slots, non-transform events, and blur/visibility aborts", () => {
    const onComplete = vi.fn()
    expect(watchDeckTransformTransition(null, onComplete)).toBeNull()
    const slot = document.createElement("div")
    const stopWatch = watchDeckTransformTransition(slot, onComplete)!
    const opacityEv = Object.assign(new Event("transitionend"), { propertyName: "opacity" })
    slot.dispatchEvent(opacityEv)
    expect(onComplete).not.toHaveBeenCalled()
    const transformEv = Object.assign(new Event("transitionend"), { propertyName: "transform" })
    slot.dispatchEvent(transformEv)
    expect(onComplete).toHaveBeenCalledOnce()
    stopWatch()

    const onAbort = vi.fn()
    const stopBlur = attachDeckBlurGuard(onAbort)
    window.dispatchEvent(new Event("blur"))
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(onAbort).toHaveBeenCalledTimes(2)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    stopBlur()
  })

  it("keeps rear-card hit-zone stationary on hover without inner-button leave flicker", () => {
    const fiveItems = [...ITEMS, { id: "c5", label: "ops" }]
    const onActiveIndexChange = vi.fn()
    const view = render(makeArticleDeck(fiveItems, 2, onActiveIndexChange))
    const viewport = getDeckViewport(view)

    const activeSlot = view.container.querySelector<HTMLElement>('[data-deck-slot="0"]')!
    const activeVisual = activeSlot.firstElementChild as HTMLElement
    expect(activeVisual.className).not.toContain("pointer-events-none")
    expect(activeVisual.className).not.toContain("deckSlotVisual")
    expect(activeSlot.querySelector("button")).toBeNull()

    const cases: Array<{ slot: string; hover: string; testId?: string; expectedIndex: number }> = [
      { slot: "1", hover: "next", testId: tid.inboxDeckNext, expectedIndex: 3 },
      { slot: "-1", hover: "prev", testId: tid.inboxDeckPrev, expectedIndex: 1 },
      { slot: "2", hover: "next-2", expectedIndex: 4 },
      { slot: "-2", hover: "prev-2", expectedIndex: 0 },
    ]
    for (const { slot, hover, testId, expectedIndex } of cases) {
      const slotEl = view.container.querySelector<HTMLElement>(`[data-deck-slot="${slot}"]`)!
      const visualEl = slotEl.firstElementChild as HTMLElement
      const peekBtn = slotEl.querySelector<HTMLButtonElement>("button")!
      expect(visualEl.className).toContain("pointer-events-none")
      expect(visualEl.className).toContain("deckSlotVisual")
      expect(visualEl).toHaveAttribute("aria-hidden", "true")
      // Keep the semantic peek button anchored to the unobstructed top strip (never inset-0 behind slot 0)
      expect(peekBtn.className).toContain("inset-x-0")
      expect(peekBtn.className).toContain("top-0")
      expect(peekBtn.className).toContain("h-7")
      expect(peekBtn.className).toContain("rounded-t-3xl")
      expect(peekBtn.className).not.toContain("inset-0")
      if (testId) expect(peekBtn).toHaveAttribute("data-testid", testId)

      fireEvent.mouseEnter(slotEl)
      expect(viewport).toHaveAttribute("data-deck-hover", hover)
      // Moving from the inner peek button into its parent .deckSlot must not drop data-deck-hover
      fireEvent.mouseLeave(peekBtn, { relatedTarget: slotEl })
      expect(viewport).toHaveAttribute("data-deck-hover", hover)
      fireEvent.mouseLeave(slotEl)
      expect(viewport).not.toHaveAttribute("data-deck-hover")

      // Clicking the unobstructed top peek button triggers exactly one step (stopPropagation prevents double-fire)
      onActiveIndexChange.mockClear()
      fireEvent.click(peekBtn)
      expect(onActiveIndexChange).toHaveBeenCalledTimes(1)
      expect(onActiveIndexChange).toHaveBeenCalledWith(expectedIndex)

      // Clicking stationary .deckSlot directly (exposed flank / lower-corner hit-zone) also steps once cleanly
      onActiveIndexChange.mockClear()
      fireEvent.click(slotEl)
      expect(onActiveIndexChange).toHaveBeenCalledTimes(1)
      expect(onActiveIndexChange).toHaveBeenCalledWith(expectedIndex)
    }
  })
})
