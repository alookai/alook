"use client"

import * as m from "#paraglide/messages"
import {
  community_messages_image_unavailable_aria,
} from "#paraglide/messages/community_messages_image_unavailable_aria"
import { community_messages_memes_save_item_aria } from "#paraglide/messages/community_messages_memes_save_item_aria"
import { community_messages_memes_saved_item_aria } from "#paraglide/messages/community_messages_memes_saved_item_aria"
import { community_settings_saved_label } from "#paraglide/messages/community_settings_saved_label"
import { tools_codex_save_prefix } from "#paraglide/messages/tools_codex_save_prefix"
import { toast } from "sonner"
import { Check, Heart, ImageOff, LoaderCircle } from "@/components/icons/lucide"
import { RemoteContentImage } from "@/components/remote-image/remote-image"
import { resolveStickerDisplayUrl, useSaveAttachmentToMemes } from "@/hooks/community/use-memes"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { isPrimaryUnmodifiedPointerDown } from "@/lib/analytics-foundation"
import { useOptionalMediaOverlaysPreload } from "@/stores/community/runtime"
import { startMediaPreviewOpen } from "@/lib/community/analytics/overlay-open-spans"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { captureFlightRect, findLightboxSourceRect, type FlightRect } from "@/lib/motion/lightbox-flight"
import { useFileDownload } from "@/lib/file-download"
import { useMediaTransfer } from "@/hooks/use-media-transfer"
import { AttachmentContextMenu } from "./attachment-context-menu"
import { attachmentImageFrameStyle, stickerImageFrameStyle } from "./attachment-layout"
import { cn } from "@/lib/utils"

export function MessageImageAttachment({
  attachment,
  sourceKey,
  onOpen,
  onReady,
  testId,
  contextMenuDisabled,
  compact,
}: {
  attachment: Extract<Attachment, { kind: "image" }>
  sourceKey?: string
  onOpen?: (originRect?: FlightRect | null) => void
  onReady?: () => void
  testId: string
  contextMenuDisabled?: boolean
  compact?: boolean
}) {
  const download = useFileDownload(attachment)
  const transfer = useMediaTransfer({
    url: attachment.url,
    name: attachment.name,
    contentType: attachment.contentType,
    kind: "image",
  })
  const hoverCapable = useHoverCapable()
  const preloadMediaOverlays = useOptionalMediaOverlaysPreload()
  const saveMeme = useSaveAttachmentToMemes(attachment.id, attachment.url)

  const isSticker = attachment.displayMode === "sticker"
  const src = isSticker
    ? resolveStickerDisplayUrl(attachment)
    : (attachment.contentType?.toLowerCase() === "image/gif" ? attachment.url : (attachment.thumbnailUrl ?? attachment.url))
  const handleActivate = !isSticker && onOpen
    ? (e: React.MouseEvent<HTMLButtonElement>) => onOpen(captureFlightRect(e.currentTarget.closest("[data-remote-image-frame]")?.querySelector("img") ?? e.currentTarget) ?? findLightboxSourceRect(sourceKey))
    : undefined
  const handleActivatePointerDown = handleActivate
    ? (e: React.PointerEvent<HTMLButtonElement>) => {
        if (isPrimaryUnmodifiedPointerDown(e)) {
          startMediaPreviewOpen("image_lightbox", sourceKey ?? attachment.url, { pointerDown: true })
        }
      }
    : undefined
  const showHoverSavePill = isSticker && hoverCapable && saveMeme.canSave && !contextMenuDisabled
  const frameStyle = isSticker ? stickerImageFrameStyle(attachment.width, attachment.height) : attachmentImageFrameStyle(attachment.width, attachment.height)

  const imageElement = (
    <RemoteContentImage
      data-testid={testId}
      data-attachment-display-mode={isSticker ? "sticker" : undefined}
      lightboxSourceKey={isSticker ? undefined : sourceKey}
      src={src}
      alt={attachment.name}
      width={attachment.width}
      height={attachment.height}
      draggable={isSticker ? false : undefined}
      loading={isSticker ? "eager" : "lazy"}
      fetchPriority={isSticker ? "high" : undefined}
      onActivate={handleActivate}
      onActivatePointerDown={handleActivatePointerDown}
      onActivateIntent={handleActivate ? preloadMediaOverlays : undefined}
      frameClassName={cn(
        "block max-w-full",
        isSticker
          ? "rounded-none border-0 bg-transparent"
          : cn(
              "rounded-lg border border-border transition-colors hover:border-primary/40",
              compact
                ? "[--attachment-image-max-height:120px] sm:[--attachment-image-max-height:140px]"
                : "[--attachment-image-max-height:200px] sm:[--attachment-image-max-height:240px]",
            ),
      )}
      frameStyle={frameStyle}
      imageClassName={cn(
        "block object-contain",
        isSticker
          ? "pointer-events-none select-none [-webkit-user-drag:none] [-webkit-touch-callout:none]"
          : "rounded-lg",
      )}
      errorLabel={
        <ImageOff role="img" aria-label={community_messages_image_unavailable_aria()} className="size-7" />
      }
      onReady={onReady}
      renderFrame={(frame) => (
        <AttachmentContextMenu
          attachmentName={attachment.name} trigger={frame}
          onOpen={!isSticker && onOpen ? () => onOpen(findLightboxSourceRect(sourceKey)) : undefined}
          onDownload={(isSticker ? !saveMeme.canSave : !transfer.canSaveToPhotos)
            ? () => {
                void download.start((receipt) => {
                  if (receipt.status === "error") toast.error(m.community_messages_transfer_save_error())
                })
              }
            : undefined}
          downloading={download.state.status === "downloading"}
          downloadLabel={transfer.preferSaveToFilesLabel ? m.community_messages_media_save_file() : m.nav_download()}
          onCopyImage={!isSticker && transfer.canCopyImage ? () => { void transfer.copyImage() } : undefined}
          copyingImage={transfer.busyAction === "copy"}
          onSaveToPhotos={!isSticker && transfer.canSaveToPhotos ? () => { void transfer.saveToPhotos() } : undefined}
          savingToPhotos={transfer.busyAction === "photos"}
          onShare={!isSticker && transfer.canShare ? () => { void transfer.share() } : undefined}
          sharing={transfer.busyAction === "share"}
          onSaveToMemes={saveMeme.canSave ? saveMeme.save : undefined}
          savedToMemes={saveMeme.saved} savingToMemes={saveMeme.saving}
          allowTouchMenu={isSticker} disabled={contextMenuDisabled}
        />
      )}
    />
  )

  if (!showHoverSavePill) return imageElement

  return (
    <div
      data-slot="message-sticker-attachment"
      style={{ width: frameStyle.width }}
      className="group/media relative max-w-full self-start align-top"
    >
      {imageElement}
      <button
        type="button"
        data-testid={tid.attachmentSaveMeme}
        data-saved={saveMeme.saved ? "true" : "false"}
        disabled={saveMeme.saving || saveMeme.saved}
        aria-label={saveMeme.saved
          ? community_messages_memes_saved_item_aria({ name: attachment.name })
          : community_messages_memes_save_item_aria({ name: attachment.name })}
        onClick={(e) => { e.stopPropagation(); saveMeme.save() }}
        className="pointer-events-none absolute top-1 right-1 z-2 inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-background px-2.5 text-xs font-medium text-foreground opacity-0 shadow-(--e1) transition-opacity duration-150 group-hover/media:pointer-events-auto group-hover/media:opacity-100 group-focus-within/media:pointer-events-auto group-focus-within/media:opacity-100 hover:bg-muted focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:text-muted-foreground motion-reduce:transition-none"
      >
        {saveMeme.saving ? <LoaderCircle aria-hidden="true" className="size-3 animate-spin motion-reduce:animate-none" /> : saveMeme.saved ? <Check aria-hidden="true" className="size-3" /> : <Heart aria-hidden="true" className="size-3" />}
        <span>{saveMeme.saved ? community_settings_saved_label() : tools_codex_save_prefix().trim()}</span>
      </button>
    </div>
  )
}
