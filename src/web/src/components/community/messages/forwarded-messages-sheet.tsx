"use client"

import { useCallback, useMemo } from "react"
import { Forward } from "lucide-react"
import { toast } from "sonner"
import type {
  ForwardedMessageAttachmentSummary,
  ForwardedMessageEmbed,
  ForwardedMessageItem,
} from "@alook/shared"
import { DateDivider } from "@/components/community/dividers"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useCanonicalProfileLookup } from "@/lib/community-db/projections"
import { formatDateLabel } from "@/lib/community/format-time"
import { formatAttachmentSize } from "@/lib/community/media/attachment-presentation"
import { avatarInitial } from "@/lib/community/media/avatar"
import type {
  Attachment,
  FileAttachment,
  ImagePreview,
  RenderMsg,
} from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { withImageGallery } from "./media/image-preview-gallery"
import { MessageRow } from "./message-row"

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

function toFallbackFileAttachment(summary: ForwardedMessageAttachmentSummary): FileAttachment {
  return {
    id: summary.id,
    kind: "file",
    name: summary.filename,
    url: "",
    contentType: summary.contentType,
    sizeBytes: summary.size,
    size: formatAttachmentSize(summary.size),
  }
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
  const hoverCapable = useHoverCapable()
  const hasCanonicalProfile = useCanonicalProfileLookup()
  const isBundle = card.items.length > 1

  const parentAttachmentById = useMemo(() => {
    const map = new Map<string, Attachment>()
    for (const attachment of parentAttachments ?? []) {
      if (attachment.id) map.set(attachment.id, attachment)
    }
    return map
  }, [parentAttachments])

  const rows = useMemo<RenderMsg[]>(() => (
    card.items.map((item, index) => {
      const prev = index > 0 ? card.items[index - 1]! : null
      const showDate = !prev || !isSameCalendarDay(prev.createdAt, item.createdAt)
      const grouped = !showDate && isGroupedWithPrevious(prev, item)
      const useCanonical = Boolean(item.authorId && hasCanonicalProfile(item.authorId))
      const itemAttachments = (item.attachments ?? []).map(
        (summary) => parentAttachmentById.get(summary.id) ?? toFallbackFileAttachment(summary),
      )

      return {
        id: `forwarded-item-${index}-${item.createdAt}`,
        type: "chat",
        ...(useCanonical && item.authorId ? { authorId: item.authorId } : {}),
        authorName: item.authorName,
        authorAvatar: item.authorAvatar ?? avatarInitial(item.authorName),
        content: item.content,
        createdAt: item.createdAt,
        grouped,
        ...(itemAttachments.length > 0 ? { attachments: itemAttachments } : {}),
      }
    })
  ), [card.items, hasCanonicalProfile, parentAttachmentById])

  const onCopyId = useCallback((id: string, selectedText?: string) => {
    const target = rows.find((row) => row.id === id)
    const text = target ? (selectedText ?? target.content ?? "") : ""
    if (text) {
      void navigator.clipboard?.writeText(text)
      toast("Copied to clipboard")
    }
  }, [rows])

  const handlePreviewImage = useCallback((image: ImagePreview) => {
    onPreviewImage?.(withImageGallery(image, rows))
  }, [onPreviewImage, rows])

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
        {rows.map((m, index) => {
          const prev = index > 0 ? rows[index - 1]! : null
          const showDate = !prev || (
            Boolean(m.createdAt && prev.createdAt)
            && !isSameCalendarDay(prev.createdAt!, m.createdAt!)
          )
          return (
            <div key={m.id} className={!showDate && index > 0 ? (m.grouped ? "mt-1" : "mt-3") : undefined}>
              {showDate && m.createdAt && <DateDivider label={formatDateLabel(m.createdAt)} />}
              <div data-slot="forwarded-sheet-message">
                <MessageRow
                  m={m}
                  hoverCapable={hoverCapable}
                  onOpenThread={() => {}}
                  onOpenProfile={readOnly ? undefined : onOpenProfile}
                  onCopyId={onCopyId}
                  onPreviewImage={onPreviewImage ? handlePreviewImage : undefined}
                  onPreviewAttachment={onPreviewAttachment}
                />
              </div>
            </div>
          )
        })}
      </div>
    </CommunitySheet>
  )
}
