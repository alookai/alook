"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const openArtifactSheetLazy = createPreloadableLazy(
  () => import("./open-artifact-sheet").then((mod) => mod.OpenArtifactSheet),
)

export const LazyOpenArtifactSheet = openArtifactSheetLazy.Component
export const preloadOpenArtifactSheet = openArtifactSheetLazy.preload
