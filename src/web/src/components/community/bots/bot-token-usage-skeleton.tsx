"use client"

import { Card } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

const LEADERBOARD_PAGE_SIZE = 5

const SKELETON_BAR_HEIGHTS = [
  "h-12", "h-18", "h-10", "h-20", "h-14", "h-8",
  "h-18", "h-14", "h-10", "h-20", "h-16", "h-12",
  "h-8", "h-14", "h-18", "h-10", "h-12", "h-8",
]

export function BotTokenUsageSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-hidden>
      <Card data-shell="cassette" className="flex flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Skeleton className="h-5 w-24 rounded" />
            <Skeleton className="h-3.5 w-32 rounded" />
          </div>
          <Skeleton className="h-11 w-24 rounded-lg sm:h-8" />
        </div>

        <div className="flex items-baseline gap-2">
          <Skeleton className="h-7 w-20 rounded" />
          <Skeleton className="h-3.5 w-32 rounded" />
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex h-24 items-end gap-1 border-b border-border/70 pb-1.5">
            {SKELETON_BAR_HEIGHTS.map((heightClass, index) => (
              <Skeleton key={index} className={cn("min-w-0 flex-1 rounded-t-xs", heightClass)} />
            ))}
          </div>
          <div className="flex items-center justify-between">
            <Skeleton className="h-3 w-10 rounded" />
            <Skeleton className="h-3 w-10 rounded" />
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <Skeleton className="h-1.5 w-full rounded-full" />
          <div className="flex items-center gap-4">
            <Skeleton className="h-3.5 w-20 rounded" />
            <Skeleton className="h-3.5 w-24 rounded" />
            <Skeleton className="h-3.5 w-24 rounded" />
          </div>
        </div>
      </Card>

      <Card data-shell="cassette" className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Skeleton className="h-5 w-24 rounded" />
            <Skeleton className="h-3.5 w-48 rounded" />
          </div>
          <Skeleton className="h-11 w-44 rounded-lg sm:h-9" />
        </div>

        <div className="flex flex-col divide-y divide-dashed divide-border/70">
          {Array.from({ length: LEADERBOARD_PAGE_SIZE }, (_, index) => (
            <div key={index} className="grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 py-2 sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]">
              <Skeleton className="h-5 w-10 rounded-full" />
              <div className="flex items-center gap-2">
                <Skeleton className="size-7 shrink-0 rounded-full" />
                <div className="flex flex-col gap-1">
                  <Skeleton className="h-4 w-24 rounded" />
                  <Skeleton className="h-3 w-20 rounded" />
                </div>
              </div>
              <Skeleton className="hidden h-2.5 w-24 rounded sm:block" />
              <Skeleton className="ml-auto h-4 w-14 rounded" />
            </div>
          ))}
        </div>
      </Card>
    </div>
  )
}
