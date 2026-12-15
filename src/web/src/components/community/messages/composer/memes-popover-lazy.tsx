"use client"

import { Skeleton } from "@/components/ui/skeleton"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { MemesPopoverContentProps } from "./memes-popover-content"

function MemesPopoverSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading memes"
      aria-busy="true"
      className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 p-2.5"
    >
      <span className="sr-only">Loading memes…</span>
      <div className="flex items-center gap-2">
        <Skeleton className="h-9 flex-1 rounded-lg sm:h-8" />
        <Skeleton className="size-9 rounded-lg sm:size-8" />
      </div>
      <div className="grid max-h-64 grid-cols-4 content-start gap-1.5">
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} className="aspect-square rounded-lg" />
        ))}
      </div>
    </div>
  )
}

const memesPopoverLazy = createPreloadableLazy<MemesPopoverContentProps>(
  () => import("./memes-popover-content").then((mod) => mod.MemesPopoverContent),
  () => <MemesPopoverSkeleton />,
)

export const LazyMemesPopoverContent = memesPopoverLazy.Component
export const preloadMemesPopover = memesPopoverLazy.preload
