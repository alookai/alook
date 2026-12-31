"use client"

import {
  community_social_bot_working_parallel_compact_many,
} from "#paraglide/messages/community_social_bot_working_parallel_compact_many"
import {
  community_social_bot_working_parallel_compact_one,
} from "#paraglide/messages/community_social_bot_working_parallel_compact_one"
import {
  community_social_bot_working_parallel_many,
} from "#paraglide/messages/community_social_bot_working_parallel_many"
import {
  community_social_bot_working_parallel_one,
} from "#paraglide/messages/community_social_bot_working_parallel_one"
import {
  community_social_parallel_task_working,
} from "#paraglide/messages/community_social_parallel_task_working"
import { community_social_parallel_tasks_heading } from "#paraglide/messages/community_social_parallel_tasks_heading"
import type { BotCloneSummary } from "@alook/shared"
import { ChevronRight } from "@/components/icons/lucide"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useBotWorkingBadgeState, useCachedOwnedBotModelMeta } from "@/hooks/community/use-bot-clones"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { FollowingBotsWorkingIndicator } from "../channels/channel-following-bots"
import { BotParallelTasksList } from "./bot-parallel-tasks-list"
import styles from "./bot-working-badge.module.css"

export type BotWorkingBadgeViewProps = {
  botId: string
  authorName: string
  isWorking: boolean
  statusEmoji?: string | null
  statusLabel?: string
  tasks: readonly BotCloneSummary[]
  ownedByViewer: boolean
  fallbackModelProvider?: string | null
  fallbackModelLabel?: string | null
  nowMs?: number
  interactive?: boolean
  compact?: boolean
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  className?: string
}

export function BotWorkingBadgeView({
  botId,
  authorName,
  isWorking,
  statusEmoji,
  statusLabel = community_social_parallel_task_working(),
  tasks,
  ownedByViewer,
  fallbackModelProvider = null,
  fallbackModelLabel = null,
  nowMs,
  interactive: allowInteractive = true,
  compact = false,
  side = "bottom",
  align = "start",
  className,
}: BotWorkingBadgeViewProps) {
  if (!isWorking) return null

  const emoji = statusEmoji?.trim() || null
  const label = statusLabel.trim() || community_social_parallel_task_working()
  const activeTaskCount = ownedByViewer
    ? tasks.reduce((count, task) => (task.status === "working" ? count + 1 : count), 0)
    : 0
  const interactive = allowInteractive && ownedByViewer && activeTaskCount > 0
  const showActiveCount = ownedByViewer && activeTaskCount > 0

  const badgeClasses = cn(
    "inline-flex max-w-full shrink-0 self-center items-center gap-1 rounded-full bg-transparent whitespace-nowrap select-none",
    compact
      ? cn(styles.compact, "-my-0.5 py-0.5 font-normal leading-3.75 text-muted-foreground/70")
      : "min-h-5 text-xs font-medium leading-normal text-muted-foreground",
    interactive
      ? "cursor-pointer px-1.5 transition-colors duration-120 hover:bg-accent/70 hover:text-foreground active:bg-accent/90 data-popup-open:bg-accent/80 data-popup-open:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      : compact
        ? "px-0"
        : "px-0.5",
    className,
  )

  const emojiNode = emoji ? (
    <span
      data-slot="bot-working-badge-emoji"
      aria-hidden="true"
      className="shrink-0 leading-none"
    >
      {emoji}
    </span>
  ) : null

  if (!interactive) {
    return (
      <span
        data-slot="bot-working-badge"
        data-interactive="false"
        data-testid={tid.botWorkingHeaderBadge(botId)}
        aria-label={
          compact
            ? showActiveCount
              ? activeTaskCount === 1
                ? community_social_bot_working_parallel_compact_one({ label, count: activeTaskCount })
                : community_social_bot_working_parallel_compact_many({ label, count: activeTaskCount })
              : label
            : showActiveCount
              ? activeTaskCount === 1
                ? community_social_bot_working_parallel_one({ authorName, label, count: activeTaskCount })
                : community_social_bot_working_parallel_many({ authorName, label, count: activeTaskCount })
              : `${authorName}: ${label}`
        }
        className={badgeClasses}
      >
        {emojiNode}
        <span
          data-slot="bot-working-badge-label"
          className={cn(
            "max-w-36 truncate leading-normal",
            compact && "-my-0.5 py-0.5 leading-3.75",
          )}
        >
          {label}
        </span>
        {showActiveCount && (
          <>
            {" "}
            <span
              data-slot="bot-working-badge-count"
              className={cn(
                "shrink-0 font-mono tabular-nums",
                compact
                  ? cn(styles.compactCount, "font-medium leading-3.75 text-muted-foreground/75")
                  : "text-xs font-semibold leading-normal text-foreground/85",
              )}
            >
              {activeTaskCount}
            </span>
          </>
        )}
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
            aria-label={
              activeTaskCount === 1
                ? community_social_bot_working_parallel_one({ authorName, label, count: activeTaskCount })
                : community_social_bot_working_parallel_many({ authorName, label, count: activeTaskCount })
            }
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
        {emojiNode}
        <span data-slot="bot-working-badge-label" className="max-w-32 truncate leading-normal">{label}</span>
        {" "}
        <span className="shrink-0 font-mono text-xs font-semibold leading-normal text-foreground/85 tabular-nums">{activeTaskCount}</span>
        <ChevronRight className="size-3 shrink-0 opacity-55" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        data-testid={tid.botWorkingPopover(botId)}
        className="flex max-h-80 w-96 flex-col overflow-hidden rounded-2xl border-0 bg-popover p-0 text-popover-foreground shadow-(--e2) ring-1 ring-foreground/10"
        onClick={(event) => { event.stopPropagation() }}
      >
        <header className="flex min-h-10 shrink-0 items-center gap-2 px-4 pt-2 pb-1">
          <FollowingBotsWorkingIndicator active={activeTaskCount > 0} size="sm" />
          <h2 className="truncate text-xs font-semibold leading-normal tracking-tight text-foreground">
            {community_social_parallel_tasks_heading()}
          </h2>
          <span className="shrink-0 text-xs leading-normal text-muted-foreground tabular-nums">
            {tasks.length}
          </span>
        </header>
        <BotParallelTasksList
          tasks={tasks}
          nowMs={nowMs}
          fallbackModelProvider={fallbackModelProvider}
          fallbackModelLabel={fallbackModelLabel}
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
  interactive,
  compact,
  side,
  align,
  className,
}: {
  userId: string | null | undefined
  authorName: string
  viewerUserId?: string | null
  interactive?: boolean
  compact?: boolean
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  className?: string
}) {
  const { isWorking, statusEmoji, statusLabel, ownedByViewer, tasks, botRuntime } = useBotWorkingBadgeState(userId, viewerUserId)
  const botModelMeta = useCachedOwnedBotModelMeta(ownedByViewer && tasks.length > 0 ? userId : null, botRuntime)
  if (!userId || !isWorking) return null
  return (
    <BotWorkingBadgeView
      botId={userId}
      authorName={authorName}
      isWorking={isWorking}
      statusEmoji={statusEmoji}
      statusLabel={statusLabel}
      tasks={tasks}
      ownedByViewer={ownedByViewer}
      fallbackModelProvider={botModelMeta.modelProvider}
      fallbackModelLabel={botModelMeta.modelLabel}
      interactive={interactive}
      compact={compact}
      side={side}
      align={align}
      className={className}
    />
  )
}
