"use client"

import * as m from "#paraglide/messages"
import { community_messages_media_play_video } from "#paraglide/messages/community_messages_media_play_video"
import { community_messages_media_play_video_aria } from "#paraglide/messages/community_messages_media_play_video_aria"
import { community_messages_media_retry_download } from "#paraglide/messages/community_messages_media_retry_download"
import { errors_lazy_target_attachment } from "#paraglide/messages/errors_lazy_target_attachment"
import { errors_lazy_target_video } from "#paraglide/messages/errors_lazy_target_video"
import { canonicalMediaAttachmentUrl, mediaEdgeFallbackUrl } from "@alook/shared/constants/community"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"
import { analyticsNowMs, isPrimaryUnmodifiedPointerDown } from "@/lib/analytics-foundation"
import { startMediaPreviewOpen } from "@/lib/community/analytics/overlay-open-spans"
import { cn } from "@/lib/utils"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useOptionalMediaOverlaysPreload } from "@/stores/community/runtime"
import { useRef, useState, type ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { FileAudio, FileCode2, FileVideo } from "lucide-react"
import {
  Archive, CircleCheck, Download, Eye, File, FileImage,
  FileSpreadsheet, FileText, LoaderCircle, Play, Presentation, RefreshCw,
} from "@/components/icons/lucide"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { FileAttachment } from "@/lib/community/models/message"
import type { DesktopPaneQuoteSource } from "@/lib/community/messages/sidepane-selection-quote"
import { useMessageBlockActions } from "../markdown/message-block-action-bar"
import { attachmentImageFrameStyle } from "./attachment-layout"
import { MediaAttachmentBlock } from "./media-attachment-block"
import { AttachmentContextMenu } from "./attachment-context-menu"
import { tid } from "@/lib/community/testids"
import {
  isAttachmentSizePreviewable,
  resolveAttachmentPresentation,
  type AttachmentCategory,
} from "@/lib/community/media/attachment-presentation"
import {
  measurePosterPaint,
  resolvePosterStartMs,
  trackVideoOp,
  useLazyPosterTiming,
} from "@/lib/community/media/video-telemetry"
import {
  fileDownloadStatusText,
  useFileDownload,
} from "@/lib/file-download"
import { useMediaTransfer } from "@/hooks/use-media-transfer"
import "./video-attachment.css"

const panePreviewLazy = createPreloadableLazy(
  () => import("./attachment-preview-sheet").then(module => module.AttachmentPreviewSheet),
  undefined,
  { stage: "attachment", displayLabel: errors_lazy_target_attachment },
)
const panePreviewLoader = {
  isLoaded: () => panePreviewLazy.isLoaded(),
  preload: () => { if (!isDataSaverEnabled()) void panePreviewLazy.preload().catch(() => undefined) },
}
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

const videoAttachmentLazy = createPreloadableLazy(
  () => import("./video-attachment-block").then(module => module.VideoAttachmentBlock),
  undefined, { stage: "video", displayLabel: errors_lazy_target_video },
)
const LazyVideoAttachmentBlock = videoAttachmentLazy.Component

const VIDEO_FRAME_CLASS =
  "alook-video-attachment block max-w-full overflow-hidden rounded-lg border border-border "
  + "[--attachment-image-max-height:200px] transition-colors hover:border-primary/40 sm:[--attachment-image-max-height:240px]"

function VideoAttachmentCard({ attachment, contextMenuDisabled }: { attachment: FileAttachment; contextMenuDisabled?: boolean }) {
  const [intent, setIntent] = useState<{ mode: "play" | "expand"; clickedAt: number } | null>(null)
  const [cardElement, setCardElement] = useState<HTMLElement | null>(null)
  const [posterStep, setPosterStep] = useState<{ raw: string; step: "fallback" | "failed" } | null>(null)
  const reportedRawUrlRef = useRef<string | null>(null)
  const hoverCapable = useHoverCapable()
  const canonicalUrl = canonicalMediaAttachmentUrl(attachment.url)
  const download = useFileDownload(attachment)
  const transfer = useMediaTransfer({
    url: attachment.url,
    name: attachment.name,
    contentType: attachment.contentType,
    kind: "video",
  })
  const rawPosterUrl = attachment.thumbnailUrl?.trim() || undefined
  const fallbackPosterUrl = mediaEdgeFallbackUrl(rawPosterUrl)
  const step = rawPosterUrl && posterStep?.raw === rawPosterUrl ? posterStep.step : null
  const posterUrl = step === "fallback" && fallbackPosterUrl ? fallbackPosterUrl : rawPosterUrl
  const posterFailed = step === "failed"
  const readPosterTiming = useLazyPosterTiming(cardElement, intent === null && !posterFailed ? posterUrl : undefined)
  const preload = () => { if (!isDataSaverEnabled()) void videoAttachmentLazy.preload().catch(() => undefined) }
  const renderFrame = (body: ReactNode, extra?: string, posterCard?: boolean) => (
    <article
      ref={posterCard ? setCardElement : undefined}
      data-testid={tid.mediaBlock(attachment.name)} data-media-kind="video"
      data-video-poster-card={posterCard ? "" : undefined}
      className={cn(VIDEO_FRAME_CLASS, extra)}
      style={attachmentImageFrameStyle(attachment.width ?? undefined, attachment.height ?? undefined)}
      onPointerEnter={posterCard ? preload : undefined}
    >{body}</article>
  )

  if (rawPosterUrl && posterUrl && intent === null) {
    const reportPoster = (ok: boolean, src?: string) => {
      if (reportedRawUrlRef.current === rawPosterUrl) return
      reportedRawUrlRef.current = rawPosterUrl
      const timing = readPosterTiming()
      if (ok) {
        const stats = measurePosterPaint(src || posterUrl, timing.loadStartMs, timing)
        if (!stats) return
        trackVideoOp("video.poster_paint", "server_thumb", stats.target, "ok", { durationMs: stats.durationMs })
        return
      }
      const errStart = resolvePosterStartMs(timing.loadStartMs, timing)
      trackVideoOp(
        "video.poster_paint", "server_thumb", "cold", "error",
        errStart !== undefined ? { startedAtMs: errStart } : undefined,
      )
    }
    const startButton = (
      <button
        type="button"
        className="alook-video-start"
        aria-label={community_messages_media_play_video_aria({ name: attachment.name })}
        onFocus={preload}
        onTouchStart={preload}
        onClick={() => setIntent({ mode: "play", clickedAt: analyticsNowMs() })}
      >
        <span className="alook-video-start-badge"><Play /></span>
      </button>
    )
    const card = renderFrame(
      <div className="alook-video-picture">
        {!posterFailed && (
          <img src={posterUrl} alt={attachment.name} loading="lazy" decoding="async" className="alook-video-element"
            onLoad={(event) => reportPoster(true, event.currentTarget.currentSrc)}
            onError={() => {
              if (rawPosterUrl && fallbackPosterUrl && step !== "fallback") {
                setPosterStep({ raw: rawPosterUrl, step: "fallback" })
                return
              }
              if (rawPosterUrl) setPosterStep({ raw: rawPosterUrl, step: "failed" })
              reportPoster(false)
            }} />
        )}
        {hoverCapable
          ? (
            <Tooltip>
              <TooltipTrigger render={startButton} />
              <TooltipContent>{community_messages_media_play_video()}</TooltipContent>
            </Tooltip>
          )
          : startButton}
      </div>,
      undefined, true,
    )
    return (
      <>
        <AttachmentContextMenu attachmentName={attachment.name} trigger={card} disabled={contextMenuDisabled}
          onOpen={() => setIntent({ mode: "expand", clickedAt: analyticsNowMs() })}
          onDownload={() => { void download.start() }} downloading={download.state.status === "downloading"}
          downloadLabel={transfer.preferSaveToFilesLabel ? m.community_messages_media_save_file() : m.nav_download()}
          onSaveToPhotos={transfer.canSaveToPhotos ? () => { void transfer.saveToPhotos() } : undefined}
          savingToPhotos={transfer.busyAction === "photos"}
          saveToPhotosLabel={m.community_messages_media_save_video()}
          onShare={transfer.canShare ? () => { void transfer.share() } : undefined}
          sharing={transfer.busyAction === "share"} />
        {download.state.status === "error" && (
          <div className="alook-video-download-error" role="alert">
            <span>{fileDownloadStatusText(download.state)}</span>
            <button type="button" onClick={() => { void download.start() }}>
              {community_messages_media_retry_download()}
            </button>
          </div>
        )}
      </>
    )
  }

  const fallbackClass = "relative flex flex-col items-center justify-center bg-muted/40"
  const activeAttachment = posterUrl && posterUrl !== rawPosterUrl
    ? { ...attachment, thumbnailUrl: posterUrl }
    : attachment
  return (
    <LazyVideoAttachmentBlock
      key={canonicalUrl} attachment={activeAttachment} contextMenuDisabled={contextMenuDisabled}
      autoPlay={intent?.mode === "play"} initialExpanded={intent?.mode === "expand"}
      playStartMs={intent?.mode === "play" ? intent.clickedAt : undefined}
      loadControl={{
        fallback: renderFrame(
          !posterFailed && posterUrl && <img src={posterUrl} alt={attachment.name} className="alook-video-element" />,
          fallbackClass,
        ),
        wrapStatus: status => renderFrame(<>
          <div className="flex flex-1 items-center justify-center">{status}</div>
          <FileAttachmentCard embedded attachment={attachment} contextMenuDisabled={contextMenuDisabled} />
        </>, fallbackClass),
      }}
    />
  )
}

export function AttachmentCard({ attachment, quoteSource, onPreview, contextMenuDisabled }: {
  attachment: FileAttachment
  quoteSource?: DesktopPaneQuoteSource
  onPreview?: (attachment: FileAttachment) => void
  contextMenuDisabled?: boolean
}) {
  const presentation = resolveAttachmentPresentation(attachment.name, attachment.contentType)
  const hasUrl = attachment.url.trim().length > 0
  if (hasUrl && presentation.category === "video") {
    const key = canonicalMediaAttachmentUrl(attachment.url)
    return <VideoAttachmentCard key={key} attachment={attachment} contextMenuDisabled={contextMenuDisabled} />
  }
  if (hasUrl && presentation.category === "audio") {
    return <MediaAttachmentBlock attachment={attachment} mediaKind="audio" contextMenuDisabled={contextMenuDisabled} />
  }
  return (
    <FileAttachmentCard
      attachment={attachment}
      quoteSource={quoteSource}
      onPreview={onPreview}
      contextMenuDisabled={contextMenuDisabled}
    />
  )
}

function FileAttachmentCard({
  embedded = false,
  attachment,
  quoteSource,
  onPreview,
  contextMenuDisabled,
}: {
  embedded?: boolean
  attachment: FileAttachment
  quoteSource?: DesktopPaneQuoteSource
  onPreview?: (attachment: FileAttachment) => void
  contextMenuDisabled?: boolean
}) {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const blockActions = useMessageBlockActions()
  const openPane = useOpenDesktopPane()
  const preloadMediaOverlays = useOptionalMediaOverlaysPreload()
  const presentation = resolveAttachmentPresentation(attachment.name, attachment.contentType)
  const useDesktopPane = Boolean(onPreview && openPane && attachment.id)
  const preview = useDesktopPane && openPane
    ? (file: FileAttachment) => {
        startMediaPreviewOpen("attachment_sheet", file.id ?? file.url, { loader: panePreviewLoader })
        const channelId = quoteSource?.channelId
          ?? blockActions.channelId
          ?? buttonRef.current?.closest<HTMLElement>("[data-channel-id]")?.getAttribute("data-channel-id")
          ?? null
        const resolvedSource: DesktopPaneQuoteSource | undefined = (
          quoteSource?.messageId ?? blockActions.messageId
        )
          ? {
              messageId: quoteSource?.messageId ?? blockActions.messageId ?? null,
              messageSeq: quoteSource?.messageSeq ?? blockActions.messageSeq ?? null,
              channelId,
              serverId: quoteSource?.serverId ?? null,
              sourceRef: quoteSource?.sourceRef ?? null,
              authorId: quoteSource?.authorId ?? blockActions.authorId ?? null,
              authorName: quoteSource?.authorName ?? blockActions.authorName ?? null,
            }
          : undefined
        openPane({
          key: `attachment:${file.id}`,
          title: file.name,
          icon: presentation.category === "code" ? "code" : "file",
          ...(resolvedSource ? { quoteSource: resolvedSource } : {}),
          body: (close) => (
            <PanePreview
              embedded
              open
              attachment={file}
              quoteSource={resolvedSource}
              onOpenChange={(next) => { if (!next) close() }}
            />
          ),
        })
      }
    : onPreview
  const download = useFileDownload(attachment)
  const transfer = useMediaTransfer({
    url: attachment.url,
    name: attachment.name,
    contentType: attachment.contentType,
    kind: "file",
  })
  const Icon = CATEGORY_ICONS[presentation.category]
  const hasUrl = attachment.url.trim().length > 0
  const canPreview = hasUrl
    && isAttachmentSizePreviewable(presentation.previewKind, attachment.sizeBytes)
    && Boolean(onPreview)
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
    ? m.community_messages_media_preview_label()
    : download.state.status === "downloading"
      ? m.community_messages_media_cancel_download()
      : download.state.status === "error"
        ? community_messages_media_retry_download()
        : m.nav_download()

  const detailText = statusText ?? attachment.size ?? ""
  const handlePrimaryAction = () => (
    canPreview
      ? preview?.(attachment)
      : hasUrl
        ? (download.state.status === "downloading" ? download.cancel() : void download.start())
        : undefined
  )
  const handlePreviewIntent = canPreview
    ? () => {
        if (useDesktopPane) panePreviewLoader.preload()
        else preloadMediaOverlays()
      }
    : undefined
  const card = (
    <button
      ref={buttonRef}
      type="button"
      disabled={isUnavailable}
      data-testid={tid.attachmentCard(attachment.name)}
      data-attachment-category={presentation.category}
      onClick={handlePrimaryAction}
      onPointerDown={canPreview
        ? (event) => {
            if (isPrimaryUnmodifiedPointerDown(event)) {
              startMediaPreviewOpen("attachment_sheet", attachment.id ?? attachment.url, {
                pointerDown: true,
                ...(useDesktopPane ? { loader: panePreviewLoader } : {}),
              })
            }
          }
        : undefined}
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
      onOpen={canPreview ? () => preview?.(attachment) : undefined}
      onDownload={() => { if (hasUrl) void download.start() }}
      downloading={download.state.status === "downloading"}
      downloadLabel={transfer.preferSaveToFilesLabel ? m.community_messages_media_save_file() : m.nav_download()}
      onShare={hasUrl && transfer.canShare ? () => { void transfer.share() } : undefined}
      sharing={transfer.busyAction === "share"}
    />
  )
}
