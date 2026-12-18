"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const profileCardLazy = createPreloadableLazy(
  () => import("./profile-card").then((mod) => mod.ProfileCard),
)

export const LazyProfileCard = profileCardLazy.Component
