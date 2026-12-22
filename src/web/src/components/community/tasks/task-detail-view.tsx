"use client"

import { useMemo } from "react"
import { Avatar } from "@/components/community/community-avatar"
import { ChannelPill } from "@/components/community/messages/markdown/inline-marks"
import { Composer } from "@/components/community/messages/composer/composer"
import { Message } from "@/components/community/messages/message"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import type { Msg } from "@/lib/community/models/message"
import { cn } from "@/lib/utils"
import { BotAvatarStack, TaskStatusBadge, TaskStatusGlyph } from "./task-status-indicator"
import { buildTaskDetailTimeline, type BotTask, type BotTaskEvent, type BotTaskStatus } from "./task-types"

function eventGlyphStatus(kind: BotTaskEvent["kind"]): BotTaskStatus | null {
  if (kind === "blocked") return "blocked"
  if (kind === "marked" || kind === "resumed") return "running"
  if (kind === "done") return "done"
  return null
}

function channelPillMeta(task: BotTask) {
  if (task.channelName) {
    return { showIcon: true, serverPrefix: undefined, label: task.channelName }
  }
  if (task.channelType === "group_dm") {
    return { showIcon: false, serverPrefix: "Group", label: "Group chat" }
  }
  const firstBot = task.participants[0]?.botName ?? "Bot"
  return { showIcon: false, serverPrefix: "DM", label: `@${firstBot}` }
}

export function TaskDetailView({
  task,
  sourceMessage = null,
  replies = [],
  events = [],
  canReply = true,
  onJumpToMessage,
  onSendReply,
  className,
}: {
  task: BotTask
  sourceMessage?: Msg | null
  replies?: readonly Msg[]
  events?: readonly BotTaskEvent[]
  canReply?: boolean
  onJumpToMessage?: (task: BotTask) => void
  onSendReply?: (task: BotTask, text: string) => void
  className?: string
}) {
  const timeline = useMemo(
    () => buildTaskDetailTimeline(sourceMessage, replies, events),
    [sourceMessage, replies, events],
  )
  const pill = channelPillMeta(task)
  const participantNames = task.participants.map((p) => p.botName).join(", ")
  const primaryBot = task.participants[0]

  return (
    <div
      data-slot="task-detail-view"
      data-testid={`task-detail-${task.id}`}
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background", className)}
    >
      <header data-slot="task-detail-header" className="flex shrink-0 flex-col gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <TaskStatusBadge status={task.status} />
          {task.participants.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {task.participants.map((p) => (
                <span key={p.botId} className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-xs">
                  <TaskStatusGlyph status={p.status} size="sm" />
                  <span className="font-medium text-foreground/85">{p.botName}</span>
                </span>
              ))}
            </div>
          )}
        </div>

        <h2 className="text-base font-semibold leading-snug tracking-tight text-foreground">{task.title}</h2>

        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          {task.participants.length > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground/85">
              <BotAvatarStack participants={task.participants} size={16} />
              <span>{participantNames}</span>
            </span>
          )}
          <span aria-hidden="true" className="text-muted-foreground/50">·</span>
          <ChannelPill
            state="ready"
            showIcon={pill.showIcon}
            icon="channel"
            serverPrefix={pill.serverPrefix}
            seqSuffix={task.messageSeq}
            testId="task-detail-jump"
            onClick={onJumpToMessage ? () => onJumpToMessage(task) : undefined}
          >
            {pill.label}
          </ChannelPill>
          <span aria-hidden="true" className="text-muted-foreground/50">·</span>
          <time dateTime={task.updatedAt} className="tabular-nums" suppressHydrationWarning>
            {formatRelativeTime(task.updatedAt)}
          </time>
        </div>
      </header>

      <ScrollAreaRoot className="min-h-0 flex-1">
        <ScrollAreaViewport aria-label="Task conversation and progress" className="h-full w-full overflow-x-hidden overflow-y-auto overscroll-contain">
          <ScrollAreaContent className="flex flex-col py-2">
            {timeline.map((item) => {
              if (item.kind === "message") {
                return (
                  <div key={item.id} data-slot={item.isSource ? "task-source-message" : "task-reply-message"} className="min-w-0 px-4 py-1">
                    <Message m={{ ...item.message, grouped: false }} readOnly avatarSize={32} />
                  </div>
                )
              }

              const glyphStatus = eventGlyphStatus(item.event.kind)
              return (
                <div
                  key={item.id}
                  data-slot="task-progress-event"
                  data-testid={`task-event-${item.event.id}`}
                  className="flex min-w-0 flex-col gap-1 px-4 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                    <span className="inline-flex size-8 shrink-0 items-center justify-center">
                      {glyphStatus ? (
                        <TaskStatusGlyph status={glyphStatus} size="sm" />
                      ) : (
                        <Avatar label={item.event.botAvatar || avatarInitial(item.event.botName)} seed={item.event.botId} size={18} />
                      )}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 leading-snug">
                      <span className="font-medium text-foreground/85">{item.event.botName}</span>
                      <span>{item.actionLabel}</span>
                      <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                      <time dateTime={item.event.createdAt} className="tabular-nums text-muted-foreground/75" suppressHydrationWarning>
                        {formatRelativeTime(item.event.createdAt)}
                      </time>
                    </div>
                  </div>
                  {item.event.note?.trim() && (
                    <div className="ml-10 border-l-2 border-border/70 pl-3 text-xs leading-relaxed text-muted-foreground">
                      {item.event.note}
                    </div>
                  )}
                </div>
              )
            })}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>

      {canReply && onSendReply && (
        <div data-slot="task-detail-composer" className="shrink-0">
          <Composer
            channel={pill.label}
            context="channel"
            members={[]}
            sendContract="accepted"
            autoFocus={false}
            placeholder={`Reply to ${primaryBot?.botName ?? "bot"}…`}
            onAcceptSend={(content) => {
              const trimmed = content.trim()
              if (!trimmed) return false
              onSendReply(task, trimmed)
              return true
            }}
          />
        </div>
      )}
    </div>
  )
}
