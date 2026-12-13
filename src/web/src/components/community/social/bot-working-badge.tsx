"use client"

import type { BotCloneSummary } from "@alook/shared"
import { ChevronRight } from "@/components/icons/lucide"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useBotWorkingBadgeState } from "@/hooks/community/use-bot-clones"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { BotParallelTasksList } from "./bot-parallel-tasks-list"

export type BotWorkingBadgeViewProps = {
  botId: string
  authorName: string
  isWorking: boolean
  statusLabel?: string
  tasks: readonly BotCloneSummary[]
  ownedByViewer: boolean
  nowMs?: number
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  className?: string
}

export function BotWorkingBadgeView({
  botId,
  authorName,
  isWorking,
  statusLabel = "Working",
  tasks,
  ownedByViewer,
  nowMs,
  side = "bottom",
  align = "start",
  className,
}: BotWorkingBadgeViewProps) {
  if (!isWorking) return null

  const label = statusLabel.trim() || "Working"
  const activeTaskCount = ownedByViewer
    ? tasks.reduce((count, task) => (task.status === "working" ? count + 1 : count), 0)
    : 0
  const interactive = ownedByViewer && activeTaskCount > 0

  const badgeClasses = cn(
    "inline-flex h-5 max-w-full shrink-0 self-center items-center gap-1 rounded-full bg-transparent text-xs font-medium leading-none whitespace-nowrap text-muted-foreground select-none",
    interactive
      ? "cursor-pointer px-1.5 transition-colors duration-120 hover:bg-accent/70 hover:text-foreground active:bg-accent/90 data-popup-open:bg-accent/80 data-popup-open:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      : "px-0.5",
    className,
  )

  const led = (
    <span
      data-slot="bot-working-badge-led"
      aria-hidden="true"
      className="inline-block size-1.5 shrink-0 rounded-full bg-status-online"
    />
  )

  if (!interactive) {
    return (
      <span
        data-slot="bot-working-badge"
        data-interactive="false"
        data-testid={tid.botWorkingHeaderBadge(botId)}
        aria-label={`${authorName}: ${label}`}
        className={badgeClasses}
      >
        {led}
        <span className="max-w-36 truncate">{label}</span>
      </span>
    )
  }

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-slot="bot-working-badge"
            data-interactive="true"
            data-testid={tid.botWorkingHeaderBadge(botId)}
            aria-label={`${authorName}: ${label} · ${activeTaskCount} parallel ${activeTaskCount === 1 ? "task" : "tasks"}`}
            className={badgeClasses}
            onPointerDown={(event) => { event.stopPropagation() }}
            onClick={(event) => { event.stopPropagation() }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.stopPropagation()
              }
            }}
          />
        }
      >
        {led}
        <span className="max-w-32 truncate">{label}</span>
        <span aria-hidden="true" className="shrink-0 font-normal opacity-45">·</span>
        <span className="shrink-0 font-mono text-xs font-semibold text-foreground/85 tabular-nums">{activeTaskCount}</span>
        <ChevronRight className="size-3 shrink-0 opacity-55" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        data-testid={tid.botWorkingPopover(botId)}
        className="flex max-h-80 w-80 flex-col overflow-hidden rounded-xl border border-border bg-popover p-0 text-popover-foreground shadow-lg"
        onClick={(event) => { event.stopPropagation() }}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-muted/35 px-3 py-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              data-slot="bot-working-badge-led"
              aria-hidden="true"
              className="inline-block size-1.5 shrink-0 rounded-full bg-status-online"
            />
            <span className="truncate font-heading text-xs font-semibold text-foreground">
              Parallel tasks
            </span>
          </div>
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            {activeTaskCount} active
          </span>
        </header>
        <BotParallelTasksList
          tasks={tasks}
          nowMs={nowMs}
          compact
          viewportClassName="max-h-64"
        />
      </PopoverContent>
    </Popover>
  )
}

export function BotWorkingBadge({
  userId,
  authorName,
  viewerUserId,
  side,
  align,
  className,
}: {
  userId: string | null | undefined
  authorName: string
  viewerUserId?: string | null
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  className?: string
}) {
  const { isWorking, statusLabel, ownedByViewer, tasks } = useBotWorkingBadgeState(userId, viewerUserId)
  if (!userId || !isWorking) return null
  return (
    <BotWorkingBadgeView
      botId={userId}
      authorName={authorName}
      isWorking={isWorking}
      statusLabel={statusLabel}
      tasks={tasks}
      ownedByViewer={ownedByViewer}
      side={side}
      align={align}
      className={className}
    />
  )
}
