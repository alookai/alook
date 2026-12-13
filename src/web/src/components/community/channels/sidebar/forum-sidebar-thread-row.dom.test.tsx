import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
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
