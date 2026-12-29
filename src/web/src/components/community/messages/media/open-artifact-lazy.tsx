"use client"

import {
  isAlookDocSheetSurfaceLoaded,
  preloadAlookDocSheetSurface,
} from "@/components/community/pages/alook-doc-sheet-lazy"
import { isAlookSlidesSheetSurfaceLoaded } from "@/components/community/pages/alook-slides-sheet-lazy"
import { isAlookDashboardSheetSurfaceLoaded } from "@/components/community/pages/alook-dashboard-sheet-lazy"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { startPointerDownAnalyticsTimer } from "@/lib/perf/pointerdown-timer"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const openArtifactSheetLazy = createPreloadableLazy(
  () => {
    void preloadAlookDocSheetSurface().catch(() => {})
    return import("./open-artifact-sheet").then((mod) => mod.OpenArtifactSheet)
  },
)

export const LazyOpenArtifactSheet = openArtifactSheetLazy.Component
export const preloadOpenArtifactSheet = openArtifactSheetLazy.preload

function buildPageOpenMeta(page: { id: string; type: string }) {
  const surfaceLoaded = page.type === "docs"
    ? isAlookDocSheetSurfaceLoaded()
    : page.type === "slides"
      ? isAlookSlidesSheetSurfaceLoaded()
      : page.type === "dashboard"
        ? isAlookDashboardSheetSurfaceLoaded()
        : true
  return {
    surface: page.type,
    target: openArtifactSheetLazy.isLoaded() && surfaceLoaded ? "warm" : "cold",
    matchId: page.id,
  }
}

export function startPageOpenPointerDownTimer(page: { id: string; type: string }): number {
  return startPointerDownAnalyticsTimer("page.open", "page.open", buildPageOpenMeta(page))
}

export function startPageOpenTimer(page: { id: string; type: string }): void {
  startAnalyticsTimer("page.open", "page.open", {
    ...buildPageOpenMeta(page),
    preservePointerDown: true,
  })
}
