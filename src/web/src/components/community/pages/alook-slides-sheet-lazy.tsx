"use client"

import { community_pages_opening_slides } from "#paraglide/messages/community_pages_opening_slides"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"

const alookSlidesSheetSurfaceLazy = createPreloadableLazy(
  () => import("./alook-slides-sheet-body").then((mod) => mod.AlookSlidesSheetSurface),
  () => <PageLoadingOverlay compact label={community_pages_opening_slides()} testId={tid.openArtifactStatus} />,
)

export const LazyAlookSlidesSheetSurface = alookSlidesSheetSurfaceLazy.Component
export const preloadAlookSlidesSheetSurface = alookSlidesSheetSurfaceLazy.preload
export const isAlookSlidesSheetSurfaceLoaded = alookSlidesSheetSurfaceLazy.isLoaded
