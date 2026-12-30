"use client"

import { community_bots_tasks_running } from "#paraglide/messages/community_bots_tasks_running"
import { community_schedule_recurrence_one_time } from "#paraglide/messages/community_schedule_recurrence_one_time"
import {
  community_schedule_source_cannot_post_badge,
} from "#paraglide/messages/community_schedule_source_cannot_post_badge"
import { community_schedule_source_deleted_badge } from "#paraglide/messages/community_schedule_source_deleted_badge"
import {
  community_schedule_source_deleted_compact,
} from "#paraglide/messages/community_schedule_source_deleted_compact"
import { community_schedule_source_lost_badge } from "#paraglide/messages/community_schedule_source_lost_badge"
import { community_schedule_source_lost_compact } from "#paraglide/messages/community_schedule_source_lost_compact"
import { community_schedule_source_private_badge } from "#paraglide/messages/community_schedule_source_private_badge"
import { community_schedule_status_completed } from "#paraglide/messages/community_schedule_status_completed"
import { community_schedule_status_pending } from "#paraglide/messages/community_schedule_status_pending"
import type { CSSProperties } from "react"
import { assertNever } from "@alook/shared"
import { parseDisplayRefParts } from "@/lib/community/messages/channel-ref"
import {
  Check,
  Lock,
  RefreshCw,
  TriangleAlertIcon,
} from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { ChannelPill } from "@/components/community/messages/markdown/inline-marks"
import { resolveScheduleSourceKind } from "@/lib/community/bots/schedule"
import { tagHue } from "@/lib/community/channels/tag-color"
import { cn } from "@/lib/utils"
import type {
  ScheduleOccurrenceRunStatus,
  ScheduleRecurrenceSummary,
  ScheduleSourceMessageView,
} from "./schedule-types"

const SCHEDULE_BADGE_CLASS = "py-0.5 text-[0.6875rem] leading-snug"

function scheduleBotHue(actorId: string): number {
  return tagHue(actorId)
}

export function ScheduleBotDot({
  actorId,
  size = "md",
  className,
}: {
  actorId: string
  size?: "sm" | "md"
  className?: string
}) {
  const hue = scheduleBotHue(actorId)
  return (
    <span
      aria-hidden
      data-schedule-bot-dot=""
      data-schedule-bot-hue={String(hue)}
      style={{
        "--schedule-bot-hue": hue,
        backgroundColor: "oklch(var(--forum-tag-text-l, 0.46) var(--forum-tag-text-c, 0.13) var(--schedule-bot-hue, 250))",
      } as CSSProperties}
      className={cn(
        "shrink-0 rounded-full",
        size === "sm" ? "size-1.5" : "size-2",
        className,
      )}
    />
  )
}

export function ScheduleRecurrenceBadge({
  recurrence,
  compact = false,
}: {
  recurrence: ScheduleRecurrenceSummary
  compact?: boolean
}) {
  if (!recurrence.recurring) {
    if (compact) return null
    return (
      <Badge variant="secondary" className={cn(SCHEDULE_BADGE_CLASS, "bg-muted text-muted-foreground")}>
        {community_schedule_recurrence_one_time()}
      </Badge>
    )
  }
  return (
    <Badge variant="secondary" className={cn(SCHEDULE_BADGE_CLASS, "bg-muted text-foreground/85")}>
      <RefreshCw className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate">{recurrence.label}</span>
    </Badge>
  )
}

export function SchedulePrivateChatPill({ className }: { className?: string }) {
  return (
    <span
      data-slot="schedule-private-chat-pill"
      className={cn(
        "inline-flex items-center gap-1 rounded-lg bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground",
        className,
      )}
    >
      <Lock className="size-3 shrink-0" aria-hidden />
      <span>{community_schedule_source_private_badge()}</span>
    </span>
  )
}

export function ScheduleSourceStatusBadge({
  source,
  compact = false,
}: {
  source: ScheduleSourceMessageView
  compact?: boolean
}) {
  const kind = resolveScheduleSourceKind(source)
  let label: string | null = null
  switch (kind) {
    case "accessible":
    case "private_active":
      return null
    case "lost_access":
      label = compact
        ? community_schedule_source_lost_compact()
        : community_schedule_source_lost_badge()
      break
    case "cannot_post":
      label = community_schedule_source_cannot_post_badge()
      break
    case "message_deleted":
      label = compact
        ? community_schedule_source_deleted_compact()
        : community_schedule_source_deleted_badge()
      break
    default:
      return assertNever(kind, "ScheduleSourceKind")
  }
  return (
    <Badge
      variant="ghost"
      className={cn(
        SCHEDULE_BADGE_CLASS,
        "bg-warning/15 text-warning hover:bg-warning/15 hover:text-warning",
      )}
    >
      <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
      <span>{label}</span>
    </Badge>
  )
}

export function ScheduleRunStatusBadge({
  status,
  className,
}: {
  status?: ScheduleOccurrenceRunStatus | null
  className?: string
}) {
  if (!status || status === "scheduled") return null
  switch (status) {
    case "completed":
      return (
        <Badge variant="ghost" className={cn(SCHEDULE_BADGE_CLASS, "bg-approval-pass/12 text-approval-pass hover:bg-approval-pass/12 hover:text-approval-pass", className)}>
          <Check className="size-3 shrink-0" aria-hidden />
          <span>{community_schedule_status_completed()}</span>
        </Badge>
      )
    case "dispatched":
      return (
        <Badge
          variant="ghost"
          className={cn(
            SCHEDULE_BADGE_CLASS,
            "bg-primary/15 text-primary hover:bg-primary/15 hover:text-primary",
            className,
          )}
        >
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
          <span>{community_bots_tasks_running()}</span>
        </Badge>
      )
    case "pending":
      return (
        <Badge
          variant="ghost"
          className={cn(
            SCHEDULE_BADGE_CLASS,
            "bg-warning/15 text-warning hover:bg-warning/15 hover:text-warning",
            className,
          )}
        >
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          <span>{community_schedule_status_pending()}</span>
        </Badge>
      )
    case "blocked_access":
      return (
        <Badge
          variant="ghost"
          className={cn(
            SCHEDULE_BADGE_CLASS,
            "bg-warning/15 text-warning hover:bg-warning/15 hover:text-warning",
            className,
          )}
        >
          <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
          <span>{community_schedule_source_cannot_post_badge()}</span>
        </Badge>
      )
  }
}

export function ScheduleSourceRefPill({
  source,
  testId,
  onOpenSource,
}: {
  source: ScheduleSourceMessageView
  testId?: string
  onOpenSource?: (source: ScheduleSourceMessageView) => void
}) {
  if (!source.accessible) return null
  const parts = parseDisplayRefParts(source.channelLabel)
  const canNavigate = Boolean(onOpenSource && source.channelId)
  return (
    <ChannelPill
      state="ready"
      icon={parts.icon}
      showIcon={parts.showIcon}
      serverPrefix={parts.serverPrefix}
      seqSuffix={parts.seqSuffix}
      onClick={canNavigate ? () => onOpenSource?.(source) : undefined}
      testId={testId}
    >
      {parts.label}
    </ChannelPill>
  )
}
