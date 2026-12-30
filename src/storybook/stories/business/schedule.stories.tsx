import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { Composer } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { MessageList } from "@/components/community/messages/list/message-list"
import { SchedulePageSkeleton } from "@/components/community/schedule/schedule-skeleton"
import type {
  ScheduleActor,
  ScheduleBoundMessageState,
  ScheduleEventItem,
  ScheduleOccurrenceItem,
  ScheduleViewMode,
} from "@/components/community/schedule/schedule-types"
import { ScheduleWorkspace } from "@/components/community/schedule/schedule-workspace"
import {
  clearComposerDraft,
  prefillComposerDraft,
} from "@/lib/community/messages/composer-draft"
import type { Msg } from "@/lib/community/models/message"
import { AccountFixtures } from "../../preview/business-fixtures"

const ANCHOR = new Date(2026, 10, 25)
const ALLI: ScheduleActor = { id: "bot_alli", name: "Alli", handle: "@Alli#6011", kind: "bot" }
const ELWIRA: ScheduleActor = { id: "bot_elwira", name: "Elwira", handle: "@Elwira#8700", kind: "bot" }
const CECILIA: ScheduleActor = { id: "bot_cecilia", name: "Cecilia", handle: "@Cecilia#7971", kind: "bot" }
const MAIA: ScheduleActor = { id: "bot_maia", name: "Maia", handle: "@Maia#6751", kind: "bot" }

function makeDenseOccurrence({
  id,
  title,
  month = 10,
  day,
  hour,
  minute,
  creator,
  runStatus = "scheduled",
  ackHour,
  ackMinute,
  ackResult,
}: {
  id: string
  title: string
  month?: number
  day: number
  hour: number
  minute: number
  creator: ScheduleActor
  runStatus?: "scheduled" | "dispatched" | "completed" | "pending"
  ackHour?: number
  ackMinute?: number
  ackResult?: string
}): ScheduleOccurrenceItem {
  const startAt = new Date(2026, month, day, hour, minute).toISOString()
  const ackedAt = ackHour !== undefined && ackMinute !== undefined
    ? new Date(2026, month, day, ackHour, ackMinute).toISOString()
    : null
  return {
    occurrenceKey: `${id}:${startAt}`,
    eventId: id,
    startAt,
    endAt: null,
    runStatus,
    ackedAt,
    ackResult: ackResult ?? null,
    event: {
      id,
      title,
      creator,
      startAt,
      durationMinutes: 30,
      endAt: null,
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: true, label: "Daily" },
      sourceMessage: {
        messageId: `msg_${id}_${day}`,
        accessible: true,
        status: "accessible",
        channelLabel: `/Alook#5620/gus-board#100`,
      },
      ...(ackedAt
        ? {
            lastExecution: {
              status: "completed",
              scheduledAt: startAt,
              ackedAt,
              ackResult: ackResult ?? null,
              updatedAt: ackedAt,
            },
          }
        : {}),
    },
  }
}

const OVERLAPPING_OCCURRENCES: ScheduleOccurrenceItem[] = [
  // Mon-Wed: consecutive 09:30 + 10:00 short completed runs (should stay full-width, zero squeeze)
  ...[23, 24, 25].flatMap((day) => [
    makeDenseOccurrence({
      id: `daily_brief_${day}`,
      title: "每日早报汇总",
      day,
      hour: 9,
      minute: 30,
      creator: ALLI,
      runStatus: "completed",
      ackHour: 9,
      ackMinute: 34,
      ackResult: "已发出当日早报摘要。",
    }),
    makeDenseOccurrence({
      id: `daily_ci_${day}`,
      title: "每日 CI 巡检",
      day,
      hour: 10,
      minute: 0,
      creator: ELWIRA,
      runStatus: "completed",
      ackHour: 10,
      ackMinute: 5,
      ackResult: "CI 全部通过，无阻塞项。",
    }),
  ]),
  // Thu (26): true staggered long overlap (09:30-13:20 + 10:00-13:30)
  makeDenseOccurrence({
    id: "thu_long_a",
    title: "每日 D1 SQL 慢查询巡检",
    day: 26,
    hour: 9,
    minute: 30,
    creator: ALLI,
    runStatus: "completed",
    ackHour: 13,
    ackMinute: 20,
    ackResult: "2026-11-26 13:20 全量分析完成，发现 2 条索引优化建议。",
  }),
  makeDenseOccurrence({
    id: "thu_long_b",
    title: "每日社区反馈整理与回访",
    day: 26,
    hour: 10,
    minute: 0,
    creator: ELWIRA,
    runStatus: "completed",
    ackHour: 13,
    ackMinute: 30,
    ackResult: "已发汇总到 gus-board，3 条高优反馈已建单。",
  }),
  // Fri (27): 09:30 short + TWO simultaneous 10:00 + FOUR simultaneous 12:00 (+3 overflow)
  makeDenseOccurrence({
    id: "fri_0930",
    title: "每日早报汇总",
    day: 27,
    hour: 9,
    minute: 30,
    creator: ALLI,
  }),
  makeDenseOccurrence({
    id: "fri_1000_a",
    title: "每日 CI 巡检",
    day: 27,
    hour: 10,
    minute: 0,
    creator: ELWIRA,
  }),
  makeDenseOccurrence({
    id: "fri_1000_b",
    title: "每周安全审计",
    day: 27,
    hour: 10,
    minute: 0,
    creator: CECILIA,
  }),
  makeDenseOccurrence({
    id: "fri_1200_1",
    title: "发布前全端回归验收",
    day: 27,
    hour: 12,
    minute: 0,
    creator: CECILIA,
  }),
  makeDenseOccurrence({
    id: "fri_1200_2",
    title: "前端视觉与暗色对比度检查",
    day: 27,
    hour: 12,
    minute: 0,
    creator: ALLI,
  }),
  makeDenseOccurrence({
    id: "fri_1200_3",
    title: "数据库迁移演练核对",
    day: 27,
    hour: 12,
    minute: 5,
    creator: MAIA,
  }),
  makeDenseOccurrence({
    id: "fri_1200_4",
    title: "Build in Public 素材收集",
    day: 27,
    hour: 12,
    minute: 10,
    creator: ELWIRA,
  }),
  // Sat-Sun (28-29): consecutive 09:30 + 10:00 upcoming
  ...[28, 29].flatMap((day) => [
    makeDenseOccurrence({
      id: `wknd_a_${day}`,
      title: "每日早报汇总",
      day,
      hour: 9,
      minute: 30,
      creator: ALLI,
    }),
    makeDenseOccurrence({
      id: `wknd_b_${day}`,
      title: "每日 CI 巡检",
      day,
      hour: 10,
      minute: 0,
      creator: ELWIRA,
    }),
  ]),
]

const SAMPLE_OCCURRENCES: ScheduleOccurrenceItem[] = [
  {
    occurrenceKey: "sch_1:2026-11-24T09:30",
    eventId: "sch_1",
    startAt: new Date(2026, 10, 24, 9, 30).toISOString(),
    endAt: new Date(2026, 10, 24, 10, 30).toISOString(),
    runStatus: "completed",
    ackedAt: new Date(2026, 10, 24, 9, 34).toISOString(),
    ackResult: "Posted standup digest to DM: 3 PRs merged (#1522, #1524, #1536); zero CI blockers remaining.",
    event: {
      id: "sch_1",
      title: "Daily standup summary",
      description: "Summarize completed work and open blockers in the thread.",
      creator: ALLI,
      startAt: new Date(2026, 10, 24, 9, 30).toISOString(),
      durationMinutes: 60,
      endAt: new Date(2026, 10, 24, 10, 30).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: {
        recurring: true,
        label: "Daily",
        rule: { freq: "daily", interval: 1 },
        nextRunAt: new Date(2026, 10, 25, 9, 30).toISOString(),
      },
      sourceMessage: {
        messageId: "msg_standup",
        accessible: true,
        status: "accessible",
        channelLabel: "/.dm/Alli#6011#14",
        excerpt: "Please send a daily standup digest here.",
      },
      lastExecution: {
        status: "completed",
        scheduledAt: new Date(2026, 10, 24, 9, 30).toISOString(),
        ackedAt: new Date(2026, 10, 24, 9, 34).toISOString(),
        ackResult: "Posted standup digest to DM: 3 PRs merged (#1522, #1524, #1536); zero CI blockers remaining.",
        updatedAt: new Date(2026, 10, 24, 9, 34).toISOString(),
      },
    },
  },
  {
    occurrenceKey: "sch_1:2026-11-25T09:30",
    eventId: "sch_1",
    startAt: new Date(2026, 10, 25, 9, 30).toISOString(),
    endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
    runStatus: "dispatched",
    event: {
      id: "sch_1",
      title: "Daily standup summary",
      description: "Summarize completed work and open blockers in the thread.",
      creator: ALLI,
      startAt: new Date(2026, 10, 25, 9, 30).toISOString(),
      durationMinutes: 30,
      endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: {
        recurring: true,
        label: "Daily",
        rule: { freq: "daily", interval: 1 },
        nextRunAt: new Date(2026, 10, 26, 9, 30).toISOString(),
      },
      sourceMessage: {
        messageId: "msg_standup",
        accessible: true,
        status: "accessible",
        channelLabel: "/.dm/Alli#6011#14",
        excerpt: "Please send a daily standup digest here.",
      },
      lastExecution: {
        status: "dispatched",
        scheduledAt: new Date(2026, 10, 25, 9, 30).toISOString(),
        updatedAt: new Date(2026, 10, 25, 9, 30).toISOString(),
      },
    },
  },
  {
    occurrenceKey: "sch_3:2026-11-25T11:00",
    eventId: "sch_3",
    startAt: new Date(2026, 10, 25, 11, 0).toISOString(),
    endAt: new Date(2026, 10, 25, 11, 30).toISOString(),
    runStatus: "completed",
    ackedAt: new Date(2026, 10, 25, 12, 30).toISOString(),
    ackResult: "Uploaded desktop & mobile light/dark captures to #3880 and confirmed WCAG AA contrast across all cards.",
    event: {
      id: "sch_3",
      title: "Design review prep",
      description: "Collect desktop and mobile shell screenshots before the review.",
      creator: CECILIA,
      startAt: new Date(2026, 10, 25, 11, 0).toISOString(),
      durationMinutes: 30,
      endAt: new Date(2026, 10, 25, 11, 30).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: false, label: "One-time" },
      sourceMessage: {
        messageId: "msg_design",
        accessible: true,
        status: "accessible",
        channelLabel: "/Alook#5620/gus-uiux#3880",
        excerpt: "Bring light and dark captures for both viewports.",
      },
      lastExecution: {
        status: "completed",
        scheduledAt: new Date(2026, 10, 25, 11, 0).toISOString(),
        ackedAt: new Date(2026, 10, 25, 12, 30).toISOString(),
        ackResult: "Uploaded desktop & mobile light/dark captures to #3880 and confirmed WCAG AA contrast across all cards.",
        updatedAt: new Date(2026, 10, 25, 12, 30).toISOString(),
      },
    },
  },
  {
    occurrenceKey: "sch_4:2026-11-25T15:00",
    eventId: "sch_4",
    startAt: new Date(2026, 10, 25, 15, 0).toISOString(),
    endAt: new Date(2026, 10, 25, 15, 30).toISOString(),
    runStatus: "pending",
    event: {
      id: "sch_4",
      title: "Release gate check",
      description: "Verify CI status and confirm merge sign-off with Gus.",
      creator: ELWIRA,
      startAt: new Date(2026, 10, 25, 15, 0).toISOString(),
      durationMinutes: 30,
      endAt: new Date(2026, 10, 25, 15, 30).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: false, label: "One-time" },
      sourceMessage: {
        messageId: "msg_gate",
        accessible: true,
        status: "accessible",
        channelLabel: "/Alook#5620/gus-issues/#305",
      },
      lastExecution: {
        status: "pending",
        scheduledAt: new Date(2026, 10, 25, 15, 0).toISOString(),
      },
    },
  },
  {
    occurrenceKey: "sch_2:2026-11-26T14:00",
    eventId: "sch_2",
    startAt: new Date(2026, 10, 26, 14, 0).toISOString(),
    endAt: new Date(2026, 10, 26, 15, 0).toISOString(),
    runStatus: "blocked_access",
    event: {
      id: "sch_2",
      title: "Archived thread reminder",
      creator: ELWIRA,
      startAt: new Date(2026, 10, 26, 14, 0).toISOString(),
      durationMinutes: 60,
      endAt: new Date(2026, 10, 26, 15, 0).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: false, label: "One-time" },
      sourceMessage: {
        messageId: "msg_lost",
        accessible: false,
        status: "inaccessible",
        deliveryStatus: "lost_access",
      },
      lastExecution: {
        status: "blocked_access",
        scheduledAt: new Date(2026, 10, 26, 14, 0).toISOString(),
        lastError: "Creator bot lost access to the bound message.",
      },
    },
  },
  {
    occurrenceKey: "sch_private:2026-11-26T10:30",
    eventId: "sch_private",
    startAt: new Date(2026, 10, 26, 10, 30).toISOString(),
    endAt: new Date(2026, 10, 26, 11, 0).toISOString(),
    runStatus: "dispatched",
    event: {
      id: "sch_private",
      title: "Bot-to-bot ops sync",
      creator: ALLI,
      startAt: new Date(2026, 10, 26, 10, 30).toISOString(),
      durationMinutes: 30,
      endAt: new Date(2026, 10, 26, 11, 0).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: true, label: "Daily" },
      sourceMessage: {
        messageId: "msg_private",
        accessible: false,
        status: "inaccessible",
        deliveryStatus: "ready",
      },
    },
  },
  {
    occurrenceKey: "sch_ro:2026-11-26T16:00",
    eventId: "sch_ro",
    startAt: new Date(2026, 10, 26, 16, 0).toISOString(),
    endAt: new Date(2026, 10, 26, 16, 30).toISOString(),
    runStatus: "scheduled",
    event: {
      id: "sch_ro",
      title: "Release status broadcast",
      creator: CECILIA,
      startAt: new Date(2026, 10, 26, 16, 0).toISOString(),
      durationMinutes: 30,
      endAt: new Date(2026, 10, 26, 16, 30).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: true, label: "Daily" },
      sourceMessage: {
        messageId: "msg_ro",
        accessible: true,
        status: "accessible",
        deliveryStatus: "cannot_post",
        channelLabel: "/Acme#1024/announcements#8",
        channelId: "ch_announcements",
        serverId: "srv_acme",
        seq: 8,
      },
    },
  },
  {
    occurrenceKey: "sch_deleted:2026-11-26T17:30",
    eventId: "sch_deleted",
    startAt: new Date(2026, 10, 26, 17, 30).toISOString(),
    endAt: new Date(2026, 10, 26, 18, 0).toISOString(),
    runStatus: "scheduled",
    event: {
      id: "sch_deleted",
      title: "Weekly QA checklist",
      creator: MAIA,
      startAt: new Date(2026, 10, 26, 17, 30).toISOString(),
      durationMinutes: 30,
      endAt: new Date(2026, 10, 26, 18, 0).toISOString(),
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: true, label: "Weekly" },
      sourceMessage: {
        messageId: "msg_deleted",
        accessible: false,
        status: "deleted",
        deliveryStatus: "message_deleted",
      },
    },
  },
]

const SAMPLE_DM_BOUND_MESSAGE: ScheduleBoundMessageState = {
  status: "ready",
  message: {
    id: "msg_standup",
    authorId: "demo-gus",
    authorName: "Gus",
    authorAvatar: "G",
    createdAt: new Date(2026, 10, 24, 21, 18).toISOString(),
    content: [
      "Every weekday at `09:30`, send a short digest here covering:",
      "",
      "- Shipped PRs merged into `main`",
      "- Open blockers that need a decision",
      "- Pending visual QA items for light & dark mode",
    ].join("\n"),
  },
}

const SUNDAY_ANCHOR = new Date(2026, 11, 27)

const ROLLING_SUNDAY_OCCURRENCES: ScheduleOccurrenceItem[] = [
  makeDenseOccurrence({
    id: "sun_fri_standup",
    title: "Weekly release recap",
    month: 11,
    day: 25,
    hour: 16,
    minute: 0,
    creator: ALLI,
    runStatus: "completed",
    ackHour: 16,
    ackMinute: 6,
    ackResult: "Posted weekly release summary to the team channel.",
  }),
  makeDenseOccurrence({
    id: "sun_sat_backup",
    title: "Database backup check",
    month: 11,
    day: 26,
    hour: 10,
    minute: 0,
    creator: ELWIRA,
    runStatus: "completed",
    ackHour: 10,
    ackMinute: 4,
    ackResult: "Snapshot verified with zero errors.",
  }),
  makeDenseOccurrence({
    id: "sun_digest",
    title: "Sunday planning digest",
    month: 11,
    day: 27,
    hour: 9,
    minute: 30,
    creator: ALLI,
    runStatus: "dispatched",
  }),
  makeDenseOccurrence({
    id: "sun_mon_ci",
    title: "Morning project check",
    month: 11,
    day: 28,
    hour: 10,
    minute: 0,
    creator: CECILIA,
    runStatus: "scheduled",
  }),
  makeDenseOccurrence({
    id: "sun_tue_triage",
    title: "Open issue triage",
    month: 11,
    day: 29,
    hour: 11,
    minute: 30,
    creator: MAIA,
    runStatus: "scheduled",
  }),
  makeDenseOccurrence({
    id: "sun_thu_audit",
    title: "Weekly metrics rollup",
    month: 11,
    day: 31,
    hour: 14,
    minute: 0,
    creator: ALLI,
    runStatus: "scheduled",
  }),
]

const OUTSIDE_RANGE_NEXT_EVENT: ScheduleEventItem = {
  id: "ev_next_jump",
  title: "Weekly release readiness check",
  creator: ALLI,
  startAt: new Date(2026, 11, 12, 9, 30).toISOString(),
  durationMinutes: 30,
  endAt: null,
  timeZone: "Asia/Shanghai",
  recurrence: {
    recurring: true,
    label: "Weekly",
    nextRunAt: new Date(2026, 11, 12, 9, 30).toISOString(),
  },
  sourceMessage: {
    messageId: "msg_next_jump",
    accessible: true,
    status: "accessible",
    channelLabel: "/.dm/Alli#6011#42",
  },
}

const OUTSIDE_RANGE_LAST_EVENT: ScheduleEventItem = {
  id: "ev_last_jump",
  title: "One-time migration reminder",
  creator: ELWIRA,
  startAt: new Date(2026, 10, 10, 14, 0).toISOString(),
  durationMinutes: 30,
  endAt: null,
  timeZone: "Asia/Shanghai",
  recurrence: {
    recurring: false,
    label: "One-time",
    nextRunAt: null,
  },
  sourceMessage: {
    messageId: "msg_last_jump",
    accessible: true,
    status: "accessible",
    channelLabel: "/.dm/Elwira#8700#9",
  },
  lastExecution: {
    status: "completed",
    scheduledAt: new Date(2026, 10, 10, 14, 0).toISOString(),
  },
}

const DRAFT_DM_MESSAGES: Msg[] = [
  {
    id: "dm-1",
    type: "chat",
    seq: 1,
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: "A",
    content: "Ready whenever you want to add or adjust a recurring task.",
    createdAt: "2026-12-27T08:15:00Z",
  },
  {
    id: "dm-2",
    type: "chat",
    seq: 2,
    authorId: "demo-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: "Sounds good — I’ll check the Schedule view and send over the next one.",
    createdAt: "2026-12-27T08:18:00Z",
  },
]

const DRAFT_PREFILL_PROMPT = [
  "Set up a recurring schedule every weekday at 9:00 AM to summarize recent channel updates into a short daily summary.",
  "First confirm which channel to summarize and where to post it.",
].join(" ")

function DraftPrefilledDmSpecimen() {
  const scope = "demo-gus:dm/story-schedule-draft"
  clearComposerDraft(scope)
  prefillComposerDraft(scope, DRAFT_PREFILL_PROMPT)

  return (
    <AccountFixtures>
      <div className="mx-auto flex h-dvh w-full max-w-3xl flex-col overflow-hidden bg-background sm:border-x sm:border-border/70">
        <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-4 py-3">
          <div className="flex flex-col">
            <span className="text-sm font-semibold text-foreground">Alli</span>
            <span className="text-xs text-muted-foreground">Draft prefilled from Schedule — review before sending</span>
          </div>
        </div>
        <ConversationFooterSlotProvider reserveAccessorySlot={false}>
          <div className="flex min-h-0 flex-1 flex-col">
            <MessageList
              channelId="story-schedule-draft"
              channel="Alli"
              messages={DRAFT_DM_MESSAGES}
              viewerUserId="demo-gus"
              historyStartKnown
              active
              onOpenThread={() => undefined}
            />
          </div>
          <ConversationFooterShell>
            <Composer
              channel="Alli"
              context="dm"
              draftKey="dm/story-schedule-draft"
              members={[]}
              sendContract="accepted"
              autoFocus={false}
              onAcceptSend={() => true}
            />
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
      </div>
    </AccountFixtures>
  )
}

function ScheduleSpecimen({
  initialView,
  initialAnchorDate = ANCHOR,
  refreshing = false,
  initialSelectedOccurrenceKey = null,
  boundMessage,
  events = [],
  occurrences = SAMPLE_OCCURRENCES,
}: {
  initialView: ScheduleViewMode
  initialAnchorDate?: Date
  refreshing?: boolean
  initialSelectedOccurrenceKey?: string | null
  boundMessage?: ScheduleBoundMessageState
  events?: readonly ScheduleEventItem[]
  occurrences?: readonly ScheduleOccurrenceItem[]
}) {
  const [view, setView] = useState<ScheduleViewMode>(initialView)
  const [anchorDate, setAnchorDate] = useState<Date>(initialAnchorDate)
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null)
  const [selectedOccurrenceKey, setSelectedOccurrenceKey] = useState<string | null>(initialSelectedOccurrenceKey)
  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background">
      <ScheduleWorkspace
        view={view}
        onViewChange={setView}
        anchorDate={anchorDate}
        onAnchorDateChange={setAnchorDate}
        selectedBotId={selectedBotId}
        onSelectedBotIdChange={setSelectedBotId}
        selectedOccurrenceKey={selectedOccurrenceKey}
        onSelectedOccurrenceKeyChange={setSelectedOccurrenceKey}
        boundMessage={boundMessage}
        bots={[ALLI, ELWIRA, CECILIA, MAIA]}
        events={events}
        occurrences={occurrences}
        refreshing={refreshing}
        onBack={() => undefined}
        onAskBot={() => undefined}
        onOpenBots={() => undefined}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/Schedule",
  component: ScheduleSpecimen,
  tags: ["autodocs", "ai-generated"],
  parameters: { layout: "fullscreen" },
  args: { initialView: "week", refreshing: false, initialSelectedOccurrenceKey: null },
} satisfies Meta<typeof ScheduleSpecimen>

export default meta
type Story = StoryObj<typeof meta>

export const WeekView: Story = {
  args: { initialView: "week" },
}

export const OverlappingWeek: Story = {
  args: { initialView: "week", occurrences: OVERLAPPING_OCCURRENCES },
}

export const AgendaView: Story = {
  args: { initialView: "agenda" },
}

export const RefreshingWeek: Story = {
  args: { initialView: "week", refreshing: true },
}

export const DetailSheetDmMessage: Story = {
  args: {
    initialView: "week",
    initialSelectedOccurrenceKey: "sch_1:2026-11-24T09:30",
    boundMessage: SAMPLE_DM_BOUND_MESSAGE,
  },
}

export const DetailSheetLoading: Story = {
  args: {
    initialView: "week",
    initialSelectedOccurrenceKey: "sch_1:2026-11-25T09:30",
    boundMessage: { status: "loading", message: null },
  },
}

export const DetailSheetUnavailable: Story = {
  args: {
    initialView: "agenda",
    initialSelectedOccurrenceKey: "sch_2:2026-11-26T14:00",
  },
}

export const DetailSheetPrivateActive: Story = {
  args: {
    initialView: "agenda",
    initialSelectedOccurrenceKey: "sch_private:2026-11-26T10:30",
  },
}

export const DetailSheetCannotPost: Story = {
  args: {
    initialView: "agenda",
    initialSelectedOccurrenceKey: "sch_ro:2026-11-26T16:00",
  },
}

export const DetailSheetMessageDeleted: Story = {
  args: {
    initialView: "agenda",
    initialSelectedOccurrenceKey: "sch_deleted:2026-11-26T17:30",
  },
}

export const LoadingSkeleton: Story = {
  render: () => (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background">
      <SchedulePageSkeleton reserveBackSlot />
    </div>
  ),
}

export const RollingSundayWeek: Story = {
  args: {
    initialView: "week",
    initialAnchorDate: SUNDAY_ANCHOR,
    occurrences: ROLLING_SUNDAY_OCCURRENCES,
  },
}

export const EmptyRangeNextJump: Story = {
  args: {
    initialView: "week",
    occurrences: [],
    events: [OUTSIDE_RANGE_NEXT_EVENT],
  },
}

export const EmptyRangeLastJump: Story = {
  args: {
    initialView: "agenda",
    occurrences: [],
    events: [OUTSIDE_RANGE_LAST_EVENT],
  },
}

export const DraftPrefilledDmComposer: Story = {
  render: () => <DraftPrefilledDmSpecimen />,
}
