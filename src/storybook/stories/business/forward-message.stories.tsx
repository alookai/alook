import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent, waitFor, within } from "storybook/test"
import type { ForwardedMessageEmbed } from "@alook/shared"
import festiveLights from "@/components/brand/festive-lights.module.css"
import technostalgia from "@/components/brand/technostalgia-community"
import { Button } from "@/components/ui/button"
import { DmFollowingBotsProvider } from "@/components/community/channels/channel-following-bots"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { ChannelSidebar } from "@/components/community/channels/sidebar/channel-sidebar"
import { useChannelTree } from "@/components/community/channels/sidebar/use-channel-tree"
import { ForwardMessageDialog } from "@/components/community/messages/forward-message-dialog"
import { ForwardedMessageCard } from "@/components/community/messages/forwarded-message-card"
import { ForwardedMessagesSheet } from "@/components/community/messages/forwarded-messages-sheet"
import { OpenArtifactSheet } from "@/components/community/messages/media/open-artifact-sheet"
import type { ForwardedMessagesPreviewTarget } from "@/stores/community"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"
import { sortDmsByActivity } from "@/lib/community/channels/dm-order"
import type { Attachment, RenderMsg } from "@/lib/community/models/message"
import type { Category } from "@/lib/community/models/navigation"
import type { DM } from "@/lib/community/models/people"
import { FestiveLightsSidebarBackdrop, FestiveLightsSidebarControls } from "@/lib/theme/packs/festive-lights-decorations"
import { AccountFixtures } from "../../preview/business-fixtures"

const SAMPLE_MESSAGES: RenderMsg[] = [
  {
    id: "fwd-msg-1",
    type: "chat",
    authorId: "user-alice",
    authorName: "Alice",
    authorAvatar: "A",
    content: "Shipped per-server scoped themes and DM pinning — ready for QA screenshots.",
    createdAt: "2026-12-09T14:20:00.000Z",
    grouped: false,
  },
  {
    id: "fwd-msg-2",
    type: "chat",
    authorId: "user-bob",
    authorName: "Bob",
    authorAvatar: "B",
    content: "Confirmed 0px horizontal overflow across desktop and 390px mobile.",
    createdAt: "2026-12-09T14:21:00.000Z",
    grouped: false,
  },
]

const SAMPLE_SERVERS: ForwardServerOption[] = [
  { id: "srv-acme", name: "Acme HQ", initial: "A", icon: null, writableCount: 3 },
  { id: "srv-design", name: "Design Studio", initial: "D", icon: null, writableCount: 2 },
]

const SAMPLE_DMS: ForwardTarget[] = [
  {
    id: "dm-claire",
    kind: "dm",
    label: "Claire",
    subtitle: "@claire#1042",
    href: "/c/me/dm-claire",
    pinnedAt: "2026-12-09T12:00:00.000Z",
    canWrite: true,
    userId: "user-claire",
    avatar: "C",
    activityAt: "2026-12-09T14:15:00.000Z",
    visitedRank: 0,
  },
  {
    id: "grp-launch",
    kind: "group_dm",
    label: "Launch Crew",
    subtitle: "4 members",
    href: "/c/me/grp-launch",
    pinnedAt: "2026-12-09T11:30:00.000Z",
    canWrite: true,
    memberCount: 4,
    memberPreviews: [
      { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0 },
      { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0 },
    ],
    activityAt: "2026-12-09T13:50:00.000Z",
    visitedRank: 2,
  },
  {
    id: "dm-maya",
    kind: "dm",
    label: "Maya",
    subtitle: "@maya#2208",
    href: "/c/me/dm-maya",
    pinnedAt: null,
    canWrite: true,
    userId: "user-maya",
    avatar: "M",
    activityAt: "2026-12-09T13:10:00.000Z",
  },
]

const SAMPLE_CHANNELS_BY_SERVER: Record<string, ForwardTarget[]> = {
  "srv-acme": [
    {
      id: "ch-general",
      kind: "channel",
      label: "general",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-general",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      canWrite: true,
      activityAt: "2026-12-09T14:10:00.000Z",
      visitedRank: 1,
    },
    {
      id: "ch-announcements",
      kind: "channel",
      label: "announcements",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-announcements",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 1,
      canWrite: false,
      readOnlyReason: "Read-only",
      activityAt: "2026-12-09T10:00:00.000Z",
    },
    {
      id: "ch-design-ops",
      kind: "channel",
      label: "design-ops",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-design-ops",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-private",
      categoryName: "Private",
      categoryPosition: 1,
      position: 0,
      isPrivate: true,
      canWrite: true,
      activityAt: "2026-12-09T14:05:00.000Z",
      visitedRank: 3,
    },
    {
      id: "th-release-checklist",
      kind: "thread",
      label: "Release QA checklist",
      subtitle: "Acme HQ · /general",
      href: "/c/channels/srv-acme/th-release-checklist",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      pinnedAt: "2026-12-09T14:00:00.000Z",
      parentChannelId: "ch-general",
      parentChannelName: "general",
      parentChannelType: "text",
      canWrite: true,
      activityAt: "2026-12-09T14:12:00.000Z",
    },
    {
      id: "th-ship-notes",
      kind: "thread",
      label: "v0.1.92 rollout notes",
      subtitle: "Acme HQ · /general",
      href: "/c/channels/srv-acme/th-ship-notes",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      parentChannelId: "ch-general",
      parentChannelName: "general",
      parentChannelType: "text",
      canWrite: true,
      activityAt: "2026-12-09T13:50:00.000Z",
    },
    {
      id: "th-forum-pin",
      kind: "thread",
      label: "Forward picker channel tree parity",
      subtitle: "Acme HQ · /issues",
      href: "/c/channels/srv-acme/th-forum-pin",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 2,
      pinnedAt: "2026-12-09T13:30:00.000Z",
      parentChannelId: "ch-issues",
      parentChannelName: "issues",
      parentChannelType: "forum",
      canWrite: true,
      activityAt: "2026-12-09T14:08:00.000Z",
    },
  ],
  "srv-design": [
    {
      id: "ch-critique",
      kind: "channel",
      label: "critique",
      subtitle: "Design Studio",
      href: "/c/channels/srv-design/ch-critique",
      serverId: "srv-design",
      serverName: "Design Studio",
      serverInitial: "D",
      categoryId: "cat-studio",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      canWrite: true,
      activityAt: "2026-12-09T12:00:00.000Z",
    },
  ],
}

const SAMPLE_QUICK_PICKS: ForwardTarget[] = [
  SAMPLE_DMS[0]!,
  SAMPLE_CHANNELS_BY_SERVER["srv-acme"]![0]!,
  SAMPLE_DMS[1]!,
  SAMPLE_CHANNELS_BY_SERVER["srv-acme"]![2]!,
]

const SINGLE_PUBLIC_FORWARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "channel",
  sourceLabel: "#general",
  sourceRef: "/acme#1234/general#42",
  items: [
    {
      authorId: "user-alice",
      authorName: "Alice",
      authorAvatar: "A",
      content: "Release notes are live now. Pinning DMs and cross-channel forwarding are ready in this build.",
      createdAt: "2026-12-09T14:20:00.000Z",
      attachments: [
        { id: "att-1", filename: "release-notes.md", contentType: "text/markdown", size: 4210 },
      ],
    },
  ],
}

const BUNDLE_DM_FORWARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "dm",
  items: [
    {
      authorId: "user-bob",
      authorName: "Bob",
      authorAvatar: "B",
      content: "Desktop and 390px mobile screenshots both look crisp in light and dark mode.",
      createdAt: "2026-12-09T14:22:00.000Z",
    },
    {
      authorId: "user-claire",
      authorName: "Claire",
      authorAvatar: "C",
      content: "CI is green and DB query check passed with zero table scans.",
      createdAt: "2026-12-09T14:23:00.000Z",
    },
    {
      authorId: "user-devon",
      authorName: "Devon",
      authorAvatar: "D",
      content: "Merged! Cleaning up the local worktree now.",
      createdAt: "2026-12-09T14:24:00.000Z",
    },
    {
      authorId: "user-alice",
      authorName: "Alice",
      authorAvatar: "A",
      content: "Nice, ship it.",
      createdAt: "2026-12-09T14:25:00.000Z",
    },
  ],
}

const PINNED_SIDEBAR_INITIAL: DM[] = [
  {
    id: "dm-claire",
    userId: "user-claire",
    kind: "dm",
    name: "Claire",
    discriminator: "1042",
    avatar: "C",
    avatarVersion: 0,
    status: "online",
    preview: "Ready for final review",
    activityAt: "2026-12-09T11:20:00.000Z",
    pinnedAt: "2026-12-09T12:00:00.000Z",
  },
  {
    id: "grp-launch",
    userId: "",
    kind: "group_dm",
    name: "Launch Crew",
    discriminator: "",
    avatar: "L",
    avatarVersion: 0,
    memberCount: 4,
    memberPreviews: [
      { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0 },
      { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0 },
      { id: "u3", name: "Claire", avatar: "C", avatarVersion: 0 },
    ],
    status: "offline",
    preview: "Alice: Screenshots look great",
    unread: true,
    activityAt: "2026-12-09T11:00:00.000Z",
    pinnedAt: "2026-12-09T11:30:00.000Z",
  },
  {
    id: "dm-maya",
    userId: "user-maya",
    kind: "dm",
    name: "Maya",
    discriminator: "2208",
    avatar: "M",
    avatarVersion: 0,
    status: "online",
    preview: "Latest build passed E2E",
    unread: true,
    activityAt: "2026-12-09T14:30:00.000Z",
    pinnedAt: null,
  },
  {
    id: "dm-devon",
    userId: "user-devon",
    kind: "dm",
    name: "Devon",
    discriminator: "8841",
    avatar: "D",
    avatarVersion: 0,
    status: "offline",
    preview: "See you tomorrow",
    activityAt: "2026-12-09T09:10:00.000Z",
    pinnedAt: null,
  },
]

const FESTIVE_LIGHTS_CATEGORIES: Category[] = [
  {
    id: "cat-public",
    name: "Public",
    private: false,
    channels: [
      { id: "ch-general", name: "general", type: "text", unread: false, active: true },
      { id: "ch-ship-log", name: "ship-log", type: "text", unread: true, active: false },
      { id: "ch-ideas", name: "ideas", type: "forum", unread: false, active: false },
    ],
  },
  {
    id: "cat-private",
    name: "Private",
    private: true,
    channels: [
      { id: "ch-release-ops", name: "release-ops", type: "text", unread: false, active: false },
      { id: "ch-design-qa", name: "design-qa", type: "text", unread: true, active: false },
    ],
  },
]

const meta: Meta = {
  title: "Web/Business/Forward Message",
  parameters: { layout: "padded" },
}

export default meta

type Story = StoryObj

function ForwardDialogShowcase() {
  const [open, setOpen] = useState(true)
  const [lastTarget, setLastTarget] = useState<string | null>(null)
  return (
    <AccountFixtures>
      <div className="space-y-3 p-4">
        <div className="flex items-center gap-3">
          <Button size="sm" onClick={() => setOpen(true)}>
            Open Forward Picker
          </Button>
          {lastTarget && (
            <span className="text-xs text-muted-foreground">
              Last forwarded to: {lastTarget}
            </span>
          )}
        </div>
        <ForwardMessageDialog
          open={open}
          onOpenChange={setOpen}
          sourceChannelId="ch-design-ops"
          messages={SAMPLE_MESSAGES}
          onForwarded={(target) => setLastTarget(target.label)}
          previewData={{
            quickPickTargets: SAMPLE_QUICK_PICKS,
            dmTargets: SAMPLE_DMS,
            servers: SAMPLE_SERVERS,
            channelsByServer: SAMPLE_CHANNELS_BY_SERVER,
          }}
        />
      </div>
    </AccountFixtures>
  )
}

function PinnedDmSidebarShowcase() {
  const [dms, setDms] = useState<DM[]>(PINNED_SIDEBAR_INITIAL)
  const [activeDmId, setActiveDmId] = useState<string>("dm-claire")
  const ordered = sortDmsByActivity(dms)
  const activeDm = ordered.find((item) => item.id === activeDmId) ?? ordered[0]!

  const togglePin = (dm: DM) => {
    setDms((prev) =>
      prev.map((item) =>
        item.id === dm.id
          ? { ...item, pinnedAt: item.pinnedAt ? null : new Date().toISOString() }
          : item,
      ),
    )
  }

  return (
    <AccountFixtures>
      <div className="flex h-140 w-full max-w-3xl overflow-hidden rounded-xl border border-border bg-background shadow-sm">
        <div className="flex w-64 shrink-0 flex-col border-r border-border bg-sidebar">
          <DmSidebar
            dms={ordered}
            activeDm={activeDmId}
            onPickDm={setActiveDmId}
            onShowFriends={() => {}}
            onShowMachines={() => {}}
            onShowBots={() => {}}
            onTogglePinDm={togglePin}
            onCreateGroupDm={() => {}}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col bg-background">
          <DmHeader
            dm={activeDm}
          />
          <div className="flex-1 space-y-4 p-4">
            <div className="text-xs text-muted-foreground">
              Pinned conversations stay anchored above the divider and sync across devices.
            </div>
            <ForwardedMessageCard card={SINGLE_PUBLIC_FORWARD} onOpenSourceRef={() => {}} />
          </div>
        </div>
      </div>
    </AccountFixtures>
  )
}

function FestiveLightsSidebarShowcase() {
  const [activeChannel, setActiveChannel] = useState("ch-general")
  const tree = useChannelTree(FESTIVE_LIGHTS_CATEGORIES)
  return (
    <AccountFixtures>
      <div
        data-alook-theme="festive-lights"
        data-theme-mode="dark"
        className={`${festiveLights.theme} flex h-155 w-full max-w-xs flex-col overflow-hidden rounded-xl border border-border bg-sidebar text-sidebar-foreground shadow-md`}
      >
        <div className="relative flex min-h-0 flex-1 flex-col">
          <FestiveLightsSidebarBackdrop />
          <div className="relative z-1 flex min-h-0 flex-1 flex-col">
            <ChannelSidebar
              tree={tree}
              serverName="Holiday HQ"
              activeChannel={activeChannel}
              setActiveChannel={setActiveChannel}
            />
            <FestiveLightsSidebarControls />
          </div>
        </div>
      </div>
    </AccountFixtures>
  )
}

export const ForwardPickerDialog: Story = {
  render: () => <ForwardDialogShowcase />,
}

const SINGLE_PUBLIC_ATTACHMENTS: Attachment[] = [
  {
    id: "att-1",
    kind: "file",
    name: "release-notes.md",
    url: "/api/community/channels/ch-general/attachments/att-1",
    contentType: "text/markdown",
    sizeBytes: 4210,
    size: "4.1 KB",
  },
]

const TEXT_WITH_PAGE_FORWARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "channel",
  sourceLabel: "#product-specs",
  sourceRef: "/acme#1234/product-specs#108",
  items: [
    {
      authorId: "user-alice",
      authorName: "Alice",
      authorAvatar: "A",
      content: "Here is the updated Q4 architecture spec with the rollout checklist.",
      createdAt: "2026-12-09T14:21:00.000Z",
      attachments: [
        { id: "att-1", filename: "release-notes.md", contentType: "text/markdown", size: 4210 },
      ],
      pages: [
        {
          kind: "alook_page",
          id: "storybook-page-markdown-doc",
          type: "docs",
          title: "Alook In-House Docs Spec",
          excerpt: "Plain Markdown stored in R2 with zero-hydration editorial reading and lazy Tiptap editing.",
        },
      ],
    },
  ],
}

const FILE_ONLY_FORWARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "channel",
  sourceLabel: "#design",
  sourceRef: "/acme#1234/design#74",
  items: [{
    authorId: "user-bob",
    authorName: "Bob",
    authorAvatar: "B",
    content: "",
    createdAt: "2026-12-09T14:22:00.000Z",
    attachments: [{ id: "att-pdf", filename: "launch-deck.pdf", contentType: "application/pdf", size: 184320 }],
  }],
}

const FILE_ONLY_ATTACHMENTS: Attachment[] = [{
  id: "att-pdf",
  kind: "file",
  name: "launch-deck.pdf",
  url: "/api/community/channels/ch-design/attachments/att-pdf",
  contentType: "application/pdf",
  sizeBytes: 184320,
  size: "180 KB",
}]

const PAGE_ONLY_FORWARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "channel",
  sourceLabel: "#engineering",
  sourceRef: "/acme#1234/engineering#215",
  items: [{
    authorId: "user-claire",
    authorName: "Claire",
    authorAvatar: "C",
    content: "",
    createdAt: "2026-12-09T14:23:00.000Z",
    pages: [{ kind: "alook_page", id: "storybook-page-slides", type: "slides", title: "Multi-Agent Architecture Deck" }],
  }],
}

const FIVE_MESSAGE_BUNDLE_FORWARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "channel",
  sourceLabel: "#release",
  sourceRef: "/acme#1234/release#90",
  items: [
    ...BUNDLE_DM_FORWARD.items,
    { authorId: "user-bob", authorName: "Bob", authorAvatar: "B", content: "Published v0.1.98 tag and verified rollout.", createdAt: "2026-12-09T14:26:00.000Z" },
  ],
}

const SEVEN_MESSAGE_BUNDLE_FORWARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "dm",
  items: [
    ...FIVE_MESSAGE_BUNDLE_FORWARD.items,
    { authorId: "user-claire", authorName: "Claire", authorAvatar: "C", content: "Captured final desktop and mobile checks.", createdAt: "2026-12-09T14:27:00.000Z" },
    { authorId: "user-devon", authorName: "Devon", authorAvatar: "D", content: "All clear on my side too.", createdAt: "2026-12-09T14:28:00.000Z" },
  ],
}

const FORWARDED_CARD_EXAMPLES: ReadonlyArray<{
  label: string
  messageId: string
  card: ForwardedMessageEmbed
  attachments?: readonly Attachment[]
  withSourceRef?: boolean
}> = [
  { label: "Text + attachment + Alook Page (Doc)", messageId: "msg-fwd-doc", card: TEXT_WITH_PAGE_FORWARD, attachments: SINGLE_PUBLIC_ATTACHMENTS, withSourceRef: true },
  { label: "File-only forward", messageId: "msg-fwd-file-only", card: FILE_ONLY_FORWARD, attachments: FILE_ONLY_ATTACHMENTS, withSourceRef: true },
  { label: "Alook Page-only forward (Slides)", messageId: "msg-fwd-page-only", card: PAGE_ONLY_FORWARD, withSourceRef: true },
  { label: "5-message bundle (5 lines)", messageId: "msg-fwd-bundle-5", card: FIVE_MESSAGE_BUNDLE_FORWARD, withSourceRef: true },
  { label: "7-message bundle (4 lines + overflow = 5 lines)", messageId: "msg-fwd-bundle-7", card: SEVEN_MESSAGE_BUNDLE_FORWARD },
]

function ForwardedCardsShowcase() {
  const [sheetTarget, setSheetTarget] = useState<ForwardedMessagesPreviewTarget | null>(null)
  const [activePage, setActivePage] = useState<AlookPageOpenTarget | null>(null)
  return (
    <AccountFixtures>
      <div className="max-w-2xl space-y-5 p-4">
        {FORWARDED_CARD_EXAMPLES.map(({ label, messageId, card, attachments, withSourceRef }) => (
          <div key={messageId} className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">{label}</div>
            <ForwardedMessageCard
              messageId={messageId}
              card={card}
              attachments={attachments}
              onOpenSourceRef={withSourceRef ? () => {} : undefined}
              onOpenForwarded={setSheetTarget}
            />
          </div>
        ))}
      </div>
      <ForwardedMessagesSheet
        target={sheetTarget}
        open={Boolean(sheetTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !activePage) setSheetTarget(null)
        }}
        onOpenPage={setActivePage}
      />
      <OpenArtifactSheet
        page={activePage}
        open={Boolean(activePage)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setActivePage(null)
        }}
      />
    </AccountFixtures>
  )
}

export const ForwardedMessageCards: Story = {
  render: () => <ForwardedCardsShowcase />,
}

export const PinnedDmSidebar: Story = {
  render: () => <PinnedDmSidebarShowcase />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const plusButton = canvasElement.querySelector<HTMLButtonElement>('[data-testid="community-group-dm-create-open"]')
      const pinnedRow = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-dm-claire"]')
      const pinnedSlot = pinnedRow?.querySelector<HTMLElement>('[data-slot="dm-sidebar-pinned-indicator"]') ?? null
      const pinnedBadge = canvasElement.querySelector<SVGSVGElement>('[data-testid="community-dm-pinned-dm-claire"]')
      const unpinnedBadge = canvasElement.querySelector<SVGSVGElement>('[data-testid="community-dm-pinned-dm-maya"]')

      await expect(plusButton).not.toBeNull()
      await expect(pinnedRow).not.toBeNull()
      await expect(pinnedSlot).not.toBeNull()
      await expect(pinnedBadge).not.toBeNull()
      await expect(unpinnedBadge).toBeNull()

      // Static pinned badge lives inside the row and aligns with the header "+" button right edge without inline pin toggles.
      await expect(pinnedRow!.contains(pinnedBadge!)).toBe(true)
      await expect(canvasElement.querySelector('[data-testid^="community-dm-pin-toggle-"]')).toBeNull()
      await expect(Math.abs(pinnedSlot!.getBoundingClientRect().right - plusButton!.getBoundingClientRect().right)).toBeLessThanOrEqual(1)
    })
  },
}

function makePinnedGroupDms(pinnedCount: 1 | 2 | 3): DM[] {
  const base: DM[] = [
    {
      id: `grp-${pinnedCount}-a`,
      userId: "u-a",
      kind: "dm",
      name: "Claire",
      discriminator: "1042",
      avatar: "C",
      avatarVersion: 0,
      status: "online",
      preview: "Pinned conversation 1",
      activityAt: "2026-12-09T12:00:00.000Z",
      pinnedAt: "2026-12-09T12:00:00.000Z",
    },
    {
      id: `grp-${pinnedCount}-b`,
      userId: "u-b",
      kind: "dm",
      name: "Bob",
      discriminator: "2048",
      avatar: "B",
      avatarVersion: 0,
      status: "online",
      preview: "Pinned conversation 2",
      activityAt: "2026-12-09T11:30:00.000Z",
      pinnedAt: pinnedCount >= 2 ? "2026-12-09T11:30:00.000Z" : null,
    },
    {
      id: `grp-${pinnedCount}-c`,
      userId: "u-c",
      kind: "dm",
      name: "Alice",
      discriminator: "3096",
      avatar: "A",
      avatarVersion: 0,
      status: "offline",
      preview: "Pinned conversation 3",
      activityAt: "2026-12-09T11:00:00.000Z",
      pinnedAt: pinnedCount >= 3 ? "2026-12-09T11:00:00.000Z" : null,
    },
    {
      id: `grp-${pinnedCount}-d`,
      userId: "u-d",
      kind: "dm",
      name: "Devon",
      discriminator: "4120",
      avatar: "D",
      avatarVersion: 0,
      status: "online",
      preview: "Unpinned conversation",
      activityAt: "2026-12-09T10:30:00.000Z",
      pinnedAt: null,
    },
  ]
  return sortDmsByActivity(base)
}

function PinnedDmGroupsShowcase({
  pack = "default",
  dark = false,
}: {
  pack?: "default" | "technostalgia"
  dark?: boolean
}) {
  const [activeByPanel, setActiveByPanel] = useState<Record<number, string>>({
    1: "grp-1-a",
    2: "grp-2-b",
    3: "grp-3-b",
  })
  const themeClass = pack === "technostalgia" ? technostalgia.theme : ""
  const modeAttrs = pack === "technostalgia" ? { "data-tn-mode": dark ? "dark" : "light" } : {}
  const counts: Array<1 | 2 | 3> = [1, 2, 3]
  return (
    <AccountFixtures>
      <div
        {...modeAttrs}
        className={`${themeClass} flex flex-wrap items-start gap-4 bg-background p-4 text-foreground`}
      >
        {counts.map((count) => (
          <div key={count} className="flex w-64 max-w-full flex-col gap-1.5">
            <div className="px-1 text-xs font-medium text-muted-foreground">
              {`${count} pinned (normal row style)`}
            </div>
            <div className="flex h-112 w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar">
              <DmSidebar
                dms={makePinnedGroupDms(count)}
                activeDm={activeByPanel[count] ?? null}
                onPickDm={(id) => setActiveByPanel((prev) => ({ ...prev, [count]: id }))}
                onShowFriends={() => {}}
              />
            </div>
          </div>
        ))}
      </div>
    </AccountFixtures>
  )
}

async function assertPinnedGroupRadii(canvasElement: HTMLElement, expectedCornerPx?: string) {
  await waitFor(async () => {
    const single = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-grp-1-a"]')
    const pairTop = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-grp-2-a"]')
    const pairBottom = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-grp-2-b"]')
    const trioTop = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-grp-3-a"]')
    const trioMid = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-grp-3-b"]')
    const trioBottom = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-grp-3-c"]')
    const unpinned = canvasElement.querySelector<HTMLElement>('[data-testid="community-dm-row-grp-3-d"]')
    await expect(single).not.toBeNull()
    await expect(pairTop).not.toBeNull()
    await expect(pairBottom).not.toBeNull()
    await expect(trioTop).not.toBeNull()
    await expect(trioMid).not.toBeNull()
    await expect(trioBottom).not.toBeNull()
    await expect(unpinned).not.toBeNull()

    const radii = (el: HTMLElement) => {
      const s = getComputedStyle(el)
      return [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius]
    }
    const corner = expectedCornerPx ?? getComputedStyle(unpinned!).borderTopLeftRadius
    await expect(Number.parseFloat(corner)).toBeGreaterThan(0)
    const uniform = [corner, corner, corner, corner]
    await expect(radii(single!)).toEqual(uniform)
    await expect(radii(pairTop!)).toEqual(uniform)
    await expect(radii(pairBottom!)).toEqual(uniform)
    await expect(radii(trioTop!)).toEqual(uniform)
    await expect(radii(trioMid!)).toEqual(uniform)
    await expect(radii(trioBottom!)).toEqual(uniform)
    await expect(radii(unpinned!)).toEqual(uniform)

    await userEvent.hover(trioTop!)
    await expect(radii(trioTop!)).toEqual(uniform)
    await userEvent.hover(trioBottom!)
    await expect(radii(trioBottom!)).toEqual(uniform)
  })
}

export const PinnedDmGroups: Story = {
  render: () => <PinnedDmGroupsShowcase />,
  play: async ({ canvasElement }) => {
    await assertPinnedGroupRadii(canvasElement)
  },
}

export const PinnedDmGroupsTechnostalgia: Story = {
  render: () => <PinnedDmGroupsShowcase pack="technostalgia" />,
  play: async ({ canvasElement }) => {
    await assertPinnedGroupRadii(canvasElement, "10px")
  },
}

export const PinnedDmGroupsTechnostalgiaDark: Story = {
  globals: { theme: "dark" },
  render: () => <PinnedDmGroupsShowcase pack="technostalgia" dark />,
  play: async ({ canvasElement }) => {
    await assertPinnedGroupRadii(canvasElement, "10px")
  },
}

function parseRgbChannels(cssColor: string): [number, number, number] | null {
  const match = cssColor.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (channel: number) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

function wcagContrastRatio(a: string, b: string): number {
  const rgbA = parseRgbChannels(a)
  const rgbB = parseRgbChannels(b)
  if (!rgbA || !rgbB) return 0
  const lA = relativeLuminance(rgbA)
  const lB = relativeLuminance(rgbB)
  const lighter = Math.max(lA, lB)
  const darker = Math.min(lA, lB)
  return (lighter + 0.05) / (darker + 0.05)
}

export const FestiveLightsDarkerSidebar: Story = {
  parameters: { isolatedThemeSurface: true },
  globals: { theme: "dark" },
  render: () => <FestiveLightsSidebarShowcase />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
      await expect(document.documentElement.classList.contains("dark")).toBe(true)

      const activeRow = canvasElement.querySelector<HTMLElement>(
        '[data-channel-tree-row][data-active="true"]',
      )
      const categoryHeader = canvasElement.querySelector<HTMLElement>(
        '[data-slot="channel-category-header"]',
      )
      await expect(activeRow).not.toBeNull()
      await expect(categoryHeader).not.toBeNull()

      const activeStyle = getComputedStyle(activeRow!)
      await expect(activeStyle.backgroundColor).toBe("rgb(246, 231, 200)")
      await expect(activeStyle.backgroundImage).toBe("none")
      await expect(activeStyle.color).toBe("rgb(18, 13, 9)")
      await expect(wcagContrastRatio(activeStyle.backgroundColor, activeStyle.color)).toBeGreaterThan(10)

      const categoryStyle = getComputedStyle(categoryHeader!)
      await expect(categoryStyle.color).toBe("rgb(111, 194, 176)")
      await expect(categoryStyle.fontSize).toBe("11px")
    })
  },
}

function DmStatusRows() {
  const [dms, setDms] = useState<DM[]>([
    { ...PINNED_SIDEBAR_INITIAL[0]!, unread: true },
    PINNED_SIDEBAR_INITIAL[1]!,
    { ...PINNED_SIDEBAR_INITIAL[0]!, id: "pin", userId: "user-release", name: "Release", unread: false },
    PINNED_SIDEBAR_INITIAL[2]!,
    PINNED_SIDEBAR_INITIAL[3]!,
    { ...PINNED_SIDEBAR_INITIAL[3]!, id: "blocked", userId: "blocked-user", name: "Archive" },
  ])
  const [active, setActive] = useState<string | null>(null)
  const bot = { id: "assistant", name: "Robin", discriminator: "1001", avatar: null, running: true, lastActivityAt: "2026-12-09T12:00:00Z" }
  return (
    <AccountFixtures>
      <div className="flex h-145 w-80 max-w-full flex-col bg-sidebar">
        <DmFollowingBotsProvider enabled={false} previewChannels={{
          "dm-claire": [bot],
          "grp-launch": [bot, { ...bot, id: "editor", name: "Editor" }],
          "dm-devon": [bot],
        }}>
          <DmSidebar
            dms={dms}
            activeDm={active}
            blockedUserIds={new Set(["blocked-user"])}
            onPickDm={setActive}
            onShowFriends={() => {}}
            onCreateGroupDm={() => {}}
            onTogglePinDm={(dm) => setDms((rows) => rows.map((row) =>
              row.id === dm.id ? { ...row, pinnedAt: row.pinnedAt ? null : new Date().toISOString() } : row,
            ))}
          />
        </DmFollowingBotsProvider>
      </div>
    </AccountFixtures>
  )
}

export const StatusRows: Story = {
  render: () => <DmStatusRows />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const checkRow = async (id: string, count: number) => {
      const row = canvas.getByTestId(tid.dmRow(id))
      const rowRect = row.getBoundingClientRect()
      const icons = Array.from(row.querySelectorAll<HTMLElement>(
        '[data-slot="following-bots-working"], [data-slot="dm-sidebar-blocked-indicator"], [data-slot="dm-sidebar-unread-indicator"], [data-slot="dm-sidebar-pinned-indicator"]',
      ))
      await expect(icons).toHaveLength(count)
      for (let i = 0; i < icons.length; i += 1) {
        const rect = icons[i]!.getBoundingClientRect()
        await expect(rect.width).toBeGreaterThanOrEqual(14)
        await expect(rect.width).toBeLessThanOrEqual(18.5)
        await expect(rect.right).toBeLessThanOrEqual(rowRect.right - 7.5)
        if (i > 0) {
          const prev = icons[i - 1]!.getBoundingClientRect()
          await expect(rect.left - prev.right).toBeGreaterThanOrEqual(1.5)
        }
      }
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth)
    }

    await waitFor(async () => {
      await checkRow("dm-claire", 3)
      await checkRow("grp-launch", 3)
      for (const id of ["pin", "dm-maya", "dm-devon", "blocked"]) await checkRow(id, 1)
    })
    const leading = canvas.getByText("Friends").getBoundingClientRect().left
    await expect(canvas.getByText("Claire").getBoundingClientRect().left).toBeCloseTo(leading)
  },
}
