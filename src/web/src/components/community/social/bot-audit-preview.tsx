"use client"

import { community_social_audit_running } from "#paraglide/messages/community_social_audit_running"
import {
  community_social_bot_audit_active_sr,
} from "#paraglide/messages/community_social_bot_audit_active_sr"
import {
  community_social_bot_audit_earlier_omitted_aria,
} from "#paraglide/messages/community_social_bot_audit_earlier_omitted_aria"
import { community_social_bot_audit_empty } from "#paraglide/messages/community_social_bot_audit_empty"
import { community_social_bot_audit_idle_sr } from "#paraglide/messages/community_social_bot_audit_idle_sr"
import { community_social_bot_audit_in_progress_aria } from "#paraglide/messages/community_social_bot_audit_in_progress_aria"
import { community_social_bot_audit_loading_aria } from "#paraglide/messages/community_social_bot_audit_loading_aria"
import { community_social_bot_audit_only_you } from "#paraglide/messages/community_social_bot_audit_only_you"
import { community_social_bot_audit_recent_activity } from "#paraglide/messages/community_social_bot_audit_recent_activity"
import { community_social_bot_audit_refresh_failed } from "#paraglide/messages/community_social_bot_audit_refresh_failed"
import { community_social_bot_audit_unavailable } from "#paraglide/messages/community_social_bot_audit_unavailable"
import "./bot-audit-preview.css"
import { useMountedClock } from "@/hooks/use-mounted-clock"

import { Activity, ChevronRight, Lock } from "@/components/icons/lucide";
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useEffect } from "react"
import { useBotAuditPreview } from "@/hooks/community/use-bot-audit-preview"
import { compareAuditEventsNewestFirst, type AuditEvent } from "@/lib/community/models/audit"
import {
  formatAuditPreviewTime,
  summarizeAuditEvent,
} from "@/lib/community/bots/audit-event-summary"
import { tid } from "@/lib/community/testids"

import { ThreeBodyIndicator } from "./three-body-indicator"

type BotAuditTone = "default" | "note"

const BOT_NOTE_ROW_CLASS = "grid min-h-5 shrink-0 grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-2 px-[2px] text-xs leading-5"
const BOT_NOTE_TIME_CLASS = "whitespace-nowrap font-mono text-2xs tabular-nums text-black"

export function BotAuditPreview({
  botId,
  active,
  onOpen,
}: {
  botId: string
  active: boolean
  onOpen: () => void
}) {
  const { events, isLoading, isError, isNotFound, hasData } = useBotAuditPreview(botId)

  if (isNotFound) return null

  const visibleEvents = [...events]
    .sort(compareAuditEventsNewestFirst)
    .slice(0, active ? 4 : 5)
    .reverse()

  return (
    <button
      type="button"
      data-slot="community-bot-audit-preview"
      data-testid={tid.botAuditPreview}
      data-active={active || undefined}
      onClick={onOpen}
      className={[
        "relative flex w-full shrink-0 flex-col overflow-hidden rounded-xl border bg-card text-left shadow-(--e1) transition-[border-color] duration-150",
        "after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:opacity-0 after:ring-2 after:ring-inset after:ring-ring/50 after:transition-opacity after:duration-150 after:content-[''] hover:after:opacity-100 active:after:ring-ring/70",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        active
          ? "bot-audit-active-heartbeat border-primary/35 before:pointer-events-none before:absolute before:inset-0 before:z-20 before:rounded-[inherit] before:ring-2 before:ring-inset before:ring-primary/60 before:content-['']"
          : "border-border",
      ].join(" ")}
    >
      <span className="sr-only">
        {active ? community_social_bot_audit_active_sr() : community_social_bot_audit_idle_sr()}{" "}
      </span>
      <div className="flex h-9 shrink-0 items-center gap-2 px-3">
        <Activity className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="shrink-0 text-xs font-medium text-foreground">{community_social_bot_audit_recent_activity()}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs text-muted-foreground">
          <Lock className="size-3" aria-hidden />
          {community_social_bot_audit_only_you()}
        </span>
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </div>
      <BotAuditTimeline
        events={visibleEvents}
        isLoading={isLoading}
        isError={isError}
        hasData={hasData}
        active={active}
      />
    </button>
  )
}

function BotAuditTimeline({
  events,
  isLoading,
  isError,
  hasData = events.length > 0,
  active,
  tone = "default",
  showEarlier = false,
}: {
  events: Array<Pick<AuditEvent, "id" | "kind" | "payload" | "createdAt">>
  isLoading: boolean
  isError: boolean
  hasData?: boolean
  active: boolean
  tone?: BotAuditTone
  showEarlier?: boolean
}) {
  return (
    <div className={tone === "note" ? "flex flex-col pt-1" : "flex flex-col py-1"}>
      {showEarlier && (
        <div
          data-testid={tid.botAuditPreviewEarlier}
          aria-label={community_social_bot_audit_earlier_omitted_aria()}
          className={tone === "note"
            ? "flex min-h-5 shrink-0 items-center px-0.5 text-left text-sm font-semibold leading-5 text-black"
            : "flex min-h-5 shrink-0 items-center px-3 text-left text-sm font-semibold leading-5 text-black"}
        >
          …
        </div>
      )}
      {isError && hasData && <PreviewStateRow label={community_social_bot_audit_refresh_failed()} tone={tone} />}
      {isLoading && !hasData ? (
        <PreviewSkeleton />
      ) : isError && !hasData ? (
        <PreviewStateRow label={community_social_bot_audit_unavailable()} tone={tone} />
      ) : events.length > 0 ? (
        events.map((event) => (
          <div
            key={event.id}
            data-testid={tid.botAuditPreviewRow(event.id)}
            className={tone === "note"
              ? BOT_NOTE_ROW_CLASS
              : "grid h-6 grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-2 px-3 text-xs"}
          >
            <time
              dateTime={event.createdAt}
              className={tone === "note"
                ? BOT_NOTE_TIME_CLASS
                : "font-mono text-2xs tabular-nums text-muted-foreground/70"}
            >
              {formatAuditPreviewTime(event.createdAt)}
            </time>
            <span className={tone === "note"
              ? "truncate font-mono text-xs leading-5 text-black"
              : "truncate text-muted-foreground"}
            >
              {summarizeAuditEvent(event)}
            </span>
          </div>
        ))
      ) : (
        <PreviewStateRow label={community_social_bot_audit_empty()} tone={tone} />
      )}
      {active && <BotAuditActiveRow latestEventAt={events.at(-1)?.createdAt} tone={tone} />}
    </div>
  )
}

export function BotAuditActiveRow({
  latestEventAt,
  tone = "default",
  showTime = true,
}: {
  latestEventAt?: string
  tone?: BotAuditTone
  showTime?: boolean
}) {
  const [nowMs, setNowMs] = useMountedClock()

  useEffect(() => {
    if (!showTime) return
    let timer: ReturnType<typeof globalThis.setTimeout>
    const scheduleNextMinute = () => {
      const delay = 60_000 - (Date.now() % 60_000)
      timer = globalThis.setTimeout(() => {
        setNowMs(Date.now())
        scheduleNextMinute()
      }, delay)
    }
    scheduleNextMinute()
    return () => globalThis.clearTimeout(timer)
  }, [setNowMs, showTime])

  const latestEventMs = latestEventAt ? Date.parse(latestEventAt) : Number.NaN
  const displayedAt = new Date(
    Number.isFinite(latestEventMs) ? Math.max(nowMs, latestEventMs) : nowMs,
  ).toISOString()

  return (
    <div
      data-testid={tid.botAuditPreviewActive}
      className={!showTime ? "flex min-w-0 items-center text-xs" : tone === "note"
        ? `${BOT_NOTE_ROW_CLASS} motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 motion-safe:duration-200 motion-reduce:animate-none`
        : "grid h-6 shrink-0 grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-2 px-3 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 motion-safe:duration-200 motion-reduce:animate-none"}
    >
      {showTime && <time
        dateTime={displayedAt}
        suppressHydrationWarning
        className={tone === "note"
          ? BOT_NOTE_TIME_CLASS
          : "font-mono text-2xs tabular-nums text-muted-foreground/70"}
      >
        {formatAuditPreviewTime(displayedAt)}
      </time>}
      <span
        className="flex items-center gap-1"
        role={!showTime ? "status" : undefined}
        aria-label={community_social_bot_audit_in_progress_aria()}
      >
        {showTime && (
          <span className={tone === "note" ? "mr-1 text-xs text-black" : "mr-1 text-xs text-primary/70"}>
            {community_social_audit_running()}
          </span>
        )}
        {!showTime ? <ThreeBodyIndicator /> : [0, 1, 2].map((index) => (
          <span
            key={index}
            aria-hidden
            className={tone === "note"
              ? "size-1.5 rounded-full bg-black motion-safe:animate-pulse motion-reduce:animate-none"
              : "size-1.5 rounded-full bg-primary motion-safe:animate-pulse motion-reduce:animate-none"}
            style={{ animationDelay: `${index * 160}ms` }}
          />
        ))}
      </span>
    </div>
  )
}

function PreviewSkeleton() {
  return (
    <SkeletonGroup
      className="flex min-h-0 flex-1 flex-col gap-1 px-3 py-1"
      aria-label={community_social_bot_audit_loading_aria()}
    >
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="flex h-5 items-center gap-2">
          <Skeleton className="h-2 w-10 rounded" />
          <Skeleton className="h-2 flex-1 rounded" />
        </div>
      ))}
    </SkeletonGroup>
  )
}

function PreviewStateRow({ label, tone }: { label: string; tone: BotAuditTone }) {
  return (
    <div className={tone === "note"
      ? "flex min-h-0 flex-1 items-center justify-center px-4 text-xs text-black"
      : "flex min-h-0 flex-1 items-center justify-center px-4 text-xs text-muted-foreground"}
    >
      {label}
    </div>
  )
}
