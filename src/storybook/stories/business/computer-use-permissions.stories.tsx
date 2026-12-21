import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useMemo } from "react"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { UserSettings } from "../../../web/src/components/community/settings/user-settings"
import type {
  ComputerPermissionsController,
  ComputerPermissionsStatus,
} from "../../../web/src/lib/computer-permissions"

function createMockController(initial: ComputerPermissionsStatus): ComputerPermissionsController {
  let current = initial
  return {
    async getStatus() {
      return current
    },
    async openSystemSettings() {},
    async resetPermissions() {
      current = { ...current, accessibility: "denied", screenRecording: "denied" }
      return current
    },
  }
}

function AdvancedSettingsPreview({
  initialTab = "computer_use",
  computerUseEnabled = true,
  status = {
    supported: true,
    accessibility: "granted",
    screenRecording: "denied",
    helperBundled: true,
  },
  resetDialogOpen = false,
}: {
  initialTab?: "advanced" | "storage" | "automation" | "computer_use"
  computerUseEnabled?: boolean
  status?: ComputerPermissionsStatus
  resetDialogOpen?: boolean
}) {
  const controller = useMemo(() => createMockController(status), [status])

  return (
    <Fixtures>
      <div className="flex min-h-screen w-full items-center justify-center bg-muted/40 p-6">
        <div
          data-alook="settings-dialog"
          className="flex h-170 w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
        >
          <UserSettings
            initialTab={initialTab}
            billingEnabled
            computerUseEnabled={computerUseEnabled}
            computerPermissionsController={controller}
            computerPermissionsInitialStatus={status}
            computerPermissionsResetDialogOpen={resetDialogOpen}
            webVersion="0.1.110"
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

const meta: Meta<typeof AdvancedSettingsPreview> = {
  title: "Web/Business/Computer Use Permissions",
  component: AdvancedSettingsPreview,
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj<typeof AdvancedSettingsPreview>

export const AdvancedComputerUseNotGrantedDark: Story = {
  globals: { theme: "dark" },
  args: {
    initialTab: "computer_use",
    computerUseEnabled: true,
    status: {
      supported: true,
      accessibility: "denied",
      screenRecording: "denied",
      helperBundled: true,
    },
  },
}

export const AdvancedComputerUseMixedDark: Story = {
  globals: { theme: "dark" },
  args: {
    initialTab: "computer_use",
    computerUseEnabled: true,
    status: {
      supported: true,
      accessibility: "granted",
      screenRecording: "denied",
      helperBundled: true,
    },
  },
}

export const AdvancedComputerUseGrantedDark: Story = {
  globals: { theme: "dark" },
  args: {
    initialTab: "computer_use",
    computerUseEnabled: true,
    status: {
      supported: true,
      accessibility: "granted",
      screenRecording: "granted",
      helperBundled: true,
    },
  },
}

export const AdvancedComputerUseMixedLight: Story = {
  globals: { theme: "light" },
  args: {
    initialTab: "computer_use",
    computerUseEnabled: true,
    status: {
      supported: true,
      accessibility: "granted",
      screenRecording: "denied",
      helperBundled: true,
    },
  },
}

export const AdvancedNonMacosDark: Story = {
  globals: { theme: "dark" },
  args: {
    initialTab: "storage",
    computerUseEnabled: false,
  },
}
