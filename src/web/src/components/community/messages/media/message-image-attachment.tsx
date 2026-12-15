"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Check, Heart, ImageOff, LoaderCircle } from "@/components/icons/lucide"
import { RemoteContentImage } from "@/components/remote-image/remote-image"
import { useCachedMemeUrl, useSaveAttachmentToMemes } from "@/hooks/community/use-meme-actions"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { isAnimatedMeme, MEME_STICKER_MAX_DISPLAY_PX } from "@/lib/community/memes/types"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { captureFlightRect, findLightboxSourceRect, type FlightRect } from "@/lib/motion/lightbox-flight"
import { useFileDownload } from "@/lib/file-download"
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
}: {
  attachment: Extract<Attachment, { kind: "image" }>
  sourceKey?: string
  onOpen?: (originRect?: FlightRect | null) => void
  onReady?: () => void
  testId: string
  contextMenuDisabled?: boolean
}) {
  const download = useFileDownload(attachment)
  const hoverCapable = useHoverCapable()
  const reducedMotion = useReducedMotion()
  const [reducedMotionPlaying, setReducedMotionPlaying] = useState(false)
  const saveMeme = useSaveAttachmentToMemes(attachment.id)

  const isSticker = attachment.displayMode === "sticker"
  const animated = isAnimatedMeme(attachment)
  const pausedForReducedMotion =
    isSticker && animated && reducedMotion && !reducedMotionPlaying && Boolean(attachment.thumbnailUrl)

  const rawSource = isSticker
    ? (pausedForReducedMotion ? (attachment.thumbnailUrl ?? attachment.url) : attachment.url)
    : (attachment.thumbnailUrl ?? attachment.url)
  const resolvedSrc = useCachedMemeUrl(rawSource, isSticker)

  const handleActivate = pausedForReducedMotion
    ? () => setReducedMotionPlaying(true)
    : onOpen
      ? (event: React.MouseEvent<HTMLButtonElement>) => {
          const img = event.currentTarget.closest("[data-remote-image-frame]")?.querySelector("img")
          const rect = captureFlightRect(img ?? event.currentTarget) ?? findLightboxSourceRect(sourceKey)
          onOpen(rect)
        }
      : undefined
  const handleMenuOpen = onOpen
    ? () => onOpen(findLightboxSourceRect(sourceKey))
    : undefined

  const hasHoverSaveRoom =
    isSticker
    || (
      attachment.width != null
      && attachment.height != null
      && attachment.width >= 160
      && attachment.height >= 96
    )
  const showHoverSavePill = hoverCapable && saveMeme.canSave && !contextMenuDisabled && hasHoverSaveRoom
  const resolvedFrameStyle = isSticker
    ? stickerImageFrameStyle(attachment.width, attachment.height, MEME_STICKER_MAX_DISPLAY_PX)
    : attachmentImageFrameStyle(attachment.width, attachment.height)

  const imageElement = (
    <RemoteContentImage
      data-testid={testId}
      data-attachment-display-mode={isSticker ? "sticker" : undefined}
      lightboxSourceKey={sourceKey}
      src={resolvedSrc}
      alt={attachment.name}
      width={attachment.width}
      height={attachment.height}
      onActivate={handleActivate}
      activateLabel={pausedForReducedMotion ? `Play ${attachment.name}` : undefined}
      frameClassName={cn(
        "block max-w-full",
        isSticker
          ? "rounded-none border-0 bg-transparent"
          : "rounded-lg border border-border [--attachment-image-max-height:200px] transition-colors hover:border-primary/40 sm:[--attachment-image-max-height:240px]",
      )}
      frameStyle={resolvedFrameStyle}
      imageClassName={cn("block object-contain", !isSticker && "rounded-lg")}
      errorLabel={<ImageOff role="img" aria-label="Image unavailable" className="size-7" />}
      onReady={onReady}
      renderFrame={(frame) => (
        <AttachmentContextMenu
          attachmentName={attachment.name}
          trigger={frame}
          onOpen={handleMenuOpen}
          onDownload={() => {
            void download.start((receipt) => {
              if (receipt.status === "error") toast.error("Couldn’t save this attachment")
            })
          }}
          downloading={download.state.status === "downloading"}
          onSaveToMemes={saveMeme.canSave ? saveMeme.save : undefined}
          savedToMemes={saveMeme.saved}
          savingToMemes={saveMeme.saving}
          disabled={contextMenuDisabled}
        />
      )}
    />
  )

  if (!showHoverSavePill && !pausedForReducedMotion) {
    return imageElement
  }

  return (
    <div
      data-slot={isSticker ? "message-sticker-attachment" : "message-image-attachment-wrap"}
      style={{ width: resolvedFrameStyle.width }}
      className={cn(
        "group/media relative max-w-full self-start align-top",
        !isSticker && "[--attachment-image-max-height:200px] sm:[--attachment-image-max-height:240px]",
      )}
    >
      {imageElement}
      {pausedForReducedMotion && (
        <span
          aria-hidden="true"
          data-slot="sticker-paused-badge"
          className="pointer-events-none absolute bottom-1.5 left-1.5 z-2 origin-bottom-left scale-80 rounded bg-foreground/75 px-1.5 py-0.5 text-xs leading-none font-semibold tracking-wide text-background uppercase"
        >
          GIF
        </span>
      )}
      {showHoverSavePill && (
        <button
          type="button"
          data-testid={tid.attachmentSaveMeme}
          data-saved={saveMeme.saved ? "true" : "false"}
          disabled={saveMeme.saving || saveMeme.saved}
          aria-label={saveMeme.saved ? `Saved ${attachment.name} to Memes` : `Save ${attachment.name} to Memes`}
          onClick={(event) => {
            event.stopPropagation()
            saveMeme.save()
          }}
          className={`pointer-events-none absolute ${isSticker ? "top-1 right-1" : "top-2 right-2"} z-2 inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-background/95 px-2.5 text-xs font-medium text-foreground opacity-0 shadow-(--e1) transition-opacity duration-150 group-hover/media:pointer-events-auto group-hover/media:opacity-100 group-focus-within/media:pointer-events-auto group-focus-within/media:opacity-100 hover:bg-accent focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:text-muted-foreground motion-reduce:transition-none`}
        >
          {saveMeme.saving ? (
            <LoaderCircle aria-hidden="true" className="size-3 animate-spin motion-reduce:animate-none" />
          ) : saveMeme.saved ? (
            <Check aria-hidden="true" className="size-3" />
          ) : (
            <Heart aria-hidden="true" className="size-3" />
          )}
          <span>{saveMeme.saved ? "Saved" : "Save"}</span>
        </button>
      )}
    </div>
  )
}
