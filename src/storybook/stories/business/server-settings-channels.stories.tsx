import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, within } from "storybook/test"
import type { ChannelDefaultNotificationLevel, ServerDefaultNotificationLevel } from "@alook/shared"
import { Bell, Bot, Eye, Hash, Link2, Settings, Shield, Users } from "@/components/icons/lucide"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { ServerSettingsChannelsView } from "@/components/community/settings/server-settings-channels"
import { SettingsShell, SettingsShellPanel, type SettingsShellTab } from "@/components/community/settings/settings-shell"
import type { SettingsSection } from "@/components/community/settings/settings-types"
import type { AdminChannel } from "@/hooks/community/use-server-admin-channels"
import { resolveChannelInheritedNotification } from "@/lib/community/channels/default-notification-options"
import technostalgia from "@/components/brand/technostalgia-community"

const PUB = { id: "cat-workspace", name: "Workspace", private: false }
const PRIV = { id: "cat-private", name: "Private Core", private: true }
const INITIAL_CHANNELS: AdminChannel[] = [
  { id: "ch-announcements", name: "announcements", type: "text", category: PUB, creator: { name: "Gus", handle: "gus#1813" }, createdAt: "2026-03-15T09:30:00.000Z", defaultNotificationLevel: "all" },
  { id: "ch-general", name: "general", type: "text", category: PUB, creator: { name: "Gus", handle: "gus#1813" }, createdAt: "2026-03-10T11:00:00.000Z", defaultNotificationLevel: null },
  { id: "ch-design-reviews", name: "design-reviews", type: "forum", category: PUB, creator: { name: "Evan You", handle: "evan#6524" }, createdAt: "2026-04-02T14:20:00.000Z", defaultNotificationLevel: "mentions" },
  { id: "ch-ci-firehose", name: "ci-firehose", type: "text", category: PUB, creator: { name: "Cecilia", handle: "cecilia#7971" }, createdAt: "2026-04-18T16:45:00.000Z", defaultNotificationLevel: "nothing" },
  { id: "ch-incident-war-room", name: "incident-war-room", type: "text", category: PRIV, creator: { name: "Gus", handle: "gus#1813" }, createdAt: "2026-05-01T08:15:00.000Z", defaultNotificationLevel: "all" },
  { id: "ch-security-reviews", name: "security-reviews-and-quarterly-architecture-signoff", type: "forum", category: PRIV, creator: { name: "Claudette", handle: "claudette#5211" }, createdAt: "2026-05-12T10:05:00.000Z", defaultNotificationLevel: null },
]

const ADMIN_TABS: SettingsShellTab<SettingsSection>[] = [
  { value: "overview", label: "Overview", icon: Settings, groupLabel: "Admin" },
  { value: "trust", label: "Trust", icon: Shield },
  { value: "members", label: "Members", icon: Users },
  { value: "channels", label: "Channels", icon: Hash },
  { value: "invites", label: "Invites", icon: Link2 },
  { value: "notifications", label: "Notifications", icon: Bell, groupLabel: "Personal" },
  { value: "bot-privacy", label: "Bot privacy", icon: Bot },
  { value: "appearance", label: "Appearance", icon: Eye },
]

function ServerSettingsChannelsShowcase({
  serverDefaultNotificationLevel = "mentions",
  mode = "light",
  mobile = false,
}: { serverDefaultNotificationLevel?: ServerDefaultNotificationLevel; mode?: "light" | "dark"; mobile?: boolean }) {
  const [section, setSection] = useState<SettingsSection>("channels")
  const [channels, setChannels] = useState<AdminChannel[]>(INITIAL_CHANNELS)
  const onSetLevel = (id: string, level: ChannelDefaultNotificationLevel | null) =>
    setChannels((cur) => cur.map((ch) => (ch.id === id ? { ...ch, defaultNotificationLevel: level } : ch)))

  return (
    <div data-alook="app-shell" data-tn-mode={mode} className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex min-h-screen w-full items-center justify-center bg-background p-0 text-foreground sm:p-6`}>
      <div data-alook="settings-dialog" className={mobile ? "flex h-211 w-97.5 max-w-full flex-col overflow-hidden bg-sidebar" : "flex h-185 w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-border/60 bg-sidebar shadow-lg"}>
        <SettingsShell value={section} onValueChange={setSection} label="Alook Studio" title="Channels" tabs={ADMIN_TABS} onClose={fn()}>
          <SettingsShellPanel value="channels" fill>
            <ServerSettingsChannelsView channels={channels} serverDefaultNotificationLevel={serverDefaultNotificationLevel} onSetChannelDefaultNotificationLevel={onSetLevel} />
          </SettingsShellPanel>
        </SettingsShell>
      </div>
    </div>
  )
}

function MemberBellMenuShowcase() {
  const [notifLevel, setNotifLevel] = useState<"Use Server Default" | "All Messages" | "Only @mentions" | "Nothing">("Use Server Default")
  const inherited = resolveChannelInheritedNotification({ channelDefaultLevel: "all", serverDefaultLevel: "mentions" })
  return (
    <div data-alook="app-shell" data-tn-mode="light" className={`${technostalgia.theme} flex min-h-screen w-full flex-col bg-background text-foreground`}>
      <div className="mx-auto mt-10 w-full max-w-3xl overflow-hidden rounded-xl border border-border/70 bg-background shadow-sm">
        <ChannelHeader channel="announcements" kind="text" isReadOnly rightPanel={null} onToggle={fn()} notifLevel={notifLevel} inheritedNotifLevel={inherited.level} defaultNotifHint={inherited.defaultHint} onSetNotifLevel={setNotifLevel} />
        <div className="px-6 py-8">
          <div className="rounded-lg border border-border/50 bg-muted/25 p-4 text-sm text-muted-foreground">
            Server default is <span className="font-medium text-foreground">Only @mentions</span>; <span className="font-medium text-foreground">/announcements</span> overrides to <span className="font-medium text-foreground">All messages</span>.
          </div>
          <div className="h-56" />
        </div>
      </div>
    </div>
  )
}

const meta: Meta<typeof ServerSettingsChannelsShowcase> = {
  title: "Web/Business/Server Settings Channels",
  component: ServerSettingsChannelsShowcase,
  parameters: { layout: "fullscreen" },
}
export default meta

type Story = StoryObj<typeof ServerSettingsChannelsShowcase>
export const DesktopLight: Story = { render: () => <ServerSettingsChannelsShowcase mode="light" /> }
export const DesktopDark: Story = { globals: { theme: "dark" }, render: () => <ServerSettingsChannelsShowcase mode="dark" /> }
export const MobileLight390: Story = { render: () => <ServerSettingsChannelsShowcase mode="light" mobile /> }
export const MemberBellMenuChannelDefault: Story = {
  render: () => <MemberBellMenuShowcase />,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Channel notifications" }))
    await expect(await within(document.body).findByRole("menuitemradio", { name: /Use default/ })).toHaveTextContent("Channel default (All)")
  },
}
