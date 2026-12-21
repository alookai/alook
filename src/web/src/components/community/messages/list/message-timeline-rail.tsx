"use client"

import { memo, useCallback, useMemo, useRef, type KeyboardEvent } from "react"
import { messagePreviewText } from "@alook/shared"
import type { MessageTimelineState } from "@/hooks/community/use-message-timeline"
import type { TimelineAnchor, TimelineParticipant } from "@/lib/community/messages/message-timeline"
import type { Msg, RenderMsg } from "@/lib/community/models/message"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import { avatarInitial } from "@/lib/community/media/avatar"
import { useCanonicalCommunityIdentity } from "@/lib/community-db/projections"
import { Message } from "../message"

function toRootPreviewMsg(anchor: TimelineAnchor): RenderMsg {
  if (anchor.rootMessage) {
    return { ...anchor.rootMessage, grouped: false, replyTo: undefined, reactions: undefined, thread: undefined }
  }
  return {
    id: anchor.id,
    type: "chat",
    seq: anchor.seq,
    authorId: anchor.externalAuthorId,
    authorName: anchor.author,
    content: anchor.externalText?.trim() || "Referenced message",
    createdAt: anchor.createdAt,
    grouped: false,
  }
}

function latestReplySnippet(message: Msg | undefined): string | undefined {
  if (!message) return undefined
  const text = messagePreviewText(message).trim()
  if (text) return text
  const count = message.attachments?.length ?? 0
  return count === 1 ? "Attachment" : count > 1 ? `${count} attachments` : undefined
}

function TimelineParticipantAvatar({ participant }: { participant: TimelineParticipant }) {
  const profile = useCanonicalCommunityIdentity(participant.id)
  const name = participant.id ? (profile?.name ?? participant.name) : participant.name
  const label = participant.id
    ? (profile?.avatar ?? participant.avatar ?? avatarInitial(name))
    : (participant.avatar ?? avatarInitial(name))
  return (
    <span className="inline-flex shrink-0 rounded-full ring-2 ring-(--tn-surface,var(--popover))">
      <Avatar label={label} seed={participant.id} size={18} />
    </span>
  )
}

export const MessageTimelineRail = memo(function MessageTimelineRail({
  timeline,
  capsuleHeight,
  viewerUserId,
  resolveUserName,
}: {
  timeline: MessageTimelineState
  capsuleHeight: number
  viewerUserId?: string
  resolveUserName?: (userId: string) => string
}) {
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const {
    anchors, activeId, highlightedId, focusedId, previewAnchor, previewTopPx, engaged,
    onHoverAnchor, onFocusAnchor, onLeaveRail, onBlurRail, onDismissPreview, onSelectAnchor, onWheelRail,
  } = timeline

  const rovingId = (focusedId && anchors.some((a) => a.id === focusedId) ? focusedId : null)
    ?? (activeId && anchors.some((a) => a.id === activeId) ? activeId : null)
    ?? anchors[0]?.id ?? null

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (anchors.length === 0) return
    const idx = Math.max(0, anchors.findIndex((a) => a.id === rovingId))
    const focusAt = (next: number) => {
      toolbarRef.current?.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')[next]?.focus()
    }
    if (event.key === "ArrowDown") { event.preventDefault(); focusAt(Math.min(anchors.length - 1, idx + 1)) }
    else if (event.key === "ArrowUp") { event.preventDefault(); focusAt(Math.max(0, idx - 1)) }
    else if (event.key === "Home") { event.preventDefault(); focusAt(0) }
    else if (event.key === "End") { event.preventDefault(); focusAt(anchors.length - 1) }
    else if (event.key === "Escape") { event.preventDefault(); onDismissPreview() }
  }, [anchors, onDismissPreview, rovingId])

  const previewData = useMemo(() => {
    if (!previewAnchor) return null
    const replySnippet = latestReplySnippet(previewAnchor.secondaryMessage)
    const threadTitle = !previewAnchor.secondaryMessage ? previewAnchor.threadName : undefined
    return { root: toRootPreviewMsg(previewAnchor), replySnippet, threadTitle }
  }, [previewAnchor])

  if (!timeline.visible || anchors.length === 0) return null

  const hasFooter = Boolean(
    previewAnchor
    && (previewAnchor.summaryLabel || previewAnchor.participants.length > 0 || previewData?.replySnippet || previewData?.threadTitle),
  )

  return (
    <div
      data-slot="message-timeline-rail"
      data-rail-engaged={engaged ? "true" : undefined}
      className="pointer-events-none absolute inset-y-0 right-0 z-30 flex w-7 select-none flex-col items-center justify-center"
      style={capsuleHeight > 0 ? { paddingBottom: capsuleHeight } : undefined}
      onWheel={onWheelRail}
    >
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label="Conversation timeline"
        aria-orientation="vertical"
        className="pointer-events-auto flex w-full flex-col items-end"
        onPointerLeave={onLeaveRail}
        onBlur={(e) => onBlurRail(Boolean(e.relatedTarget && toolbarRef.current?.contains(e.relatedTarget as Node)))}
        onKeyDown={handleKeyDown}
      >
        {anchors.map((anchor, index) => {
          const isActive = anchor.id === activeId
          const summary = anchor.summaryLabel ? `, ${anchor.summaryLabel}` : ""
          return (
            <button
              key={anchor.id}
              type="button"
              data-slot="timeline-tick"
              data-timeline-anchor-id={anchor.id}
              data-active={isActive ? "true" : undefined}
              data-highlighted={anchor.id === highlightedId ? "true" : undefined}
              tabIndex={anchor.id === rovingId ? 0 : -1}
              aria-current={isActive ? "true" : undefined}
              aria-label={`Timeline ${index + 1} of ${anchors.length}: ${anchor.author}${summary}`}
              onPointerEnter={(e) => { if (e.pointerType !== "touch") onHoverAnchor(anchor.id, e.currentTarget) }}
              onFocus={(e) => onFocusAnchor(anchor.id, e.currentTarget, e.currentTarget.matches(":focus-visible"))}
              onClick={() => onSelectAnchor(anchor)}
              className="timeline-tick-btn flex w-full shrink-0 cursor-pointer items-center justify-end pr-1.5 focus-visible:outline-none"
            >
              <span aria-hidden="true" data-slot="timeline-tick-bar" className="timeline-tick-bar block h-0.5 w-5 rounded-full" />
            </button>
          )
        })}
      </div>

      {previewAnchor && previewData && (
        <div
          aria-hidden="true"
          data-slot="timeline-preview-card"
          data-timeline-preview-id={previewAnchor.id}
          className="timeline-preview-card pointer-events-none absolute top-0 right-full z-40 mr-2 w-80 rounded-xl p-3 text-left"
          style={{ transform: `translate3d(0, calc(${previewTopPx}px - 50%), 0)` }}
        >
          <div className="timeline-preview-message min-w-0">
            <Message
              m={previewData.root}
              compact
              readOnly
              hoverCapable={false}
              disableSwipeReply
              avatarSize={28}
              viewerUserId={viewerUserId}
              resolveUserName={resolveUserName}
            />
          </div>

          {hasFooter && (
            <div className="mt-2.5 border-t border-border/50 pt-2">
              {(previewAnchor.participants.length > 0 || previewAnchor.summaryLabel) && (
                <div data-slot="timeline-preview-participants" className="flex items-center gap-2">
                  {previewAnchor.participants.length > 0 && (
                    <div className="flex shrink-0 items-center -space-x-1.5">
                      {previewAnchor.participants.map((participant) => (
                        <TimelineParticipantAvatar key={participant.id ?? participant.name} participant={participant} />
                      ))}
                    </div>
                  )}
                  {previewAnchor.summaryLabel && (
                    <span className="truncate text-xs font-medium text-muted-foreground">{previewAnchor.summaryLabel}</span>
                  )}
                </div>
              )}
              {previewData.replySnippet ? (
                <p className="mt-1.5 truncate text-xs leading-snug text-muted-foreground">
                  {previewAnchor.secondaryAuthor && (
                    <span className="font-medium text-foreground/80">{previewAnchor.secondaryAuthor}: </span>
                  )}
                  {previewData.replySnippet}
                </p>
              ) : previewData.threadTitle ? (
                <div data-slot="timeline-preview-thread-title" className="mt-1.5 flex min-w-0 items-center gap-1.5 text-xs leading-snug text-muted-foreground">
                  <EntityIcon kind="thread" className="size-3 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{previewData.threadTitle}</span>
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  )
})
