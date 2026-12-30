import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useMemo } from "react"
import { expect, waitFor, within } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { UserSettings } from "../../../web/src/components/community/settings/user-settings"
import { tid } from "../../../web/src/lib/community/testids"
import { mediaCache } from "../../../web/src/lib/media-cache"
import { writePartnerThemeTokenCache } from "../../../web/src/lib/theme/partner-theme-token-cache"
import type {
  ComputerPermissionsController,
  ComputerPermissionsStatus,
} from "../../../web/src/lib/computer-permissions"
import { SAMPLE_DB_PARTNER_PACK } from "./server-themes-fixtures"

async function seedStoragePreviewCaches(): Promise<void> {
  const savedImageBytes = new Uint8Array(128 * 1024).fill(1)
  const themeArtBytes = new Uint8Array(46 * 1024).fill(2)
  await mediaCache.resolveObjectUrl(
    "story-storage-user",
    "/api/community/channels/ch_demo/attachments/att_demo_1",
    {
      fetcher: async () =>
        new Response(savedImageBytes, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(savedImageBytes.byteLength),
          },
        }),
    },
  )
  await mediaCache.resolveThemeAssetUrl(
    "/api/public/theme-packs/assets/tokyo-ai-lab/0123456789abcdef.webp",
    {
      fetcher: async () =>
        new Response(themeArtBytes, {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            "Content-Length": String(themeArtBytes.byteLength),
          },
        }),
    },
  )
  writePartnerThemeTokenCache([SAMPLE_DB_PARTNER_PACK])
}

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

export const StorageLight: Story = {
  globals: { theme: "light" },
  loaders: [
    async () => {
      await seedStoragePreviewCaches()
      return {}
    },
  ],
  args: {
    initialTab: "storage",
    computerUseEnabled: false,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(async () => {
      await expect(canvas.getByTestId(tid.settingsMediaCacheSize)).not.toHaveTextContent(
        /Calculating|Unavailable|0 B/,
      )
      await expect(canvas.getByTestId(tid.settingsThemeAssetsCacheSize)).not.toHaveTextContent(
        /Calculating|Unavailable|0 B/,
      )
    })
  },
}

export const StorageDark: Story = {
  globals: { theme: "dark" },
  loaders: [
    async () => {
      await seedStoragePreviewCaches()
      return {}
    },
  ],
  args: {
    initialTab: "storage",
    computerUseEnabled: false,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(async () => {
      await expect(canvas.getByTestId(tid.settingsMediaCacheSize)).not.toHaveTextContent(
        /Calculating|Unavailable|0 B/,
      )
      await expect(canvas.getByTestId(tid.settingsThemeAssetsCacheSize)).not.toHaveTextContent(
        /Calculating|Unavailable|0 B/,
      )
    })
  },
}
