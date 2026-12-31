"use client"

import type { MouseEvent } from "react"
import { community_shell_inbox_answer } from "#paraglide/messages/community_shell_inbox_answer"
import { community_shell_inbox_open_message } from "#paraglide/messages/community_shell_inbox_open_message"
import {
  community_shell_inbox_pending_question,
} from "#paraglide/messages/community_shell_inbox_pending_question"
import { community_shell_inbox_question } from "#paraglide/messages/community_shell_inbox_question"
import { ArrowUpRight } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Message } from "../../messages/message"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { MESSAGE_ROW_VERTICAL_PADDING_PX } from "@/lib/community/messages/message-list-items"
import type { MessageChainRole } from "@/lib/community/messages/message-chain-fold"
import type { InboxTodo } from "@/lib/community/models/inbox"
import type { FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { useOptionalOpenUserSettings } from "@/stores/community/runtime"

const interactivePreviewContent =
  "a,button,input,textarea,select,label,summary,audio[controls],video[controls],[contenteditable=true],[data-message-controls],[data-message-interactive-surface],[data-genui-surface],[data-genui-preview],[data-genui-error],[data-html-preview],[role=button],[role=link],[role=tab],[role=switch],[role=checkbox],[role=slider],[tabindex]:not([tabindex='-1'])"

function isInboxPreviewContentClick(event: MouseEvent<HTMLElement>) {
  const { currentTarget, target } = event
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
    || !(target instanceof Element) || !currentTarget.contains(target)) return false
  const control = target.closest(interactivePreviewContent)
  return (!control || !currentTarget.contains(control)) && currentTarget.ownerDocument.getSelection()?.isCollapsed !== false
}

export function InboxMessagePreview({
  message,
  rowKey,
  testId,
  scopeServerId,
  continuation,
  first,
  onOpen,
  onOpenThread,
  onJumpReply,
  viewerUserId,
  onSubmitDecisionCard,
  onToggleReaction,
  onReact,
  onCopy,
  onReply,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  resolveUserName,
  defaultExpandMemoryUpdate,
  onOpenNotificationSettings,
  chainRole,
  paddingTop = MESSAGE_ROW_VERTICAL_PADDING_PX,
  paddingBottom = MESSAGE_ROW_VERTICAL_PADDING_PX,
}: {
  message: RenderMsg
  rowKey?: string
  testId?: string
  scopeServerId?: string | null
  continuation?: boolean
  first?: boolean
  onOpen?: () => void
  onOpenThread?: () => void
  onJumpReply?: () => void
  viewerUserId?: string | null
  onSubmitDecisionCard?: (
    messageId: string,
    content: string,
    nonce: string,
  ) => Promise<{ replyToId: string | null }>
  onToggleReaction?: (emoji: string) => void
  onReact?: (emoji: string) => void
  onCopy?: (selectedText?: string) => void
  onReply?: () => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  resolveUserName?: (userId: string) => string
  defaultExpandMemoryUpdate?: boolean
  onOpenNotificationSettings?: () => void
  chainRole?: MessageChainRole
  paddingTop?: number
  paddingBottom?: number
}) {
  const hoverCapable = useHoverCapable()
  const openUserSettings = useOptionalOpenUserSettings()
  const openNotificationSettings = onOpenNotificationSettings
    ?? (message.botMemoryUpdate && openUserSettings
      ? () => openUserSettings("notifications")
      : undefined)
  const hasQuickActions = Boolean(onToggleReaction || onReact || onCopy || onReply)
  const openMessage = onOpen && ((event: MouseEvent<HTMLDivElement>) => {
    if (isInboxPreviewContentClick(event)) onOpen()
  })

  return (
    <div
      data-inbox-message-key={rowKey}
      data-testid={testId}
      data-chain-role={chainRole}
      className="relative flow-root min-w-0"
      style={{ paddingBlock: `${first ? 8 : paddingTop}px ${paddingBottom}px` }}
      onClick={openMessage}
    >
      {chainRole && !continuation ? (
        <span
          aria-hidden="true"
          data-slot="message-chain-rail"
          className={
            chainRole === "step-first"
              ? "pointer-events-none absolute top-10 -bottom-1 left-3.75 w-0.5 bg-chain-rail"
              : "pointer-events-none absolute top-0 -bottom-1 left-3.75 w-0.5 bg-chain-rail"
          }
        />
      ) : null}
      {onOpen && (
        <button
          type="button"
          className="sr-only focus:not-sr-only focus:underline"
          onClick={onOpen}
        >
          {community_shell_inbox_open_message()}
        </button>
      )}
      <div className="relative z-1 flow-root">
        <Message
          m={message}
          scopeServerId={scopeServerId}
          onOpenThread={onOpenThread}
          onJumpReply={onJumpReply}
          viewerUserId={viewerUserId ?? undefined}
          onSubmitDecisionCard={onSubmitDecisionCard}
          allowDecisionCardSubmit={Boolean(onSubmitDecisionCard)}
          onToggleReaction={onToggleReaction}
          onReact={onReact}
          onCopy={onCopy}
          onReply={onReply}
          onPreviewImage={onPreviewImage}
          onPreviewAttachment={onPreviewAttachment}
          onOpenPage={onOpenPage}
          resolveUserName={resolveUserName}
          hoverCapable={hoverCapable}
          readOnly={!hasQuickActions}
          disableSwipeReply={hasQuickActions}
          insetToolbar={Boolean(first && hasQuickActions)}
          showQuickCopy={hasQuickActions}
          avatarSize={32}
          hideAvatar={continuation}
          hideAuthorName={continuation}
          defaultExpandMemoryUpdate={defaultExpandMemoryUpdate}
          onOpenNotificationSettings={openNotificationSettings}
        />
      </div>
    </div>
  )
}

export function InboxTodoReferenceRow({
  todo,
  onSelect,
  first,
}: {
  todo: InboxTodo
  onSelect?: (todoId: string) => void
  first?: boolean
}) {
  const card = todo.m.decisionCard
  const title =
    card?.summary ?? card?.questions[0]?.question ?? todo.m.content ?? community_shell_inbox_pending_question()
  return (
    <div style={{ paddingBlock: `${first ? 8 : MESSAGE_ROW_VERTICAL_PADDING_PX}px ${MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}>
      <button
        type="button"
        data-slot="inbox-todo-reference"
        data-message-controls=""
        onClick={() => onSelect?.(todo.id)}
        disabled={!onSelect}
        className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/45 px-3 py-2 text-left transition-colors duration-150 hover:border-border hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default sm:min-h-9"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <Badge variant="secondary" className="shrink-0 text-xs font-medium">
            {community_shell_inbox_question()}
          </Badge>
          <span className="min-w-0 truncate text-sm font-medium leading-snug text-foreground" title={title}>
            {title}
          </span>
        </span>
        {onSelect && (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
            <span>{community_shell_inbox_answer()}</span>
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </span>
        )}
      </button>
    </div>
  )
}
