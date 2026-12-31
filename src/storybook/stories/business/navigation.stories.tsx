import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { useState } from "react"
import { AccountFixtures } from "../../preview/business-fixtures"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { DEMO_CHANNELS, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { EntityIcon } from "@/components/community/entity-icon"
import { DropLine } from "@/components/community/drop-line"
import { ChannelUnreadIndicator } from "@/components/community/channels/sidebar/channel-unread-indicator"
import { RailIcon } from "@/components/community/shell/rail/rail-icon"
import { ServerIcon } from "@/components/community/server-icon"
import { AppSurface } from "@/components/ui/app-surface"
import technostalgia from "@/components/brand/technostalgia-community"
import festiveLights from "@/components/brand/festive-lights.module.css"
import { tid } from "@/lib/community/testids"
import { COMMUNITY_SIDEBAR_DEFAULT_WIDTH, COMMUNITY_SIDEBAR_MAX_WIDTH, COMMUNITY_SIDEBAR_MIN_WIDTH } from "@/components/community/shell/shell-frame-geometry"

function NavigationExample({ admin = true, grouped = false }: { admin?: boolean; grouped?: boolean }) { const [server, setServer] = useState(DEMO_SERVERS[0]!.id); const [channel, setChannel] = useState("demo-general"); return <div className="flex h-160 overflow-hidden"><div className="w-14 shrink-0"><ServerRail servers={DEMO_SERVERS} folders={grouped ? [{ id: "storybook-folder", name: "Projects", servers: DEMO_SERVERS.slice(0, 2) }] : []} activeServerId={server} view="server" bottomInset={0} onHome={fn()} onServer={fn()} onServerNavigate={setServer} /></div><div className="w-72 max-w-full"><ChannelSidebarTreeOwner key={server} scopeKey={`storybook:${server}`} categories={DEMO_CHANNELS[server] ?? []} serverName={DEMO_SERVERS.find((item) => item.id === server)?.name ?? "Studio"} activeChannel={channel} setActiveChannel={setChannel} isAdmin={admin} currentUserId="demo-gus" serverId={server} onOpenSettings={fn()} onCreateChannel={fn()} onCreateCategory={fn()} onDeleteChannel={fn()} onDeleteCategory={fn()} onUpdateCategory={fn()} onRenameChannel={fn()} onReorderCategories={fn()} onReorderChannels={fn()} /></div></div> }
const meta = { title: "Web/Business/Navigation", component: NavigationExample, tags: ["ai-generated"], decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>], args: { admin: true, grouped: false } } satisfies Meta<typeof NavigationExample>
export default meta
type Story = StoryObj<typeof meta>
export const Admin: Story = {}
export const Member: Story = { args: { admin: false } }
export const GlyphsAndIndicators: Story = { render: () => <div className="flex flex-wrap items-center gap-6"><EntityIcon kind="text" /><EntityIcon kind="forum" /><EntityIcon kind="thread" /><ServerIcon id="storybook-server" name="Studio" initial="S" /><div className="w-14"><RailIcon label="A" active /><RailIcon label="+" accent /></div><div className="relative border border-border px-4 py-3"><DropLine side="top" /><ChannelUnreadIndicator visible />Unread channel</div></div> }

export const Folder: Story = { args: { grouped: true } }

export const QuickSwitcherRail: Story = {
  render: () => (
    <CommunityPreviewNavigation value={false}>
      <NavigationExample admin />
    </CommunityPreviewNavigation>
  ),
}

function ForumNavigationExample() {
  const [thread, setThread] = useState<string | null>("storybook-post-one")
  const categories = [{ id: "storybook-category", name: "项目讨论 Project discussions", channels: [
    { id: "storybook-forum", name: "design-feedback-设计反馈", type: "forum" as const, active: false, unread: false },
  ] }]
  const threads = ["one", "two"].map((suffix, index) => ({
    id: `storybook-post-${suffix}`, parentChannelId: "storybook-forum", parentMessageId: `storybook-opener-${suffix}`,
    title: index ? "第二个讨论：Long thread title for navigation" : "设计反馈：Thread selection and narrow labels",
    activityAt: "2026-01-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z", unread: false,
  }))
  return <div className="flex h-160 min-h-0 flex-col overflow-x-auto overflow-y-auto bg-sidebar thin-scrollbar"
    style={{ width: COMMUNITY_SIDEBAR_DEFAULT_WIDTH, minWidth: COMMUNITY_SIDEBAR_MIN_WIDTH, maxWidth: COMMUNITY_SIDEBAR_MAX_WIDTH, resize: "horizontal" }}>
    <ChannelSidebarTreeOwner scopeKey="storybook:forum-selection" categories={categories} serverName="设计工作室 Design studio"
      activeChannel="storybook-forum" setActiveChannel={() => setThread(null)} activeThreadId={thread}
      forumThreadsByParent={{ "storybook-forum": threads }} onSelectForumThread={(_, id) => setThread(id)}
      isAdmin onOpenSettings={fn()} onCreateChannel={fn()} onCreateCategory={fn()} onUpdateCategory={fn()} />
  </div>
}

export const ForumThreads: Story = { render: () => <ForumNavigationExample /> }

function ForumCountExample() {
  const [active, setActive] = useState("selected-forum")
  const categories = [{ id: "review", name: "Workspace", channels: [
    { id: "general", name: "general", type: "text" as const, active: false, unread: true },
    { id: "read-forum", name: "design", type: "forum" as const, active: false, unread: false, unarchivedPostCount: 12 },
    { id: "unread-forum", name: "issues", type: "forum" as const, active: false, unread: true, unarchivedPostCount: 12 },
    { id: "selected-forum", name: "planning", type: "forum" as const, active: false, unread: false, unarchivedPostCount: 8 },
    { id: "loading-forum", name: "backlog", type: "forum" as const, active: false, unread: false },
    { id: "empty-forum", name: "releases", type: "forum" as const, active: false, unread: false, unarchivedPostCount: 0 },
    { id: "long-forum", name: "项目讨论与产品反馈", type: "forum" as const, active: false, unread: true, unarchivedPostCount: 1482 },
    { id: "muted-forum", name: "research", type: "forum" as const, active: false, unread: true, muted: true, unarchivedPostCount: 24 },
  ] }]
  return <div className="flex flex-wrap items-start gap-8" data-forum-count-review>
    {[256, 152].map(width => <div key={width}>
      <p className="mb-4 text-sm text-muted-foreground">{width === 256 ? "Standard sidebar" : "Minimum sidebar"}</p>
      <div style={{ width }} className="h-96 bg-sidebar" data-forum-count-width={width}>
        <ChannelSidebarTreeOwner scopeKey={`count-review:${width}`} categories={categories} serverName="Studio"
          activeChannel={active} setActiveChannel={setActive} isAdmin={false} currentUserId="demo-gus" />
      </div>
    </div>)}
  </div>
}
export const ForumCounts: Story = { render: () => <ForumCountExample /> }

function RailSeamAndUnreadExample({
  view = "server",
  pack = "default",
  dark = false,
}: {
  view?: "server" | "dm"
  pack?: "default" | "technostalgia" | "festive-lights"
  dark?: boolean
}) {
  const [activeView, setActiveView] = useState<"server" | "dm">(view)
  const [serverId, setServerId] = useState(DEMO_SERVERS[0]!.id)
  const [activeChannel, setActiveChannel] = useState("seam-active")
  const categories = [
    {
      id: "seam-cat",
      name: "Channels",
      channels: [
        { id: "seam-unread-1", name: "general", type: "text" as const, active: false, unread: true },
        { id: "seam-unread-2", name: "releases", type: "text" as const, active: false, unread: true },
        { id: "seam-unread-3", name: "design-review", type: "text" as const, active: false, unread: true },
        { id: "seam-active", name: "engineering", type: "text" as const, active: true, unread: false },
      ],
    },
  ]
  const themeClass =
    pack === "technostalgia"
      ? technostalgia.theme
      : pack === "festive-lights"
        ? festiveLights.theme
        : ""
  const modeAttrs =
    pack === "technostalgia"
      ? { "data-tn-mode": dark ? "dark" : "light" }
      : pack === "festive-lights"
        ? { "data-theme-mode": dark ? "dark" : "light" }
        : {}
  return (
    <div
      data-alook="app-shell"
      data-slot="community-shell-root"
      {...modeAttrs}
      className={`${themeClass} flex h-120 w-full max-w-110 overflow-hidden bg-(--app-frame)`}
    >
      <div data-community-rail="" className="flex min-h-0">
        <ServerRail
          servers={DEMO_SERVERS.map((item) => ({ ...item, active: activeView === "server" && item.id === serverId }))}
          folders={[]}
          activeServerId={activeView === "server" ? serverId : ""}
          view={activeView}
          bottomInset={0}
          onHome={() => setActiveView("dm")}
          onServer={() => setActiveView("server")}
          onServerNavigate={(id) => {
            setServerId(id)
            setActiveView("server")
          }}
        />
      </div>
      <div data-slot="community-shell-body" className="relative flex min-h-0 min-w-0 flex-1 flex-col pt-2">
        <AppSurface
          data-slot="community-app-surface"
          data-alook="app-surface"
          className="rounded-tl-xl rounded-tr-none rounded-br-none rounded-bl-none ring-0 border-l border-t border-border/40 shadow-none"
        >
          <div className="flex min-h-0 flex-1">
            <div className="flex w-64 max-w-[calc(100%-3.5rem)] shrink-0 flex-col bg-sidebar">
              <ChannelSidebarTreeOwner
                scopeKey={`rail-seam:${serverId}:${activeView}`}
                categories={categories}
                serverName={activeView === "dm" ? "Home" : "Studio"}
                activeChannel={activeChannel}
                setActiveChannel={setActiveChannel}
                isAdmin={false}
                currentUserId="demo-viewer"
              />
            </div>
            <div className="min-w-0 flex-1 bg-background" />
          </div>
        </AppSurface>
      </div>
    </div>
  )
}

async function assertRailVerticalSymmetry(canvasElement: HTMLElement) {
  await waitFor(async () => {
    const nav = canvasElement.querySelector<HTMLElement>('[data-alook="server-rail"]')
    const home = nav?.querySelector<HTMLElement>('[data-testid="community-home-button"]')
    const divider = nav?.querySelector<HTMLElement>('[data-slot="community-server-rail-spacer"]')
    const scrollViewport = nav?.querySelector<HTMLElement>('[data-testid="community-server-rail-scroll"]')
    const serverBoxes = Array.from(
      nav?.querySelectorAll<HTMLElement>('[data-slot="community-server-rail-items"] [data-rail-active-tab-box]') ?? [],
    )
    const firstServerLink = nav?.querySelector<HTMLElement>('[data-slot="community-server-rail-items"] [data-testid^="community-server-icon-"]')
    const addButton = nav?.querySelector<HTMLElement>('[data-testid="community-server-add"]')
    const activeTab = nav?.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')

    await expect(nav).not.toBeNull()
    await expect(home).not.toBeNull()
    await expect(divider).not.toBeNull()
    await expect(scrollViewport).not.toBeNull()
    await expect(serverBoxes.length).toBeGreaterThanOrEqual(2)
    await expect(firstServerLink).not.toBeNull()
    await expect(addButton).not.toBeNull()
    await expect(activeTab).not.toBeNull()

    const homeRect = home!.getBoundingClientRect()
    const dividerRect = divider!.getBoundingClientRect()
    const viewportRect = scrollViewport!.getBoundingClientRect()
    const firstServerRect = serverBoxes[0]!.getBoundingClientRect()
    const secondServerRect = serverBoxes[1]!.getBoundingClientRect()
    const lastServerRect = serverBoxes.at(-1)!.getBoundingClientRect()
    const firstLinkRect = firstServerLink!.getBoundingClientRect()
    const addRect = addButton!.getBoundingClientRect()
    const tabRect = activeTab!.getBoundingClientRect()

    const homeToDivider = dividerRect.top - homeRect.bottom
    const dividerToFirstServer = firstServerRect.top - dividerRect.bottom
    const serverGap = secondServerRect.top - firstServerRect.bottom
    const lastServerToAdd = addRect.top - lastServerRect.bottom

    await expect(Math.abs(homeToDivider - 12)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(dividerToFirstServer - 12)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(homeToDivider - dividerToFirstServer)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(serverGap - 8)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(lastServerToAdd - 12)).toBeLessThanOrEqual(0.5)

    // Focus ring (2px outside the 44px link) must stay unclipped inside the scroll viewport.
    await expect(firstLinkRect.top - 2).toBeGreaterThanOrEqual(viewportRect.top)
    await expect(tabRect.height).toBeGreaterThan(0)
    if (activeTab!.getAttribute("data-flush-top") === "true") {
      await expect(Math.abs(dividerRect.top - tabRect.bottom - 8)).toBeLessThanOrEqual(0.5)
    } else {
      await expect(Math.abs(tabRect.top - dividerRect.bottom - 8)).toBeLessThanOrEqual(0.5)
    }
  })
}

export const RailSeamAndUnread: Story = {
  render: () => <RailSeamAndUnreadExample />,
  play: async ({ canvasElement }) => {
    await assertRailVerticalSymmetry(canvasElement)
  },
}

export const RailSeamFlushTop: Story = {
  render: () => <RailSeamAndUnreadExample view="dm" />,
  play: async ({ canvasElement }) => {
    await assertRailVerticalSymmetry(canvasElement)
  },
}

export const RailSeamTechnostalgia: Story = {
  render: () => <RailSeamAndUnreadExample pack="technostalgia" />,
  play: async ({ canvasElement }) => {
    await assertRailVerticalSymmetry(canvasElement)
  },
}

export const RailSeamTechnostalgiaDark: Story = {
  render: () => <RailSeamAndUnreadExample pack="technostalgia" dark />,
  play: async ({ canvasElement }) => {
    await assertRailVerticalSymmetry(canvasElement)
  },
}

export const RailSeamFestiveLights: Story = {
  render: () => <RailSeamAndUnreadExample pack="festive-lights" dark />,
  play: async ({ canvasElement }) => {
    await assertRailVerticalSymmetry(canvasElement)
  },
}

const LARGE_RAIL_SERVERS = Array.from({ length: 250 }, (_, index) => ({
  id: `virtual-srv-${index + 1}`,
  name: `Community ${index + 1}`,
  initial: String.fromCharCode(65 + (index % 26)),
  icon: null,
  active: index === 0,
  unread: index % 5 === 1,
  mentions: index % 11 === 0 && index > 0 ? (index % 9) + 1 : 0,
}))

const LARGE_RAIL_FOLDERS = [
  {
    id: "virtual-folder-collapsed",
    name: "Core Teams",
    servers: LARGE_RAIL_SERVERS.slice(2, 6),
  },
  {
    id: "virtual-folder-mega",
    name: "Large Archive",
    servers: LARGE_RAIL_SERVERS.slice(8, 32),
  },
]

const LARGE_RAIL_TOP_ORDER = [
  { kind: "server" as const, id: LARGE_RAIL_SERVERS[0]!.id },
  { kind: "server" as const, id: LARGE_RAIL_SERVERS[1]!.id },
  { kind: "folder" as const, id: "virtual-folder-collapsed" },
  { kind: "server" as const, id: LARGE_RAIL_SERVERS[6]!.id },
  { kind: "folder" as const, id: "virtual-folder-mega" },
  ...LARGE_RAIL_SERVERS.slice(32).map((server) => ({ kind: "server" as const, id: server.id })),
]

function VirtualizedLargeRailExample() {
  const [activeServerId, setActiveServerId] = useState(LARGE_RAIL_SERVERS[0]!.id)
  return (
    <div
      data-alook="app-shell"
      data-slot="community-shell-root"
      className={`${technostalgia.theme} flex h-140 w-80 overflow-hidden bg-(--app-frame)`}
    >
      <div data-community-rail="" className="flex min-h-0">
        <ServerRail
          servers={LARGE_RAIL_SERVERS.map((server) => ({
            ...server,
            active: server.id === activeServerId,
          }))}
          folders={LARGE_RAIL_FOLDERS}
          topOrder={LARGE_RAIL_TOP_ORDER}
          activeServerId={activeServerId}
          view="server"
          bottomInset={0}
          onHome={fn()}
          onServer={fn()}
          onServerNavigate={setActiveServerId}
        />
      </div>
      <AppSurface className="min-w-0 flex-1 bg-sidebar p-4">
        <div className="text-xs text-muted-foreground">
          250-server virtualized rail ({activeServerId})
        </div>
      </AppSurface>
    </div>
  )
}

export const VirtualizedLargeRail: Story = {
  render: () => <VirtualizedLargeRailExample />,
  play: async ({ canvasElement }) => {
    const megaToggle = canvasElement.querySelector<HTMLButtonElement>(
      `[data-testid="${tid.serverRailFolder("virtual-folder-mega")}"]`,
    )
    if (megaToggle && megaToggle.getAttribute("aria-expanded") === "false") {
      megaToggle.click()
    }
    await waitFor(async () => {
      const nav = canvasElement.querySelector<HTMLElement>('[data-alook="server-rail"]')
      await expect(nav).not.toBeNull()
      await expect(nav!.querySelector('[data-slot="community-rail-mega-folder-items"]')).not.toBeNull()
      await expect(nav!.querySelectorAll("*").length).toBeLessThan(700)
    })
  },
}

function ChannelPermissionBadgesExample({ dark = false }: { dark?: boolean }) {
  const [activeChannel, setActiveChannel] = useState("perm-announcements")
  const categories = [
    {
      id: "perm-cat",
      name: "Channels",
      channels: [
        {
          id: "perm-announcements",
          name: "announcements",
          type: "text" as const,
          active: false,
          unread: false,
          postingPolicy: "admins_only" as const,
        },
        {
          id: "perm-human-only",
          name: "human-only",
          type: "text" as const,
          active: false,
          unread: true,
          botDefaultPermission: "none" as const,
        },
        {
          id: "perm-locked-human-only",
          name: "exec-notices",
          type: "text" as const,
          active: false,
          unread: false,
          postingPolicy: "admins_only" as const,
          botDefaultPermission: "none" as const,
        },
      ],
    },
  ]
  return (
    <div
      data-alook="app-shell"
      data-slot="community-shell-root"
      data-tn-mode={dark ? "dark" : "light"}
      className={`${technostalgia.theme} flex h-96 w-72 overflow-hidden bg-sidebar`}
    >
      <ChannelSidebarTreeOwner
        scopeKey={`perm-badges:${dark ? "dark" : "light"}`}
        categories={categories}
        serverName="Studio"
        activeChannel={activeChannel}
        setActiveChannel={setActiveChannel}
        isAdmin
        currentUserId="demo-viewer"
      />
    </div>
  )
}

export const ChannelPermissionBadgesTechnostalgia: Story = {
  render: () => <ChannelPermissionBadgesExample />,
}

export const ChannelPermissionBadgesTechnostalgiaDark: Story = {
  render: () => <ChannelPermissionBadgesExample dark />,
}

const SERVER_BADGE_SHOWCASE = [
  {
    id: "badge-partner-letter",
    name: "AI Builders",
    initial: "A",
    icon: null,
    active: true,
    unread: false,
    mentions: 0,
    official: false,
    badge: "partner" as const,
  },
  {
    id: "badge-official-icon",
    name: "Alook",
    initial: "A",
    icon: "/alook.svg",
    active: false,
    unread: false,
    mentions: 0,
    official: true,
    badge: "official" as const,
  },
  {
    id: "badge-partner-icon",
    name: "Cobalt Labs",
    initial: "C",
    icon: "/icon-192.png",
    active: false,
    unread: true,
    mentions: 2,
    official: false,
    badge: "partner" as const,
  },
  {
    id: "badge-official-letter",
    name: "Studio",
    initial: "S",
    icon: null,
    active: false,
    unread: false,
    mentions: 0,
    official: true,
    badge: "official" as const,
  },
  {
    id: "badge-ordinary",
    name: "Side Projects",
    initial: "P",
    icon: null,
    active: false,
    unread: false,
    mentions: 0,
    official: false,
    badge: null,
  },
]

const BADGE_SHOWCASE_CATEGORIES = [
  {
    id: "badge-cat-public",
    name: "Public",
    channels: [
      { id: "badge-ch-all", name: "all", type: "text" as const, active: true, unread: false },
      { id: "badge-ch-ship", name: "showcase", type: "forum" as const, active: false, unread: true },
    ],
  },
]

function ServerBadgesShowcaseExample() {
  const [activeServerId, setActiveServerId] = useState(SERVER_BADGE_SHOWCASE[0]!.id)
  const [channel, setChannel] = useState("badge-ch-all")
  return (
    <div
      data-alook="app-shell"
      data-slot="community-shell-root"
      className="flex h-96 w-160 overflow-hidden bg-(--app-frame)"
    >
      <div data-community-rail="" className="flex min-h-0">
        <ServerRail
          servers={SERVER_BADGE_SHOWCASE.map((item) => ({
            ...item,
            active: item.id === activeServerId,
          }))}
          folders={[]}
          activeServerId={activeServerId}
          view="server"
          bottomInset={0}
          onHome={fn()}
          onServer={fn()}
          onServerNavigate={setActiveServerId}
        />
      </div>
      <AppSurface className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 divide-x divide-border/60">
          <div className="flex min-h-0 w-72 shrink-0 flex-col bg-sidebar">
            <ChannelSidebarTreeOwner
              scopeKey="server-badges:partner"
              categories={BADGE_SHOWCASE_CATEGORIES}
              serverName="AI Builders"
              badge="partner"
              official={false}
              activeChannel={channel}
              setActiveChannel={setChannel}
              isAdmin={false}
              currentUserId="demo-viewer"
            />
          </div>
          <div className="flex min-h-0 w-72 shrink-0 flex-col bg-sidebar">
            <ChannelSidebarTreeOwner
              scopeKey="server-badges:official"
              categories={BADGE_SHOWCASE_CATEGORIES}
              serverName="Alook"
              badge="official"
              official
              activeChannel={channel}
              setActiveChannel={setChannel}
              isAdmin={false}
              currentUserId="demo-viewer"
            />
          </div>
        </div>
      </AppSurface>
    </div>
  )
}

export const ServerBadges: Story = {
  render: () => <ServerBadgesShowcaseExample />,
}
