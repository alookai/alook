import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import type { Msg } from "@/lib/community/models/message"
import { MessageList } from "./list/message-list"
import { tid } from "@/lib/community/testids"

const markedHookCalls = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/community/use-message-marked", () => ({
  useMessageMarked: (messageId: string, enabled: boolean) => {
    markedHookCalls(messageId, enabled)
    return { data: { marked: false } }
  },
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: () => ({ userId: "u1", name: "Alice", discriminator: "", avatar: "A", avatarVersion: 0 }),
  useCanonicalCommunityIdentity: () => ({ userId: "u1", name: "Alice", discriminator: "", avatar: "A", avatarVersion: 0 }),
}))
vi.mock("./emoji-picker-interactive", async () => {
  const ReactModule = await import("react")
  return { default: ({ onPick }: { onPick: (emoji: string) => void }) =>
    ReactModule.createElement("button", { onClick: () => onPick("🎉") }, "Pick celebration") }
})

function makeMessages(count: number): Msg[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m${index}`,
    seq: index + 1,
    type: "chat",
    authorId: "u1",
    authorName: "Alice",
    content: `Plain message ${index}`,
    createdAt: new Date(index * 60_000).toISOString(),
  }))
}

describe("MessageList shared overlay host", () => {
  beforeEach(() => {
    markedHookCalls.mockClear()
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} })
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("mounts zero per-row menus or mark observers on idle rows and keeps at most one hover toolbar", async () => {
    const onCopy = vi.fn()
    const onMark = vi.fn()
    const onReply = vi.fn()
    const view = renderCommunity(
      <MessageList
        channel="general"
        messages={makeMessages(30)}
        onOpenThread={() => {}}
        onCopy={onCopy}
        onMark={onMark}
        onReply={onReply}
      />,
    )

    expect(view.container.querySelectorAll('[data-slot="context-menu-trigger"]')).toHaveLength(0)
    expect(view.container.querySelectorAll('[data-slot="dropdown-menu-trigger"]')).toHaveLength(0)
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(0)
    expect(markedHookCalls).not.toHaveBeenCalled()

    const row0 = view.getByTestId(tid.message("m0")).querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
    const row1 = view.getByTestId(tid.message("m1")).querySelector<HTMLElement>("[data-page-swipe-reply-row]")!

    fireEvent.pointerEnter(row0, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(1)
    expect(markedHookCalls).not.toHaveBeenCalled()

    fireEvent.pointerLeave(row0, { pointerType: "mouse" })
    fireEvent.pointerEnter(row1, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(1)

    fireEvent.pointerLeave(row1, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(0)

    fireEvent.contextMenu(row1, { button: 2, clientX: 120, clientY: 160 })
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
    expect(markedHookCalls).toHaveBeenCalledWith("m1", true)
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text" }))
    expect(onCopy).toHaveBeenCalledWith("m1", undefined)
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())

    // Touch tap opens the single shared touch menu
    const body0 = view.getByTestId(tid.message("m0")).querySelector<HTMLElement>("[data-community-message-body]")!
    fireEvent.pointerDown(body0, { pointerType: "touch", pointerId: 7, button: 0, clientX: 100, clientY: 180 })
    fireEvent.touchStart(body0)
    fireEvent.touchEnd(body0)
    fireEvent.click(body0, { button: 0, clientX: 100, clientY: 180 })
    await waitFor(() => expect(document.querySelector("[data-message-touch-menu][data-open]")).not.toBeNull())
    expect(screen.getByRole("menuitem", { name: "Reply" })).toBeVisible()
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }))
    expect(onReply).toHaveBeenCalledWith("m0")

    view.unmount()
  })

  it("suppresses hover toolbar during active scroll, restores after 120ms settle, and keeps menus pinned and clickable", async () => {
    vi.useFakeTimers()
    const onCopy = vi.fn()
    const view = renderCommunity(
      <MessageList
        channel="general"
        messages={makeMessages(10)}
        onOpenThread={() => {}}
        onCopy={onCopy}
      />,
    )

    const scroller = view.getByTestId(tid.messageScroller)
    const rowsEl = view.container.querySelector<HTMLElement>("[data-message-rows]")!
    const row0 = view.getByTestId(tid.message("m0")).querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
    const row1 = view.getByTestId(tid.message("m1")).querySelector<HTMLElement>("[data-page-swipe-reply-row]")!

    // Idle hover mounts toolbar
    fireEvent.pointerEnter(row0, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(1)

    // Scroll starts: data-scrolling="true" set, idle hover cleared immediately, new hover ignored
    act(() => {
      scroller.dispatchEvent(new Event("scroll"))
    })
    expect(rowsEl.dataset.scrolling).toBe("true")
    expect(scroller.style.pointerEvents).not.toBe("none")
    expect(rowsEl.style.pointerEvents).not.toBe("none")
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(0)

    fireEvent.pointerEnter(row1, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(0)

    // Advancing 100ms stays suppressed; after 120ms idle settle hover resumes
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(rowsEl.dataset.scrolling).toBe("true")
    act(() => {
      vi.advanceTimersByTime(25)
    })
    expect(rowsEl.dataset.scrolling).toBeUndefined()

    fireEvent.pointerEnter(row1, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(1)

    // Open context menu stays open across scroll and remains clickable
    fireEvent.contextMenu(row1, { button: 2, clientX: 120, clientY: 160 })
    act(() => {
      scroller.dispatchEvent(new Event("scroll"))
    })
    expect(rowsEl.dataset.scrolling).toBe("true")
    expect(screen.getByRole("menu")).toHaveAttribute("data-open", "")
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text" }))
    expect(onCopy).toHaveBeenCalledWith("m1", undefined)

    vi.useRealTimers()
    view.unmount()
  })

  it("promotes a row hovered during scroll once scroll settles, unless pointer already left", () => {
    vi.useFakeTimers()
    const view = renderCommunity(
      <MessageList
        channel="general"
        messages={makeMessages(10)}
        onOpenThread={() => {}}
        onCopy={() => {}}
      />,
    )

    const scroller = view.getByTestId(tid.messageScroller)
    const row1 = view.getByTestId(tid.message("m1")).querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
    const row2 = view.getByTestId(tid.message("m2")).querySelector<HTMLElement>("[data-page-swipe-reply-row]")!

    // Enter row1 while scrolling -> suppressed during scroll, promoted automatically on settle
    act(() => {
      scroller.dispatchEvent(new Event("scroll"))
    })
    fireEvent.pointerEnter(row1, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(0)

    act(() => {
      vi.advanceTimersByTime(125)
    })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(1)

    // Enter and leave row2 while scrolling -> nothing promoted on settle
    fireEvent.pointerLeave(row1, { pointerType: "mouse" })
    act(() => {
      scroller.dispatchEvent(new Event("scroll"))
    })
    fireEvent.pointerEnter(row2, { pointerType: "mouse" })
    fireEvent.pointerLeave(row2, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(125)
    })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(0)

    vi.useRealTimers()
    view.unmount()
  })

  it("recovers hover toolbar on mouse pointermove when row transitions to interactive while pointer is parked", () => {
    const view = renderCommunity(
      <MessageList
        channel="general"
        messages={makeMessages(4)}
        onOpenThread={() => {}}
        onCopy={() => {}}
      />,
    )
    const row1 = view.getByTestId(tid.message("m1")).querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(0)

    // Simulate a pointer already inside the row moving slightly after interactivity hydrates
    // (no fresh pointerenter event fires in Chromium when cursor was already parked inside).
    fireEvent.pointerMove(row1, { pointerType: "mouse" })
    expect(view.queryAllByRole("button", { name: "More actions" })).toHaveLength(1)
    view.unmount()

    // Hover-capable non-mouse pointers (e.g. stylus/pen) also activate hover overlays
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("hover: hover"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    try {
      const hoverView = renderCommunity(
        <MessageList
          channel="general"
          messages={makeMessages(3)}
          onOpenThread={() => {}}
          onCopy={() => {}}
        />,
      )
      const hoverRow = hoverView.getByTestId(tid.message("m1")).querySelector<HTMLElement>(
        "[data-page-swipe-reply-row]",
      )!
      fireEvent.pointerEnter(hoverRow, { pointerType: "pen" })
      expect(hoverView.queryAllByRole("button", { name: "More actions" })).toHaveLength(1)
      hoverView.unmount()
    } finally {
      window.matchMedia = origMatchMedia
    }
  })
})
