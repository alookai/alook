import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { readHandlers } from "../../preview/read-handlers"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { COMMUNITY_USER_BAR_DESKTOP_HEIGHT } from "@/components/community/shell/shell-frame-geometry"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { DEMO_CHANNELS, DEMO_PROFILES } from "@/components/home/landing-interactive-shell-data"
import { createThemeScope } from "@/lib/theme/pack-contract"
import type { ServerRailEntry } from "@alook/shared"
import type { CommunityFolder, NavigationServer } from "@/lib/community/models/navigation"

const OVERFLOW_SERVERS: NavigationServer[] = [
  { id: "srv-alook", name: "Alook Studio", initial: "A", icon: null, active: true, unread: false, mentions: 0 },
  { id: "srv-design", name: "Design Systems", initial: "D", icon: null, active: false, unread: true, mentions: 2 },
  { id: "srv-core", name: "Core Runtime", initial: "C", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-mobile", name: "Mobile Builds", initial: "M", icon: null, active: false, unread: true, mentions: 0 },
  { id: "srv-agents", name: "Agent Lab", initial: "L", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-infra", name: "Infra Ops", initial: "I", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-growth", name: "Growth Room", initial: "G", icon: null, active: false, unread: true, mentions: 1 },
  { id: "srv-notes", name: "Nova Notes", initial: "N", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-qa", name: "QA Bench", initial: "Q", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-docs", name: "Docs Hub", initial: "H", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-releases", name: "Release Train", initial: "R", icon: null, active: false, unread: true, mentions: 0 },
  { id: "srv-friends", name: "Weekend Club", initial: "W", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-sandbox", name: "Sandbox", initial: "S", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-research", name: "Research", initial: "K", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-archive", name: "Archive", initial: "V", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-zeta", name: "Zeta Labs", initial: "Z", icon: null, active: false, unread: false, mentions: 0 },
]

const FOLDER_DEMO_SERVERS: NavigationServer[] = [
  { id: "srv-alook", name: "Alook Studio", initial: "A", icon: null, active: true, unread: false, mentions: 0 },
  { id: "srv-alpha", name: "Alpha Squad", initial: "P", icon: null, active: false, unread: true, mentions: 1 },
  { id: "srv-beta", name: "Beta Tools", initial: "B", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-gamma", name: "Gamma Cloud", initial: "G", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-delta", name: "Delta Ops", initial: "D", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-nova", name: "Nova Notes", initial: "N", icon: null, active: false, unread: true, mentions: 0 },
]

const FOLDER_DEMO_GROUPS: CommunityFolder[] = [
  {
    id: "folder-projects",
    name: "Projects",
    servers: [
      FOLDER_DEMO_SERVERS[1]!,
      FOLDER_DEMO_SERVERS[2]!,
      FOLDER_DEMO_SERVERS[3]!,
    ],
  },
]

const FOLDER_DEMO_TOP_ORDER: ServerRailEntry[] = [
  { kind: "server", id: "srv-alook" },
  { kind: "folder", id: "folder-projects" },
  { kind: "server", id: "srv-delta" },
  { kind: "server", id: "srv-nova" },
]

function ServerRailOverflowPreview({
  themeMode = "dark",
  variant = "overflow",
}: {
  themeMode?: "light" | "dark"
  variant?: "overflow" | "folder"
}) {
  const [activeServerId, setActiveServerId] = useState("srv-alook")
  const [activeChannel, setActiveChannel] = useState("demo-general")
  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-rail-overflow-${themeMode}-${variant}`, packId: "technostalgia", mode: themeMode }),
    [themeMode, variant],
  )
  const viewerProfile = DEMO_PROFILES.values().next().value
  const viewerId = viewerProfile?.id ?? "demo-viewer"
  const viewerName = viewerProfile?.name ?? "Maya"
  const viewerAvatar = viewerProfile?.avatar ?? "M"
  const clearancePx = COMMUNITY_USER_BAR_DESKTOP_HEIGHT

  const servers = (variant === "folder" ? FOLDER_DEMO_SERVERS : OVERFLOW_SERVERS).map((server) => ({
    ...server,
    active: server.id === activeServerId,
  }))
  const folders = variant === "folder" ? FOLDER_DEMO_GROUPS : []

  return (
    <div className="relative flex h-screen w-screen overflow-hidden">
      <CommunityShellLayout
        breakpoint="desktop"
        surface="list"
        shellThemeScope={shellThemeScope}
        userBarClearancePx={clearancePx}
        rail={(
          <ServerRail
            servers={servers}
            folders={folders}
            topOrder={variant === "folder" ? FOLDER_DEMO_TOP_ORDER : undefined}
            activeServerId={activeServerId}
            view="server"
            homeUnreadCount={2}
            bottomInset={clearancePx}
            onHome={fn()}
            onThreads={fn()}
            onServer={fn()}
            onServerNavigate={setActiveServerId}
          />
        )}
        sidebar={(
          <ChannelSidebarTreeOwner
            scopeKey={`storybook:rail-overflow-${variant}`}
            categories={DEMO_CHANNELS["demo-studio"] ?? []}
            serverName="Alook Studio"
            activeChannel={activeChannel}
            setActiveChannel={setActiveChannel}
            isAdmin
            currentUserId={viewerId}
            serverId="demo-studio"
            onOpenSettings={fn()}
            onCreateChannel={fn()}
            onCreateCategory={fn()}
            onDeleteChannel={fn()}
            onDeleteCategory={fn()}
            onUpdateCategory={fn()}
            onRenameChannel={fn()}
            onReorderCategories={fn()}
            onReorderChannels={fn()}
          />
        )}
        main={(
          <div className="flex min-h-0 flex-1 flex-col bg-background">
            <ChannelHeader channel="design-system" kind="text" rightPanel={null} onToggle={fn()} />
            <div className="flex-1 p-6 text-sm text-muted-foreground">
              Server rail overflow fade and folder expand/collapse preview.
            </div>
          </div>
        )}
        userBar={(
          <UserBar
            breakpoint="desktop"
            user={{
              id: viewerId,
              name: viewerName,
              avatar: viewerAvatar,
              presence: "online",
              runningBotCount: 1,
            }}
            inboxBar={(
              <InboxDockTrigger
                breakpoint="desktop"
                hasUnread
                unreadCount={3}
                todoCount={0}
                open={false}
                onOpenChange={fn()}
              />
            )}
            hasUnread={false}
            inboxOpen={false}
            onInboxOpenChange={fn()}
            onOpenProfile={fn()}
            onEditProfile={fn()}
          />
        )}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/ServerRailOverflow",
  component: ServerRailOverflowPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: readHandlers,
    },
  },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof ServerRailOverflowPreview>

export default meta
type Story = StoryObj<typeof meta>

export const OverflowDark: Story = {
  globals: { theme: "dark" },
  args: {
    themeMode: "dark",
    variant: "overflow",
  },
}

export const OverflowLight: Story = {
  args: {
    themeMode: "light",
    variant: "overflow",
  },
}

export const FolderMotionDark: Story = {
  globals: { theme: "dark" },
  args: {
    themeMode: "dark",
    variant: "folder",
  },
}

export const FolderMotionLight: Story = {
  args: {
    themeMode: "light",
    variant: "folder",
  },
}
