import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, mockElementGeometry, render, screen } from "@/test/react-dom-harness"
import type { ForumThread } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { ForumView } from "./forum-view"

const hoverMock = vi.hoisted(() => ({ capable: true }))
vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => hoverMock.capable,
}))

afterEach(() => {
  hoverMock.capable = true
  vi.unstubAllGlobals()
})

vi.mock("@/lib/community-db/projections", () => ({
  useCanonicalProfilesByUserId: () => new Map(),
  useCanonicalIdentitiesByUserId: () => new Map(),
}))

const posts: ForumThread[] = [
  {
    id: "p1",
    name: "Design tokens audit",
    messageCount: 4,
    lastMessageAt: "2026-12-10T10:00:00.000Z",
    openerCreatedAt: "2026-12-01T10:00:00.000Z",
    parent: { authorName: "Alice", text: "Opener" },
    authorId: "alice",
    authorAvatar: "A",
    authorAvatarVersion: 0,
    openerMessageId: "op1",
    tags: ["design"],
    preview: "Token spacing and contrast review",
    participants: [],
    participantCount: 1,
  },
  {
    id: "p2",
    name: "Scroll restoration bug",
    messageCount: 2,
    lastMessageAt: "2026-12-09T10:00:00.000Z",
    openerCreatedAt: "2026-12-05T10:00:00.000Z",
    parent: { authorName: "Noah", text: "Opener" },
    authorId: "noah",
    authorAvatar: "N",
    authorAvatarVersion: 0,
    openerMessageId: "op2",
    tags: ["bug"],
    preview: "Anchor drift in split pane",
    participants: [],
    participantCount: 1,
  },
]

const baseProps = {
  forumChannelId: "forum-toolbar",
  members: [],
  posts,
  tag: "All",
  tagsKnown: true,
  availableTags: ["design", "bug", "archived"],
  onTagChange: () => {},
  onOpenPost: () => {},
  onScrollRoot: (node: HTMLDivElement | null) => {
    if (node) mockElementGeometry(node, { clientHeight: 600, clientWidth: 390 })
  },
}

describe("ForumView toolbar controls", () => {
  it("keeps filter input, sort toggle, new post trigger, and tag strip interactive together", () => {
    const onTagChange = vi.fn()
    render(<ForumView {...baseProps} onTagChange={onTagChange} />)

    const filterBar = screen.getByTestId(tid.forumFilterBar)
    const searchInput = screen.getByRole("textbox", { name: "Filter forum posts" })
    const sortButton = screen.getByRole("button", { name: "Sort posts: Recent activity" })
    const newPostButton = screen.getByTestId(tid.forumNewPost)
    const tagScroller = screen.getByTestId(tid.forumTagScroller)

    expect(filterBar).toHaveClass("@container/forum-toolbar")
    expect(filterBar).toContainElement(searchInput)
    expect(filterBar).toContainElement(sortButton)
    expect(filterBar).toContainElement(newPostButton)
    expect(filterBar).toContainElement(tagScroller)
    expect(searchInput).toBeVisible()
    expect(sortButton).toBeVisible()
    expect(newPostButton).toBeVisible()

    fireEvent.change(searchInput, { target: { value: "scroll" } })
    expect(screen.getByTestId(tid.forumThreadCard("p2"))).toBeVisible()
    expect(screen.queryByTestId(tid.forumThreadCard("p1"))).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Clear post filter" }))
    expect(searchInput).toHaveValue("")
    expect(screen.getByTestId(tid.forumThreadCard("p1"))).toBeVisible()

    fireEvent.click(sortButton)
    expect(screen.getByRole("button", { name: "Sort posts: Newest first" })).toBeVisible()

    fireEvent.click(screen.getByTestId(tid.forumTagChip("design")))
    expect(onTagChange).toHaveBeenCalledWith("design")
  })

  it("renders the Read-only badge in place of New Post alongside filter and sort controls", () => {
    render(<ForumView {...baseProps} readOnly />)

    expect(screen.getByRole("textbox", { name: "Filter forum posts" })).toBeVisible()
    expect(screen.getByRole("button", { name: "Sort posts: Recent activity" })).toBeVisible()
    expect(screen.getByTestId(tid.channelReadOnlyBanner)).toBeVisible()
    expect(screen.queryByTestId(tid.forumNewPost)).toBeNull()
  })

  it("shows desktop hover pin action for open posts only and omits inline pin button on touch devices while keeping context-menu pinning", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 0 })
    const onOpenPost = vi.fn()
    const onTogglePinPost = vi.fn()
    const archivedPost: ForumThread = {
      ...posts[1]!,
      id: "p3-archived",
      name: "Archived post",
      tags: ["archived"],
    }

    const desktopView = render(
      <ForumView
        {...baseProps}
        posts={[posts[0]!, archivedPost]}
        onOpenPost={onOpenPost}
        onTogglePinPost={onTogglePinPost}
      />,
    )
    const pinButton = desktopView.getByTestId(tid.forumPostPinToggle("p1"))
    expect(pinButton).toHaveAttribute("aria-pressed", "false")
    expect(desktopView.queryByTestId(tid.forumPostPinToggle("p3-archived"))).toBeNull()
    fireEvent.click(pinButton, { detail: 1 })
    expect(onTogglePinPost).toHaveBeenCalledExactlyOnceWith(posts[0])
    expect(onOpenPost).not.toHaveBeenCalled()
    desktopView.unmount()

    hoverMock.capable = false
    const touchView = render(
      <ForumView
        {...baseProps}
        posts={[posts[0]!]}
        onOpenPost={onOpenPost}
        onTogglePinPost={onTogglePinPost}
      />,
    )
    expect(touchView.queryByTestId(tid.forumPostPinToggle("p1"))).toBeNull()
    fireEvent.contextMenu(touchView.getByTestId(tid.forumThreadCard("p1")))
    const menuItem = await screen.findByRole("menuitem", { name: "Pin to top" })
    fireEvent.click(menuItem)
    expect(onTogglePinPost).toHaveBeenCalledTimes(2)
    expect(onOpenPost).not.toHaveBeenCalled()
  })
})
