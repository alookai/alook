"use client"

import { useMemo } from "react"
import { Avatar } from "@/components/community/community-avatar"
import { Message } from "@/components/community/messages/message"
import { ChannelPill } from "@/components/community/messages/markdown/inline-marks"
import { Composer } from "@/components/community/messages/composer/composer"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { formatMessageTime, formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import type { Msg, RenderMsg } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { cn } from "@/lib/utils"
import { TaskStatusBadge, TaskStatusGlyph } from "./task-status-indicator"
import {
  buildTaskDetailTimeline,
  extractTaskReplyChain,
  type BotTask,
} from "./task-types"

const EMPTY_MEMBERS: Member[] = []

export function TaskDetailView({
  task,
  channelMessages = [],
  members = EMPTY_MEMBERS,
  viewerUserId,
  onJumpToMessage,
  onReply,
  className,
}: {
  task: BotTask
  channelMessages?: readonly Msg[]
  members?: Member[]
  viewerUserId?: string
  onJumpToMessage?: (task: BotTask) => void
  onReply?: (task: BotTask, text: string) => void
  className?: string
}) {
  const replyChain = useMemo(
    () => extractTaskReplyChain(channelMessages, task.messageId),
    [channelMessages, task.messageId],
  )

  const timeline = useMemo(
    () => buildTaskDetailTimeline(task, replyChain),
    [task, replyChain],
  )

  return (
    <div
      data-slot="task-detail-view"
      data-testid={`task-detail-${task.id}`}
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background", className)}
    >
      <header
        data-slot="task-detail-header"
        className="flex shrink-0 flex-col gap-2 border-b border-border/60 px-4 py-3"
      >
        <div className="flex items-center">
          <TaskStatusBadge status={task.status} />
        </div>

        <h2 className="text-base font-semibold leading-snug tracking-tight text-foreground">
          {task.title}
        </h2>

        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground/85">
            <Avatar
              label={task.botAvatar || avatarInitial(task.botName)}
              seed={task.botId}
              size={16}
            />
            <span>{task.botName}</span>
          </span>
          <span aria-hidden="true" className="text-muted-foreground/50">·</span>
          <ChannelPill
            state="ready"
            showIcon={Boolean(task.channelName)}
            icon="channel"
            serverPrefix={task.channelName ? undefined : "DM"}
            seqSuffix={task.messageSeq}
            testId="task-detail-jump"
            onClick={onJumpToMessage ? () => onJumpToMessage(task) : undefined}
          >
            {task.channelName ? task.channelName : `@${task.botName}`}
          </ChannelPill>
          <span aria-hidden="true" className="text-muted-foreground/50">·</span>
          <time dateTime={task.updatedAt} className="tabular-nums" suppressHydrationWarning>
            {formatRelativeTime(task.updatedAt)}
          </time>
        </div>
      </header>

      <ScrollAreaRoot className="min-h-0 flex-1">
        <ScrollAreaViewport
          aria-label="Task stream"
          className="w-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4"
        >
          <ScrollAreaContent className="flex min-w-0 flex-col py-3">
            {timeline.length === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-muted-foreground">
                No updates yet.
              </p>
            ) : (
              <div data-slot="task-detail-stream" className="flex min-w-0 flex-col gap-2">
                {timeline.map((item) => {
                  if (item.kind === "message") {
                    const timelineMessage: RenderMsg = {
                      ...item.message,
                      grouped: false,
                      replyTo:
                        item.message.replyTo?.id === task.messageId
                          ? undefined
                          : item.message.replyTo,
                    }
                    return (
                      <div
                        key={item.id}
                        data-slot="task-timeline-message"
                        data-message-source={item.isSource ? "true" : undefined}
                        className="px-4 py-1"
                      >
                        <Message
                          m={timelineMessage}
                          readOnly
                          avatarSize={32}
                          viewerUserId={viewerUserId}
                        />
                      </div>
                    )
                  }

                  const { entry, actionLabel } = item
                  const noteText = entry.text?.trim() ?? ""

                  return (
                    <div
                      key={item.id}
                      data-slot="task-timeline-event"
                      data-entry-status={entry.status ?? undefined}
                      className="flex min-w-0 select-text items-start gap-2.5 px-4 py-0.5 text-xs text-muted-foreground"
                    >
                      <span
                        aria-hidden="true"
                        className="flex h-5 w-8 shrink-0 items-center justify-end pr-0.5"
                      >
                        {entry.status ? (
                          <TaskStatusGlyph status={entry.status} size="sm" />
                        ) : (
                          <span className="size-1.5 rounded-full bg-muted-foreground/60" />
                        )}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 leading-5">
                          <span className="font-medium text-muted-foreground">
                            {task.botName}
                          </span>
                          <span>{actionLabel}</span>
                          <time
                            dateTime={entry.createdAt}
                            className="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground/75"
                            suppressHydrationWarning
                          >
                            {formatMessageTime(entry.createdAt)}
                          </time>
                        </div>

                        {noteText && (
                          <p className="mt-0.5 border-l border-border/75 pl-2.5 text-xs leading-relaxed text-muted-foreground/90">
                            {noteText}
                          </p>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>

      {onReply && (
        <div
          data-slot="task-detail-reply-form"
          className="shrink-0 bg-background pt-1"
        >
          <Composer
            channel={task.channelName ?? task.botName}
            context={task.channelName ? "channel" : "dm"}
            members={members}
            placeholder={`Reply to ${task.botName}…`}
            hideAttach
            sendContract="accepted"
            autoFocus={false}
            inputTestId="task-detail-reply-input"
            sendTestId="task-detail-reply-submit"
            outerClassName="relative px-3 pb-3 pt-1"
            onAcceptSend={(markdown) => {
              const trimmed = markdown.trim()
              if (!trimmed) return false
              onReply(task, trimmed)
              return true
            }}
          />
        </div>
      )}
    </div>
  )
}
