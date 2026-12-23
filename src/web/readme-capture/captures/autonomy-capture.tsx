"use client"

import { useState } from "react"
import {
  BotTriggerHistoryList,
  BotTriggersListPanel,
  type BotTriggerDeliveryDisplayItem,
  type BotTriggerDisplayItem,
} from "@/components/community/bots/bot-triggers-list-panel"
import { ScheduleAgendaView } from "@/components/community/schedule/schedule-agenda-view"
import { addLocalDays, formatMonthHeadingParts, startOfLocalDay } from "@/components/community/schedule/schedule-date"
import type { ScheduleActor, ScheduleOccurrenceItem } from "@/components/community/schedule/schedule-types"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { LANDING_HUMAN_AVATARS } from "@/components/home/landing-human-avatars"
import { LandingShellMotion } from "@/components/home/landing-shell-motion"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { NavigationServer } from "@/lib/community/models/navigation"
import type { DM } from "@/lib/community/models/people"

const ignore = () => {}

const AUTONOMY_SERVERS: NavigationServer[] = [
  { id: "au-studio", name: "Studio", initial: "S", active: true, unread: false, mentions: 0, isOwner: true, icon: null },
  { id: "au-home", name: "Home", initial: "H", active: false, unread: false, mentions: 0, isOwner: false, icon: null },
  { id: "au-alook", name: "Alook", initial: "A", active: false, unread: true, mentions: 2, isOwner: true, icon: null },
]

const AUTONOMY_DMS: DM[] = [
  { id: "au-dm-alli", userId: "au-alli", name: "Alli", discriminator: "6011", avatar: "avatar:beam:Alli", avatarVersion: 0, status: "online", preview: "Claude Code · Online" },
  { id: "au-dm-claudette", userId: "au-claudette", name: "Claudette", discriminator: "5211", avatar: "avatar:beam:Claudette", avatarVersion: 0, status: "online", preview: "Codex · Online" },
  { id: "au-dm-austina", userId: "au-austina", name: "Austina", discriminator: "3717", avatar: "avatar:beam:Austina", avatarVersion: 0, status: "online", preview: "Antigravity · Online" },
]

const SCHEDULE_ACTORS: readonly ScheduleActor[] = [
  { id: "alli", name: "Alli", kind: "bot", avatarUrl: "avatar:beam:Alli" },
  { id: "claudette", name: "Claudette", kind: "bot", avatarUrl: "avatar:beam:Claudette" },
]

function buildScheduleFixtures() {
  const today = startOfLocalDay(new Date())
  const slot = (day: Date, h: number, m: number) =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0).toISOString()
  const specs = [
    { id: "s1", dayOffset: 0, h: 7, m: 30, actor: 0, title: "Overnight PR & mobile QA summary", desc: "Audit merged pull requests and summarize visual regressions before standup.", channel: "#release-room", label: "Weekdays", ruleText: "Mon-Fri", ackMin: 4, ackResult: "Reviewed 4 merged PRs, checked 390px mobile layout, and posted the summary in #release-room." },
    { id: "s2", dayOffset: 0, h: 9, m: 0, actor: 1, title: "Daily customer feedback digest", desc: "Group incoming support threads and highlight top user requests.", channel: "#customer-notes", label: "Daily", ruleText: "Every day", ackMin: 2, ackResult: "Grouped 12 new customer notes into 3 themes and flagged 1 onboarding question." },
    { id: "s3", dayOffset: 1, h: 10, m: 0, actor: 0, title: "Weekly release readiness check", desc: "Verify open blockers, changelog highlights, and desktop installer builds.", channel: "#general", label: "Weekly", ruleText: "Every week" },
  ]
  const occurrences: ScheduleOccurrenceItem[] = specs.map((s) => {
    const day = addLocalDays(today, s.dayOffset)
    const startAt = slot(day, s.h, s.m)
    const runStatus = s.ackResult ? ("completed" as const) : ("pending" as const)
    return {
      occurrenceKey: s.id,
      eventId: s.id,
      startAt,
      endAt: slot(day, s.h, s.m + 45),
      runStatus,
      ...(s.ackResult ? { ackedAt: slot(day, s.h, s.m + (s.ackMin ?? 0)), ackResult: s.ackResult } : {}),
      event: {
        id: s.id,
        title: s.title,
        description: s.desc,
        creator: SCHEDULE_ACTORS[s.actor],
        startAt,
        durationMinutes: 45,
        timeZone: "UTC",
        recurrence: { recurring: true, label: s.label, ruleText: s.ruleText },
        sourceMessage: { messageId: `${s.id}-src`, accessible: true, status: "active", channelLabel: s.channel },
        lastExecution: { status: runStatus },
      },
    }
  })
  return { anchorDate: today, occurrences }
}

function buildTriggerFixtures() {
  const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
  const base = {
    transport: "cloud_webhook" as const,
    connectionStatus: "connected" as const,
    enabled: true,
    allowedSenders: [] as string[],
    requireMentionInGroups: true,
    machineName: "Gus’s MacBook Pro",
  }
  const imTriggers: BotTriggerDisplayItem[] = [
    { ...base, id: "im-slack", name: "Slack", provider: "slack", category: "im", allowedSenders: ["U01GUS"], lastTriggeredAt: minsAgo(3) },
    { ...base, id: "im-tg", name: "Telegram", provider: "telegram", category: "im", allowedSenders: ["123456"], botUsername: "alli_alook_bot", lastTriggeredAt: minsAgo(11) },
  ]
  const webhookTriggers: BotTriggerDisplayItem[] = [
    { ...base, id: "wh-ci", name: "alook CI", provider: "github", category: "webhook", lastTriggeredAt: minsAgo(4) },
  ]
  const deliveriesById: Record<string, BotTriggerDeliveryDisplayItem[]> = {
    "wh-ci": [{ id: "d1", status: "dispatched", direction: "inbound", eventType: "workflow_run.completed", summary: "alookai/alook: CI failed on #2562. Alli opened fix.", createdAt: minsAgo(4) }],
  }
  return { imTriggers, webhookTriggers, deliveriesById }
}

export function AutonomyCapture() {
  const [sched] = useState(() => buildScheduleFixtures())
  const [trigs] = useState(() => buildTriggerFixtures())
  const headingParts = formatMonthHeadingParts([sched.anchorDate, addLocalDays(sched.anchorDate, 6)], sched.anchorDate)

  return (
    <>
      <section id="capture-autonomy" className="feature-canvas autonomy-canvas capture-static">
        <div className="tn-window autonomy-window">
          <CommunityPreviewNavigation value={true}>
            <LandingShellMotion
              scene="schedules"
              beat={4}
              previewServers={AUTONOMY_SERVERS}
              dms={AUTONOMY_DMS}
              userAvatar={LANDING_HUMAN_AVATARS.gus}
            >
              <section className="@container flex min-h-0 flex-1 flex-col bg-background">
                <header className="relative shrink-0 border-b border-border/55 bg-background px-6 py-3">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex flex-col items-start gap-0.5">
                      <span className="truncate text-xl leading-tight font-semibold tracking-tight text-foreground">
                        {headingParts.month} <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{headingParts.year}</span>
                      </span>
                      <div className="flex items-center gap-1.5 font-mono text-xs leading-none tabular-nums text-muted-foreground">
                        <span>{headingParts.rangeShort}</span>
                        <span aria-hidden="true" className="text-border">·</span>
                        <span>3 tasks</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button type="button" variant="outline" size="sm" className="h-8 text-xs">Today</Button>
                      <Tabs value="agenda" className="shrink-0">
                        <TabsList aria-label="Schedule view">
                          <TabsTrigger value="agenda">Agenda</TabsTrigger>
                          <TabsTrigger value="week">Week</TabsTrigger>
                        </TabsList>
                      </Tabs>
                    </div>
                  </div>
                </header>
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <ScheduleAgendaView occurrences={sched.occurrences} selectedOccurrenceKey={null} onSelectOccurrence={ignore} />
                </div>
              </section>
            </LandingShellMotion>
          </CommunityPreviewNavigation>
        </div>

        <div className="tn-sticker autonomy-trigger-card">
          <div className="autonomy-scale">
            <BotTriggersListPanel
              botName="Alli"
              activeTab="webhook"
              imTriggers={trigs.imTriggers}
              webhookTriggers={trigs.webhookTriggers}
              expandedDeliveriesId="wh-ci"
              renderHistory={(w) => <BotTriggerHistoryList webhook={w} deliveries={trigs.deliveriesById[w.id] ?? []} />}
            />
          </div>
        </div>
      </section>

      <style jsx global>{`
        .autonomy-window {
          position: absolute;
          top: 28px;
          left: 32px;
          width: 1180px;
          height: 616px;
        }

        .autonomy-window [data-testid="landing-motion-stage"] {
          width: 1180px;
          height: 616px;
          aspect-ratio: auto;
        }

        .autonomy-window [data-testid="landing-motion-stage"] > div {
          width: 1080px !important;
          height: 564px !important;
          transform: scale(1.0926) !important;
          transform-origin: top left !important;
        }

        .autonomy-window [data-testid="landing-motion-stage"] > div > div {
          width: 1080px !important;
          height: 564px !important;
        }

        .autonomy-trigger-card {
          position: absolute;
          z-index: 4;
          right: 26px;
          bottom: 20px;
          width: 460px;
          padding: 14px 16px;
          transform: rotate(-1.1deg);
        }

        .autonomy-scale {
          zoom: 0.86;
        }
      `}</style>
    </>
  )
}
