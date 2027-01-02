"use client"

import * as msgs from "#paraglide/messages"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import {
  community_bots_tasks_detail_progress_aria,
} from "#paraglide/messages/community_bots_tasks_detail_progress_aria"
import { community_bots_tasks_load_older } from "#paraglide/messages/community_bots_tasks_load_older"
import { community_bots_tasks_loading_older } from "#paraglide/messages/community_bots_tasks_loading_older"
import { community_bots_tasks_reply_placeholder } from "#paraglide/messages/community_bots_tasks_reply_placeholder"
import {
  community_bots_tasks_reply_unavailable,
} from "#paraglide/messages/community_bots_tasks_reply_unavailable"
import { memo, useCallback, useContext, useMemo, useRef, useState } from "react"
import { messagePreviewText, type CommunityChannelResource, type MentionType } from "@alook/shared"
import { LoaderCircle } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import {
  Composer,
  type ComposerHandle,
  type SendAttachment,
} from "@/components/community/messages/composer/composer"
import type { MentionCandidateSource } from "@/components/community/messages/composer/composer-types"
import type { ReplyTarget } from "@/components/community/messages/list/message-channel-controller-types"
import { VirtualRows } from "@/components/community/messages/list/virtual-cursor-list"
import { ChannelPill, InlineMarkdown } from "@/components/community/messages/markdown/inline-marks"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { Message } from "@/components/community/messages/message"
import { MessageOverlayHostProvider } from "@/components/community/messages/message-overlay-host"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { Button } from "@/components/ui/button"
import {
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import { useDesktopPaneItem } from "@/contexts/community/desktop-pane-context"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useTaskTimelineVirtualizer } from "@/hooks/community/use-bot-task-detail"
import {
  useCanonicalServersById,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import {
  buildTaskDetailTimeline,
  formatTaskTitle,
  partitionTaskBlockersForViewer,
  taskChannelPillMeta,
  type BotTask,
  type BotTaskEvent,
  type BotTaskStatus,
  type TaskDetailMsg,
} from "@/lib/community/models/bot-task"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { copyTextToClipboard } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import { TASK_STATUS_META, TaskStatusBadge, TaskStatusGlyph, TaskWaitingOn } from "./task-status-indicator"

function splitTargetAffixes(template: string): { prefix: string; suffix?: string } {
  const [rawPrefix = "", rawSuffix = ""] = template.split("\u0000")
  const suffix = rawSuffix.trim()
  return { prefix: rawPrefix.trim(), ...(suffix ? { suffix } : {}) }
}

const EMPTY_MEMBERS: Member[] = []
const EVENT_GLYPH: Record<BotTaskEvent["kind"], BotTaskStatus> = {
  blocked: "blocked",
  hold: "hold",
  marked: "running",
  progress: "running",
  resumed: "running",
  done: "done",
}

function resolveEventStatusGlyph(
  kind: BotTaskEvent["kind"],
  isLatestForBot: boolean,
  currentBotStatus: BotTaskStatus | undefined,
  taskStatus: BotTaskStatus,
): BotTaskStatus {
  const raw = EVENT_GLYPH[kind]
  if (raw === "running") {
    const stillRunning = currentBotStatus ? currentBotStatus === "running" : taskStatus === "running"
    return isLatestForBot && stillRunning ? "running" : "done"
  }
  return raw
}
const VALID_CHANNEL_TYPES = new Set<CommunityChannelResource["type"]>([
  "text",
  "dm",
  "group_dm",
  "thread",
  "forum",
])

type TaskSelectedReply = ReplyTarget & { channelId?: string }

export type TaskReplySendInput = {
  content: string
  attachments?: SendAttachment[]
  mentionType?: MentionType
  replyTo?: TaskSelectedReply | null
  targetChannelId?: string
}

export type TaskDecisionCardSubmitInput = {
  messageId: string
  content: string
  nonce: string
  replyToSeq?: number
  targetChannelId?: string
}

type TaskDecisionCardSubmitHandler = (
  input: TaskDecisionCardSubmitInput,
) => Promise<{ replyToId: string | null; queued?: boolean }>

function isConfirmedTaskMessage(m: TaskDetailMsg): boolean {
  return (
    m.seq !== undefined
    && !m.failed
    && !m.deletedAt
    && !m.id.startsWith("temp_")
    && !m.id.startsWith("preview-")
  )
}

function resolveChannelType(
  raw: string | null | undefined,
): CommunityChannelResource["type"] | undefined {
  if (!raw) return undefined
  return VALID_CHANNEL_TYPES.has(raw as CommunityChannelResource["type"])
    ? (raw as CommunityChannelResource["type"])
    : undefined
}

type TaskDetailMessageItemProps = {
  message: TaskDetailMsg
  isSource: boolean
  viewerUserId?: string
  canReply: boolean
  onSelectReply?: (message: TaskDetailMsg) => void
  onSubmitDecisionCard?: TaskDecisionCardSubmitHandler
  onCopy: (message: TaskDetailMsg, selectedText?: string) => void
  onRetry?: (message: TaskDetailMsg) => void
  onDismiss?: (message: TaskDetailMsg) => void
  onJumpReply: (replyToId: string) => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  onOpenProfile?: OpenProfile
  onImageLoad: () => void
}

const TaskDetailMessageItem = memo(function TaskDetailMessageItem({
  message,
  isSource,
  viewerUserId,
  canReply,
  onSelectReply,
  onSubmitDecisionCard,
  onCopy,
  onRetry,
  onDismiss,
  onJumpReply,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  onOpenProfile,
  onImageLoad,
}: TaskDetailMessageItemProps) {
  const renderMsg = useMemo(() => ({ ...message, grouped: false as const }), [message])
  const replyToId = message.replyTo && !message.replyTo.deleted ? message.replyTo.id : undefined
  const handleReply = useCallback(() => onSelectReply?.(message), [message, onSelectReply])
  const handleCopy = useCallback(
    (selectedText?: string) => onCopy(message, selectedText),
    [message, onCopy],
  )
  const handleRetry = useCallback(() => onRetry?.(message), [message, onRetry])
  const handleDismiss = useCallback(() => onDismiss?.(message), [message, onDismiss])
  const handleJump = useCallback(() => {
    if (replyToId) onJumpReply(replyToId)
  }, [onJumpReply, replyToId])
  const handleSubmitDecisionCard = useCallback(
    (decisionMessageId: string, content: string, nonce: string) =>
      onSubmitDecisionCard!({
        messageId: decisionMessageId,
        content,
        nonce,
        ...(typeof message.seq === "number" && message.seq > 0 ? { replyToSeq: message.seq } : {}),
        ...(message.channelId ? { targetChannelId: message.channelId } : {}),
      }),
    [message.channelId, message.seq, onSubmitDecisionCard],
  )
  const confirmed = isConfirmedTaskMessage(message)

  return (
    <div
      data-slot={isSource ? "task-source-message" : "task-reply-message"}
      data-task-message-id={message.id}
      className="min-w-0 px-4 py-1.5"
    >
      <Message
        m={renderMsg}
        avatarSize={32}
        insetToolbar
        viewerUserId={viewerUserId}
        onReply={canReply && onSelectReply && confirmed ? handleReply : undefined}
        onSubmitDecisionCard={
          canReply && onSubmitDecisionCard && confirmed ? handleSubmitDecisionCard : undefined
        }
        onCopy={handleCopy}
        onRetry={message.failed && onRetry ? handleRetry : undefined}
        onDismiss={message.failed && onDismiss ? handleDismiss : undefined}
        onPreviewImage={onPreviewImage}
        onPreviewAttachment={onPreviewAttachment}
        onOpenPage={onOpenPage}
        onOpenProfile={onOpenProfile}
        onImageLoad={onImageLoad}
        onJumpReply={replyToId ? handleJump : undefined}
      />
    </div>
  )
})

type TaskDetailEventItemProps = {
  event: BotTaskEvent
  actionLabel: string
  glyph: BotTaskStatus
  viewerUserId?: string
  onOpenProfile?: OpenProfile
}

const TaskDetailEventItem = memo(function TaskDetailEventItem({
  event,
  actionLabel,
  glyph,
  viewerUserId,
  onOpenProfile,
}: TaskDetailEventItemProps) {
  const rawEventNote = event.note?.trim() || null
  const hasEventBlockers = event.kind === "blocked" && Boolean(event.blockedBy?.length)
  const hasEventHolders = event.kind === "hold" && Boolean(event.holdBy?.length)
  const eventWaitingAffixes = hasEventBlockers
    ? splitTargetAffixes(msgs.community_bots_task_event_waiting_on_target({ target: "\u0000" }))
    : null
  const eventHeldAffixes = hasEventHolders
    ? splitTargetAffixes(msgs.community_bots_task_event_held_by_target({ target: "\u0000" }))
    : null
  const isBlocked = glyph === "blocked"
  return (
    <div
      data-slot="task-progress-event"
      data-testid={`task-event-${event.id}`}
      data-event-glyph={glyph}
      className="flex min-w-0 items-start gap-2 px-4 py-2"
    >
      <span
        data-slot="task-event-status"
        className="inline-flex h-5 w-8 shrink-0 items-center justify-center"
      >
        <TaskStatusGlyph status={glyph} size="md" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div
          data-slot="task-event-header"
          className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-5 text-muted-foreground"
        >
          <span data-slot="task-event-bot-avatar" className="inline-flex shrink-0">
            <Avatar
              label={event.botAvatar || avatarInitial(event.botName)}
              seed={event.botId}
              size={18}
            />
          </span>
          <span className="font-semibold text-foreground">{event.botName}</span>
          <span className={isBlocked ? cn("font-medium", TASK_STATUS_META.blocked.toneClass) : undefined}>
            {actionLabel}
          </span>
          {hasEventBlockers && eventWaitingAffixes && (
            <>
              <span aria-hidden="true" className="text-muted-foreground/65">·</span>
              <TaskWaitingOn
                blockers={event.blockedBy}
                dataSlot="task-event-waiting-on"
                prefix={eventWaitingAffixes.prefix}
                suffix={eventWaitingAffixes.suffix}
                avatarSize={14}
                className="gap-1"
                nameClassName="text-foreground"
              />
            </>
          )}
          {hasEventHolders && eventHeldAffixes && (
            <>
              <span aria-hidden="true" className="text-muted-foreground/65">·</span>
              <TaskWaitingOn
                blockers={event.holdBy}
                dataSlot="task-event-held-by"
                prefix={eventHeldAffixes.prefix}
                suffix={eventHeldAffixes.suffix}
                avatarSize={14}
                className="gap-1"
                nameClassName="text-foreground"
              />
            </>
          )}
          <span aria-hidden="true" className="text-muted-foreground/65">·</span>
          <time
            dateTime={event.createdAt}
            className="shrink-0 whitespace-nowrap font-sans text-xs tabular-nums text-muted-foreground/75"
            suppressHydrationWarning
          >
            {formatRelativeTime(event.createdAt)}
          </time>
        </div>
        {rawEventNote && (
          <div data-slot="task-event-note" className="min-w-0">
            <MessageBody
              text={rawEventNote}
              authorId={event.botId}
              viewerUserId={viewerUserId}
              onOpenProfile={onOpenProfile}
              className={cn(
                "text-sm leading-relaxed",
                isBlocked ? "text-foreground/92" : "text-foreground/78",
              )}
            />
          </div>
        )}
      </div>
    </div>
  )
})

type TaskDetailViewProps = {
  task: BotTask
  sourceMessage?: TaskDetailMsg | null
  replies?: readonly TaskDetailMsg[]
  events?: readonly BotTaskEvent[]
  canReply?: boolean
  replyStatusResolved?: boolean
  reserveHeaderClose?: boolean
  viewerUserId?: string | null
  replyChannelId?: string | null
  threadChannelId?: string | null
  threadArchived?: boolean
  hasMoreOlder?: boolean
  isLoadingOlder?: boolean
  onLoadOlder?: () => void
  members?: Member[]
  mentionCandidates?: MentionCandidateSource
  initialReplyTarget?: TaskSelectedReply | null
  onJumpToMessage?: (task: BotTask) => void
  onAcceptSend?: (input: TaskReplySendInput) => boolean
  onSubmitDecisionCard?: TaskDecisionCardSubmitHandler
  onRetryMessage?: (message: TaskDetailMsg) => void
  onDismissMessage?: (message: TaskDetailMsg) => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  onOpenProfile?: OpenProfile
  className?: string
}

export function TaskDetailView({
  task,
  sourceMessage = null,
  replies = [],
  events = [],
  canReply = true,
  replyStatusResolved = true,
  reserveHeaderClose = false,
  viewerUserId = null,
  replyChannelId,
  threadChannelId = null,
  threadArchived = false,
  hasMoreOlder = false,
  isLoadingOlder = false,
  onLoadOlder,
  members = EMPTY_MEMBERS,
  mentionCandidates,
  initialReplyTarget = null,
  onJumpToMessage,
  onAcceptSend,
  onSubmitDecisionCard,
  onRetryMessage,
  onDismissMessage,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  onOpenProfile,
  className,
}: TaskDetailViewProps) {
  const routeFrame = useContext(CommunityRouteContext)
  const detectedBreakpoint = useBreakpoint()
  const desktopPaneItem = useDesktopPaneItem()
  const isDesktop = Boolean(desktopPaneItem) || (routeFrame?.breakpoint ?? detectedBreakpoint) === "desktop"
  const serversById = useCanonicalServersById()
  const registry = useOptionalCommunityDbRegistry()
  const serverName =
    (task.serverId ? serversById.get(task.serverId)?.name : undefined)
    ?? task.serverName
    ?? undefined
  const timeline = useMemo(
    () => buildTaskDetailTimeline(hasMoreOlder ? null : sourceMessage, replies, events),
    [events, hasMoreOlder, replies, sourceMessage],
  )
  const latestEventIdByBot = useMemo(() => {
    const latest = new Map<string, string>()
    for (const item of timeline) {
      if (item.kind === "event") latest.set(item.event.botId, item.event.id)
    }
    return latest
  }, [timeline])
  const participantStatusByBot = useMemo(() => {
    const statuses = new Map<string, BotTaskStatus>()
    for (const participant of task.participants) statuses.set(participant.botId, participant.status)
    return statuses
  }, [task.participants])
  const pill = taskChannelPillMeta(task, serverName)
  const cleanTitle = useMemo(() => formatTaskTitle(task), [task])
  const composerRef = useRef<ComposerHandle>(null)
  const [replyState, setReplyState] = useState<{ taskId: string; target: TaskSelectedReply | null }>(
    () => ({ taskId: task.messageId, target: initialReplyTarget }),
  )
  const activeReplyTarget = replyState.taskId === task.messageId ? replyState.target : initialReplyTarget
  const effectiveReplyChannelId = replyChannelId === undefined ? task.channelId : replyChannelId

  const {
    viewportRef,
    captureAnchor,
    onScroll: handleViewportScroll,
    scrollToBottom,
    handleImageLoad,
    virtualizer: timelineVirtualizer,
  } = useTaskTimelineVirtualizer({
    taskId: task.messageId,
    timeline,
    hasMoreOlder,
    isLoadingOlder,
    onLoadOlder,
  })

  const isRepliableChannel = useCallback(
    (channelId?: string | null): boolean => {
      if (!effectiveReplyChannelId) return false
      if (!channelId) return true
      return (
        channelId === effectiveReplyChannelId
        || Boolean(threadChannelId && !threadArchived && channelId === threadChannelId)
      )
    },
    [effectiveReplyChannelId, threadArchived, threadChannelId],
  )

  const toReplyTarget = useCallback(
    (m: TaskDetailMsg, fallbackAuthor: string, fallbackChannelId?: string): TaskSelectedReply => {
      const targetChannel = m.channelId ?? fallbackChannelId
      return {
        id: m.id,
        ...(typeof m.seq === "number" && m.seq > 0 ? { seq: m.seq } : {}),
        ...(m.authorId ? { authorId: m.authorId } : {}),
        authorName:
          (m.authorId ? registry?.collections.profiles.get(m.authorId)?.name : undefined)
          ?? m.authorName
          ?? fallbackAuthor,
        text: messagePreviewText(m),
        ...(targetChannel ? { channelId: targetChannel } : {}),
      }
    },
    [registry],
  )

  const handleCopyMessage = useCallback((message: TaskDetailMsg, selectedText?: string) => {
    const text = selectedText?.trim() || message.content?.trim() || ""
    if (text) void copyTextToClipboard(text).catch(() => undefined)
  }, [])

  const handleSelectReply = useCallback(
    (message: TaskDetailMsg) => {
      if (!isRepliableChannel(message.channelId)) return
      setReplyState({
        taskId: task.messageId,
        target: toReplyTarget(
          message,
          msgs.community_shell_inbox_unknown_user(),
          effectiveReplyChannelId ?? undefined,
        ),
      })
      composerRef.current?.focusEditor()
    },
    [effectiveReplyChannelId, isRepliableChannel, task.messageId, toReplyTarget],
  )

  const handleCancelReply = useCallback(
    () => setReplyState({ taskId: task.messageId, target: null }),
    [task.messageId],
  )

  const defaultScopeServerId = task.serverId ?? null
  const handleOpenProfile = useMemo<OpenProfile | undefined>(() => {
    if (onOpenProfile) {
      return (name, event, discriminator, userId, scopeServerId = defaultScopeServerId) => {
        onOpenProfile(name, event, discriminator, userId, scopeServerId)
      }
    }
    if (!registry) return undefined
    return (name, event, discriminator, userId, scopeServerId = defaultScopeServerId) => {
      registry.runtime.ui.get().uiHandlers.openProfile?.(name, event, discriminator, userId, scopeServerId)
    }
  }, [defaultScopeServerId, onOpenProfile, registry])

  const handleJumpReply = useCallback(
    (replyToId: string) => {
      const selector = `[data-task-message-id="${CSS.escape(replyToId)}"]`
      const target = viewportRef.current?.querySelector<HTMLElement>(selector)
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" })
        return
      }
      const idx = timeline.findIndex((item) => item.kind === "message" && item.message.id === replyToId)
      if (idx >= 0) {
        timelineVirtualizer.scrollToIndex(idx, { align: "center", behavior: "smooth" })
        return
      }
      onJumpToMessage?.(task)
    },
    [onJumpToMessage, task, timeline, timelineVirtualizer, viewportRef],
  )

  const resolveDefaultReplyTo = useCallback((): TaskSelectedReply | null => {
    if (!effectiveReplyChannelId) return null
    for (let i = replies.length - 1; i >= 0; i -= 1) {
      const c = replies[i]!
      if (isConfirmedTaskMessage(c) && (!c.channelId || c.channelId === effectiveReplyChannelId)) {
        return toReplyTarget(c, "", effectiveReplyChannelId)
      }
    }
    if ((sourceMessage?.channelId ?? task.channelId) !== effectiveReplyChannelId) return null
    const fallbackSeq = typeof task.messageSeq === "number" && task.messageSeq > 0 ? { seq: task.messageSeq } : {}
    return sourceMessage
      ? { ...fallbackSeq, ...toReplyTarget(sourceMessage, "", effectiveReplyChannelId), id: task.messageId }
      : {
          id: task.messageId,
          ...fallbackSeq,
          authorName: "",
          text: cleanTitle,
          channelId: effectiveReplyChannelId,
        }
  }, [
    cleanTitle,
    effectiveReplyChannelId,
    replies,
    sourceMessage,
    task.channelId,
    task.messageId,
    task.messageSeq,
    toReplyTarget,
  ])

  const handleAcceptSend = useCallback(
    (markdown: string, attachments?: SendAttachment[], mentionType?: MentionType): boolean => {
      if (!onAcceptSend) return false
      const resolvedReplyTo = activeReplyTarget ?? resolveDefaultReplyTo()
      const targetChannelId = resolvedReplyTo?.channelId ?? effectiveReplyChannelId ?? undefined
      const accepted = onAcceptSend({
        content: markdown,
        ...(attachments?.length ? { attachments } : {}),
        ...(mentionType ? { mentionType } : {}),
        replyTo: resolvedReplyTo,
        ...(targetChannelId ? { targetChannelId } : {}),
      })
      if (accepted) {
        setReplyState({ taskId: task.messageId, target: null })
        scrollToBottom()
      }
      return accepted
    },
    [
      activeReplyTarget,
      effectiveReplyChannelId,
      onAcceptSend,
      resolveDefaultReplyTo,
      scrollToBottom,
      task.messageId,
    ],
  )

  const composerReplyingTo = useMemo(
    () =>
      activeReplyTarget
        ? {
            authorId: activeReplyTarget.authorId,
            authorName: activeReplyTarget.authorName,
            text: activeReplyTarget.text,
          }
        : undefined,
    [activeReplyTarget],
  )

  const composerTargetChannelId = activeReplyTarget?.channelId ?? effectiveReplyChannelId
  const composerChannelType = resolveChannelType(
    composerTargetChannelId && composerTargetChannelId !== task.channelId
      ? "thread"
      : task.channelType,
  )

  const showHeaderTitle = hasMoreOlder || !sourceMessage
  const { otherNamed: headerOtherBlockers } = partitionTaskBlockersForViewer(task, viewerUserId)
  const hasHeaderBlockers = headerOtherBlockers.length > 0
  const hasHeaderHolders = task.status === "hold" && Boolean(task.holdBy?.length)
  const headerHeldAffixes = hasHeaderHolders
    ? splitTargetAffixes(msgs.community_bots_tasks_held_by_target({ target: "\u0000" }))
    : null
  const hasHeaderActors = task.participants.length > 0 || hasHeaderBlockers || hasHeaderHolders

  return (
    <div
      data-slot="task-detail-view"
      data-testid={`task-detail-${task.id}`}
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
        className,
      )}
    >
      <header
        data-slot="task-detail-header"
        className="flex shrink-0 flex-col gap-1.5 px-4 pt-3 pb-2.5"
      >
        <div data-slot="task-detail-source" className="flex min-w-0 flex-col gap-1">
          <div className={cn("flex min-h-7 min-w-0 items-center gap-2", reserveHeaderClose && "pr-9")}>
            <ChannelPill
              state="ready"
              showIcon={pill.showIcon}
              icon={pill.icon ?? "channel"}
              serverPrefix={pill.serverPrefix}
              seqSuffix={task.messageSeq}
              testId="task-detail-jump"
              onClick={onJumpToMessage ? () => onJumpToMessage(task) : undefined}
            >
              {pill.label}
            </ChannelPill>
            <TaskStatusBadge status={task.status} blockedBy={task.blockedBy} viewerUserId={viewerUserId} />
          </div>

          {showHeaderTitle && (
            <h2 className="wrap-anywhere text-sm font-semibold leading-snug tracking-tight text-foreground">
              <InlineMarkdown text={cleanTitle} />
            </h2>
          )}
        </div>

        <div
          data-slot="task-detail-execution"
          className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
        >
          {task.participants.length > 0 && (
            <div data-slot="task-detail-participants" className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {task.participants.map((p) => (
                <span key={p.botId} className="inline-flex items-center gap-1.5 text-foreground/85">
                  <Avatar label={p.botAvatar || avatarInitial(p.botName)} seed={p.botId} size={16} />
                  <span className="font-medium">{p.botName}</span>
                  {(task.participants.length > 1 || p.status !== task.status) && (
                    <TaskStatusGlyph status={p.status} size="sm" />
                  )}
                </span>
              ))}
            </div>
          )}
          {hasHeaderBlockers && (
            <>
              {task.participants.length > 0 && (
                <span aria-hidden="true" className="text-muted-foreground/65">·</span>
              )}
              <TaskWaitingOn
                blockers={task.blockedBy}
                viewerUserId={viewerUserId}
                dataSlot="task-detail-waiting-on"
                avatarSize={14}
                className="text-xs text-muted-foreground"
                nameClassName="text-foreground"
              />
            </>
          )}
          {hasHeaderHolders && headerHeldAffixes && (
            <>
              {task.participants.length > 0 && (
                <span aria-hidden="true" className="text-muted-foreground/65">·</span>
              )}
              <TaskWaitingOn
                blockers={task.holdBy}
                prefix={headerHeldAffixes.prefix}
                suffix={headerHeldAffixes.suffix}
                dataSlot="task-detail-held-by"
                avatarSize={14}
                className="text-xs text-muted-foreground"
                nameClassName="text-foreground"
              />
            </>
          )}
          {hasHeaderActors && (
            <span aria-hidden="true" className="text-muted-foreground/65">·</span>
          )}
          <time
            dateTime={task.updatedAt}
            className="shrink-0 whitespace-nowrap font-sans text-xs tabular-nums text-muted-foreground/80"
            suppressHydrationWarning
          >
            {formatRelativeTime(task.updatedAt)}
          </time>
        </div>
      </header>

      <ScrollAreaRoot className="min-h-0 flex-1">
        <ScrollAreaViewport
          ref={viewportRef}
          onScroll={handleViewportScroll}
          aria-label={community_bots_tasks_detail_progress_aria()}
          className="h-full w-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4"
        >
          <MessageOverlayHostProvider>
            <ScrollAreaContent className="flex flex-col py-2">
              {hasMoreOlder && onLoadOlder && (
                <div data-slot="task-load-older" className="flex justify-center px-4 py-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={isLoadingOlder}
                    data-testid="task-load-older"
                    onClick={() => {
                      captureAnchor()
                      onLoadOlder()
                    }}
                    className="h-8 gap-2 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {isLoadingOlder && (
                      <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" />
                    )}
                    <span>
                      {isLoadingOlder
                        ? community_bots_tasks_loading_older()
                        : community_bots_tasks_load_older()}
                    </span>
                  </Button>
                </div>
              )}
              <VirtualRows
                items={timeline}
                virtualizer={timelineVirtualizer}
                containerAttributes={{ "data-slot": "task-timeline-list" }}
                renderItem={(item) => {
                  if (item.kind === "message") {
                    const repliable = Boolean(canReply && isRepliableChannel(item.message.channelId))
                    const itemCanReply = Boolean(repliable && onAcceptSend)
                    return (
                      <TaskDetailMessageItem
                        message={item.message}
                        isSource={item.isSource}
                        viewerUserId={viewerUserId ?? undefined}
                        canReply={repliable}
                        onSelectReply={itemCanReply ? handleSelectReply : undefined}
                        onSubmitDecisionCard={repliable ? onSubmitDecisionCard : undefined}
                        onCopy={handleCopyMessage}
                        onRetry={onRetryMessage}
                        onDismiss={onDismissMessage}
                        onJumpReply={handleJumpReply}
                        onPreviewImage={onPreviewImage}
                        onPreviewAttachment={onPreviewAttachment}
                        onOpenPage={onOpenPage}
                        onOpenProfile={handleOpenProfile}
                        onImageLoad={handleImageLoad}
                      />
                    )
                  }
                  const isLatestForBot = latestEventIdByBot.get(item.event.botId) === item.event.id
                  const currentBotStatus = participantStatusByBot.get(item.event.botId)
                  const glyph = resolveEventStatusGlyph(
                    item.event.kind,
                    isLatestForBot,
                    currentBotStatus,
                    task.status,
                  )
                  return (
                    <TaskDetailEventItem
                      event={item.event}
                      actionLabel={item.actionLabel}
                      glyph={glyph}
                      viewerUserId={viewerUserId ?? undefined}
                      onOpenProfile={handleOpenProfile}
                    />
                  )
                }}
              />
            </ScrollAreaContent>
          </MessageOverlayHostProvider>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>

      {canReply && onAcceptSend ? (
        <div
          data-slot="task-detail-composer"
          data-message-controls=""
          data-swipe-ignore=""
          className="shrink-0"
        >
          <Composer
            ref={composerRef}
            mode="chat"
            sendContract="accepted"
            enableMemes
            channel={pill.label}
            channelType={composerChannelType}
            context={task.channelType === "dm" ? "dm" : "channel"}
            members={members}
            mentionCandidates={mentionCandidates}
            draftKey={`task/${task.messageId}`}
            replyingTo={composerReplyingTo}
            onCancelReply={composerReplyingTo ? handleCancelReply : undefined}
            onAcceptSend={handleAcceptSend}
            autoFocus={isDesktop}
            preserveFocusOnSend={true}
            placeholder={community_bots_tasks_reply_placeholder({
              name: task.participants[0]?.botName ?? community_bots_privacy_bot_label().toLowerCase(),
            })}
            outerClassName="relative px-3 pb-3 pt-2"
          />
        </div>
      ) : replyStatusResolved && !canReply ? (
        <p
          data-slot="task-detail-reply-disabled"
          className="shrink-0 px-4 py-2.5 text-center text-xs text-muted-foreground"
        >
          {community_bots_tasks_reply_unavailable()}
        </p>
      ) : null}
    </div>
  )
}
