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
  FESTIVE_LIGHTS_CATEGORIES,
  NERDCONF_CATEGORIES,
  NERDCONF_DB_PARTNER_PACK,
  SAMPLE_DB_PARTNER_PACK,
  TOKYO_AI_CATEGORIES,
} from "./server-themes-fixtures"
import {
  assertDynamicPartnerShell,
  assertNarrowDynamicPartnerSplitHidden,
  assertPerPaneFestiveLightsSplit,
  SafeZoneDesktopShellStory,
  SplitScreenStory,
} from "./server-themes-harnesses"

registerLoadedThemePack("studio", studioPack)
registerLoadedThemePack("forest", forestPack)
registerLoadedThemePack("terminal", terminalPack)
registerLoadedThemePack("nordic", nordicPack)
registerLoadedThemePack("terracotta", terracottaPack)
registerLoadedThemePack("festive-lights", festiveLightsPack)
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
