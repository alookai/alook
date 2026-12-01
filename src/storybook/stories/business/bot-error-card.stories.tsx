import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { buildBotErrorEmbed, formatBotErrorFallbackContent } from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { BotErrorCard } from "../../../web/src/components/community/messages/bot-error-card"
import { Message } from "../../../web/src/components/community/messages/message"
import type { Msg } from "../../../web/src/lib/community/models/message"

const withModelCard = buildBotErrorEmbed({
  botId: "demo-bot-1",
  eventId: "ev_1",
  scope: "runtime",
  code: "provider_overloaded",
  message: "Model overloaded (529): upstream provider temporarily unavailable, turn failed after 3 retries.",
  model: "claude-sonnet-4-6",
  occurredAt: "2026-11-20T10:24:12.000Z",
})

const shortExitCard = buildBotErrorEmbed({
  botId: "demo-bot-2",
  eventId: "ev_2",
  scope: "exit",
  code: "abnormal_exit",
  message: "Session ended unexpectedly (exit code 137).",
  model: null,
  occurredAt: "2026-11-20T10:29:04.000Z",
})

const DM_STREAM_MSG: Msg & { grouped: boolean } = {
  id: "demo-bot-error-msg",
  type: "chat",
  grouped: false,
  authorId: "demo-alli",
  authorName: "Alli",
  createdAt: "2026-11-20T10:24:12.000Z",
  content: formatBotErrorFallbackContent(withModelCard),
  botError: withModelCard,
}

const meta = {
  title: "Web/Business/BotErrorCard",
  component: BotErrorCard,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component: "Clickable native error alert card rendered in an owner-bot DM when a bot emits an error audit event; opens Bot Activity for that bot.",
      },
    },
  },
  decorators: [(Story) => <Fixtures><div className="mx-auto max-w-xl"><Story /></div></Fixtures>],
  args: {
    card: withModelCard,
    onOpenActivity: () => {},
  },
} satisfies Meta<typeof BotErrorCard>

export default meta
type Story = StoryObj<typeof meta>

export const WithModelAndScope: Story = {}

export const ShortWithoutModel: Story = {
  args: {
    card: shortExitCard,
  },
}

export const ReadOnly: Story = {
  args: {
    card: withModelCard,
    readOnly: true,
  },
}

export const InDmMessage: Story = {
  render: () => (
    <div className="rounded-lg border border-border bg-background p-3">
      <Message m={DM_STREAM_MSG} />
    </div>
  ),
}
