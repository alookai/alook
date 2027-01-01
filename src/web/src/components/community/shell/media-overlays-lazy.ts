"use client"

import { errors_lazy_target_image_preview } from "#paraglide/messages/errors_lazy_target_image_preview"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"
import { registerOverlayLoader } from "@/lib/community/analytics/overlay-open-spans"

const loadMediaOverlaysBundle = () => import("./media-overlays-bundle")

export const imageLightboxLazy = createPreloadableLazy(
  () => loadMediaOverlaysBundle().then((m) => m.ImageLightbox),
  undefined,
  { stage: "image preview", displayLabel: errors_lazy_target_image_preview },
)

export const attachmentPreviewSheetLazy = createPreloadableLazy(
  () => loadMediaOverlaysBundle().then((m) => m.AttachmentPreviewSheet),
)

export const forwardedMessagesSheetLazy = createPreloadableLazy(
  () => loadMediaOverlaysBundle().then((m) => m.ForwardedMessagesSheet),
)

registerOverlayLoader("image_lightbox", {
  isLoaded: () => imageLightboxLazy.isLoaded(),
  preload: () => { if (!isDataSaverEnabled()) void imageLightboxLazy.preload().catch(() => undefined) },
})

registerOverlayLoader("attachment_sheet", {
  isLoaded: () => attachmentPreviewSheetLazy.isLoaded(),
  preload: () => { if (!isDataSaverEnabled()) void attachmentPreviewSheetLazy.preload().catch(() => undefined) },
})

export function preloadMediaOverlays(): void {
  if (isDataSaverEnabled()) return
  void imageLightboxLazy.preload().catch(() => undefined)
  void attachmentPreviewSheetLazy.preload().catch(() => undefined)
  void forwardedMessagesSheetLazy.preload().catch(() => undefined)
}
