"use client"

import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"

const alookDocSheetSurfaceLazy = createPreloadableLazy(
  () => import("./alook-doc-sheet-body").then((mod) => mod.AlookDocSheetSurface),
  () => <PageLoadingOverlay compact label="Opening Doc…" testId={tid.openArtifactStatus} />,
)

export const LazyAlookDocSheetSurface = alookDocSheetSurfaceLazy.Component
export const preloadAlookDocSheetSurface = alookDocSheetSurfaceLazy.preload
export const isAlookDocSheetSurfaceLoaded = alookDocSheetSurfaceLazy.isLoaded
