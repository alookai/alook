import { describe, expect, it, vi } from "vitest"
import { fireEvent, mockElementGeometry, render, screen } from "@/test/react-dom-harness"
import type { ForumThread } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { ForumView } from "./forum-view"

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

  it("pins open forum posts via context menu without rendering inline pin buttons", async () => {
    const onOpenPost = vi.fn()
    const onTogglePinPost = vi.fn()
    const archivedPost: ForumThread = {
      ...posts[1]!,
      id: "p3-archived",
      name: "Archived post",
      tags: ["archived"],
    }

    const view = render(
      <ForumView
        {...baseProps}
        posts={[posts[0]!, archivedPost]}
        onOpenPost={onOpenPost}
        onTogglePinPost={onTogglePinPost}
      />,
    )
    expect(view.queryByRole("button", { name: /pin/i })).toBeNull()

    fireEvent.contextMenu(view.getByTestId(tid.forumThreadCard("p1")))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Pin to top" }))
    expect(onTogglePinPost).toHaveBeenCalledExactlyOnceWith(posts[0])
    expect(onOpenPost).not.toHaveBeenCalled()

    fireEvent.contextMenu(view.getByTestId(tid.forumThreadCard("p3-archived")))
    expect(screen.queryByRole("menuitem", { name: /pin/i })).toBeNull()
  })
})
