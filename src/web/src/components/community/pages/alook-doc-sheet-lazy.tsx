"use client"

import { community_pages_opening_doc } from "#paraglide/messages/community_pages_opening_doc"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"

const alookDocSheetSurfaceLazy = createPreloadableLazy(
  () => import("./alook-doc-sheet-body").then((mod) => mod.AlookDocSheetSurface),
  () => <PageLoadingOverlay compact label={community_pages_opening_doc()} testId={tid.openArtifactStatus} />,
)

export const LazyAlookDocSheetSurface = alookDocSheetSurfaceLazy.Component
export const preloadAlookDocSheetSurface = alookDocSheetSurfaceLazy.preload
export const isAlookDocSheetSurfaceLoaded = alookDocSheetSurfaceLazy.isLoaded
