import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import { DmFollowingBotsProvider } from "../channel-following-bots"
import {
  FORUM_SIDEBAR_ROW_HEIGHT,
  ForumSidebarThreadRow,
} from "./forum-sidebar-thread-row"

function mockHoverCapable(matches: boolean) {
  const originalMatchMedia = window.matchMedia
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes("hover: hover") ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
  return () => {
    window.matchMedia = originalMatchMedia
  }
}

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
  it("shows only a static emphasized pinned indicator on pinned rows without adding inline pin buttons", () => {
    const onSelect = vi.fn()
    const onTogglePin = vi.fn()
    const pinnedThread = makeThread({ id: "t-pin", pinnedAt: "2026-10-02T00:00:00.000Z", unread: true })
    const unpinnedThread = makeThread({ id: "t-unpinned", pinnedAt: null, unread: true })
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

    const pinnedRow = view.getByTestId(tid.forumSidebarThread("t-pin"))
    expect(pinnedRow).toHaveAttribute("data-pinned", "true")
    expect(pinnedRow).not.toHaveAttribute("data-pinned-group")
    expect(pinnedRow).toHaveClass("rounded-md")
    expect(pinnedRow.className).not.toContain("pr-9")
    expect(pinnedRow.className).not.toContain("bg-sidebar-accent/35")
    expect(pinnedRow.style.height).toBe(`${FORUM_SIDEBAR_ROW_HEIGHT}px`)
    const pinBadge = view.getByTestId(tid.threadPinnedBadge("t-pin"))
    expect(pinnedRow.contains(pinBadge)).toBe(true)
    expect(pinBadge).toHaveClass("text-primary")
    expect(pinnedRow.querySelector('[data-slot="forum-sidebar-pinned-indicator"]')).not.toBeNull()

    const unpinnedRow = view.getByTestId(tid.forumSidebarThread("t-unpinned"))
    expect(unpinnedRow).not.toHaveAttribute("data-pinned")
    expect(unpinnedRow.className).not.toContain("pr-9")
    expect(view.queryByTestId(tid.threadPinnedBadge("t-unpinned"))).toBeNull()
    expect(view.container.querySelectorAll('button[aria-pressed]')).toHaveLength(0)

    fireEvent.click(pinBadge)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("forum-1", "t-pin")
    expect(onTogglePin).not.toHaveBeenCalled()
  })

  it("opens the Pin/Unpin ContextMenu on right-click without bubbling to the outer server menu", async () => {
    const outerContextMenu = vi.fn()
    const onTogglePin = vi.fn()
    const unpinnedThread = makeThread({ id: "t-ctx", pinnedAt: null })
    const pinnedThread = makeThread({ id: "t-ctx-pinned", pinnedAt: "2026-10-02T00:00:00.000Z" })
    const view = render(
      <TooltipProvider>
        <div onContextMenu={outerContextMenu}>
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={unpinnedThread}
            active={false}
            muted={false}
            onTogglePinThread={onTogglePin}
          />
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={pinnedThread}
            active={false}
            muted={false}
            onTogglePinThread={onTogglePin}
          />
        </div>
      </TooltipProvider>,
    )

    fireEvent.contextMenu(view.getByTestId(tid.forumSidebarThread("t-ctx")))
    expect(outerContextMenu).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("menuitem", { name: "Pin to top" }))
    expect(onTogglePin).toHaveBeenCalledExactlyOnceWith(unpinnedThread)

    fireEvent.contextMenu(view.getByTestId(tid.forumSidebarThread("t-ctx-pinned")))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unpin from top" }))
    expect(onTogglePin).toHaveBeenLastCalledWith(pinnedThread)
  })

  it("renders inline markdown syntax in sidebar thread titles as plain literal text", () => {
    const title = "Move `/api/*` from **OpenNext** ~~legacy~~"
    const view = render(<TooltipProvider><ForumSidebarThreadRow parentId="forum-1" thread={makeThread({ id: "t-md", title })} active={false} muted={false} /></TooltipProvider>)
    const row = view.getByTestId(tid.forumSidebarThread("t-md"))
    expect(row).toHaveTextContent(title)
    expect(row.querySelector("code, strong, em, del")).toBeNull()
  })
})

describe("ForumSidebarThreadRow hover leave and mobile long-press menu", () => {
  it("renders the desktop hover X button on hover-capable pointers and leaves without selecting the row", () => {
    const restoreMatchMedia = mockHoverCapable(true)
    try {
      const onSelect = vi.fn()
      const onLeave = vi.fn()
      const thread = makeThread({ id: "t-hover-leave", title: "Deployment notes" })
      const pinnedThread = makeThread({ id: "t-hover-pinned", title: "Pinned notes", pinnedAt: "2026-10-02T00:00:00.000Z" })
      const view = render(
        <TooltipProvider>
          <>
            <ForumSidebarThreadRow
              parentId="forum-1"
              thread={thread}
              active={false}
              muted={false}
              onSelectForumThread={onSelect}
              onLeaveThread={onLeave}
            />
            <ForumSidebarThreadRow
              parentId="forum-1"
              thread={pinnedThread}
              active={false}
              muted={false}
              onSelectForumThread={onSelect}
              onLeaveThread={onLeave}
            />
          </>
        </TooltipProvider>,
      )

      const row = view.getByTestId(tid.forumSidebarThread("t-hover-leave"))
      const leaveButton = view.getByTestId(tid.forumSidebarThreadLeave("t-hover-leave"))
      expect(leaveButton).toHaveAttribute("aria-label", "Leave Deployment notes")
      expect(row.contains(leaveButton)).toBe(false)
      expect(row.className).not.toContain("group-hover/thread-row:pr-8")
      expect(row.className).not.toContain("group-focus-within/thread-row:pr-8")
      expect(row.className).not.toContain("pr-9")

      const trailing = row.querySelector<HTMLElement>('[data-slot="forum-sidebar-thread-trailing"]')
      expect(trailing).not.toBeNull()
      expect(trailing!.className).toContain("min-w-6")
      expect(trailing!.className).toContain("group-hover/thread-row:opacity-0")
      expect(trailing!.className).toContain("group-focus-within/thread-row:opacity-0")
      expect(trailing!.className).toContain("motion-reduce:transition-none")

      const pinnedRow = view.getByTestId(tid.forumSidebarThread("t-hover-pinned"))
      expect(pinnedRow.className).not.toContain("group-hover/thread-row:pr-8")
      expect(pinnedRow.className).not.toContain("group-focus-within/thread-row:pr-8")
      const pinnedTrailing = pinnedRow.querySelector<HTMLElement>('[data-slot="forum-sidebar-thread-trailing"]')
      expect(pinnedTrailing?.className).toContain("group-hover/thread-row:opacity-0")
      expect(pinnedTrailing?.querySelector('[data-slot="forum-sidebar-pinned-indicator"]')).not.toBeNull()

      const leaveIconWrapper = leaveButton.firstElementChild as HTMLElement | null
      expect(leaveIconWrapper?.tagName).toBe("SPAN")
      expect(leaveIconWrapper?.className).toContain("scale-85")
      expect(leaveIconWrapper?.className).toContain("group-hover/thread-row:scale-100")
      expect(leaveIconWrapper?.className).toContain("motion-reduce:scale-100")
      expect(leaveIconWrapper?.className).toContain("motion-reduce:transition-none")
      expect(leaveButton.className).toContain("focus-visible:pointer-events-auto")
      expect(leaveButton.className).toContain("focus-visible:opacity-100")
      expect(leaveButton.className).toContain("motion-reduce:transition-none")

      act(() => {
        leaveButton.focus()
      })
      expect(document.activeElement).toBe(leaveButton)
      fireEvent.click(leaveButton)
      expect(onLeave).toHaveBeenCalledExactlyOnceWith(thread)
      expect(onSelect).not.toHaveBeenCalled()
    } finally {
      restoreMatchMedia()
    }
  })

  it("wraps following bots inside the composited trailing slot without hover padding shift and omits trailing spacer on coarse pointers", () => {
    const previewChannels = {
      "t-bots-desktop": [
        {
          id: "bot-planner",
          name: "Planner",
          discriminator: "1001",
          avatar: null,
          running: true,
          lastActivityAt: "2026-12-21T00:00:00.000Z",
        },
      ],
    }
    const restoreDesktop = mockHoverCapable(true)
    try {
      const desktopView = render(
        <TooltipProvider>
          <DmFollowingBotsProvider enabled={false} previewChannels={previewChannels}>
            <ForumSidebarThreadRow
              parentId="forum-1"
              thread={makeThread({ id: "t-bots-desktop", title: "Release follow-up" })}
              active={false}
              muted={false}
              onLeaveThread={vi.fn()}
            />
          </DmFollowingBotsProvider>
        </TooltipProvider>,
      )

      const desktopRow = desktopView.getByTestId(tid.forumSidebarThread("t-bots-desktop"))
      expect(desktopRow.className).not.toContain("pr-8")
      const trailing = desktopRow.querySelector<HTMLElement>('[data-slot="forum-sidebar-thread-trailing"]')
      const followingBots = desktopView.getByTestId(tid.channelRowFollowingBots("t-bots-desktop"))
      expect(trailing?.contains(followingBots)).toBe(true)
      expect(trailing?.className).toContain("min-w-6")
      expect(trailing?.className).toContain("transition-opacity")
      expect(followingBots.className).toContain("ml-0")
      expect(followingBots.querySelector('[data-slot="following-bots-avatars"]')).not.toBeNull()
      desktopView.unmount()
    } finally {
      restoreDesktop()
    }

    const restoreTouch = mockHoverCapable(false)
    try {
      const touchView = render(
        <TooltipProvider>
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={makeThread({ id: "t-plain-touch", title: "Touch thread" })}
            active={false}
            muted={false}
            onLeaveThread={vi.fn()}
          />
        </TooltipProvider>,
      )

      const touchRow = touchView.getByTestId(tid.forumSidebarThread("t-plain-touch"))
      const touchTrailing = touchRow.querySelector<HTMLElement>('[data-slot="forum-sidebar-thread-trailing"]')
      expect(touchTrailing?.className).toContain("empty:hidden")
      expect(touchTrailing?.className).not.toContain("min-w-6")
      expect(touchView.queryByTestId(tid.forumSidebarThreadLeave("t-plain-touch"))).toBeNull()
    } finally {
      restoreTouch()
    }
  })

  it("omits the hover X button on coarse touch pointers and leaves via mobile long-press menu on first tap", async () => {
    vi.useFakeTimers()
    const restoreMatchMedia = mockHoverCapable(false)
    try {
      const onSelect = vi.fn()
      const onTogglePin = vi.fn()
      const onLeave = vi.fn()
      const thread = makeThread({ id: "t-touch-leave", title: "Mobile thread" })
      const view = render(
        <TooltipProvider>
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={thread}
            active={false}
            muted={false}
            onSelectForumThread={onSelect}
            onTogglePinThread={onTogglePin}
            onLeaveThread={onLeave}
          />
        </TooltipProvider>,
      )

      expect(view.queryByTestId(tid.forumSidebarThreadLeave("t-touch-leave"))).toBeNull()

      const row = view.getByTestId(tid.forumSidebarThread("t-touch-leave"))
      const touch = { identifier: 1, clientX: 80, clientY: 20, target: row }

      fireEvent.touchStart(row, { touches: [touch], targetTouches: [touch], changedTouches: [touch] })
      await act(async () => { vi.advanceTimersByTime(1100) })

      const leaveItem = screen.getByTestId(tid.forumSidebarThreadLeaveMenuItem("t-touch-leave"))
      expect(leaveItem).toHaveTextContent("Leave")
      expect(screen.getByRole("menuitem", { name: "Pin to top" })).toBeVisible()

      const releaseAllowed = fireEvent.touchEnd(row, { touches: [], targetTouches: [], changedTouches: [touch] })
      expect(releaseAllowed).toBe(false)
      expect(onSelect).not.toHaveBeenCalled()

      fireEvent.mouseMove(leaveItem)
      expect(leaveItem).not.toHaveAttribute("data-highlighted")

      fireEvent.click(leaveItem)
      expect(onLeave).toHaveBeenCalledExactlyOnceWith(thread)
      expect(onSelect).not.toHaveBeenCalled()
      expect(onTogglePin).not.toHaveBeenCalled()
    } finally {
      restoreMatchMedia()
      vi.useRealTimers()
    }
  })

  it("exposes Leave in the right-click ContextMenu even when pin toggling is omitted without bubbling", async () => {
    const outerContextMenu = vi.fn()
    const onLeave = vi.fn()
    const thread = makeThread({ id: "t-leave-only" })
    const view = render(
      <TooltipProvider>
        <div onContextMenu={outerContextMenu}>
          <ForumSidebarThreadRow
            parentId="forum-1"
            thread={thread}
            active={false}
            muted={false}
            onLeaveThread={onLeave}
          />
        </div>
      </TooltipProvider>,
    )

    fireEvent.contextMenu(view.getByTestId(tid.forumSidebarThread("t-leave-only")))
    expect(outerContextMenu).not.toHaveBeenCalled()
    const leaveItem = await screen.findByRole("menuitem", { name: "Leave" })
    expect(screen.queryByRole("menuitem", { name: /Pin/i })).toBeNull()
    fireEvent.click(leaveItem)
    expect(onLeave).toHaveBeenCalledExactlyOnceWith(thread)
  })

  it("shows Open in new tab in the forum thread context menu only when desktop tabs are enabled", async () => {
    const { DesktopTabsActionsContext } = await import("@/contexts/community/desktop-tabs")
    const openInTab = vi.fn(() => true)
    const thread = makeThread({ id: "t-open-tab" })
    const bridge = {
      openInTab,
      closeActiveTab: vi.fn(),
      openNewTab: vi.fn(),
      reopenClosedTab: vi.fn(),
      promoteWorkDraftTab: vi.fn(),
      peekSilentRestoreAnchorSeq: vi.fn(() => null),
      clearSilentRestoreAnchorSeq: vi.fn(),
    }

    const view = render(
      <TooltipProvider>
        <DesktopTabsActionsContext value={bridge}>
          <ForumSidebarThreadRow
            parentId="forum-1"
            href="/c/channels/srv-1/t-open-tab"
            thread={thread}
            active={false}
            muted={false}
          />
        </DesktopTabsActionsContext>
      </TooltipProvider>,
    )

    fireEvent.contextMenu(view.getByTestId(tid.forumSidebarThread("t-open-tab")))
    const openItem = await screen.findByRole("menuitem", { name: "Open in new tab" })
    fireEvent.click(openItem)
    expect(openInTab).toHaveBeenCalledExactlyOnceWith("/c/channels/srv-1/t-open-tab", { activate: true })
  })
})
