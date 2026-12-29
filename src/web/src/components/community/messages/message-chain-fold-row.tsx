"use client"

import { memo, useMemo } from "react"
import { ChevronDown } from "@/components/icons/lucide"
import { Avatar } from "../community-avatar"
import { AttachmentCard } from "./media/attachment-card"
import { withImageGallery } from "./media/image-preview-gallery"
import { MessageImageAttachment } from "./media/message-image-attachment"
import { MessageImageStack } from "./media/message-image-stack"
import type { VisibleImageEntry } from "./media/message-image-stack-layout"
import { avatarInitial } from "@/lib/community/media/avatar"
import { useCanonicalCommunityIdentity } from "@/lib/community-db/projections"
import { MAX_FOLDED_FILE_CARDS } from "@/lib/community/messages/message-list-height-key"
import type { Attachment, FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import type {
  MessageChainFoldAttachment,
  MessageChainParticipant,
  MessageChainReplyTarget,
} from "@/lib/community/messages/message-list-items"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./message-chain-fold-row.module.css"

type FoldImageEntry = {
  messageId: string
  index: number
  attachment: Extract<Attachment, { kind: "image" }>
}

type FoldFileEntry = {
  messageId: string
  index: number
  attachment: FileAttachment
}

function ChainParticipantAvatar({
  participant,
  expanded,
}: {
  participant: MessageChainParticipant
  expanded: boolean
}) {
  const profile = useCanonicalCommunityIdentity(participant.id)
  const name = profile?.name ?? participant.name
  const label = profile?.avatar ?? participant.avatar ?? avatarInitial(name)
  return (
    <span
      data-slot="message-chain-participant-avatar"
      className={cn(
        "inline-flex shrink-0 rounded-full ring-2",
        expanded ? "ring-background dark:ring-card" : "ring-muted dark:ring-popover",
      )}
    >
      <Avatar label={label} seed={participant.id} size={20} />
    </span>
  )
}

function ChainRootReplyHeader({
  replyTo,
  gutterWidth,
  onJumpTo,
}: {
  replyTo: MessageChainReplyTarget
  gutterWidth: number
  onJumpTo?: (id: string) => void
}) {
  const profile = useCanonicalCommunityIdentity(replyTo.authorId)
  const authorName = (replyTo.authorId ? profile?.name : undefined) ?? replyTo.authorName
  const avatarLabel = (replyTo.authorId ? profile?.avatar : undefined) ?? replyTo.authorAvatar ?? avatarInitial(authorName)
  const interactive = Boolean(onJumpTo && !replyTo.deleted)
  const body = replyTo.deleted ? (
    <span className="truncate italic text-muted-foreground">Original message was deleted</span>
  ) : (
    <>
      <span aria-hidden="true" className="inline-flex shrink-0">
        <Avatar label={avatarLabel} seed={replyTo.authorId ?? authorName} size={16} />
      </span>
      <span className="max-w-[40%] shrink-0 truncate font-medium text-foreground/80">@{authorName}</span>
      {" "}
      <span className="min-w-0 truncate">{replyTo.text}</span>
    </>
  )
  const rowClass = "flex h-5 min-w-0 max-w-full items-center gap-1.5 text-xs leading-5 font-normal text-muted-foreground"

  return (
    <div data-slot="message-chain-reply-row" className="relative flex h-5 min-w-0 items-center">
      {gutterWidth > 0 ? <span aria-hidden="true" className="h-5 shrink-0" style={{ width: gutterWidth }} /> : null}
      {interactive ? (
        <button
          type="button"
          data-slot="message-chain-reply-quote"
          aria-label={`Show original message: @${authorName} ${replyTo.text}`}
          onClick={() => onJumpTo?.(replyTo.id)}
          className={cn(
            rowClass,
            "relative cursor-pointer rounded text-left transition-colors hover:text-foreground",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset",
            "focus-visible:ring-ring before:absolute before:-top-2 before:bottom-0",
            "before:inset-x-0 before:content-[''] sm:before:hidden",
          )}
        >
          {body}
        </button>
      ) : (
        <div data-slot="message-chain-reply-quote" className={rowClass}>{body}</div>
      )}
    </div>
  )
}

function FoldedAttachmentsShelf({
  groupId,
  foldedAttachments,
  gutterWidth,
  selectMode,
  onExpandFold,
  onPreviewImage,
  onPreviewAttachment,
}: {
  groupId: string
  foldedAttachments: readonly MessageChainFoldAttachment[]
  gutterWidth: number
  selectMode?: boolean
  onExpandFold: () => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}) {
  const { images, files } = useMemo(() => {
    const imgs: FoldImageEntry[] = []
    const fls: FoldFileEntry[] = []
    for (const entry of foldedAttachments) {
      if (entry.attachment.kind === "image") {
        imgs.push({ messageId: entry.messageId, index: entry.index, attachment: entry.attachment })
      } else {
        fls.push({ messageId: entry.messageId, index: entry.index, attachment: entry.attachment })
      }
    }
    return { images: imgs, files: fls }
  }, [foldedAttachments])

  const stackSyntheticMessage = useMemo<RenderMsg | null>(() => {
    if (images.length < 2) return null
    return {
      id: `fold:${groupId}`,
      type: "chat",
      grouped: false,
      attachments: images.map((entry) => entry.attachment),
    }
  }, [groupId, images])

  const stackItems = useMemo<VisibleImageEntry[]>(
    () => images.map((entry, idx) => ({ attachment: entry.attachment, index: idx })),
    [images],
  )

  const visibleFiles = files.slice(0, MAX_FOLDED_FILE_CARDS)
  const hiddenFileCount = Math.max(0, files.length - MAX_FOLDED_FILE_CARDS)
  const soloImage = images.length === 1 ? images[0] : undefined

  return (
    <div data-slot="message-chain-fold-attachments" className="relative mt-1.5 flex min-w-0 items-start">
      {gutterWidth > 0 ? <span aria-hidden="true" className="shrink-0" style={{ width: gutterWidth }} /> : null}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
        {stackSyntheticMessage ? (
          <MessageImageStack
            key={groupId}
            message={stackSyntheticMessage}
            items={stackItems}
            selectMode={selectMode}
            className="pt-0.5 [--image-stack-height:112px] sm:[--image-stack-height:128px]"
            onPreviewImage={onPreviewImage}
          />
        ) : soloImage ? (
          <MessageImageAttachment
            compact
            sourceKey={`${soloImage.messageId}:${soloImage.index}`}
            testId={tid.messageImage(soloImage.messageId, soloImage.index)}
            attachment={soloImage.attachment}
            contextMenuDisabled={selectMode}
            onOpen={!selectMode && onPreviewImage ? ((originRect) => onPreviewImage({
              ...withImageGallery({
                key: `${soloImage.messageId}:${soloImage.index}`,
                ...(soloImage.attachment.id ? { attachmentId: soloImage.attachment.id } : {}),
                originalUrl: soloImage.attachment.url,
                thumbnailUrl: soloImage.attachment.thumbnailUrl,
                name: soloImage.attachment.name,
                width: soloImage.attachment.width,
                height: soloImage.attachment.height,
              }, [{ id: soloImage.messageId, attachments: [soloImage.attachment] }]),
              ...(originRect ? { originRect } : {}),
            })) : undefined}
          />
        ) : null}

        {visibleFiles.length > 0 ? (
          <div data-slot="message-chain-fold-files" className="flex w-full min-w-0 flex-col items-start gap-1.5">
            {visibleFiles.map((entry) => (
              <AttachmentCard
                key={`${entry.messageId}:${entry.index}:${entry.attachment.id ?? entry.attachment.url}`}
                attachment={entry.attachment}
                quoteSource={{ messageId: entry.messageId }}
                onPreview={onPreviewAttachment}
                contextMenuDisabled={selectMode}
              />
            ))}
            {hiddenFileCount > 0 ? (
              <button
                type="button"
                data-slot="message-chain-fold-more-files"
                onClick={onExpandFold}
                className={cn(
                  "relative inline-flex h-7 min-w-11 cursor-pointer items-center rounded-md px-1.5 text-xs",
                  "font-medium text-muted-foreground tabular-nums transition-colors hover:bg-muted",
                  "hover:text-foreground focus-visible:outline-none focus-visible:ring-2",
                  "focus-visible:ring-inset focus-visible:ring-ring",
                  "before:absolute before:inset-x-0 before:-top-1 before:-bottom-3 before:content-['']",
                  "sm:before:hidden",
                )}
              >
                +{hiddenFileCount} more {hiddenFileCount === 1 ? "file" : "files"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

type MessageChainFoldRowProps = {
  count: number
  expanded: boolean
  participants: readonly MessageChainParticipant[]
  foldedAttachments?: readonly MessageChainFoldAttachment[]
  selectMode?: boolean
  replyTo?: MessageChainReplyTarget
  avatarSize?: number
  groupId: string
  memberIds?: readonly string[]
  onToggleGroup: (groupId: string, memberIds?: readonly string[]) => void
  onJumpTo?: (id: string) => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}

function areParticipantsEqual(
  prev: readonly MessageChainParticipant[],
  next: readonly MessageChainParticipant[],
): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (a.id !== b.id || a.name !== b.name || a.avatar !== b.avatar) return false
  }
  return true
}

function areFoldedAttachmentsEqual(
  prev: readonly MessageChainFoldAttachment[] | undefined,
  next: readonly MessageChainFoldAttachment[] | undefined,
): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (a.messageId !== b.messageId || a.index !== b.index) return false
    if (a.attachment === b.attachment) continue
    const left = a.attachment
    const right = b.attachment
    if (
      left.kind !== right.kind
      || left.id !== right.id
      || left.url !== right.url
      || left.name !== right.name
      || left.thumbnailUrl !== right.thumbnailUrl
      || left.contentType !== right.contentType
      || left.sizeBytes !== right.sizeBytes
      || left.width !== right.width
      || left.height !== right.height
      || (left.kind === "file" && right.kind === "file" && left.size !== right.size)
    ) {
      return false
    }
  }
  return true
}

function areReplyTargetsEqual(
  prev: MessageChainReplyTarget | undefined,
  next: MessageChainReplyTarget | undefined,
): boolean {
  if (prev === next) return true
  if (!prev || !next) return false
  return prev.id === next.id
    && prev.authorId === next.authorId
    && prev.authorName === next.authorName
    && prev.authorAvatar === next.authorAvatar
    && prev.text === next.text
    && prev.deleted === next.deleted
}

function areMemberIdsEqual(
  prev: readonly string[] | undefined,
  next: readonly string[] | undefined,
): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false
  }
  return true
}

function areMessageChainFoldRowPropsEqual(
  prev: MessageChainFoldRowProps,
  next: MessageChainFoldRowProps,
): boolean {
  return prev.count === next.count
    && prev.expanded === next.expanded
    && prev.selectMode === next.selectMode
    && prev.avatarSize === next.avatarSize
    && prev.groupId === next.groupId
    && prev.onToggleGroup === next.onToggleGroup
    && prev.onJumpTo === next.onJumpTo
    && prev.onPreviewImage === next.onPreviewImage
    && prev.onPreviewAttachment === next.onPreviewAttachment
    && areParticipantsEqual(prev.participants, next.participants)
    && areFoldedAttachmentsEqual(prev.foldedAttachments, next.foldedAttachments)
    && areReplyTargetsEqual(prev.replyTo, next.replyTo)
    && areMemberIdsEqual(prev.memberIds, next.memberIds)
}

export const MessageChainFoldRow = memo(function MessageChainFoldRow({
  count,
  expanded,
  participants,
  foldedAttachments,
  selectMode,
  replyTo,
  avatarSize = 40,
  groupId,
  memberIds,
  onToggleGroup,
  onJumpTo,
  onPreviewImage,
  onPreviewAttachment,
}: MessageChainFoldRowProps) {
  const primaryLabel = expanded
    ? (count === 1 ? "Hide 1 message" : `Hide ${count} messages`)
    : (count === 1 ? "1 hidden message" : `${count} hidden messages`)
  const gutterWidth = avatarSize > 0 ? avatarSize + 8 : 0
  const connectorLeft = avatarSize > 0 ? Math.floor(avatarSize / 2) - 1 : 0
  const hasReplyHeader = Boolean(replyTo)
  const showAttachments = !expanded && Boolean(foldedAttachments?.length)
  const connectorWidth = Math.max(12, gutterWidth - connectorLeft - (hasReplyHeader ? 5 : 0))

  return (
    <div
      data-slot="message-chain-fold"
      data-message-chain-fold={expanded ? "expanded" : "collapsed"}
      className="relative flex min-w-0 flex-col text-xs"
    >
      {avatarSize > 0 ? (
        <span
          aria-hidden="true"
          data-slot="message-chain-fold-connector"
          className={cn(
            "pointer-events-none absolute border-t-2 border-l-2 border-chain-rail",
            expanded ? "-bottom-1" : showAttachments ? "-bottom-2.5" : "-bottom-1.5",
          )}
          style={{
            left: connectorLeft,
            top: hasReplyHeader ? 9 : 13,
            width: connectorWidth,
            borderTopLeftRadius: hasReplyHeader ? "18px 20px" : "14px 14px",
          }}
        />
      ) : null}

      {replyTo ? <ChainRootReplyHeader replyTo={replyTo} gutterWidth={gutterWidth} onJumpTo={onJumpTo} /> : null}

      <div
        className={cn(
          "relative flex min-w-0 items-center",
          hasReplyHeader && (showAttachments ? "mt-2.5 sm:mt-1.5" : "mt-2 sm:mt-1.5"),
        )}
      >
        {avatarSize > 0 ? (
          <span aria-hidden="true" data-slot="message-chain-fold-gutter" className="h-7 shrink-0" style={{ width: gutterWidth }} />
        ) : null}

        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            data-testid={tid.messageChainFold}
            aria-expanded={expanded}
            onClick={() => onToggleGroup(groupId, memberIds)}
            className={cn(
              styles.trigger,
              // Preserve 44px mobile touch target without overlapping reply header or attachments.
              "relative flex h-7 min-w-0 max-w-full cursor-pointer items-center text-left",
              "focus-visible:outline-none before:absolute before:inset-x-0",
              "before:content-[''] sm:before:hidden",
              showAttachments ? "before:-top-2.5 before:-bottom-1.5" : "before:-top-1.5 before:-bottom-2.5",
            )}
          >
            <span
              data-slot="message-chain-fold-surface"
              className={cn(
                "inline-flex h-7 min-w-0 max-w-full items-center gap-2 rounded-full border",
                "pl-1.5 pr-2.5 text-xs leading-snug text-foreground shadow-xs",
                "transition-colors duration-150 motion-reduce:transition-none",
                expanded ? styles.surfaceExpanded : styles.surface,
              )}
            >
              {participants.length > 0 ? (
                <span data-slot="message-chain-fold-avatars" className="flex shrink-0 items-center -space-x-1.5">
                  {participants.map((participant) => (
                    <ChainParticipantAvatar key={participant.id} participant={participant} expanded={expanded} />
                  ))}
                </span>
              ) : null}
              <span className="truncate font-semibold text-foreground">{primaryLabel}</span>
              <ChevronDown
                isAnimated={false}
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                  expanded ? cn(styles.chevronExpanded, "rotate-180") : styles.chevron,
                )}
              />
            </span>
          </button>
        </div>
      </div>

      {showAttachments && foldedAttachments ? (
        <FoldedAttachmentsShelf
          groupId={groupId}
          foldedAttachments={foldedAttachments}
          gutterWidth={gutterWidth}
          selectMode={selectMode}
          onExpandFold={() => onToggleGroup(groupId, memberIds)}
          onPreviewImage={onPreviewImage}
          onPreviewAttachment={onPreviewAttachment}
        />
      ) : null}
    </div>
  )
}, areMessageChainFoldRowPropsEqual)
