import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { readHandlers } from "../../preview/read-handlers"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { InboxPopover, type InboxTab } from "@/components/community/shell/inbox/community-inbox-popover"
import { COMMUNITY_USER_BAR_BASE_HEIGHT } from "@/components/community/shell/shell-frame-geometry"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { Avatar } from "@/components/community/community-avatar"
import {
  DEMO_ACTIVE_SESSIONS_SNAPSHOT,
  DEMO_CHANNELS,
  DEMO_PROFILES,
  DEMO_SERVERS,
} from "@/components/home/landing-interactive-shell-data"
import type { Breakpoint } from "@/hooks/use-mobile"
import { createThemeScope } from "@/lib/theme/pack-contract"
import { tid } from "@/lib/community/testids"
import {
  createSamplePinnedDms,
  createSampleTodos,
  SAMPLE_INBOX_MESSAGES,
  SAMPLE_MAIN_MESSAGES,
  SAMPLE_TRIAGE_OVERFLOW_DMS,
  SAMPLE_TRIAGE_OVERFLOW_UNREADS,
} from "./inbox-dock-and-rail-unread.fixtures"

function InboxTriageShellPreview({
  themeMode = "light",
  breakpoint = "desktop",
}: {
  themeMode?: "light" | "dark"
  breakpoint?: Breakpoint
}) {
  const [inboxOpen, setInboxOpen] = useState(true)
  const [activeTab, setActiveTab] = useState<InboxTab>("unreads")
  const [triageDismissed, setTriageDismissed] = useState(false)
  const [triagePending, setTriagePending] = useState(false)
  const [activeChannel, setActiveChannel] = useState("demo-general")
  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-inbox-triage-${themeMode}`, packId: "technostalgia", mode: themeMode }),
    [themeMode],
  )
  const viewerProfile = DEMO_PROFILES.values().next().value
  const viewerId = viewerProfile?.id ?? "demo-viewer"
  const viewerName = viewerProfile?.name ?? "Maya"
  const viewerAvatar = viewerProfile?.avatar ?? "M"
  const todos = useMemo(() => createSampleTodos(), [])
  const pinnedDms = useMemo(() => createSamplePinnedDms(), [])
  const servers = DEMO_SERVERS.map((server, index) => ({
    ...server,
    active: index === 0,
    unread: index < 2,
    mentions: index === 0 ? 5 : index === 1 ? 1 : 0,
  }))

  const inboxPopover = (
    <InboxPopover
      surface="extension"
      showBackdrop={breakpoint !== "desktop"}
      showHeaderTitle={false}
      activeTab={activeTab}
      onActiveTabChange={setActiveTab}
      pinnedDms={pinnedDms}
      todos={todos}
      unreads={SAMPLE_TRIAGE_OVERFLOW_UNREADS}
      unreadDms={SAMPLE_TRIAGE_OVERFLOW_DMS}
      mentions={[]}
      marked={[]}
      hasProjectedUnreads
      hasProjectedMentions={false}
      viewerUserId={viewerId}
      triage={{
        available: !triageDismissed,
        pending: triagePending,
        onAccept: () => setTriagePending(true),
        onDismiss: () => setTriageDismissed(true),
        onMute: () => setTriageDismissed(true),
      }}
      renderUnreadMessages={({ channelId }) => (
        <div className="space-y-2.5 p-3">
          {(SAMPLE_INBOX_MESSAGES[channelId] ?? SAMPLE_INBOX_MESSAGES["dm-aria"]!).map((msg) => (
            <div key={msg.id} className="flex items-start gap-2.5 text-sm">
              <Avatar label={msg.authorName?.[0] ?? "A"} seed={msg.authorId} size={28} />
              <div className="min-w-0 flex-1">
                <div className="font-medium leading-tight text-foreground">{msg.authorName}</div>
                <p className="mt-0.5 text-sm leading-snug text-foreground/85">{msg.content}</p>
              </div>
            </div>
          ))}
        </div>
      )}
      onMarkChannelRead={fn()}
      onMarkAllRead={fn()}
      onOpenChannel={fn()}
      onOpenDm={fn()}
      onOpenTodo={fn()}
      onSubmitTodo={fn()}
      onDismissTodo={fn()}
    />
  )

  return (
    <div className="relative flex h-screen w-screen overflow-hidden">
      <CommunityShellLayout
        breakpoint={breakpoint}
        surface="list"
        shellThemeScope={shellThemeScope}
        userBarClearancePx={COMMUNITY_USER_BAR_BASE_HEIGHT}
        rail={(
          <ServerRail
            servers={servers}
            folders={[]}
            activeServerId="demo-studio"
            view="server"
            homeUnread
            homeUnreadCount={4}
            bottomInset={COMMUNITY_USER_BAR_BASE_HEIGHT}
            footer={<ActiveSessionsRailCounterView snapshot={DEMO_ACTIVE_SESSIONS_SNAPSHOT} />}
            onHome={fn()}
            onThreads={fn()}
            onServer={fn()}
            onServerNavigate={fn()}
          />
        )}
        sidebar={(
          <ChannelSidebarTreeOwner
            scopeKey="storybook:inbox-triage-server"
            categories={DEMO_CHANNELS["demo-studio"] ?? []}
            serverName="Alook"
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
            <div className="flex-1 space-y-5 overflow-hidden px-5 py-5">
              {SAMPLE_MAIN_MESSAGES.map((msg) => (
                <div key={msg.id} className="flex items-start gap-3">
                  <Avatar label={msg.avatar} seed={msg.authorId} size={36} presence="online" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="text-sm font-semibold text-foreground">{msg.authorName}</span>
                      <span className="text-xs text-muted-foreground">{msg.time}</span>
                    </div>
                    <p className="mt-0.5 text-[15px] leading-relaxed text-foreground/90">{msg.body}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        userBar={(
          <UserBar
            breakpoint={breakpoint}
            user={{ id: viewerId, name: viewerName, avatar: viewerAvatar, presence: "online", runningBotCount: 1 }}
            inboxBar={(
              <InboxDockTrigger
                breakpoint={breakpoint}
                hasUnread
                unreadCount={12}
                todoCount={1}
                open={inboxOpen}
                onOpenChange={setInboxOpen}
              />
            )}
            hasUnread={false}
            inboxOpen={inboxOpen}
            onInboxOpenChange={setInboxOpen}
            onOpenProfile={fn()}
            onEditProfile={fn()}
            extension={{
              active: inboxOpen ? "inbox" : "none",
              inbox: inboxOpen ? inboxPopover : null,
              profile: null,
              onDismiss: () => setInboxOpen(false),
            }}
          />
        )}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/InboxUnreadTriageCard",
  component: InboxTriageShellPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: { handlers: readHandlers },
  },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof InboxTriageShellPreview>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopLight: Story = {
  args: { themeMode: "light", breakpoint: "desktop" },
  play: async () => {
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.inboxTriageCard}"]`)).not.toBeNull()
    })
  },
}

export const DesktopDark: Story = {
  globals: { theme: "dark" },
  args: { themeMode: "dark", breakpoint: "desktop" },
  play: async () => {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.inboxTriageCard}"]`)).not.toBeNull()
    })
  },
}

export const MobileLight: Story = {
  args: { themeMode: "light", breakpoint: "mobile" },
  play: async () => {
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.inboxTriageCard}"]`)).not.toBeNull()
    })
  },
}

export const MobileDark: Story = {
  globals: { theme: "dark" },
  args: { themeMode: "dark", breakpoint: "mobile" },
  play: async () => {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.inboxTriageCard}"]`)).not.toBeNull()
    })
  },
}
