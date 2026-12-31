"use client"

import * as m from "#paraglide/messages"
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
  type BotTask,
} from "@/lib/community/models/bot-task"
import { cn } from "@/lib/utils"
import { BotAvatarStack, TASK_STATUS_META, TaskStatusGlyph } from "./task-status-indicator"
import styles from "./message-task-pill.module.css"

type MessageTaskPillProps = {
  task: BotTask
  onOpen?: (task: BotTask) => void
  hideSummary?: boolean
  className?: string
}

export function MessageTaskPill({ task, onOpen, hideSummary = false, className }: MessageTaskPillProps) {
  const meta = TASK_STATUS_META[task.status]
  const rawNote = task.latestNote?.trim()
  const summary = rawNote ? formatTaskPreviewText(rawNote) : formatTaskTitle(task)
  const plainSummary = rawNote
    ? formatTaskPlainText(rawNote)
    : formatTaskPlainText(task.title, task.participants.map((p) => p.botName))
  const botLabel = formatTaskBotLabel(task.participants) || m.community_bots_privacy_bot_label()
  const blockerLabel = task.status === "blocked" ? formatTaskBlockerLabel(task.blockedBy) : ""
  const blockerTooltip = task.status === "blocked" ? formatTaskBlockerTooltip(task.blockedBy) : undefined
  const holderLabel = task.status === "hold" ? formatTaskBlockerLabel(task.holdBy) : ""
  const holderTooltip = task.status === "hold" ? formatTaskHolderTooltip(task.holdBy) : undefined
  const ariaLabel = blockerLabel
    ? m.community_bots_task_pill_aria_waiting({
        bot: botLabel,
        status: meta.label,
        actor: blockerLabel,
        summary: plainSummary,
      })
    : holderLabel
      ? m.community_bots_task_pill_aria_held({
          bot: botLabel,
          status: meta.label,
          actor: holderLabel,
          summary: plainSummary,
        })
      : m.community_bots_task_pill_aria({
          bot: botLabel,
          status: meta.label,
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
            title={blockerTooltip}
            className={styles.taskChipBlockedPill}
          >
            <TaskStatusGlyph status="blocked" size="sm" />
            <span className="min-w-0 truncate">
              {blockerLabel ? `${meta.label} · ${blockerLabel}` : meta.label}
            </span>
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
              {holderLabel ? `${meta.label} · ${holderLabel}` : meta.label}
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
