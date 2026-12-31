import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, waitFor } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { UserSettings } from "../../../web/src/components/community/settings/user-settings"
import { tid } from "../../../web/src/lib/community/testids"
import type { DesktopAutostartStatus } from "../../../web/src/lib/desktop-autostart"

const DEFAULT_OFF_STATUS: DesktopAutostartStatus = {
  supported: true,
  enabled: false,
  requiresApproval: false,
  disabledBySystem: false,
  canOpenOsSettings: true,
}

function DesktopStartupSettingsPreview({
  initialTab = "startup",
  desktopStartupEnabled = true,
  computerUseEnabled = true,
  status = DEFAULT_OFF_STATUS,
}: {
  initialTab?: "startup" | "storage"
  desktopStartupEnabled?: boolean
  computerUseEnabled?: boolean
  status?: DesktopAutostartStatus
}) {
  return (
    <Fixtures>
      <div className="flex h-screen w-screen items-center justify-center bg-muted/40 p-0 sm:p-6">
        <div
          data-alook="settings-dialog"
          className={
            "flex h-full w-full flex-col overflow-hidden rounded-none bg-background "
            + "sm:h-170 sm:max-w-4xl sm:rounded-xl sm:border sm:border-border sm:shadow-2xl"
          }
        >
          <UserSettings
            initialTab={initialTab}
            billingEnabled
            desktopStartupEnabled={desktopStartupEnabled}
            desktopAutostartInitialStatus={status}
            computerUseEnabled={computerUseEnabled}
            webNotificationsEnabled={false}
            webVersion="26.12.2903"
            onClose={() => {}}
            userId="user-demo-1"
            userName="Gus"
            userEmail="gus@alook.ai"
            aboutMe="Building Alook"
            avatar="Gus"
            statusEmoji={null}
            statusText={null}
            onSave={() => {}}
            onAccountDeleted={async () => {}}
          />
        </div>
      </div>
    </Fixtures>
  )
}

const meta: Meta<typeof DesktopStartupSettingsPreview> = {
  title: "Web/Business/Desktop Startup Settings",
  component: DesktopStartupSettingsPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj<typeof DesktopStartupSettingsPreview>

export const DefaultOffLight: Story = {
  globals: { theme: "light" },
  args: {
    status: DEFAULT_OFF_STATUS,
  },
}

export const DefaultOffDark: Story = {
  globals: { theme: "dark" },
  args: {
    status: DEFAULT_OFF_STATUS,
  },
}

export const EnabledOnLight: Story = {
  globals: { theme: "light" },
  args: {
    status: {
      supported: true,
      enabled: true,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: true,
    },
  },
}

export const EnabledOnDark: Story = {
  globals: { theme: "dark" },
  args: {
    status: {
      supported: true,
      enabled: true,
      requiresApproval: false,
      disabledBySystem: false,
      canOpenOsSettings: true,
    },
  },
}

async function assertStartupTabVisible(canvasElement: HTMLElement, expectedTheme: "light" | "dark") {
  await expect(document.documentElement.getAttribute("data-tn-mode")).toBe(expectedTheme)
  const prevFontSize = document.documentElement.style.fontSize
  document.documentElement.style.fontSize = "20px"
  try {
    await waitFor(async () => {
      const scroller = canvasElement.querySelector<HTMLElement>('[data-slot="tabs-list-scroll"]')
      const active = scroller?.querySelector<HTMLElement>('[data-slot="tabs-trigger"][data-active]')
      if (!scroller || !active) throw new Error("Waiting for scrollable Startup tab")
      const sr = scroller.getBoundingClientRect()
      const ar = active.getBoundingClientRect()
      await expect(ar.left).toBeGreaterThanOrEqual(sr.left - 1)
      await expect(ar.right).toBeLessThanOrEqual(sr.right + 1)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
    })

    const panel = canvasElement.querySelector<HTMLElement>(
      `[data-testid="${tid.settingsDesktopStartupPanel}"]`,
    )
    const openBtn = canvasElement.querySelector<HTMLElement>(
      `[data-testid="${tid.settingsDesktopStartupOpenSettings}"]`,
    )
    const statusText = canvasElement.querySelector<HTMLElement>(
      `[data-testid="${tid.settingsDesktopStartupStatus}"]`,
    )
    const toggle = canvasElement.querySelector<HTMLElement>(
      `[data-testid="${tid.settingsDesktopStartupSwitch}"]`,
    )
    await expect(panel).not.toBeNull()
    await expect(openBtn).not.toBeNull()
    await expect(statusText).not.toBeNull()
    await expect(toggle).not.toBeNull()
    // DOM/Tab order matches left-to-right desktop visual order: Open Settings precedes Switch.
    await expect(openBtn!.compareDocumentPosition(toggle!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const prevPanelWidth = panel!.style.width
    panel!.style.width = "358px"
    try {
      await waitFor(async () => {
        const pr = panel!.getBoundingClientRect()
        const br = openBtn!.getBoundingClientRect()
        const dr = statusText!.getBoundingClientRect()
        const tr = toggle!.getBoundingClientRect()
        await expect(br.top).toBeGreaterThanOrEqual(dr.bottom - 1)
        await expect(Math.abs(br.left - dr.left)).toBeLessThanOrEqual(1)
        await expect(br.right).toBeLessThanOrEqual(pr.right + 1)
        await expect(tr.right).toBeLessThanOrEqual(pr.right + 1)
        await expect(panel!.scrollWidth).toBeLessThanOrEqual(panel!.clientWidth + 1)
      })
    } finally {
      panel!.style.width = prevPanelWidth
    }
  } finally {
    document.documentElement.style.fontSize = prevFontSize
  }
}

export const MacosApprovalRequiredLight: Story = {
  globals: { theme: "light" },
  args: {
    status: {
      supported: true,
      enabled: false,
      requiresApproval: true,
      disabledBySystem: false,
      canOpenOsSettings: true,
    },
  },
  play: async ({ canvasElement }) => assertStartupTabVisible(canvasElement, "light"),
}

export const MacosApprovalRequiredDark: Story = {
  globals: { theme: "dark" },
  args: {
    status: {
      supported: true,
      enabled: false,
      requiresApproval: true,
      disabledBySystem: false,
      canOpenOsSettings: true,
    },
  },
  play: async ({ canvasElement }) => assertStartupTabVisible(canvasElement, "dark"),
}

export const OsDisabledLight: Story = {
  globals: { theme: "light" },
  args: {
    computerUseEnabled: false,
    status: {
      supported: true,
      enabled: false,
      requiresApproval: false,
      disabledBySystem: true,
      canOpenOsSettings: false,
    },
  },
}

export const OsDisabledDark: Story = {
  globals: { theme: "dark" },
  args: {
    computerUseEnabled: false,
    status: {
      supported: true,
      enabled: false,
      requiresApproval: false,
      disabledBySystem: true,
      canOpenOsSettings: false,
    },
  },
}
