import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn } from "storybook/test"
import { useState } from "react"
import { BusinessFixtures } from "../../preview/business-fixtures"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import type {
  UserBarPinnedDmItem,
  UserBarPinnedDmSnapState,
} from "@/components/community/shell/user-bar/use-shell-pinned-dms-controller"
import {
  COMMUNITY_RAIL_WIDTH,
  userBarClearanceHeight,
} from "@/components/community/shell/shell-frame-geometry"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import technostalgia from "@/components/brand/technostalgia.module.css"
import shipmas from "@/components/brand/shipmas.module.css"

const BASE_PINNED_DMS: readonly UserBarPinnedDmItem[] = [
  {
    id: "dm-maya",
    kind: "dm",
    name: "Maya Lin",
    userId: "demo-maya",
    avatar: "avatar:beam:demo-maya",
    presence: "online",
    unread: true,
    active: false,
  },
  {
    id: "grp-design",
    kind: "group_dm",
    name: "Design Core",
    userId: "",
    avatar: "D",
    memberPreviews: [
      { id: "demo-maya", name: "Maya", avatar: "avatar:beam:demo-maya", avatarVersion: 1 },
      { id: "demo-noah", name: "Noah", avatar: "avatar:beam:demo-noah", avatarVersion: 1 },
      { id: "demo-alli", name: "Alli", avatar: "avatar:beam:demo-alli", avatarVersion: 1 },
    ],
    unread: false,
    active: true,
  },
  {
    id: "dm-noah",
    kind: "dm",
    name: "Noah Chen",
    userId: "demo-noah",
    avatar: "avatar:beam:demo-noah",
    presence: "online",
    unread: false,
    active: false,
  },
  {
    id: "dm-alli",
    kind: "dm",
    name: "Alli Bot",
    userId: "demo-alli",
    avatar: "avatar:beam:demo-alli",
    presence: "offline",
    unread: true,
    active: false,
  },
]

const OVERFLOW_PINNED_DMS: readonly UserBarPinnedDmItem[] = [
  ...BASE_PINNED_DMS,
  {
    id: "dm-kai",
    kind: "dm",
    name: "Kai Patel",
    userId: "demo-kai",
    avatar: "avatar:beam:demo-kai",
    presence: "online",
    unread: false,
    active: false,
  },
  {
    id: "dm-claire",
    kind: "dm",
    name: "Claire Wu",
    userId: "demo-claire",
    avatar: "avatar:beam:demo-claire",
    presence: "offline",
    unread: true,
    active: false,
  },
  {
    id: "grp-release",
    kind: "group_dm",
    name: "Release Ops",
    userId: "",
    avatar: "R",
    memberPreviews: [
      { id: "demo-kai", name: "Kai", avatar: "avatar:beam:demo-kai", avatarVersion: 1 },
      { id: "demo-claire", name: "Claire", avatar: "avatar:beam:demo-claire", avatarVersion: 1 },
    ],
    unread: true,
    active: false,
  },
  {
    id: "dm-leo",
    kind: "dm",
    name: "Leo Brooks",
    userId: "demo-leo",
    avatar: "avatar:beam:demo-leo",
    presence: "online",
    unread: false,
    active: false,
  },
  {
    id: "dm-sara",
    kind: "dm",
    name: "Sara Kim",
    userId: "demo-sara",
    avatar: "avatar:beam:demo-sara",
    presence: "offline",
    unread: false,
    active: false,
  },
  {
    id: "dm-dev",
    kind: "dm",
    name: "Dev Runner",
    userId: "demo-dev",
    avatar: "avatar:beam:demo-dev",
    presence: "online",
    unread: false,
    active: false,
  },
]

const SAMPLE_CHANNELS = [
  "general",
  "announcements",
  "design-crit",
  "engineering",
  "releases",
  "qa-triage",
]

function ShellPinnedDmPreview({
  breakpoint = "desktop",
  initialSnapState = "expanded",
  items = BASE_PINNED_DMS,
  pack = "default",
  tnMode = "light",
}: {
  breakpoint?: "desktop" | "mobile"
  initialSnapState?: UserBarPinnedDmSnapState
  items?: readonly UserBarPinnedDmItem[]
  pack?: "default" | "technostalgia" | "shipmas"
  tnMode?: "light" | "dark"
}) {
  const [snapState, setSnapState] = useState<UserBarPinnedDmSnapState>(initialSnapState)
  const [activeId, setActiveId] = useState<string>("grp-design")

  const liveItems = items.map((item) => ({
    ...item,
    active: item.id === activeId,
    unread: item.id === activeId ? false : item.unread,
  }))
  const clearancePx = userBarClearanceHeight(snapState)
  const isTechnostalgia = pack === "technostalgia"
  const isShipmas = pack === "shipmas"
  const outerThemeClass = isTechnostalgia ? technostalgia.theme : ""
  const outerThemeAttrs = isTechnostalgia ? { "data-tn-mode": tnMode } : {}
  const sidebarThemeClass = isShipmas ? shipmas.theme : ""
  const sidebarThemeAttrs = isShipmas ? { "data-server-theme": "shipmas" } : {}
  const frameWidth = breakpoint === "mobile" ? "w-full max-w-88" : "w-full max-w-92"

  return (
    <div
      data-alook="app-shell"
      data-slot="community-shell-root"
      {...outerThemeAttrs}
      className={`${outerThemeClass} ${frameWidth} relative flex h-80 overflow-hidden rounded-xl border border-border/50 bg-(--app-frame) text-foreground`}
    >
      <div data-community-rail="" className="flex shrink-0">
        <ServerRail
          servers={DEMO_SERVERS.slice(0, 3).map((server, idx) => ({ ...server, active: idx === 0 }))}
          folders={[]}
          activeServerId={DEMO_SERVERS[0]!.id}
          view="server"
          bottomInset={clearancePx}
          onHome={fn()}
          onServer={fn()}
          onServerNavigate={fn()}
        />
      </div>
      <div
        data-alook="app-surface"
        data-slot="community-app-surface"
        {...sidebarThemeAttrs}
        className={`${sidebarThemeClass} flex min-w-0 flex-1 flex-col bg-sidebar`}
      >
        <div
          data-alook="channel-sidebar"
          className="flex min-w-0 flex-1 flex-col px-2 pt-3"
          style={{ paddingBottom: `${clearancePx}px` }}
        >
          <div className="mb-2 px-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Studio Channels
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-hidden">
            {SAMPLE_CHANNELS.map((name, idx) => (
              <div
                key={name}
                data-channel-tree-row=""
                data-active={idx === 2 ? "true" : undefined}
                className={
                  idx === 2
                    ? "flex h-8 shrink-0 items-center rounded-md bg-sidebar-accent px-2 text-sm font-medium text-sidebar-accent-foreground"
                    : "flex h-8 shrink-0 items-center rounded-md px-2 text-sm text-sidebar-foreground/80"
                }
              >
                # {name}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div
        data-slot="community-user-bar-underlay"
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10"
        style={{
          height: `${clearancePx}px`,
          backgroundImage:
            "linear-gradient(to top, var(--app-frame), transparent), linear-gradient(to top, var(--shell-active-sidebar-bg, var(--sidebar)), transparent)",
          backgroundSize: `${COMMUNITY_RAIL_WIDTH}px 100%, calc(100% - ${COMMUNITY_RAIL_WIDTH}px) 100%`,
          backgroundPosition: "left bottom, right bottom",
          backgroundRepeat: "no-repeat",
        }}
      />
      <div className="absolute inset-x-0 bottom-0 z-20">
        <UserBar
          breakpoint={breakpoint}
          hasUnread
          unreadCount={2}
          user={{ id: "demo-gus", name: "Gus", avatar: "avatar:beam:demo-gus", presence: "online" }}
          inbox={<div className="p-3 text-sm text-muted-foreground">Inbox preview</div>}
          inboxOpen={false}
          onInboxOpenChange={fn()}
          onEditProfile={fn()}
          pinnedDms={{
            items: liveItems,
            snapState,
            onSnapStateChange: setSnapState,
            onPickDm: setActiveId,
          }}
        />
      </div>
    </div>
  )
}

const meta = {
  title: "Web/Business/User bar pinned DMs",
  component: ShellPinnedDmPreview,
  tags: ["ai-generated"],
  decorators: [(Story) => <BusinessFixtures><div className="p-4"><Story /></div></BusinessFixtures>],
  parameters: {
    docs: {
      description: {
        component:
          "Global UserBar Pinned-DM Snap Drawer across Desktop and Mobile breakpoints, Expanded and Collapsed snap states, horizontal overflow scroll, and Default / Technostalgia / Shipmas theme packs.",
      },
    },
  },
} satisfies Meta<typeof ShellPinnedDmPreview>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopExpanded: Story = {
  render: () => <ShellPinnedDmPreview breakpoint="desktop" initialSnapState="expanded" />,
  play: async ({ canvasElement }) => {
    const items = Array.from(
      canvasElement.querySelectorAll<HTMLElement>('[data-slot="community-user-bar-pinned-dm-item"]'),
    )
    await expect(items.length).toBeGreaterThanOrEqual(2)
    const first = items[0]!.getBoundingClientRect()
    for (const item of items.slice(1)) {
      const rect = item.getBoundingClientRect()
      await expect(Math.abs(rect.top - first.top)).toBeLessThanOrEqual(0.5)
      await expect(Math.abs(rect.height - first.height)).toBeLessThanOrEqual(0.5)
    }
  },
}

export const DesktopCollapsed: Story = {
  render: () => <ShellPinnedDmPreview breakpoint="desktop" initialSnapState="collapsed" />,
  play: async ({ canvasElement }) => {
    const base = canvasElement.querySelector<HTMLElement>('[data-slot="community-user-bar-base"]')
    const handle = canvasElement.querySelector<HTMLElement>('[data-slot="community-user-bar-pinned-dms-handle"]')
    await expect(base).not.toBeNull()
    await expect(handle).not.toBeNull()
    const baseRect = base!.getBoundingClientRect()
    const handleRect = handle!.getBoundingClientRect()
    await expect(handleRect.top).toBeGreaterThanOrEqual(baseRect.top - 0.5)
    await expect(handleRect.bottom).toBeLessThanOrEqual(baseRect.bottom + 0.5)
    await expect(handleRect.left).toBeGreaterThanOrEqual(baseRect.left - 0.5)
    await expect(handleRect.right).toBeLessThanOrEqual(baseRect.right + 0.5)
  },
}

export const DesktopOverflow: Story = {
  render: () => (
    <ShellPinnedDmPreview
      breakpoint="desktop"
      initialSnapState="expanded"
      items={OVERFLOW_PINNED_DMS}
    />
  ),
  play: async ({ canvasElement }) => {
    const strip = canvasElement.querySelector<HTMLElement>('[data-slot="community-user-bar-pinned-dms-strip"]')
    await expect(strip).not.toBeNull()
    await expect(strip!.scrollWidth).toBeGreaterThan(strip!.clientWidth)
    await expect(strip!.getAttribute("data-scroll-fade-x")).toBe("right")
  },
}

export const MobileExpanded: Story = {
  render: () => <ShellPinnedDmPreview breakpoint="mobile" initialSnapState="expanded" />,
}

export const MobileCollapsed: Story = {
  render: () => <ShellPinnedDmPreview breakpoint="mobile" initialSnapState="collapsed" />,
  play: async ({ canvasElement }) => {
    const base = canvasElement.querySelector<HTMLElement>('[data-slot="community-user-bar-base"]')
    const handle = canvasElement.querySelector<HTMLElement>('[data-slot="community-user-bar-pinned-dms-handle"]')
    await expect(base).not.toBeNull()
    await expect(handle).not.toBeNull()
    const baseRect = base!.getBoundingClientRect()
    const handleRect = handle!.getBoundingClientRect()
    await expect(handleRect.top).toBeGreaterThanOrEqual(baseRect.top - 0.5)
    await expect(handleRect.bottom).toBeLessThanOrEqual(baseRect.bottom + 0.5)
  },
}

export const TechnostalgiaLightExpanded: Story = {
  render: () => (
    <ShellPinnedDmPreview
      breakpoint="desktop"
      initialSnapState="expanded"
      pack="technostalgia"
      tnMode="light"
    />
  ),
}

export const TechnostalgiaLightCollapsed: Story = {
  render: () => (
    <ShellPinnedDmPreview
      breakpoint="desktop"
      initialSnapState="collapsed"
      pack="technostalgia"
      tnMode="light"
    />
  ),
}

export const TechnostalgiaDarkExpanded: Story = {
  render: () => (
    <ShellPinnedDmPreview
      breakpoint="desktop"
      initialSnapState="expanded"
      pack="technostalgia"
      tnMode="dark"
    />
  ),
}

export const TechnostalgiaDarkCollapsed: Story = {
  render: () => (
    <ShellPinnedDmPreview
      breakpoint="desktop"
      initialSnapState="collapsed"
      pack="technostalgia"
      tnMode="dark"
    />
  ),
}

export const ShipmasExpanded: Story = {
  render: () => (
    <ShellPinnedDmPreview
      breakpoint="desktop"
      initialSnapState="expanded"
      pack="shipmas"
    />
  ),
}

export const ShipmasCollapsed: Story = {
  render: () => (
    <ShellPinnedDmPreview
      breakpoint="desktop"
      initialSnapState="collapsed"
      pack="shipmas"
    />
  ),
}
