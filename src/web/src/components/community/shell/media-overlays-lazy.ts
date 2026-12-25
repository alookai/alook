"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"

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

export function preloadMediaOverlays(): void {
  if (isDataSaverEnabled()) return
  void imageLightboxLazy.preload().catch(() => undefined)
  void attachmentPreviewSheetLazy.preload().catch(() => undefined)
  void forwardedMessagesSheetLazy.preload().catch(() => undefined)
}
