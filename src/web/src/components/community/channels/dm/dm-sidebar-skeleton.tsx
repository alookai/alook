"use client"

import { community_channels_dm_sidebar_loading_aria } from "#paraglide/messages/community_channels_dm_sidebar_loading_aria"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { useSkeletonGroupRef } from "@/hooks/use-skeleton-group"
import { tid } from "@/lib/community/testids"

export function DmRowsSkeleton() {
  return (
    <>
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-3.5 w-3/5 rounded" />
            <Skeleton className="h-3 w-4/5 rounded" />
          </div>
        </div>
      ))}
    </>
  )
}

export function DmSidebarSkeleton() {
  const skeletonGroupRef = useSkeletonGroupRef<HTMLElement>()
  return (
    <aside
      ref={skeletonGroupRef}
      data-skeleton-group=""
      data-testid={tid.dmSidebarPending}
      aria-label={community_channels_dm_sidebar_loading_aria()}
      aria-busy={true}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="shrink-0 px-2 pt-4">
        <div className="flex flex-col gap-1">
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
        </div>
        <Separator className="my-2" />
      </div>
      <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1 scroll-fade-y scroll-fade-4 px-2 pb-4">
        <DmRowsSkeleton />
      </ScrollArea>
    </aside>
  )
}
