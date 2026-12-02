"use client"

import { useRef } from "react"
import { toast } from "sonner"
import { ImageOff } from "@/components/icons/lucide"
import { RemoteContentImage } from "@/components/remote-image/remote-image"
import type { Attachment } from "@/lib/community/models/message"
import { captureRect, type MotionRect } from "@/lib/motion/continuity"
import { useFileDownload } from "@/lib/file-download"
import { AttachmentContextMenu } from "./attachment-context-menu"
import { attachmentImageFrameStyle } from "./attachment-layout"

export function MessageImageAttachment({
  attachment,
  onOpen,
  onReady,
  testId,
  contextMenuDisabled,
}: {
  attachment: Extract<Attachment, { kind: "image" }>
  onOpen?: (originRect?: MotionRect | null) => void
  onReady?: () => void
  testId: string
  contextMenuDisabled?: boolean
}) {
  const download = useFileDownload(attachment)
  const containerRef = useRef<HTMLDivElement>(null)
  const handleOpen = onOpen
    ? () => onOpen(captureRect(containerRef.current?.firstElementChild ?? containerRef.current))
    : undefined

  return (
    <div ref={containerRef} className="contents">
      <RemoteContentImage
        data-testid={testId}
        src={attachment.thumbnailUrl ?? attachment.url}
        alt={attachment.name}
        width={attachment.width}
        height={attachment.height}
        onActivate={handleOpen}
        frameClassName="block max-w-full rounded-lg border border-border [--attachment-image-max-height:200px] transition-colors hover:border-primary/40 sm:[--attachment-image-max-height:240px]"
        frameStyle={attachmentImageFrameStyle(attachment.width, attachment.height)}
        imageClassName="block rounded-lg object-contain"
        errorLabel={<ImageOff role="img" aria-label="Image unavailable" className="size-7" />}
        onReady={onReady}
        renderFrame={(frame) => (
          <AttachmentContextMenu
            attachmentName={attachment.name}
            trigger={frame}
            onOpen={handleOpen}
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
    </div>
  )
}
