"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const loadShellOverlaysBundle = () => import("../shell/shell-overlays-bundle")

const profileCardLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((mod) => mod.ProfileCard),
)

const profileRunningBotsCardLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((mod) => mod.ProfileRunningBotsCard),
)

export const LazyProfileCard = profileCardLazy.Component
export const LazyProfileRunningBotsCard = profileRunningBotsCardLazy.Component
