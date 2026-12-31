import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent, waitFor, within } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { ServerSettingsAdminTheme } from "@/components/community/settings/server-settings-theme"
import { tid } from "@/lib/community/testids"
import {
  registerLoadedThemePack,
  registerPartnerThemePacks,
} from "@/lib/theme/pack-registry-runtime"
import { createDynamicPartnerDecorations } from "@/lib/theme/packs/dynamic-partner-decorations"
import festiveLightsPack from "@/lib/theme/packs/festive-lights"
import forestPack from "@/lib/theme/packs/forest"
import nordicPack from "@/lib/theme/packs/nordic"
import studioPack from "@/lib/theme/packs/studio"
import terminalPack from "@/lib/theme/packs/terminal"
import terracottaPack from "@/lib/theme/packs/terracotta"
import {
  AI_BUILDERS_CATEGORIES,
  BERLIN_CATEGORIES,
  FESTIVE_LIGHTS_CATEGORIES,
  LEGACY_DB_PARTNER_PACKS,
  NERDCONF_CATEGORIES,
  NERDCONF_DB_PARTNER_PACK,
  SAMPLE_DB_PARTNER_PACK,
  SF_BUILD_NIGHT_CATEGORIES,
  TOKYO_AI_CATEGORIES,
} from "./server-themes-fixtures"
import {
  assertDynamicPartnerShell,
  assertNarrowDynamicPartnerSplitHidden,
  assertPerPaneFestiveLightsSplit,
  DynamicPartnerInviteStory,
  SafeZoneDesktopShellStory,
  SplitScreenStory,
} from "./server-themes-harnesses"

registerLoadedThemePack("studio", studioPack)
registerLoadedThemePack("forest", forestPack)
registerLoadedThemePack("terminal", terminalPack)
registerLoadedThemePack("nordic", nordicPack)
registerLoadedThemePack("terracotta", terracottaPack)
registerLoadedThemePack("festive-lights", festiveLightsPack)
registerPartnerThemePacks([
  ...LEGACY_DB_PARTNER_PACKS,
  SAMPLE_DB_PARTNER_PACK,
  NERDCONF_DB_PARTNER_PACK,
])
for (const pack of [...LEGACY_DB_PARTNER_PACKS, SAMPLE_DB_PARTNER_PACK, NERDCONF_DB_PARTNER_PACK]) {
  registerLoadedThemePack(pack.id, {
    bodyClass: "",
    decorations: createDynamicPartnerDecorations(pack),
  })
}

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
      const firstRadio = canvas.getByRole("radio", { name: /^Default$/i })
      const gridLeft = firstRadio.getBoundingClientRect().left
      await expect(Math.abs(seasonalToggle.getBoundingClientRect().left - gridLeft)).toBeLessThanOrEqual(2)
      await expect(Math.abs(partnerToggle.getBoundingClientRect().left - gridLeft)).toBeLessThanOrEqual(2)
    })
  },
}

export const PickerPartnerExpanded: Story = {
  render: () => <ServerThemePickerStory initialTheme="tokyo-ai-lab" serverName="Tokyo AI Lab" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(async () => {
      const toggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByTestId(tid.serverThemeSeasonalToggle)).toHaveAttribute(
        "aria-expanded",
        "false",
      )
      await expect(canvas.getByRole("radio", { name: /^Tokyo AI Lab$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      await expect(canvas.getByRole("radio", { name: /^NERDCONF$/i })).toBeVisible()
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
      await expect(canvas.getByRole("radio", { name: /^Tokyo AI Lab$/i })).toBeVisible()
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
      packId="tokyo-ai-lab"
      serverName="Tokyo AI Lab"
      initial="TA"
      categories={TOKYO_AI_CATEGORIES}
      mode="light"
      sidebarWidthPx={176}
      primaryWidthPx={420}
    />
  ),
  play: async ({ canvasElement }) => assertNarrowDynamicPartnerSplitHidden(canvasElement),
}

export const SplitScreenNarrowSafeZoneDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SplitScreenStory
      packId="tokyo-ai-lab"
      serverName="Tokyo AI Lab"
      initial="TA"
      categories={TOKYO_AI_CATEGORIES}
      mode="dark"
      sidebarWidthPx={176}
      primaryWidthPx={420}
    />
  ),
  play: async ({ canvasElement }) => assertNarrowDynamicPartnerSplitHidden(canvasElement),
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
      await expect(canvas.getByRole("radio", { name: /^NERDCONF$/i })).toBeVisible()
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
      await expect(canvas.getByRole("radio", { name: /^NERDCONF$/i })).toBeVisible()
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
      await expect(canvas.getByRole("radio", { name: /^Tokyo AI Lab$/i })).toBeVisible()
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
      await expect(canvas.getByRole("radio", { name: /^Tokyo AI Lab$/i })).toBeVisible()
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

async function assertDynamicRasterShell(canvasElement: HTMLElement, packId: string) {
  await waitFor(async () => {
    await expect(
      canvasElement.querySelectorAll(`[data-theme-decoration="${packId}-sidebar"] img`).length,
    ).toBeGreaterThanOrEqual(2)
    await expect(
      canvasElement.querySelectorAll(`[data-theme-decoration="${packId}-conversation"] img`).length,
    ).toBeGreaterThanOrEqual(2)
  })
}

async function assertDynamicRasterInvite(canvasElement: HTMLElement, packId: string) {
  await waitFor(async () => {
    await expect(
      canvasElement.querySelectorAll(`[data-theme-decoration="${packId}-invite"] img`).length,
    ).toBeGreaterThanOrEqual(2)
  })
}

export const AiBuildersDynamicShellLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="ai-builders"
      serverName="AI Builders"
      initial="AI"
      categories={AI_BUILDERS_CATEGORIES}
      mode="light"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterShell(canvasElement, "ai-builders"),
}

export const AiBuildersDynamicShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="ai-builders"
      serverName="AI Builders"
      initial="AI"
      categories={AI_BUILDERS_CATEGORIES}
      mode="dark"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterShell(canvasElement, "ai-builders"),
}

export const AiBuildersDynamicInviteLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <DynamicPartnerInviteStory
      packId="ai-builders"
      mode="light"
      title="AI Builders"
      subtitle="Engineers and founders shipping real AI systems from Singapore and worldwide."
      badge="AI"
      members="612 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterInvite(canvasElement, "ai-builders"),
}

export const AiBuildersDynamicInviteDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <DynamicPartnerInviteStory
      packId="ai-builders"
      mode="dark"
      title="AI Builders"
      subtitle="Engineers and founders shipping real AI systems from Singapore and worldwide."
      badge="AI"
      members="612 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterInvite(canvasElement, "ai-builders"),
}

export const BerlinDynamicShellLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="ai-agents-berlin"
      serverName="AI Agents Berlin"
      initial="AB"
      categories={BERLIN_CATEGORIES}
      mode="light"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterShell(canvasElement, "ai-agents-berlin"),
}

export const BerlinDynamicShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="ai-agents-berlin"
      serverName="AI Agents Berlin"
      initial="AB"
      categories={BERLIN_CATEGORIES}
      mode="dark"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterShell(canvasElement, "ai-agents-berlin"),
}

export const BerlinDynamicInviteLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <DynamicPartnerInviteStory
      packId="ai-agents-berlin"
      mode="light"
      title="AI Agents Berlin"
      subtitle="Builders, researchers, and engineers shipping autonomous agents in Berlin."
      badge="AB"
      members="418 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterInvite(canvasElement, "ai-agents-berlin"),
}

export const BerlinDynamicInviteDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <DynamicPartnerInviteStory
      packId="ai-agents-berlin"
      mode="dark"
      title="AI Agents Berlin"
      subtitle="Builders, researchers, and engineers shipping autonomous agents in Berlin."
      badge="AB"
      members="418 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterInvite(canvasElement, "ai-agents-berlin"),
}

export const SfBuildNightDynamicShellLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="sf-build-night"
      serverName="SF Build Night"
      initial="SF"
      categories={SF_BUILD_NIGHT_CATEGORIES}
      mode="light"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterShell(canvasElement, "sf-build-night"),
}

export const SfBuildNightDynamicShellDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <SafeZoneDesktopShellStory
      packId="sf-build-night"
      serverName="SF Build Night"
      initial="SF"
      categories={SF_BUILD_NIGHT_CATEGORIES}
      mode="dark"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterShell(canvasElement, "sf-build-night"),
}

export const SfBuildNightDynamicInviteLight: Story = {
  globals: { theme: "light" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <DynamicPartnerInviteStory
      packId="sf-build-night"
      mode="light"
      title="SF Build Night"
      subtitle="Founder Social Club × Runware Media Track — live agentic GPU demos in San Francisco."
      badge="SF"
      members="296 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterInvite(canvasElement, "sf-build-night"),
}

export const SfBuildNightDynamicInviteDark: Story = {
  globals: { theme: "dark" },
  parameters: { isolatedThemeSurface: true },
  render: () => (
    <DynamicPartnerInviteStory
      packId="sf-build-night"
      mode="dark"
      title="SF Build Night"
      subtitle="Founder Social Club × Runware Media Track — live agentic GPU demos in San Francisco."
      badge="SF"
      members="296 members · Free to join"
    />
  ),
  play: async ({ canvasElement }) => assertDynamicRasterInvite(canvasElement, "sf-build-night"),
}
