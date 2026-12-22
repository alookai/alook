"use client"

import { CircleAlert, CircleCheck, CircleDot } from "@/components/icons/lucide"
import { BotTaskSpinner } from "@/components/community/channels/dm/bot-task-spinner"
import { cn } from "@/lib/utils"
import type { BotTaskStatus } from "./task-types"

export const TASK_STATUS_META: Record<
  BotTaskStatus,
  {
    label: string
    toneClass: string
    badgeClass: string
  }
> = {
  needs_you: {
    label: "Needs you",
    toneClass: "text-(--warning)",
    badgeClass:
      "border-(--warning)/40 bg-(--warning)/12 text-(--warning)",
  },
  working: {
    label: "Working",
    toneClass: "text-(--status-online)",
    badgeClass:
      "border-(--status-online)/35 bg-(--status-online)/12 text-(--approval-pass)",
  },
  waiting: {
    label: "Waiting",
    toneClass: "text-muted-foreground",
    badgeClass:
      "border-border/80 bg-muted/70 text-muted-foreground",
  },
  done: {
    label: "Done",
    toneClass: "text-(--approval-pass)",
    badgeClass:
      "border-(--approval-pass)/35 bg-(--approval-pass)/12 text-(--approval-pass)",
  },
}

export function TaskStatusGlyph({
  status,
  size = "sm",
  className,
}: {
  status: BotTaskStatus
  size?: "sm" | "md"
  className?: string
}) {
  const iconSize = size === "sm" ? "size-3" : "size-3.5"

  if (status === "working") {
    return (
      <span
        aria-hidden="true"
        data-task-status-glyph="working"
        className={cn(iconSize, "inline-flex shrink-0 items-center justify-center", className)}
      >
        <BotTaskSpinner dataSlot="task-status-spinner" />
      </span>
    )
  }

  if (status === "needs_you") {
    return (
      <CircleAlert
        isAnimated={false}
        aria-hidden="true"
        data-task-status-glyph="needs_you"
        className={cn(iconSize, "shrink-0 text-(--warning)", className)}
      />
    )
  }

  if (status === "done") {
    return (
      <CircleCheck
        isAnimated={false}
        aria-hidden="true"
        data-task-status-glyph="done"
        className={cn(iconSize, "shrink-0 text-(--approval-pass)", className)}
      />
    )
  }

  return (
    <CircleDot
      isAnimated={false}
      aria-hidden="true"
      data-task-status-glyph="waiting"
      className={cn(iconSize, "shrink-0 text-muted-foreground/85", className)}
    />
  )
}

export function TaskStatusBadge({
  status,
  className,
}: {
  status: BotTaskStatus
  className?: string
}) {
  const meta = TASK_STATUS_META[status]
  return (
    <span
      data-slot="task-status-badge"
      data-task-status={status}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold leading-4.5",
        meta.badgeClass,
        className,
      )}
    >
      <TaskStatusGlyph status={status} size="sm" />
      <span>{meta.label}</span>
    </span>
  )
}
