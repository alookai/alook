import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import {
  FORUM_SIDEBAR_ROW_HEIGHT,
  ForumSidebarThreadRow,
} from "./forum-sidebar-thread-row"

vi.mock("../channel-following-bots", () => ({
  ChannelRowFollowingBots: () => null,
}))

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
  it("renders normal rounded row without resting highlight, adds hover trailing clearance, and blurs mouse pin click", () => {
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
    expect(row).toHaveClass("rounded-md", "group-hover/thread-row:pr-8", "group-focus-within/thread-row:pr-8")
    expect(row.className).not.toContain("bg-sidebar-accent/35")
    expect(row.style.height).toBe(`${FORUM_SIDEBAR_ROW_HEIGHT}px`)
    const pinBadge = view.getByTestId(tid.threadPinnedBadge("t-pin"))
    expect(pinBadge).toBeInTheDocument()
    expect(pinBadge).toHaveClass("group-hover/thread-row:hidden", "group-focus-within/thread-row:hidden")

    const toggle = view.getByTestId(tid.threadPinToggle("t-pin"))
    expect(toggle).toHaveAttribute("aria-pressed", "true")
    expect(toggle).toHaveClass("pointer-events-none", "opacity-0", "group-hover/thread-row:pointer-events-auto", "focus-visible:pointer-events-auto")
    act(() => {
      toggle.focus()
    })
    expect(document.activeElement).toBe(toggle)
    fireEvent.click(toggle, { detail: 1 })
    expect(onTogglePin).toHaveBeenCalledExactlyOnceWith(thread)
    expect(onSelect).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(toggle)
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
})
