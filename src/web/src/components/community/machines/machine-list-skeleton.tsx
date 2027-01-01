"use client"

import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import { Card } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"

export const MACHINE_LIST_HEADING_CLASSES = {
  header:
    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 @[540px]:gap-x-4 @[540px]:gap-y-1",
  h1: "col-span-2 text-xl font-medium text-foreground @[540px]:col-span-1",
  copy: "flex min-w-0 items-center",
  action:
    "flex w-fit shrink-0 items-center gap-1 @[540px]:col-start-2 @[540px]:row-span-2 @[540px]:row-start-1 @[540px]:self-center",
} as const

function MachineCardSkeleton() {
  return (
    <Card data-shell="jewel-case" className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Skeleton className="size-10 shrink-0 rounded-xl" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Skeleton className="h-6 w-32 max-w-full rounded" />
            <Skeleton className="h-4 w-44 max-w-full rounded" />
            <Skeleton className="h-4 w-24 max-w-full rounded" />
          </div>
        </div>
        <Skeleton className="size-8 shrink-0 rounded-md" />
      </div>
    </Card>
  )
}

export function MachineListSkeleton({
  onBack,
  reserveBackSlot = false,
}: {
  onBack?: () => void
  reserveBackSlot?: boolean
} = {}) {
  return (
    <SkeletonGroup className="flex min-h-0 flex-1 flex-col alook-rounded-inherit">
      <HomeMobileHeader
        title={home_preview_machines_heading()}
        reserveBackSlot={reserveBackSlot || Boolean(onBack)}
      />
      <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex flex-col gap-6 p-6">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-col gap-6`}>
          <header data-slot="community-machines-heading" className={MACHINE_LIST_HEADING_CLASSES.header}>
            <Skeleton
              className={
                onBack || reserveBackSlot
                  ? "col-span-2 hidden h-7 w-24 rounded @[540px]:col-span-1 @[540px]:block"
                  : "col-span-2 h-7 w-24 rounded @[540px]:col-span-1"
              }
            />
            <div data-slot="community-machines-heading-copy" className={MACHINE_LIST_HEADING_CLASSES.copy}>
              <Skeleton aria-hidden className="h-11 w-36 max-w-full rounded-sm sm:h-6" />
            </div>
            <div data-slot="community-machines-heading-action" className={MACHINE_LIST_HEADING_CLASSES.action}>
              <Skeleton className="size-8 rounded-md" />
              <Skeleton className="h-8 w-36 rounded-md" />
            </div>
          </header>
          <div className="flex flex-col gap-3">
            <MachineCardSkeleton />
            <MachineCardSkeleton />
            <MachineCardSkeleton />
          </div>
        </div>
      </ScrollArea>
    </SkeletonGroup>
  )
}
