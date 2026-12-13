import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { BotWorkingBadgeView } from "../../../web/src/components/community/social/bot-working-badge"
import { BotParallelTasksList } from "../../../web/src/components/community/social/bot-parallel-tasks-list"
import { BotMarkStickerView } from "../../../web/src/components/community/social/bot-mark-sticker"

const SAMPLE_PARALLEL_TASKS = [
  {
    id: "c_0123456789abcdef",
    purpose: "Build Option B2 working badge & Bot log Parallel tasks tab",
    status: "working" as const,
    createdAt: "2026-12-13T10:00:00.000Z",
    workingSince: "2026-12-13T10:01:00.000Z",
    model: "gpt-5.4",
  },
  {
    id: "c_1122334455667788",
    purpose: "Verify WS-DO owner-only clone isolation & auth hydration",
    status: "working" as const,
    createdAt: "2026-12-13T10:02:00.000Z",
    workingSince: "2026-12-13T10:02:15.000Z",
    model: "claude-sonnet-4-6",
  },
  {
    id: "c_fedcba9876543210",
    purpose: "Archive earlier Milestone 1 audit notes",
    status: "idle" as const,
    createdAt: "2026-12-13T09:40:00.000Z",
    workingSince: null,
    model: null,
  },
]

const SAMPLE_MARKS = [
  {
    id: "mark-1",
    server: "Alook",
    serverId: "srv-1",
    channel: "gus-uiux",
    channelId: "ch-1",
    note: "Milestone 2B ready for visual verification",
    markedAt: "2026-12-13T10:03:00.000Z",
    noteUpdatedAt: "2026-12-13T10:04:00.000Z",
    m: {
      id: "msg-1",
      type: "chat" as const,
      authorId: "u_gus",
      authorName: "Gus",
      authorAvatar: "G",
      content: "Ship Option B2 badge across all surfaces + redesigned Bot log.",
      createdAt: "2026-12-13T10:00:00.000Z",
    },
  },
]

const meta = {
  title: "Web/Business/BotWorkingBadge",
  component: BotWorkingBadgeView,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component: "Stylized 20px Technostalgia working badge displaying live bot statusText (+ parallel task count and pure Parallel tasks Popover for owners), mounted uniformly across message headers, Member list, DM sidebar, and DM header.",
      },
    },
  },
  args: {
    botId: "bot_evan",
    authorName: "Evan You",
    isWorking: true,
    statusLabel: "Thinking",
    tasks: SAMPLE_PARALLEL_TASKS,
    ownedByViewer: true,
    nowMs: Date.parse("2026-12-13T10:05:00.000Z"),
  },
} satisfies Meta<typeof BotWorkingBadgeView>

export default meta
type Story = StoryObj<typeof meta>

export const OwnerWithParallelTasks: Story = {}

export const NonOwnerWorking: Story = {
  args: {
    ownedByViewer: false,
    statusLabel: "Cooking",
  },
}

export const OwnerWorkingZeroTasks: Story = {
  args: {
    ownedByViewer: true,
    statusLabel: "Wrapping up",
    tasks: [],
  },
}

export const ParallelTasksListSpecimen: Story = {
  render: () => (
    <div className="max-w-xs overflow-hidden rounded-xl border border-border bg-popover">
      <BotParallelTasksList
        tasks={SAMPLE_PARALLEL_TASKS}
        nowMs={Date.parse("2026-12-13T10:05:00.000Z")}
        compact
      />
    </div>
  ),
}

export const BadgeAndRedesignedBotLog: Story = {
  render: () => (
    <div className="flex max-w-md flex-col gap-4">
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-foreground">Evan You</span>
        <span className="text-xs text-muted-foreground">21:42</span>
        <BotWorkingBadgeView
          botId="bot_evan"
          authorName="Evan You"
          isWorking={true}
          statusLabel="Thinking"
          tasks={SAMPLE_PARALLEL_TASKS}
          ownedByViewer={true}
          nowMs={Date.parse("2026-12-13T10:05:00.000Z")}
        />
      </div>
      <BotMarkStickerView
        botId="bot_evan"
        active={true}
        showStop={true}
        stopPending={false}
        onStop={fn()}
        marks={SAMPLE_MARKS}
        parallelTasks={SAMPLE_PARALLEL_TASKS}
        nowMs={Date.parse("2026-12-13T10:05:00.000Z")}
        isLoading={false}
        isError={false}
        marksKnown={true}
      />
    </div>
  ),
}
