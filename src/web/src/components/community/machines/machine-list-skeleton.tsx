"use client"

import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import { Card } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"

const MACHINE_LIST_HEADING_CLASS = "flex items-center justify-between gap-4"
const MACHINE_LIST_HEADING_COPY_CLASS = "flex min-w-0 flex-1 flex-col gap-1"
const MACHINE_LIST_HEADING_ACTION_CLASS = "flex w-fit shrink-0 items-center gap-1"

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
          <header data-slot="community-machines-heading" className={MACHINE_LIST_HEADING_CLASS}>
            <div data-slot="community-machines-heading-copy" className={MACHINE_LIST_HEADING_COPY_CLASS}>
              <Skeleton className={onBack || reserveBackSlot ? "hidden h-7 w-24 rounded sm:block" : "h-7 w-24 rounded"} />
              <Skeleton aria-hidden className="h-11 w-36 max-w-full rounded-sm sm:h-6" />
            </div>
            <div data-slot="community-machines-heading-action" className={MACHINE_LIST_HEADING_ACTION_CLASS}>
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
