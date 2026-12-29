import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { InboxDeckCardScrollPreview, InboxUnreadIndicator } from "./inbox-unread-indicator"

vi.mock("@/components/ui/number-ticker", () => ({ NumberTicker: ({ value }: { value: number }) => createElement("span", { "data-testid": "count" }, value) }))

describe("Inbox unread indicator", () => {
  it("retracts on open, re-enters on close, updates count, and retains the outgoing digit on clear", () => {
    const view = render(createElement(InboxUnreadIndicator, { count: 0, open: false }))
    const indicator = () => view.container.querySelector('[data-slot="inbox-unread-indicator"]')!
    expect(indicator()).toHaveAttribute("data-unread", "false")
    for (const count of [1, 9, 10, 99, 2]) {
      view.rerender(createElement(InboxUnreadIndicator, { count, open: false }))
      expect(indicator()).toHaveAttribute("data-unread", "true")
      expect(view.getByTestId("count")).toHaveTextContent(String(count))
    }
    view.rerender(createElement(InboxUnreadIndicator, { count: 2, open: true }))
    expect(indicator()).toHaveAttribute("data-unread", "false")
    view.rerender(createElement(InboxUnreadIndicator, { count: 2, open: false }))
    expect(indicator()).toHaveAttribute("data-unread", "true")
    view.rerender(createElement(InboxUnreadIndicator, { count: 0, open: false }))
    expect(indicator()).toHaveAttribute("data-unread", "false")
    expect(view.getByTestId("count")).toHaveTextContent("2")
  })

  it("shows an ellipsis for incomplete or overflowing counts and restores exact numbers", () => {
    const view = render(createElement(InboxUnreadIndicator, { count: 7, partial: true, open: false }))
    const ellipsis = () => view.container.querySelector('[data-slot="inbox-unread-ellipsis"]')
    expect(ellipsis()).not.toBeNull()
    expect(view.queryByTestId("count")).toBeNull()
    view.rerender(createElement(InboxUnreadIndicator, { count: 99, open: false }))
    expect(ellipsis()).toBeNull()
    expect(view.getByTestId("count")).toHaveTextContent("99")
    view.rerender(createElement(InboxUnreadIndicator, { count: 100, open: false }))
    expect(ellipsis()).not.toBeNull()
    expect(view.queryByTestId("count")).toBeNull()
    view.rerender(createElement(InboxUnreadIndicator, { count: 0, open: false }))
    expect(ellipsis()).not.toBeNull()
    view.rerender(createElement(InboxUnreadIndicator, { count: 12, open: false }))
    expect(ellipsis()).toBeNull()
    expect(view.getByTestId("count")).toHaveTextContent("12")
  })

  it("applies scroll-fade-y scroll-fade-4 and bottom padding to the active deck preview viewport", () => {
    const ScrollPreviewHost = InboxDeckCardScrollPreview as React.ComponentType<{
      isActive: boolean
      isPreviewOnly: boolean
      contentClassName?: string
      children?: React.ReactNode
    }>
    const view = render(
      createElement(
        ScrollPreviewHost,
        {
          isActive: true,
          isPreviewOnly: false,
          contentClassName: "px-3.5",
        },
        createElement("div", null, "Preview body"),
      ),
    )
    const viewport = view.container.querySelector('[data-slot="scroll-area-viewport"]')!
    const content = view.container.querySelector('[data-slot="scroll-area-content"]')!
    expect(viewport).toHaveClass("scroll-fade-y", "scroll-fade-4")
    expect(content).toHaveClass("px-3.5", "pb-4")
  })

  it("renders static pure-CSS vellum message silhouettes on preview-only rear cards with zero skeleton slots", () => {
    const ScrollPreviewHost = InboxDeckCardScrollPreview as React.ComponentType<{
      isActive: boolean
      isPreviewOnly: boolean
      contentClassName?: string
      children?: React.ReactNode
    }>
    const view = render(
      createElement(
        ScrollPreviewHost,
        {
          isActive: false,
          isPreviewOnly: true,
          contentClassName: "px-3.5",
        },
        createElement("div", null, "Hidden body"),
      ),
    )
    const preview = view.container.querySelector('[data-slot="inbox-card-preview"]')!
    expect(preview).toHaveAttribute("data-preview-frosted", "true")
    expect(preview).toHaveAttribute("aria-hidden", "true")
    expect(preview.querySelectorAll("[data-row-index]")).toHaveLength(5)
    expect(preview.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
    expect(preview.textContent).toBe("")
  })
})
