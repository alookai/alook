"use client"

import { useMemo } from "react"
import { Forward } from "lucide-react"
import { File, ImageIcon } from "@/components/icons/lucide"
import type {
  ForwardedMessageAttachmentSummary,
  ForwardedMessageEmbed,
  ForwardedMessageItem,
} from "@alook/shared"
import { Avatar } from "@/components/community/community-avatar"
import { DateDivider } from "@/components/community/dividers"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { useCanonicalCommunityIdentity } from "@/lib/community-db/projections"
import { formatDateLabel, formatMessageTime } from "@/lib/community/format-time"
import { avatarInitial } from "@/lib/community/media/avatar"
import type { Attachment, FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { MessageAuthorLine } from "./message-author-line"
import { MessageEmbedList } from "./message-embed-list"
import { MessageBlockActionsContext, type MessageBlockActionsContextValue } from "./markdown/message-block-action-bar"
import { MessageBody } from "./markdown/message-body"
import { MessageCell } from "./markdown/renderers/message-cell"

const GROUP_WINDOW_MS = 5 * 60 * 1000

function isSameCalendarDay(aIso: string, bIso: string): boolean {
  const a = new Date(aIso)
  const b = new Date(bIso)
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return false
  return a.toDateString() === b.toDateString()
}

function isGroupedWithPrevious(
  prev: ForwardedMessageItem | null,
  curr: ForwardedMessageItem,
): boolean {
  if (!prev) return false
  const prevAuthorKey = prev.authorId ?? `name:${prev.authorName}`
  const currAuthorKey = curr.authorId ?? `name:${curr.authorName}`
  if (prevAuthorKey !== currAuthorKey) return false
  if (!isSameCalendarDay(prev.createdAt, curr.createdAt)) return false
  const prevTime = new Date(prev.createdAt).getTime()
  const currTime = new Date(curr.createdAt).getTime()
  if (Number.isNaN(prevTime) || Number.isNaN(currTime)) return false
  return Math.abs(currTime - prevTime) <= GROUP_WINDOW_MS
}

function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`
  const mb = kb / 1024
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`
}

function SummaryAttachmentChips({
  attachments,
}: {
  attachments: readonly ForwardedMessageAttachmentSummary[]
}) {
  if (attachments.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {attachments.map((att) => {
        const isImage = att.contentType.toLowerCase().startsWith("image/")
        const Icon = isImage ? ImageIcon : File
        return (
          <span
            key={att.id}
            className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground"
          >
            <Icon className="size-3.5 shrink-0" aria-hidden />
            <span className="max-w-52 truncate font-medium text-foreground/90">{att.filename}</span>
            {att.size > 0 && (
              <span className="shrink-0 tabular-nums opacity-75">
                {formatAttachmentBytes(att.size)}
              </span>
            )}
          </span>
        )
      })}
    </div>
  )
}

function ForwardedSheetMessageRow({
  item,
  index,
  grouped,
  parentAttachmentById,
  readOnly,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
}: {
  item: ForwardedMessageItem
  index: number
  grouped: boolean
  parentAttachmentById: ReadonlyMap<string, Attachment>
  readOnly: boolean
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}) {
  const canonicalProfile = useCanonicalCommunityIdentity(item.authorId)
  const authorName = canonicalProfile?.name ?? item.authorName
  const authorAvatar = canonicalProfile?.avatar ?? item.authorAvatar ?? avatarInitial(authorName)
  const messageId = `forwarded-item-${index}-${item.createdAt}`

  const { matchedAttachments, fallbackSummaries } = useMemo(() => {
    const matched: Array<{ attachment: Attachment; index: number }> = []
    const fallback: ForwardedMessageAttachmentSummary[] = []
    for (const summary of item.attachments ?? []) {
      const resolved = parentAttachmentById.get(summary.id)
      if (resolved) {
        matched.push({ attachment: resolved, index: matched.length })
      } else {
        fallback.push(summary)
      }
    }
    return { matchedAttachments: matched, fallbackSummaries: fallback }
  }, [item.attachments, parentAttachmentById])

  const renderMessage = useMemo<RenderMsg>(() => ({
    id: messageId,
    type: "chat",
    ...(item.authorId ? { authorId: item.authorId } : {}),
    authorName,
    authorAvatar,
    content: item.content,
    createdAt: item.createdAt,
    grouped,
    ...(matchedAttachments.length > 0
      ? { attachments: matchedAttachments.map((entry) => entry.attachment) }
      : {}),
  }), [authorAvatar, authorName, grouped, item.authorId, item.content, item.createdAt, matchedAttachments, messageId])

  const blockActions = useMemo<MessageBlockActionsContextValue>(() => ({
    enabled: true,
    messageId,
  }), [messageId])

  const canOpenAuthorProfile = Boolean(!readOnly && onOpenProfile && item.authorId && canonicalProfile)
  const hasContent = item.content.trim().length > 0

  return (
    <MessageBlockActionsContext value={blockActions}>
      <div
        data-slot="forwarded-sheet-message"
        data-msg-read-only="true"
        className={cn(
          "group relative -mx-2 flex gap-2 rounded-md px-2 py-1 transition-colors hover:bg-accent/40",
          grouped ? "mt-0.5" : index > 0 ? "mt-2.5" : "",
        )}
      >
        <MessageCell
          message={renderMessage}
          authorName={authorName}
          timestamp={formatMessageTime(item.createdAt)}
          compact={false}
          grouped={grouped}
          selected={false}
          highlighted={false}
          slots={{
            actions: null,
            reply: null,
            selection: null,
            footer: null,
            avatar: grouped ? (
              <div className="w-10 shrink-0" />
            ) : canOpenAuthorProfile ? (
              <button
                type="button"
                onClick={(event) => onOpenProfile?.(authorName, event, undefined, item.authorId)}
                className="shrink-0 self-start rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Open ${authorName} profile`}
              >
                <Avatar label={authorAvatar} seed={item.authorId} size={40} />
              </button>
            ) : (
              <div className="shrink-0 self-start">
                <Avatar label={authorAvatar} seed={item.authorId ?? item.authorName} size={40} />
              </div>
            ),
            header: !grouped ? (
              <MessageAuthorLine
                authorName={authorName}
                onAuthorClick={
                  canOpenAuthorProfile
                    ? (event) => onOpenProfile?.(authorName, event, undefined, item.authorId)
                    : undefined
                }
                color="var(--foreground)"
                variant="message"
                timestamp={formatMessageTime(item.createdAt)}
                timestampProps={{ dateTime: item.createdAt }}
              />
            ) : null,
            content: (
              <>
                {hasContent && (
                  <MessageBody
                    messageId={messageId}
                    text={item.content}
                    attachments={renderMessage.attachments}
                    onOpenProfile={readOnly ? undefined : onOpenProfile}
                    perspective="neutral"
                  />
                )}
                {matchedAttachments.length > 0 && (
                  <MessageEmbedList
                    message={renderMessage}
                    visibleAttachments={matchedAttachments}
                    onPreviewImage={onPreviewImage}
                    onPreviewAttachment={onPreviewAttachment}
                  />
                )}
                <SummaryAttachmentChips attachments={fallbackSummaries} />
              </>
            ),
          }}
        />
      </div>
    </MessageBlockActionsContext>
  )
}

export function ForwardedMessagesSheet({
  open,
  onOpenChange,
  onOpenChangeComplete,
  card,
  sourceLabel,
  sourceAction,
  parentAttachments,
  readOnly = false,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenChangeComplete?: (open: boolean) => void
  card: ForwardedMessageEmbed
  sourceLabel: string
  sourceAction?: React.ReactNode
  parentAttachments?: readonly Attachment[]
  readOnly?: boolean
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}) {
  const isBundle = card.items.length > 1
  const parentAttachmentById = useMemo(() => {
    const map = new Map<string, Attachment>()
    for (const attachment of parentAttachments ?? []) {
      if (attachment.id) map.set(attachment.id, attachment)
    }
    return map
  }, [parentAttachments])

  const countText = isBundle ? `${card.items.length} messages` : "1 message"

  return (
    <CommunitySheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      resizable
      contentTestId={tid.forwardMessagesSheet}
      title={
        <span className="flex w-full min-w-0 items-center gap-2">
          <Forward className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate">
            {isBundle ? "Forwarded messages" : "Forwarded message"}
          </span>
        </span>
      }
      description={
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">{countText}</span>
          <span aria-hidden className="shrink-0 opacity-50">·</span>
          {sourceAction ?? <span className="min-w-0 truncate">{sourceLabel}</span>}
        </span>
      }
      bodyClassName="px-4 py-3"
    >
      <div className="flex flex-col">
        {card.items.map((item, index) => {
          const prev = index > 0 ? card.items[index - 1]! : null
          const showDate = !prev || !isSameCalendarDay(prev.createdAt, item.createdAt)
          const grouped = !showDate && isGroupedWithPrevious(prev, item)
          return (
            <div key={`${item.createdAt}-${index}`}>
              {showDate && item.createdAt && <DateDivider label={formatDateLabel(item.createdAt)} />}
              <ForwardedSheetMessageRow
                item={item}
                index={index}
                grouped={grouped}
                parentAttachmentById={parentAttachmentById}
                readOnly={readOnly}
                onOpenProfile={onOpenProfile}
                onPreviewImage={onPreviewImage}
                onPreviewAttachment={onPreviewAttachment}
              />
            </div>
          )
        })}
      </div>
    </CommunitySheet>
  )
}
