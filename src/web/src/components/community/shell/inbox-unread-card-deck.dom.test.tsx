import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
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
    expect(deck).toHaveAttribute("data-base-ui-swipe-ignore", "")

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
})
