import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { InviteShellFrame } from "@/app/(public-community)/c/invite-shell/invite-shell-frame"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { TextChannelSurface } from "@/components/community/channels/text-channel-surface"
import { ServerSettingsAdminTheme } from "@/components/community/settings/server-settings-theme"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { Button } from "@/components/ui/button"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import type { Category } from "@/lib/community/models/navigation"
import { tid } from "@/lib/community/testids"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import {
  getLoadedThemePackDecorations,
  registerLoadedThemePack,
} from "@/lib/theme/pack-registry-runtime"
import aiAgentsBerlinPack from "@/lib/theme/packs/ai-agents-berlin"
import aiBuildersPack from "@/lib/theme/packs/ai-builders"
import forestPack from "@/lib/theme/packs/forest"
import nordicPack from "@/lib/theme/packs/nordic"
import sfBuildNightPack from "@/lib/theme/packs/sf-build-night"
import shipmasPack from "@/lib/theme/packs/shipmas"
import studioPack from "@/lib/theme/packs/studio"
import terminalPack from "@/lib/theme/packs/terminal"
import terracottaPack from "@/lib/theme/packs/terracotta"
import { createThemeScope, ThemeScopeProvider } from "@/lib/theme/theme-scope"

registerLoadedThemePack("studio", studioPack)
registerLoadedThemePack("forest", forestPack)
registerLoadedThemePack("terminal", terminalPack)
registerLoadedThemePack("nordic", nordicPack)
registerLoadedThemePack("terracotta", terracottaPack)
registerLoadedThemePack("shipmas", shipmasPack)
registerLoadedThemePack("ai-builders", aiBuildersPack)
registerLoadedThemePack("ai-agents-berlin", aiAgentsBerlinPack)
registerLoadedThemePack("sf-build-night", sfBuildNightPack)

function ServerThemePickerStory({
  initialTheme,
  serverName,
  mobile = false,
}: {
  initialTheme: string | null
  serverName: string
  mobile?: boolean
}) {
  const [serverTheme, setServerTheme] = useState<string | null>(initialTheme)
  return (
    <AccountFixtures>
      <div className="flex min-h-screen w-full items-start justify-center bg-sidebar p-4 sm:p-6">
        <div
          className={
            mobile
              ? "w-full max-w-sm rounded-xl border border-border bg-background p-4 text-foreground"
              : "w-full max-w-2xl rounded-xl border border-border bg-background p-6 text-foreground"
          }
        >
          <ServerSettingsAdminTheme
            serverName={serverName}
            serverTheme={serverTheme}
            onUpdateTheme={setServerTheme}
          />
        </div>
      </div>
    </AccountFixtures>
  )
}

const meta = {
  title: "Web/Business/Server Themes",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component: "Server theme picker with 2x3 general themes and collapsible Partner category.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const PickerDefaultCollapsed: Story = {
  render: () => <ServerThemePickerStory initialTheme={null} serverName="Alook Studio" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(async () => {
      await expect(canvas.getByRole("radio", { name: /^Default$/i })).toHaveAttribute("aria-checked", "true")
      for (const label of ["Studio", "Forest", "Terminal", "Nordic", "Terracotta"]) {
        await expect(canvas.getByRole("radio", { name: new RegExp(`^${label}$`, "i") })).toBeVisible()
      }
      const toggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(toggle).toHaveTextContent("Partner")
      await expect(toggle).toHaveAttribute("aria-expanded", "false")
      await expect(canvas.queryByRole("radio", { name: /^Shipmas$/i })).toBeNull()
    })
  },
}

const PARTNER_SHELL_VIEWER = {
  id: "demo-gus",
  name: "Gus",
  discriminator: "1813",
  avatar: "/landing/people/lin.webp",
}

const resolvePartnerUserName = (id: string) =>
  id === "demo-gus" ? "Gus" : id === "demo-alli" ? "Alli" : id

const PARTNER_SHELL_CONFIGS: Record<
  "ai-agents-berlin" | "sf-build-night",
  { name: string; initial: string; categories: Category[] }
> = {
  "ai-agents-berlin": {
    name: "AI Agents Berlin",
    initial: "AI",
    categories: [
      {
        id: "aab-main",
        name: "Hackathon",
        channels: [
          { id: "demo-general", name: "general", type: "text", active: true, unread: false },
          { id: "aab-demos", name: "demo-stage", type: "forum", active: false, unread: true, unarchivedPostCount: 11 },
          { id: "aab-announcements", name: "announcements", type: "text", active: false, unread: false },
        ],
      },
      {
        id: "aab-tracks",
        name: "Tracks",
        channels: [
          { id: "aab-voice", name: "voice-agents", type: "text", active: false, unread: true },
          { id: "aab-tools", name: "tool-calling", type: "text", active: false, unread: false },
        ],
      },
    ],
  },
  "sf-build-night": {
    name: "SF Build Night",
    initial: "SF",
    categories: [
      {
        id: "sfbn-main",
        name: "Build Night",
        channels: [
          { id: "demo-general", name: "general", type: "text", active: true, unread: false },
          {
            id: "sfbn-media",
            name: "runware-media-track",
            type: "forum",
            active: false,
            unread: true,
            unarchivedPostCount: 9,
          },
          { id: "sfbn-shipping", name: "ship-log", type: "text", active: false, unread: false },
        ],
      },
      {
        id: "sfbn-labs",
        name: "GPU Studio",
        channels: [
          { id: "sfbn-pipelines", name: "realtime-pipelines", type: "text", active: false, unread: true },
          { id: "sfbn-founders", name: "founder-demos", type: "text", active: false, unread: false },
        ],
      },
    ],
  },
}

function PartnerFullShellStory({
  packId,
  mode,
}: {
  packId: "ai-agents-berlin" | "sf-build-night"
  mode: "light" | "dark"
}) {
  const [activeChannel, setActiveChannel] = useState("demo-general")
  const cfg = PARTNER_SHELL_CONFIGS[packId]
  const servers = useMemo(
    () => [
      {
        ...DEMO_SERVERS[0]!,
        id: "demo-studio",
        name: cfg.name,
        initial: cfg.initial,
        active: true,
        unread: false,
        mentions: 0,
        theme: packId,
      },
      ...DEMO_SERVERS.slice(1).map((server) => ({ ...server, active: false })),
    ],
    [cfg.initial, cfg.name, packId],
  )
  const shellScope = useMemo(
    () => createThemeScope({ scopeId: `story-shell:${packId}:${mode}`, packId: "technostalgia", mode }),
    [mode, packId],
  )
  const serverScope = useMemo(
    () => createThemeScope({ scopeId: `server:${packId}:${mode}`, packId, mode }),
    [mode, packId],
  )

  return (
    <AccountFixtures>
      <CommunityModuleRouteContext value={{ href: "/c/channels/demo-studio/demo-general", routeCommitted: true }}>
        <div className="relative h-screen w-screen overflow-hidden">
          <CommunityShellLayout
            breakpoint="desktop"
            surface="detail"
            shellThemeScope={shellScope}
            serverThemeScope={serverScope}
            rail={(
              <ServerRail
                servers={servers}
                folders={[]}
                activeServerId="demo-studio"
                view="server"
                bottomInset={64}
                onHome={fn()}
                onServer={fn()}
                onServerNavigate={fn()}
              />
            )}
            sidebar={(
              <ChannelSidebarTreeOwner
                scopeKey={`story:${packId}`}
                categories={cfg.categories}
                serverName={cfg.name}
                activeChannel={activeChannel}
                setActiveChannel={setActiveChannel}
                isAdmin
                currentUserId={PARTNER_SHELL_VIEWER.id}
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
              <TextChannelSurface
                serverId="demo-studio"
                serverParam="demo-studio"
                channelId="demo-general"
                channelName="general"
                viewer={PARTNER_SHELL_VIEWER}
                notificationLevel={USE_SERVER_DEFAULT}
                onSetNotificationLevel={fn()}
                canManagePins={false}
                anchorMessageId={null}
                composerMembers={[]}
                composerMentionCandidates={undefined}
                channelRefCandidates={undefined}
                memberPanelProps={{ members: [] }}
                manageMembersDialog={null}
                uiHandlers={{}}
                onOpenProfile={fn()}
                onOpenThread={fn()}
                resolveUserName={resolvePartnerUserName}
              />
            )}
            userBar={(
              <UserBar
                breakpoint="desktop"
                user={{ ...PARTNER_SHELL_VIEWER, presence: "online", runningBotCount: 2 }}
                hasUnread={false}
                onOpenProfile={fn()}
                onEditProfile={fn()}
              />
            )}
          />
        </div>
      </CommunityModuleRouteContext>
    </AccountFixtures>
  )
}

function PartnerInviteStory({
  packId,
  mode,
  title,
  subtitle,
  badge,
  members,
}: {
  packId: "ai-agents-berlin" | "sf-build-night"
  mode: "light" | "dark"
  title: string
  subtitle: string
  badge: string
  members: string
}) {
  const scope = useMemo(
    () => createThemeScope({ scopeId: `story-invite:${packId}:${mode}`, packId, mode }),
    [packId, mode],
  )
  const scopeDomProps = useMemo(() => getThemeScopeDomProps(scope), [scope])
  const InviteBackdrop = getLoadedThemePackDecorations(packId)?.inviteBackdrop

  return (
    <AccountFixtures>
      <ThemeScopeProvider scope={scope}>
        <InviteShellFrame
          scopeDomProps={scopeDomProps}
          backdrop={InviteBackdrop ? <InviteBackdrop mode={mode} /> : null}
        >
          <div className="mx-auto mb-4 grid size-14 place-items-center rounded-2xl bg-primary text-lg font-bold text-primary-foreground">
            {badge}
          </div>
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            You&apos;re invited to join
          </p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-foreground">{title}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{subtitle}</p>
          <div className="mt-5 w-full">
            <Button className="w-full">Accept Invite</Button>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">{members}</p>
        </InviteShellFrame>
      </ThemeScopeProvider>
    </AccountFixtures>
  )
}

export const PickerPartnerExpanded: Story = {
  render: () => <ServerThemePickerStory initialTheme="ai-agents-berlin" serverName="AI Agents Berlin" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(async () => {
      const toggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^AI Agents Berlin$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      for (const label of ["Shipmas", "AI Builders", "SF Build Night"]) {
        await expect(canvas.getByRole("radio", { name: new RegExp(`^${label}$`, "i") })).toBeVisible()
      }
    })
  },
}

export const BerlinShellLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => <PartnerFullShellStory packId="ai-agents-berlin" mode="light" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-sidebar"]')).not.toBeNull()
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-conversation"]')).not.toBeNull()
    })
  },
}

export const BerlinShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => <PartnerFullShellStory packId="ai-agents-berlin" mode="dark" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-sidebar"]')).not.toBeNull()
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-conversation"]')).not.toBeNull()
    })
  },
}

export const SfBuildNightShellLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => <PartnerFullShellStory packId="sf-build-night" mode="light" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="sf-build-night-sidebar"]')).not.toBeNull()
      await expect(canvasElement.querySelector('[data-theme-decoration="sf-build-night-conversation"]')).not.toBeNull()
    })
  },
}

export const SfBuildNightShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => <PartnerFullShellStory packId="sf-build-night" mode="dark" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="sf-build-night-sidebar"]')).not.toBeNull()
      await expect(canvasElement.querySelector('[data-theme-decoration="sf-build-night-conversation"]')).not.toBeNull()
    })
  },
}

export const BerlinInviteLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <PartnerInviteStory
      packId="ai-agents-berlin"
      mode="light"
      title="AI Agents Berlin"
      subtitle="Builders, researchers, and engineers shipping autonomous agents in Berlin."
      badge="AB"
      members="418 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-invite"]')).not.toBeNull()
    })
  },
}

export const BerlinInviteDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <PartnerInviteStory
      packId="ai-agents-berlin"
      mode="dark"
      title="AI Agents Berlin"
      subtitle="Builders, researchers, and engineers shipping autonomous agents in Berlin."
      badge="AB"
      members="418 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-invite"]')).not.toBeNull()
    })
  },
}

export const SfBuildNightInviteLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <PartnerInviteStory
      packId="sf-build-night"
      mode="light"
      title="SF Build Night"
      subtitle="Founder Social Club × Runware Media Track — live agentic GPU demos in San Francisco."
      badge="SF"
      members="296 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="sf-build-night-invite"]')).not.toBeNull()
    })
  },
}

export const SfBuildNightInviteDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <PartnerInviteStory
      packId="sf-build-night"
      mode="dark"
      title="SF Build Night"
      subtitle="Founder Social Club × Runware Media Track — live agentic GPU demos in San Francisco."
      badge="SF"
      members="296 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-theme-decoration="sf-build-night-invite"]')).not.toBeNull()
    })
  },
}

export const PickerMobile: Story = {
  globals: { viewport: { value: "mobile", isRotated: false } },
  render: () => <ServerThemePickerStory initialTheme={null} serverName="Alook Studio" mobile />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const toggle = await canvas.findByTestId(tid.serverThemePartnerToggle)
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await userEvent.click(toggle)
    await waitFor(async () => {
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^Shipmas$/i })).toBeVisible()
    })
  },
}
