import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { UserSettings } from "../../../web/src/components/community/settings/user-settings"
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
