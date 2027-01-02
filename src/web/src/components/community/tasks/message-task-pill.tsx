"use client"

import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import { community_bots_task_pill_aria } from "#paraglide/messages/community_bots_task_pill_aria"
import { community_bots_task_pill_aria_held } from "#paraglide/messages/community_bots_task_pill_aria_held"
import { community_bots_task_pill_aria_waiting } from "#paraglide/messages/community_bots_task_pill_aria_waiting"
import {
  community_bots_tasks_also_waiting_on_target,
} from "#paraglide/messages/community_bots_tasks_also_waiting_on_target"
import { community_bots_tasks_waiting_on_you } from "#paraglide/messages/community_bots_tasks_waiting_on_you"
import { ArrowUpRight } from "@/components/icons/lucide"
import { InlineMarkdown } from "@/components/community/messages/markdown/inline-marks"
import { isPrimaryUnmodifiedPointerDown } from "@/lib/analytics-foundation"
import { startTaskDetailOpen } from "@/lib/community/analytics/overlay-open-spans"
import {
  formatTaskBlockerLabel,
  formatTaskBlockerTooltip,
  formatTaskBotLabel,
  formatTaskHolderTooltip,
  formatTaskPlainText,
  formatTaskPreviewText,
  formatTaskTitle,
  partitionTaskBlockersForViewer,
  type BotTask,
} from "@/lib/community/models/bot-task"
import { cn } from "@/lib/utils"
import {
  BotAvatarStack,
  resolveTaskStatusLabel,
  TASK_STATUS_META,
  TaskStatusGlyph,
} from "./task-status-indicator"
import styles from "./message-task-pill.module.css"

type MessageTaskPillProps = {
  task: BotTask
  viewerUserId?: string | null
  onOpen?: (task: BotTask) => void
  hideSummary?: boolean
  className?: string
}

export function MessageTaskPill({
  task,
  viewerUserId,
  onOpen,
  hideSummary = false,
  className,
}: MessageTaskPillProps) {
  const meta = TASK_STATUS_META[task.status]
  const { isBlockedByViewer, otherNamed } = partitionTaskBlockersForViewer(task, viewerUserId)
  const statusLabel = resolveTaskStatusLabel(task.status, isBlockedByViewer)
  const rawNote = task.latestNote?.trim()
  const summary = rawNote ? formatTaskPreviewText(rawNote) : formatTaskTitle(task)
  const plainSummary = rawNote
    ? formatTaskPlainText(rawNote)
    : formatTaskPlainText(task.title, task.participants.map((p) => p.botName))
  const botLabel = formatTaskBotLabel(task.participants) || community_bots_privacy_bot_label()
  const otherLabel = formatTaskBlockerLabel(otherNamed)
  const blockedPillText = isBlockedByViewer
    ? (otherNamed.length > 0 ? `${statusLabel} +${otherNamed.length}` : statusLabel)
    : (otherLabel ? `${statusLabel} · ${otherLabel}` : statusLabel)
  const blockerTooltip = task.status === "blocked"
    ? (isBlockedByViewer
      ? (otherNamed.length > 0
        ? community_bots_tasks_also_waiting_on_target({
            target: otherNamed.map((b) => b.name.trim()).join(", "),
          })
        : community_bots_tasks_waiting_on_you())
      : formatTaskBlockerTooltip(otherNamed))
    : undefined
  const holderLabel = task.status === "hold" ? formatTaskBlockerLabel(task.holdBy) : ""
  const holderTooltip = task.status === "hold" ? formatTaskHolderTooltip(task.holdBy) : undefined
  const ariaLabel = otherLabel
    ? community_bots_task_pill_aria_waiting({
        bot: botLabel,
        status: statusLabel,
        actor: otherLabel,
        summary: plainSummary,
      })
    : holderLabel
      ? community_bots_task_pill_aria_held({
          bot: botLabel,
          status: statusLabel,
          actor: holderLabel,
          summary: plainSummary,
        })
      : community_bots_task_pill_aria({
          bot: botLabel,
          status: statusLabel,
          summary: plainSummary,
        })

  return (
    <div data-slot="message-task-pill-wrap" className={cn("@container -mt-0.5 flex w-full min-w-0 items-start", className)}>
      <button
        type="button"
        data-slot="message-task-pill"
        data-testid={`message-task-pill-${task.id}`}
        data-task-id={task.id}
        data-task-status={task.status}
        onPointerDown={(event) => {
          if (onOpen && isPrimaryUnmodifiedPointerDown(event)) {
            startTaskDetailOpen(task.messageId, { surface: "message_pill", pointerDown: true })
          }
        }}
        onClick={() => {
          if (!onOpen) return
          startTaskDetailOpen(task.messageId, { surface: "message_pill" })
          onOpen(task)
        }}
        aria-label={ariaLabel}
        title={hideSummary ? plainSummary : undefined}
        className={cn(styles.taskChip, "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none")}
      >
        <BotAvatarStack participants={task.participants} size={16} />
        <span className="shrink-0 whitespace-nowrap font-medium text-foreground">{botLabel}</span>
        {task.status === "blocked" ? (
          <span
            data-slot="message-task-blocked-pill"
            data-blocked-by-you={isBlockedByViewer ? "true" : undefined}
            title={blockerTooltip}
            className={styles.taskChipBlockedPill}
          >
            <TaskStatusGlyph status="blocked" size="sm" />
            <span className="min-w-0 truncate">{blockedPillText}</span>
          </span>
        ) : (
          <>
            <TaskStatusGlyph status={task.status} size="sm" />
            <span
              title={holderTooltip}
              className={cn(
                "shrink-0 whitespace-nowrap font-medium",
                holderLabel && [styles.taskChipHoldLabel, "truncate"],
                meta.toneClass,
              )}
            >
              {holderLabel ? `${statusLabel} · ${holderLabel}` : statusLabel}
            </span>
          </>
        )}
        {!hideSummary && (
          <>
            <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">·</span>
            <span className="min-w-0 truncate text-muted-foreground" title={plainSummary}>
              <InlineMarkdown text={summary} />
            </span>
          </>
        )}
        <ArrowUpRight isAnimated={false} aria-hidden="true" className={styles.taskChipArrow} />
      </button>
    </div>
  )
}
