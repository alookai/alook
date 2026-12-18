"use client"

import { useMemo, type ReactNode } from "react"
import type {
  BotTriggerRequestPayload,
  BotWebhookDelivery,
  BotWebhookSummary,
} from "@alook/shared"
import { BarChart3, Bot, Monitor } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { BotActiveSummary } from "@/components/community/bots/bot-active-summary"
import { BotCardView } from "@/components/community/bots/bot-card-view"
import {
  BotTriggerHistoryList,
  BotTriggersListPanel,
} from "@/components/community/bots/bot-triggers-list-panel"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { Message } from "@/components/community/messages/message"
import { ScheduleAgendaView } from "@/components/community/schedule/schedule-agenda-view"
import { addLocalDays, formatMonthHeadingParts, startOfLocalDay } from "@/components/community/schedule/schedule-date"
import type { ScheduleActor, ScheduleOccurrenceItem } from "@/components/community/schedule/schedule-types"
import { SheetBody, SheetHeader } from "@/components/ui/sheet"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { RenderMsg } from "@/lib/community/models/message"
import type { DM } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import type { SceneSnapshot } from "./landing-shell-motion-timeline"
import styles from "./landing-shell-motion.module.css"

const NOOP = () => {}

function isoMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString()
}

const TRIGGER_SCENE_BOTS = [
  { id: "alli", name: "Alli", image: "avatar:beam:alli", runtime: "claude", modelName: "claude-sonnet-4-6" },
  { id: "maya", name: "Maya", image: "avatar:beam:maya", runtime: "codex-app", modelName: "gpt-5.4" },
] as const

function makeTriggerSummary(
  overrides: Pick<BotWebhookSummary, "id" | "name" | "provider" | "category"> & Partial<BotWebhookSummary>,
): BotWebhookSummary {
  const updatedAt = overrides.lastTriggeredAt ?? isoMinutesAgo(5)
  return {
    botId: "alli",
    transport: "cloud_webhook",
    connectionStatus: "connected",
    hasSigningSecret: true,
    hasOutboundCredentials: overrides.category === "im",
    accessPolicy: "allowlist",
    allowedSenders: [],
    requireMentionInGroups: true,
    pairingCode: null,
    pairingExpiresAt: null,
    botUsername: null,
    botAccountLabel: null,
    region: null,
    feishuAppId: null,
    machineName: "Gus’s MacBook",
    machineOnline: true,
    daemonLastError: null,
    eventFilter: null,
    payloadFilter: null,
    coalesce: null,
    instruction: "",
    enabled: true,
    lastTriggeredAt: updatedAt,
    createdAt: isoMinutesAgo(60 * 24),
    updatedAt,
    lastDelivery: null,
    ...overrides,
  }
}

function makeDelivery(
  overrides: Pick<BotWebhookDelivery, "id" | "webhookId" | "direction" | "eventType" | "summary" | "externalDeliveryId"> & Partial<BotWebhookDelivery>,
): BotWebhookDelivery {
  const ts = overrides.createdAt ?? isoMinutesAgo(4)
  return {
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    status: "dispatched",
    lastError: null,
    createdAt: ts,
    dispatchedAt: ts,
    ...overrides,
  }
}

function buildTriggerSceneFixtures() {
  const imTriggers: BotWebhookSummary[] = [
    makeTriggerSummary({ id: "im-demo-tg", name: "Telegram", provider: "telegram", category: "im", allowedSenders: ["123456"], botUsername: "alli_alook_bot", lastTriggeredAt: isoMinutesAgo(3) }),
    makeTriggerSummary({ id: "im-demo-slack", name: "Slack", provider: "slack", category: "im", allowedSenders: ["U01GUS"], lastTriggeredAt: isoMinutesAgo(18) }),
    makeTriggerSummary({ id: "im-demo-wx", name: "WeChat", provider: "wechat", category: "im", transport: "daemon_poll", hasSigningSecret: false, hasOutboundCredentials: false, accessPolicy: "anyone", requireMentionInGroups: false, botAccountLabel: "gus@im.bot", lastTriggeredAt: isoMinutesAgo(42) }),
  ]
  const webhookTriggers: BotWebhookSummary[] = [
    makeTriggerSummary({ id: "wh-demo-ci", name: "alook CI", provider: "github", category: "webhook", eventFilter: ["workflow_run.completed", "pull_request.opened"], instruction: "Inspect failing CI logs and summarize what broke.", lastTriggeredAt: isoMinutesAgo(5) }),
    makeTriggerSummary({ id: "wh-demo-linear", name: "Triage inbox", provider: "linear", category: "webhook", eventFilter: ["Issue.create"], instruction: "Draft a repro checklist and tag the right owner.", lastTriggeredAt: isoMinutesAgo(26) }),
    makeTriggerSummary({ id: "wh-demo-sentry", name: "Production alerts", provider: "sentry", category: "webhook", eventFilter: ["event_alert.triggered"], instruction: "Check stack trace and link the suspect commit.", lastTriggeredAt: isoMinutesAgo(64) }),
  ]
  const deliveriesById: Record<string, BotWebhookDelivery[]> = {
    "wh-demo-ci": [
      makeDelivery({ id: "whd-demo-ci-1", webhookId: "wh-demo-ci", direction: "inbound", eventType: "workflow_run.completed", summary: "alookai/alook: CI failed on #2309 — Alli pushed fix", externalDeliveryId: "gh-1", createdAt: isoMinutesAgo(5) }),
    ],
    "im-demo-tg": [
      makeDelivery({ id: "whd-demo-tg-in", webhookId: "im-demo-tg", direction: "inbound", senderId: "123456", senderLabel: "Gus", chatLabel: "DM", eventType: "im.message", summary: "Did the mobile pricing layout pass QA before my call?", externalDeliveryId: "tg-10", createdAt: isoMinutesAgo(4) }),
      makeDelivery({ id: "whd-demo-tg-out", webhookId: "im-demo-tg", direction: "outbound", chatLabel: "DM", eventType: "im.reply", summary: "All green — pulled the latest screenshots from #design-review.", externalDeliveryId: "tg-11", createdAt: isoMinutesAgo(3) }),
    ],
  }
  return { imTriggers, webhookTriggers, deliveriesById }
}

const SCHEDULE_ACTORS: readonly ScheduleActor[] = [
  { id: "alli", name: "Alli", kind: "bot", avatarUrl: "avatar:beam:alli" },
  { id: "maya", name: "Maya", kind: "bot", avatarUrl: "avatar:beam:maya" },
]

function localSlotIso(day: Date, hours: number, minutes: number): string {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, 0, 0).toISOString()
}

function buildLandingScheduleFixtures(): { anchorDate: Date; occurrences: ScheduleOccurrenceItem[] } {
  const today = startOfLocalDay(new Date())
  const tomorrow = addLocalDays(today, 1)
  const slot = (
    id: string,
    day: Date,
    h: number,
    m: number,
    creator: ScheduleActor,
    title: string,
    description: string,
    channelLabel: string,
    recurrence: { label: string; ruleText: string },
    completed?: { ackMin: number; ackResult: string },
  ): ScheduleOccurrenceItem => {
    const startAt = localSlotIso(day, h, m)
    const runStatus = completed ? "completed" : "pending"
    return {
      occurrenceKey: id,
      eventId: id,
      startAt,
      endAt: localSlotIso(day, h, m + 45),
      runStatus,
      ...(completed ? { ackedAt: localSlotIso(day, h, m + completed.ackMin), ackResult: completed.ackResult } : {}),
      event: {
        id,
        title,
        description,
        creator,
        startAt,
        durationMinutes: 45,
        timeZone: "UTC",
        recurrence: { recurring: true, ...recurrence },
        sourceMessage: { messageId: `${id}-src`, accessible: true, status: "active", channelLabel },
        lastExecution: { status: runStatus },
      },
    }
  }
  return {
    anchorDate: today,
    occurrences: [
      slot("sched-overnight-pr", today, 7, 30, SCHEDULE_ACTORS[0], "Overnight PR & mobile QA summary", "Audit merged pull requests and summarize visual regressions before standup.", "#release-room", { label: "Weekdays", ruleText: "Mon–Fri" }, { ackMin: 4, ackResult: "Reviewed 4 merged PRs, checked 390px mobile layout, and posted the morning summary in #release-room." }),
      slot("sched-customer-digest", today, 9, 0, SCHEDULE_ACTORS[1], "Daily customer feedback digest", "Summarize incoming support threads and highlight top user requests.", "#customer-notes", { label: "Daily", ruleText: "Every day" }, { ackMin: 2, ackResult: "Grouped 12 new customer notes into 3 themes and flagged 1 onboarding question for Shelly." }),
      slot("sched-release-check", tomorrow, 10, 0, SCHEDULE_ACTORS[0], "Weekly release readiness check", "Verify open blockers, changelog highlights, and desktop installer builds.", "#general", { label: "Weekly", ruleText: "Every week" }),
    ],
  }
}

function makeTriggerRequestPayload(category: "webhook" | "im", approved: boolean): BotTriggerRequestPayload {
  const isWebhook = category === "webhook"
  const provider = isWebhook ? "github" : "telegram"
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
    result: approved
      ? { triggerId: isWebhook ? "wh-demo-ci" : "im-demo-tg", name: targetName, provider, category, transport: "cloud_webhook", connectionStatus: "connected" }
      : null,
  }
}

function buildAgentSetupDmMessages(kind: "automation" | "schedules" | "chat-apps", approved: boolean): RenderMsg[] {
  const chatMsg = (id: string, author: "gus" | "alli", content: string, seq: number): RenderMsg => ({
    id,
    type: "chat",
    authorId: author,
    authorName: author === "gus" ? "Gus" : "Alli",
    authorAvatar: author === "gus" ? LANDING_HUMAN_AVATARS.gus : "avatar:beam:alli",
    content,
    createdAt: `2026-12-18T02:10:${String(seq % 60).padStart(2, "0")}.000Z`,
    seq,
    grouped: false,
  })
  if (kind === "schedules") {
    return [
      chatMsg("sched-dm-gus", "gus", "Check merged PRs and mobile layout every weekday at 7:30 AM.", 701),
      chatMsg("sched-dm-alli", "alli", "Done — added to your Schedule for weekdays at 7:30 AM.", 702),
    ]
  }
  const isWebhook = kind === "automation"
  const triggerCardMsg: RenderMsg = {
    id: `${kind}-dm-card`,
    type: "chat",
    authorId: "alli",
    authorName: "Alli",
    authorAvatar: "avatar:beam:alli",
    content: "",
    botTrigger: makeTriggerRequestPayload(isWebhook ? "webhook" : "im", approved),
    createdAt: "2026-12-18T02:10:06.000Z",
    seq: 802,
    grouped: false,
  }
  return [
    chatMsg(`${kind}-dm-gus`, "gus", isWebhook ? "Watch GitHub PRs and Sentry alerts for this repo." : "Connect my Telegram and Slack so I can message you on the go.", 801),
    triggerCardMsg,
    chatMsg(`${kind}-dm-alli`, "alli", isWebhook ? "All set — GitHub and Sentry triggers are live." : "Connected — you can message me from Telegram and Slack now.", 803),
  ]
}

type Tier1SceneProps = {
  snapshot: SceneSnapshot
  dm: DM
  composer: ReactNode
}

function AgentSetupDmView({
  snapshot,
  dm,
  messages,
  composer,
}: {
  snapshot: SceneSnapshot
  dm: DM
  messages: readonly RenderMsg[]
  composer: ReactNode
}) {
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
  snapshot,
  dm,
  composer,
  renderSheet,
  sceneKind,
  category,
  expandedId,
}: Tier1SceneProps & {
  renderSheet: (label: string, open: boolean, children: ReactNode) => ReactNode
  sceneKind: "automation" | "chat-apps"
  category: "webhook" | "im"
  expandedId: string
}) {
  const fixtures = useMemo(() => buildTriggerSceneFixtures(), [])
  const verifyAct = snapshot.beat >= 4
  const approved = snapshot.beat >= 2
  const dmMessages = useMemo(() => buildAgentSetupDmMessages(sceneKind, approved), [sceneKind, approved])

  return (
    <>
      <div className={`${styles.stateStack} min-h-0 flex-1`}>
        <div
          data-visible={!verifyAct}
          className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}
        >
          <AgentSetupDmView snapshot={snapshot} dm={dm} messages={dmMessages} composer={composer} />
        </div>
        <div
          data-visible={verifyAct}
          className={`${styles.stateLayer} flex min-w-0 flex-col gap-6 overflow-hidden p-6`}
        >
          <header className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="font-heading text-xl font-medium leading-tight tracking-tight text-foreground">
                My Bots
              </div>
              <BotActiveSummary
                onViewPlan={NOOP}
                summary={{ isFounder: true, plan: { id: "founder", displayName: "Founder" }, limit: 10, ownedCount: 2, activeCount: 2 }}
                isFounder
              />
            </div>
          </header>
          <Tabs value="manage" className="gap-5">
            <TabsList aria-label="My Bots sections" className="h-auto w-fit shrink-0 scrollbar-none">
              <TabsTrigger value="manage" className="min-h-9 px-4">
                <Bot aria-hidden="true" className="size-4" />
                Manage
              </TabsTrigger>
              <TabsTrigger value="usage" className="min-h-9 px-4">
                <BarChart3 aria-hidden="true" className="size-4" />
                Usage
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Monitor className="size-3.5" aria-hidden="true" />
              <span>Gus’s MacBook</span>
              <span className="inline-block size-1.5 rounded-full bg-status-online" aria-hidden="true" />
            </div>
            {TRIGGER_SCENE_BOTS.map((bot) => (
              <BotCardView key={bot.id} bot={bot} online statusKnown statusLabel="Online" />
            ))}
          </div>
        </div>
      </div>

      {renderSheet(
        "Triggers",
        verifyAct,
        <>
          <SheetHeader>
            <div className="font-heading text-lg leading-tight font-semibold tracking-tight">
              Triggers
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
              <AgentAvatar name="Alli" avatarUrl="avatar:beam:alli" seed="alli" size={24} />
              <span className="min-w-0 truncate">Alli</span>
            </div>
          </SheetHeader>
          <SheetBody className="flex flex-col gap-5">
            <div className="flex flex-col gap-5">
              <BotTriggersListPanel
                botName="Alli"
                activeTab={category}
                onTabChange={NOOP}
                imTriggers={fixtures.imTriggers}
                webhookTriggers={fixtures.webhookTriggers}
                expandedDeliveriesId={expandedId}
                onOpenCreate={NOOP}
                renderHistory={(webhook) => (
                  <BotTriggerHistoryList
                    webhook={webhook}
                    deliveries={fixtures.deliveriesById[webhook.id] ?? []}
                  />
                )}
              />
            </div>
          </SheetBody>
        </>,
      )}
    </>
  )
}

export function AutomationScene(
  props: Tier1SceneProps & { renderSheet: (label: string, open: boolean, children: ReactNode) => ReactNode },
) {
  return <BotTriggersScene {...props} sceneKind="automation" category="webhook" expandedId="wh-demo-ci" />
}

export function ChatAppsScene(
  props: Tier1SceneProps & { renderSheet: (label: string, open: boolean, children: ReactNode) => ReactNode },
) {
  return <BotTriggersScene {...props} sceneKind="chat-apps" category="im" expandedId="im-demo-tg" />
}

export function SchedulesScene({ snapshot, dm, composer }: Tier1SceneProps) {
  const fixtures = useMemo(() => buildLandingScheduleFixtures(), [])
  const dmMessages = useMemo(() => buildAgentSetupDmMessages("schedules", false), [])
  const verifyAct = snapshot.beat >= 3

  const headingParts = useMemo(
    () => formatMonthHeadingParts([fixtures.anchorDate, addLocalDays(fixtures.anchorDate, 6)], fixtures.anchorDate),
    [fixtures.anchorDate],
  )
  return (
    <div className={`${styles.stateStack} min-h-0 flex-1`}>
      <div
        data-visible={!verifyAct}
        className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}
      >
        <AgentSetupDmView snapshot={snapshot} dm={dm} messages={dmMessages} composer={composer} />
      </div>
      <div
        data-visible={verifyAct}
        className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}
      >
        <section
          data-alook="schedule-workspace"
          data-testid={tid.schedulePage}
          className="@container flex min-h-0 flex-1 flex-col bg-background"
        >
          <header className="relative shrink-0 border-b border-border/55 bg-background px-6 py-3">
            <div className="flex items-center justify-between gap-4">
              <div className="flex flex-col items-start gap-0.5">
                <div className="inline-flex items-center gap-1.5">
                  <span className="truncate text-xl leading-tight font-semibold tracking-tight text-foreground">
                    <span>{headingParts.month}</span>{" "}
                    <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
                      {headingParts.year}
                    </span>
                  </span>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-xs leading-none tabular-nums text-muted-foreground">
                  <span>{headingParts.rangeShort}</span>
                  <span aria-hidden="true" className="text-border">·</span>
                  <span>{fixtures.occurrences.length} tasks</span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex h-8 items-center rounded-lg border border-border/70 bg-background px-3 text-xs font-medium text-foreground shadow-xs">
                  Today
                </span>
                <div className="inline-flex items-center rounded-lg border border-border/60 bg-muted/45 p-0.5 text-xs font-medium">
                  <span className="rounded-md bg-background px-2.5 py-1 text-foreground shadow-xs">Agenda</span>
                  <span className="px-2.5 py-1 text-muted-foreground">Week</span>
                </div>
              </div>
            </div>
          </header>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ScheduleAgendaView
              occurrences={fixtures.occurrences}
              selectedOccurrenceKey={null}
              onSelectOccurrence={NOOP}
            />
          </div>
        </section>
      </div>
    </div>
  )
}
