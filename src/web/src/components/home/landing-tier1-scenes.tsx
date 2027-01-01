"use client"

import { useMemo, type ReactNode } from "react"
import * as m from "#paraglide/messages"
import type { V26BotTriggerRequestPayload } from "@alook/shared"
import { BarChart3, Bot, Monitor } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { BotActiveSummary } from "@/components/community/bots/bot-active-summary"
import { BotCardView } from "@/components/community/bots/bot-card-view"
import {
  BotTriggerHistoryList,
  BotTriggersListPanel,
  type BotTriggerDeliveryDisplayItem,
  type BotTriggerDisplayItem,
} from "@/components/community/bots/bot-triggers-list-panel"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { Message } from "@/components/community/messages/message"
import { ScheduleAgendaView } from "@/components/community/schedule/schedule-agenda-view"
import { addLocalDays, formatMonthHeadingParts, startOfLocalDay } from "@/components/community/schedule/schedule-date"
import type { ScheduleActor, ScheduleOccurrenceItem } from "@/components/community/schedule/schedule-types"
import { Button } from "@/components/ui/button"
import { SheetBody, SheetHeader } from "@/components/ui/sheet"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { RenderMsg } from "@/lib/community/models/message"
import type { DM } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import type { SceneSnapshot } from "./landing-shell-motion-timeline"
import styles from "./landing-shell-motion.module.css"

const NOOP = () => {}

const isoMinutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const TRIGGER_SCENE_BOTS = [
  { id: "alli", name: "Alli", image: "avatar:beam:alli", runtime: "claude", modelName: "claude-sonnet-4-6" },
  { id: "maya", name: "Maya", image: "avatar:beam:maya", runtime: "codex-app", modelName: "gpt-5.4" },
] as const

const SCHEDULE_ACTORS: readonly ScheduleActor[] = [
  { id: "alli", name: "Alli", kind: "bot", avatarUrl: "avatar:beam:alli" },
  { id: "maya", name: "Maya", kind: "bot", avatarUrl: "avatar:beam:maya" },
]

function makeTrigger(
  overrides: Pick<BotTriggerDisplayItem, "id" | "name" | "provider" | "category"> & Partial<BotTriggerDisplayItem>,
): BotTriggerDisplayItem {
  return {
    transport: "cloud_webhook",
    connectionStatus: "connected",
    enabled: true,
    allowedSenders: [],
    requireMentionInGroups: true,
    machineName: "Gus’s MacBook",
    lastTriggeredAt: isoMinutesAgo(5),
    ...overrides,
  }
}

function makeDelivery(
  overrides: Pick<BotTriggerDeliveryDisplayItem, "id" | "direction" | "eventType" | "summary"> & Partial<BotTriggerDeliveryDisplayItem>,
): BotTriggerDeliveryDisplayItem {
  return { status: "dispatched", createdAt: isoMinutesAgo(4), ...overrides }
}

function buildTriggerSceneFixtures() {
  const imTriggers: BotTriggerDisplayItem[] = [
    makeTrigger({ id: "im-demo-tg", name: "Telegram", provider: "telegram", category: "im", allowedSenders: ["123456"], botUsername: "alli_alook_bot", lastTriggeredAt: isoMinutesAgo(3) }),
    makeTrigger({ id: "im-demo-slack", name: "Slack", provider: "slack", category: "im", allowedSenders: ["U01GUS"], lastTriggeredAt: isoMinutesAgo(18) }),
    makeTrigger({ id: "im-demo-wx", name: "WeChat", provider: "wechat", category: "im", transport: "daemon_poll", requireMentionInGroups: false, botAccountLabel: "gus@im.bot", lastTriggeredAt: isoMinutesAgo(42) }),
  ]
  const webhookTriggers: BotTriggerDisplayItem[] = [
    makeTrigger({ id: "wh-demo-ci", name: "alook CI", provider: "github", category: "webhook", lastTriggeredAt: isoMinutesAgo(5) }),
    makeTrigger({ id: "wh-demo-linear", name: "Triage inbox", provider: "linear", category: "webhook", lastTriggeredAt: isoMinutesAgo(26) }),
    makeTrigger({ id: "wh-demo-sentry", name: "Production alerts", provider: "sentry", category: "webhook", lastTriggeredAt: isoMinutesAgo(64) }),
  ]
  const deliveriesById: Record<string, BotTriggerDeliveryDisplayItem[]> = {
    "wh-demo-ci": [
      makeDelivery({ id: "whd-demo-ci-1", direction: "inbound", eventType: "workflow_run.completed", summary: "alookai/alook: CI failed on #2309 — Alli pushed fix", createdAt: isoMinutesAgo(5) }),
    ],
    "im-demo-tg": [
      makeDelivery({ id: "whd-demo-tg-in", direction: "inbound", senderId: "123456", senderLabel: "Gus", chatLabel: "DM", eventType: "im.message", summary: "Did the mobile pricing layout pass QA before my call?", createdAt: isoMinutesAgo(4) }),
      makeDelivery({ id: "whd-demo-tg-out", direction: "outbound", chatLabel: "DM", eventType: "im.reply", summary: "All green — pulled the latest screenshots from #design-review.", createdAt: isoMinutesAgo(3) }),
    ],
  }
  return { imTriggers, webhookTriggers, deliveriesById }
}

const localSlotIso = (day: Date, hours: number, minutes: number) =>
  new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, 0, 0).toISOString()

function demoScheduleOccurrence(
  today: Date,
  id: string,
  dayOffset: number,
  h: number,
  m: number,
  actor: number,
  eventTitle: string,
  desc: string,
  channel: string,
  recurrenceLabel: string,
  ruleText: string,
  ackMin?: number,
  ackResult?: string,
): ScheduleOccurrenceItem {
  const day = addLocalDays(today, dayOffset)
  const startAt = localSlotIso(day, h, m)
  const runStatus = ackResult ? ("completed" as const) : ("pending" as const)
  return {
    occurrenceKey: id,
    eventId: id,
    startAt,
    endAt: localSlotIso(day, h, m + 45),
    runStatus,
    ...(ackResult ? { ackedAt: localSlotIso(day, h, m + (ackMin ?? 0)), ackResult } : {}),
    event: {
      id,
      title: eventTitle,
      description: desc,
      creator: SCHEDULE_ACTORS[actor],
      startAt,
      durationMinutes: 45,
      timeZone: "UTC",
      recurrence: { recurring: true, label: recurrenceLabel, ruleText },
      sourceMessage: { messageId: `${id}-src`, accessible: true, status: "active", channelLabel: channel },
      lastExecution: { status: runStatus },
    },
  }
}

function buildLandingScheduleFixtures(): { anchorDate: Date; occurrences: ScheduleOccurrenceItem[] } {
  const today = startOfLocalDay(new Date())
  return {
    anchorDate: today,
    occurrences: [
      demoScheduleOccurrence(
        today,
        "sched-overnight-pr",
        0,
        7,
        30,
        0,
        "Overnight PR & mobile QA summary",
        "Audit merged pull requests and summarize visual regressions before standup.",
        "#release-room",
        "Weekdays",
        "Mon–Fri",
        4,
        "Reviewed 4 merged PRs, checked 390px mobile layout, and posted the morning summary in #release-room.",
      ),
      demoScheduleOccurrence(
        today,
        "sched-customer-digest",
        0,
        9,
        0,
        1,
        "Daily customer feedback digest",
        "Summarize incoming support threads and highlight top user requests.",
        "#customer-notes",
        "Daily",
        "Every day",
        2,
        "Grouped 12 new customer notes into 3 themes and flagged 1 onboarding question for Shelly.",
      ),
      demoScheduleOccurrence(
        today,
        "sched-release-check",
        1,
        10,
        0,
        0,
        "Weekly release readiness check",
        "Verify open blockers, changelog highlights, and desktop installer builds.",
        "#general",
        "Weekly",
        "Every week",
      ),
    ],
  }
}

function makeTriggerRequestPayload(isWebhook: boolean, approved: boolean): V26BotTriggerRequestPayload {
  const provider = isWebhook ? "github" : "telegram"
  const category = isWebhook ? "webhook" : "im"
  const targetName = isWebhook ? "alook CI" : "Telegram"
  return {
    requestId: isWebhook ? "landing-req-github" : "landing-req-telegram",
    status: approved ? "approved" : "pending",
    requesterId: "alli",
    ownerUserId: "gus",
    createdAt: "2026-12-18T02:10:00.000Z",
    resolvedAt: approved ? "2026-12-18T02:10:12.000Z" : null,
    action: "create",
    provider,
    category,
    transport: "cloud_webhook",
    targetTriggerId: null,
    targetName,
    reason: isWebhook ? "Watch GitHub PRs and Sentry alerts for this repo." : "Connect Telegram so you can message Alli on the go.",
    create: isWebhook
      ? { name: targetName, eventFilter: ["workflow_run.completed", "pull_request.opened"], instruction: "Inspect failing CI logs and summarize what broke." }
      : { name: targetName, instruction: "", accessPolicy: "allowlist", requireMentionInGroups: true },
    result: approved ? { triggerId: isWebhook ? "wh-demo-ci" : "im-demo-tg", name: targetName, provider, category, transport: "cloud_webhook", connectionStatus: "connected" } : null,
  }
}

function buildAgentSetupDmMessages(kind: "automation" | "schedules" | "chat-apps", approved: boolean): RenderMsg[] {
  const msg = (id: string, author: "gus" | "alli", content: string, seq: number, botTrigger?: V26BotTriggerRequestPayload): RenderMsg => ({
    id,
    type: "chat",
    authorId: author,
    authorName: author === "gus" ? "Gus" : "Alli",
    authorAvatar: author === "gus" ? LANDING_HUMAN_AVATARS.gus : "avatar:beam:alli",
    content,
    ...(botTrigger ? { botTrigger } : {}),
    createdAt: `2026-12-18T02:10:${String(seq % 60).padStart(2, "0")}.000Z`,
    seq,
    grouped: false,
  })
  if (kind === "schedules") {
    return [
      msg("sched-dm-gus", "gus", "Check merged PRs and mobile layout every weekday at 7:30 AM.", 701),
      msg("sched-dm-alli", "alli", "Done — added to your Schedule for weekdays at 7:30 AM.", 702),
    ]
  }
  const isWebhook = kind === "automation"
  return [
    msg(`${kind}-dm-gus`, "gus", isWebhook ? "Watch GitHub PRs and Sentry alerts for this repo." : "Connect my Telegram and Slack so I can message you on the go.", 801),
    msg(`${kind}-dm-card`, "alli", "", 802, makeTriggerRequestPayload(isWebhook, approved)),
    msg(`${kind}-dm-alli`, "alli", isWebhook ? "All set — GitHub and Sentry triggers are live." : "Connected — you can message me from Telegram and Slack now.", 803),
  ]
}

type Tier1SceneKind = "automation" | "schedules" | "chat-apps"

type LandingTier1SceneProps = {
  scene: Tier1SceneKind
  snapshot: SceneSnapshot
  dm: DM
  composer: ReactNode
  renderSheet: (label: string, open: boolean, children: ReactNode) => ReactNode
}

function AgentSetupDmView({ snapshot, dm, messages, composer }: { snapshot: SceneSnapshot; dm: DM; messages: readonly RenderMsg[]; composer: ReactNode }) {
  return (
    <>
      <DmHeader dm={dm} titleAs="div" />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 overflow-hidden px-4 py-3">
          {messages.map((message, index) => (
            <div key={message.id} data-visible={index < snapshot.visibleMessages} className={styles.messageSlot}>
              <Message m={message} viewerUserId="gus" onOpenThread={NOOP} />
            </div>
          ))}
        </div>
        {composer}
      </div>
    </>
  )
}

function BotTriggersScene({
  scene,
  snapshot,
  dm,
  composer,
  renderSheet,
}: Omit<LandingTier1SceneProps, "scene"> & { scene: "automation" | "chat-apps" }) {
  const fixtures = useMemo(() => buildTriggerSceneFixtures(), [])
  const verifyAct = snapshot.beat >= 4
  const approved = snapshot.beat >= 2
  const dmMessages = useMemo(() => buildAgentSetupDmMessages(scene, approved), [scene, approved])
  const category = scene === "automation" ? "webhook" : "im"
  const expandedId = scene === "automation" ? "wh-demo-ci" : "im-demo-tg"

  return (
    <>
      <div translate="no" className={`${styles.stateStack} min-h-0 flex-1`}>
        <div data-visible={!verifyAct} className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}>
          <AgentSetupDmView snapshot={snapshot} dm={dm} messages={dmMessages} composer={composer} />
        </div>
        <div
          data-visible={verifyAct}
          className={`${styles.stateLayer} @container flex min-w-0 flex-col gap-6 overflow-hidden p-6`}
        >
          <header className="flex flex-col gap-1">
            <div className="font-heading text-xl font-medium leading-tight tracking-tight text-foreground">
              {m.agents_preview_my_bots()}
            </div>
            <BotActiveSummary
              onViewPlan={NOOP}
              summary={{ isFounder: true, plan: { id: "founder", displayName: "Founder" }, limit: 10, ownedCount: 2, activeCount: 2 }}
              isFounder
            />
          </header>
          <Tabs value="manage" className="gap-5">
            <TabsList aria-label={m.home_demo_my_bots_tabs_aria()} className="shrink-0">
              <TabsTrigger value="manage">
                <Bot aria-hidden="true" className="size-4" />
                {m.home_demo_manage()}
              </TabsTrigger>
              <TabsTrigger value="usage">
                <BarChart3 aria-hidden="true" className="size-4" />
                {m.home_demo_usage()}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Monitor className="size-3.5" aria-hidden="true" />
              <span>{m.home_demo_gus_macbook()}</span>
              <span className="inline-block size-1.5 rounded-full bg-status-online" aria-hidden="true" />
            </div>
            {TRIGGER_SCENE_BOTS.map((bot) => (
              <BotCardView key={bot.id} bot={bot} online statusKnown statusLabel="Online" />
            ))}
          </div>
        </div>
      </div>

      {renderSheet(
        m.home_demo_triggers(),
        verifyAct,
        <>
          <SheetHeader>
            <div className="font-heading text-lg leading-tight font-semibold tracking-tight">
              {m.home_demo_triggers()}
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
              <AgentAvatar name="Alli" avatarUrl="avatar:beam:alli" seed="alli" size={24} />
              <span className="min-w-0 truncate">{m.home_demo_alli_name()}</span>
            </div>
          </SheetHeader>
          <SheetBody className="flex flex-col gap-5">
            <BotTriggersListPanel
              botName="Alli"
              activeTab={category}
              imTriggers={fixtures.imTriggers}
              webhookTriggers={fixtures.webhookTriggers}
              expandedDeliveriesId={expandedId}
              renderHistory={(webhook) => (
                <BotTriggerHistoryList webhook={webhook} deliveries={fixtures.deliveriesById[webhook.id] ?? []} />
              )}
            />
          </SheetBody>
        </>,
      )}
    </>
  )
}

function SchedulesScene({ snapshot, dm, composer }: Pick<LandingTier1SceneProps, "snapshot" | "dm" | "composer">) {
  const fixtures = useMemo(() => buildLandingScheduleFixtures(), [])
  const dmMessages = useMemo(() => buildAgentSetupDmMessages("schedules", false), [])
  const verifyAct = snapshot.beat >= 3
  const headingParts = useMemo(
    () => formatMonthHeadingParts([fixtures.anchorDate, addLocalDays(fixtures.anchorDate, 6)], fixtures.anchorDate),
    [fixtures.anchorDate],
  )

  return (
    <div translate="no" className={`${styles.stateStack} min-h-0 flex-1`}>
      <div data-visible={!verifyAct} className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}>
        <AgentSetupDmView snapshot={snapshot} dm={dm} messages={dmMessages} composer={composer} />
      </div>
      <div data-visible={verifyAct} className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}>
        <section data-alook="schedule-workspace" data-testid={tid.schedulePage} className="@container flex min-h-0 flex-1 flex-col bg-background">
          <header className="relative shrink-0 border-b border-border/55 bg-background px-6 py-3">
            <div className="flex items-center justify-between gap-4">
              <div className="flex flex-col items-start gap-0.5">
                <span className="truncate text-xl leading-tight font-semibold tracking-tight text-foreground">
                  {headingParts.month} <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{headingParts.year}</span>
                </span>
                <div className="flex items-center gap-1.5 font-mono text-xs leading-none tabular-nums text-muted-foreground">
                  <span>{headingParts.rangeShort}</span>
                  <span aria-hidden="true" className="text-border">·</span>
                  <span>{fixtures.occurrences.length} tasks</span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" className="h-8 text-xs">
                  {m.home_demo_today()}
                </Button>
                <Tabs value="agenda" className="shrink-0">
                  <TabsList aria-label={m.home_demo_schedule_view_aria()}>
                    <TabsTrigger value="agenda">{m.home_demo_agenda()}</TabsTrigger>
                    <TabsTrigger value="week">{m.home_demo_week()}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
            </div>
          </header>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ScheduleAgendaView occurrences={fixtures.occurrences} selectedOccurrenceKey={null} onSelectOccurrence={NOOP} />
          </div>
        </section>
      </div>
    </div>
  )
}

export default function LandingTier1Scene(props: LandingTier1SceneProps) {
  if (props.scene === "schedules") return <SchedulesScene snapshot={props.snapshot} dm={props.dm} composer={props.composer} />
  return <BotTriggersScene {...props} scene={props.scene} />
}
