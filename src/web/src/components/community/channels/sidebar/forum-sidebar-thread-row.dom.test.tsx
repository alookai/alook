import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import {
  FORUM_SIDEBAR_ROW_HEIGHT,
  ForumSidebarThreadRow,
} from "./forum-sidebar-thread-row"

const hoverMock = vi.hoisted(() => ({ capable: true }))
vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => hoverMock.capable,
}))

vi.mock("../channel-following-bots", () => ({
  ChannelRowFollowingBots: () => null,
}))

afterEach(() => {
  hoverMock.capable = true
})

function makeThread(overrides: Partial<ForumSidebarThread> = {}): ForumSidebarThread {
  return {
    id: "thread-1",
    parentChannelId: "forum-1",
    parentMessageId: "opener-1",
    title: "Release checklist",
    activityAt: "2026-10-01T00:00:00.000Z",
    expiresAt: "2026-10-04T00:00:00.000Z",
    unread: false,
    pinnedAt: null,
    ...overrides,
  }
}

describe("ForumSidebarThreadRow personal pinning", () => {
  it("renders a single right-aligned clickable Pin/Unpin slot with resting clearance on pinned rows and blurs mouse pin click", () => {
    const onSelect = vi.fn()
    const onTogglePin = vi.fn()
    const thread = makeThread({ id: "t-pin", pinnedAt: "2026-10-02T00:00:00.000Z", unread: true })
    const view = render(
      <TooltipProvider>
        <ForumSidebarThreadRow
          parentId="forum-1"
          thread={thread}
          active={false}
          muted={false}
          onSelectForumThread={onSelect}
          onTogglePinThread={onTogglePin}
        />
      </TooltipProvider>,
    )

    const row = view.getByTestId(tid.forumSidebarThread("t-pin"))
    expect(row).toHaveAttribute("data-pinned", "true")
    expect(row).not.toHaveAttribute("data-pinned-group")
    expect(row).toHaveClass("rounded-md", "pr-9")
    expect(row.className).not.toContain("bg-sidebar-accent/35")
    expect(row.style.height).toBe(`${FORUM_SIDEBAR_ROW_HEIGHT}px`)
    const pinBadge = view.getByTestId(tid.threadPinnedBadge("t-pin"))
    const toggle = view.getByTestId(tid.threadPinToggle("t-pin"))
    expect(row.contains(pinBadge)).toBe(false)
    expect(toggle.contains(pinBadge)).toBe(true)
    expect(pinBadge).toHaveClass("group-hover/thread-row:hidden", "group-focus-within/thread-row:hidden")

    expect(toggle).toHaveAttribute("aria-pressed", "true")
    expect(toggle).toHaveClass("pointer-events-auto", "opacity-100", "size-6", "active:transform-none!")
    expect(toggle.parentElement).toHaveClass("inset-y-0", "right-2", "flex", "items-center")
    act(() => {
      toggle.focus()
    })
    expect(document.activeElement).toBe(toggle)
    fireEvent.click(toggle, { detail: 1 })
    expect(onTogglePin).toHaveBeenCalledExactlyOnceWith(thread)
    expect(onSelect).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(toggle)
  })

  it("hides the right-aligned pin toggle at rest for unpinned rows and reveals it on hover/focus without overlapping", () => {
    const thread = makeThread({ id: "t-unpinned", pinnedAt: null, unread: true })
    const view = render(
      <TooltipProvider>
        <ForumSidebarThreadRow
          parentId="forum-1"
          thread={thread}
          active={false}
          muted={false}
          onTogglePinThread={vi.fn()}
        />
      </TooltipProvider>,
    )

    const row = view.getByTestId(tid.forumSidebarThread("t-unpinned"))
    expect(row).not.toHaveAttribute("data-pinned")
    expect(row).toHaveClass("group-hover/thread-row:pr-9", "group-focus-within/thread-row:pr-9")
    expect(view.queryByTestId(tid.threadPinnedBadge("t-unpinned"))).toBeNull()

    const toggle = view.getByTestId(tid.threadPinToggle("t-unpinned"))
    expect(toggle).toHaveAttribute("aria-pressed", "false")
    expect(toggle).toHaveClass(
      "pointer-events-none",
      "opacity-0",
      "group-hover/thread-row:pointer-events-auto",
      "focus-visible:pointer-events-auto",
      "active:transform-none!",
    )
    expect(toggle.parentElement).toHaveClass("inset-y-0", "right-2", "flex", "items-center")
  })

  it("opens the Pin/Unpin ContextMenu on right-click without bubbling to the outer server menu", async () => {
    const outerContextMenu = vi.fn()
    const onTogglePin = vi.fn()
    const thread = makeThread({ id: "t-ctx", pinnedAt: null })
    const view = render(
      <TooltipProvider>
        <div onContextMenu={outerContextMenu}>
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={thread}
            active={false}
            muted={false}
            onTogglePinThread={onTogglePin}
          />
        </div>
      </TooltipProvider>,
    )

    const row = view.getByTestId(tid.forumSidebarThread("t-ctx"))
    fireEvent.contextMenu(row)
    expect(outerContextMenu).not.toHaveBeenCalled()

    const menuItem = await screen.findByRole("menuitem", { name: "Pin to top" })
    fireEvent.click(menuItem)
    expect(onTogglePin).toHaveBeenCalledExactlyOnceWith(thread)
  })

  it("omits inline pin buttons on touch devices while keeping the static right-aligned pin indicator and context menu", async () => {
    hoverMock.capable = false
    const onSelect = vi.fn()
    const onTogglePin = vi.fn()
    const pinnedThread = makeThread({ id: "t-touch-pin", pinnedAt: "2026-10-02T00:00:00.000Z" })
    const unpinnedThread = makeThread({ id: "t-touch-unpinned", pinnedAt: null })
    const view = render(
      <TooltipProvider>
        <>
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={pinnedThread}
            active={false}
            muted={false}
            onSelectForumThread={onSelect}
            onTogglePinThread={onTogglePin}
          />
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={unpinnedThread}
            active={false}
            muted={false}
            onSelectForumThread={onSelect}
            onTogglePinThread={onTogglePin}
          />
        </>
      </TooltipProvider>,
    )

    expect(view.queryByTestId(tid.threadPinToggle("t-touch-pin"))).toBeNull()
    expect(view.queryByTestId(tid.threadPinToggle("t-touch-unpinned"))).toBeNull()

    const pinnedRow = view.getByTestId(tid.forumSidebarThread("t-touch-pin"))
    const pinnedBadge = view.getByTestId(tid.threadPinnedBadge("t-touch-pin"))
    expect(pinnedRow.contains(pinnedBadge)).toBe(true)
    expect(pinnedRow.querySelector('[data-slot="forum-sidebar-pinned-indicator"]')).not.toBeNull()
    expect(pinnedRow.className).not.toContain("pr-9")

    fireEvent.click(pinnedBadge)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("forum-1", "t-touch-pin")
    expect(onTogglePin).not.toHaveBeenCalled()

    fireEvent.contextMenu(pinnedRow)
    const menuItem = await screen.findByRole("menuitem", { name: "Unpin from top" })
    fireEvent.click(menuItem)
    expect(onTogglePin).toHaveBeenCalledExactlyOnceWith(pinnedThread)
  })
})
