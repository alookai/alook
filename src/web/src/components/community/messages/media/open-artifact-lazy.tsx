"use client"

import { preloadAlookDocSheetSurface } from "@/components/community/pages/alook-doc-sheet-lazy"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const openArtifactSheetLazy = createPreloadableLazy(
  () => {
    void preloadAlookDocSheetSurface().catch(() => {})
    return import("./open-artifact-sheet").then((mod) => mod.OpenArtifactSheet)
  },
)

export const LazyOpenArtifactSheet = openArtifactSheetLazy.Component
export const preloadOpenArtifactSheet = openArtifactSheetLazy.preload
