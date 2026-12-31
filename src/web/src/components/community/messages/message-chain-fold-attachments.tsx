"use client"

import { community_messages_fold_more_files_many } from "#paraglide/messages/community_messages_fold_more_files_many"
import { community_messages_fold_more_files_one } from "#paraglide/messages/community_messages_fold_more_files_one"
import { useMemo } from "react"
import { AttachmentCard } from "./media/attachment-card"
import { withImageGallery } from "./media/image-preview-gallery"
import { MessageImageAttachment } from "./media/message-image-attachment"
import { MessageImageStack } from "./media/message-image-stack"
import type { VisibleImageEntry } from "./media/message-image-stack-layout"
import { MAX_FOLDED_FILE_CARDS } from "@/lib/community/messages/message-list-height-key"
import type { Attachment, FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import type { MessageChainFoldAttachment } from "@/lib/community/messages/message-list-items"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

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

export function FoldedAttachmentsShelf({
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
                {hiddenFileCount === 1
                  ? community_messages_fold_more_files_one()
                  : community_messages_fold_more_files_many({ count: String(hiddenFileCount) })}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
