"use client"

import { common_action_done } from "#paraglide/messages/common_action_done"
import {
  community_bots_tasks_also_waiting_on_target,
} from "#paraglide/messages/community_bots_tasks_also_waiting_on_target"
import { community_bots_tasks_blocked } from "#paraglide/messages/community_bots_tasks_blocked"
import { community_bots_tasks_hold } from "#paraglide/messages/community_bots_tasks_hold"
import { community_bots_tasks_needs_you } from "#paraglide/messages/community_bots_tasks_needs_you"
import { community_bots_tasks_running } from "#paraglide/messages/community_bots_tasks_running"
import {
  community_bots_tasks_waiting_on_target,
} from "#paraglide/messages/community_bots_tasks_waiting_on_target"
import { CircleAlert, CircleCheck, Pause } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { BotTaskSpinner } from "@/components/community/channels/dm/bot-task-spinner"
import { avatarInitial } from "@/lib/community/media/avatar"
import {
  formatTaskBlockerLabel,
  formatTaskBlockerTooltip,
  isTaskBlockedByViewer,
  partitionTaskBlockersForViewer,
  type BotTaskBlocker,
  type BotTaskParticipant,
  type BotTaskStatus,
} from "@/lib/community/models/bot-task"
import { cn } from "@/lib/utils"
import styles from "./message-task-pill.module.css"

export const TASK_STATUS_META: Record<BotTaskStatus, { readonly label: string; readonly toneClass: string }> = {
  blocked: { get label() { return community_bots_tasks_blocked() }, toneClass: styles.taskGlyphBlocked },
  running: { get label() { return community_bots_tasks_running() }, toneClass: "text-(--status-online)" },
  hold: { get label() { return community_bots_tasks_hold() }, toneClass: styles.taskGlyphHold },
  done: { get label() { return common_action_done() }, toneClass: "text-muted-foreground" },
}

export const TASK_TIMELINE_BLOCKED_DOT_CLASS = styles.taskTimelineDotBlocked
export const TASK_RAIL_GLYPH_CLASS = styles.taskRailGlyph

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
    return <CircleAlert isAnimated={false} strokeWidth={2.25} aria-hidden="true" data-task-status-glyph="blocked" className={cn(iconSize, "shrink-0", styles.taskGlyphBlocked, className)} />
  }
  if (status === "hold") {
    return <Pause isAnimated={false} strokeWidth={2.25} aria-hidden="true" data-task-status-glyph="hold" className={cn(iconSize, "shrink-0", styles.taskGlyphHold, className)} />
  }
  return <CircleCheck isAnimated={false} aria-hidden="true" data-task-status-glyph="done" className={cn(iconSize, "shrink-0", styles.taskGlyphDone, className)} />
}

export function resolveTaskStatusLabel(status: BotTaskStatus, isBlockedByViewer = false): string {
  return status === "blocked" && isBlockedByViewer
    ? community_bots_tasks_needs_you()
    : TASK_STATUS_META[status].label
}

export function TaskStatusBadge({
  status,
  blockedBy,
  viewerUserId,
  className,
}: {
  status: BotTaskStatus
  blockedBy?: readonly BotTaskBlocker[]
  viewerUserId?: string | null
  className?: string
}) {
  const isBlockedByViewer = isTaskBlockedByViewer({ status, blockedBy }, viewerUserId)
  const label = resolveTaskStatusLabel(status, isBlockedByViewer)
  return (
    <span
      data-slot="task-status-badge"
      data-task-status={status}
      data-blocked-by-you={isBlockedByViewer ? "true" : undefined}
      className={cn(styles.taskStatusBadge, className)}
    >
      <TaskStatusGlyph status={status} size="sm" />
      <span>{label}</span>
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
      {extra > 0 && <span className="pl-1.5 text-xs font-medium tabular-nums text-muted-foreground">+{extra}</span>}
    </span>
  )
}

type BlockerAvatarStackProps = {
  blockers: readonly BotTaskBlocker[]
  size?: number
  max?: number
}

function BlockerAvatarStack({ blockers, size = 14, max = 2 }: BlockerAvatarStackProps) {
  const visible = blockers.slice(0, max)
  return (
    <span aria-hidden="true" className="inline-flex shrink-0 items-center -space-x-1">
      {visible.map((b) => (
        <span key={b.id} className="inline-flex rounded-full ring-1 ring-background">
          <Avatar label={b.avatar || avatarInitial(b.name)} seed={b.id} size={size} />
        </span>
      ))}
    </span>
  )
}

type TaskWaitingOnProps = {
  blockers: readonly BotTaskBlocker[] | undefined
  viewerUserId?: string | null
  dataSlot: string
  prefix?: string
  suffix?: string
  avatarSize?: number
  className?: string
  nameClassName?: string
}

export function TaskWaitingOn({
  blockers,
  viewerUserId,
  dataSlot,
  prefix,
  suffix,
  avatarSize = 14,
  className,
  nameClassName,
}: TaskWaitingOnProps) {
  const { isBlockedByViewer, otherNamed: namedBlockers } = partitionTaskBlockersForViewer(
    { status: "blocked", blockedBy: blockers },
    viewerUserId,
  )
  if (namedBlockers.length === 0) return null
  const useDefaultAffixes = prefix === undefined && suffix === undefined
  const defaultTemplate = useDefaultAffixes
    ? (isBlockedByViewer
      ? community_bots_tasks_also_waiting_on_target({ target: "\u0000" })
      : community_bots_tasks_waiting_on_target({ target: "\u0000" }))
    : ""
  const [defaultPrefixRaw = "", defaultSuffixRaw = ""] = useDefaultAffixes
    ? defaultTemplate.split("\u0000")
    : []
  const resolvedPrefix = useDefaultAffixes ? defaultPrefixRaw.trim() : prefix
  const resolvedSuffix = useDefaultAffixes ? (defaultSuffixRaw.trim() || undefined) : suffix
  const label = formatTaskBlockerLabel(namedBlockers)
  const tooltip = useDefaultAffixes
    ? (isBlockedByViewer
      ? community_bots_tasks_also_waiting_on_target({
          target: namedBlockers.map((b) => b.name.trim()).join(", "),
        })
      : formatTaskBlockerTooltip(namedBlockers))
    : resolvedSuffix
      ? `${resolvedPrefix ? `${resolvedPrefix} ` : ""}${label} ${resolvedSuffix}`.trim()
      : formatTaskBlockerTooltip(namedBlockers, resolvedPrefix)
  return (
    <span
      data-slot={dataSlot}
      title={tooltip}
      className={cn("inline-flex min-w-0 items-center gap-1.5", className)}
    >
      {resolvedPrefix ? <span className="shrink-0">{resolvedPrefix}</span> : null}
      <BlockerAvatarStack blockers={namedBlockers} size={avatarSize} max={2} />
      <span className={cn("min-w-0 truncate font-medium", nameClassName)}>{label}</span>
      {resolvedSuffix ? <span className="shrink-0">{resolvedSuffix}</span> : null}
    </span>
  )
}
