import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { readHandlers } from "../../preview/read-handlers"
import { tid } from "@/lib/community/testids"
import { ShellPreview } from "./inbox-dock-and-rail-unread.stories"

const meta = {
  title: "Web/Business/InboxUnreadTriageCard",
  component: ShellPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: { handlers: readHandlers },
  },
  args: {
    mode: "server",
    homeUnreadCount: 5,
    serverMentions: 3,
    inboxUnreadCount: 12,
    inboxTodoCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "triage-overflow",
  },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof ShellPreview>

export default meta
type Story = StoryObj<typeof meta>

async function expectTriageCardMounted(dark = false) {
  if (dark) await expect(document.documentElement.classList.contains("dark")).toBe(true)
  await waitFor(async () => {
    await expect(document.querySelector(`[data-testid="${tid.inboxTriageCard}"]`)).not.toBeNull()
  })
}

export const DesktopLight: Story = {
  args: { themeMode: "light", breakpoint: "desktop" },
  play: async () => expectTriageCardMounted(false),
}

export const DesktopDark: Story = {
  globals: { theme: "dark" },
  args: { themeMode: "dark", breakpoint: "desktop" },
  play: async () => expectTriageCardMounted(true),
}

export const MobileLight: Story = {
  args: { themeMode: "light", breakpoint: "mobile" },
  play: async () => expectTriageCardMounted(false),
}

export const MobileDark: Story = {
  globals: { theme: "dark" },
  args: { themeMode: "dark", breakpoint: "mobile" },
  play: async () => expectTriageCardMounted(true),
}
