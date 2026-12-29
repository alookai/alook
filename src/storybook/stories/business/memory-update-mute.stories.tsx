import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { InboxPopover } from "@/components/community/shell/inbox/community-inbox-popover"
import { useIsMobile } from "@/hooks/use-mobile"
import type { Mention, UnreadDm } from "@/lib/community/models/inbox"
import { BusinessFixtures } from "../../preview/business-fixtures"

const CHANNEL_ID = "sb-inbox-dm-memory-mute"
const BOT_ID = "demo-evan"
const BOT_NAME = "Evan You"
const CREATED_AT = "2026-12-29T13:20:00.000Z"

const MEMORY_MENTIONS: Mention[] = [
  {
    id: "sb-inbox-mem-mute-1",
    server: "",
    channel: BOT_NAME,
    channelId: CHANNEL_ID,
    m: {
      id: "sb-inbox-mem-mute-msg-1",
      seq: 32,
      type: "chat",
      authorId: BOT_ID,
      authorName: BOT_NAME,
      createdAt: CREATED_AT,
      content: "Updated memory",
      botMemoryUpdate: {
        kind: "bot_memory_updated",
        version: 1,
        botId: BOT_ID,
        eventId: "ev-sb-inbox-mem-mute-1",
        occurredAt: CREATED_AT,
        memoryChanged: true,
        addedLines: 2,
        removedLines: 1,
        sections: [
          {
            section: "Red Lines",
            changes: [
              {
                op: "removed",
                text: "- Always mark every bot memory update DM as unread without a user preference.",
              },
              {
                op: "added",
                text: "- Respect `notifyBotMemoryUpdates` (default ON) while keeping error alerts unread.",
              },
              {
                op: "added",
                text: "- Offer a quiet shortcut to notification settings inside expanded Inbox memory cards.",
              },
            ],
          },
        ],
        experiences: [
          { path: "experiences/inbox-and-spotlight.md", op: "modified" },
          { path: "experiences/design-system-and-copy.md", op: "added" },
        ],
      },
    },
  },
]

const MEMORY_DM: UnreadDm = {
  channelId: CHANNEL_ID,
  kind: "dm",
  otherUserId: BOT_ID,
  otherUserName: BOT_NAME,
  otherUserDiscriminator: "6524",
  otherUserAvatar: `avatar:beam:${BOT_ID}`,
  otherUserAvatarVersion: 0,
  lastMessageAt: CREATED_AT,
  lastUnreadSeq: 32,
  unreadCount: 1,
}

function InboxMemoryMutePreview() {
  const isMobile = useIsMobile()
  return (
    <BusinessFixtures>
      <div className="flex min-h-screen w-full items-center justify-center overflow-x-clip bg-background p-0 sm:p-6">
        <div
          data-alook="inbox-memory-preview"
          className="w-full max-w-full sm:w-105"
        >
          <InboxPopover
            surface={isMobile ? "mobile" : "desktop"}
            showBackdrop={false}
            unreads={[]}
            unreadDms={[MEMORY_DM]}
            mentions={MEMORY_MENTIONS}
            marked={[]}
            viewerUserId="demo-gus"
            hasProjectedUnreads
            hasProjectedMentions={false}
            onOpenDm={fn()}
            onMarkChannelRead={fn()}
            onReplyChannel={fn()}
            onMarkAllRead={fn()}
          />
        </div>
      </div>
    </BusinessFixtures>
  )
}

const meta: Meta<typeof InboxMemoryMutePreview> = {
  title: "Web/Business/Memory Update Mute",
  component: InboxMemoryMutePreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj<typeof InboxMemoryMutePreview>

export const ExpandedLight: Story = {
  globals: { theme: "light" },
}

export const ExpandedDark: Story = {
  globals: { theme: "dark" },
}
