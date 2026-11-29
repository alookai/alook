"use client"

import type { CSSProperties } from "react"
import { DM_SERVER, parseNameAndTag, parseRef } from "@alook/shared"
import {
  Check,
  RefreshCw,
  TriangleAlertIcon,
} from "@/components/icons/lucide"
import { ChannelPill } from "@/components/community/messages/inline-marks"
import { tagHue } from "@/lib/community/tag-color"
import { cn } from "@/lib/utils"
import type {
  ScheduleOccurrenceItem,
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

export function resolveOccurrenceAck(occurrence: ScheduleOccurrenceItem): {
  ackResult: string | null
  ackedAt: string | null
  isFromThisOccurrence: boolean
} {
  const { event } = occurrence
  if (occurrence.ackResult || occurrence.ackedAt) {
    return {
      ackResult: occurrence.ackResult ?? null,
      ackedAt: occurrence.ackedAt ?? null,
      isFromThisOccurrence: true,
    }
  }
  const last = event.lastExecution
  const matchesOccurrence = Boolean(
    last
    && (
      (last.scheduledAt && last.scheduledAt === occurrence.startAt)
      || (!event.recurrence.recurring && occurrence.runStatus === "completed")
    ),
  )
  if (matchesOccurrence && last) {
    return {
      ackResult: last.ackResult ?? null,
      ackedAt: last.ackedAt ?? null,
      isFromThisOccurrence: true,
    }
  }
  return { ackResult: null, ackedAt: null, isFromThisOccurrence: false }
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

export function ScheduleStatusDot({
  status,
  degraded,
  size = "md",
  className,
}: {
  status?: ScheduleOccurrenceRunStatus | null
  degraded?: boolean
  size?: "sm" | "md"
  className?: string
}) {
  const toneClass = degraded || status === "blocked_access"
    ? "bg-warning"
    : status === "completed"
      ? "bg-approval-pass"
      : status === "pending"
        ? "bg-warning"
        : "bg-primary"

  return (
    <span
      aria-hidden
      className={cn(
        "shrink-0 rounded-full",
        size === "sm" ? "size-1.5" : "size-2",
        toneClass,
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
      <span>{compact ? "Source lost" : "Source unavailable"}</span>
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
          <span>Dispatched</span>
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
          <span>Access blocked</span>
        </span>
      )
  }
}

function parseSourceRefPillParts(ref: string | null | undefined): {
  serverPrefix?: string
  label: string
  seqSuffix?: number
  showIcon: boolean
} {
  if (!ref) {
    return { label: "Bound message", showIcon: true }
  }
  try {
    const parsed = parseRef(ref)
    if (parsed.server === DM_SERVER) {
      const peer = parseNameAndTag(parsed.channel)
      return {
        serverPrefix: "DM",
        label: peer ? `@${peer.name}` : parsed.channel,
        seqSuffix: parsed.seq,
        showIcon: false,
      }
    }
    const serverHandle = parseNameAndTag(parsed.server)
    const serverPrefix = serverHandle?.name ?? parsed.server
    if (parsed.threadRootSeq !== undefined) {
      if (parsed.seq !== undefined) {
        return {
          serverPrefix,
          label: `${parsed.channel} / #${parsed.threadRootSeq}`,
          seqSuffix: parsed.seq,
          showIcon: true,
        }
      }
      return {
        serverPrefix,
        label: parsed.channel,
        seqSuffix: parsed.threadRootSeq,
        showIcon: true,
      }
    }
    return {
      serverPrefix,
      label: parsed.channel,
      seqSuffix: parsed.seq,
      showIcon: true,
    }
  } catch {
    return { label: ref, showIcon: true }
  }
}

export function ScheduleSourceRefPill({
  source,
  testId,
}: {
  source: ScheduleSourceMessage
  testId?: string
}) {
  if (!source.accessible) return null
  const parts = parseSourceRefPillParts(source.channelLabel)
  return (
    <ChannelPill
      state="ready"
      showIcon={parts.showIcon}
      serverPrefix={parts.serverPrefix}
      seqSuffix={parts.seqSuffix}
      testId={testId}
    >
      {parts.label}
    </ChannelPill>
  )
}
