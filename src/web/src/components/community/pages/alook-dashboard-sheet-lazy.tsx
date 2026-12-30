"use client"

import { community_pages_opening_dashboard } from "#paraglide/messages/community_pages_opening_dashboard"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"

const alookDashboardSheetSurfaceLazy = createPreloadableLazy(
  () => import("./alook-dashboard-sheet-body").then((mod) => mod.AlookDashboardSheetSurface),
  () => <PageLoadingOverlay compact label={community_pages_opening_dashboard()} testId={tid.openArtifactStatus} />,
)

export const LazyAlookDashboardSheetSurface = alookDashboardSheetSurfaceLazy.Component
export const preloadAlookDashboardSheetSurface = alookDashboardSheetSurfaceLazy.preload
export const isAlookDashboardSheetSurfaceLoaded = alookDashboardSheetSurfaceLazy.isLoaded
