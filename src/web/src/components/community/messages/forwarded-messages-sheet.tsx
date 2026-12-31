"use client"

import * as i18n from "#paraglide/messages"
import { community_messages_forwarded_many_title } from "#paraglide/messages/community_messages_forwarded_many_title"
import {
  community_messages_forwarded_single_title,
} from "#paraglide/messages/community_messages_forwarded_single_title"
import { useCallback, useMemo, useState } from "react"
import { Forward } from "lucide-react"
import { toast } from "sonner"
import { copyTextWithFeedback } from "@/lib/clipboard"
import type {
  ForwardedMessageAttachmentSummary,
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
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import type {
  Attachment,
  FileAttachment,
  ImagePreview,
  RenderMsg,
} from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import type { ForwardedMessagesPreviewTarget } from "@/stores/community"
import { ForwardedSourceLink } from "./forwarded-message-source"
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
  embedded = false,
  target,
  open,
  onOpenChange,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
}: {
  embedded?: boolean
  target: ForwardedMessagesPreviewTarget | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
}) {
  const [lastTarget, setLastTarget] = useState<ForwardedMessagesPreviewTarget | null>(target)
  if (target && target !== lastTarget) {
    setLastTarget(target)
  }
  const activeTarget = target ?? lastTarget
  const hoverCapable = useHoverCapable()
  const hasCanonicalProfile = useCanonicalProfileLookup()

  const parentAttachmentById = useMemo(() => {
    const map = new Map<string, Attachment>()
    for (const attachment of activeTarget?.attachments ?? []) {
      if (attachment.id) map.set(attachment.id, attachment)
    }
    return map
  }, [activeTarget?.attachments])

  const rows = useMemo<RenderMsg[]>(() => {
    const items = activeTarget?.card.items ?? []
    return items.map((item, index) => {
      const prev = index > 0 ? items[index - 1]! : null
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
        avatarSeed: item.authorId ?? item.authorName,
        authorName: item.authorName,
        authorAvatar: item.authorAvatar ?? avatarInitial(item.authorName),
        content: item.content,
        createdAt: item.createdAt,
        grouped,
        ...(itemAttachments.length > 0 ? { attachments: itemAttachments } : {}),
        ...(item.pages && item.pages.length > 0 ? { pages: item.pages } : {}),
      }
    })
  }, [activeTarget?.card.items, hasCanonicalProfile, parentAttachmentById])

  const onCopyId = useCallback((id: string, selectedText?: string) => {
    const row = rows.find((entry) => entry.id === id)
    const text = row ? (selectedText ?? row.content ?? "") : ""
    if (text) {
      void copyTextWithFeedback(text, {
        onSuccess: () => toast(i18n.tools_shell_copied_sr()),
        onError: () => toast.error(i18n.community_shell_inbox_copy_failed()),
      })
    }
  }, [rows])

  const handlePreviewImage = useCallback((image: ImagePreview) => {
    onPreviewImage?.(withImageGallery(image, rows))
  }, [onPreviewImage, rows])

  const handleOpenProfile = useCallback<OpenProfile>(
    (name, event, discriminator, userId, scopeServerId) => {
      onOpenProfile?.(
        name,
        event,
        discriminator,
        userId,
        scopeServerId !== undefined ? scopeServerId : activeTarget?.scopeServerId,
      )
    },
    [activeTarget?.scopeServerId, onOpenProfile],
  )

  const card = activeTarget?.card
  const isBundle = (card?.items.length ?? 0) > 1
  const countText = isBundle
    ? i18n.community_messages_forward_count_many({ count: String(card?.items.length ?? 0) })
    : i18n.community_messages_forward_count_one()

  return (
    <CommunitySheet embedded={embedded}
      open={open && Boolean(card)}
      onOpenChange={onOpenChange}
      resizable
      contentTestId={tid.forwardMessagesSheet}
      title={
        <span className="flex w-full min-w-0 items-center gap-2">
          <Forward className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate">
            {isBundle ? community_messages_forwarded_many_title() : community_messages_forwarded_single_title()}
          </span>
        </span>
      }
      description={card ? (
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">{countText}</span>
          <span aria-hidden className="shrink-0 opacity-50">·</span>
          <ForwardedSourceLink
            card={card}
            readOnly={activeTarget?.readOnly}
            onOpenSourceRef={activeTarget?.onOpenSourceRef}
            onNavigate={() => onOpenChange(false)}
          />
        </span>
      ) : undefined}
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
                  onOpenProfile={activeTarget?.readOnly || !onOpenProfile ? undefined : handleOpenProfile}
                  onCopyId={onCopyId}
                  onPreviewImage={onPreviewImage ? handlePreviewImage : undefined}
                  onPreviewAttachment={onPreviewAttachment}
                  onOpenPage={onOpenPage}
                  pageSourceMessageId={activeTarget?.messageId}
                />
              </div>
            </div>
          )
        })}
      </div>
    </CommunitySheet>
  )
}
