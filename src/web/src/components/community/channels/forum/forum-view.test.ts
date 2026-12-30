import rawContractInput0 from "../../../../app/globals.css?raw"
import { beforeEach, describe, it, expect, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { filterForumPosts, ForumView, ForumViewSkeleton, toggleForumArchivedStatus } from "./forum-view"
import { shouldActivateForumRow } from "./forum-post-item"
import { tid } from "@/lib/community/testids"
import type { ForumThread } from "@/lib/community/models/message"

const profileState = vi.hoisted(() => ({ map: new Map<string, Record<string, unknown>>() }))
const platformState = vi.hoisted(() => ({ hydrated: false, platform: "unknown" as "unknown" | "desktop" | "mobile" }))
vi.mock("@/hooks/use-hydrated-client", () => ({ useHydratedClient: () => platformState.hydrated }))
vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  getClientPlatform: () => platformState.platform,
}))
beforeEach(() => {
  platformState.hydrated = false
  platformState.platform = "unknown"
})
vi.mock("@/lib/community-db/projections", () => ({
  useCanonicalProfilesByUserId: () => profileState.map,
  useCanonicalIdentitiesByUserId: () => profileState.map,
}))

const LAST_AT = "2020-01-01T00:00:00.000Z"

function makePost(over: Partial<ForumThread> = {}): ForumThread {
  return {
    id: "p1",
    name: "A post title",
    messageCount: 3,
    lastMessageAt: LAST_AT,
    parent: { authorName: "Alice", text: "root" },
    authorId: "usr_alice",
    authorAvatar: "A",
    authorAvatarVersion: 0,
    openerMessageId: "msg_1",
    tags: [],
    preview: "preview text",
    participants: [{ id: "usr_alice", name: "Alice", avatar: "A", avatarVersion: 0 }],
    participantCount: 1,
    ...over,
  }
}

function render(posts: ForumThread[]): string {
  profileState.map = new Map(posts.flatMap((post) => [
    ...(post.authorId && post.parent.authorName
      ? [[post.authorId, {
          id: post.authorId,
          name: post.parent.authorName,
          avatar: post.authorAvatar ?? post.parent.authorName,
          avatarVersion: 0,
        }] as const]
      : []),
    ...(post.participants ?? []).map((participant) => [participant.id, {
      id: participant.id,
      name: participant.name,
      avatar: participant.avatar,
      avatarVersion: participant.avatarVersion ?? 0,
    }] as const),
  ]))
  return renderToStaticMarkup(
    createElement(ForumView, {
      forumChannelId: "cha_forum",
      members: [],
      posts,
      tag: "All",
      onTagChange: () => {},
      onOpenPost: () => {},
    })
  )
}

function renderWithAvailableTags(posts: ForumThread[], availableTags: string[], tag = "All"): string {
  return renderToStaticMarkup(
    createElement(ForumView, {
      forumChannelId: "cha_forum",
      members: [],
      posts,
      tag,
      availableTags,
      onTagChange: () => {},
      onOpenPost: () => {},
    })
  )
}

// Render with the delete affordance wired. `canDeletePost` decides per-post
// visibility; `deletingPost` is the in-flight post id (button disabled).
function renderWithDelete(
  posts: ForumThread[],
  opts: { canDeletePost?: (p: ForumThread) => boolean; deletingPost?: string | null } = {},
): string {
  return renderToStaticMarkup(
    createElement(ForumView, {
      forumChannelId: "cha_forum",
      members: [],
      posts,
      tag: "All",
      onTagChange: () => {},
      onOpenPost: () => {},
      onDeletePost: () => {},
      canDeletePost: opts.canDeletePost ?? (() => true),
      deletingPost: opts.deletingPost ?? null,
    })
  )
}

function renderWithActions(
  post: ForumThread,
  opts: { canEdit?: boolean; canDelete?: boolean; savingTagsFor?: string | null } = {},
): string {
  return renderToStaticMarkup(
    createElement(ForumView, {
      forumChannelId: "cha_forum",
      members: [],
      posts: [post],
      tag: "All",
      onTagChange: () => {},
      onOpenPost: () => {},
      onEditPostTags: () => {},
      canEditPostTags: () => opts.canEdit ?? true,
      savingTagsFor: opts.savingTagsFor ?? null,
      onDeletePost: () => {},
      canDeletePost: () => opts.canDelete ?? true,
    }),
  )
}

describe("ForumView post card header", () => {
  it("only lets the row itself handle Enter or Space, not nested controls", () => {
    const row = new EventTarget()
    const child = new EventTarget()
    expect(shouldActivateForumRow({ key: "Enter", target: row, currentTarget: row })).toBe(true)
    expect(shouldActivateForumRow({ key: " ", target: row, currentTarget: row })).toBe(true)
    expect(shouldActivateForumRow({ key: "Enter", target: child, currentTarget: row })).toBe(false)
    expect(shouldActivateForumRow({ key: "Escape", target: row, currentTarget: row })).toBe(false)
  })

  it("renders the title and opener seq before the creator metadata", () => {
    const preview = "Complete forum preview ".repeat(12)
    const html = render([makePost({ parentSeq: 42, preview })])
    expect(html.indexOf("A post title")).toBeLessThan(html.indexOf(">Alice<"))
    expect(html).toContain('<span class="opacity-60">#</span>42')
    const paragraph = html.match(/<p[^>]*class="([^"]+)"[^>]*>([^<]*)<\/p>/)
    expect(paragraph?.[1]?.split(" ")).toContain("line-clamp-2")
    expect(paragraph?.[2]).toBe(preview)
  })

  it("keeps the full title and complete sequence accessible in the server-rendered fallback", () => {
    const name = "Complete title👩‍👩‍👧‍👦 é ".repeat(12)
    const html = render([makePost({ name, parentSeq: 9007199254740991 })])
    expect(html).toContain(`aria-label="${name} #9007199254740991"`)
    expect(html).toContain(`title="${name}"`)
    expect(html).toContain(`<span class="opacity-60">#</span>9007199254740991`)
    expect(html).toContain(name)
    expect(html).toContain("min-w-0 truncate")
    expect(html).toContain("shrink-0 whitespace-nowrap")
  })

  it("keeps post padding separate from the independent divider", () => {
    const html = render([makePost()])
    const testIdIndex = html.indexOf(tid.forumThreadCard("p1"))
    const rowMarkup = html.slice(Math.max(0, testIdIndex - 250), testIdIndex + 350)
    expect(rowMarkup).toContain("px-4 py-0")
    expect(rowMarkup).not.toContain("border-b")
    expect(rowMarkup).not.toContain("bg-card")
    expect(rowMarkup).not.toContain("rounded-lg border")
  })

  it.each([0, 1, 3])("renders only between-post separators outside the symmetric hover card for %i posts", count => {
    const html = render(Array.from({ length: count }, (_, index) => makePost({ id: `p${index}` })))
    const [actual, positioning] = html.split("data-forum-positioning-skeleton")
    expect(actual.match(/data-slot="separator"/g) ?? []).toHaveLength(Math.max(0, count - 1))
    expect(actual.match(/data-slot="community-forum-list-item"/g) ?? []).toHaveLength(count)
    expect(actual.match(/data-slot="community-forum-list-card"/g) ?? []).toHaveLength(count)
    if (positioning) {
      expect(positioning.match(/data-slot="separator"/g)).toHaveLength(2)
      expect(positioning.match(/data-slot="community-forum-list-item"/g)).toHaveLength(3)
      expect(positioning.match(/data-slot="community-forum-list-card"/g)).toHaveLength(3)
    }
    expect(actual.match(/data-slot="community-forum-list-item" class="[^"]*hover:bg-accent/g) ?? []).toHaveLength(0)
    expect(actual.match(/data-slot="community-forum-list-card" class="[^"]*py-\[6\.6px\][^"]*has-data-page-swipe-navigation-row:hover:bg-accent\/45/g) ?? []).toHaveLength(count)
    if (count > 1) {
      expect(actual).toMatch(/data-slot="separator"[^>]*><\/div><div data-slot="community-forum-list-card"/)
      expect(actual).not.toContain("my-[6.6px]")
    }
  })

  it.each(["Alice", "VeryLongAuthorName".repeat(8), "界".repeat(12)])("preserves the full author name behind its single-line width limit: %s", authorName => {
    const html = render([makePost({
      parent: { authorName, text: "root" },
      participants: [{ id: "usr_alice", name: authorName, avatar: "A", avatarVersion: 0 }],
    })])
    const label = html.match(/<span data-slot="community-forum-post-author"[^>]*>([^<]*)<\/span>/)
    expect(label?.[1]).toBe(authorName)
    expect(label?.[0]).toContain('title="' + authorName + '"')
    expect(label?.[0]).toContain("max-w-[min(12rem,40%)]")
    expect(label?.[0]).toContain("truncate")
  })

  it("solo post renders the creator name and no participant AvatarGroup", () => {
    const html = render([makePost()])
    expect(html).toContain(">Alice<")
    expect(html).not.toContain(tid.forumThreadAvatars("p1"))
  })

  it("renders the creator name and time before the participant AvatarGroup in markup order", () => {
    const html = render([
      makePost({
        participants: [
          { id: "usr_alice", name: "Alice", avatar: "A", avatarVersion: 0 },
          { id: "usr_bob", name: "Bob", avatar: "B", avatarVersion: 0 },
          { id: "usr_cara", name: "Cara", avatar: "C", avatarVersion: 0 },
        ],
      }),
    ])
    const groupTid = tid.forumThreadAvatars("p1")
    expect(html).toContain(groupTid)
    expect(html.indexOf(">Alice<")).toBeGreaterThanOrEqual(0)
    expect(html.indexOf(">Alice<")).toBeLessThan(html.indexOf(groupTid))
    expect(html.indexOf('aria-hidden="true">·</span>')).toBeLessThan(html.indexOf(groupTid))
  })

  it("uses canonical participant identity when the opener snapshot name is empty", () => {
    const html = render([makePost({ parent: { authorName: "", text: "root" } })])
    expect(html).toContain(">Alice<")
  })

  it("renders the time separator for both a solo post and a post with others", () => {
    const solo = render([makePost()])
    expect(solo).toContain('aria-hidden="true">·</span>')

    const withOthers = render([
      makePost({
        participants: [
          { id: "usr_alice", name: "Alice", avatar: "A", avatarVersion: 0 },
          { id: "usr_bob", name: "Bob", avatar: "B", avatarVersion: 0 },
        ],
      }),
    ])
    expect(withOthers).toContain('aria-hidden="true">·</span>')
    expect(withOthers).toContain(tid.forumThreadAvatars("p1"))
  })

  it("does not invent overflow when the author is absent from a capped five-person preview", () => {
    const participants = Array.from({ length: 5 }, (_, index) => ({
      id: `usr_${index}`,
      name: `Person ${index}`,
      avatar: `P${index}`,
      avatarVersion: 0,
    }))
    const html = render([makePost({ participants, participantCount: 6 })])
    expect(html).toContain(tid.forumThreadAvatars("p1"))
    expect(html).not.toContain(">+1<")
  })

  it("shows at most two resting tags and collapses the rest into a touch-safe +N button", () => {
    const html = render([makePost({ tags: ["alpha", "beta", "gamma", "delta"] })])
    expect(html).toContain("#alpha")
    expect(html).toContain("#beta")
    expect(html).toContain("Show 2 more tags")
    expect(html).toContain(">+2<")
  })

  it("keeps the reserved archived state out of the ordinary row tag summary", () => {
    const html = render([makePost({ tags: ["alpha", "archived", "beta"] })])
    expect(html).toContain("#alpha")
    expect(html).toContain("#beta")
    expect(html).not.toContain("#archived")

    const archivedOnly = render([makePost({ tags: ["archived"] })])
    expect(archivedOnly.match(/aria-hidden="true">·<\/span>/g)).toHaveLength(1)
  })
})

describe("ForumView post delete button", () => {
  it("renders the delete button (with aria-label + testid) when canDeletePost is true", () => {
    const html = renderWithDelete([makePost()], { canDeletePost: () => true })
    expect(html).toContain(tid.forumThreadDeleteBtn("p1"))
    expect(html).toContain('aria-label="Delete post"')
  })

  it("does not render the delete button when canDeletePost is false", () => {
    const html = renderWithDelete([makePost()], { canDeletePost: () => false })
    expect(html).not.toContain(tid.forumThreadDeleteBtn("p1"))
  })

  it("does not render the delete button when onDeletePost is absent", () => {
    // render() wires onOpenPost only — no delete handler → no button.
    const html = render([makePost()])
    expect(html).not.toContain(tid.forumThreadDeleteBtn("p1"))
  })

  it("disables the delete button for the post whose delete is in flight", () => {
    const html = renderWithDelete([makePost()], { deletingPost: "p1" })
    // The disabled attribute rides on the button carrying the delete testid.
    const btnIdx = html.indexOf(tid.forumThreadDeleteBtn("p1"))
    expect(btnIdx).toBeGreaterThanOrEqual(0)
    // renderToStaticMarkup emits a bare `disabled` attribute for disabled={true}.
    const around = html.slice(Math.max(0, btnIdx - 200), btnIdx + 200)
    expect(around).toContain("disabled")
  })

  it("does NOT render the ConfirmDialog until the delete button is clicked", () => {
    // Static markup can't fire a click, so the confirm dialog (state-gated) is
    // absent on first paint — proves clicking, not rendering, opens it.
    const html = renderWithDelete([makePost()])
    expect(html).not.toContain("Delete post?")
  })
})

function buttonMarkup(html: string, testId: string) {
  const button = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
    ?.find((markup) => markup.includes(`data-testid="${testId}"`))
  expect(button).toBeDefined()
  return button!
}

describe("ForumView platform post actions", () => {
  it("orders tag, archive, and delete actions with desktop group reveal and stable geometry", () => {
    platformState.hydrated = true
    platformState.platform = "desktop"
    const html = renderWithActions(makePost({ parentSeq: 3 }))
    const tagIndex = html.indexOf(tid.forumThreadTagBtn("p1"))
    const archiveIndex = html.indexOf(tid.forumThreadArchiveBtn("p1"))
    const deleteIndex = html.indexOf(tid.forumThreadDeleteBtn("p1"))
    const tagButton = buttonMarkup(html, tid.forumThreadTagBtn("p1"))
    const archiveButton = buttonMarkup(html, tid.forumThreadArchiveBtn("p1"))
    const deleteButton = buttonMarkup(html, tid.forumThreadDeleteBtn("p1"))

    expect(tagIndex).toBeLessThan(archiveIndex)
    expect(archiveIndex).toBeLessThan(deleteIndex)
    for (const button of [tagButton, archiveButton, deleteButton]) {
      expect(button).toContain("size-8")
      expect(button).not.toContain("sm:size-")
      expect(button).not.toContain("sm:opacity-0")
      expect(button).not.toContain("transition-opacity")
    }
    expect(html).toContain("opacity-0 group-focus-within/card:opacity-100 group-hover/card:opacity-100")
    // Regression: avoid Tailwind has-data-popup-open:* (`:has([data-popup-open])`), which triggers
    // Blink ancestor style invalidation on every popover toggle across the entire community shell.
    expect(html).not.toContain("has-data-popup-open:")
    expect(archiveButton).toContain('aria-label="Archive post"')
    expect(archiveButton).toContain('aria-pressed="false"')
    expect(archiveButton).toContain("disabled:opacity-50")
    expect(deleteButton).toContain("disabled:opacity-50")
    expect(html).toContain("grid-cols-[minmax(0,1fr)_auto]")
    expect(html).not.toContain("row-span-2")
    expect(html).toContain("col-span-full row-start-2")
    expect(html).toContain("grid-rows-[minmax(2rem,max-content)_auto]")
    expect(html).toContain("w-full min-w-0 max-w-full self-center text-base font-semibold leading-snug")
    expect(html).toContain(tid.forumThreadTitle("p1"))
    expect(html).toContain(tid.forumThreadTitleText("p1"))
    expect(html).toContain(tid.forumThreadSeq("p1"))
  })

  it("expresses unarchive state and disables the row action while its tag update is pending", () => {
    const html = renderWithActions(makePost({ tags: ["bug", "archived"] }), {
      savingTagsFor: "p1",
    })
    const archiveIndex = html.indexOf(tid.forumThreadArchiveBtn("p1"))
    const archiveButton = buttonMarkup(html, tid.forumThreadArchiveBtn("p1"))

    expect(archiveButton).toContain('aria-label="Unarchive post"')
    expect(archiveButton).toContain('aria-pressed="true"')
    expect(archiveButton).toContain("disabled")
  })

  it("preserves ordinary tags when toggling the reserved archived status", () => {
    expect(toggleForumArchivedStatus(["bug", "design"]))
      .toEqual(["bug", "design", "archived"])
    expect(toggleForumArchivedStatus(["bug", "archived", "design"]))
      .toEqual(["bug", "design"])
  })

  it("does not render actions or reserve an empty action column without permission", () => {
    const html = renderWithActions(makePost(), { canEdit: false, canDelete: false })

    expect(html).not.toContain(tid.forumThreadTagBtn("p1"))
    expect(html).not.toContain(tid.forumThreadArchiveBtn("p1"))
    expect(html).not.toContain(tid.forumThreadDeleteBtn("p1"))
    expect(html).toContain("grid-rows-[minmax(2rem,max-content)_auto]")
    expect(html).toContain("grid-cols-1")
    expect(html).not.toContain("grid-cols-[minmax(0,1fr)_auto]")
  })

  it("does not expose the archive action when the user may only delete", () => {
    const html = renderWithActions(makePost(), { canEdit: false, canDelete: true })

    expect(html).not.toContain(tid.forumThreadTagBtn("p1"))
    expect(html).not.toContain(tid.forumThreadArchiveBtn("p1"))
    expect(html).toContain(tid.forumThreadDeleteBtn("p1"))
    expect(html).toContain("grid-cols-[minmax(0,1fr)_auto]")
    expect(html).toContain("grid-rows-[minmax(2rem,max-content)_auto]")
  })

  it.each([
    [false, "desktop"],
    [true, "unknown"],
    [true, "mobile"],
  ] as const)("keeps actions visible for hydration=%s platform=%s", (hydrated, platform) => {
    platformState.hydrated = hydrated
    platformState.platform = platform
    const html = renderWithActions(makePost())
    expect(html).toContain(tid.forumThreadTagBtn("p1"))
    expect(html).not.toContain("group-hover/card:opacity-100")
    expect(html).not.toContain("opacity-0")
  })

  it.each([
    [false, false, 0],
    [false, true, 1],
    [true, false, 2],
    [true, true, 3],
  ] as const)("keeps the first title track at least 32px for edit=%s delete=%s (%s actions)", (canEdit, canDelete, count) => {
    const html = renderWithActions(makePost(), { canEdit, canDelete })
    expect(html).toContain("grid-rows-[minmax(2rem,max-content)_auto]")
    expect(html.match(/aria-label="(?:Edit tags|Archive post|Delete post)"/g) ?? []).toHaveLength(count)
    expect(html).toContain(count ? "grid-cols-[minmax(0,1fr)_auto]" : "grid-cols-1")
  })
})

describe("ForumView filter bar / composer swap", () => {

  it("shows the New Post trigger by default (not the composer)", () => {
    const html = render([makePost()])
    // The trigger button renders on first paint, in the filter bar slot.
    expect(html).toContain("New Post")
    // The composer's aria-label region only exists in composing mode.
    expect(html).not.toContain('aria-label="Create post"')
  })

  it("renders the server-query tag controls from the unfiltered result", () => {
    const html = render([makePost({ tags: ["bug", "help"] })])
    expect(html).toContain("#bug")
    expect(html).toContain("#help")
  })

  it("keeps filter tags in one horizontal scroller at every checkpoint beside the fixed action", () => {
    const html = render([makePost({ tags: ["alpha", "beta", "gamma", "delta"] })])
    const railIndex = html.indexOf(tid.forumTagScroller)
    const listIndex = html.indexOf(tid.forumPostList)
    const railMarkup = html.slice(Math.max(0, railIndex - 400), railIndex + 900)
    const listTagEnd = html.indexOf(">", listIndex)
    const listMarkup = html.slice(Math.max(0, listIndex - 300), listTagEnd > listIndex ? listTagEnd + 1 : listIndex + 500)

    expect(html).toContain(tid.forumFilterBar)
    expect(html).toContain(tid.forumTagAll)
    expect(html).toContain(tid.forumNewPost)
    expect(railMarkup).toContain("min-w-0")
    expect(railMarkup).toContain("flex-nowrap")
    expect(railMarkup).toContain("overflow-x-auto")
    expect(railMarkup).toContain("thin-scrollbar")
    expect(railMarkup).toContain("scrollbar-none")
    expect(railMarkup).not.toContain("sm:flex-wrap")
    expect(railMarkup).not.toContain("sm:overflow-x-visible")
    expect(railMarkup).toContain('tabindex="0"')
    expect(listMarkup).toContain("p-0")
    expect(listMarkup).not.toContain("sm:px-4")
  })

  it("keeps the tag rail scrollable without a cross-browser scrollbar gutter", () => {
    const html = render([makePost({ tags: ["alpha", "beta", "gamma", "delta"] })])
    const railIndex = html.indexOf(tid.forumTagScroller)
    const railMarkup = html.slice(Math.max(0, railIndex - 400), railIndex + 900)
    const css = rawContractInput0

    expect(railMarkup).toContain("overflow-x-auto")
    expect(railMarkup).toContain("thin-scrollbar scrollbar-none")
    expect(css).toContain(".scrollbar-none")
    expect(css).toContain("-ms-overflow-style: none")
    expect(css).toContain(".thin-scrollbar.scrollbar-none")
    expect(css).toContain("scrollbar-width: none")
    expect(css).toContain(".scrollbar-none::-webkit-scrollbar")
    expect(css).toContain("display: none")
  })

  it("keeps Archived last in the shared scroller and hides it without archived posts", () => {
    const withoutArchived = renderWithAvailableTags([makePost()], ["bug", "help"])
    expect(withoutArchived).not.toContain(tid.forumTagChip("archived"))

    const html = renderWithAvailableTags([makePost()], ["archived", "bug", "help"], "archived")
    const scrollerIndex = html.indexOf(tid.forumTagScroller)
    const allIndex = html.indexOf(tid.forumTagAll)
    const bugIndex = html.indexOf(tid.forumTagChip("bug"))
    const helpIndex = html.indexOf(tid.forumTagChip("help"))
    const archivedIndex = html.indexOf(tid.forumTagChip("archived"))
    const scrollerCloseIndex = html.indexOf("</div>", scrollerIndex)
    const newPostIndex = html.indexOf(tid.forumNewPost)

    expect(scrollerIndex).toBeGreaterThanOrEqual(0)
    expect(allIndex).toBeGreaterThan(scrollerIndex)
    expect(bugIndex).toBeGreaterThan(allIndex)
    expect(helpIndex).toBeGreaterThan(bugIndex)
    expect(archivedIndex).toBeGreaterThan(helpIndex)
    expect(archivedIndex).toBeLessThan(scrollerCloseIndex)
    expect(archivedIndex).toBeLessThan(newPostIndex)
    const archivedMarkup = buttonMarkup(html, tid.forumTagChip("archived"))
    expect(archivedMarkup).toContain("Archived")
    expect(archivedMarkup).toContain("opacity-100 ring-1")
  })

  it("matches the real responsive filter rail and 28px chip footprints while loading", () => {
    const html = renderToStaticMarkup(createElement(ForumViewSkeleton))
    expect(html.match(/h-7/g)).toHaveLength(4)
    expect(html).not.toContain("h-5 w-10 rounded-full")
    expect(html).toContain("flex-nowrap")
    expect(html).toContain("overflow-x-auto")
    expect(html).toContain("thin-scrollbar scrollbar-none")
    expect(html).not.toContain("sm:flex-wrap")
    expect(html).not.toContain("sm:overflow-x-visible")
    expect(html.match(/rounded-lg/g)).toHaveLength(4)
    expect(html).toContain("pointer-events-none")
    expect(html).toContain("p-0")
    expect(html.match(/data-slot="separator"/g)).toHaveLength(2)
    expect(html).not.toContain("sm:px-4")
    expect(html.match(/min-h-8/g)).toHaveLength(3)
  })

  it("keeps the selected filter ring inside the chip without changing All", () => {
    const html = renderWithAvailableTags([makePost()], ["bug"], "bug")
    const chip = html.match(new RegExp(`<button[^>]*data-testid="${tid.forumTagChip("bug")}"[^>]*>`))?.[0]
    expect(chip).toContain("ring-1 ring-inset ring-current/20")
    expect(chip).toContain("h-7")
    const all = renderWithAvailableTags([makePost()], ["bug"])
      .match(new RegExp(`<button[^>]*data-testid="${tid.forumTagAll}"[^>]*>`))?.[0]
    expect(all).toContain("bg-accent text-foreground")
    expect(all).toContain("h-7")
    expect(all).not.toContain("ring-inset")
  })

  it("switches toolbar layout by pane width via @container without viewport hidden classes", () => {
    const html = renderWithAvailableTags([makePost()], ["design", "bug"])
    expect(html).not.toContain("hidden w-36 sm:block")
    expect(html).not.toContain("sm:inline-flex")
    expect(html).toContain("@container/forum-toolbar")
    expect(html).toContain("@min-[560px]/forum-toolbar:flex-row")
    expect(html).toContain("@min-[560px]/forum-toolbar:order-1")
    expect(html).toContain("@min-[560px]/forum-toolbar:order-2")
    expect(html).toContain("@min-[768px]/forum-toolbar:w-44")
    expect(html).toContain('aria-label="Filter forum posts"')
    expect(html).not.toContain('aria-label="Sort posts:')
  })
})

describe("ForumView post card messageCount guard", () => {
  it("clamps a negative messageCount to 0 on render", () => {
    // Simulates a stale/cached response where the server hadn't yet subtracted
    // the body message. The defensive Math.max(0, …) guard keeps the badge
    // non-negative.
    const html = render([makePost({ messageCount: -3 })])
    // No "-3" anywhere in the rendered badge.
    expect(html).not.toContain(">-3<")
  })
})

describe("filterForumPosts", () => {
  it("matches title, preview and tag without reordering the supplied feed", () => {
    const posts = [
      makePost({ id: "pin", name: "Dark mode", pinnedAt: "2026-12-10T10:00:00.000Z" }),
      makePost({ id: "skip", name: "Release notes" }),
      makePost({ id: "first", preview: "Dark theme fixes", openerCreatedAt: "2026-12-01T10:00:00.000Z" }),
      makePost({ id: "second", tags: ["dark"], openerCreatedAt: "2026-12-05T10:00:00.000Z", lastMessageAt: "2026-12-11T10:00:00.000Z" }),
    ]

    expect(filterForumPosts(posts, "  DARK  ").map((post) => post.id)).toEqual(["pin", "first", "second"])
    expect(filterForumPosts(posts, "missing")).toEqual([])
    expect(filterForumPosts(posts, "   ")).toBe(posts)
  })
})
