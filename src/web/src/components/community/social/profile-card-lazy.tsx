"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const loadShellOverlaysBundle = () => import("../shell/shell-overlays-bundle")

const profileCardLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((mod) => mod.ProfileCard),
)

export const LazyProfileCard = profileCardLazy.Component
