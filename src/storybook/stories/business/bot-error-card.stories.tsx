import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { buildBotErrorEmbed, formatBotErrorFallbackContent } from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { DateDivider, NewDivider } from "../../../web/src/components/community/dividers"
import { BotErrorCard, BotErrorFoldRow } from "../../../web/src/components/community/messages/bot-error-card"
import { Message } from "../../../web/src/components/community/messages/message"
import { flattenMessageItems, MESSAGE_ROW_VERTICAL_PADDING_PX } from "../../../web/src/lib/community/messages/message-list-items"
import type { Msg } from "../../../web/src/lib/community/models/message"

const withModelCard = buildBotErrorEmbed({
  botId: "demo-bot-1",
  eventId: "ev_1",
  scope: "runtime",
  code: "agy.prompt_failed",
  message: "execution error: transport error (NotFound, HTTP 404): Requested entity was not found.",
  model: "gemini-4-neon-high",
  occurredAt: "2026-12-03T15:58:53.000Z",
})

const shortExitCard = buildBotErrorEmbed({
  botId: "demo-bot-2",
  eventId: "ev_2",
  scope: "exit",
  code: "abnormal_exit",
  message: "Session ended unexpectedly (exit code 137).",
  model: null,
  occurredAt: "2026-12-03T10:29:04.000Z",
})

const stallTimeoutCard = buildBotErrorEmbed({
  botId: "demo-alli",
  eventId: "ev_stall_timeout",
  scope: "runtime",
  code: "stall_timeout",
  message: "No response before timeout. Check your AI agent sign-in or network connection, then try again.",
  model: "claude-sonnet-4-6",
  occurredAt: "2026-12-03T16:04:18.000Z",
})

const STALL_TIMEOUT_DM_MSG: Msg & { grouped: boolean } = {
  id: "demo-bot-error-stall-msg",
  type: "chat",
  grouped: false,
  authorId: "demo-alli",
  authorName: "Claudette",
  createdAt: "2026-12-03T16:04:18.000Z",
  content: formatBotErrorFallbackContent(stallTimeoutCard),
  botError: stallTimeoutCard,
}

const DM_STREAM_MSG: Msg & { grouped: boolean } = {
  id: "demo-bot-error-msg",
  type: "chat",
  grouped: false,
  authorId: "demo-alli",
  authorName: "Claudette",
  createdAt: "2026-12-03T15:58:53.000Z",
  content: formatBotErrorFallbackContent(withModelCard),
  botError: withModelCard,
}

function makeBotErrorMsg(id: string, code: string, message: string, occurredAt: string, model: string | null = "gemini-4-neon-high"): Msg {
  const card = buildBotErrorEmbed({
    botId: "demo-alli",
    eventId: `ev_${id}`,
    scope: "runtime",
    code,
    message,
    model,
    occurredAt,
  })
  return {
    id,
    type: "chat",
    authorId: "demo-alli",
    authorName: "Claudette",
    createdAt: occurredAt,
    content: formatBotErrorFallbackContent(card),
    botError: card,
  }
}

const CONSECUTIVE_DM_MESSAGES: Msg[] = [
  {
    id: "chat-before",
    type: "chat",
    authorId: "demo-alli",
    authorName: "Claudette",
    createdAt: "2026-12-02T07:40:00.000Z",
    content: "PR #1700 performance benchmark finished locally; pushing for CI now.",
  },
  makeBotErrorMsg("err-1", "turn_completed_before_command_acceptance", "Turn completed before command acceptance", "2026-12-02T08:48:15.000Z"),
  makeBotErrorMsg("err-2", "turn_completed_before_command_acceptance", "Turn completed before command acceptance", "2026-12-02T08:50:24.000Z"),
  makeBotErrorMsg("err-3", "turn_completed_before_command_acceptance", "Turn completed before command acceptance", "2026-12-02T10:13:40.000Z"),
  makeBotErrorMsg("err-4", "turn_completed_before_command_acceptance", "Turn completed before command acceptance", "2026-12-02T10:25:50.000Z"),
  makeBotErrorMsg("err-5", "turn_completed_before_command_acceptance", "Turn completed before command acceptance", "2026-12-03T05:18:56.000Z"),
  makeBotErrorMsg("err-6", "agy.prompt_failed", "execution error: transport error (NotFound, HTTP 404): Requested entity was not found.", "2026-12-03T15:58:53.000Z"),
]

function ConsecutiveDmPreview({ initialExpanded = false, newDividerBefore }: { initialExpanded?: boolean; newDividerBefore?: string }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => (initialExpanded ? new Set(["err-1", "err-5"]) : new Set()),
  )
  const items = flattenMessageItems(
    CONSECUTIVE_DM_MESSAGES,
    newDividerBefore,
    false,
    false,
    false,
    undefined,
    undefined,
    undefined,
    false,
    expanded,
  )

  const toggle = (groupId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }

  return (
    <div className="rounded-xl border border-border bg-background px-4 py-3">
      {items.map((item) => {
        if (item.kind === "divider") {
          return (
            <div key={item.key} className="flow-root py-2 *:my-0">
              {item.newDivider ? <NewDivider dateLabel={item.dateLabel} /> : <DateDivider label={item.dateLabel!} />}
            </div>
          )
        }
        if (item.kind === "bot_error_fold") {
          return (
            <div
              key={item.key}
              className="flow-root"
              style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
            >
              <BotErrorFoldRow
                count={item.count}
                expanded={item.expanded}
                collapseAll={item.collapseAll}
                dateRangeLabel={item.dateRangeLabel}
                onToggle={() => toggle(item.groupId)}
              />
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
              <Message m={item.m} />
            </div>
          )
        }
        return null
      })}
    </div>
  )
}

const meta = {
  title: "Web/Business/BotErrorCard",
  component: BotErrorCard,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component: "Clickable native error alert card rendered in an owner-bot DM when a bot emits an error audit event, plus consecutive error folding row.",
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

export const OwnerCanEdit: Story = {
  args: {
    card: withModelCard,
    canEdit: true,
    onEditBot: () => {},
  },
}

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

export const StallTimeoutInDm: Story = {
  render: () => (
    <div className="rounded-lg border border-border bg-background p-3">
      <Message m={STALL_TIMEOUT_DM_MSG} />
    </div>
  ),
}

export const ConsecutiveErrorsFolded: Story = {
  render: () => <ConsecutiveDmPreview />,
}

export const ConsecutiveErrorsExpanded: Story = {
  render: () => <ConsecutiveDmPreview initialExpanded />,
}

export const ConsecutiveErrorsWithUnreadDivider: Story = {
  render: () => <ConsecutiveDmPreview newDividerBefore="err-5" />,
}
