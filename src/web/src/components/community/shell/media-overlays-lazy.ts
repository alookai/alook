"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"
import { startAnalyticsTimer, startPointerDownAnalyticsTimer } from "@/lib/analytics-foundation"

const loadMediaOverlaysBundle = () => import("./media-overlays-bundle")

export const imageLightboxLazy = createPreloadableLazy(
  () => loadMediaOverlaysBundle().then((m) => m.ImageLightbox),
  undefined,
  { label: "image preview" },
)

export const attachmentPreviewSheetLazy = createPreloadableLazy(
  () => loadMediaOverlaysBundle().then((m) => m.AttachmentPreviewSheet),
)

export const forwardedMessagesSheetLazy = createPreloadableLazy(
  () => loadMediaOverlaysBundle().then((m) => m.ForwardedMessagesSheet),
)

export type MediaPreviewSurface = "image_lightbox" | "attachment_sheet"

function buildMediaPreviewMeta(surface: MediaPreviewSurface, matchId: string, loaded: boolean) {
  return {
    surface,
    target: loaded ? "warm" : "cold",
    matchId,
  }
}

export function startImageLightboxPointerDownTimer(matchId: string): number {
  if (!isDataSaverEnabled()) void imageLightboxLazy.preload().catch(() => undefined)
  return startPointerDownAnalyticsTimer(
    "media_preview.open",
    "media_preview.open",
    buildMediaPreviewMeta("image_lightbox", matchId, imageLightboxLazy.isLoaded()),
  )
}

export function startImageLightboxOpenTimer(matchId: string): void {
  startAnalyticsTimer("media_preview.open", "media_preview.open", {
    ...buildMediaPreviewMeta("image_lightbox", matchId, imageLightboxLazy.isLoaded()),
    preservePointerDown: true,
  })
}

export function startAttachmentPreviewPointerDownTimer(matchId: string): number {
  if (!isDataSaverEnabled()) void attachmentPreviewSheetLazy.preload().catch(() => undefined)
  return startPointerDownAnalyticsTimer(
    "media_preview.open",
    "media_preview.open",
    buildMediaPreviewMeta("attachment_sheet", matchId, attachmentPreviewSheetLazy.isLoaded()),
  )
}

export function startAttachmentPreviewOpenTimer(matchId: string): void {
  startAnalyticsTimer("media_preview.open", "media_preview.open", {
    ...buildMediaPreviewMeta("attachment_sheet", matchId, attachmentPreviewSheetLazy.isLoaded()),
    preservePointerDown: true,
  })
}

export function preloadMediaOverlays(): void {
  if (isDataSaverEnabled()) return
  void imageLightboxLazy.preload().catch(() => undefined)
  void attachmentPreviewSheetLazy.preload().catch(() => undefined)
  void forwardedMessagesSheetLazy.preload().catch(() => undefined)
}
