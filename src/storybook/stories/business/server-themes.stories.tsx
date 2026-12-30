import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { InviteShellFrame } from "@/app/(public-community)/c/invite-shell/invite-shell-frame"
import { TextChannelSurface } from "@/components/community/channels/text-channel-surface"
import { ServerSettingsAdminTheme } from "@/components/community/settings/server-settings-theme"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { Button } from "@/components/ui/button"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import type { Category } from "@/lib/community/models/navigation"
import { tid } from "@/lib/community/testids"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import {
  getLoadedThemePackDecorations,
  registerLoadedThemePack,
  registerPartnerThemePacks,
} from "@/lib/theme/pack-registry-runtime"
import { createDynamicPartnerDecorations } from "@/lib/theme/packs/dynamic-partner-decorations"
import aiAgentsBerlinPack from "@/lib/theme/packs/ai-agents-berlin"
import aiBuildersPack from "@/lib/theme/packs/ai-builders"
import festiveLightsPack from "@/lib/theme/packs/festive-lights"
import forestPack from "@/lib/theme/packs/forest"
import nordicPack from "@/lib/theme/packs/nordic"
import sfBuildNightPack from "@/lib/theme/packs/sf-build-night"
import studioPack from "@/lib/theme/packs/studio"
import terminalPack from "@/lib/theme/packs/terminal"
import terracottaPack from "@/lib/theme/packs/terracotta"
import { createThemeScope, ThemeScopeProvider } from "@/lib/theme/theme-scope"
import {
  FESTIVE_LIGHTS_CATEGORIES,
  NERDCONF_CATEGORIES,
  NERDCONF_DB_PARTNER_PACK,
  SAMPLE_DB_PARTNER_PACK,
  TOKYO_AI_CATEGORIES,
} from "./server-themes-fixtures"
import {
  assertDynamicPartnerShell,
  assertNarrowBerlinSplitHidden,
  assertPerPaneFestiveLightsSplit,
  SafeZoneDesktopShellStory,
  SplitScreenStory,
  StoryServerRail,
  StorySidebarTree,
  StoryUserBar,
  useStoryShellModels,
} from "./server-themes-harnesses"

registerLoadedThemePack("studio", studioPack)
registerLoadedThemePack("forest", forestPack)
registerLoadedThemePack("terminal", terminalPack)
registerLoadedThemePack("nordic", nordicPack)
registerLoadedThemePack("terracotta", terracottaPack)
registerLoadedThemePack("festive-lights", festiveLightsPack)
registerLoadedThemePack("ai-builders", aiBuildersPack)
registerLoadedThemePack("ai-agents-berlin", aiAgentsBerlinPack)
registerLoadedThemePack("sf-build-night", sfBuildNightPack)
registerPartnerThemePacks([SAMPLE_DB_PARTNER_PACK, NERDCONF_DB_PARTNER_PACK])
registerLoadedThemePack(SAMPLE_DB_PARTNER_PACK.id, {
  bodyClass: "",
  decorations: createDynamicPartnerDecorations(SAMPLE_DB_PARTNER_PACK),
})
registerLoadedThemePack(NERDCONF_DB_PARTNER_PACK.id, {
  bodyClass: "",
  decorations: createDynamicPartnerDecorations(NERDCONF_DB_PARTNER_PACK),
})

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
        component: "Server theme picker with 2x3 general themes and collapsible Seasonal and Partner sections.",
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
      await expect(canvas.getByRole("radio", { name: /^Default$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      for (const label of ["Studio", "Forest", "Terminal", "Nordic", "Terracotta"]) {
        await expect(canvas.getByRole("radio", { name: new RegExp(`^${label}$`, "i") })).toBeVisible()
      }
      const seasonalToggle = canvas.getByTestId(tid.serverThemeSeasonalToggle)
      await expect(seasonalToggle).toHaveTextContent("Seasonal")
      await expect(seasonalToggle).toHaveAttribute("aria-expanded", "false")
      const partnerToggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(partnerToggle).toHaveTextContent("Partner")
      await expect(partnerToggle).toHaveAttribute("aria-expanded", "false")
      await expect(canvas.queryByRole("radio", { name: /^Festive Lights$/i })).toBeNull()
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
  const cfg = PARTNER_SHELL_CONFIGS[packId]
  const { servers, shellScope, serverScope } = useStoryShellModels(packId, cfg.name, cfg.initial, mode)

  return (
    <AccountFixtures>
      <CommunityModuleRouteContext
        value={{ href: "/c/channels/demo-studio/demo-general", routeCommitted: true }}
      >
        <div className="relative h-screen w-screen overflow-hidden">
          <CommunityShellLayout
            breakpoint="desktop"
            surface="detail"
            shellThemeScope={shellScope}
            serverThemeScope={serverScope}
            rail={<StoryServerRail servers={servers} />}
            sidebar={(
              <StorySidebarTree
                scopeKey={`story:${packId}`}
                categories={cfg.categories}
                serverName={cfg.name}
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
            userBar={<StoryUserBar />}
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
      await expect(canvas.getByTestId(tid.serverThemeSeasonalToggle)).toHaveAttribute(
        "aria-expanded",
        "false",
      )
      await expect(canvas.getByRole("radio", { name: /^AI Agents Berlin$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      for (const label of ["AI Builders", "SF Build Night", "Tokyo AI Lab"]) {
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
      await expect(
        canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-sidebar"]'),
      ).not.toBeNull()
      await expect(
        canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-conversation"]'),
      ).not.toBeNull()
    })
  },
}

export const BerlinShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => <PartnerFullShellStory packId="ai-agents-berlin" mode="dark" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-sidebar"]'),
      ).not.toBeNull()
      await expect(
        canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-conversation"]'),
      ).not.toBeNull()
    })
  },
}

export const SfBuildNightShellLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => <PartnerFullShellStory packId="sf-build-night" mode="light" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        canvasElement.querySelector('[data-theme-decoration="sf-build-night-sidebar"]'),
      ).not.toBeNull()
      await expect(
        canvasElement.querySelector('[data-theme-decoration="sf-build-night-conversation"]'),
      ).not.toBeNull()
    })
  },
}

export const SfBuildNightShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => <PartnerFullShellStory packId="sf-build-night" mode="dark" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        canvasElement.querySelector('[data-theme-decoration="sf-build-night-sidebar"]'),
      ).not.toBeNull()
      await expect(
        canvasElement.querySelector('[data-theme-decoration="sf-build-night-conversation"]'),
      ).not.toBeNull()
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
      await expect(
        canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-invite"]'),
      ).not.toBeNull()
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
      await expect(
        canvasElement.querySelector('[data-theme-decoration="ai-agents-berlin-invite"]'),
      ).not.toBeNull()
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
      await expect(
        canvasElement.querySelector('[data-theme-decoration="sf-build-night-invite"]'),
      ).not.toBeNull()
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
      await expect(
        canvasElement.querySelector('[data-theme-decoration="sf-build-night-invite"]'),
      ).not.toBeNull()
    })
  },
}

export const PickerMobile: Story = {
  globals: { viewport: { value: "mobile", isRotated: false } },
  render: () => <ServerThemePickerStory initialTheme={null} serverName="Alook Studio" mobile />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const seasonalToggle = await canvas.findByTestId(tid.serverThemeSeasonalToggle)
    const partnerToggle = await canvas.findByTestId(tid.serverThemePartnerToggle)
    await expect(seasonalToggle).toHaveAttribute("aria-expanded", "false")
    await expect(partnerToggle).toHaveAttribute("aria-expanded", "false")
    await userEvent.click(seasonalToggle)
    await userEvent.click(partnerToggle)
    await waitFor(async () => {
      await expect(seasonalToggle).toHaveAttribute("aria-expanded", "true")
      await expect(partnerToggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^Festive Lights$/i })).toBeVisible()
      await expect(canvas.getByRole("radio", { name: /^AI Builders$/i })).toBeVisible()
    })
  },
}

export const DynamicPartnerShellLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="tokyo-ai-lab"
      serverName="Tokyo AI Lab"
      initial="TA"
      categories={TOKYO_AI_CATEGORIES}
      mode="light"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicPartnerShell(canvasElement),
}

export const DynamicPartnerShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="tokyo-ai-lab"
      serverName="Tokyo AI Lab"
      initial="TA"
      categories={TOKYO_AI_CATEGORIES}
      mode="dark"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicPartnerShell(canvasElement),
}

export const SplitScreenNarrowSafeZoneLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="ai-agents-berlin"
      serverName="AI Agents Berlin"
      initial="AI"
      categories={PARTNER_SHELL_CONFIGS["ai-agents-berlin"].categories}
      mode="light"
      sidebarWidthPx={176}
      primaryWidthPx={420}
    />
  ),
  play: async ({ canvasElement }) => assertNarrowBerlinSplitHidden(canvasElement),
}

export const SplitScreenNarrowSafeZoneDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="ai-agents-berlin"
      serverName="AI Agents Berlin"
      initial="AI"
      categories={PARTNER_SHELL_CONFIGS["ai-agents-berlin"].categories}
      mode="dark"
      sidebarWidthPx={176}
      primaryWidthPx={420}
    />
  ),
  play: async ({ canvasElement }) => assertNarrowBerlinSplitHidden(canvasElement),
}

export const FestiveLightsSplitScreenLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="festive-lights"
      serverName="Festive Studio"
      initial="FL"
      categories={FESTIVE_LIGHTS_CATEGORIES}
      mode="light"
      sidebarWidthPx={176}
      secondaryChannel="launches"
      primaryPinnedBar={false}
    />
  ),
  play: async ({ canvasElement }) => assertPerPaneFestiveLightsSplit(canvasElement),
}

export const FestiveLightsSplitScreenDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="festive-lights"
      serverName="Festive Studio"
      initial="FL"
      categories={FESTIVE_LIGHTS_CATEGORIES}
      mode="dark"
      sidebarWidthPx={176}
      secondaryChannel="launches"
      primaryPinnedBar={false}
    />
  ),
  play: async ({ canvasElement }) => assertPerPaneFestiveLightsSplit(canvasElement),
}

export const FestiveLightsSplitNarrowLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="festive-lights"
      serverName="Festive Studio"
      initial="FL"
      categories={FESTIVE_LIGHTS_CATEGORIES}
      mode="light"
      sidebarWidthPx={176}
      primaryWidthPx={420}
      secondaryChannel="launches"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const narrowMotif = canvasElement.querySelector(
        '[data-slot="split-primary-pane"] [data-theme-decoration="festive-lights-main"] [data-safe-zone-motif]',
      )
      const wideMotif = canvasElement.querySelector(
        '[data-slot="split-secondary-pane"] [data-theme-decoration="festive-lights-main"] [data-safe-zone-motif]',
      )
      await expect(narrowMotif && getComputedStyle(narrowMotif).display).toBe("none")
      await expect(wideMotif && getComputedStyle(wideMotif).display).not.toBe("none")
    })
  },
}

export const PickerWithDbPartnerLight: Story = {
  globals: { theme: "light" },
  render: () => <ServerThemePickerStory initialTheme="tokyo-ai-lab" serverName="Tokyo AI Lab" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const seasonalToggle = await canvas.findByTestId(tid.serverThemeSeasonalToggle)
    await userEvent.click(seasonalToggle)
    await waitFor(async () => {
      const partnerToggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(seasonalToggle).toHaveAttribute("aria-expanded", "true")
      await expect(partnerToggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^Festive Lights$/i })).toBeVisible()
      await expect(canvas.getByRole("radio", { name: /^Tokyo AI Lab$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      await expect(canvas.getByRole("radio", { name: /^AI Agents Berlin$/i })).toBeVisible()
    })
  },
}

export const PickerWithDbPartnerDark: Story = {
  globals: { theme: "dark" },
  render: () => <ServerThemePickerStory initialTheme="tokyo-ai-lab" serverName="Tokyo AI Lab" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const seasonalToggle = await canvas.findByTestId(tid.serverThemeSeasonalToggle)
    await userEvent.click(seasonalToggle)
    await waitFor(async () => {
      const partnerToggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(seasonalToggle).toHaveAttribute("aria-expanded", "true")
      await expect(partnerToggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^Festive Lights$/i })).toBeVisible()
      await expect(canvas.getByRole("radio", { name: /^Tokyo AI Lab$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      await expect(canvas.getByRole("radio", { name: /^AI Agents Berlin$/i })).toBeVisible()
    })
  },
}

export const PickerWithNerdconfLight: Story = {
  globals: { theme: "light" },
  render: () => <ServerThemePickerStory initialTheme="nerdconf" serverName="NERDCONF" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const seasonalToggle = await canvas.findByTestId(tid.serverThemeSeasonalToggle)
    await userEvent.click(seasonalToggle)
    await waitFor(async () => {
      const partnerToggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(seasonalToggle).toHaveAttribute("aria-expanded", "true")
      await expect(partnerToggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^Festive Lights$/i })).toBeVisible()
      await expect(canvas.getByRole("radio", { name: /^NERDCONF$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      for (const label of ["AI Builders", "AI Agents Berlin", "SF Build Night"]) {
        await expect(canvas.getByRole("radio", { name: new RegExp(`^${label}$`, "i") })).toBeVisible()
      }
    })
  },
}

export const PickerWithNerdconfDark: Story = {
  globals: { theme: "dark" },
  render: () => <ServerThemePickerStory initialTheme="nerdconf" serverName="NERDCONF" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const seasonalToggle = await canvas.findByTestId(tid.serverThemeSeasonalToggle)
    await userEvent.click(seasonalToggle)
    await waitFor(async () => {
      const partnerToggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(seasonalToggle).toHaveAttribute("aria-expanded", "true")
      await expect(partnerToggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^Festive Lights$/i })).toBeVisible()
      await expect(canvas.getByRole("radio", { name: /^NERDCONF$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      for (const label of ["AI Builders", "AI Agents Berlin", "SF Build Night"]) {
        await expect(canvas.getByRole("radio", { name: new RegExp(`^${label}$`, "i") })).toBeVisible()
      }
    })
  },
}

export const NerdconfChatSplitLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="nerdconf"
      serverName="NERDCONF"
      initial="NC"
      categories={NERDCONF_CATEGORIES}
      mode="light"
      sidebarWidthPx={228}
      secondaryChannel="demo-stage"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        canvasElement.querySelector('[data-theme-decoration="nerdconf-sidebar"] img'),
      ).not.toBeNull()
      await expect(
        canvasElement.querySelectorAll('[data-theme-decoration="nerdconf-conversation"] img').length,
      ).toBeGreaterThanOrEqual(4)
    })
  },
}

export const NerdconfChatSplitDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="nerdconf"
      serverName="NERDCONF"
      initial="NC"
      categories={NERDCONF_CATEGORIES}
      mode="dark"
      sidebarWidthPx={228}
      secondaryChannel="demo-stage"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        canvasElement.querySelector('[data-theme-decoration="nerdconf-sidebar"] img'),
      ).not.toBeNull()
      await expect(
        canvasElement.querySelectorAll('[data-theme-decoration="nerdconf-conversation"] img').length,
      ).toBeGreaterThanOrEqual(4)
    })
  },
}
