"use client"

import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"

const alookDashboardSheetSurfaceLazy = createPreloadableLazy(
  () => import("./alook-dashboard-sheet-body").then((mod) => mod.AlookDashboardSheetSurface),
  () => <PageLoadingOverlay compact label="Opening Dashboard…" testId={tid.openArtifactStatus} />,
)

export const LazyAlookDashboardSheetSurface = alookDashboardSheetSurfaceLazy.Component
export const preloadAlookDashboardSheetSurface = alookDashboardSheetSurfaceLazy.preload
export const isAlookDashboardSheetSurfaceLoaded = alookDashboardSheetSurfaceLazy.isLoaded
