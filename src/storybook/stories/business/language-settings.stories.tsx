import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { UserSettings } from "../../../web/src/components/community/settings/user-settings"

function setStoryLocale(locale: "en" | "zh-CN") {
  const target = globalThis as { __ALOOK_LOCALE__?: string }
  const previous = target.__ALOOK_LOCALE__
  target.__ALOOK_LOCALE__ = locale
  return () => {
    if (previous === undefined) {
      delete target.__ALOOK_LOCALE__
    } else {
      target.__ALOOK_LOCALE__ = previous
    }
  }
}

function LanguageSettingsPreview() {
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
            initialTab="language"
            billingEnabled
            computerUseEnabled={false}
            webNotificationsEnabled
            webVersion="26.12.3002"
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

const meta: Meta<typeof LanguageSettingsPreview> = {
  title: "Web/Business/Language Settings",
  component: LanguageSettingsPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj<typeof LanguageSettingsPreview>

export const EnglishLight: Story = {
  globals: { theme: "light" },
  beforeEach: () => setStoryLocale("en"),
}

export const EnglishDark: Story = {
  globals: { theme: "dark" },
  beforeEach: () => setStoryLocale("en"),
}

export const SimplifiedChineseLight: Story = {
  globals: { theme: "light" },
  beforeEach: () => setStoryLocale("zh-CN"),
}

export const SimplifiedChineseDark: Story = {
  globals: { theme: "dark" },
  beforeEach: () => setStoryLocale("zh-CN"),
}
