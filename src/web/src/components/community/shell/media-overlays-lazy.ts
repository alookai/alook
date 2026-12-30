"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"
import {
  registerOverlaySpanHooks,
  startAttachmentPreviewOpenTimer,
  startAttachmentPreviewPointerDownTimer,
  startImageLightboxOpenTimer,
  startImageLightboxPointerDownTimer,
  type MediaPreviewSurface,
} from "@/lib/community/analytics/overlay-open-spans"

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

registerOverlaySpanHooks("image_lightbox", {
  isLoaded: () => imageLightboxLazy.isLoaded(),
  preload: () => { if (!isDataSaverEnabled()) void imageLightboxLazy.preload().catch(() => undefined) },
})

registerOverlaySpanHooks("attachment_sheet", {
  isLoaded: () => attachmentPreviewSheetLazy.isLoaded(),
  preload: () => { if (!isDataSaverEnabled()) void attachmentPreviewSheetLazy.preload().catch(() => undefined) },
})

export {
  startAttachmentPreviewOpenTimer,
  startAttachmentPreviewPointerDownTimer,
  startImageLightboxOpenTimer,
  startImageLightboxPointerDownTimer,
  type MediaPreviewSurface,
}

export function preloadMediaOverlays(): void {
  if (isDataSaverEnabled()) return
  void imageLightboxLazy.preload().catch(() => undefined)
  void attachmentPreviewSheetLazy.preload().catch(() => undefined)
  void forwardedMessagesSheetLazy.preload().catch(() => undefined)
}
