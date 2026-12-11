import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { PinOff } from "lucide-react"
import { Pin } from "@/components/icons/lucide"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import shipmas from "@/components/brand/shipmas.module.css"
import technostalgia from "@/components/brand/technostalgia.module.css"
import { IconButton } from "@/components/ui/icon-button"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { ThreadPanelActions } from "@/components/community/channels/thread-panel-actions"
import { ChannelSidebar } from "@/components/community/channels/sidebar/channel-sidebar"
import { useChannelTree } from "@/components/community/channels/sidebar/use-channel-tree"
import { ForumPostItem } from "@/components/community/channels/forum/forum-post-item"
import { Message } from "@/components/community/messages/message"
import { ThreadsPanelList } from "@/components/community/shell/threads-panel-list"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import type { ForumThread, RenderMsg, Thread } from "@/lib/community/models/message"
import type { Category } from "@/lib/community/models/navigation"
import type { CommunityProfile } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { AccountFixtures } from "../../preview/business-fixtures"

const SAMPLE_PROFILES = new Map<string, CommunityProfile>([
  ["user-claire", { id: "user-claire", name: "Claire", avatar: "C", presence: "online" }],
  ["user-maya", { id: "user-maya", name: "Maya", avatar: "M", presence: "offline" }],
  ["user-noah", { id: "user-noah", name: "Noah", avatar: "N", presence: "online" }],
])

const SIDEBAR_CATEGORIES: Category[] = [
  {
    id: "cat-workspace",
    name: "Workspace",
    channels: [
      { id: "ch-forum", name: "product-rfc", type: "forum", active: false, unread: false },
      { id: "ch-general", name: "engineering", type: "text", active: false, unread: false },
    ],
  },
]

function makeInitialSidebarThreads(): Record<string, ForumSidebarThread[]> {
  return {
    "ch-forum": [
      {
        id: "post-pin-1",
        parentChannelId: "ch-forum",
        parentMessageId: "op-pin-1",
        title: "Q3 Architecture Roadmap",
        activityAt: "2026-10-01T08:00:00.000Z",
        expiresAt: "2026-10-04T08:00:00.000Z",
        pinnedAt: "2026-12-10T10:00:00.000Z",
        unread: false,
      },
      {
        id: "post-pin-2",
        parentChannelId: "ch-forum",
        parentMessageId: "op-pin-2",
        title: "Design Tokens v4 Checklist",
        activityAt: "2026-10-02T08:00:00.000Z",
        expiresAt: "2026-10-05T08:00:00.000Z",
        pinnedAt: "2026-12-10T09:00:00.000Z",
        unread: true,
      },
      {
        id: "post-pin-3",
        parentChannelId: "ch-forum",
        parentMessageId: "op-pin-3",
        title: "Release Train Schedule",
        activityAt: "2026-10-03T08:00:00.000Z",
        expiresAt: "2026-10-06T08:00:00.000Z",
        pinnedAt: "2026-12-10T08:00:00.000Z",
        unread: false,
      },
      {
        id: "post-active-1",
        parentChannelId: "ch-forum",
        parentMessageId: "op-active-1",
        title: "Weekly triage notes",
        activityAt: "2026-12-10T11:00:00.000Z",
        expiresAt: "2026-12-13T11:00:00.000Z",
        pinnedAt: null,
        unread: true,
      },
      {
        id: "post-active-2",
        parentChannelId: "ch-forum",
        parentMessageId: "op-active-2",
        title: "Mobile scroll polish",
        activityAt: "2026-12-10T09:30:00.000Z",
        expiresAt: "2026-12-13T09:30:00.000Z",
        pinnedAt: null,
        unread: false,
      },
    ],
    "ch-general": [
      {
        id: "side-pin-1",
        parentChannelId: "ch-general",
        parentMessageId: "op-side-1",
        title: "incident-runbook",
        activityAt: "2026-09-20T08:00:00.000Z",
        expiresAt: "2026-09-23T08:00:00.000Z",
        pinnedAt: "2026-12-10T10:30:00.000Z",
        unread: false,
      },
      {
        id: "side-active-1",
        parentChannelId: "ch-general",
        parentMessageId: "op-side-2",
        title: "ci-sharding-followup",
        activityAt: "2026-12-10T11:15:00.000Z",
        expiresAt: "2026-12-13T11:15:00.000Z",
        pinnedAt: null,
        unread: false,
      },
    ],
  }
}

const SAMPLE_FORUM_POSTS: ForumThread[] = [
  {
    id: "post-pin-1",
    name: "Q3 Architecture Roadmap",
    authorId: "user-claire",
    authorAvatar: "C",
    authorAvatarVersion: 0,
    openerMessageId: "op-pin-1",
    openerCreatedAt: "2026-10-01T08:00:00.000Z",
    parent: { authorId: "user-claire", authorName: "Claire", text: "Core milestones for sync, permissions, and theme packs." },
    lastMessageAt: "2026-12-10T08:30:00.000Z",
    pinnedAt: "2026-12-10T10:00:00.000Z",
    messageCount: 14,
    participants: [
      { id: "user-claire", name: "Claire", avatar: "C", avatarVersion: 0 },
      { id: "user-maya", name: "Maya", avatar: "M", avatarVersion: 0 },
    ],
    participantCount: 2,
    tags: ["rfc", "roadmap"],
    preview: "Core milestones for sync, permissions, and theme packs.",
    parentSeq: 12,
  },
  {
    id: "post-pin-2",
    name: "Design Tokens v4 Checklist",
    authorId: "user-maya",
    authorAvatar: "M",
    authorAvatarVersion: 0,
    openerMessageId: "op-pin-2",
    openerCreatedAt: "2026-10-02T08:00:00.000Z",
    parent: { authorId: "user-maya", authorName: "Maya", text: "Radius, contrast, and semantic tokens across Light/Dark." },
    lastMessageAt: "2026-12-10T09:15:00.000Z",
    pinnedAt: "2026-12-10T09:00:00.000Z",
    messageCount: 8,
    participants: [{ id: "user-maya", name: "Maya", avatar: "M", avatarVersion: 0 }],
    participantCount: 1,
    tags: ["design"],
    preview: "Radius, contrast, and semantic tokens across Light/Dark.",
    parentSeq: 15,
  },
  {
    id: "post-active-1",
    name: "Weekly triage notes",
    authorId: "user-noah",
    authorAvatar: "N",
    authorAvatarVersion: 0,
    openerMessageId: "op-active-1",
    openerCreatedAt: "2026-12-10T10:00:00.000Z",
    parent: { authorId: "user-noah", authorName: "Noah", text: "Open items for this week's release window." },
    lastMessageAt: "2026-12-10T11:00:00.000Z",
    pinnedAt: null,
    messageCount: 5,
    participants: [{ id: "user-noah", name: "Noah", avatar: "N", avatarVersion: 0 }],
    participantCount: 1,
    tags: ["triage"],
    preview: "Open items for this week's release window.",
    parentSeq: 41,
  },
]

const SAMPLE_PANEL_THREADS: Thread[] = [
  {
    id: "side-pin-1",
    name: "incident-runbook",
    pinnedAt: "2026-12-10T10:30:00.000Z",
    messageCount: 19,
    lastMessageAt: "2026-11-18T12:00:00.000Z",
    parent: { authorId: "user-claire", authorName: "Claire", text: "Step-by-step rollback & D1 recovery checklist." },
  },
  {
    id: "side-pin-2",
    name: "release-signoff",
    pinnedAt: "2026-12-10T09:15:00.000Z",
    messageCount: 7,
    lastMessageAt: "2026-11-22T09:00:00.000Z",
    parent: { authorId: "user-maya", authorName: "Maya", text: "Pre-merge screenshot and verification checklist." },
  },
  {
    id: "side-active-1",
    name: "ci-sharding-followup",
    pinnedAt: null,
    messageCount: 4,
    lastMessageAt: "2026-12-10T11:15:00.000Z",
    parent: { authorId: "user-noah", authorName: "Noah", text: "Tracking 5-shard runtimes on shared diffs." },
  },
]

const SAMPLE_THREAD_CAPSULE_MESSAGES: RenderMsg[] = [
  {
    id: "msg-side-pin-1",
    type: "chat",
    authorName: "Claire",
    authorAvatar: "C",
    authorAvatarVersion: 0,
    content: "Pinned the rollback & D1 recovery runbook so everyone can jump straight back in.",
    createdAt: "2026-12-10T08:15:00.000Z",
    grouped: false,
    thread: {
      id: "side-pin-1",
      name: "incident-runbook",
      messageCount: 19,
      lastReplyAt: "2026-12-10T10:30:00.000Z",
      pinnedAt: "2026-12-10T10:30:00.000Z",
    },
  },
  {
    id: "msg-side-active-1",
    type: "chat",
    authorName: "Noah",
    authorAvatar: "N",
    authorAvatarVersion: 0,
    content: "Tracking 5-shard unit runtimes after the shared package fan-out update.",
    createdAt: "2026-12-10T10:45:00.000Z",
    grouped: false,
    thread: {
      id: "side-active-1",
      name: "ci-sharding-followup",
      messageCount: 4,
      lastReplyAt: "2026-12-10T11:15:00.000Z",
      pinnedAt: null,
    },
  },
]

function PersonalThreadPinsShowcase({
  pack = "default",
  dark = false,
}: {
  pack?: "default" | "technostalgia" | "shipmas"
  dark?: boolean
}) {
  const tree = useChannelTree(SIDEBAR_CATEGORIES)
  const [threadsByParent, setThreadsByParent] = useState(makeInitialSidebarThreads)
  const [activeThreadId, setActiveThreadId] = useState<string | null>("post-pin-2")
  const [headerPinned, setHeaderPinned] = useState(true)
  const [splitPinned, setSplitPinned] = useState(false)

  const toggleSidebarPin = (target: ForumSidebarThread) => {
    setThreadsByParent((prev) => {
      const list = prev[target.parentChannelId] ?? []
      const nextList = list
        .map((row) => row.id === target.id ? { ...row, pinnedAt: row.pinnedAt ? null : new Date().toISOString() } : row)
        .sort((a, b) => {
          if (a.pinnedAt && b.pinnedAt) return b.pinnedAt.localeCompare(a.pinnedAt) || b.id.localeCompare(a.id)
          if (a.pinnedAt) return -1
          if (b.pinnedAt) return 1
          return b.activityAt.localeCompare(a.activityAt) || b.id.localeCompare(a.id)
        })
      return { ...prev, [target.parentChannelId]: nextList }
    })
  }

  const themeClass = pack === "technostalgia" ? technostalgia.theme : pack === "shipmas" ? shipmas.theme : ""
  const modeAttrs = pack === "technostalgia" ? { "data-tn-mode": dark ? "dark" : "light" } : {}

  return (
    <AccountFixtures>
      <div
        {...modeAttrs}
        className={`${themeClass} grid grid-cols-1 gap-6 bg-background p-6 text-foreground lg:grid-cols-[260px_minmax(0,1fr)]`}
      >
        <div className="flex flex-col gap-2">
          <div className="px-1 text-xs font-medium text-muted-foreground">Sidebar (3 pinned + 1 pinned + active)</div>
          <div className="flex h-112 w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar">
            <ChannelSidebar
              tree={tree}
              serverName="Acme Studio"
              activeChannel="ch-forum"
              setActiveChannel={fn()}
              forumThreadsByParent={threadsByParent}
              activeThreadId={activeThreadId}
              onSelectForumThread={(_, id) => setActiveThreadId(id)}
              onTogglePinThread={toggleSidebarPin}
              isAdmin={false}
              currentUserId="user-claire"
            />
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-col gap-2">
            <div className="px-1 text-xs font-medium text-muted-foreground">Post / Thread Headers (Full-Screen &amp; Split View)</div>
            <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
              <div className="overflow-hidden rounded-lg border border-border bg-background">
                <ChannelHeader
                  channel="Q3 Architecture Roadmap"
                  kind="thread"
                  rightPanel={null}
                  onToggle={fn()}
                  notifLevel={USE_SERVER_DEFAULT}
                  onSetNotifLevel={fn()}
                  tools={{ threads: false }}
                  extraActions={(
                    <IconButton
                      variant="ghost"
                      size="icon-sm"
                      data-testid={tid.threadHeaderPinToggle}
                      aria-pressed={headerPinned}
                      tooltip={headerPinned ? "Unpin post" : "Pin post to top"}
                      className={headerPinned ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground"}
                      onClick={() => setHeaderPinned((v) => !v)}
                    >
                      {headerPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                    </IconButton>
                  )}
                />
              </div>
              <div className="overflow-hidden rounded-lg border border-border bg-background">
                <ChannelHeader
                  channel="incident-runbook"
                  kind="thread"
                  rightPanel={null}
                  onToggle={fn()}
                  notifLevel={USE_SERVER_DEFAULT}
                  onSetNotifLevel={fn()}
                  tools={{ threads: false }}
                  compactActions
                  endActions={(
                    <>
                      <IconButton
                        variant="ghost"
                        size="icon-sm"
                        aria-pressed={splitPinned}
                        tooltip={splitPinned ? "Unpin thread" : "Pin thread to top"}
                        className={splitPinned ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground"}
                        onClick={() => setSplitPinned((v) => !v)}
                      >
                        {splitPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                      </IconButton>
                      <ThreadPanelActions onFullscreen={fn()} onClose={fn()} />
                    </>
                  )}
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <div className="flex flex-col gap-2">
              <div className="px-1 text-xs font-medium text-muted-foreground">Forum Post List (Pinned Top, Indicator Only)</div>
              <div className="divide-y divide-border rounded-xl border border-border bg-card py-2">
                {SAMPLE_FORUM_POSTS.map((post) => (
                  <div key={post.id} className="py-3">
                    <ForumPostItem post={post} profilesByUserId={SAMPLE_PROFILES} onOpen={fn()} />
                  </div>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="px-1 text-xs font-medium text-muted-foreground">Threads Panel (Pinned Top, Indicator Only)</div>
              <div className="rounded-xl border border-border bg-card p-3">
                <ThreadsPanelList
                  threads={SAMPLE_PANEL_THREADS}
                  threadsKnown
                  profilesByUserId={SAMPLE_PROFILES}
                  onOpenThread={fn()}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <div className="px-1 text-xs font-medium text-muted-foreground">Message-Area Side-Thread Capsules (Pinned vs Unpinned)</div>
            <div className="divide-y divide-border rounded-xl border border-border bg-card py-2">
              {SAMPLE_THREAD_CAPSULE_MESSAGES.map((m) => (
                <div key={m.id} className="py-1">
                  <Message m={m} onOpenThread={fn()} readOnly />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </AccountFixtures>
  )
}

async function assertPinnedThreadSidebarRadii(canvasElement: HTMLElement, expectedCornerPx?: string) {
  await waitFor(async () => {
    const trioTop = canvasElement.querySelector<HTMLElement>('[data-testid="community-forum-sidebar-thread-post-pin-1"]')
    const trioMid = canvasElement.querySelector<HTMLElement>('[data-testid="community-forum-sidebar-thread-post-pin-2"]')
    const trioBottom = canvasElement.querySelector<HTMLElement>('[data-testid="community-forum-sidebar-thread-post-pin-3"]')
    const unpinned = canvasElement.querySelector<HTMLElement>('[data-testid="community-forum-sidebar-thread-post-active-1"]')
    const single = canvasElement.querySelector<HTMLElement>('[data-testid="community-forum-sidebar-thread-side-pin-1"]')
    const pinBadge = canvasElement.querySelector<SVGSVGElement>('[data-testid="community-thread-pinned-post-pin-1"]')
    const pinToggle = canvasElement.querySelector<HTMLButtonElement>('[data-testid="community-thread-pin-toggle-post-pin-1"]')
    const capsulePinnedBadge = canvasElement.querySelector<SVGSVGElement>('[data-testid="community-message-thread-pinned-side-pin-1"]')
    const capsulePinnedPill = canvasElement.querySelector<HTMLButtonElement>('[data-testid="community-thread-indicator-msg-side-pin-1"]')

    await expect(trioTop).not.toBeNull()
    await expect(trioMid).not.toBeNull()
    await expect(trioBottom).not.toBeNull()
    await expect(unpinned).not.toBeNull()
    await expect(single).not.toBeNull()
    await expect(pinBadge).not.toBeNull()
    await expect(pinToggle).not.toBeNull()
    await expect(capsulePinnedBadge).not.toBeNull()
    await expect(capsulePinnedPill).not.toBeNull()

    const radii = (el: HTMLElement) => {
      const s = getComputedStyle(el)
      return [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius]
    }
    const corner = expectedCornerPx ?? getComputedStyle(unpinned!).borderTopLeftRadius
    await expect(Number.parseFloat(corner)).toBeGreaterThan(0)
    await expect(radii(single!)).toEqual([corner, corner, corner, corner])
    await expect(radii(trioTop!)).toEqual([corner, corner, corner, corner])
    await expect(radii(trioMid!)).toEqual([corner, corner, corner, corner])
    await expect(radii(trioBottom!)).toEqual([corner, corner, corner, corner])
    await expect(radii(unpinned!)).toEqual([corner, corner, corner, corner])
    await expect(trioTop!.hasAttribute("data-pinned-group")).toBe(false)
    await expect(getComputedStyle(pinBadge!).borderTopLeftRadius).toBe("0px")
    await expect(getComputedStyle(capsulePinnedBadge!).borderTopLeftRadius).toBe("0px")

    const capsuleWidthBefore = capsulePinnedPill!.getBoundingClientRect().width
    await userEvent.hover(capsulePinnedPill!)
    await expect(Math.abs(capsulePinnedPill!.getBoundingClientRect().width - capsuleWidthBefore)).toBeLessThanOrEqual(0.5)

    await userEvent.hover(trioTop!)
    await expect(radii(trioTop!)).toEqual([corner, corner, corner, corner])
    trioTop!.focus()
    await expect(getComputedStyle(pinBadge!).display).toBe("none")
    trioTop!.blur()
    await expect(getComputedStyle(pinBadge!).display).not.toBe("none")
  })
}

const meta = {
  title: "Web/Business/Personal thread pins",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const DefaultLight: Story = {
  render: () => <PersonalThreadPinsShowcase pack="default" />,
  play: async ({ canvasElement }) => {
    await assertPinnedThreadSidebarRadii(canvasElement)
  },
}

export const DefaultDark: Story = {
  globals: { theme: "dark" },
  render: () => <PersonalThreadPinsShowcase pack="default" dark />,
  play: async ({ canvasElement }) => {
    await assertPinnedThreadSidebarRadii(canvasElement)
  },
}

export const TechnostalgiaLight: Story = {
  render: () => <PersonalThreadPinsShowcase pack="technostalgia" />,
  play: async ({ canvasElement }) => {
    await assertPinnedThreadSidebarRadii(canvasElement, "10px")
  },
}

export const TechnostalgiaDark: Story = {
  globals: { theme: "dark" },
  render: () => <PersonalThreadPinsShowcase pack="technostalgia" dark />,
  play: async ({ canvasElement }) => {
    await assertPinnedThreadSidebarRadii(canvasElement, "10px")
  },
}

export const ShipmasDark: Story = {
  globals: { theme: "dark" },
  render: () => <PersonalThreadPinsShowcase pack="shipmas" dark />,
  play: async ({ canvasElement }) => {
    await assertPinnedThreadSidebarRadii(canvasElement)
  },
}
