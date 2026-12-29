import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import { ArchivedPostNotice } from "@/components/community/channels/archived-post-notice"
import { Composer } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { MessageList } from "@/components/community/messages/list/message-list"
import type { Msg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { BusinessFixtures } from "../../preview/business-fixtures"

const STORY_MESSAGES: Msg[] = [
  {
    id: "ap-1",
    type: "chat",
    seq: 1,
    authorId: "demo-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: "Archiving this post until we reopen follow-up tasks.",
    createdAt: "2026-12-28T09:15:00Z",
  },
]

function ArchivedPostNoticeShowcase({ canRestore = true }: { canRestore?: boolean }) {
  return (
    <BusinessFixtures>
      <div className="mx-auto flex h-120 w-full max-w-2xl flex-col overflow-hidden bg-background">
        <ConversationFooterSlotProvider reserveAccessorySlot>
          <div className="flex min-h-0 flex-1 flex-col">
            <MessageList
              channelId="story-archived-post-notice"
              channel="Task sidepanel focus"
              messages={STORY_MESSAGES}
              viewerUserId="demo-gus"
              historyStartKnown
              active
              onOpenThread={fn()}
              composerAccessoryEnd={
                <ArchivedPostNotice
                  inline
                  canRestore={canRestore}
                  onRestore={canRestore ? fn() : undefined}
                />
              }
            />
          </div>
          <ConversationFooterShell>
            <Composer
              channel="Task sidepanel focus"
              context="channel"
              members={[]}
              sendContract="accepted"
              autoFocus={false}
              onAcceptSend={() => true}
            />
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
      </div>
    </BusinessFixtures>
  )
}

const meta = {
  title: "Web/Business/Archived post notice",
  component: ArchivedPostNoticeShowcase,
  tags: ["autodocs", "ai-generated"],
  parameters: { layout: "padded" },
} satisfies Meta<typeof ArchivedPostNoticeShowcase>

export default meta
type Story = StoryObj<typeof meta>

export const RestorableLight: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const pill = await canvas.findByTestId(tid.archivedPostRestorePill)
    await userEvent.click(pill)
    const body = within(document.body)
    await waitFor(async () => {
      await expect(body.getByText("Restore this post?")).toBeVisible()
    })
  },
}

export const RestorableDark: Story = {
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    const canvas = within(canvasElement)
    const pill = await canvas.findByTestId(tid.archivedPostRestorePill)
    await userEvent.click(pill)
    const body = within(document.body)
    await waitFor(async () => {
      await expect(body.getByText("Restore this post?")).toBeVisible()
    })
  },
}

export const ReadOnlyStatusPill: Story = {
  args: { canRestore: false },
}
