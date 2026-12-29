import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { UserSettings } from "../../../web/src/components/community/settings/user-settings"
import type { WebNotificationSettingsSnapshot } from "../../../web/src/lib/community/notifications/web-system-notification"

const DEFAULT_WEB_SNAPSHOT: WebNotificationSettingsSnapshot = {
  support: "supported",
  permission: "default",
  enabled: false,
}

function NotificationSettingsPreview({
  webNotificationsEnabled = true,
  computerUseEnabled = false,
  botMemoryUpdatesInitialEnabled = true,
  webNotificationsInitialSnapshot = DEFAULT_WEB_SNAPSHOT,
}: {
  webNotificationsEnabled?: boolean
  computerUseEnabled?: boolean
  botMemoryUpdatesInitialEnabled?: boolean
  webNotificationsInitialSnapshot?: WebNotificationSettingsSnapshot
}) {
  return (
    <Fixtures>
      <div className="flex h-screen w-screen items-center justify-center bg-muted/40 p-0 sm:p-6">
        <div
          data-alook="settings-dialog"
          className="flex h-full w-full flex-col overflow-hidden rounded-none bg-background sm:h-170 sm:max-w-4xl sm:rounded-xl sm:border sm:border-border sm:shadow-2xl"
        >
          <UserSettings
            initialTab="notifications"
            billingEnabled
            computerUseEnabled={computerUseEnabled}
            webNotificationsEnabled={webNotificationsEnabled}
            webNotificationsInitialSnapshot={webNotificationsInitialSnapshot}
            botMemoryUpdatesInitialEnabled={botMemoryUpdatesInitialEnabled}
            webVersion="26.12.2901"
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

const meta: Meta<typeof NotificationSettingsPreview> = {
  title: "Web/Business/User Notification Settings",
  component: NotificationSettingsPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj<typeof NotificationSettingsPreview>

export const WebLight: Story = {
  globals: { theme: "light" },
  args: {
    webNotificationsEnabled: true,
    computerUseEnabled: false,
    botMemoryUpdatesInitialEnabled: true,
  },
}

export const WebDark: Story = {
  globals: { theme: "dark" },
  args: {
    webNotificationsEnabled: true,
    computerUseEnabled: false,
    botMemoryUpdatesInitialEnabled: true,
  },
}

export const DesktopSingleRowOffLight: Story = {
  globals: { theme: "light" },
  args: {
    webNotificationsEnabled: false,
    computerUseEnabled: true,
    botMemoryUpdatesInitialEnabled: false,
  },
}

export const DesktopSingleRowOffDark: Story = {
  globals: { theme: "dark" },
  args: {
    webNotificationsEnabled: false,
    computerUseEnabled: true,
    botMemoryUpdatesInitialEnabled: false,
  },
}
