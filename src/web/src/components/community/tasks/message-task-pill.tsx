"use client"

import { ArrowUpRight } from "@/components/icons/lucide"
import { cn } from "@/lib/utils"
import { BotAvatarStack, TASK_STATUS_META, TaskStatusGlyph } from "./task-status-indicator"
import type { BotTask } from "./task-types"
import styles from "./tasks.module.css"

export function MessageTaskPill({
  task,
  active = false,
  onOpen,
  className,
}: {
  task: BotTask
  active?: boolean
  onOpen?: (task: BotTask) => void
  className?: string
}) {
  const meta = TASK_STATUS_META[task.status]
  const summary = task.latestNote?.trim() || task.title
  const botLabel = task.participants.length <= 1
    ? (task.participants[0]?.botName ?? "Bot")
    : `${task.participants[0]!.botName} +${task.participants.length - 1}`

  return (
    <button
      type="button"
      data-slot="message-task-pill"
      data-testid={`message-task-pill-${task.id}`}
      data-task-id={task.id}
      data-task-status={task.status}
      data-active={active ? "true" : undefined}
      onClick={() => onOpen?.(task)}
      aria-label={`${botLabel} task: ${meta.label}. ${summary}`}
      className={cn(
        styles.taskChip,
        "group/chip focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none before:absolute before:-inset-y-1.5 before:inset-x-0 before:content-[''] sm:before:hidden",
        active && "border-primary/50 bg-accent/70",
        className,
      )}
    >
      <span aria-hidden="true" className={styles.taskChipAccent} />
      <BotAvatarStack participants={task.participants} size={16} />
      <span className="shrink-0 whitespace-nowrap font-medium text-foreground">{botLabel}</span>
      <TaskStatusGlyph status={task.status} size="sm" />
      <span className={cn("shrink-0 whitespace-nowrap font-medium", meta.toneClass)}>{meta.label}</span>
      <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">·</span>
      <span className="min-w-0 truncate text-muted-foreground" title={summary}>{summary}</span>
      <ArrowUpRight
        isAnimated={false}
        aria-hidden="true"
        className="size-3 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover/chip:translate-x-0.5 group-hover/chip:-translate-y-0.5 group-hover/chip:text-foreground"
      />
    </button>
  )
}

export function MessageTaskPillStack({
  tasks,
  activeTaskId,
  onOpenTask,
  className,
}: {
  tasks: readonly BotTask[]
  activeTaskId?: string | null
  onOpenTask?: (task: BotTask) => void
  className?: string
}) {
  if (tasks.length === 0) return null
  return (
    <div data-slot="message-task-pill-stack" className={cn("mt-1.5 flex w-full min-w-0 flex-col items-start gap-1", className)}>
      {tasks.map((task) => (
        <MessageTaskPill key={task.id} task={task} active={activeTaskId === task.id} onOpen={onOpenTask} />
      ))}
    </div>
  )
}
