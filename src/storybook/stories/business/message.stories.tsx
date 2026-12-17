import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { Message } from "../../../web/src/components/community/messages/message"
import { MutedSystemEventFoldRow, MutedSystemEventRow } from "../../../web/src/components/community/messages/muted-system-event"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { DEMO_MESSAGES } from "../../../web/src/components/home/landing-interactive-shell-data"
import { flattenMessageItems, MESSAGE_ROW_VERTICAL_PADDING_PX } from "../../../web/src/lib/community/messages/message-list-items"
import type { Msg } from "../../../web/src/lib/community/models/message"
import type { PrivateEventItem } from "../../../web/src/lib/community/private-events"

const first = DEMO_MESSAGES["demo-general"][0]
const meta = {
  title: "Web/Business/Message",
  component: Message,
  tags: ["autodocs", "ai-generated"],
  parameters: { layout: "padded", docs: { description: { component: "Real message rows with the homepage's demo identities and existing Query/Community DB preview wrapper. Actions are local; this does not exercise server writes." } } },
  decorators: [(Story) => <Fixtures><CommunityPreviewNavigation value={true}><div className="mx-auto max-w-3xl"><Story /></div></CommunityPreviewNavigation></Fixtures>],
  args: { m: first, onOpenThread: fn(), onReply: fn(), onCopy: fn(), onReact: fn(), onToggleReaction: fn() },
  argTypes: { m: { control: "object" }, compact: { control: "boolean" } },
} satisfies Meta<typeof Message>

export default meta
type Story = StoryObj<typeof meta>

export const Text: Story = {}
export const Markdown: Story = { args: { m: { ...first, content: "## A shared plan\n\nA real **message renderer** with a [link](https://alook.ai), `inline code`, and a short list.\n\n- Read the current plan\n- Make the change\n- Share the result" } } }
export const Reply: Story = { args: { m: { ...first, replyTo: { id: "demo-previous", authorId: "demo-alli", authorName: "Alli", text: "Can we use the same components in the preview?" }, content: "Yes. The story imports the product Message component." } } }
export const LongContent: Story = { args: { m: { ...first, content: "A long message should wrap inside the available conversation width. ".repeat(18) } } }
export const PrivateSystemEvent: Story = {
  render: () => (
    <div className="flex flex-col gap-1">
      <MutedSystemEventFoldRow
        count={3}
        expanded={false}
        onToggle={fn()}
      />
      <MutedSystemEventRow
        event={{
          id: "story-pe-1",
          eventKind: "schedule",
          source: "Schedule",
          summary: "Product review prep",
          createdAt: "2026-11-30T05:51:00.000Z",
        }}
      />
      <MutedSystemEventRow
        event={{
          id: "story-pe-2",
          eventKind: "webhook",
          source: "Sentry",
          summary: "TypeError in /api/ws-do (12 events)",
          provider: "sentry",
          createdAt: "2026-11-30T05:53:00.000Z",
        }}
      />
    </div>
  ),
}

const BOT_DM_SYSTEM_MESSAGES: Msg[] = [
  {
    id: "dm-sys-m1",
    seq: 1,
    type: "chat",
    authorId: "demo-gus",
    authorName: "Gus",
    authorAvatar: first.authorAvatar,
    content: "Keep me posted quietly if anyone DMs you about the release.",
    createdAt: "2026-12-17T04:30:00.000Z",
  },
  {
    id: "dm-sys-m2",
    seq: 2,
    type: "chat",
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: DEMO_MESSAGES["demo-general"][1]?.authorAvatar ?? first.authorAvatar,
    content: "Got it — I'll handle DMs and log them here silently.",
    createdAt: "2026-12-17T04:31:00.000Z",
  },
  {
    id: "dm-sys-e1",
    seq: 3,
    type: "system",
    authorId: "demo-alli",
    authorName: "Alli",
    content: "Received DM from @Peggy#3021: Hey, is v0.1.101 ready to ship today?",
    createdAt: "2026-12-17T04:34:00.000Z",
  },
  {
    id: "dm-sys-m3",
    seq: 4,
    type: "chat",
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: DEMO_MESSAGES["demo-general"][1]?.authorAvatar ?? first.authorAvatar,
    content: "FYI Peggy asked about v0.1.101 timing — replying to her now.",
    createdAt: "2026-12-17T04:35:00.000Z",
  },
  {
    id: "dm-sys-e2",
    seq: 5,
    type: "system",
    authorId: "demo-alli",
    authorName: "Alli",
    content: "Sent DM to @Peggy#3021: Almost — waiting on one final check, ETA 30 mins.",
    createdAt: "2026-12-17T04:36:00.000Z",
  },
  {
    id: "dm-sys-e3",
    seq: 6,
    type: "system",
    authorId: "demo-alli",
    authorName: "Alli",
    content: "Received DM from @Toni#6453: Photo: release-checklist.png",
    createdAt: "2026-12-17T04:38:00.000Z",
  },
  {
    id: "dm-sys-e4",
    seq: 7,
    type: "system",
    authorId: "demo-alli",
    authorName: "Alli",
    content: "Sent DM to @Evan You#6524: Need a quick UI check on the DM log row.",
    createdAt: "2026-12-17T04:39:00.000Z",
  },
  {
    id: "dm-sys-e5",
    seq: 8,
    type: "system",
    authorId: "demo-alli",
    authorName: "Alli",
    content: "Received DM from @Evan You#6524: Looking crisp in both themes, ready to send.",
    createdAt: "2026-12-17T04:40:00.000Z",
  },
]

const BOT_DM_EXTERNAL_IM_EVENTS: PrivateEventItem[] = [
  {
    id: "dm-sys-im-1",
    eventKind: "im",
    source: "Telegram",
    summary: "Ops Bot: Daily backup done",
    provider: "telegram",
    createdAt: "2026-12-17T04:32:00.000Z",
  },
]

function renderBotDmSystemEvents() {
  const items = flattenMessageItems(
    BOT_DM_SYSTEM_MESSAGES,
    undefined,
    false,
    false,
    false,
    "demo-gus",
    undefined,
    BOT_DM_EXTERNAL_IM_EVENTS,
  )
  return (
    <div className="rounded-xl border border-border/60 bg-background px-4 py-3">
      {items.map((item) => {
        if (item.kind === "private_event_fold") {
          return (
            <div
              key={item.key}
              className="flow-root"
              style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
            >
              <MutedSystemEventFoldRow count={item.count} expanded={item.expanded} onToggle={fn()} />
            </div>
          )
        }
        if (item.kind === "private_event") {
          return (
            <div
              key={item.key}
              className="flow-root"
              style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
            >
              <MutedSystemEventRow event={item.event} />
            </div>
          )
        }
        if (item.kind === "message") {
          return (
            <div
              key={item.key}
              className="flow-root"
              style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
            >
              <Message m={item.m} onOpenProfile={fn()} />
            </div>
          )
        }
        return null
      })}
    </div>
  )
}

export const BotDmSystemEvents: Story = {
  render: renderBotDmSystemEvents,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelectorAll('[data-private-event-provider="alook"]').length).toBeGreaterThanOrEqual(3)
    await expect(canvasElement.querySelectorAll('[data-slot="mention-pill"]').length).toBeGreaterThanOrEqual(3)
    await expect(canvasElement.querySelector('[data-private-system-event-fold="collapsed"]')).not.toBeNull()
  },
}

export const BotDmSystemEventsDark: Story = {
  globals: { theme: "dark" },
  render: renderBotDmSystemEvents,
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await expect(canvasElement.querySelectorAll('[data-private-event-provider="alook"]').length).toBeGreaterThanOrEqual(3)
    await expect(canvasElement.querySelectorAll('[data-slot="mention-pill"]').length).toBeGreaterThanOrEqual(3)
    await expect(canvasElement.querySelector('[data-private-system-event-fold="collapsed"]')).not.toBeNull()
  },
}
