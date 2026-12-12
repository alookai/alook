import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import technostalgia from "@/components/brand/technostalgia-community"
import { ForumView, ForumViewSkeleton } from "@/components/community/channels/forum/forum-view"
import type { ForumThread } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { AccountFixtures } from "../../preview/business-fixtures"

const SAMPLE_TAGS = ["design", "frontend", "perf", "release", "bug", "archived"]

const SAMPLE_MEMBERS: Member[] = [
  { id: "user-claire", userId: "user-claire", name: "Claire", discriminator: "1001", avatar: "C", avatarVersion: 0, status: "online", sub: "Designer", role: "owner" },
  { id: "user-noah", userId: "user-noah", name: "Noah", discriminator: "1002", avatar: "N", avatarVersion: 0, status: "online", sub: "Engineer", role: "member" },
  { id: "user-maya", userId: "user-maya", name: "Maya", discriminator: "1003", avatar: "M", avatarVersion: 0, status: "offline", sub: "Engineer", role: "member" },
]

const SAMPLE_POSTS: ForumThread[] = [
  {
    id: "post-1",
    name: "Q3 Architecture Roadmap & Split Pane Standards",
    parentSeq: 41,
    messageCount: 14,
    lastMessageAt: "2026-12-10T10:00:00.000Z",
    openerCreatedAt: "2026-12-02T09:00:00.000Z",
    pinnedAt: "2026-12-10T09:00:00.000Z",
    parent: { authorName: "Claire", text: "Outline for container-based responsive panels." },
    authorId: "user-claire",
    authorAvatar: "C",
    authorAvatarVersion: 0,
    openerMessageId: "op-1",
    tags: ["design", "frontend"],
    preview: "Use container queries whenever a channel pane can narrow inside desktop Split View.",
    participants: [{ id: "user-claire", name: "Claire", avatar: "C", avatarVersion: 0 }],
    participantCount: 3,
  },
  {
    id: "post-2",
    name: "Chromium Performance Budget Notes",
    parentSeq: 38,
    messageCount: 6,
    lastMessageAt: "2026-12-09T14:30:00.000Z",
    openerCreatedAt: "2026-12-08T11:00:00.000Z",
    parent: { authorName: "Noah", text: "Baseline metrics for channel switching." },
    authorId: "user-noah",
    authorAvatar: "N",
    authorAvatarVersion: 0,
    openerMessageId: "op-2",
    tags: ["perf", "release"],
    preview: "Keep forced layout near zero when switching between forum categories.",
    participants: [{ id: "user-noah", name: "Noah", avatar: "N", avatarVersion: 0 }],
    participantCount: 2,
  },
  {
    id: "post-3",
    name: "Fix mobile horizontal rail spacing",
    parentSeq: 35,
    messageCount: 3,
    lastMessageAt: "2026-12-08T18:15:00.000Z",
    openerCreatedAt: "2026-12-06T16:00:00.000Z",
    parent: { authorName: "Maya", text: "Tag strip should stay scrollable without clipping." },
    authorId: "user-maya",
    authorAvatar: "M",
    authorAvatarVersion: 0,
    openerMessageId: "op-3",
    tags: ["bug"],
    preview: "Verified down to 360px pane width with edge fade preserved.",
    participants: [{ id: "user-maya", name: "Maya", avatar: "M", avatarVersion: 0 }],
    participantCount: 2,
  },
]

function ForumPaneCard({
  paneId,
  label,
  width,
  readOnly = false,
  skeleton = false,
}: {
  paneId: string
  label: string
  width: number
  readOnly?: boolean
  skeleton?: boolean
}) {
  const [tag, setTag] = useState("All")
  const filteredPosts = tag === "All"
    ? SAMPLE_POSTS
    : SAMPLE_POSTS.filter((post) => post.tags.includes(tag))

  return (
    <section
      data-forum-pane={paneId}
      style={{ width: `min(100%, ${width + 2}px)` }}
      className="flex h-105 max-w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-xs"
    >
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-border px-4 text-xs font-medium text-muted-foreground">
        <span>{label}</span>
        <span>{width}px</span>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {skeleton ? (
          <ForumViewSkeleton />
        ) : (
          <ForumView
            forumChannelId={`forum-${paneId}`}
            members={SAMPLE_MEMBERS}
            posts={filteredPosts}
            tag={tag}
            tagsKnown
            availableTags={SAMPLE_TAGS}
            readOnly={readOnly}
            onTagChange={setTag}
            onOpenPost={fn()}
          />
        )}
      </div>
    </section>
  )
}

async function assertToolbarGeometry(pane: HTMLElement, mode: "wide" | "narrow", readOnly = false) {
  const filterBar = pane.querySelector<HTMLElement>(`[data-testid="${tid.forumFilterBar}"]`)
  const tagScroller = pane.querySelector<HTMLElement>(`[data-testid="${tid.forumTagScroller}"]`)
  const allChip = pane.querySelector<HTMLElement>(`[data-testid="${tid.forumTagAll}"]`)
  const searchInput = pane.querySelector<HTMLInputElement>('input[aria-label="Filter forum posts"]')
  const sortButton = pane.querySelector<HTMLButtonElement>('button[aria-label^="Sort posts:"]')
  const rightAction = pane.querySelector<HTMLElement>(
    readOnly
      ? `[data-testid="${tid.channelReadOnlyBanner}"]`
      : `[data-testid="${tid.forumNewPost}"]`,
  )

  await expect(filterBar).not.toBeNull()
  await expect(tagScroller).not.toBeNull()
  await expect(allChip).not.toBeNull()
  await expect(searchInput).not.toBeNull()
  await expect(sortButton).not.toBeNull()
  await expect(rightAction).not.toBeNull()

  const paneRect = pane.getBoundingClientRect()
  const barRect = filterBar!.getBoundingClientRect()
  const tagRect = tagScroller!.getBoundingClientRect()
  const allRect = allChip!.getBoundingClientRect()
  const inputRect = searchInput!.getBoundingClientRect()
  const sortRect = sortButton!.getBoundingClientRect()
  const actionRect = rightAction!.getBoundingClientRect()

  await expect(filterBar!.scrollWidth).toBeLessThanOrEqual(filterBar!.clientWidth + 1)
  await expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth + 1)

  await expect(allRect.width).toBeGreaterThanOrEqual(30)
  await expect(allRect.height).toBeGreaterThanOrEqual(24)
  await expect(inputRect.width).toBeGreaterThanOrEqual(110)
  await expect(sortRect.width).toBeGreaterThanOrEqual(60)
  await expect(actionRect.width).toBeGreaterThanOrEqual(75)

  await expect(inputRect.right).toBeLessThanOrEqual(sortRect.left + 1)
  await expect(sortRect.right).toBeLessThanOrEqual(actionRect.left + 1)
  await expect(actionRect.right).toBeLessThanOrEqual(paneRect.right + 1)
  await expect(inputRect.left).toBeGreaterThanOrEqual(paneRect.left - 1)

  const inputMidY = inputRect.top + inputRect.height / 2
  const sortMidY = sortRect.top + sortRect.height / 2
  const actionMidY = actionRect.top + actionRect.height / 2
  await expect(Math.abs(inputMidY - sortMidY)).toBeLessThanOrEqual(4)
  await expect(Math.abs(sortMidY - actionMidY)).toBeLessThanOrEqual(4)

  if (mode === "wide") {
    const tagMidY = tagRect.top + tagRect.height / 2
    await expect(Math.abs(tagMidY - inputMidY)).toBeLessThanOrEqual(4)
    await expect(tagRect.right).toBeLessThanOrEqual(inputRect.left + 1)
    await expect(barRect.height).toBeLessThanOrEqual(64)
  } else {
    await expect(tagRect.top).toBeGreaterThanOrEqual(Math.max(inputRect.bottom, sortRect.bottom, actionRect.bottom) - 1)
    await expect(Math.abs(tagRect.width - barRect.width)).toBeLessThanOrEqual(2)
    await expect(Math.abs(allRect.left - inputRect.left)).toBeLessThanOrEqual(2)
  }
}

const meta = {
  title: "Web/Business/Forum toolbar",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const ResponsivePanes: Story = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-muted/30 p-6">
      <ForumPaneCard paneId="wide-760" label="Wide Desktop" width={760} />
      <ForumPaneCard paneId="threshold-560" label="Wide Threshold" width={560} />
      <ForumPaneCard paneId="split-420" label="Split View" width={420} />
      <ForumPaneCard paneId="mobile-390" label="Mobile" width={390} />
      <ForumPaneCard paneId="compact-360" label="Compact Narrow" width={360} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const wide = canvasElement.querySelector<HTMLElement>('[data-forum-pane="wide-760"]')!
    const threshold = canvasElement.querySelector<HTMLElement>('[data-forum-pane="threshold-560"]')!
    const split = canvasElement.querySelector<HTMLElement>('[data-forum-pane="split-420"]')!
    const mobile = canvasElement.querySelector<HTMLElement>('[data-forum-pane="mobile-390"]')!
    const compact = canvasElement.querySelector<HTMLElement>('[data-forum-pane="compact-360"]')!

    await assertToolbarGeometry(wide, "wide")
    await assertToolbarGeometry(threshold, "wide")
    await assertToolbarGeometry(split, "narrow")
    await assertToolbarGeometry(mobile, "narrow")
    await assertToolbarGeometry(compact, "narrow")

    const splitInput = split.querySelector<HTMLInputElement>('input[aria-label="Filter forum posts"]')!
    await userEvent.type(splitInput, "Budget")
    await waitFor(async () => {
      await expect(split.querySelector(`[data-testid="${tid.forumThreadCard("post-2")}"]`)).not.toBeNull()
      await expect(split.querySelector(`[data-testid="${tid.forumThreadCard("post-1")}"]`)).toBeNull()
    })

    const clearBtn = split.querySelector<HTMLButtonElement>('button[aria-label="Clear post filter"]')!
    await userEvent.click(clearBtn)
    await waitFor(async () => {
      await expect(splitInput.value).toBe("")
      await expect(split.querySelector(`[data-testid="${tid.forumThreadCard("post-1")}"]`)).not.toBeNull()
    })

    const splitSort = split.querySelector<HTMLButtonElement>('button[aria-label="Sort posts: Recent activity"]')!
    await userEvent.click(splitSort)
    await waitFor(async () => {
      await expect(split.querySelector('button[aria-label="Sort posts: Newest first"]')).not.toBeNull()
    })
    const splitSortNewest = split.querySelector<HTMLButtonElement>('button[aria-label="Sort posts: Newest first"]')!
    await userEvent.click(splitSortNewest)
    await waitFor(async () => {
      await expect(split.querySelector('button[aria-label="Sort posts: Recent activity"]')).not.toBeNull()
    })
    splitSortNewest.blur()
  },
}

export const TechnostalgiaPanes: Story = {
  render: () => (
    <div className="flex flex-col gap-6 bg-muted/30 p-6">
      <div className={`${technostalgia.theme} rounded-2xl p-5`} data-tn-mode="light" data-tn-band="light">
        <div className="flex flex-wrap items-start gap-6">
          <ForumPaneCard paneId="tn-light-wide" label="Technostalgia Light · Wide" width={760} />
          <ForumPaneCard paneId="tn-light-split" label="Technostalgia Light · Split" width={420} />
          <ForumPaneCard paneId="tn-light-mobile" label="Technostalgia Light · Mobile" width={390} />
        </div>
      </div>
      <div className={`dark ${technostalgia.theme} rounded-2xl p-5`} data-tn-mode="dark" data-tn-band="dark">
        <div className="flex flex-wrap items-start gap-6">
          <ForumPaneCard paneId="tn-dark-wide" label="Technostalgia Dark · Wide" width={760} />
          <ForumPaneCard paneId="tn-dark-split" label="Technostalgia Dark · Split" width={420} />
          <ForumPaneCard paneId="tn-dark-mobile" label="Technostalgia Dark · Mobile" width={390} />
        </div>
      </div>
    </div>
  ),
  play: async ({ canvasElement }) => {
    for (const [id, mode] of [
      ["tn-light-wide", "wide"],
      ["tn-light-split", "narrow"],
      ["tn-light-mobile", "narrow"],
      ["tn-dark-wide", "wide"],
      ["tn-dark-split", "narrow"],
      ["tn-dark-mobile", "narrow"],
    ] as const) {
      const pane = canvasElement.querySelector<HTMLElement>(`[data-forum-pane="${id}"]`)!
      await assertToolbarGeometry(pane, mode)
    }
  },
}

export const ReadOnlyAndSkeleton: Story = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-muted/30 p-6">
      <ForumPaneCard paneId="readonly-split" label="Read-only · Split" width={420} readOnly />
      <ForumPaneCard paneId="readonly-mobile" label="Read-only · Mobile" width={390} readOnly />
      <ForumPaneCard paneId="skeleton-wide" label="Skeleton · Wide" width={760} skeleton />
      <ForumPaneCard paneId="skeleton-split" label="Skeleton · Split" width={420} skeleton />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await assertToolbarGeometry(canvasElement.querySelector<HTMLElement>('[data-forum-pane="readonly-split"]')!, "narrow", true)
    await assertToolbarGeometry(canvasElement.querySelector<HTMLElement>('[data-forum-pane="readonly-mobile"]')!, "narrow", true)

    const skWide = canvasElement.querySelector<HTMLElement>('[data-forum-pane="skeleton-wide"] [data-testid="community-forum-filter-bar"]')!
    const skSplit = canvasElement.querySelector<HTMLElement>('[data-forum-pane="skeleton-split"] [data-testid="community-forum-filter-bar"]')!
    await expect(skWide.getBoundingClientRect().height).toBeLessThanOrEqual(64)
    await expect(skSplit.getBoundingClientRect().height).toBeGreaterThan(skWide.getBoundingClientRect().height + 20)
  },
}

export const PostActions: Story = {
  render: () => (
    <div className="flex h-120 w-full max-w-2xl flex-col bg-background">
      <ForumView
        forumChannelId="forum-actions"
        members={SAMPLE_MEMBERS}
        posts={SAMPLE_POSTS}
        tag="All"
        availableTags={SAMPLE_TAGS}
        onTagChange={fn()}
        onOpenPost={fn()}
        onEditPostTags={fn()}
        onDeletePost={fn()}
        canEditPostTags={(post) => post.id !== "post-3"}
        canDeletePost={(post) => post.id !== "post-2"}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const tag = await canvas.findByTestId(tid.forumThreadTagBtn("post-1"))
    const buttons = [
      tag,
      canvas.getByTestId(tid.forumThreadArchiveBtn("post-1")),
      canvas.getByTestId(tid.forumThreadDeleteBtn("post-1")),
    ]
    let left = tag.getBoundingClientRect().left
    for (const button of buttons) {
      const rect = button.getBoundingClientRect()
      await expect(rect.width).toBe(32)
      await expect(rect.height).toBe(32)
      await expect(rect.left).toBeCloseTo(left)
      left = rect.right + 2
    }
    await expect(canvas.queryByTestId(tid.forumThreadDeleteBtn("post-2"))).toBeNull()
    await expect(canvas.queryByTestId(tid.forumThreadTagBtn("post-3"))).toBeNull()
    tag.focus()
    await waitFor(async () => expect(tag).toBeVisible())
    tag.blur()
  },
}
