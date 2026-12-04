"use client"

import type { CSSProperties } from "react"
import { parseDisplayRefParts } from "@/lib/community/channel-ref"
import {
  Check,
  RefreshCw,
  TriangleAlertIcon,
} from "@/components/icons/lucide"
import { ChannelPill } from "@/components/community/messages/inline-marks"
import { tagHue } from "@/lib/community/tag-color"
import { cn } from "@/lib/utils"
import type {
  ScheduleOccurrenceRunStatus,
  ScheduleRecurrenceSummary,
  ScheduleSourceMessage,
} from "./schedule-types"
import styles from "./schedule.module.css"

const PILL_BASE_CLASS =
  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap"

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
      style={{ "--schedule-bot-hue": hue } as CSSProperties}
      className={cn(
        "shrink-0 rounded-full",
        size === "sm" ? "size-1.5" : "size-2",
        styles.botDot,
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
      <span className={cn(PILL_BASE_CLASS, "bg-muted text-muted-foreground")}>
        One-time
      </span>
    )
  }
  return (
    <span className={cn(PILL_BASE_CLASS, "bg-muted text-foreground/85")}>
      <RefreshCw className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate">{recurrence.label}</span>
    </span>
  )
}

export function ScheduleSourceStatusBadge({
  source,
  runStatus,
  compact = false,
}: {
  source: ScheduleSourceMessage
  runStatus?: ScheduleOccurrenceRunStatus | null
  compact?: boolean
}) {
  if (source.accessible) return null
  if (runStatus === "blocked_access") return null
  return (
    <span className={cn(PILL_BASE_CLASS, "bg-warning/14 text-warning")}>
      <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
      <span>{compact ? "Chat lost" : "Chat unavailable"}</span>
    </span>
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
        <span className={cn(PILL_BASE_CLASS, "bg-approval-pass/12 text-approval-pass", className)}>
          <Check className="size-3 shrink-0" aria-hidden />
          <span>Completed</span>
        </span>
      )
    case "dispatched":
      return (
        <span className={cn(PILL_BASE_CLASS, "bg-primary/12 text-primary", className)}>
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
          <span>Running</span>
        </span>
      )
    case "pending":
      return (
        <span className={cn(PILL_BASE_CLASS, "bg-warning/14 text-warning", className)}>
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          <span>Pending</span>
        </span>
      )
    case "blocked_access":
      return (
        <span className={cn(PILL_BASE_CLASS, "bg-warning/14 text-warning", className)}>
          <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
          <span>Can&apos;t post</span>
        </span>
      )
  }
}

export function ScheduleSourceRefPill({
  source,
  testId,
  onOpenSource,
}: {
  source: ScheduleSourceMessage
  testId?: string
  onOpenSource?: (source: ScheduleSourceMessage) => void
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
