"use client"

import { memo, useRef, type KeyboardEvent, type RefObject } from "react"
import { messagePreviewText } from "@alook/shared"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useMessageTimeline, type MessageTimelineState } from "@/hooks/community/use-message-timeline"
import type { VirtualizerScrollBridge } from "@/hooks/community/use-conversation-scroll-geometry"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import { formatTimelineReplyCount, type TimelineAnchor, type TimelineParticipant } from "@/lib/community/messages/message-timeline"
import type { BotTask, BotTaskStatus } from "@/lib/community/models/bot-task"
import type { Msg, RenderMsg } from "@/lib/community/models/message"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import { TASK_STATUS_META, TASK_TIMELINE_BLOCKED_DOT_CLASS, TaskStatusBadge } from "@/components/community/tasks/task-status-indicator"
import { avatarInitial } from "@/lib/community/media/avatar"
import { useCanonicalCommunityIdentity } from "@/lib/community-db/projections"
import { Message } from "../message"

const TASK_TICK_DOT_CLASS: Record<BotTaskStatus, string> = {
  blocked: `left-0 size-2 ${TASK_TIMELINE_BLOCKED_DOT_CLASS}`,
  running: "left-0.5 size-1.5 bg-(--status-online)",
  done: "left-0.5 size-1.5 bg-muted-foreground/45",
}

const HEAVY_SYNTAX = /(?:`{3,}|~{3,})|\$\$|\\\(|\\\[|!\[|\/c\/invite\/|https?:\/\/\S+/i

function messageFallbackSnippet(m: Msg | undefined): string | undefined {
  if (!m) return undefined
  const text = messagePreviewText(m).trim()
  if (text) return text
  const n = m.attachments?.length ?? 0
  return n === 1 ? "Attachment" : n > 1 ? `${n} attachments` : undefined
}

function buildSafePreviewMsg(anchor: TimelineAnchor, hasExternalProfile: boolean): RenderMsg {
  const root = anchor.rootMessage
  const raw = root ? (root.deletedAt ? "Original message deleted" : (root.content ?? "")) : (anchor.externalText?.trim() || "Referenced message")
  const hasRich = Boolean(
    root && (root.deletedAt || root.attachments?.length || root.embeds?.length || root.pages?.length
      || root.forwarded || root.workTurn || root.decisionCard || root.approval
      || root.botCreation || root.serverSetup || root.botTrigger || root.emailSendApproval || root.botError),
  )
  const content = root && !hasRich && !HEAVY_SYNTAX.test(raw) && raw.trim()
    ? raw
    : (root?.deletedAt ? "Original message deleted" : ((root ? messageFallbackSnippet(root) : raw) || "Referenced message"))
        .replace(/https?:\/\/|\/c\/invite\//gi, "")
  return {
    id: anchor.id, type: "chat", seq: root?.seq, grouped: false, createdAt: root?.createdAt, content,
    authorId: root ? root.authorId : (hasExternalProfile ? anchor.externalAuthorId : undefined),
    authorName: root ? root.authorName : anchor.author, authorAvatar: root?.authorAvatar,
  }
}

function TimelineParticipantAvatar({ participant }: { participant: TimelineParticipant }) {
  const profile = useCanonicalCommunityIdentity(participant.id)
  const name = (participant.id ? profile?.name : undefined) ?? participant.name
  const label = (participant.id ? profile?.avatar : undefined) ?? participant.avatar ?? avatarInitial(name)
  return (
    <span className="inline-flex shrink-0 rounded-full ring-2 ring-(--tn-surface,var(--popover))">
      <Avatar label={label} seed={participant.id} size={18} />
    </span>
  )
}

function TimelinePreviewCard({
  anchor, topPx, viewerUserId, resolveUserName,
}: { anchor: TimelineAnchor; topPx: number; viewerUserId?: string; resolveUserName?: (userId: string) => string }) {
  const externalProfile = useCanonicalCommunityIdentity(anchor.rootMessage ? undefined : anchor.externalAuthorId)
  const summaryLabel = formatTimelineReplyCount(anchor.replyCount)
  const replySnippet = messageFallbackSnippet(anchor.secondaryMessage)
  const threadTitle = !anchor.secondaryMessage ? anchor.threadName : undefined
  const hasFooter = Boolean(anchor.botTask || summaryLabel || anchor.participants.length > 0 || replySnippet || threadTitle)

  return (
    <div
      aria-hidden="true"
      data-slot="timeline-preview-card"
      data-timeline-preview-id={anchor.id}
      className="timeline-preview-card pointer-events-none absolute top-0 right-full z-40 mr-2 max-h-56 w-80 overflow-hidden rounded-xl p-3 text-left"
      style={{ transform: `translate3d(0, calc(${topPx}px - 50%), 0)` }}
    >
      <div className="timeline-preview-message min-w-0">
        <Message
          m={buildSafePreviewMsg(anchor, Boolean(externalProfile))}
          compact readOnly hoverCapable={false} disableSwipeReply avatarSize={28}
          viewerUserId={viewerUserId} resolveUserName={resolveUserName}
        />
      </div>
      {hasFooter && (
        <div className="mt-2.5 border-t border-border/50 pt-2">
          {anchor.botTask && (
            <div data-slot="timeline-preview-task" className="mb-1.5 flex min-w-0 items-center gap-1.5">
              <TaskStatusBadge status={anchor.botTask.status} />
              {anchor.botTask.latestNote && (
                <span className="min-w-0 truncate text-xs text-muted-foreground">{anchor.botTask.latestNote}</span>
              )}
            </div>
          )}
          {(anchor.participants.length > 0 || summaryLabel) && (
            <div data-slot="timeline-preview-participants" className="flex items-center gap-2">
              {anchor.participants.length > 0 && (
                <div className="flex shrink-0 items-center -space-x-1.5">
                  {anchor.participants.map((p) => <TimelineParticipantAvatar key={p.id ?? p.name} participant={p} />)}
                </div>
              )}
              {summaryLabel && <span className="truncate text-xs font-medium text-muted-foreground">{summaryLabel}</span>}
            </div>
          )}
          {replySnippet ? (
            <p className="mt-1.5 truncate text-xs leading-snug text-muted-foreground">
              {anchor.secondaryAuthor && <span className="font-medium text-foreground/80">{anchor.secondaryAuthor}: </span>}
              {replySnippet}
            </p>
          ) : threadTitle ? (
            <div data-slot="timeline-preview-thread-title" className="mt-1.5 flex min-w-0 items-center gap-1.5 text-xs leading-snug text-muted-foreground">
              <EntityIcon kind="thread" className="size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate">{threadTitle}</span>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

export const MessageTimelineRail = memo(function MessageTimelineRail({
  timeline, capsuleHeight, viewerUserId, resolveUserName,
}: { timeline: MessageTimelineState; capsuleHeight: number; viewerUserId?: string; resolveUserName?: (userId: string) => string }) {
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const { anchors, activeId, highlightedId, focusedId, previewAnchor, previewTopPx, engaged, onPreview, onSelectAnchor, onWheelRail } = timeline
  if (!timeline.visible || anchors.length === 0) return null

  const rovingId = (focusedId && anchors.some((a) => a.id === focusedId) ? focusedId : null)
    ?? (activeId && anchors.some((a) => a.id === activeId) ? activeId : null)
    ?? anchors[0]!.id

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); onPreview("dismiss"); return }
    const idx = Math.max(0, anchors.findIndex((a) => a.id === rovingId))
    const target: Record<string, number> = { ArrowDown: Math.min(anchors.length - 1, idx + 1), ArrowUp: Math.max(0, idx - 1), Home: 0, End: anchors.length - 1 }
    if (event.key in target) {
      event.preventDefault()
      toolbarRef.current?.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')[target[event.key]!]?.focus()
    }
  }

  return (
    <div
      data-slot="message-timeline-rail"
      data-rail-engaged={engaged ? "true" : undefined}
      className="relative flex w-full select-none flex-col items-center justify-center"
      style={capsuleHeight > 0 ? { paddingBottom: capsuleHeight } : undefined}
      onWheel={onWheelRail}
    >
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label="Conversation timeline"
        aria-orientation="vertical"
        className="flex w-full flex-col items-end"
        onPointerLeave={() => onPreview("leave")}
        onBlur={(e) => { if (!e.relatedTarget || !toolbarRef.current?.contains(e.relatedTarget as Node)) onPreview("blur") }}
        onKeyDown={handleKeyDown}
      >
        {anchors.map((anchor, index) => {
          const isActive = anchor.id === activeId
          const summary = formatTimelineReplyCount(anchor.replyCount)
          const taskLabel = anchor.botTask ? `${TASK_STATUS_META[anchor.botTask.status].label} task` : undefined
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
              aria-label={`Timeline ${index + 1} of ${anchors.length}: ${anchor.author}${detailParts ? `, ${detailParts}` : ""}`}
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
      {previewAnchor && (
        <TimelinePreviewCard anchor={previewAnchor} topPx={previewTopPx} viewerUserId={viewerUserId} resolveUserName={resolveUserName} />
      )}
    </div>
  )
})

export const MessageTimelineSlot = memo(function MessageTimelineSlot({
  messages, items, viewerUserId, resolveUserName, botTasksByMessageId, scrollRef, containerRef, virtualizerBridge,
  capsuleHeight, scopeKey, embedded, ready, defaultWide, onJump,
}: {
  messages: readonly Msg[]
  items: readonly FlatItem[]
  viewerUserId?: string
  resolveUserName?: (userId: string) => string
  botTasksByMessageId?: ReadonlyMap<string, BotTask>
  scrollRef: RefObject<HTMLDivElement | null>
  containerRef: RefObject<HTMLDivElement | null>
  virtualizerBridge?: VirtualizerScrollBridge
  capsuleHeight: number
  scopeKey: string
  embedded?: boolean
  ready: boolean
  defaultWide: boolean
  onJump: (id: string, seq?: number) => void
}) {
  const breakpoint = useBreakpoint()
  const timeline = useMessageTimeline({
    messages,
    items,
    viewerUserId,
    resolveUserName,
    botTasksByMessageId,
    scrollRef,
    containerRef,
    virtualizerBridge,
    capsuleHeight,
    scopeKey,
    enabled: breakpoint === "desktop" && !embedded,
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
        />
      )}
    </div>
  )
})
