import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { InboxSwipeCard, InboxSwipeTabsHost } from "./inbox-mobile-swipe"

function dispatchTouchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  { clientX, clientY, pointerId = 1 }: { clientX: number; clientY: number; pointerId?: number },
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: "touch" },
    isPrimary: { value: true },
    clientX: { value: clientX },
    clientY: { value: clientY },
  })
  fireEvent(target, event)
}

describe("Inbox mobile swipe gestures", () => {
  it("switches tabs on horizontal swipe and ignores vertical scrolling", () => {
    const onSelectTab = vi.fn()
    const view = render(
      <InboxSwipeTabsHost
        tabs={["unreads", "todo", "marked"] as const}
        activeTab="todo"
        onSelectTab={onSelectTab}
      >
        <div data-testid="pane">Body</div>
      </InboxSwipeTabsHost>,
    )
    const pane = view.getByTestId("pane")

    // Vertical scroll gesture should NOT switch tabs
    dispatchTouchPointer(pane, "pointerdown", { clientX: 200, clientY: 200 })
    dispatchTouchPointer(pane, "pointermove", { clientX: 212, clientY: 290 })
    dispatchTouchPointer(pane, "pointerup", { clientX: 212, clientY: 290 })
    expect(onSelectTab).not.toHaveBeenCalled()

    // Swipe left advances to "marked"
    dispatchTouchPointer(pane, "pointerdown", { clientX: 240, clientY: 200, pointerId: 2 })
    dispatchTouchPointer(pane, "pointermove", { clientX: 160, clientY: 204, pointerId: 2 })
    dispatchTouchPointer(pane, "pointerup", { clientX: 160, clientY: 204, pointerId: 2 })
    expect(onSelectTab).toHaveBeenCalledWith("marked")

    // Swipe right goes back to "unreads"
    onSelectTab.mockClear()
    dispatchTouchPointer(pane, "pointerdown", { clientX: 100, clientY: 200, pointerId: 3 })
    dispatchTouchPointer(pane, "pointermove", { clientX: 190, clientY: 202, pointerId: 3 })
    dispatchTouchPointer(pane, "pointerup", { clientX: 190, clientY: 202, pointerId: 3 })
    expect(onSelectTab).toHaveBeenCalledWith("unreads")
  })

  it("reveals card action on medium swipe-left, triggers on full swipe-left, and yields right swipe to tab switch", () => {
    const onSelectTab = vi.fn()
    const onAction = vi.fn()
    const view = render(
      <InboxSwipeTabsHost
        tabs={["unreads", "todo", "marked"] as const}
        activeTab="todo"
        onSelectTab={onSelectTab}
      >
        <InboxSwipeCard
          cardId="c1"
          testId="card-wrap"
          actionLabel="Read"
          actionAriaLabel="Mark general read"
          actionIcon={<span>✓</span>}
          onAction={onAction}
        >
          <div data-testid="card-body">general</div>
        </InboxSwipeCard>
      </InboxSwipeTabsHost>,
    )

    const wrap = view.getByTestId("card-wrap")
    vi.spyOn(wrap, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 360, bottom: 64, width: 360, height: 64, toJSON: () => ({}),
    })
    const body = view.getByTestId("card-body")

    // Medium swipe-left reveals action button without firing immediately
    dispatchTouchPointer(body, "pointerdown", { clientX: 220, clientY: 32, pointerId: 1 })
    dispatchTouchPointer(body, "pointermove", { clientX: 156, clientY: 34, pointerId: 1 })
    dispatchTouchPointer(body, "pointerup", { clientX: 156, clientY: 34, pointerId: 1 })
    expect(wrap).toHaveAttribute("data-swipe-open", "true")
    expect(onAction).not.toHaveBeenCalled()
    expect(onSelectTab).not.toHaveBeenCalled()

    // Clicking revealed action fires onAction and closes tray
    fireEvent.click(view.getByRole("button", { name: "Mark general read" }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(wrap).not.toHaveAttribute("data-swipe-open")

    // Full swipe-left commits directly
    onAction.mockClear()
    dispatchTouchPointer(body, "pointerdown", { clientX: 280, clientY: 32, pointerId: 2 })
    dispatchTouchPointer(body, "pointermove", { clientX: 140, clientY: 32, pointerId: 2 })
    dispatchTouchPointer(body, "pointerup", { clientX: 140, clientY: 32, pointerId: 2 })
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onSelectTab).not.toHaveBeenCalled()

    // Right swipe on closed card switches to previous tab ("unreads")
    dispatchTouchPointer(body, "pointerdown", { clientX: 100, clientY: 32, pointerId: 3 })
    dispatchTouchPointer(body, "pointermove", { clientX: 190, clientY: 33, pointerId: 3 })
    dispatchTouchPointer(body, "pointerup", { clientX: 190, clientY: 33, pointerId: 3 })
    expect(onSelectTab).toHaveBeenCalledWith("unreads")

    // Right-edge swipe-left advances to next tab ("marked") instead of swiping card
    onSelectTab.mockClear()
    onAction.mockClear()
    dispatchTouchPointer(body, "pointerdown", { clientX: 350, clientY: 32, pointerId: 4 })
    dispatchTouchPointer(body, "pointermove", { clientX: 240, clientY: 32, pointerId: 4 })
    dispatchTouchPointer(body, "pointerup", { clientX: 240, clientY: 32, pointerId: 4 })
    expect(onSelectTab).toHaveBeenCalledWith("marked")
    expect(onAction).not.toHaveBeenCalled()
  })
})
