"use client"

import { community_channels_forum_count_unknown } from "#paraglide/messages/community_channels_forum_count_unknown"
import { community_messages_timeline_aria } from "#paraglide/messages/community_messages_timeline_aria"
import { community_messages_timeline_tick_aria } from "#paraglide/messages/community_messages_timeline_tick_aria"
import {
  community_messages_timeline_tick_detail_aria,
} from "#paraglide/messages/community_messages_timeline_tick_detail_aria"
import { memo, useRef, type KeyboardEvent, type RefObject } from "react"
import { useBreakpoint } from "@/hooks/use-mobile"
import {
  useMessageTimeline,
  type MessageTimelineState,
  type TimelineJumpSource,
  type TimelinePreviewAction,
} from "@/hooks/community/use-message-timeline"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import type { VirtualizerScrollBridge } from "@/hooks/community/use-conversation-scroll-geometry"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import {
  formatTimelineEarlierCount,
  formatTimelineMessagePreview,
  formatTimelineReplyCount,
  type TimelineAnchor,
  type TimelineParticipant,
  type TimelinePreviewLayout,
} from "@/lib/community/messages/message-timeline"
import { isTaskBlockedByViewer, type BotTask, type BotTaskStatus } from "@/lib/community/models/bot-task"
import type { Msg } from "@/lib/community/models/message"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import { MessageTaskPill } from "@/components/community/tasks/message-task-pill"
import {
  resolveTaskStatusLabel,
  TASK_TIMELINE_BLOCKED_DOT_CLASS,
} from "@/components/community/tasks/task-status-indicator"
import { formatMessageTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import { useCanonicalCommunityIdentity } from "@/lib/community-db/projections"
import { cn } from "@/lib/utils"
import { MessageAuthorLine } from "../message-author-line"

const TASK_TICK_DOT_CLASS: Record<BotTaskStatus, string> = {
  blocked: `left-0 size-2 ${TASK_TIMELINE_BLOCKED_DOT_CLASS}`,
  running: "left-0.5 size-1.5 bg-(--status-online)",
  hold: "left-0.5 size-1.5 border-[1.5px] border-muted-foreground/75 bg-background",
  done: "left-0.5 size-1.5 bg-muted-foreground/45",
}

function TimelineParticipantAvatar({ participant, size = 16 }: { participant: TimelineParticipant; size?: number }) {
  const profile = useCanonicalCommunityIdentity(participant.id)
  const name = (participant.id ? profile?.name : undefined) ?? participant.name
  const label = (participant.id ? profile?.avatar : undefined) ?? participant.avatar ?? avatarInitial(name)
  return (
    <span className="inline-flex shrink-0 rounded-full ring-2 ring-(--tn-surface,var(--popover))">
      <Avatar label={label} seed={participant.id ?? name} size={size} />
    </span>
  )
}

function TimelinePreviewTaskRow({
  task,
  viewerUserId,
  hasSpineBelow,
  onOpenTask,
}: {
  task: BotTask
  viewerUserId?: string
  hasSpineBelow: boolean
  onOpenTask: (task: BotTask) => void
}) {
  return (
    <div
      data-slot="timeline-preview-task"
      className="relative flex w-full min-w-0 items-start gap-2.5 px-1.5 pt-0.5 pb-1"
    >
      <span aria-hidden="true" className="relative flex w-7 shrink-0 justify-center self-stretch">
        {hasSpineBelow && (
          <span
            className="pointer-events-none absolute -top-2 -bottom-2 left-1/2 w-0.5 -translate-x-1/2 bg-chain-rail"
          />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <MessageTaskPill task={task} viewerUserId={viewerUserId} hideSummary onOpen={onOpenTask} />
      </div>
    </div>
  )
}

function TimelinePreviewReplyRow({
  reply,
  isLast,
  task,
  viewerUserId,
  resolveUserName,
  onSelect,
  onOpenTask,
}: {
  reply: Msg
  isLast: boolean
  task?: BotTask
  viewerUserId?: string
  resolveUserName?: (userId: string) => string
  onSelect: () => void
  onOpenTask: (task: BotTask) => void
}) {
  const profile = useCanonicalCommunityIdentity(reply.authorId)
  const authorName =
    (reply.authorId ? profile?.name : undefined)
    ?? (reply.authorName || undefined)
    ?? (reply.authorId ? resolveUserName?.(reply.authorId) : undefined)
    ?? community_channels_forum_count_unknown()
  const avatarLabel =
    (reply.authorId ? profile?.avatar : undefined)
    ?? reply.authorAvatar
    ?? avatarInitial(authorName)
  const timestamp = formatMessageTime(reply.createdAt)
  const preview = formatTimelineMessagePreview(reply)

  return (
    <div className="flex flex-col">
      <button
        type="button"
        data-slot="timeline-preview-reply-button"
        data-reply-id={reply.id}
        onClick={onSelect}
        className={cn(
          "timeline-preview-message-btn relative flex w-full min-w-0 cursor-pointer items-start gap-2.5",
          "rounded-lg px-1.5 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <span aria-hidden="true" className="relative flex w-7 shrink-0 justify-center self-stretch">
          <span
            className="pointer-events-none absolute -top-1.5 left-1/2 h-4 w-0.5 -translate-x-1/2 bg-chain-rail"
          />
          {!isLast && (
            <span
              className="pointer-events-none absolute top-5.5 -bottom-1.5 left-1/2 w-0.5 -translate-x-1/2 bg-chain-rail"
            />
          )}
          <span
            className={cn(
              "relative z-1 mt-0.5 inline-flex size-5 shrink-0 rounded-full",
              "ring-2 ring-(--tn-surface,var(--popover))",
            )}
          >
            <Avatar label={avatarLabel} seed={reply.authorId ?? authorName} size={20} />
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <MessageAuthorLine
            authorName={authorName}
            timestamp={timestamp || undefined}
            variant="compact"
            className="gap-1.5"
          />
          <p
            className={cn(
              "mt-0.5 line-clamp-2 wrap-break-word whitespace-pre-line",
              "text-xs leading-snug text-foreground/85",
            )}
          >
            {preview.text}
          </p>
        </div>
      </button>
      {task && (
        <TimelinePreviewTaskRow
          task={task}
          viewerUserId={viewerUserId}
          hasSpineBelow={!isLast}
          onOpenTask={onOpenTask}
        />
      )}
    </div>
  )
}

const TimelinePreviewCard = memo(function TimelinePreviewCard({
  anchor,
  layout,
  topPx,
  viewerUserId,
  resolveUserName,
  onPreview,
  onSelectAnchor,
  onOpenTask,
}: {
  anchor: TimelineAnchor
  layout: TimelinePreviewLayout
  topPx: number
  viewerUserId?: string
  resolveUserName?: (userId: string) => string
  onPreview: (action: TimelinePreviewAction) => void
  onSelectAnchor: (anchor: TimelineAnchor, source?: TimelineJumpSource, targetMessage?: Msg) => void
  onOpenTask?: (task: BotTask) => void
}) {
  const root = anchor.rootMessage
  const authorId = root ? root.authorId : anchor.externalAuthorId
  const profile = useCanonicalCommunityIdentity(authorId)
  const authorName =
    (authorId ? profile?.name : undefined)
    ?? (root ? root.authorName : undefined)
    ?? (authorId ? resolveUserName?.(authorId) : undefined)
    ?? anchor.author
    ?? community_channels_forum_count_unknown()
  const avatarLabel =
    (authorId ? profile?.avatar : undefined)
    ?? root?.authorAvatar
    ?? avatarInitial(authorName)
  const timestamp = formatMessageTime(root?.createdAt)
  const preview = formatTimelineMessagePreview(root, anchor.externalText)
  const { visibleReplies, hiddenInlineCount, rootTask, fallbackTask } = layout
  const hasVisibleReplies = visibleReplies.length > 0
  const earlierLabel = formatTimelineEarlierCount(hiddenInlineCount)
  const summaryLabel = formatTimelineReplyCount(anchor.replyCount)
  const hasThreadFooter = !hasVisibleReplies
    && Boolean(summaryLabel || anchor.participants.length > 0 || anchor.threadName)
  const openingTask = rootTask ?? (hiddenInlineCount === 0 ? fallbackTask : undefined)
  const hiddenRowTask = hiddenInlineCount > 0 ? fallbackTask : undefined

  const handleOpenTask = (task: BotTask) => {
    if (!onOpenTask) return
    trackAnalyticsEvent({
      kind: "interaction",
      name: "timeline.open_task",
      surface: "timeline_preview",
      target: task.status,
    })
    onPreview("dismiss")
    onOpenTask(task)
  }

  return (
    <div
      data-slot="timeline-preview-card"
      data-timeline-preview-id={anchor.id}
      onPointerEnter={() => onPreview("enter-card")}
      onPointerLeave={() => onPreview("leave-card")}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault()
          onPreview("dismiss")
        }
      }}
      className={cn(
        "timeline-preview-card pointer-events-auto absolute top-0 right-full z-40",
        "mr-2 w-80 rounded-xl p-2.5 text-left",
      )}
      style={{ transform: `translate3d(0, calc(${topPx}px - 50%), 0)` }}
    >
      <span aria-hidden="true" data-slot="timeline-preview-bridge" className="absolute inset-y-0 -right-2.5 w-2.5" />

      <button
        type="button"
        data-slot="timeline-preview-message-button"
        onClick={() => onSelectAnchor(anchor, "timeline_preview")}
        className={cn(
          "timeline-preview-message-btn relative flex w-full min-w-0 cursor-pointer items-start gap-2.5",
          "rounded-lg p-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <span aria-hidden="true" className="relative mt-0.5 flex w-7 shrink-0 justify-center self-stretch">
          {hasVisibleReplies && (
            <span
              className="pointer-events-none absolute top-7.5 -bottom-2 left-1/2 w-0.5 -translate-x-1/2 bg-chain-rail"
            />
          )}
          <span className="relative z-1 inline-flex size-7 shrink-0">
            <Avatar label={avatarLabel} seed={authorId ?? authorName} size={28} />
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <MessageAuthorLine
            authorName={authorName}
            timestamp={timestamp || undefined}
            variant="compact"
          />
          <p
            data-slot="timeline-preview-body"
            className={cn(
              "mt-0.5 line-clamp-3 wrap-break-word whitespace-pre-line text-sm leading-snug",
              preview.deleted ? "italic text-muted-foreground" : "text-foreground/90",
            )}
          >
            {preview.text}
          </p>
        </div>
      </button>

      {openingTask && (
        <TimelinePreviewTaskRow
          task={openingTask}
          viewerUserId={viewerUserId}
          hasSpineBelow={hasVisibleReplies}
          onOpenTask={handleOpenTask}
        />
      )}

      {hasVisibleReplies && (
        <div data-slot="timeline-preview-replies" className="mt-0.5 flex flex-col">
          {hiddenInlineCount > 0 && (
            <>
              <div
                data-slot="timeline-preview-participants"
                className="relative flex items-center gap-2.5 px-1.5 py-1.5"
              >
                <span
                  aria-hidden="true"
                  className="relative flex w-7 shrink-0 items-center justify-center self-stretch"
                >
                  <span
                    className={cn(
                      "pointer-events-none absolute -top-2 -bottom-2 left-1/2 w-0.5",
                      "-translate-x-1/2 bg-chain-rail",
                    )}
                  />
                  <span
                    className={cn(
                      "relative z-1 inline-flex flex-col items-center gap-0.5",
                      "bg-(--tn-surface,var(--popover)) py-1",
                    )}
                  >
                    <span className="size-1 rounded-full bg-muted-foreground/55" />
                    <span className="size-1 rounded-full bg-muted-foreground/55" />
                    <span className="size-1 rounded-full bg-muted-foreground/55" />
                  </span>
                </span>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {anchor.participants.length > 0 && (
                    <div className="flex shrink-0 items-center -space-x-1.5">
                      {anchor.participants.map((p) => (
                        <TimelineParticipantAvatar key={p.id ?? p.name} participant={p} size={16} />
                      ))}
                    </div>
                  )}
                  {earlierLabel && (
                    <span className="truncate text-xs font-medium tabular-nums text-muted-foreground">
                      {earlierLabel}
                    </span>
                  )}
                </div>
              </div>
              {hiddenRowTask && (
                <TimelinePreviewTaskRow
                  task={hiddenRowTask}
                  viewerUserId={viewerUserId}
                  hasSpineBelow
                  onOpenTask={handleOpenTask}
                />
              )}
            </>
          )}

          {visibleReplies.map((item, idx) => (
            <TimelinePreviewReplyRow
              key={item.message.id}
              reply={item.message}
              isLast={idx === visibleReplies.length - 1}
              task={item.task}
              viewerUserId={viewerUserId}
              resolveUserName={resolveUserName}
              onSelect={() => onSelectAnchor(anchor, "timeline_preview_reply", item.message)}
              onOpenTask={handleOpenTask}
            />
          ))}
        </div>
      )}

      {hasThreadFooter && (
        <div className="mt-2 px-1.5 pt-0.5">
          {(anchor.participants.length > 0 || summaryLabel) && (
            <div data-slot="timeline-preview-participants" className="flex items-center gap-2">
              {anchor.participants.length > 0 && (
                <div className="flex shrink-0 items-center -space-x-1.5">
                  {anchor.participants.map((p) => (
                    <TimelineParticipantAvatar key={p.id ?? p.name} participant={p} size={18} />
                  ))}
                </div>
              )}
              {summaryLabel && <span className="truncate text-xs font-medium text-muted-foreground">{summaryLabel}</span>}
            </div>
          )}
          {anchor.threadName && (
            <div
              data-slot="timeline-preview-thread-title"
              className="mt-1.5 flex min-w-0 items-center gap-1.5 text-xs leading-snug text-muted-foreground"
            >
              <EntityIcon kind="thread" className="size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate">{anchor.threadName}</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
})

export const MessageTimelineRail = memo(function MessageTimelineRail({
  timeline, capsuleHeight, viewerUserId, resolveUserName, onOpenTask,
}: {
  timeline: MessageTimelineState
  capsuleHeight: number
  viewerUserId?: string
  resolveUserName?: (userId: string) => string
  onOpenTask?: (task: BotTask) => void
}) {
  const railRef = useRef<HTMLDivElement | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const {
    anchors, activeId, highlightedId, focusedId,
    previewAnchor, previewLayout, previewTopPx, engaged,
    onPreview, onSelectAnchor, onWheelRail,
  } = timeline
  if (!timeline.visible || anchors.length === 0) return null

  const rovingId = (focusedId && anchors.some((a) => a.id === focusedId) ? focusedId : null)
    ?? (activeId && anchors.some((a) => a.id === activeId) ? activeId : null)
    ?? anchors[0]!.id

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); onPreview("dismiss"); return }
    const idx = Math.max(0, anchors.findIndex((a) => a.id === rovingId))
    const target: Record<string, number> = {
      ArrowDown: Math.min(anchors.length - 1, idx + 1),
      ArrowUp: Math.max(0, idx - 1),
      Home: 0,
      End: anchors.length - 1,
    }
    if (event.key in target) {
      event.preventDefault()
      toolbarRef.current?.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')[target[event.key]!]?.focus()
    }
  }

  return (
    <div
      ref={railRef}
      data-slot="message-timeline-rail"
      data-rail-engaged={engaged ? "true" : undefined}
      className="relative flex w-full select-none flex-col items-center justify-center"
      style={capsuleHeight > 0 ? { paddingBottom: capsuleHeight } : undefined}
      onWheel={onWheelRail}
      onBlur={(e) => { if (!e.relatedTarget || !railRef.current?.contains(e.relatedTarget as Node)) onPreview("blur") }}
    >
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label={community_messages_timeline_aria()}
        aria-orientation="vertical"
        className="flex w-full flex-col items-end"
        onPointerLeave={() => onPreview("leave")}
        onKeyDown={handleKeyDown}
      >
        {anchors.map((anchor, index) => {
          const isActive = anchor.id === activeId
          const summary = formatTimelineReplyCount(anchor.replyCount)
          const taskStatusLabel = anchor.botTask
            ? resolveTaskStatusLabel(anchor.botTask.status, isTaskBlockedByViewer(anchor.botTask, viewerUserId))
            : undefined
          const taskLabel = taskStatusLabel ? `${taskStatusLabel} task` : undefined
          const detailParts = [taskLabel, summary].filter(Boolean).join(", ")
          return (
            <button
              key={anchor.id}
              type="button"
              data-slot="timeline-tick"
              data-timeline-anchor-id={anchor.id}
              data-task-status={anchor.botTask?.status}
              data-active={isActive ? "true" : undefined}
              data-highlighted={anchor.id === highlightedId ? "true" : undefined}
              tabIndex={anchor.id === rovingId ? 0 : -1}
              aria-current={isActive ? "true" : undefined}
              aria-label={detailParts
                ? community_messages_timeline_tick_detail_aria({
                    index: index + 1,
                    total: anchors.length,
                    author: anchor.author,
                    details: detailParts,
                  })
                : community_messages_timeline_tick_aria({
                    index: index + 1,
                    total: anchors.length,
                    author: anchor.author,
                  })}
              onPointerEnter={(e) => { if (e.pointerType !== "touch") onPreview({ id: anchor.id, kind: "hover" }) }}
              onFocus={(e) => { if (e.currentTarget.matches(":focus-visible")) onPreview({ id: anchor.id, kind: "focus" }) }}
              onClick={() => onSelectAnchor(anchor)}
              className="timeline-tick-btn relative flex w-full shrink-0 cursor-pointer items-center justify-end pr-2 focus-visible:rounded focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"
            >
              {anchor.botTask && (
                <span
                  aria-hidden="true"
                  data-slot="timeline-tick-task-dot"
                  data-task-status={anchor.botTask.status}
                  className={`absolute shrink-0 rounded-full ${TASK_TICK_DOT_CLASS[anchor.botTask.status]}`}
                />
              )}
              <span aria-hidden="true" data-slot="timeline-tick-bar" className={`timeline-tick-bar block h-0.5 rounded-full ${anchor.botTask ? "w-2.5" : "w-5"}`} />
            </button>
          )
        })}
      </div>
      {previewAnchor && previewLayout && (
        <TimelinePreviewCard
          anchor={previewAnchor}
          layout={previewLayout}
          topPx={previewTopPx}
          viewerUserId={viewerUserId}
          resolveUserName={resolveUserName}
          onPreview={onPreview}
          onSelectAnchor={onSelectAnchor}
          onOpenTask={onOpenTask}
        />
      )}
    </div>
  )
})

export const MessageTimelineSlot = memo(function MessageTimelineSlot({
  messages, items, itemsRef, viewerUserId, resolveUserName, botTasksByMessageId, scrollRef, containerRef, virtualizerBridge,
  capsuleHeight, scopeKey, active = true, embedded, ready, defaultWide, onJump, onOpenTask,
}: {
  messages: readonly Msg[]
  items?: readonly FlatItem[]
  itemsRef?: RefObject<readonly FlatItem[]>
  viewerUserId?: string
  resolveUserName?: (userId: string) => string
  botTasksByMessageId?: ReadonlyMap<string, BotTask>
  scrollRef: RefObject<HTMLDivElement | null>
  containerRef: RefObject<HTMLDivElement | null>
  virtualizerBridge?: VirtualizerScrollBridge
  capsuleHeight: number
  scopeKey: string
  active?: boolean
  embedded?: boolean
  ready: boolean
  defaultWide: boolean
  onJump: (id: string, seq?: number) => void
  onOpenTask?: (task: BotTask) => void
}) {
  const breakpoint = useBreakpoint()
  const timeline = useMessageTimeline({
    messages,
    items,
    itemsRef,
    viewerUserId,
    resolveUserName,
    botTasksByMessageId,
    scrollRef,
    containerRef,
    virtualizerBridge,
    capsuleHeight,
    scopeKey,
    enabled: active && breakpoint === "desktop" && !embedded,
    ready,
    defaultWide,
    onJump,
  })
  if (embedded) return null
  return (
    <div data-slot="message-timeline-slot" className="relative z-30 hidden w-7 shrink-0 contain-[size_layout_style] sm:@[512px]/message-stream:flex">
      {timeline.visible && (
        <MessageTimelineRail
          timeline={timeline}
          capsuleHeight={capsuleHeight}
          viewerUserId={viewerUserId}
          resolveUserName={resolveUserName}
          onOpenTask={onOpenTask}
        />
      )}
    </div>
  )
})
