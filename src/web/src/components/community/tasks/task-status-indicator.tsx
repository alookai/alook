"use client"

import { CircleAlert, CircleCheck } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { BotTaskSpinner } from "@/components/community/channels/dm/bot-task-spinner"
import { avatarInitial } from "@/lib/community/media/avatar"
import { cn } from "@/lib/utils"
import type { BotTaskParticipant, BotTaskStatus } from "./task-types"

export const TASK_STATUS_META: Record<BotTaskStatus, { label: string; toneClass: string; badgeClass: string }> = {
  blocked: {
    label: "Blocked",
    toneClass: "text-(--warning)",
    badgeClass: "border-(--warning)/40 bg-(--warning)/12 text-(--warning)",
  },
  running: {
    label: "Running",
    toneClass: "text-(--status-online)",
    badgeClass: "border-(--status-online)/35 bg-(--status-online)/12 text-(--approval-pass)",
  },
  done: {
    label: "Done",
    toneClass: "text-(--approval-pass)",
    badgeClass: "border-(--approval-pass)/35 bg-(--approval-pass)/12 text-(--approval-pass)",
  },
}

export function TaskStatusGlyph({ status, size = "sm", className }: { status: BotTaskStatus; size?: "sm" | "md"; className?: string }) {
  const iconSize = size === "sm" ? "size-3" : "size-3.5"
  if (status === "running") {
    return (
      <span aria-hidden="true" data-task-status-glyph="running" className={cn(iconSize, "inline-flex shrink-0 items-center justify-center", className)}>
        <BotTaskSpinner dataSlot="task-status-spinner" />
      </span>
    )
  }
  if (status === "blocked") {
    return <CircleAlert isAnimated={false} aria-hidden="true" data-task-status-glyph="blocked" className={cn(iconSize, "shrink-0 text-(--warning)", className)} />
  }
  return <CircleCheck isAnimated={false} aria-hidden="true" data-task-status-glyph="done" className={cn(iconSize, "shrink-0 text-(--approval-pass)", className)} />
}

export function TaskStatusBadge({ status, className }: { status: BotTaskStatus; className?: string }) {
  const meta = TASK_STATUS_META[status]
  return (
    <span
      data-slot="task-status-badge"
      data-task-status={status}
      className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold leading-4.5", meta.badgeClass, className)}
    >
      <TaskStatusGlyph status={status} size="sm" />
      <span>{meta.label}</span>
    </span>
  )
}

export function BotAvatarStack({ participants, size = 14, max = 3 }: { participants: readonly BotTaskParticipant[]; size?: number; max?: number }) {
  const visible = participants.slice(0, max)
  const extra = participants.length - visible.length
  return (
    <span aria-hidden="true" className="inline-flex shrink-0 items-center -space-x-1">
      {visible.map((p) => (
        <span key={p.botId} className="inline-flex rounded-full ring-1 ring-background">
          <Avatar label={p.botAvatar || avatarInitial(p.botName)} seed={p.botId} size={size} />
        </span>
      ))}
      {extra > 0 && (
        <span className="pl-1.5 text-xs font-medium tabular-nums text-muted-foreground">+{extra}</span>
      )}
    </span>
  )
}
