"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"

export const RemoteSshPairPanelLazy = createPreloadableLazy(
  () => import("./remote-ssh-pair-panel").then((mod) => mod.RemoteSshPairPanel),
  () => (
    <SkeletonGroup aria-hidden="true" className="flex flex-col gap-3">
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-8 w-full rounded-lg" />
      <Skeleton className="h-12 w-full rounded-xl" />
    </SkeletonGroup>
  ),
  { silent: true },
).Component
