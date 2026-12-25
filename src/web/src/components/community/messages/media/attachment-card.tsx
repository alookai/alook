"use client"

import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"
import { cn } from "@/lib/utils"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useOptionalMediaOverlaysPreload } from "@/stores/community/runtime"
import type { ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { FileAudio, FileCode2, FileVideo } from "lucide-react"
import { Archive, CircleCheck, Download, Eye, File, FileImage, FileSpreadsheet, FileText, LoaderCircle, Presentation, RefreshCw } from "@/components/icons/lucide"
import type { FileAttachment } from "@/lib/community/models/message"
import { attachmentImageFrameStyle } from "./attachment-layout"
import { MediaAttachmentBlock } from "./media-attachment-block"
import { AttachmentContextMenu } from "./attachment-context-menu"
import { tid } from "@/lib/community/testids"
import {
  resolveAttachmentPresentation,
  type AttachmentCategory,
} from "@/lib/community/media/attachment-presentation"
import {
  fileDownloadStatusText,
  useFileDownload,
} from "@/lib/file-download"

const panePreviewLazy = createPreloadableLazy(
  () => import("./attachment-preview-sheet").then(module => module.AttachmentPreviewSheet),
  undefined,
  { label: "attachment" },
)
const PanePreview = panePreviewLazy.Component

const CATEGORY_ICONS: Record<AttachmentCategory, LucideIcon> = {
  image: FileImage,
  pdf: FileText,
  document: FileText,
  spreadsheet: FileSpreadsheet,
  presentation: Presentation,
  text: FileText,
  code: FileCode2,
  audio: FileAudio,
  video: FileVideo,
  archive: Archive,
  unknown: File,
}

const LazyVideoAttachmentBlock = createPreloadableLazy(
  () => import("./video-attachment-block").then(module => module.VideoAttachmentBlock),
  undefined, { label: "video" },
).Component

function VideoAttachmentFallback({ attachment, children }: { attachment: FileAttachment; children?: ReactNode }) {
  return (
    <article
      data-testid={tid.mediaBlock(attachment.name)}
      data-media-kind="video"
      className="alook-video-attachment flex max-w-full flex-col items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40 [--attachment-image-max-height:200px] sm:[--attachment-image-max-height:240px]"
      style={attachmentImageFrameStyle(undefined, undefined)}
    >
      {children}
    </article>
  )
}

export function AttachmentCard({
  attachment,
  onPreview,
  contextMenuDisabled,
}: {
  attachment: FileAttachment
  onPreview?: (attachment: FileAttachment) => void
  contextMenuDisabled?: boolean
}) {
  const presentation = resolveAttachmentPresentation(attachment.name, attachment.contentType)
  const hasUrl = attachment.url.trim().length > 0
  if (hasUrl && presentation.category === "video") {
    return (
      <LazyVideoAttachmentBlock
        key={attachment.url}
        attachment={attachment}
        contextMenuDisabled={contextMenuDisabled}
        loadControl={{
          fallback: <VideoAttachmentFallback attachment={attachment} />,
          wrapStatus: status => (
            <VideoAttachmentFallback attachment={attachment}>
              <div className="flex flex-1 items-center justify-center">{status}</div>
              <FileAttachmentCard embedded attachment={attachment} contextMenuDisabled={contextMenuDisabled} />
            </VideoAttachmentFallback>
          ),
        }}
      />
    )
  }
  if (hasUrl && presentation.category === "audio") {
    return (
      <MediaAttachmentBlock
        attachment={attachment}
        mediaKind={presentation.category}
        contextMenuDisabled={contextMenuDisabled}
      />
    )
  }
  return <FileAttachmentCard attachment={attachment} onPreview={onPreview} contextMenuDisabled={contextMenuDisabled} />
}

function FileAttachmentCard({
  embedded = false,
  attachment,
  onPreview,
  contextMenuDisabled,
}: {
  embedded?: boolean
  attachment: FileAttachment
  onPreview?: (attachment: FileAttachment) => void
  contextMenuDisabled?: boolean
}) {
  const openPane = useOpenDesktopPane()
  const preloadMediaOverlays = useOptionalMediaOverlaysPreload()
  const presentation = resolveAttachmentPresentation(attachment.name, attachment.contentType)
  const preview = onPreview && openPane && attachment.id
    ? (file: FileAttachment) => openPane({
        key: `attachment:${file.id}`,
        title: file.name,
        icon: presentation.category === "code" ? "code" : "file",
        body: close => <PanePreview embedded open attachment={file} onOpenChange={next => { if (!next) close() }} />,
      })
    : onPreview
  const download = useFileDownload(attachment)
  const Icon = CATEGORY_ICONS[presentation.category]
  const hasUrl = attachment.url.trim().length > 0
  const canPreview = hasUrl && presentation.previewKind !== null && !!preview
  const isUnavailable = !hasUrl
  const statusText = canPreview ? null : fileDownloadStatusText(download.state)
  const ActionIcon = canPreview
    ? Eye
    : download.state.status === "downloading"
      ? LoaderCircle
      : (download.state.status === "saved" || download.state.status === "started")
        ? CircleCheck
        : download.state.status === "error"
          ? RefreshCw
          : Download
  const action = canPreview
    ? "Preview"
    : download.state.status === "downloading"
      ? "Cancel download"
      : download.state.status === "error"
        ? "Retry download"
        : "Download"

  const detailText = statusText ?? attachment.size ?? ""
  const handlePrimaryAction = () => (
    canPreview
      ? preview(attachment)
      : hasUrl
        ? (download.state.status === "downloading" ? download.cancel() : void download.start())
        : undefined
  )
  const handlePreviewIntent = canPreview
    ? () => {
        preloadMediaOverlays()
        if (openPane && attachment.id && !isDataSaverEnabled()) {
          void panePreviewLazy.preload().catch(() => undefined)
        }
      }
    : undefined
  const card = (
    <button
      type="button"
      disabled={isUnavailable}
      data-testid={tid.attachmentCard(attachment.name)}
      data-attachment-category={presentation.category}
      onClick={handlePrimaryAction}
      onPointerEnter={handlePreviewIntent}
      onFocus={handlePreviewIntent}
      onTouchStart={handlePreviewIntent}
      className={cn("flex w-full max-w-[320px] items-center gap-2 rounded-lg border border-border bg-card p-2 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground", embedded && "rounded-none border-0 border-t")}
      aria-label={detailText ? `${action} ${attachment.name}, ${detailText}` : `${action} ${attachment.name}`}
      aria-busy={!canPreview && download.state.status === "downloading"}
    >
      <Icon className="size-7 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="truncate text-sm font-medium text-foreground">{attachment.name}</div>
        {statusText ? (
          <>
            {" "}
            <div
              role={download.state.status === "error" ? "alert" : "status"}
              className="text-xs text-muted-foreground"
            >
              {statusText}
            </div>
          </>
        ) : attachment.size && (
          <>
            {" "}
            <div className="text-xs text-muted-foreground">{attachment.size}</div>
          </>
        )}
      </div>
      {!isUnavailable && (
        <ActionIcon
          className={`size-4 shrink-0 text-muted-foreground ${download.state.status === "downloading" ? "animate-spin motion-reduce:animate-none" : ""}`}
        />
      )}
    </button>
  )
  return (
    <AttachmentContextMenu
      attachmentName={attachment.name}
      trigger={card}
      disabled={contextMenuDisabled || isUnavailable}
      onOpen={canPreview ? () => preview(attachment) : undefined}
      onDownload={() => { if (hasUrl) void download.start() }}
      downloading={download.state.status === "downloading"}
    />
  )
}
