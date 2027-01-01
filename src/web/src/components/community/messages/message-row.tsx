"use client"

import { memo, useCallback, useMemo } from "react"
import { Message } from "./message"
import {
  MessageBlockActionsContext,
  type MessageBlockActionsContextValue,
} from "./markdown/message-block-action-bar"
import type { BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import type { FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { BotTask } from "@/lib/community/models/bot-task"
import type { MessageChainRole } from "@/lib/community/messages/message-chain-fold"

// A thin, memoized per-row wrapper between the virtualized list and `Message`.
//
// Why it exists: the list's `.map()` used to create a fresh inline arrow for
// every callback of every row on every render (`onReply={() => onReply(m.id)}`
// etc.), which gave `Message` new prop identities each render and defeated its
// memo. This wrapper takes the ID-BASED callbacks straight from the parent
// (which are reference-stable — see MessageList's useCallback bundle) plus the
// message, and binds the per-row (no-arg / emoji-only) handlers ONCE via
// `useCallback` keyed on the id. So `Message` receives stable callbacks and its
// custom-comparator memo can actually bail out.
export interface MessageRowProps {
  m: RenderMsg
  bodyKey?: string
  chainRole?: MessageChainRole
  chainRailPaddingTop?: number
  chainRailPaddingBottom?: number
  viewerUserId?: string
  onSubmitDecisionCard?: (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null; queued?: boolean }>
  liveRespondedUserIds?: readonly string[]
  hoverCapable: boolean
  pinned?: boolean
  highlighted?: boolean
  onOpenThread: (id: string) => void
  onOpenProfile?: OpenProfile
  onToggleReactionId?: (id: string, emoji: string) => void
  onReactId?: (id: string, emoji: string) => void
  onReplyId?: (id: string) => void
  onQuoteBlockId?: (id: string, block: BlockQuotePayload) => void
  mentionText?: string
  onInsertMentionText?: (text: string) => void
  onPinId?: (id: string) => void
  onMarkId?: (id: string) => void
  onCreateThreadId?: (id: string) => void
  onCopyId?: (id: string, selectedText?: string) => void
  onDeleteId?: (id: string) => void
  canModerateDelete?: boolean
  onRetryId?: (id: string) => void
  onDismissId?: (id: string) => void
  onJumpToId?: (id: string, seq?: number) => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  pageSourceMessageId?: string
  resolveUserName?: (userId: string) => string
  onImageLoad?: () => void

  selectMode?: boolean
  selected?: boolean
  onToggleSelectId?: (id: string) => void
  onEnterSelectId?: (id: string) => void
  // Direct single-message share (surfaces with no select-mode, e.g. the context
  // sheet). Independent of `onEnterSelectId` so share never depends on select
  // plumbing (Cecilia #511).
  onShareSingleId?: (id: string) => void
  botTask?: BotTask
  onOpenTask?: (task: BotTask) => void
  securityBlockNotice?: React.ReactNode
}

function MessageRowImpl(props: MessageRowProps) {
  const {
    m, bodyKey, chainRole, chainRailPaddingTop, chainRailPaddingBottom,
    viewerUserId, onSubmitDecisionCard, liveRespondedUserIds, hoverCapable, pinned, highlighted,
    onOpenThread, onOpenProfile,
    onToggleReactionId, onReactId, onReplyId, onQuoteBlockId, mentionText, onInsertMentionText, onPinId, onMarkId, onCreateThreadId,
    onCopyId, onDeleteId, canModerateDelete, onRetryId, onDismissId, onJumpToId, onPreviewImage, onPreviewAttachment, onOpenPage, pageSourceMessageId,
    resolveUserName, onImageLoad,
    selectMode, selected, onToggleSelectId, onEnterSelectId, onShareSingleId,
    botTask, onOpenTask, securityBlockNotice,
  } = props
  const id = m.id
  const replyToId = m.replyTo?.id

  // Each bound callback is stable across renders as long as the id-based
  // handler and the id are stable — so `Message`'s memo bails out. Each
  // useCallback takes an inline function (lint requires it) and internally
  // no-ops / short-circuits when its id-based source is absent; we then map an
  // absent source to `undefined` at the prop site so `Message` sees the same
  // "feature off" signal it did before.
  const onToggleReaction = useCallback((emoji: string) => onToggleReactionId?.(id, emoji), [onToggleReactionId, id])
  const onReact = useCallback((emoji: string) => onReactId?.(id, emoji), [onReactId, id])
  const onReply = useCallback(() => onReplyId?.(id), [onReplyId, id])
  const onMentionAuthor = useCallback(() => {
    if (mentionText) onInsertMentionText?.(mentionText)
  }, [mentionText, onInsertMentionText])
  const onPin = useCallback(() => onPinId?.(id), [onPinId, id])
  const onMark = useCallback(() => onMarkId?.(id), [onMarkId, id])
  const onCreateThread = useCallback(() => onCreateThreadId?.(id), [onCreateThreadId, id])
  const onCopy = useCallback((selectedText?: string) => onCopyId?.(id, selectedText), [onCopyId, id])
  const onDelete = useCallback(() => onDeleteId?.(id), [onDeleteId, id])
  const onRetry = useCallback(() => onRetryId?.(id), [onRetryId, id])
  const onDismiss = useCallback(() => onDismissId?.(id), [onDismissId, id])
  const onJumpReply = useCallback(() => { if (replyToId) onJumpToId?.(replyToId) }, [onJumpToId, replyToId])
  const onToggleSelect = useCallback(() => onToggleSelectId?.(id), [onToggleSelectId, id])
  const onEnterSelect = useCallback(() => onEnterSelectId?.(id), [onEnterSelectId, id])
  const onShareSingle = useCallback(() => onShareSingleId?.(id), [onShareSingleId, id])
  const onQuoteBlock = useCallback((block: BlockQuotePayload) => onQuoteBlockId?.(id, block), [onQuoteBlockId, id])
  const blockActions = useMemo<MessageBlockActionsContextValue>(() => ({
    enabled: true,
    messageId: id,
    ...(typeof m.seq === "number" ? { messageSeq: m.seq } : {}),
    ...(m.authorId ? { authorId: m.authorId } : {}),
    ...(m.authorName ? { authorName: m.authorName } : {}),
    ...(onQuoteBlockId && !selectMode && !m.failed ? { onQuoteBlock } : {}),
  }), [id, m.authorId, m.authorName, m.failed, m.seq, onQuoteBlock, onQuoteBlockId, selectMode])

  // Map an absent id-based source to `undefined` so `Message` sees the same
  // "feature off" signal it used to (its interactive/menu logic keys off which
  // handlers are undefined). The bound callbacks above stay reference-stable,
  // and these ternaries are stable too (they only flip when the source appears
  // /disappears, which is rare), so the memo still bails on normal re-renders.
  return (
    <MessageBlockActionsContext value={blockActions}>
      <Message
        m={m}
        bodyKey={bodyKey}
        chainRole={chainRole}
        chainRailPaddingTop={chainRailPaddingTop}
        chainRailPaddingBottom={chainRailPaddingBottom}
        viewerUserId={viewerUserId}
        onSubmitDecisionCard={onSubmitDecisionCard}
        liveRespondedUserIds={liveRespondedUserIds}
        hoverCapable={hoverCapable}
        pinned={pinned}
        highlighted={highlighted}
        onOpenThread={onOpenThread}
        onOpenProfile={onOpenProfile}
        onJumpReply={onJumpToId && replyToId ? onJumpReply : undefined}
        onToggleReaction={onToggleReactionId ? onToggleReaction : undefined}
        onReact={onReactId ? onReact : undefined}
        onReply={onReplyId ? onReply : undefined}
        onMentionAuthor={mentionText && onInsertMentionText ? onMentionAuthor : undefined}
        onPin={onPinId ? onPin : undefined}
        onMark={onMarkId ? onMark : undefined}
        onCreateThread={onCreateThreadId ? onCreateThread : undefined}
        onCopy={onCopyId ? onCopy : undefined}
        onDelete={onDeleteId ? onDelete : undefined}
        canModerateDelete={canModerateDelete}
        onRetry={onRetryId ? onRetry : undefined}
        onDismiss={onDismissId ? onDismiss : undefined}
        onPreviewImage={onPreviewImage}
        onPreviewAttachment={onPreviewAttachment}
        onOpenPage={onOpenPage}
        pageSourceMessageId={pageSourceMessageId}
        resolveUserName={resolveUserName}
        onImageLoad={onImageLoad}
        selectMode={selectMode}
        selected={selected}
        onToggleSelect={onToggleSelectId ? onToggleSelect : undefined}
        onEnterSelect={onEnterSelectId ? onEnterSelect : undefined}
        onShareSingle={onShareSingleId ? onShareSingle : undefined}
        botTask={botTask}
        onOpenTask={onOpenTask}
        securityBlockNotice={securityBlockNotice}
      />
    </MessageBlockActionsContext>
  )
}

export const MessageRow = memo(MessageRowImpl)
