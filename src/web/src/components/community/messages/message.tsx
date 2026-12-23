"use client"

import { memo, useRef, useState } from "react"
import { Bot, SmilePlus, MessagesSquare, Pin, Reply, MoreHorizontal, X, Share, ChevronRight, Copy } from "@/components/icons/lucide"
import { MutedSystemEventRow } from "./muted-system-event"
import { mutedSystemEventFromMessage } from "@/lib/community/private-events"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { MessageCell } from "./markdown/renderers/message-cell"
import { MessageReplyPreview } from "./message-reply-preview"
import { Avatar } from "../community-avatar"
import { MessageBody } from "./markdown/message-body"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { MessageAuthorLine } from "./message-author-line"
import { messageExternalLinkTargetFromEventTarget } from "./markdown/message-external-link"
import { BotApprovalCard } from "../social/bot-approval-card"
import { BotCreationRequestCard } from "../social/bot-creation-request-card"
import { ServerSetupRequestCard } from "../social/server-setup-request-card"
import {
  LazyBotTriggerRequestCard as BotTriggerRequestCard,
  LazyEmailSendApprovalCard as EmailSendApprovalCard,
  LazyWorkTurnBlocks as WorkTurnBlocks,
} from "./message-rich-blocks-lazy"
import { BotErrorCard } from "./bot-error-card"
import { ForwardedMessageCard } from "./forwarded-message-card"
import { DecisionCard } from "./decision-card"
import { MessageTaskPill } from "../tasks/message-task-pill"
import type { BotTask } from "@/lib/community/models/bot-task"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { compactRuntimeLabel, formatWorkTurnMetadata } from "@/lib/community/bots/runtime-label"
import { formatWorkTurnFallbackText } from "@/lib/community/messages/format-selected-messages"
import { extractVisibleFinalText } from "@/lib/community/work/work-turn-presentation"
import { EmojiPickerPopover } from "./emoji-picker"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { threadWarmProps } from "@/lib/community/navigation/navigation-metadata"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { hasMessageMenu } from "./message-menu"
import {
  MessageDropdownItemsWithMark,
  useMessageOverlayHost,
  type MessageOverlayHost,
} from "./message-overlay-host"
import { MessageEmbedList } from "./message-embed-list"
import { MessageReactions } from "./message-reactions"
import { useMessageReactionMotion } from "./list/message-update-motion"
import { useMobileAvatarMention } from "./use-mobile-avatar-mention"
import { useMessageInteractions } from "./use-message-interactions"
import {
  StandaloneMessageMenuShell,
  useStandaloneMessageOverlay,
  type StandaloneMessageOverlayController,
} from "./standalone-message-menu-shell"
import {
  createMessageMenuPointAnchor,
  messageCanShare,
  messageEventBelongsToRow,
  messageLinkClickUsesMenu,
  messageLinkPointerType,
  selectionBelongsToRow,
  shouldActivateMessageOverlays,
  shouldAdoptDesktopMenuInput,
  shouldSuppressTouchMenuOpen,
} from "./message-interaction-helpers"
import { messagePreviewText } from "@alook/shared"
import { selectHtmlPreviews } from "@/lib/community/media/html-preview-markdown"
import { selectGenUiPreviews } from "@/lib/community/media/genui-preview-markdown"
import { formatMessageTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { avatarInitial } from "@/lib/community/media/avatar"
import { isWorkAgentApprovalCardMessage, type FileAttachment, type ImagePreview, type RenderMsg } from "@/lib/community/models/message"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { useCanonicalCommunityIdentity } from "@/lib/community-db/projections"

export {
  createMessageMenuPointAnchor,
  messageCanShare,
  messageEventBelongsToRow,
  messageLinkClickUsesMenu,
  messageLinkPointerType,
  selectionBelongsToRow,
  shouldActivateMessageOverlays,
  shouldAdoptDesktopMenuInput,
  shouldSuppressTouchMenuOpen,
}

function InlineReactionAddControl({
  hoverCapable,
  overlayReady,
  onReact,
  onOpenChange,
}: {
  hoverCapable: boolean
  overlayReady: boolean
  onReact: (emoji: string) => void
  onOpenChange: (open: boolean) => void
}) {
  const preview = useCommunityPreviewNavigation()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [pickerMounted, setPickerMounted] = useState(false)

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (nextOpen) setPickerMounted(true)
    onOpenChange(nextOpen)
  }

  const handleOpenChangeComplete = (nextOpen: boolean) => {
    if (!nextOpen && (typeof document === "undefined" || document.activeElement !== triggerRef.current)) {
      setPickerMounted(false)
    }
  }

  const mounted = open || pickerMounted || overlayReady || !hoverCapable
  const reactionAddButton = (
    <Button
      ref={triggerRef}
      type="button"
      variant="secondary"
      size="icon-xs"
      className="h-6 w-7 rounded-md text-muted-foreground hover:text-foreground"
      aria-label="Add reaction"
      onClick={!mounted && !preview ? () => handleOpenChange(true) : undefined}
      onBlur={!open && pickerMounted ? () => setPickerMounted(false) : undefined}
    >
      <SmilePlus className="size-4 text-muted-foreground group-hover/button:text-foreground group-aria-expanded/button:text-foreground" />
    </Button>
  )

  if (!mounted) return reactionAddButton

  const reactionAddPicker = (
    <EmojiPickerPopover
      side="top"
      align="start"
      open={open}
      onPick={onReact}
      onOpenChange={handleOpenChange}
      onOpenChangeComplete={handleOpenChangeComplete}
    >
      {hoverCapable
        ? <TooltipTrigger render={reactionAddButton} />
        : reactionAddButton}
    </EmojiPickerPopover>
  )

  if (!hoverCapable) return reactionAddPicker

  return (
    <Tooltip>
      {reactionAddPicker}
      <TooltipContent>Add reaction</TooltipContent>
    </Tooltip>
  )
}

function MessageHoverToolbar({
  messageId,
  seq,
  grouped,
  hasReplyTo,
  insetToolbar,
  toolbarOpen,
  setToolbarOpen,
  hoverCapable,
  onReact,
  onReply,
  showQuickCopy,
  onCopy,
  canShare,
  onEnterSelect,
  onShareSingle,
  menuHandlers,
}: {
  messageId: string
  seq?: number | null
  grouped?: boolean
  hasReplyTo: boolean
  insetToolbar: boolean
  toolbarOpen: boolean
  setToolbarOpen: (open: boolean) => void
  hoverCapable: boolean
  onReact?: (emoji: string) => void
  onReply?: () => void
  showQuickCopy: boolean
  onCopy?: (selectedText?: string) => void
  canShare: boolean
  onEnterSelect?: () => void
  onShareSingle?: () => void
  menuHandlers: Omit<Parameters<typeof MessageDropdownItemsWithMark>[0], "messageId">
}) {
  const reactButton = (
    <Button variant="ghost" size="icon-sm" data-testid={tid.reactionAdd(messageId)} className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-expanded:text-foreground" aria-label="Add reaction">
      <SmilePlus className="size-4" />
    </Button>
  )
  const moreButton = (
    <Button variant="ghost" size="icon-sm" aria-label="More actions" className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-expanded:text-foreground" />
  )
  return (
    <div data-message-controls="" className={`absolute right-2 z-20 flex items-center gap-1 rounded-lg border border-border/60 bg-card px-2 py-1 shadow-(--e1) transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none ${insetToolbar ? "top-1" : grouped ? "bottom-full" : hasReplyTo ? "top-5" : "-top-2"} ${toolbarOpen ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-0.5 opacity-0 delay-100 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 group-hover:delay-0 focus-within:pointer-events-auto focus-within:translate-y-0 focus-within:opacity-100 focus-within:delay-0"}`}>
      {seq != null && seq > 0 && (
        <span className="mr-0.5 select-none font-mono text-xs text-muted-foreground" aria-label={`Message ${seq}`}>
          <span className="opacity-60">#</span>{seq}
        </span>
      )}
      {onReact && (
        hoverCapable ? (
          <Tooltip>
            <EmojiPickerPopover side="bottom" align="end" onPick={(e) => onReact(e)} onOpenChange={setToolbarOpen}>
              <TooltipTrigger render={reactButton} />
            </EmojiPickerPopover>
            <TooltipContent>Add reaction</TooltipContent>
          </Tooltip>
        ) : (
          <EmojiPickerPopover side="bottom" align="end" onPick={(e) => onReact(e)} onOpenChange={setToolbarOpen}>
            {reactButton}
          </EmojiPickerPopover>
        )
      )}
      {onReply && (
        <IconButton variant="ghost" size="icon-sm" onClick={onReply} className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" tooltip="Reply">
          <Reply className="size-4" />
        </IconButton>
      )}
      {showQuickCopy && onCopy && (
        <IconButton variant="ghost" size="icon-sm" onClick={() => onCopy()} className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" tooltip="Copy text">
          <Copy className="size-4" />
        </IconButton>
      )}
      {canShare && (onEnterSelect || onShareSingle) && (
        <IconButton variant="ghost" size="icon-sm" data-testid={tid.messageShare(messageId)} onClick={onEnterSelect ?? onShareSingle} className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" tooltip="Share messages">
          <Share className="size-4" />
        </IconButton>
      )}
      <DropdownMenu onOpenChange={setToolbarOpen}>
        {hoverCapable ? (
          <Tooltip>
            <DropdownMenuTrigger render={<TooltipTrigger render={moreButton} />}>
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <TooltipContent>More actions</TooltipContent>
          </Tooltip>
        ) : (
          <DropdownMenuTrigger render={moreButton}>
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
        )}
        <DropdownMenuContent align="end" className="w-48">
          <MessageDropdownItemsWithMark messageId={messageId} {...menuHandlers} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

type MessageProps = {
  m: RenderMsg
  bodyKey?: string
  compact?: boolean
  pinned?: boolean
  readOnly?: boolean
  avatarSize?: number
  hideAvatar?: boolean
  hideAuthorName?: boolean
  onOpenThread?: (id: string) => void
  onOpenProfile?: OpenProfile
  onJumpReply?: () => void
  onToggleReaction?: (emoji: string) => void
  onReact?: (emoji: string) => void
  onReply?: () => void
  onMentionAuthor?: () => void
  onPin?: () => void
  onMark?: () => void
  onCreateThread?: () => void
  onCopy?: (selectedText?: string) => void
  onDelete?: () => void
  canModerateDelete?: boolean
  onRetry?: () => void
  onDismiss?: () => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  pageSourceMessageId?: string
  highlighted?: boolean
  resolveUserName?: (userId: string) => string
  onImageLoad?: () => void
  selectMode?: boolean
  selected?: boolean
  onToggleSelect?: () => void
  onEnterSelect?: () => void
  onShareSingle?: () => void
  viewerUserId?: string
  onSubmitDecisionCard?: (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null; queued?: boolean }>
  allowDecisionCardSubmit?: boolean
  liveRespondedUserIds?: readonly string[]
  hoverCapable?: boolean
  disableSwipeReply?: boolean
  insetToolbar?: boolean
  showQuickCopy?: boolean
  workspaceCwd?: string | null
  workAgentRuntime?: string | null
  defaultExpandMemoryUpdate?: boolean
  botTask?: BotTask
  onOpenTask?: (task: BotTask) => void
}

function useMessageRowView({
  props,
  overlayHost,
  standaloneOverlay,
}: {
  props: MessageProps
  overlayHost: MessageOverlayHost | null
  standaloneOverlay?: StandaloneMessageOverlayController
}) {
  const {
    m, bodyKey, compact, pinned, readOnly, avatarSize = 40, hideAvatar = false, hideAuthorName = false, onOpenThread, onOpenProfile, onJumpReply,
    onToggleReaction, onReact, onReply, onMentionAuthor, onPin, onMark, onCreateThread, onCopy, onDelete, canModerateDelete, onRetry, onDismiss,
    onPreviewImage, onPreviewAttachment, onOpenPage, pageSourceMessageId, highlighted, resolveUserName, onImageLoad,
    selectMode, selected, onToggleSelect, onEnterSelect, onShareSingle,
    viewerUserId, onSubmitDecisionCard, allowDecisionCardSubmit, liveRespondedUserIds, hoverCapable = true,
    disableSwipeReply = false, insetToolbar = false, showQuickCopy = false, workspaceCwd, workAgentRuntime,
    botTask, onOpenTask,
  } = props

  const preview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()
  const isWorkAgentApprovalCard = isWorkAgentApprovalCardMessage(m)
  const isWorkAgentRow = Boolean(m.workTurn || isWorkAgentApprovalCard)
  const resolvedWorkAgentRuntime = m.workTurn?.runtime ?? (isWorkAgentApprovalCard ? (workAgentRuntime ?? null) : null)
  const workAgentDisplayName = resolvedWorkAgentRuntime
    ? compactRuntimeLabel(resolvedWorkAgentRuntime)
    : "Work Agent"

  const authorProfile = useCanonicalCommunityIdentity(m.authorId)
  const replyAuthorProfile = useCanonicalCommunityIdentity(m.replyTo?.authorId)
  const authorName = m.authorId
    ? (authorProfile?.name ?? "Deleted user")
    : (m.authorName ?? "Deleted user")
  const authorAvatar = m.authorId
    ? (authorProfile?.avatar ?? avatarInitial(authorName))
    : (m.authorAvatar ?? avatarInitial(authorName))
  const replyAuthorName = m.replyTo?.authorId
    ? (replyAuthorProfile?.name ?? "Deleted user")
    : (m.replyTo?.authorName ?? "Deleted user")
  const visibleContent = m.content ?? ""
  const workTurnVisibleFinalText = m.workTurn ? extractVisibleFinalText(m.workTurn.blocks) : ""
  const htmlPreviewSource = m.approval || m.botCreation || m.serverSetup || m.botTrigger || m.emailSendApproval || m.decisionCard || m.botError
    ? ""
    : m.workTurn
      ? (workTurnVisibleFinalText || visibleContent)
      : visibleContent
  const htmlPreviews = selectHtmlPreviews(htmlPreviewSource, m.attachments)
  const genUiPreviews = selectGenUiPreviews(htmlPreviewSource, m.attachments)
  const reactionGroup = useMessageReactionMotion(m.reactions)

  const forwardedAttachmentIds = m.forwarded
    ? new Set(m.forwarded.items.flatMap((item) => (item.attachments ?? []).map((att) => att.id)))
    : null
  const visibleAttachments = m.attachments?.map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) => !attachment.id || (!htmlPreviews.has(attachment.id) && !genUiPreviews.has(attachment.id) && !forwardedAttachmentIds?.has(attachment.id))) ?? []

  const avatarMention = useMobileAvatarMention({
    onMention: onMentionAuthor,
    onProfileClick: (event) => {
      onOpenProfile?.(authorName, event, undefined, m.authorId)
    },
  })

  const canShare = messageCanShare(m, compact)
  const isOwnMessage = Boolean(viewerUserId && m.authorId === viewerUserId)
  const isOwnBotMessage = Boolean(
    viewerUserId && isViewerOwnedBotProfile(authorProfile, viewerUserId),
  )
  const canDeleteMessage = Boolean(
    onDelete
    && !readOnly
    && !compact
    && !m.deletedAt
    && !m.failed
    && m.seq !== undefined
    && m.type !== "system"
    && (isOwnMessage || isOwnBotMessage || canModerateDelete)
  )
  const workTurnCopyText = m.workTurn
    ? (workTurnVisibleFinalText
      || (m.workTurn.blocks.length === 0 ? visibleContent.trim() : "")
      || formatWorkTurnFallbackText(m.workTurn))
    : undefined
  const effectiveOnCopy = onCopy
    ? m.workTurn
      ? (selectedText?: string) => {
          if (selectedText !== undefined) {
            onCopy(selectedText)
            return
          }
          if (workTurnCopyText) onCopy(workTurnCopyText)
        }
      : onCopy
    : undefined
  const menuHandlers = {
    onAddReaction: onReact ? () => onReact("👍") : undefined,
    onReply,
    onPin,
    pinned,
    onMark,
    onCreateThread: m.thread ? undefined : onCreateThread,
    onCopy: effectiveOnCopy ? () => effectiveOnCopy() : undefined,
    onShare: canShare ? (onEnterSelect ?? onShareSingle) : undefined,
    onDelete: canDeleteMessage ? onDelete : undefined,
  }
  const showMenu = hasMessageMenu(menuHandlers)
  const interactive = !readOnly && !compact && !m.failed && showMenu
  const selectable = Boolean(selectMode && canShare)

  const contextRowRef = useRef<HTMLDivElement | null>(null)
  const interactions = useMessageInteractions({
    messageId: m.id,
    overlayHost,
    standaloneOverlay,
    interactive,
    selectMode,
    selectable,
    hoverCapable,
    isBotCreation: Boolean(m.botCreation || m.serverSetup || m.botTrigger || m.emailSendApproval),
    disableSwipeReply,
    menuHandlers,
    onCopy: effectiveOnCopy,
    onReply,
    onToggleSelect,
    resolveExternalLinkTarget: messageExternalLinkTargetFromEventTarget,
  })

  const canAddReaction = Boolean(onReact) && !readOnly && !compact && !m.failed && !selectMode
  const reactionAddControl = canAddReaction && onReact ? (
    <InlineReactionAddControl
      hoverCapable={hoverCapable}
      overlayReady={interactions.reactionOverlayReady}
      onReact={onReact}
      onOpenChange={interactions.setToolbarOpen}
    />
  ) : undefined

  const row = (
    <div
      data-base-ui-swipe-ignore={interactions.swipeReplyEnabled ? (interactions.pageSwipe.page ? "y" : "x") : undefined}
      data-page-swipe-reply-row=""
      data-msg-read-only={readOnly ? "true" : undefined}
      data-msg-failed={m.failed ? "true" : undefined}
      data-msg-selected={selected ? "true" : undefined}
      data-msg-active-bg={selected || highlighted ? "true" : undefined}
      ref={contextRowRef}
      tabIndex={interactive && interactions.contextMenuEnabled ? -1 : undefined}
      data-message-context-menu={interactive && interactions.contextMenuEnabled ? "true" : undefined}
      className={[
        "group relative -mx-2 -my-1 flex gap-2 rounded-md px-2 py-1 transition-colors",
        interactions.swipeReplyEnabled ? "z-10 touch-pan-y" : "",
        interactions.swipeVisual.active ? "transition-none" : "transition-transform duration-150 ease-out",
        selectable ? "cursor-pointer" : "",
        selected
          ? "bg-primary/14 ring-1 ring-inset ring-primary/35 dark:bg-primary/24 dark:ring-primary/55"
          : highlighted
            ? "bg-primary/10 ring-1 ring-inset ring-primary/25 dark:bg-primary/18 dark:ring-primary/40"
            : selectable
              ? "hover:bg-accent/50 dark:hover:bg-white/6"
              : "hover:bg-accent/40",
      ].join(" ")}
      style={interactions.swipeVisual.offset < 0
        ? { transform: `translate3d(${interactions.swipeVisual.offset}px, 0, 0)` }
        : undefined}
      onPointerEnter={interactions.onPointerEnter}
      onPointerLeave={interactions.onPointerLeave}
      onPointerDownCapture={interactions.onPointerDownCapture}
      onPointerCancelCapture={interactions.onPointerCancelCapture}
      onPointerDown={interactions.onPointerDown}
      onPointerMove={interactions.onPointerMove}
      onPointerUp={interactions.onPointerUp}
      onPointerCancel={interactions.onPointerCancel}
      onLostPointerCapture={interactions.onLostPointerCapture}
      onFocusCapture={interactions.onFocusCapture}
      onBlurCapture={interactions.onBlurCapture}
      onKeyDownCapture={interactions.onKeyDownCapture}
      onTouchStart={interactions.onTouchStart}
      onTouchEnd={interactions.onTouchEnd}
      onTouchCancel={interactions.onTouchCancel}
      onClick={interactions.onClick}
      onClickCapture={interactions.onClickCapture}
      onContextMenu={interactions.onContextMenu}
      onContextMenuCapture={interactions.onContextMenuCapture}
    >
      <MessageCell
        message={m}
        authorName={authorName}
        timestamp={formatMessageTime(m.createdAt)}
        viewerUserId={viewerUserId}
        compact={!!compact}
        grouped={m.grouped}
        selected={!!selected}
        highlighted={!!highlighted}
        onReply={onReply}
        onMentionAuthor={onMentionAuthor}
        onCopy={effectiveOnCopy}
        onReact={onReact}
        onToggleReaction={onToggleReaction}
        onContentResize={onImageLoad}
        slots={{
          actions: (
            interactions.toolbarMounted ? (
              <MessageHoverToolbar
                messageId={m.id}
                seq={m.seq}
                grouped={m.grouped}
                hasReplyTo={Boolean(m.replyTo)}
                insetToolbar={insetToolbar}
                toolbarOpen={interactions.toolbarOpen}
                setToolbarOpen={interactions.setToolbarOpen}
                hoverCapable={hoverCapable}
                onReact={onReact}
                onReply={onReply}
                showQuickCopy={showQuickCopy}
                onCopy={effectiveOnCopy}
                canShare={canShare}
                onEnterSelect={onEnterSelect}
                onShareSingle={onShareSingle}
                menuHandlers={menuHandlers}
              />
            ) : null
          ),
          reply: <MessageReplyPreview reply={m.replyTo} authorName={replyAuthorName} onJump={onJumpReply} avatarSize={avatarSize} hideAvatar={hideAvatar} />,
          avatar: <>
            {hideAvatar ? null : m.grouped ? (
              <div className={avatarSize === 32 ? "w-8 shrink-0" : "w-10 shrink-0"} style={avatarSize !== 40 && avatarSize !== 32 ? { width: avatarSize } : undefined} />
            ) : isWorkAgentRow ? (
              <div
                data-slot="work-turn-avatar"
                className={`grid shrink-0 place-items-center self-start bg-secondary text-foreground transition-transform ${avatarSize <= 32 ? "size-8 rounded-lg" : "size-10 rounded-xl"}`}
              >
                {resolvedWorkAgentRuntime ? (
                  <ProviderLogo provider={resolvedWorkAgentRuntime} className={avatarSize <= 32 ? "size-4" : "size-5"} />
                ) : (
                  <Bot className={avatarSize <= 32 ? "size-4" : "size-5"} />
                )}
              </div>
            ) : readOnly ? (
              <div className="shrink-0 self-start"><Avatar label={authorAvatar} seed={m.authorId ?? m.avatarSeed} size={avatarSize} /></div>
            ) : (
              <button
                type="button"
                {...avatarMention}
                className="shrink-0 self-start rounded-full outline-none select-none [-webkit-touch-callout:none] [-webkit-user-drag:none] focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={onMentionAuthor
                  ? `Open ${authorName} profile; long press to mention`
                  : `Open ${authorName} profile`}
              >
                <Avatar label={authorAvatar} seed={m.authorId ?? m.avatarSeed} size={avatarSize} />
              </button>
            )}
          </>,
          selection: <>
            {m.grouped && selectable && (
              <Checkbox
                checked={selected}
                readOnly
                tabIndex={-1}
                aria-hidden
                data-message-selection-checkbox=""
                className="pointer-events-none absolute top-0 right-0 z-20 border-foreground/35 bg-background/90 after:hidden dark:border-white/40 dark:bg-white/10 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground"
              />
            )}
          </>,
          header: <>
            {!m.grouped && (!hideAuthorName || Boolean(m.createdAt)) && (() => {
              const workTurnMeta = m.workTurn ? formatWorkTurnMetadata(m.workTurn.model, m.workTurn.effort) : null
              return (
                <div
                  data-slot={isWorkAgentRow ? "work-turn-header" : undefined}
                  className={`relative flex min-w-0 ${isWorkAgentRow ? "h-6 items-center" : "items-baseline"} gap-2${selectable ? " pr-6" : ""}`}
                >
                  <MessageAuthorLine
                    authorName={isWorkAgentRow ? workAgentDisplayName : authorName}
                    hideAuthor={hideAuthorName}
                    onAuthorClick={readOnly || isWorkAgentRow ? undefined : (e) => onOpenProfile?.(authorName, e, undefined, m.authorId)}
                    color={m.color ?? "var(--foreground)"}
                    variant={avatarSize < 40 ? "compact" : "message"}
                    metadata={workTurnMeta?.label}
                    metadataTitle={workTurnMeta?.title}
                    timestamp={formatMessageTime(m.createdAt)}
                    timestampProps={{ dateTime: m.createdAt }}
                  />
                  {selectable && (
                    <Checkbox
                      checked={selected}
                      readOnly
                      tabIndex={-1}
                      aria-hidden
                      data-message-selection-checkbox=""
                      className="pointer-events-none absolute top-1/2 right-0 z-20 -translate-y-1/2 border-foreground/35 bg-background/90 after:hidden dark:border-white/40 dark:bg-white/10 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground"
                    />
                  )}
                </div>
              )
            })()}
          </>,
          content: <>
            {m.botCreation ? (
              <BotCreationRequestCard key={m.botCreation.requestId} request={m.botCreation} messageId={m.id} viewerUserId={readOnly ? undefined : viewerUserId} onOpenProfile={onOpenProfile} />
            ) : m.serverSetup ? (
              <ServerSetupRequestCard key={m.serverSetup.requestId} request={m.serverSetup} messageId={m.id} viewerUserId={readOnly ? undefined : viewerUserId} onOpenProfile={onOpenProfile} />
            ) : m.botTrigger ? (
              <BotTriggerRequestCard key={m.botTrigger.requestId} request={m.botTrigger} messageId={m.id} viewerUserId={readOnly ? undefined : viewerUserId} />
            ) : m.emailSendApproval ? (
              <EmailSendApprovalCard key={m.emailSendApproval.approvalId} embed={m.emailSendApproval} messageId={m.id} botName={authorName} canDecide={!readOnly && isOwnBotMessage && m.emailSendApproval.botId === m.authorId} />
            ) : m.approval ? (
              <BotApprovalCard approval={m.approval} readOnly={readOnly} />
            ) : m.decisionCard ? (
              <DecisionCard
                key={m.id}
                card={m.decisionCard}
                messageId={m.id}
                authorId={m.authorId}
                viewerUserId={viewerUserId}
                onSubmit={readOnly && !allowDecisionCardSubmit ? undefined : onSubmitDecisionCard}
                liveRespondedUserIds={liveRespondedUserIds}
                onOpenProfile={readOnly ? undefined : onOpenProfile}
                compact={compact}
              />
            ) : m.botError ? (
              <BotErrorCard key={m.id} card={m.botError} readOnly={readOnly} />
            ) : m.workTurn ? (
              <WorkTurnBlocks
                messageId={m.id}
                authorId={m.authorId}
                onOpenProfile={onOpenProfile}
                perspective={
                  viewerUserId
                    ? m.authorId === viewerUserId ? "sender" : "recipient"
                    : "neutral"
                }
                blocks={m.workTurn.blocks}
                attachments={m.attachments}
                fallbackText={m.workTurn.status === "failed" ? undefined : visibleContent}
                status={m.workTurn.status}
                error={m.workTurn.error}
                durationMs={m.workTurn.durationMs}
                workspaceCwd={workspaceCwd}
              />
            ) : (
              <>
                {visibleContent && (
                  <MessageBody
                    key={bodyKey ?? m.id}
                    messageId={m.id}
                    authorId={m.authorId}
                    viewerUserId={viewerUserId}
                    text={visibleContent}
                    attachments={m.attachments}
                    readOnly={readOnly}
                    onOpenProfile={onOpenProfile}
                    onSubmitReply={readOnly && !allowDecisionCardSubmit ? undefined : onSubmitDecisionCard}
                    perspective={
                      viewerUserId
                        ? m.authorId === viewerUserId ? "sender" : "recipient"
                        : "neutral"
                    }
                  />
                )}
                {m.forwarded && (
                  <ForwardedMessageCard
                    messageId={m.id}
                    card={m.forwarded}
                    attachments={m.attachments}
                    readOnly={readOnly}
                    selectMode={selectMode}
                  />
                )}
              </>
            )}

            <MessageEmbedList
              message={m}
              visibleAttachments={visibleAttachments}
              pageSourceMessageId={pageSourceMessageId}
              selectMode={selectMode}
              onPreviewImage={onPreviewImage}
              onPreviewAttachment={onPreviewAttachment}
              onOpenPage={onOpenPage}
              onImageLoad={onImageLoad}
            />
          </>,
          footer: <>
            {m.reactions && (
              <div ref={reactionGroup} className={m.reactions.length ? undefined : "sr-only"}>
                <MessageReactions
                  messageId={m.id}
                  authorId={m.authorId}
                  authorName={authorName}
                  authorAvatar={authorAvatar}
                  createdAt={m.createdAt}
                  messagePreview={m.decisionCard || m.botError ? messagePreviewText(m) : visibleContent}
                  attachments={m.attachments}
                  onOpenProfile={readOnly ? undefined : onOpenProfile}
                  perspective={
                    viewerUserId
                      ? m.authorId === viewerUserId ? "sender" : "recipient"
                      : "neutral"
                  }
                  reactions={m.reactions}
                  hoverCapable={hoverCapable}
                  tooltipActive={interactions.reactionOverlayReady}
                  onToggleReaction={onToggleReaction}
                  resolveUserName={resolveUserName}
                  trailingControl={m.reactions.length ? reactionAddControl : undefined}
                />
              </div>
            )}

            {botTask && !compact && (
              <MessageTaskPill task={botTask} onOpen={onOpenTask} />
            )}

            {m.thread && !compact && onOpenThread && (
              <div className="-mt-0.5 flex w-full min-w-0 items-start gap-1">
                <span
                  aria-hidden="true"
                  className="ml-1 h-3.5 w-3 shrink-0 rounded-bl-md border-b-2 border-l-2 border-border/80"
                />
                <button
                  type="button"
                  data-testid={tid.threadIndicator(m.id)}
                  {...threadWarmProps(registry, m.thread.id, preview)}
                  onClick={() => onOpenThread(m.thread!.id)}
                  className="group/thread relative flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border/60 bg-muted/45 px-2.5 py-1 text-left text-xs transition-colors hover:border-border hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none before:absolute before:-inset-y-2 before:inset-x-0 before:content-[''] sm:before:hidden"
                >
                  <MessagesSquare className="size-3.5 shrink-0 text-primary" />
                  <span className="shrink-0 whitespace-nowrap font-medium text-primary">
                    {m.thread.messageCount} {m.thread.messageCount === 1 ? "reply" : "replies"}
                  </span>
                  <span className="inline-grid min-w-0 grid-cols-[minmax(0,auto)] items-center">
                    {m.thread.lastReplyAt ? (
                      <>
                        <span
                          data-thread-pill-last-reply=""
                          className="col-start-1 row-start-1 min-w-0 truncate text-muted-foreground transition-opacity duration-100 motion-reduce:transition-none group-hover/thread:opacity-0"
                          suppressHydrationWarning
                        >
                          · Last reply {formatMessageTime(m.thread.lastReplyAt)}
                        </span>
                        <span
                          aria-hidden="true"
                          data-thread-pill-cta=""
                          className="col-start-1 row-start-1 min-w-0 truncate whitespace-nowrap text-muted-foreground opacity-0 transition-opacity duration-100 motion-reduce:transition-none group-hover/thread:opacity-100"
                        >
                          · View thread
                        </span>
                      </>
                    ) : (
                      <span
                        data-thread-pill-cta=""
                        className="col-start-1 row-start-1 min-w-0 truncate whitespace-nowrap text-muted-foreground"
                      >
                        · View thread
                      </span>
                    )}
                  </span>
                  {m.thread.pinnedAt && (
                    <Pin
                      data-testid={tid.messageThreadPinnedBadge(m.thread.id)}
                      aria-label="Pinned"
                      className="size-3 shrink-0 text-primary"
                    />
                  )}
                  <ChevronRight
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none group-hover/thread:translate-x-0.5 group-hover/thread:text-foreground"
                  />
                </button>
              </div>
            )}

            {m.failed && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
                <Button variant="ghost" size="sm" onClick={onRetry} className="h-auto min-h-11 items-center gap-2 p-2 text-xs whitespace-normal sm:min-h-0">
                  <X className="size-3.5" /> Message failed to send. Click to retry.
                </Button>
                {onDismiss && (
                  <Button variant="ghost" size="sm" onClick={onDismiss} className="h-auto min-h-11 p-2 text-xs text-muted-foreground sm:min-h-0">
                    Dismiss
                  </Button>
                )}
              </div>
            )}
          </>,
        }}
      />
    </div>
  )

  return {
    row,
    interactive,
    swipeReplyEnabled: interactions.swipeReplyEnabled,
    swipeVisual: interactions.swipeVisual,
    touchMenuActive: interactions.touchMenuActive,
    contextMenuEnabled: interactions.contextMenuEnabled,
    contextRowRef,
    menuHandlers,
    effectiveOnCopy,
  }
}

function HostedMessageRow({
  props,
  overlayHost,
}: {
  props: MessageProps
  overlayHost: MessageOverlayHost
}) {
  const { row, interactive, swipeReplyEnabled, swipeVisual } = useMessageRowView({
    props,
    overlayHost,
  })

  if (!interactive) return row

  return (
    <div className="relative">
      {swipeReplyEnabled && (
        <div
          aria-hidden
          data-mobile-reply-affordance
          data-threshold-crossed={swipeVisual.crossed || undefined}
          className="pointer-events-none absolute inset-y-0 right-0 z-0 flex w-14 items-center justify-center text-muted-foreground"
          style={{
            opacity: Math.min(1, -swipeVisual.offset / 48),
            ...(swipeVisual.offset < 0
              ? { transform: `translate3d(${Math.max(0, 48 + swipeVisual.offset)}px, 0, 0)` }
              : {}),
          }}
        >
          <Reply className="size-5" />
        </div>
      )}
      {row}
    </div>
  )
}

function StandaloneMessageRow({ props }: { props: MessageProps }) {
  const standalone = useStandaloneMessageOverlay()
  const view = useMessageRowView({
    props,
    overlayHost: null,
    standaloneOverlay: standalone.controller,
  })
  return (
    <StandaloneMessageMenuShell
      messageId={props.m.id}
      grouped={props.m.grouped}
      selectMode={props.selectMode}
      onCopy={view.effectiveOnCopy}
      row={view.row}
      interactive={view.interactive}
      swipeReplyEnabled={view.swipeReplyEnabled}
      swipeVisual={view.swipeVisual}
      touchMenuActive={view.touchMenuActive}
      contextMenuEnabled={view.contextMenuEnabled}
      contextRowRef={view.contextRowRef}
      menuHandlers={view.menuHandlers}
      shellState={standalone.shellState}
    />
  )
}

function DeletedMessageRow({
  m,
  compact,
  avatarSize = 40,
  hideAvatar = false,
  onOpenThread,
}: Pick<MessageProps, "m" | "compact" | "avatarSize" | "hideAvatar" | "onOpenThread">) {
  const preview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()
  return (
    <div
      data-msg-deleted="true"
      data-testid={tid.messageDeleted(m.id)}
      className="relative -mx-2 -my-1 flex gap-2 rounded-md px-2 py-1"
    >
      {!hideAvatar && (
        <div
          aria-hidden="true"
          className={avatarSize === 32 ? "w-8 shrink-0" : "w-10 shrink-0"}
          style={avatarSize !== 40 && avatarSize !== 32 ? { width: avatarSize } : undefined}
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="text-sm italic text-muted-foreground">This message was deleted</p>
        {m.thread && !compact && onOpenThread && (
          <div className="flex w-full min-w-0 items-start gap-1">
            <span
              aria-hidden="true"
              className="ml-1 h-3.5 w-3 shrink-0 rounded-bl-md border-b-2 border-l-2 border-border/80"
            />
            <button
              type="button"
              data-testid={tid.threadIndicator(m.id)}
              {...threadWarmProps(registry, m.thread.id, preview)}
              onClick={() => onOpenThread(m.thread!.id)}
              className="group/thread relative flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border/60 bg-muted/45 px-2.5 py-1 text-left text-xs transition-colors hover:border-border hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none before:absolute before:-inset-y-2 before:inset-x-0 before:content-[''] sm:before:hidden"
            >
              <MessagesSquare className="size-3.5 shrink-0 text-primary" />
              <span className="shrink-0 whitespace-nowrap font-medium text-primary">
                {m.thread.messageCount} {m.thread.messageCount === 1 ? "reply" : "replies"}
              </span>
              <span className="text-muted-foreground">View thread</span>
              {m.thread.pinnedAt && (
                <Pin
                  data-testid={tid.messageThreadPinnedBadge(m.thread.id)}
                  aria-label="Pinned"
                  className="size-3 shrink-0 text-primary"
                />
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function MessageImpl(props: MessageProps) {
  const overlayHost = useMessageOverlayHost()

  if (props.m.deletedAt) {
    return (
      <DeletedMessageRow
        m={props.m}
        compact={props.compact}
        avatarSize={props.avatarSize}
        hideAvatar={props.hideAvatar}
        onOpenThread={props.onOpenThread}
      />
    )
  }

  if (props.m.type === "system" || props.m.botMemoryUpdate) {
    return (
      <MutedSystemEventRow
        event={mutedSystemEventFromMessage(props.m)}
        avatarSize={props.hideAvatar ? 0 : props.avatarSize}
        hideActorName={props.hideAuthorName}
        defaultExpanded={props.defaultExpandMemoryUpdate}
        onOpenProfile={props.readOnly ? undefined : props.onOpenProfile}
      />
    )
  }

  if (overlayHost) {
    return <HostedMessageRow props={props} overlayHost={overlayHost} />
  }

  return <StandaloneMessageRow props={props} />
}

function shallowEqual<T extends object>(left: T, right: T): boolean {
  if (left === right) return true
  const keys = Object.keys(left) as Array<keyof T>
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && Object.is(left[key], right[key]))
}

function messagePropsEqual(prev: MessageProps, next: MessageProps): boolean {
  const { m: previousMessage, ...previousProps } = prev
  const { m: nextMessage, ...nextProps } = next
  return shallowEqual(previousMessage, nextMessage) && shallowEqual(previousProps, nextProps)
}

export const Message = memo(MessageImpl, messagePropsEqual)
