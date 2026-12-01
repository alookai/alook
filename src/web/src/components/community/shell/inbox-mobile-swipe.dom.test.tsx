import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { InboxSwipeTabsHost } from "./inbox-mobile-swipe"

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

describe("Inbox mobile tab swipe", () => {
  it("switches tabs on horizontal touch swipe anywhere on cards and ignores vertical scrolling", () => {
    const onSelectTab = vi.fn()
    const view = render(
      <InboxSwipeTabsHost
        tabs={["unreads", "todo", "marked"] as const}
        activeTab="todo"
        onSelectTab={onSelectTab}
      >
        <article data-testid="card-body">general</article>
      </InboxSwipeTabsHost>,
    )
    const card = view.getByTestId("card-body")

    dispatchPointer(card, "pointerdown", { clientX: 200, clientY: 200 })
    dispatchPointer(card, "pointermove", { clientX: 212, clientY: 290 })
    dispatchPointer(card, "pointerup", { clientX: 212, clientY: 290 })
    expect(onSelectTab).not.toHaveBeenCalled()

    dispatchPointer(card, "pointerdown", { clientX: 220, clientY: 200, pointerId: 2 })
    dispatchPointer(card, "pointermove", { clientX: 140, clientY: 204, pointerId: 2 })
    dispatchPointer(card, "pointerup", { clientX: 140, clientY: 204, pointerId: 2 })
    expect(onSelectTab).toHaveBeenCalledWith("marked")

    onSelectTab.mockClear()
    dispatchPointer(card, "pointerdown", { clientX: 100, clientY: 200, pointerId: 3 })
    dispatchPointer(card, "pointermove", { clientX: 190, clientY: 202, pointerId: 3 })
    dispatchPointer(card, "pointerup", { clientX: 190, clientY: 202, pointerId: 3 })
    expect(onSelectTab).toHaveBeenCalledWith("unreads")
  })

  it("ignores left-edge back swipes, form inputs, and mouse drags", () => {
    const onSelectTab = vi.fn()
    const view = render(
      <InboxSwipeTabsHost
        tabs={["unreads", "todo", "marked"] as const}
        activeTab="todo"
        onSelectTab={onSelectTab}
      >
        <div data-testid="pane">
          <input data-testid="reply-input" />
        </div>
      </InboxSwipeTabsHost>,
    )
    const pane = view.getByTestId("pane")
    const input = view.getByTestId("reply-input")

    dispatchPointer(pane, "pointerdown", { clientX: 12, clientY: 200, pointerId: 1 })
    dispatchPointer(pane, "pointermove", { clientX: 140, clientY: 202, pointerId: 1 })
    dispatchPointer(pane, "pointerup", { clientX: 140, clientY: 202, pointerId: 1 })
    expect(onSelectTab).not.toHaveBeenCalled()

    dispatchPointer(input, "pointerdown", { clientX: 240, clientY: 200, pointerId: 2 })
    dispatchPointer(input, "pointermove", { clientX: 140, clientY: 202, pointerId: 2 })
    dispatchPointer(input, "pointerup", { clientX: 140, clientY: 202, pointerId: 2 })
    expect(onSelectTab).not.toHaveBeenCalled()

    dispatchPointer(pane, "pointerdown", { clientX: 240, clientY: 200, pointerId: 3, pointerType: "mouse" })
    dispatchPointer(pane, "pointermove", { clientX: 140, clientY: 202, pointerId: 3, pointerType: "mouse" })
    dispatchPointer(pane, "pointerup", { clientX: 140, clientY: 202, pointerId: 3, pointerType: "mouse" })
    expect(onSelectTab).not.toHaveBeenCalled()
  })
})
