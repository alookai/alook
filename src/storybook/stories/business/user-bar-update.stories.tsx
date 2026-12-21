import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { DaemonUpdatePanel, DaemonUpdateRailAlert } from "@/components/community/shell/rail/daemon-update-rail-alert"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { COMMUNITY_USER_BAR_DESKTOP_HEIGHT } from "@/components/community/shell/shell-frame-geometry"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import type { UserBarUpdateState } from "@/components/community/shell/user-bar/user-bar-extension-state"
import {
  DEMO_ACTIVE_SESSIONS_SNAPSHOT,
  DEMO_CHANNELS,
  DEMO_PROFILES,
  DEMO_SERVERS,
} from "@/components/home/landing-interactive-shell-data"
import { TriangleAlertIcon } from "@/components/icons/lucide"
import { createThemeScope } from "@/lib/theme/pack-contract"
import { BusinessFixtures } from "../../preview/business-fixtures"
import { fixtureMachine } from "../../preview/machine-fixture"

const initialUpdate: UserBarUpdateState = {
  phase: "available",
  targetMachineIds: [fixtureMachine.id],
  acceptedMachineIds: [],
  failedMachineIds: [],
  pendingMachineIds: [],
}

const meta = {
  title: "Web/Business/User bar machine update",
  component: DaemonUpdatePanel,
  tags: ["autodocs", "ai-generated"],
  args: {
    update: initialUpdate,
    eligibleMachines: [fixtureMachine],
    onRequestUpdate: fn(),
  },
  decorators: [(Story) => <BusinessFixtures><div className="max-w-xs rounded-xl border border-border bg-popover shadow-sm"><Story /></div></BusinessFixtures>],
  parameters: { docs: { description: { component: "Rail-anchored connector update panel and bottom-left alert trigger with typed local machine states." } } },
} satisfies Meta<typeof DaemonUpdatePanel>
export default meta
type Story = StoryObj<typeof meta>
export const Available: Story = {}
export const Updating: Story = { args: { update: { ...initialUpdate, phase: "updating", pendingMachineIds: [fixtureMachine.id] } } }
export const Retry: Story = { args: { update: { ...initialUpdate, phase: "retry", failedMachineIds: [fixtureMachine.id] } } }

function RailAlertDemo({
  update,
  themeMode = "light",
  defaultOpen = true,
}: {
  update: UserBarUpdateState
  themeMode?: "light" | "dark"
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-rail-daemon-update-${themeMode}`, packId: "technostalgia", mode: themeMode }),
    [themeMode],
  )
  const gus = DEMO_PROFILES.get("demo-gus")!
  const categories = DEMO_CHANNELS["demo-studio"]!.map((group) => ({
    ...group,
    channels: group.channels.map((item) => ({ ...item, active: item.id === "demo-general", unread: item.id === "demo-design-review" })),
  }))

  return (
    <div className="relative flex h-screen w-screen overflow-hidden">
      <CommunityShellLayout
        breakpoint="desktop"
        surface="list"
        shellThemeScope={shellThemeScope}
        userBarClearancePx={COMMUNITY_USER_BAR_DESKTOP_HEIGHT}
        rail={(
          <ServerRail
            servers={DEMO_SERVERS.map((srv, idx) => ({ ...srv, active: idx === 0 }))}
            folders={[]}
            activeServerId="demo-studio"
            view="server"
            workbenchUnreadCount={0}
            workbenchNeedsInputCount={0}
            bottomInset={COMMUNITY_USER_BAR_DESKTOP_HEIGHT}
            onHome={fn()}
            onThreads={fn()}
            onServerNavigate={fn()}
            footer={(
              <>
                <div className="relative flex w-full justify-center">
                  <div
                    aria-label="1 offline machine with active bots"
                    className="relative grid size-10 shrink-0 place-items-center rounded-full bg-destructive text-background shadow-md ring-2 ring-destructive/30"
                  >
                    <TriangleAlertIcon size={20} className="shrink-0" />
                    <span aria-hidden className="pointer-events-none absolute -top-1 -right-1 grid min-w-4 place-items-center rounded-full bg-foreground px-1 text-xs font-bold leading-4 text-background ring-2 ring-background">1</span>
                  </div>
                </div>
                <DaemonUpdateRailAlert
                  update={update}
                  eligibleMachines={[{ ...fixtureMachine, displayName: "Gus’s MacBook Pro" }]}
                  open={open}
                  onOpenChange={setOpen}
                  onRequestUpdate={fn()}
                />
                <ActiveSessionsRailCounterView snapshot={DEMO_ACTIVE_SESSIONS_SNAPSHOT} />
              </>
            )}
          />
        )}
        sidebar={(
          <ChannelSidebarTreeOwner
            scopeKey="storybook-daemon-rail"
            categories={categories}
            serverName="Alook"
            activeChannel="demo-general"
            setActiveChannel={fn()}
            isAdmin={false}
            currentUserId="demo-gus"
          />
        )}
        main={(
          <div className="flex min-h-0 flex-1 flex-col bg-background">
            <ChannelHeader channel="general" kind="text" rightPanel={null} onToggle={fn()} />
          </div>
        )}
        userBar={(
          <UserBar
            breakpoint="desktop"
            user={{ id: "demo-gus", name: "Gus", avatar: gus.avatar!, presence: "online", runningBotCount: 2 }}
            inboxBar={(
              <InboxDockTrigger
                breakpoint="desktop"
                hasUnread
                unreadCount={5}
                todoCount={1}
                open={false}
                onOpenChange={fn()}
              />
            )}
            hasUnread={false}
            inboxOpen={false}
            onEditProfile={fn()}
          />
        )}
      />
    </div>
  )
}

export const RailFooterStacked: Story = {
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <BusinessFixtures><Story /></BusinessFixtures>],
  render: () => <RailAlertDemo update={initialUpdate} themeMode="light" defaultOpen />,
}

export const RailFooterStackedDark: Story = {
  globals: { theme: "dark" },
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <BusinessFixtures><Story /></BusinessFixtures>],
  render: () => <RailAlertDemo update={initialUpdate} themeMode="dark" defaultOpen />,
}
