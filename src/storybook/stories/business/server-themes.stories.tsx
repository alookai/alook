import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, userEvent, waitFor, within } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { ServerSettingsAdminTheme } from "@/components/community/settings/server-settings-theme"
import { tid } from "@/lib/community/testids"
import { registerLoadedThemePack } from "@/lib/theme/pack-registry-runtime"
import aiBuildersPack from "@/lib/theme/packs/ai-builders"
import forestPack from "@/lib/theme/packs/forest"
import nordicPack from "@/lib/theme/packs/nordic"
import shipmasPack from "@/lib/theme/packs/shipmas"
import studioPack from "@/lib/theme/packs/studio"
import terminalPack from "@/lib/theme/packs/terminal"
import terracottaPack from "@/lib/theme/packs/terracotta"

registerLoadedThemePack("studio", studioPack)
registerLoadedThemePack("forest", forestPack)
registerLoadedThemePack("terminal", terminalPack)
registerLoadedThemePack("nordic", nordicPack)
registerLoadedThemePack("terracotta", terracottaPack)
registerLoadedThemePack("shipmas", shipmasPack)
registerLoadedThemePack("ai-builders", aiBuildersPack)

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

export const PickerPartnerExpanded: Story = {
  render: () => <ServerThemePickerStory initialTheme="ai-builders" serverName="AI Builders" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(async () => {
      const toggle = canvas.getByTestId(tid.serverThemePartnerToggle)
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(canvas.getByRole("radio", { name: /^AI Builders$/i })).toHaveAttribute("aria-checked", "true")
      await expect(canvas.getByRole("radio", { name: /^Shipmas$/i })).toBeVisible()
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
