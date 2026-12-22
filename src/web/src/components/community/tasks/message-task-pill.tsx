"use client"

import { ArrowUpRight } from "@/components/icons/lucide"
import type { BotTask } from "@/lib/community/models/bot-task"
import { cn } from "@/lib/utils"
import { BotAvatarStack, TASK_STATUS_META, TaskStatusGlyph } from "./task-status-indicator"
import styles from "./message-task-pill.module.css"

export function MessageTaskPill({ task, onOpen, className }: {
  task: BotTask; onOpen?: (task: BotTask) => void; className?: string
}) {
  const meta = TASK_STATUS_META[task.status]
  const summary = task.latestNote?.trim() || task.title
  const botLabel = task.participants.length <= 1 ? (task.participants[0]?.botName ?? "Bot") : `${task.participants[0]!.botName} +${task.participants.length - 1}`
  return (
    <div data-slot="message-task-pill-wrap" className={cn("-mt-0.5 flex w-full min-w-0 items-start", className)}>
      <button
        type="button" data-slot="message-task-pill" data-testid={`message-task-pill-${task.id}`} data-task-id={task.id} data-task-status={task.status}
        onClick={() => onOpen?.(task)} aria-label={`${botLabel} task: ${meta.label}. ${summary}`}
        className={cn(styles.taskChip, "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none")}
      >
        <BotAvatarStack participants={task.participants} size={16} />
        <span className="shrink-0 whitespace-nowrap font-medium text-foreground">{botLabel}</span>
        {task.status === "blocked" ? (
          <span className={styles.taskChipBlockedPill}>
            <TaskStatusGlyph status="blocked" size="sm" />
            <span>{meta.label}</span>
          </span>
        ) : (
          <>
            <TaskStatusGlyph status={task.status} size="sm" />
            <span className={cn("shrink-0 whitespace-nowrap font-medium", meta.toneClass)}>{meta.label}</span>
          </>
        )}
        <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">·</span>
        <span className="min-w-0 truncate text-muted-foreground" title={summary}>{summary}</span>
        <ArrowUpRight isAnimated={false} aria-hidden="true" className={styles.taskChipArrow} />
      </button>
    </div>
  )
}
