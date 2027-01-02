import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import type { ForumThread } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { ForumView } from "./forum-view"

vi.mock("@/lib/community-db/projections", () => ({
  useCanonicalProfilesByUserId: () => new Map(),
  useCanonicalIdentitiesByUserId: () => new Map(),
}))
vi.mock("./forum-post-list", () => ({
  FORUM_LIST_SPACING_CLASS: "px-0 py-2",
  ForumPostList: ({ posts, renderPost }: { posts: ForumThread[]; renderPost: (post: ForumThread, index: number) => React.ReactNode }) => posts.map(renderPost),
}))
vi.mock("./create-forum-thread", () => ({
  CreateForumThread: ({ onCancel }: { onCancel: () => void }) =>
    createElement("div", { "data-testid": "forum-compose-panel" },
      createElement("button", { type: "button", onClick: onCancel }, "Cancel compose")),
}))

const post: ForumThread = {
  id: "p1", name: "Forum title", authorId: "author", authorAvatar: null, authorAvatarVersion: 0, messageCount: 1,
  parent: { authorName: "Author", text: "Opener" }, tags: [], preview: "Preview",
  participants: [], participantCount: 1, openerMessageId: "opener", lastMessageAt: "2020-01-01T00:00:00.000Z",
}

function view() {
  return createElement(ForumView, {
    forumChannelId: "forum", members: [], posts: [post], tag: "All",
    onTagChange() {}, onOpenPost() {}, onEditPostTags() {}, canEditPostTags: () => true,
    onDeletePost() {}, canDeletePost: () => true,
  })
}

afterEach(() => vi.unstubAllGlobals())

describe("Forum platform action lifecycle", () => {
  it("hydrates visible server actions before applying the confirmed desktop policy", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 0 })
    const html = renderToString(view())
    expect(html).not.toContain("group-hover/card:opacity-100")
    const container = document.createElement("div")
    container.innerHTML = html
    document.body.appendChild(container)
    const onRecoverableError = vi.fn()
    let root: ReturnType<typeof hydrateRoot> | undefined
    try {
      await act(async () => { root = hydrateRoot(container, view(), { onRecoverableError }) })
      const trigger = container.querySelector('button[aria-label="Edit tags"]')!
      expect(trigger.parentElement!.className).toContain("group-hover/card:opacity-100")
      expect(onRecoverableError).not.toHaveBeenCalled()
    } finally {
      await act(async () => root?.unmount())
      container.remove()
    }
  })

  it("keeps the desktop group visible while its delete confirmation is open", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 10 })
    render(view())
    const trigger = screen.getByRole("button", { name: "Delete post" })
    const actions = trigger.parentElement!
    expect(actions.className).toContain("opacity-0")
    fireEvent.click(trigger)
    expect(await screen.findByRole("alertdialog", { name: "Delete post?" })).toBeInTheDocument()
    expect(actions.className.split(" ")).toContain("opacity-100")
    expect(actions.className.split(" ")).not.toContain("opacity-0")
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(actions.className.split(" ")).toContain("opacity-0"))
  })

  it("closes an open PostTagDialog when canEditPostTags flips to false while idle", async () => {
    const renderView = (canEdit: boolean, savingTagsFor: string | null = null) => createElement(ForumView, {
      forumChannelId: "forum", members: [], posts: [post], tag: "All",
      onTagChange() {}, onOpenPost() {}, onEditPostTags() {}, canEditPostTags: () => canEdit,
      savingTagsFor,
    })
    const rendered = render(renderView(true))
    fireEvent.click(screen.getByRole("button", { name: "Edit tags" }))
    expect(await screen.findByTestId(tid.forumTagDialog)).toBeInTheDocument()

    // While actively saving, keep dialog mounted; once idle + denied, close it.
    rendered.rerender(renderView(false, post.id))
    expect(screen.getByTestId(tid.forumTagDialog)).toBeInTheDocument()

    rendered.rerender(renderView(false, null))
    await waitFor(() => expect(screen.queryByTestId(tid.forumTagDialog)).toBeNull())
    rendered.unmount()
  })

  it("clears open tag dialog row state and new-post composer on write -> read demotion without ghost-reopening on write -> read -> write", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 10 })
    const renderView = ({ readOnly, canEdit }: { readOnly: boolean; canEdit: boolean }) => createElement(ForumView, {
      forumChannelId: "forum", members: [], posts: [post], tag: "All", readOnly,
      onTagChange() {}, onOpenPost() {}, onEditPostTags() {}, canEditPostTags: () => canEdit,
      onDeletePost() {}, canDeletePost: () => true,
    })
    const rendered = render(renderView({ readOnly: false, canEdit: true }))

    // Open PostTagDialog and verify row actions stay pinned open.
    const editTrigger = screen.getByRole("button", { name: "Edit tags" })
    const actionsGroup = editTrigger.parentElement!
    fireEvent.click(editTrigger)
    expect(await screen.findByTestId(tid.forumTagDialog)).toBeInTheDocument()
    expect(actionsGroup.className.split(" ")).toContain("opacity-100")
    expect(actionsGroup.className.split(" ")).not.toContain("opacity-0")
    expect(editTrigger).toHaveAttribute("aria-expanded", "true")

    // Demote write -> read: PostTagDialog closes and row actions reset (no stuck actionsVisible/editingTagsOpen).
    rendered.rerender(renderView({ readOnly: true, canEdit: false }))
    await waitFor(() => expect(screen.queryByTestId(tid.forumTagDialog)).toBeNull())
    expect(screen.queryByRole("button", { name: "Edit tags" })).toBeNull()
    expect(screen.getByRole("button", { name: "Delete post" }).parentElement!.className.split(" ")).toContain("opacity-0")
    expect(screen.getByTestId(tid.channelReadOnlyBanner)).toHaveTextContent("Read-only")

    // Re-promote read -> write: PostTagDialog must NOT ghost-reopen and aria-expanded stays false.
    rendered.rerender(renderView({ readOnly: false, canEdit: true }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit tags" })).toBeInTheDocument())
    expect(screen.queryByTestId(tid.forumTagDialog)).toBeNull()
    const restoredEditTrigger = screen.getByRole("button", { name: "Edit tags" })
    expect(restoredEditTrigger).toHaveAttribute("aria-expanded", "false")
    expect(restoredEditTrigger.parentElement!.className.split(" ")).toContain("opacity-0")

    // Open New Post composer, then demote write -> read: composer closes immediately and Read-only banner shows.
    fireEvent.click(screen.getByTestId(tid.forumNewPost))
    expect(screen.getByTestId("forum-compose-panel")).toBeInTheDocument()
    rendered.rerender(renderView({ readOnly: true, canEdit: false }))
    expect(screen.queryByTestId("forum-compose-panel")).toBeNull()
    expect(screen.getByTestId(tid.channelReadOnlyBanner)).toHaveTextContent("Read-only")

    // Re-promote read -> write: composer must NOT ghost-reopen; New Post button returns cleanly.
    rendered.rerender(renderView({ readOnly: false, canEdit: true }))
    expect(screen.queryByTestId("forum-compose-panel")).toBeNull()
    expect(screen.getByTestId(tid.forumNewPost)).toBeInTheDocument()
    rendered.unmount()
  })
})
