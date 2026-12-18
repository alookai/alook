"use client"

import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { cn } from "@/lib/utils"

export function InboxWorkPendingInputSkeleton({ className }: { className?: string }) {
  return (
    <SkeletonGroup
      role="status"
      aria-label="Loading Workbench prompt"
      className={cn("flex flex-col gap-3", className)}
    >
      <div className="flex items-center gap-2">
        <Skeleton className="size-5 rounded-md" />
        <Skeleton className="h-3.5 w-24 rounded" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Skeleton className="h-4 w-11/12 rounded" />
        <Skeleton className="h-3 w-3/4 rounded opacity-75" />
      </div>
      <div className="flex flex-col gap-1.5 pt-1">
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg opacity-80" />
      </div>
    </SkeletonGroup>
  )
}
