"use client"

import { community_messages_media_save_file } from "#paraglide/messages/community_messages_media_save_file"
import { nav_download } from "#paraglide/messages/nav_download"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_action_share } from "#paraglide/messages/common_action_share"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_messages_copying } from "#paraglide/messages/community_messages_copying"
import { community_messages_lightbox_cancel_aria } from "#paraglide/messages/community_messages_lightbox_cancel_aria"
import { community_messages_lightbox_close_aria } from "#paraglide/messages/community_messages_lightbox_close_aria"
import { community_messages_lightbox_controls_aria } from "#paraglide/messages/community_messages_lightbox_controls_aria"
import { community_messages_lightbox_copied_aria } from "#paraglide/messages/community_messages_lightbox_copied_aria"
import { community_messages_lightbox_copy_aria } from "#paraglide/messages/community_messages_lightbox_copy_aria"
import { community_messages_lightbox_fit } from "#paraglide/messages/community_messages_lightbox_fit"
import { community_messages_lightbox_index_aria } from "#paraglide/messages/community_messages_lightbox_index_aria"
import { community_messages_lightbox_load_error } from "#paraglide/messages/community_messages_lightbox_load_error"
import { community_messages_lightbox_loading_aria } from "#paraglide/messages/community_messages_lightbox_loading_aria"
import {
  community_messages_lightbox_loading_original,
} from "#paraglide/messages/community_messages_lightbox_loading_original"
import { community_messages_lightbox_nav_aria } from "#paraglide/messages/community_messages_lightbox_nav_aria"
import { community_messages_lightbox_next } from "#paraglide/messages/community_messages_lightbox_next"
import { community_messages_lightbox_prev } from "#paraglide/messages/community_messages_lightbox_prev"
import { community_messages_lightbox_preview_aria } from "#paraglide/messages/community_messages_lightbox_preview_aria"
import {
  community_messages_lightbox_region_gallery_aria,
} from "#paraglide/messages/community_messages_lightbox_region_gallery_aria"
import {
  community_messages_lightbox_region_single_aria,
} from "#paraglide/messages/community_messages_lightbox_region_single_aria"
import { community_messages_lightbox_save_photo } from "#paraglide/messages/community_messages_lightbox_save_photo"
import {
  community_messages_lightbox_save_photo_aria,
} from "#paraglide/messages/community_messages_lightbox_save_photo_aria"
import { community_messages_lightbox_saved_photos } from "#paraglide/messages/community_messages_lightbox_saved_photos"
import {
  community_messages_lightbox_saved_photos_aria,
} from "#paraglide/messages/community_messages_lightbox_saved_photos_aria"
import { community_messages_lightbox_share_aria } from "#paraglide/messages/community_messages_lightbox_share_aria"
import { community_messages_memes_save } from "#paraglide/messages/community_messages_memes_save"
import { community_messages_memes_save_item_aria } from "#paraglide/messages/community_messages_memes_save_item_aria"
import { community_messages_memes_saved } from "#paraglide/messages/community_messages_memes_saved"
import { community_messages_memes_saved_item_aria } from "#paraglide/messages/community_messages_memes_saved_item_aria"
import { community_messages_sharing } from "#paraglide/messages/community_messages_sharing"
import { community_messages_zoom_in } from "#paraglide/messages/community_messages_zoom_in"
import { community_messages_zoom_out } from "#paraglide/messages/community_messages_zoom_out"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react"
import { toast } from "sonner"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Check, ChevronLeftIcon, ChevronRightIcon, CircleCheck, Copy, Download,
  Heart, ImageDown, Loader2, MinusIcon, PlusIcon, RefreshCw, RotateCcwIcon, Share2, XIcon,
} from "@/components/icons/lucide";
import { useSaveAttachmentToMemes } from "@/hooks/community/use-memes"
import type { ImagePreview } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { fileDownloadStatusText, useFileDownload } from "@/lib/file-download"
import { useMediaTransfer } from "@/hooks/use-media-transfer"
import {
  computePaintedImageRect,
  type ImageDimensions,
  isPointInsidePaintedImage,
  validImageDimensions,
} from "./image-lightbox-layout"
import { useRemoteImageAttempt } from "@/components/remote-image/remote-image-attempt"
import { useImageLightboxZoom } from "./image-lightbox-zoom"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useAnalyticsOpenTimer, useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useLightboxFlight, useLightboxSession, type LightboxCloseRunner, type LightboxTransitionKind } from "@/hooks/use-lightbox-flight"

function PreviewFrame({ image, onClose, onNavigate, focusOnMount, registerCloseRunner, closing, transitionKind }: {
  image: ImagePreview
  onClose: () => void
  onNavigate?: (step: number, keyboard?: boolean) => void
  focusOnMount?: boolean
  registerCloseRunner?: (runner: LightboxCloseRunner | null) => void
  closing?: boolean
  transitionKind?: LightboxTransitionKind
}) {
  const knownDimensions = useMemo(
    () => validImageDimensions(image.width, image.height),
    [image.height, image.width],
  )
  const [dimensions, setDimensions] = useAtom(useCreateAtom<ImageDimensions | undefined>(knownDimensions))
  const [
    thumbnailStatus,
    thumbnailAttempt,
    thumbnailImage,
    thumbnailRef,
    onThumbnailLoad,
    onThumbnailError,
    ,
    thumbnailTransition,
  ] = useRemoteImageAttempt({ source: image.thumbnailUrl })
  const [
    originalStatus,
    originalAttempt,
    originalImage,
    originalRef,
    onOriginalLoad,
    onOriginalError,
    retryOriginal,
    originalTransition,
  ] = useRemoteImageAttempt({ source: image.originalUrl })

  const thumbnailReady = !!image.thumbnailUrl && thumbnailStatus === "ready"
  const originalReady = originalStatus === "ready"
  const canInteract = thumbnailReady || originalReady
  const previewMatchId = image.key ?? image.originalUrl
  const previewFailed = originalStatus === "error" && !canInteract
  useFinishAnalyticsTimerOnPaint(
    "media_preview.open",
    canInteract || previewFailed,
    previewMatchId,
    {
      matchId: previewMatchId,
      chunkReady: true,
      waiting: !canInteract && originalStatus === "pending",
      ...(previewFailed ? { outcome: "error" as const, errorCode: "image_load_failed" } : {}),
    },
  )
  const stageRef = useRef<HTMLDivElement>(null)
  const gestureRef = useRef<{ pointerId: number; x: number; y: number; suppressClose: boolean; swipe: boolean } | null>(null)
  const activePointersRef = useRef(new Set<number>())
  const clearRootInteraction = useCallback(() => {
    activePointersRef.current.clear()
    gestureRef.current = null
  }, [])
  const download = useFileDownload({ url: image.originalUrl, name: image.name })
  const transfer = useMediaTransfer({ url: image.originalUrl, name: image.name, kind: "image" })
  const saveMeme = useSaveAttachmentToMemes(image.attachmentId, image.originalUrl)
  const downloading = download.state.status === "downloading"
  const downloadStatus = fileDownloadStatusText(download.state)
  const downloadActionLabel = transfer.preferSaveToFilesLabel
    ? community_messages_media_save_file()
    : nav_download()
  const { frameRef, view, reset, compensateScale, zoomIn, zoomOut, handlers } = useImageLightboxZoom(canInteract, {
    disableFitTouchPan: Boolean(onNavigate),
    onInteractionReset: clearRootInteraction,
  })
  const viewRef = useLatestRef(view)
  const dimensionsRef = useLatestRef(dimensions)
  const thumbnailImageRef = useLatestRef(thumbnailImage)
  const compensatedLegacyDimsRef = useRef(false)
  const naturalDimensions = dimensions
    ?? validImageDimensions(originalImage?.naturalWidth, originalImage?.naturalHeight)
    ?? validImageDimensions(thumbnailImage?.naturalWidth, thumbnailImage?.naturalHeight)
  const fittedRatio = naturalDimensions ? naturalDimensions.width / naturalDimensions.height : null
  const capW = dimensions ? `${dimensions.width}px` : "100cqw"
  const capH = dimensions ? `${dimensions.height}px` : "100cqh"
  const imageStyle = {
    width: fittedRatio ? `min(100cqw, ${capW}, calc(min(100cqh, ${capH}) * ${fittedRatio}))` : undefined,
    height: fittedRatio ? `min(100cqh, ${capH}, calc(min(100cqw, ${capW}) / ${fittedRatio}))` : undefined,
    maxWidth: dimensions?.width,
    maxHeight: dimensions?.height,
    transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
    WebkitTouchCallout: "default" as const,
    WebkitUserSelect: "auto" as const,
    userSelect: "auto" as const,
  }

  useLightboxFlight({
    stageRef,
    frameRef,
    sourceKey: image.key,
    originRect: image.originRect,
    naturalDimensions,
    maxDimensions: dimensions,
    hasVisual: canInteract,
    view,
    transitionKind,
    registerCloseRunner,
  })

  useLayoutEffect(() => {
    if (focusOnMount) frameRef.current?.focus({ preventScroll: true })
  }, [focusOnMount, frameRef])

  useLayoutEffect(() => {
    if (originalStatus !== "ready" || !originalImage) return
    const originalNatural = validImageDimensions(originalImage.naturalWidth, originalImage.naturalHeight)
    if (!knownDimensions && !dimensionsRef.current && !compensatedLegacyDimsRef.current && originalNatural) {
      const currentView = viewRef.current
      const isZoomedOrPanned = currentView.scale !== 1 || currentView.x !== 0 || currentView.y !== 0
      const bounds = frameRef.current?.getBoundingClientRect()
      if (isZoomedOrPanned && bounds && bounds.width > 0 && bounds.height > 0) {
        const thumb = thumbnailImageRef.current
        const prevNatural = validImageDimensions(thumb?.naturalWidth, thumb?.naturalHeight) ?? originalNatural
        const prevFit = computePaintedImageRect({
          frame: bounds,
          natural: prevNatural,
          maxDimensions: undefined,
          view: { scale: 1, x: 0, y: 0 },
        })
        const nextFit = computePaintedImageRect({
          frame: bounds,
          natural: originalNatural,
          maxDimensions: originalNatural,
          view: { scale: 1, x: 0, y: 0 },
        })
        if (
          prevFit
          && nextFit
          && prevFit.width > 0
          && nextFit.width > 0
          && Math.abs(prevFit.width - nextFit.width) > 0.5
        ) {
          compensatedLegacyDimsRef.current = true
          compensateScale(prevFit.width / nextFit.width)
        }
      }
    }
    setDimensions(knownDimensions ?? originalNatural)
  }, [
    compensateScale,
    dimensionsRef,
    frameRef,
    knownDimensions,
    originalImage,
    originalStatus,
    setDimensions,
    thumbnailImageRef,
    viewRef,
  ])

  function handleRootPointerDown(event: PointerEvent<HTMLDivElement>) {
    activePointersRef.current.add(event.pointerId)
    if (event.button !== 0 || activePointersRef.current.size > 1) {
      if (gestureRef.current) { gestureRef.current.suppressClose = true; gestureRef.current.swipe = false }
      return
    }
    gestureRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      suppressClose: false,
      swipe: event.pointerType === "touch" && view.scale === 1 && !!onNavigate && !(event.target as Element).closest('[role="toolbar"]'),
    }
  }

  function handleRootPointerMove(event: PointerEvent<HTMLDivElement>) {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 6) {
      gesture.suppressClose = true
    }
  }

  function handleRootPointerEnd(event: PointerEvent<HTMLDivElement>) {
    if (event.type === "lostpointercapture" && event.target !== frameRef.current) return
    activePointersRef.current.delete(event.pointerId)
    const gesture = gestureRef.current
    if (event.type !== "pointerup" || !gesture?.swipe || gesture.pointerId !== event.pointerId) return
    const dx = event.clientX - gesture.x
    const dy = event.clientY - gesture.y
    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      gesture.swipe = false
      reset()
      onNavigate?.(dx < 0 ? 1 : -1)
    }
  }

  function handleRootContextMenu() {
    activePointersRef.current.clear()
    if (gestureRef.current) {
      gestureRef.current.suppressClose = true
      gestureRef.current.swipe = false
    }
  }

  function handleBackdropClick(event: MouseEvent<HTMLDivElement>) {
    const gesture = gestureRef.current
    gestureRef.current = null
    if (gesture?.suppressClose) return
    const target = event.target instanceof Element ? event.target : null
    if (
      target?.closest(
        `[role="toolbar"], [data-testid="${tid.imageLightboxLoading}"], [data-testid="${tid.imageLightboxError}"]`,
      )
    ) {
      return
    }
    const activeImage = originalReady
      ? originalImage
      : thumbnailReady
      ? thumbnailImage
      : null
    const bounds = frameRef.current?.getBoundingClientRect()
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      const natural =
        dimensions ?? validImageDimensions(activeImage?.naturalWidth, activeImage?.naturalHeight)
      if (
        activeImage
        && natural
        && isPointInsidePaintedImage({
          point: { x: event.clientX, y: event.clientY },
          frame: bounds,
          natural,
          maxDimensions: dimensions,
          view,
        })
      ) {
        return
      }
      onClose()
      return
    }
    if (activeImage && (target === activeImage || activeImage.contains(target))) return
    onClose()
  }

  function handleGalleryArrowKey(event: KeyboardEvent<HTMLDivElement>) {
    if (
      !onNavigate
      || event.defaultPrevented
      || event.shiftKey
      || event.altKey
      || event.ctrlKey
      || event.metaKey
      || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
    ) {
      return false
    }
    event.preventDefault()
    onNavigate(event.key === "ArrowRight" ? 1 : -1, true)
    return true
  }

  return (
    <div
      className="relative flex size-full min-h-0 flex-col gap-2"
      onPointerDownCapture={handleRootPointerDown}
      onPointerMoveCapture={handleRootPointerMove}
      onPointerUpCapture={handleRootPointerEnd}
      onPointerCancelCapture={handleRootPointerEnd}
      onLostPointerCaptureCapture={handleRootPointerEnd}
      onContextMenuCapture={handleRootContextMenu}
      onClick={handleBackdropClick}
      onKeyDown={handleGalleryArrowKey}
    >
      <div
        role="toolbar"
        aria-label={community_messages_lightbox_controls_aria()}
        data-closing={closing ? "true" : undefined}
        className={
          "alook-lightbox-chrome relative z-20 flex max-w-full shrink-0 items-center gap-1 self-center "
          + "rounded-lg border border-border bg-background p-1"
        }
      >
        <IconButton
          variant="ghost" size="icon" className="hidden size-11 sm:inline-flex sm:size-9"
          tooltip={community_messages_zoom_out()} disabled={!canInteract} onClick={zoomOut}
        ><MinusIcon /></IconButton>
        <IconButton
          variant="ghost"
          size="icon"
          className="hidden size-11 sm:inline-flex sm:size-9"
          tooltip={community_messages_lightbox_fit()}
          disabled={!canInteract || (view.scale === 1 && view.x === 0 && view.y === 0)}
          onClick={reset}
        ><RotateCcwIcon /></IconButton>
        <IconButton
          variant="ghost" size="icon" className="hidden size-11 sm:inline-flex sm:size-9"
          tooltip={community_messages_zoom_in()} disabled={!canInteract} onClick={zoomIn}
        ><PlusIcon /></IconButton>
        <Separator orientation="vertical" aria-hidden className="mx-0.5 hidden h-5 data-vertical:self-auto sm:block" />
        {saveMeme.canSave && (
          <IconButton
            variant="ghost" size="icon" data-testid={tid.lightboxSaveMeme} data-saved={saveMeme.saved ? "true" : "false"}
            className="size-11 sm:size-9" disabled={saveMeme.saving || saveMeme.saved} aria-busy={saveMeme.saving}
            aria-label={saveMeme.saved
              ? community_messages_memes_saved_item_aria({ name: image.name })
              : community_messages_memes_save_item_aria({ name: image.name })}
            tooltip={saveMeme.saved
              ? community_messages_memes_saved()
              : saveMeme.saving
                ? community_settings_saving()
                : community_messages_memes_save()}
            onClick={saveMeme.save}
          >
            {saveMeme.saving ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : saveMeme.saved ? <Check /> : <Heart />}
          </IconButton>
        )}
        {transfer.canCopyImage && (
          <IconButton
            variant="ghost"
            size="icon"
            data-testid={tid.lightboxCopyImage}
            className="size-11 sm:size-9"
            disabled={transfer.busyAction !== null}
            aria-busy={transfer.busyAction === "copy"}
            aria-label={transfer.copied
              ? community_messages_lightbox_copied_aria({ name: image.name })
              : community_messages_lightbox_copy_aria({ name: image.name })}
            tooltip={transfer.busyAction === "copy"
              ? community_messages_copying()
              : transfer.copied
                ? common_state_copied()
                : common_action_copy()}
            onClick={() => { void transfer.copyImage() }}
          >
            {transfer.busyAction === "copy"
              ? <Loader2 className="animate-spin motion-reduce:animate-none" />
              : transfer.copied ? <Check /> : <Copy />}
          </IconButton>
        )}
        {transfer.canSaveToPhotos && (
          <IconButton
            variant="ghost"
            size="icon"
            data-testid={tid.lightboxSavePhotos}
            className="size-11 sm:size-9"
            disabled={transfer.busyAction !== null}
            aria-busy={transfer.busyAction === "photos"}
            aria-label={
              transfer.savedToPhotos
                ? community_messages_lightbox_saved_photos_aria({ name: image.name })
                : community_messages_lightbox_save_photo_aria({ name: image.name })
            }
            tooltip={
              transfer.busyAction === "photos"
                ? community_settings_saving()
                : transfer.savedToPhotos
                  ? community_messages_lightbox_saved_photos()
                  : community_messages_lightbox_save_photo()
            }
            onClick={() => { void transfer.saveToPhotos() }}
          >
            {transfer.busyAction === "photos"
              ? <Loader2 className="animate-spin motion-reduce:animate-none" />
              : transfer.savedToPhotos ? <CircleCheck /> : <ImageDown />}
          </IconButton>
        )}
        {!transfer.canSaveToPhotos && (
          <IconButton
            variant="ghost"
            size="icon"
            className="size-11 sm:size-9"
            aria-label={downloading
              ? community_messages_lightbox_cancel_aria({ name: image.name })
              : `${downloadActionLabel} ${image.name}`}
            aria-busy={downloading}
            tooltip={downloading ? common_action_cancel() : downloadStatus ?? downloadActionLabel}
            onClick={() => {
              if (downloading) {
                download.cancel()
                return
              }
              void download.start((result) => {
                if (result.status === "error") toast.error(fileDownloadStatusText(result))
              })
            }}
          >
            {downloading
              ? <Loader2 className="animate-spin motion-reduce:animate-none" />
              : (download.state.status === "saved" || download.state.status === "started")
                ? <CircleCheck />
                : download.state.status === "error"
                  ? <RefreshCw />
                  : <Download />}
          </IconButton>
        )}
        {transfer.canShare && (
          <IconButton
            variant="ghost"
            size="icon"
            data-testid={tid.lightboxShare}
            className="size-11 sm:size-9"
            disabled={transfer.busyAction !== null}
            aria-busy={transfer.busyAction === "share"}
            aria-label={community_messages_lightbox_share_aria({ name: image.name })}
            tooltip={transfer.busyAction === "share" ? community_messages_sharing() : common_action_share()}
            onClick={() => { void transfer.share() }}
          >
            {transfer.busyAction === "share"
              ? <Loader2 className="animate-spin motion-reduce:animate-none" />
              : <Share2 />}
          </IconButton>
        )}
        <span role="status" className="sr-only">{downloadStatus}</span>
        <Separator orientation="vertical" aria-hidden className="mx-0.5 h-5 data-vertical:self-auto" />
        <IconButton
          variant="ghost"
          size="icon"
          className="size-11 sm:size-9"
          aria-label={community_messages_lightbox_close_aria()}
          tooltip={community_bots_tasks_close_tooltip()}
          onClick={onClose}
        >
          <XIcon />
        </IconButton>
      </div>
      <div
        ref={frameRef}
        data-testid={tid.imageLightbox}
        data-alook="image-lightbox"
        data-base-ui-swipe-ignore=""
        data-zoom-scale={view.scale}
        data-native-context-menu="true"
        role="region"
        aria-label={
          onNavigate
            ? community_messages_lightbox_region_gallery_aria()
            : community_messages_lightbox_region_single_aria()
        }
        tabIndex={canInteract || onNavigate ? 0 : -1}
        className={`relative z-0 min-h-0 w-full flex-1 select-none overflow-visible ${canInteract ? "cursor-grab active:cursor-grabbing" : "cursor-default"}`}
        style={{ touchAction: canInteract ? "none" : undefined }}
        {...handlers}
        onKeyDown={event => {
          if (!handleGalleryArrowKey(event)) handlers.onKeyDown(event)
        }}
      >
        <div
          ref={stageRef}
          data-alook="image-lightbox-stage"
          className="absolute inset-0 overflow-visible @container-size"
          style={{ transformOrigin: "50% 50%", transform: "translateZ(0)" }}
        >
          {image.thumbnailUrl && (
            <img
              key={`thumbnail-${thumbnailAttempt}`}
              ref={thumbnailRef}
              data-testid={tid.imageLightboxThumbnail}
              data-remote-image-kind="content"
              data-remote-image-state={thumbnailStatus}
              src={thumbnailTransition.resolvedSource}
              alt={image.name}
              draggable={false}
              style={imageStyle}
              onLoad={onThumbnailLoad}
              onError={onThumbnailError}
              className={`absolute inset-0 m-auto size-full select-auto rounded-lg object-contain [-webkit-touch-callout:default] ${thumbnailReady && !originalReady ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"}`}
            />
          )}
          {originalStatus !== "error" && (
            <img
              key={`original-${originalAttempt}`}
              ref={originalRef}
              data-testid={tid.imageLightboxOriginal}
              data-remote-image-kind="content"
              data-remote-image-state={originalStatus}
              src={originalTransition.resolvedSource}
              alt={image.name}
              draggable={false}
              style={imageStyle}
              onLoad={onOriginalLoad}
              onError={onOriginalError}
              className={`absolute inset-0 m-auto size-full select-auto rounded-lg object-contain [-webkit-touch-callout:default] ${originalReady ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"}`}
            />
          )}
        </div>
        {!thumbnailReady && !originalReady && originalStatus === "pending" && (
          <div
            data-testid={tid.imageLightboxLoading}
            role="status"
            className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
          >
            <Skeleton aria-hidden className="h-44 w-64 rounded-lg bg-muted/80" />
            <span className="sr-only">{community_messages_lightbox_loading_aria()}</span>
          </div>
        )}
      </div>
      {thumbnailReady && originalStatus === "pending" && (
        <div
          data-testid={tid.imageLightboxOriginalLoading}
          data-closing={closing ? "true" : undefined}
          role="status"
          aria-live="polite"
          className="alook-lightbox-chrome pointer-events-none absolute bottom-3 left-1/2 z-10 flex w-max max-w-full -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-background/90 px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-sm backdrop-blur-sm"
        >
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
          <span>{community_messages_lightbox_loading_original()}</span>
        </div>
      )}
      {originalStatus === "error" && (
        <div
          data-testid={tid.imageLightboxError}
          role="status"
          className="absolute bottom-3 left-1/2 z-10 flex min-h-11 w-max max-w-full -translate-x-1/2 items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-sm shadow-sm"
        >
          <span>{community_messages_lightbox_load_error()}</span>
          <Button variant="ghost" size="sm"
            type="button"
            data-testid={tid.imageLightboxRetry}
            onClick={retryOriginal}
            className="h-12 min-w-12 rounded-md px-3 font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:min-w-0"
          >
            {common_action_retry()}
          </Button>
        </div>
      )}
    </div>
  )
}

function PreviewGallery({ image, onClose, registerCloseRunner, closing }: {
  image: ImagePreview
  onClose: () => void
  registerCloseRunner?: (runner: LightboxCloseRunner | null) => void
  closing?: boolean
}) {
  const images = image.images?.length ? image.images : [image]
  const initial = Math.max(0, images.findIndex(item => image.key ? item.key === image.key : item.originalUrl === image.originalUrl))
  const [index, setIndex] = useState(initial)
  const [transitionKind, setTransitionKind] = useState<LightboxTransitionKind>("open")
  const [focusOnMount, setFocusOnMount] = useState(false)
  const selected = images[index] ?? image
  const selectedImage: ImagePreview = index === initial && transitionKind === "open" && image.originRect
    ? { ...selected, originRect: image.originRect }
    : selected
  const navigate = (step: number, keyboard = false) => {
    setFocusOnMount(keyboard)
    setIndex(current => {
      const next = Math.max(0, Math.min(images.length - 1, current + step))
      if (next !== current) {
        setTransitionKind(step > 0 ? "slide-next" : "slide-prev")
      }
      return next
    })
  }
  return <>
    <div className="min-h-0 flex-1">
      <PreviewFrame
        key={`${index}\u0000${selected.originalUrl}`}
        image={selectedImage}
        onClose={onClose}
        onNavigate={images.length > 1 ? navigate : undefined}
        focusOnMount={focusOnMount}
        registerCloseRunner={registerCloseRunner}
        closing={closing}
        transitionKind={transitionKind}
      />
    </div>
    {images.length > 1 && (
      <div
        role="toolbar"
        aria-label={community_messages_lightbox_nav_aria()}
        data-closing={closing ? "true" : undefined}
        className="alook-lightbox-chrome relative z-20 flex shrink-0 items-center gap-2 self-center rounded-lg border border-border bg-background p-1"
      >
      <IconButton
        variant="ghost"
        size="icon"
        className="size-11 sm:size-9"
        tooltip={community_messages_lightbox_prev()}
        disabled={index === 0}
        onClick={() => navigate(-1)}
      >
        <ChevronLeftIcon />
      </IconButton>
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="min-w-12 text-center text-sm tabular-nums"
        aria-label={community_messages_lightbox_index_aria({ index: index + 1, total: images.length })}
      >
        {index + 1} / {images.length}
      </span>
      <IconButton
        variant="ghost"
        size="icon"
        className="size-11 sm:size-9"
        tooltip={community_messages_lightbox_next()}
        disabled={index === images.length - 1}
        onClick={() => navigate(1)}
      >
        <ChevronRightIcon />
      </IconButton>
      </div>
    )}
  </>
}

export function ImageLightbox({ image, onClose }: { image: ImagePreview | null; onClose: () => void }) {
  const popupRef = useRef<HTMLDivElement>(null)
  const matchId = image ? (image.key ?? image.originalUrl) : undefined
  useAnalyticsOpenTimer("media_preview.open", image !== null, true, matchId)
  const { displayed, closing, generation, registerCloseRunner, requestClose, onOpenChangeComplete } = useLightboxSession(image, onClose)

  if (!displayed) return null
  return (
    <Dialog open={image !== null} onOpenChange={(open) => { if (!open) requestClose() }}
      onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent
        ref={popupRef}
        data-alook="lightbox-dialog"
        disableContentAnimation
        overlayClassName={closing ? "alook-lightbox-overlay-closing" : "alook-lightbox-overlay"}
        initialFocus={displayed.images && displayed.images.length > 1 ? () => popupRef.current?.querySelector<HTMLElement>(`[data-testid="${tid.imageLightbox}"]`) ?? false : undefined}
        aria-label={
          displayed.images && displayed.images.length > 1
            ? community_messages_lightbox_preview_aria()
            : displayed.name
        }
        className="top-4 right-4 left-4 flex flex-col gap-2 h-[calc(100%-2rem)] w-auto max-w-none translate-x-0 translate-y-0 overflow-visible border-none bg-transparent p-0 shadow-none ring-0 sm:max-w-none"
        showCloseButton={false}
      >
        <PreviewGallery
          key={`${generation}\u0000${displayed.key ?? ""}\u0000${displayed.originalUrl}\u0000${displayed.thumbnailUrl ?? ""}\u0000${displayed.width ?? ""}\u0000${displayed.height ?? ""}`}
          image={displayed}
          onClose={requestClose}
          registerCloseRunner={registerCloseRunner}
          closing={closing}
        />
      </DialogContent>
    </Dialog>
  )
}
