"use client"

import { Suspense, lazy, useCallback, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from "react"
import type { LucideIcon } from "lucide-react"
import { FileAudio, FileCode2, FileVideo } from "lucide-react";
import { Archive, ArrowUpRight, CircleCheck, Download, Eye, File, FileImage, FileSpreadsheet, FileText, LoaderCircle, Presentation, RefreshCw, Shield } from "@/components/icons/lucide";
import { Tooltip, TooltipContent } from "@/components/ui/tooltip"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import {
  markHoverTooltipClosed,
  useDismissTooltipOnOutsideInteraction,
  useHoverTooltipDelay,
} from "@/hooks/use-hover-tooltip-delay"
import { useCanonicalCommunityIdentity, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { privacyHref } from "@/lib/community/navigation/community-route"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { cn } from "@/lib/utils"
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

const LazyVideoAttachmentBlock = lazy(() =>
  import("./video-attachment-block").then((module) => ({
    default: module.VideoAttachmentBlock,
  })),
)

function VideoAttachmentFallback({ attachment }: { attachment: FileAttachment }) {
  return (
    <article
      data-testid={tid.mediaBlock(attachment.name)}
      data-media-kind="video"
      className="alook-video-attachment block max-w-full overflow-hidden rounded-lg border border-border bg-muted/40 [--attachment-image-max-height:200px] sm:[--attachment-image-max-height:240px]"
      style={attachmentImageFrameStyle(undefined, undefined)}
    >
      <span className="sr-only" role="status">Loading media…</span>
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
      <Suspense fallback={<VideoAttachmentFallback attachment={attachment} />}>
        <LazyVideoAttachmentBlock attachment={attachment} contextMenuDisabled={contextMenuDisabled} />
      </Suspense>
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

const INTERACTIVE_HOVER_CLOSE_DELAY_MS = 150
const MAX_VISIBLE_ATTACHMENT_PII_FILTERS = 4

export function AttachmentPiiBadge({
  attachment,
  className,
}: {
  attachment: Pick<FileAttachment, "piiFiltered" | "piiFilters" | "piiBotId">
  className?: string
}) {
  const shareMode = useIsShareImage()
  const canHover = useHoverCapable()
  const registry = useOptionalCommunityDbRegistry()
  const targetBotId = !shareMode ? attachment.piiBotId : undefined
  const botProfile = useCanonicalCommunityIdentity(targetBotId)
  const { schedule, scheduleAfter, cancel } = useHoverTooltipDelay()
  const [anchorEl, setAnchorEl] = useState<HTMLSpanElement | null>(null)
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const [pinnedOpen, setPinnedOpen] = useState(false)
  const focusTurnOffOnOpenRef = useRef(false)

  const rawOwnerFilters = !shareMode && attachment.piiFilters && attachment.piiFilters.length > 0
    ? attachment.piiFilters
    : undefined
  const ownerVerified = Boolean(
    !shareMode
    && targetBotId
    && rawOwnerFilters
    && (!botProfile || isViewerOwnedBotProfile(botProfile, registry?.accountId)),
  )
  const ownerFilters = ownerVerified ? rawOwnerFilters : undefined
  const canTurnOff = Boolean(ownerVerified && targetBotId && ownerFilters && ownerFilters.length > 0)

  const closeTooltip = useCallback(() => {
    cancel()
    focusTurnOffOnOpenRef.current = false
    setPinnedOpen(false)
    setTooltipOpen((prev) => {
      if (prev) markHoverTooltipClosed()
      return false
    })
  }, [cancel])

  const scheduleClose = useCallback(() => {
    cancel()
    if (pinnedOpen) return
    if (!canTurnOff) {
      closeTooltip()
      return
    }
    scheduleAfter(closeTooltip, INTERACTIVE_HOVER_CLOSE_DELAY_MS)
  }, [canTurnOff, cancel, closeTooltip, pinnedOpen, scheduleAfter])

  const handleTurnOffLinkRef = useCallback((el: HTMLAnchorElement | null) => {
    if (el && focusTurnOffOnOpenRef.current) {
      focusTurnOffOnOpenRef.current = false
      el.focus()
    }
  }, [])

  useDismissTooltipOnOutsideInteraction(tooltipOpen, anchorEl, closeTooltip, contentEl)

  const handleClick = useCallback((event: MouseEvent<HTMLSpanElement>) => {
    event.stopPropagation()
    if (shareMode) return
    cancel()
    if (tooltipOpen && (pinnedOpen || !canHover)) {
      closeTooltip()
      return
    }
    setPinnedOpen(true)
    setTooltipOpen(true)
  }, [canHover, cancel, closeTooltip, pinnedOpen, shareMode, tooltipOpen])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLSpanElement>) => {
    if (!canTurnOff) return
    if (event.key === "Escape") {
      if (tooltipOpen) {
        event.preventDefault()
        event.stopPropagation()
        closeTooltip()
      }
      return
    }
    if (event.key !== "Enter" && event.key !== " ") return
    event.preventDefault()
    event.stopPropagation()
    cancel()
    if (tooltipOpen) {
      closeTooltip()
      return
    }
    focusTurnOffOnOpenRef.current = true
    setPinnedOpen(true)
    setTooltipOpen(true)
  }, [canTurnOff, cancel, closeTooltip, tooltipOpen])

  const handleTurnOffKeyDown = useCallback((event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key !== "Escape") return
    event.preventDefault()
    event.stopPropagation()
    closeTooltip()
    anchorEl?.focus()
  }, [anchorEl, closeTooltip])

  const handleTurnOffBlur = useCallback((event: FocusEvent<HTMLAnchorElement>) => {
    const next = event.relatedTarget
    if (next instanceof Node && (contentEl?.contains(next) || anchorEl?.contains(next))) return
    closeTooltip()
  }, [anchorEl, closeTooltip, contentEl])

  const handleTurnOffClick = useCallback((event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      closeTooltip()
      return
    }
    const navigatePath = registry?.runtime.ui.get().uiHandlers.navigatePath
    if (!navigatePath) {
      closeTooltip()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    closeTooltip()
    navigatePath(href)
  }, [closeTooltip, registry])

  if (!attachment.piiFiltered) return null

  const singleFilter = ownerFilters && ownerFilters.length === 1 ? ownerFilters[0] : undefined
  const singleHref = canTurnOff && targetBotId && singleFilter
    ? privacyHref(targetBotId, singleFilter.filterId)
    : null
  const visibleOwnerFilters = canTurnOff && targetBotId && ownerFilters && ownerFilters.length > 1
    ? ownerFilters.slice(0, MAX_VISIBLE_ATTACHMENT_PII_FILTERS)
    : null
  const hiddenOwnerFilterCount = visibleOwnerFilters && ownerFilters
    ? ownerFilters.length - visibleOwnerFilters.length
    : 0
  const manageAllHref = hiddenOwnerFilterCount > 0 && targetBotId ? privacyHref(targetBotId) : null

  return (
    <>
      <span
        ref={setAnchorEl}
        data-attachment-pii-filtered="true"
        role={canTurnOff ? "button" : "img"}
        aria-label="Filtered by privacy filters"
        tabIndex={canTurnOff ? 0 : undefined}
        aria-expanded={canTurnOff ? tooltipOpen : undefined}
        onPointerDown={shareMode ? undefined : (event) => {
          event.stopPropagation()
        }}
        onPointerEnter={shareMode ? undefined : (event) => {
          if (event.pointerType === "touch") return
          schedule(() => setTooltipOpen(true))
        }}
        onPointerLeave={shareMode ? undefined : (event) => {
          if (event.pointerType === "touch") return
          scheduleClose()
        }}
        onClick={shareMode ? undefined : handleClick}
        onKeyDown={canTurnOff ? handleKeyDown : undefined}
        className={cn(
          "inline-flex items-center gap-1 whitespace-nowrap rounded-sm bg-muted px-1.5 py-0.5 font-sans text-xs font-medium leading-none text-muted-foreground",
          canTurnOff
            ? "cursor-pointer transition-colors hover:bg-muted-foreground/20 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
            : !shareMode
              ? "cursor-help"
              : "",
          className,
        )}
      >
        <Shield aria-hidden="true" className="size-2.5 shrink-0 opacity-80" />
        <span>Filtered</span>
      </span>
      {!shareMode && tooltipOpen && anchorEl && (
        <Tooltip open>
          <TooltipContent
            ref={setContentEl}
            anchor={anchorEl}
            side="top"
            sideOffset={6}
            data-touch-allowed="true"
            onPointerEnter={canTurnOff ? (event) => {
              if (event.pointerType === "touch") return
              cancel()
            } : undefined}
            onPointerLeave={canTurnOff ? (event) => {
              if (event.pointerType === "touch") return
              scheduleClose()
            } : undefined}
            className={cn(
              "flex-col items-start gap-0.5 text-left leading-snug",
              canTurnOff ? "pointer-events-auto" : "",
            )}
          >
            <span className="font-medium">
              {singleFilter
                ? `Hidden by ${singleFilter.filterName}`
                : ownerFilters && ownerFilters.length > 1
                  ? `Hidden by ${ownerFilters.length} Privacy Filters`
                  : "Hidden by Privacy Filters"}
            </span>
            <span className="opacity-80">Filtered locally before sending.</span>
            {singleHref && (
              <a
                ref={handleTurnOffLinkRef}
                href={singleHref}
                onClick={(event) => handleTurnOffClick(event, singleHref)}
                onKeyDown={handleTurnOffKeyDown}
                onBlur={handleTurnOffBlur}
                className="-mx-1 -mb-0.5 mt-1 inline-flex w-fit touch-manipulation items-center gap-0.5 rounded-xs px-1 py-0.5 font-medium underline underline-offset-2 opacity-95 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-background/70"
              >
                Turn it off
                <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
              </a>
            )}
            {visibleOwnerFilters && targetBotId && (
              <div className="mt-1 flex w-full flex-col gap-1">
                {visibleOwnerFilters.map((filter, index) => {
                  const href = privacyHref(targetBotId, filter.filterId)
                  return (
                    <div key={filter.filterId} className="flex items-center justify-between gap-3">
                      <span className="max-w-44 truncate font-medium">{filter.filterName}</span>
                      <a
                        ref={index === 0 ? handleTurnOffLinkRef : undefined}
                        href={href}
                        onClick={(event) => handleTurnOffClick(event, href)}
                        onKeyDown={handleTurnOffKeyDown}
                        onBlur={handleTurnOffBlur}
                        className="-mx-1 inline-flex shrink-0 touch-manipulation items-center gap-0.5 rounded-xs px-1 py-0.5 font-medium underline underline-offset-2 opacity-95 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-background/70"
                      >
                        Turn it off
                        <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                      </a>
                    </div>
                  )
                })}
                {manageAllHref && hiddenOwnerFilterCount > 0 && (
                  <div className="mt-0.5 flex items-center justify-between gap-3 border-t border-background/20 pt-1">
                    <span className="opacity-80">+{hiddenOwnerFilterCount} more</span>
                    <a
                      href={manageAllHref}
                      onClick={(event) => handleTurnOffClick(event, manageAllHref)}
                      onKeyDown={handleTurnOffKeyDown}
                      onBlur={handleTurnOffBlur}
                      className="-mx-1 inline-flex shrink-0 touch-manipulation items-center gap-0.5 rounded-xs px-1 py-0.5 font-medium underline underline-offset-2 opacity-95 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-background/70"
                    >
                      Manage all
                      <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                    </a>
                  </div>
                )}
              </div>
            )}
          </TooltipContent>
        </Tooltip>
      )}
    </>
  )
}

function FileAttachmentCard({
  attachment,
  onPreview,
  contextMenuDisabled,
}: {
  attachment: FileAttachment
  onPreview?: (attachment: FileAttachment) => void
  contextMenuDisabled?: boolean
}) {
  const presentation = resolveAttachmentPresentation(attachment.name, attachment.contentType)
  const download = useFileDownload(attachment)
  const Icon = CATEGORY_ICONS[presentation.category]
  const hasUrl = attachment.url.trim().length > 0
  const canPreview = hasUrl && presentation.previewKind !== null && !!onPreview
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
      ? onPreview(attachment)
      : hasUrl
        ? (download.state.status === "downloading" ? download.cancel() : void download.start())
        : undefined
  )
  const card = attachment.piiFiltered ? (
    <div
      data-attachment-category={presentation.category}
      className={cn(
        "relative flex w-full max-w-[320px] items-center gap-2 rounded-lg border border-border bg-card p-2 text-left transition-colors",
        isUnavailable
          ? "cursor-not-allowed bg-muted text-muted-foreground"
          : "hover:bg-accent has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-ring",
      )}
    >
      <button
        type="button"
        disabled={isUnavailable}
        data-testid={tid.attachmentCard(attachment.name)}
        data-attachment-category={presentation.category}
        onClick={handlePrimaryAction}
        aria-label={detailText ? `${action} ${attachment.name}, ${detailText}` : `${action} ${attachment.name}`}
        aria-busy={!canPreview && download.state.status === "downloading"}
        className="absolute inset-0 z-0 rounded-lg focus-visible:outline-none disabled:cursor-not-allowed"
      />
      <Icon className="pointer-events-none relative z-0 size-7 shrink-0 text-muted-foreground" />
      <div className="pointer-events-none relative z-0 flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="truncate text-sm font-medium text-foreground">{attachment.name}</div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {statusText ? (
            <span role={download.state.status === "error" ? "alert" : "status"}>{statusText}</span>
          ) : attachment.size ? (
            <span>{attachment.size}</span>
          ) : null}
          <AttachmentPiiBadge attachment={attachment} className="pointer-events-auto relative z-10" />
        </div>
      </div>
      {!isUnavailable && (
        <ActionIcon
          className={`pointer-events-none relative z-0 size-4 shrink-0 text-muted-foreground ${download.state.status === "downloading" ? "animate-spin motion-reduce:animate-none" : ""}`}
        />
      )}
    </div>
  ) : (
    <button
      type="button"
      disabled={isUnavailable}
      data-testid={tid.attachmentCard(attachment.name)}
      data-attachment-category={presentation.category}
      onClick={handlePrimaryAction}
      className="flex w-full max-w-[320px] items-center gap-2 rounded-lg border border-border bg-card p-2 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground"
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
  return <AttachmentContextMenu
    attachmentName={attachment.name}
    trigger={card}
    disabled={contextMenuDisabled || isUnavailable}
    onOpen={canPreview ? () => onPreview(attachment) : undefined}
    onDownload={() => { if (hasUrl) void download.start() }}
    downloading={download.state.status === "downloading"}
  />
}
