import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { ComposerAccessoryRail } from "@/components/community/messages/composer/composer-accessory-rail"
import { Composer } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { MessageList } from "@/components/community/messages/list/message-list"
import type { Msg } from "@/lib/community/models/message"
import { BusinessFixtures } from "../../preview/business-fixtures"

const STORY_CONVERSATION_MESSAGES: Msg[] = [
  { id: "m-1", type: "chat", seq: 1, authorId: "demo-alex", authorName: "Alex", authorAvatar: "A", content: "Kicking off the Q2 navigation polish pass in this channel.", createdAt: "2026-12-21T08:00:00Z" },
  { id: "m-2", type: "chat", seq: 2, authorId: "demo-maya", authorName: "Maya", authorAvatar: "M", content: "Confirmed the entry boundary stays anchored cleanly with zero extra fetches.", createdAt: "2026-12-21T08:03:00Z" },
  { id: "m-3", type: "chat", seq: 3, authorId: "demo-sam", authorName: "Sam", authorAvatar: "S", content: "In busy channels, people often want to jump straight back to their own last message and catch up from there.", createdAt: "2026-12-21T08:06:00Z" },
  { id: "m-4", type: "chat", seq: 4, authorId: "demo-jordan", authorName: "Jordan", authorAvatar: "J", content: "Keeping the inline unread divider while simplifying the accessory rail keeps scrolling predictable.", createdAt: "2026-12-21T08:09:00Z" },
  { id: "m-5", type: "chat", seq: 5, authorId: "demo-riley", authorName: "Riley", authorAvatar: "R", content: "We can compute visibility directly from virtualizer bounds inside the scroll indicator store.", createdAt: "2026-12-21T08:12:00Z" },
  { id: "m-6", type: "chat", seq: 6, authorId: "demo-viewer", authorName: "You", authorAvatar: "Y", content: "Let’s show a floating pill to jump back to my last message whenever it scrolls out of view.", createdAt: "2026-12-21T08:16:00Z" },
  { id: "m-7", type: "chat", seq: 7, authorId: "demo-alex", authorName: "Alex", authorAvatar: "A", content: "Sounds good — show an upward arrow when it is above the viewport, a downward arrow when it is below, and hide it once visible.", createdAt: "2026-12-21T08:18:00Z" },
  { id: "m-8", type: "chat", seq: 8, authorId: "demo-maya", authorName: "Maya", authorAvatar: "M", content: "Checked the controller and scroll hook: the state flow stays compact and reactive.", createdAt: "2026-12-21T08:21:00Z" },
  { id: "m-9", type: "chat", seq: 9, authorId: "demo-riley", authorName: "Riley", authorAvatar: "R", content: "Verified the virtualizer fast path emits zero forced layouts during scrolling.", createdAt: "2026-12-21T08:24:00Z" },
  { id: "m-10", type: "chat", seq: 10, authorId: "demo-sam", authorName: "Sam", authorAvatar: "S", content: "Tested with unread messages below the divider too — the inline New separator renders right before the first unread row.", createdAt: "2026-12-21T08:27:00Z" },
  { id: "m-11", type: "chat", seq: 11, authorId: "demo-jordan", authorName: "Jordan", authorAvatar: "J", content: "Checked dark mode contrast and surface opacity on both floating pills over scrolling messages.", createdAt: "2026-12-21T08:30:00Z" },
  { id: "m-12", type: "chat", seq: 12, authorId: "demo-alex", authorName: "Alex", authorAvatar: "A", content: "Checked 375px mobile with typing, scroll, and my-last pills mounted together with zero overflow.", createdAt: "2026-12-21T08:33:00Z" },
  { id: "m-13", type: "chat", seq: 13, authorId: "demo-maya", authorName: "Maya", authorAvatar: "M", content: "Clicking the pill smooth-scrolls to the message and applies a brief target highlight.", createdAt: "2026-12-21T08:36:00Z" },
  { id: "m-14", type: "chat", seq: 14, authorId: "demo-riley", authorName: "Riley", authorAvatar: "R", content: "Reduced motion falls back cleanly to instant scrolling without animation flicker.", createdAt: "2026-12-21T08:39:00Z" },
  { id: "m-15", type: "chat", seq: 15, authorId: "demo-sam", authorName: "Sam", authorAvatar: "S", content: "Deleted tombstones, system rows, and error cards are ignored when resolving the viewer’s latest sent message.", createdAt: "2026-12-21T08:42:00Z" },
  { id: "m-16", type: "chat", seq: 16, authorId: "demo-alex", authorName: "Alex", authorAvatar: "A", content: "Ready for review across light, dark, and compact mobile viewports.", createdAt: "2026-12-21T08:45:00Z" },
]

function ComposerAccessoryRailShowcase({
  myLastMessageDirection = "above",
  scrollError = false,
}: {
  myLastMessageDirection?: "above" | "below" | null
  scrollError?: boolean
}) {
  return (
    <BusinessFixtures>
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 p-4">
        <ComposerAccessoryRail
          typingNames={["Alex"]}
          scrollCount={4}
          scrollMode="scroll"
          scrollError={scrollError}
          onScroll={fn()}
          myLastMessageDirection={myLastMessageDirection}
          onJumpToMyLastMessage={fn()}
        />
      </div>
    </BusinessFixtures>
  )
}

function LiveConversationShowcase() {
  return (
    <BusinessFixtures>
      <div className="mx-auto flex h-dvh w-full max-w-3xl flex-col overflow-hidden bg-background sm:border-x sm:border-border/70">
        <ConversationFooterSlotProvider reserveAccessorySlot>
          <div className="flex min-h-0 flex-1 flex-col">
            <MessageList
              channelId="story-jump-last"
              channel="general"
              messages={STORY_CONVERSATION_MESSAGES}
              typingUsers={["Alex"]}
              newDividerBefore="m-13"
              viewerUserId="demo-viewer"
              historyStartKnown
              active
              onOpenThread={fn()}
            />
          </div>
          <ConversationFooterShell>
            <Composer
              channel="general"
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
  title: "Web/Business/Composer accessory rail",
  component: ComposerAccessoryRailShowcase,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Deterministic ComposerAccessoryRail state mounting the Jump to my last message pill, scroll-to-bottom control, and typing indicator.",
      },
    },
  },
} satisfies Meta<typeof ComposerAccessoryRailShowcase>

export default meta
type Story = StoryObj<typeof meta>

export const MyLastMessageAndScrollControls: Story = {}
export const MyLastMessageBelow: Story = {
  args: { myLastMessageDirection: "below" },
}
export const LiveConversationJumpToMyLastMessage: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <LiveConversationShowcase />,
}
