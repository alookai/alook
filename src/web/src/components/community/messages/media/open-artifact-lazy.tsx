"use client"

import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { preloadAlookDocSheetSurface } from "@/components/community/pages/alook-doc-sheet-lazy"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const openArtifactSheetLazy = createPreloadableLazy(
  () => {
    void preloadAlookDocSheetSurface().catch(() => {})
    return import("./open-artifact-sheet").then((mod) => mod.OpenArtifactSheet)
  },
)

const alookDashboardSheetSurfaceLazy = createPreloadableLazy(
  () => import("@/components/community/pages/alook-dashboard-sheet-body").then((mod) => mod.AlookDashboardSheetSurface),
  () => <PageLoadingOverlay compact label="Opening Dashboard…" testId={tid.openArtifactStatus} />,
)

export const LazyOpenArtifactSheet = openArtifactSheetLazy.Component
export const preloadOpenArtifactSheet = openArtifactSheetLazy.preload
export const LazyAlookDashboardSheetSurface = alookDashboardSheetSurfaceLazy.Component
export const preloadAlookDashboardSheetSurface = alookDashboardSheetSurfaceLazy.preload
