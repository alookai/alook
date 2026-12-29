import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import type { ForumThread } from "@/lib/community/models/message"
import type { CommunityProfile } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { cancelAnalyticsTimer, peekAnalyticsTimerToken } from "@/lib/analytics-foundation"
import { ForumPostItem } from "./forum-post-item"

const authorProfile: CommunityProfile = {
  id: "user-1",
  name: "Peggy",
  avatar: "P",
  presence: "online",
}

const profiles = new Map<string, CommunityProfile>([[authorProfile.id, authorProfile]])

function makePost(overrides: Partial<ForumThread> = {}): ForumThread {
  return {
    id: "post-1",
    name: "Deploying typography & jumping quickly",
    authorId: "user-1",
    authorAvatar: "P",
    authorAvatarVersion: 0,
    openerMessageId: "msg-1",
    parent: { authorName: "Peggy", text: "root" },
    lastMessageAt: "2026-10-01T00:05:00.000Z",
    messageCount: 3,
    participants: [{ id: "user-1", name: "Peggy", avatar: "P", avatarVersion: 0 }],
    participantCount: 1,
    tags: ["typography", "buggy"],
    preview: "Preview body line",
    parentSeq: 42,
    ...overrides,
  }
}

describe("ForumPostItem layout", () => {
  it("gives truncated title, author, and tags descender-safe line height and vertical bleed", () => {
    const view = render(
      <ForumPostItem
        post={makePost()}
        profilesByUserId={profiles}
        onOpen={vi.fn()}
      />,
    )

    const heading = view.getByTestId(tid.forumThreadTitle("post-1"))
    expect(heading).toHaveClass("leading-snug")
    expect(heading).not.toHaveClass("leading-tight")

    const titleText = view.getByTestId(tid.forumThreadTitleText("post-1"))
    expect(titleText).toHaveClass("min-w-0", "truncate", "py-0.5", "-my-0.5")

    const author = view.container.querySelector<HTMLElement>('[data-slot="community-forum-post-author"]')!
    expect(author).toHaveClass("truncate", "py-0.5", "-my-0.5")

    const tag = view.getByText("#typography")
    expect(tag).toHaveClass("truncate", "py-0.5", "-my-0.5")
  })

  it("keeps uniform title-to-meta spacing for empty and non-empty previews and reserves action width", () => {
    const withPreview = render(
      <ForumPostItem
        post={makePost({ preview: "Has preview copy" })}
        profilesByUserId={profiles}
        onOpen={vi.fn()}
        actions={<div data-testid="post-actions">actions</div>}
      />,
    )
    const withPreviewHeader = withPreview.getByTestId(tid.forumThreadTitle("post-1")).parentElement!
    expect(withPreviewHeader).toHaveClass("mb-2", "grid-cols-[minmax(0,1fr)_auto]", "grid-rows-[minmax(2rem,max-content)_auto]")
    const previewEl = withPreview.container.querySelector('[data-slot="community-forum-post-preview"]')
    expect(previewEl).toHaveTextContent("Has preview copy")
    expect(previewEl).not.toHaveClass("mb-2")
    withPreview.unmount()

    const withoutPreview = render(
      <ForumPostItem
        post={makePost({ preview: "   " })}
        profilesByUserId={profiles}
        onOpen={vi.fn()}
        actions={<div data-testid="post-actions">actions</div>}
      />,
    )
    const withoutPreviewHeader = withoutPreview.getByTestId(tid.forumThreadTitle("post-1")).parentElement!
    expect(withoutPreviewHeader).toHaveClass("mb-2", "grid-cols-[minmax(0,1fr)_auto]", "grid-rows-[minmax(2rem,max-content)]")
    expect(withoutPreview.container.querySelector('[data-slot="community-forum-post-preview"]')).toBeNull()
    withoutPreview.unmount()

    const noActions = render(
      <ForumPostItem
        post={makePost({ preview: "" })}
        profilesByUserId={profiles}
        onOpen={vi.fn()}
      />,
    )
    const noActionsHeader = noActions.getByTestId(tid.forumThreadTitle("post-1")).parentElement!
    expect(noActionsHeader).toHaveClass("mb-2", "grid-cols-1", "grid-rows-[minmax(2rem,max-content)]")
  })

  it("passes post.id to a stable onOpen callback on click and keyboard activation", () => {
    const onOpen = vi.fn()
    const view = render(
      <ForumPostItem
        post={makePost({ id: "post-42" })}
        profilesByUserId={profiles}
        onOpen={onOpen}
      />,
    )
    const card = view.getByTestId(tid.forumThreadCard("post-42"))
    card.click()
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("post-42")
  })

  it("renders a subtle resting pin indicator without adding an extra action button when pinned", () => {
    const pinnedView = render(
      <ForumPostItem
        post={makePost({ id: "post-pin", pinnedAt: "2026-10-02T00:00:00.000Z" })}
        profilesByUserId={profiles}
        onOpen={vi.fn()}
      />,
    )
    expect(pinnedView.getByTestId(tid.forumPostPinnedBadge("post-pin"))).toBeInTheDocument()
    expect(pinnedView.container.querySelectorAll("button")).toHaveLength(0)
    pinnedView.unmount()

    const unpinnedView = render(
      <ForumPostItem
        post={makePost({ id: "post-plain", pinnedAt: null })}
        profilesByUserId={profiles}
        onOpen={vi.fn()}
      />,
    )
    expect(unpinnedView.queryByTestId(tid.forumPostPinnedBadge("post-plain"))).toBeNull()
  })

  it("opens Pin/Unpin context menu on right-click or long-press without opening the post, and omits it for archived posts", async () => {
    const onOpen = vi.fn()
    const onTogglePin = vi.fn()
    const unpinnedPost = makePost({ id: "post-ctx-1", pinnedAt: null })
    const pinnedPost = makePost({ id: "post-ctx-2", pinnedAt: "2026-10-02T00:00:00.000Z" })
    const archivedPost = makePost({ id: "post-ctx-3", tags: ["archived"], pinnedAt: null })

    const view = render(
      <>
        <ForumPostItem post={unpinnedPost} profilesByUserId={profiles} onOpen={onOpen} onTogglePin={onTogglePin} />
        <ForumPostItem post={pinnedPost} profilesByUserId={profiles} onOpen={onOpen} onTogglePin={onTogglePin} />
        <ForumPostItem post={archivedPost} profilesByUserId={profiles} onOpen={onOpen} onTogglePin={onTogglePin} />
      </>,
    )

    const unpinnedCard = view.getByTestId(tid.forumThreadCard("post-ctx-1"))
    expect(unpinnedCard).not.toHaveAttribute("data-pinned")
    fireEvent.contextMenu(unpinnedCard)
    const pinItem = await screen.findByRole("menuitem", { name: "Pin to top" })
    fireEvent.click(pinItem)
    expect(onTogglePin).toHaveBeenCalledExactlyOnceWith(unpinnedPost)
    expect(onOpen).not.toHaveBeenCalled()

    const pinnedCard = view.getByTestId(tid.forumThreadCard("post-ctx-2"))
    expect(pinnedCard).toHaveAttribute("data-pinned", "true")
    fireEvent.contextMenu(pinnedCard)
    const unpinItem = await screen.findByRole("menuitem", { name: "Unpin from top" })
    fireEvent.click(unpinItem)
    expect(onTogglePin).toHaveBeenLastCalledWith(pinnedPost)
    expect(onOpen).not.toHaveBeenCalled()

    const archivedCard = view.getByTestId(tid.forumThreadCard("post-ctx-3"))
    expect(archivedCard).toHaveAttribute("data-archived", "true")
    fireEvent.contextMenu(archivedCard)
    expect(screen.queryByRole("menuitem", { name: /pin/i })).toBeNull()
  })

  it("shows the Archived indicator only when opted in for archived posts via flag or tag", () => {
    const active = makePost({ id: "post-active", archived: false, tags: ["bug"] })
    const archivedByTag = makePost({ id: "post-arch-tag", tags: ["bug", "archived"] })
    const archivedByFlag = makePost({ id: "post-arch-flag", archived: true, tags: ["bug"] })

    const defaultView = render(
      <>
        <ForumPostItem post={archivedByTag} profilesByUserId={profiles} onOpen={vi.fn()} />
        <ForumPostItem post={archivedByFlag} profilesByUserId={profiles} onOpen={vi.fn()} />
      </>,
    )
    expect(defaultView.queryByTestId(tid.forumPostArchivedBadge("post-arch-tag"))).toBeNull()
    expect(defaultView.queryByTestId(tid.forumPostArchivedBadge("post-arch-flag"))).toBeNull()
    expect(defaultView.getByTestId(tid.forumThreadCard("post-arch-flag"))).toHaveAttribute("data-archived", "true")
    defaultView.unmount()

    const inboxView = render(
      <>
        <ForumPostItem post={active} profilesByUserId={profiles} onOpen={vi.fn()} showArchivedBadge />
        <ForumPostItem post={archivedByTag} profilesByUserId={profiles} onOpen={vi.fn()} showArchivedBadge />
        <ForumPostItem post={archivedByFlag} profilesByUserId={profiles} onOpen={vi.fn()} showArchivedBadge />
      </>,
    )
    expect(inboxView.queryByTestId(tid.forumPostArchivedBadge("post-active"))).toBeNull()
    expect(inboxView.getByTestId(tid.forumThreadTitleText("post-active"))).not.toHaveClass("text-muted-foreground")

    for (const id of ["post-arch-tag", "post-arch-flag"]) {
      const badge = inboxView.getByTestId(tid.forumPostArchivedBadge(id))
      expect(badge).toBeVisible()
      expect(badge).toHaveTextContent("Archived")
      expect(inboxView.getByTestId(tid.forumThreadTitleText(id))).toHaveClass("text-muted-foreground")
      expect(inboxView.getByTestId(tid.forumThreadTitle(id))).toHaveAttribute(
        "aria-label",
        "Deploying typography & jumping quickly #42 (Archived)",
      )
    }
  })

  it("renders inline markdown in forum titles while preserving truncation and strictly inline non-interactive DOM", () => {
    const title = "Evaluate migrating `/api/*` from **OpenNext** (`alook-web` and *worker*) ~~legacy~~ [link](https://example.com)"
    const view = render(<ForumPostItem post={makePost({ id: "post-md", name: title })} profilesByUserId={profiles} onOpen={vi.fn()} />)
    const heading = view.getByTestId(tid.forumThreadTitle("post-md"))
    expect(heading).toHaveAttribute("title", title)
    expect(heading).toHaveAttribute("aria-label", `${title} #42`)
    const titleText = view.getByTestId(tid.forumThreadTitleText("post-md"))
    expect(titleText).toHaveClass("min-w-0", "truncate", "py-0.5", "-my-0.5")
    const codes = titleText.querySelectorAll('code[data-slot="inline-markdown-code"]')
    expect(codes).toHaveLength(2)
    expect(codes[0]).toHaveTextContent("/api/*")
    expect(codes[1]).toHaveTextContent("alook-web")
    expect(titleText.querySelector("strong")).toHaveTextContent("OpenNext")
    expect(titleText.querySelector("em")).toHaveTextContent("worker")
    expect(titleText.querySelector("del")).toHaveTextContent("legacy")
    expect(Array.from(titleText.querySelectorAll("*"), (el) => el.tagName)).toEqual(["CODE", "STRONG", "CODE", "EM", "DEL"])
  })

  it("starts a thread.open pointerdown timer on primary unmodified press only", () => {
    cancelAnalyticsTimer("nav")
    const view = render(
      <ForumPostItem
        post={makePost({ id: "post-pd" })}
        profilesByUserId={profiles}
        onOpen={vi.fn()}
      />,
    )
    const card = view.getByTestId(tid.forumThreadCard("post-pd"))
    fireEvent.pointerDown(card, { button: 2, pointerType: "mouse" })
    expect(peekAnalyticsTimerToken("nav", "post-pd")).toBe(0)

    fireEvent.pointerDown(card, { button: 0, pointerType: "mouse" })
    expect(peekAnalyticsTimerToken("nav", "post-pd")).toBeGreaterThan(0)
    cancelAnalyticsTimer("nav")
  })
})
