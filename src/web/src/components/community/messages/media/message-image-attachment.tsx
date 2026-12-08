"use client"

import { toast } from "sonner"
import { ImageOff } from "@/components/icons/lucide"
import { RemoteContentImage } from "@/components/remote-image/remote-image"
import type { Attachment } from "@/lib/community/models/message"
import { captureFlightRect, findLightboxSourceRect, type FlightRect } from "@/lib/motion/lightbox-flight"
import { useFileDownload } from "@/lib/file-download"
import { AttachmentContextMenu } from "./attachment-context-menu"
import { attachmentImageFrameStyle } from "./attachment-layout"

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
  const handleActivate = onOpen
    ? (event: React.MouseEvent<HTMLButtonElement>) => {
        const img = event.currentTarget.closest("[data-remote-image-frame]")?.querySelector("img")
        const rect = captureFlightRect(img ?? event.currentTarget) ?? findLightboxSourceRect(sourceKey)
        onOpen(rect)
      }
    : undefined
  const handleMenuOpen = onOpen
    ? () => onOpen(findLightboxSourceRect(sourceKey))
    : undefined

  return (
    <RemoteContentImage
      data-testid={testId}
      lightboxSourceKey={sourceKey}
      src={attachment.thumbnailUrl ?? attachment.url}
      alt={attachment.name}
      width={attachment.width}
      height={attachment.height}
      onActivate={handleActivate}
      frameClassName="block max-w-full rounded-lg border border-border [--attachment-image-max-height:200px] transition-colors hover:border-primary/40 sm:[--attachment-image-max-height:240px]"
      frameStyle={attachmentImageFrameStyle(attachment.width, attachment.height)}
      imageClassName="block rounded-lg object-contain"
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
          disabled={contextMenuDisabled}
        />
      )}
    />
  )
}
