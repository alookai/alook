import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { fixtureProfiles } from "../../preview/read-fixtures"
import { DmMentionGroupDialog } from "@/components/community/channels/dm/dm-mention-group-dialog"
import { tid } from "@/lib/community/testids"

const SAMPLE_MEMBERS = fixtureProfiles.slice(1, 4).map((profile) => ({
  userId: profile.id,
  name: profile.name,
  avatar: profile.avatar ?? profile.name.slice(0, 1).toUpperCase(),
}))

const OVERFLOW_MEMBERS = [
  ...SAMPLE_MEMBERS,
  { userId: "demo-evan-2", name: "Evan You", avatar: "avatar:beam:Evan" },
  { userId: "demo-gener", name: "Gener", avatar: "avatar:beam:Gener" },
  { userId: "demo-jianna", name: "Jianna", avatar: "avatar:beam:Jianna" },
  { userId: "demo-owen", name: "Owen", avatar: "avatar:beam:Owen" },
]

function DialogStage({
  members = SAMPLE_MEMBERS,
  pending = false,
  error = null,
}: {
  members?: typeof SAMPLE_MEMBERS
  pending?: boolean
  error?: string | null
}) {
  return (
    <div className="alook-tn relative h-screen w-screen bg-background">
      <DmMentionGroupDialog
        open
        members={members}
        pending={pending}
        error={error}
        onOpenChange={fn()}
        onAccept={fn()}
        onDismiss={fn()}
        onMute={fn()}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/DmMentionGroupPrompt",
  component: DialogStage,
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof DialogStage>

export default meta
type Story = StoryObj<typeof meta>

async function expectDialogVisible(dark = false) {
  if (dark) {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
  }
  await waitFor(async () => {
    const dialog = document.querySelector(`[data-testid="${tid.dmMentionGroupDialog}"]`)
    await expect(dialog).not.toBeNull()
    await expect(document.querySelector(`[data-testid="${tid.dmMentionGroupAccept}"]`)).not.toBeNull()
    await expect(document.querySelector(`[data-testid="${tid.dmMentionGroupDismiss}"]`)).not.toBeNull()
    await expect(document.querySelector(`[data-testid="${tid.dmMentionGroupMute}"]`)).not.toBeNull()
    if (dark) {
      await expect(document.querySelector('[data-tn-mode="dark"]')).not.toBeNull()
    }
  })
}

export const DesktopLight: Story = {
  play: async () => expectDialogVisible(false),
}

export const DesktopDark: Story = {
  globals: { theme: "dark" },
  play: async () => expectDialogVisible(true),
}

export const OverflowAndPending: Story = {
  args: {
    members: OVERFLOW_MEMBERS,
    pending: true,
    error: "Couldn’t create group chat. Try again.",
  },
  play: async () => {
    await expectDialogVisible(false)
    await expect(document.querySelector('[data-slot="avatar-group-count"]')?.textContent).toBe("+2")
    await expect(document.querySelector(`[data-testid="${tid.dmMentionGroupAccept}"]`)?.textContent).toContain("Creating")
    await expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t create group chat.")
  },
}
